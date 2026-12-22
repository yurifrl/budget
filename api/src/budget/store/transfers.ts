/**
 * Budget store: transfers between own accounts (budget-mit6). SQL only; every
 * function takes a Queryable. Tables: `transfer_marks`, `transfer_links`, the
 * payee transfer-answer columns, plus the transaction columns a link writes.
 */
import type { Queryable } from '../../core/db';
import { evidenceOf, MAX_TRANSFER_DAYS_APART, type StoredTransferMark } from '../domain/transfer-matcher';
import { allRulesSql } from './rename-rules';

/**
 * How far apart the two legs of one transfer may be dated, everywhere the app
 * looks for the other leg: a person's "Other account..." link, the Jev run's
 * candidate rule, the facts it sends and the accept-time re-check. ONE number,
 * because a pair the app finds in one of those places and not in another is a
 * pair it would link and then refuse (or propose and then not find).
 */
export const TRANSFER_PAIR_DAYS = 7;

/** A row the transfer matcher may look at, with names for the review list. */
export interface TransferCandidateSql {
  id: string;
  budget_id: string;
  account_id: string;
  account_name: string;
  kind: 'cash' | 'card' | 'other';
  /** The account type is 'checking' (kind 'cash' also covers savings and cash). */
  checking: boolean;
  on_budget: boolean;
  amount: string;
  date: string;
  category_id: string | null;
  split_count: string;
  transfer_account_id: string | null;
  transfer_transaction_id: string | null;
  payee_id: string | null;
  payee_name: string | null;
  /** Bank-imported with the bank's payee text (the sync shadow's `blocked` flag is read separately). */
  untouched_ledger: boolean;
  /** As stored: an old `outside` is read by the matcher's `matcherMark` only. */
  mark: StoredTransferMark | null;
  /** The account's bank connection, when linked. */
  connection_id: string | null;
  /** The account's institution label, else its connection's (raw text; see domain/bank-key.ts). */
  institution: string | null;
  /** The account an import's payee text pointed at (`transfer_hints`), until the row is linked. */
  hint_account_id: string | null;
}

/**
 * Is the row as it was imported (a bank-imported row whose payee the person has not changed)? SQL over `transactions t`, `payees p` (its
 * payee) and `connection_transactions cs` (its sync shadow); the matcher and the rename-rule apply share it.
 */
export const UNTOUCHED_LEDGER_SQL = `
  COALESCE(t.import_id IS NOT NULL
   AND (t.payee_id IS NULL OR p.name IN (t.import_payee_name, t.import_payee_name_original)
        -- the payee a renaming rule assigned at the last sync is as imported, not edited
        OR COALESCE(p.name = cs.last_synced_payload->>'payee', false)
        -- a STATEMENT row (no sync shadow, and an import key that is not a bank provider's '<provider>:<id>'; a
        -- statement file's own ids such as 'nubank:...' count) whose payee is the one a rule of that payee assigns
        -- for the imported text: 'is' when the text is the payee's name, 'contains' when the text with the pattern
        -- replaced by the payee's name is the payee's name; a 'starts with' / 'ends with' rule-hit row is as imported.
        OR (cs.transaction_id IS NULL AND NOT EXISTS (SELECT 1 FROM connections cn WHERE starts_with(t.import_id, cn.provider || ':')) AND EXISTS (
          SELECT 1 FROM ${allRulesSql('t.budget_id', 't.payee_id')} rr
           WHERE CASE rr.match_type
                   WHEN 'contains' THEN
                     strpos(lower(btrim(COALESCE(t.import_payee_name_original, t.import_payee_name))), lower(rr.condition)) > 0
                     AND btrim(replace(lower(btrim(COALESCE(t.import_payee_name_original, t.import_payee_name))), lower(rr.condition), p.name))
                         IN (t.import_payee_name, t.import_payee_name_original)
                   WHEN 'starts_with' THEN starts_with(lower(btrim(COALESCE(t.import_payee_name_original, t.import_payee_name))), lower(rr.condition))
                   WHEN 'ends_with' THEN right(lower(btrim(COALESCE(t.import_payee_name_original, t.import_payee_name))), length(rr.condition)) = lower(rr.condition)
                   ELSE false
                 END))), false)`;

/** The row's original data, the SAME expression a metadata rule reads (`rename-apply.ts`). */
export const ROW_METADATA_SQL = `CASE WHEN cs.transaction_id IS NOT NULL THEN cs.raw_payload ELSE t.metadata END`;

const CANDIDATE_SELECT = `
  SELECT t.id, t.budget_id, t.account_id, a.name AS account_name,
         CASE WHEN a.type = 'creditCard' OR a.account_group = 'CREDIT' THEN 'card'
              WHEN a.type IN ('checking','savings','cash') THEN 'cash' ELSE 'other' END AS kind,
         (a.type = 'checking') AS checking,
         a.on_budget, t.amount::text AS amount, t.date::text AS date,
         t.category_id,
         (SELECT count(*) FROM subtransactions s WHERE s.transaction_id = t.id AND NOT s.deleted)::text AS split_count,
         t.transfer_account_id, t.transfer_transaction_id, t.payee_id, p.name AS payee_name,
         ${UNTOUCHED_LEDGER_SQL} AS untouched_ledger,
         CASE WHEN m.state = 'manual' AND m.released IS NOT NULL AND NOT EXISTS (SELECT 1 FROM transactions lg WHERE lg.id = (m.released->>'by') AND NOT lg.deleted) THEN NULL ELSE m.state END AS mark,
         a.connection_id, COALESCE(NULLIF(btrim(a.institution), ''), c.institution) AS institution,
         CASE WHEN ha.id IS NOT NULL AND NOT ha.deleted THEN h.account_id END AS hint_account_id
  FROM transactions t
  JOIN accounts a ON a.id = t.account_id
  LEFT JOIN connections c ON c.id = a.connection_id
  LEFT JOIN payees p ON p.id = t.payee_id
  LEFT JOIN transfer_marks m ON m.transaction_id = t.id
  LEFT JOIN transfer_hints h ON h.transaction_id = t.id
  LEFT JOIN accounts ha ON ha.id = h.account_id
  LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id`;

/**
 * Facts used to prefilter transfer candidates before hydrating their full
 * candidate shape: the predicates of the matcher's `considered` rule plus the
 * inputs structural pairing and strong bank evidence need.
 */
const CANDIDATE_FACTS = `
  WITH dismissed AS MATERIALIZED (
    SELECT transaction_id FROM public.transfer_marks
     WHERE budget_id = $1 AND state = 'dismissed'
  ), hints AS MATERIALIZED (
    SELECT h.transaction_id,
           CASE WHEN ha.id IS NOT NULL AND NOT ha.deleted THEN h.account_id END AS hint_account_id
      FROM public.transfer_hints h
      LEFT JOIN public.accounts ha ON ha.id = h.account_id
     WHERE h.budget_id = $1
  ), split_tx AS MATERIALIZED (
    SELECT DISTINCT transaction_id FROM public.subtransactions
     WHERE budget_id = $1 AND NOT deleted
  ), bank AS MATERIALIZED (
    SELECT transaction_id,
           raw_payload->>'category' AS category,
           raw_payload->>'operationType' AS operation_type
      FROM public.connection_transactions
     WHERE budget_id = $1
  )
  SELECT t.id, t.account_id, t.payee_id, t.amount::text AS amount, t.date::text AS date,
         CASE WHEN a.type = 'creditCard' OR a.account_group = 'CREDIT' THEN 'card' ELSE 'cash' END AS kind,
         h.hint_account_id,
         b.category,
         b.operation_type
    FROM public.transactions t
    JOIN public.accounts a ON a.id = t.account_id
    LEFT JOIN dismissed d ON d.transaction_id = t.id
    LEFT JOIN hints h ON h.transaction_id = t.id
    LEFT JOIN bank b ON b.transaction_id = t.id
    LEFT JOIN split_tx s ON s.transaction_id = t.id
   WHERE t.budget_id = $1
     AND NOT t.deleted AND NOT t.upcoming
     AND NOT a.deleted AND NOT a.closed
     AND t.transfer_account_id IS NULL AND t.transfer_transaction_id IS NULL
     AND t.category_id IS NULL
     AND a.on_budget
     AND (a.type = 'creditCard' OR a.account_group = 'CREDIT'
          OR a.type IN ('checking','savings','cash'))
     AND t.amount <> 0
     AND d.transaction_id IS NULL
     AND s.transaction_id IS NULL`;

interface CandidateFactsRow {
  id: string;
  account_id: string;
  payee_id: string | null;
  amount: string;
  date: string;
  kind: 'cash' | 'card';
  hint_account_id: string | null;
  category: string | null;
  operation_type: string | null;
}

interface CandidateFact {
  id: string;
  account_id: string;
  payee_id: string | null;
  amount: string;
  day: number;
  kind: 'cash' | 'card';
  hint_account_id: string | null;
  strong: boolean;
}

const DAY_MS = 86_400_000;

/** Whether two considered rows structurally fit (`structurallyFits` in the matcher), account rules aside. */
function structuralPair(a: CandidateFact, b: CandidateFact): boolean {
  if (a.account_id === b.account_id) return false;
  const aOut = a.amount.startsWith('-');
  if (aOut === b.amount.startsWith('-')) return false;
  if (Math.abs(a.day - b.day) > MAX_TRANSFER_DAYS_APART) return false;
  const out = aOut ? a : b;
  const inn = aOut ? b : a;
  const kinds = `${out.kind}>${inn.kind}`;
  if (kinds !== 'cash>cash' && kinds !== 'cash>card' && kinds !== 'card>card') return false;
  if (out.hint_account_id && out.hint_account_id !== inn.account_id) return false;
  if (inn.hint_account_id && inn.hint_account_id !== out.account_id) return false;
  return true;
}

/**
 * The subset of facts that can affect `planTransfers`: rows with a structural
 * partner, a transfer rule, or strong bank evidence. Everything else can never
 * appear in a suggestion or pending state.
 */
function keptCandidateIds(facts: readonly CandidateFactsRow[], rulePayees: ReadonlySet<string>): string[] {
  const buckets = new Map<string, { out: Map<number, CandidateFact[]>; in: Map<number, CandidateFact[]> }>();
  const parsed: CandidateFact[] = facts.map((row) => {
    const fact: CandidateFact = {
      id: row.id,
      account_id: row.account_id,
      payee_id: row.payee_id,
      amount: row.amount,
      day: Math.round(Date.parse(row.date.slice(0, 10)) / DAY_MS),
      kind: row.kind,
      hint_account_id: row.hint_account_id,
      strong: false,
    };
    const own = evidenceOf({ category: row.category, operationType: row.operation_type });
    fact.strong = own === 'strong' || (row.hint_account_id != null && own !== 'against');
    const absKey = row.amount.startsWith('-') ? row.amount.slice(1) : row.amount;
    let bucket = buckets.get(absKey);
    if (!bucket) buckets.set(absKey, (bucket = { out: new Map(), in: new Map() }));
    const side = row.amount.startsWith('-') ? bucket.out : bucket.in;
    const dayRows = side.get(fact.day);
    if (dayRows) dayRows.push(fact);
    else side.set(fact.day, [fact]);
    return fact;
  });

  const kept: string[] = [];
  for (const fact of parsed) {
    if ((fact.payee_id != null && rulePayees.has(fact.payee_id)) || fact.strong) {
      kept.push(fact.id);
      continue;
    }
    const absKey = fact.amount.startsWith('-') ? fact.amount.slice(1) : fact.amount;
    const bucket = buckets.get(absKey)!;
    const opposite = fact.amount.startsWith('-') ? bucket.in : bucket.out;
    for (let day = fact.day - MAX_TRANSFER_DAYS_APART; day <= fact.day + MAX_TRANSFER_DAYS_APART; day++) {
      const partners = opposite.get(day);
      if (partners?.some((partner) => structuralPair(fact, partner))) {
        kept.push(fact.id);
        break;
      }
    }
  }
  return kept;
}

/**
 * The budget's live, unlinked, uncategorized rows in open accounts that can
 * affect the transfer plan: rows with a structural partner, a payee transfer
 * rule, or strong bank evidence. Upcoming (future repeat) rows are left out.
 */
export async function listTransferCandidates(db: Queryable, budgetId: string): Promise<TransferCandidateSql[]> {
  const [rules, facts] = await Promise.all([
    db.query<{ id: string }>(
      `SELECT id FROM payees WHERE budget_id = $1 AND NOT deleted AND transfer_rule = 'account'`,
      [budgetId],
    ),
    db.query<CandidateFactsRow>(CANDIDATE_FACTS, [budgetId]),
  ]);
  const rulePayees = new Set(rules.rows.map((row) => row.id));
  const kept = keptCandidateIds(facts.rows, rulePayees);
  if (kept.length === 0) return [];
  const r = await db.query<TransferCandidateSql>(
    `${CANDIDATE_SELECT}
     WHERE t.budget_id = $1 AND t.id = ANY($2::text[])
       AND NOT t.deleted AND NOT t.upcoming AND NOT a.deleted AND NOT a.closed
       AND t.transfer_account_id IS NULL AND t.transfer_transaction_id IS NULL AND t.category_id IS NULL`,
    [budgetId, kept],
  );
  return r.rows;
}

/** Specific rows of the budget in the candidate shape (any state; missing ids are absent). */
export async function getTransferRows(db: Queryable, budgetId: string, ids: readonly string[]): Promise<TransferCandidateSql[]> {
  if (ids.length === 0) return [];
  const r = await db.query<TransferCandidateSql>(
    `${CANDIDATE_SELECT}
     WHERE t.budget_id = $1 AND t.id = ANY($2) AND NOT t.deleted AND NOT a.deleted`,
    [budgetId, ids],
  );
  return r.rows;
}

/** Specific rows that the unfiltered candidate query used to return (hydrates rule rows the prefilter drops). */
export async function getTransferCandidatesByIds(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
): Promise<TransferCandidateSql[]> {
  if (ids.length === 0) return [];
  const r = await db.query<TransferCandidateSql>(
    `${CANDIDATE_SELECT}
     WHERE t.budget_id = $1 AND t.id = ANY($2) AND NOT t.deleted AND NOT t.upcoming AND NOT a.deleted AND NOT a.closed
       AND t.transfer_account_id IS NULL AND t.transfer_transaction_id IS NULL AND t.category_id IS NULL`,
    [budgetId, ids],
  );
  return r.rows;
}

/** The stored metadata of each row (see ROW_METADATA_SQL); ids not found are absent. */
export async function listRowMetadata(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
): Promise<Map<string, unknown>> {
  if (ids.length === 0) return new Map();
  const r = await db.query<{ id: string; metadata: unknown }>(
    `SELECT t.id, ${ROW_METADATA_SQL} AS metadata
       FROM transactions t
       LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id
      WHERE t.budget_id = $1 AND t.id = ANY($2::text[])`,
    [budgetId, ids],
  );
  return new Map(r.rows.map((row) => [row.id, row.metadata]));
}

/**
 * The other leg of one transfer, as SQL. ONE rule for every place that looks for
 * it — a person's link, and the features that read the same pairs — so they
 * cannot disagree about what a pair is: a live, still-unlinked row, the exact
 * opposite amount, dated within the same window, never one marked "not a
 * transfer". Which account the row must sit in is the caller's own predicate.
 *
 * Aliases and placeholders are the caller's, so the same text serves a lookup by
 * parameter and a correlated subquery.
 */
export function freeCounterpart(refs: {
  /** Alias of the row that could be the other leg. */
  row: string;
  amount: string;
  date: string;
  days: string;
}): string {
  return `not ${refs.row}.deleted
      and not ${refs.row}.upcoming
      and ${refs.row}.amount = ${refs.amount}
      and ${refs.row}.transfer_account_id is null
      and ${refs.row}.transfer_transaction_id is null
      and ${refs.row}.date >= (${refs.date})::date - (${refs.days})::int
      and ${refs.row}.date <= (${refs.date})::date + (${refs.days})::int
      and not exists (
        select 1 from public.transfer_marks tm
         where tm.transaction_id = ${refs.row}.id and tm.state = 'dismissed'
      )`;
}

/** Rows of `accountId` that could be the other leg of `amount` around `date` (unlinked, live), closest first. */
export async function findCounterpartInAccount(
  db: Queryable,
  budgetId: string,
  accountId: string,
  amount: number,
  date: string,
  maxDays: number,
): Promise<string | undefined> {
  const r = await db.query<{ id: string }>(
    `SELECT t.id FROM transactions t
     WHERE t.budget_id = $1 AND t.account_id = $2
       AND ${freeCounterpart({ row: 't', amount: '$3', date: '$4', days: '$5' })}
     ORDER BY abs(t.date - $4::date), (t.category_id IS NOT NULL), t.date, t.id
     LIMIT 1`,
    [budgetId, accountId, amount, date, maxDays],
  );
  return r.rows[0]?.id;
}

/** Ids of `ids` that are live rows of the budget. */
export async function liveTransactionIdsInBudget(db: Queryable, budgetId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const r = await db.query<{ id: string }>(
    'SELECT id FROM transactions WHERE budget_id = $1 AND id = ANY($2) AND NOT deleted',
    [budgetId, ids],
  );
  return new Set(r.rows.map((row) => row.id));
}

// ---- payee rules --------------------------------------------------------------

/** A payee's transfer answer (`transfer_rule = 'account'`, budget-oe8f) as the matcher reads it. */
export interface TransferRuleSql {
  payee_id: string;
  account_id: string | null;
}

/** The budget's live payees that have a transfer answer. */
export async function listTransferRules(db: Queryable, budgetId: string): Promise<TransferRuleSql[]> {
  const r = await db.query<TransferRuleSql>(
    `SELECT p.id AS payee_id, p.transfer_rule_account_id AS account_id
       FROM payees p WHERE p.budget_id = $1 AND NOT p.deleted AND p.transfer_rule = 'account'`,
    [budgetId],
  );
  return r.rows;
}

// ---- marks ----------------------------------------------------------------------

export async function setTransferMarks(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
  // A stored state: undo puts back exactly the mark an accept replaced, which may be an old `outside`.
  state: StoredTransferMark | null,
): Promise<number> {
  if (ids.length === 0) return 0;
  if (state === null) {
    const r = await db.query('DELETE FROM transfer_marks WHERE budget_id = $1 AND transaction_id = ANY($2)', [budgetId, ids]);
    return r.rowCount ?? 0;
  }
  const r = await db.query(
    `INSERT INTO transfer_marks (transaction_id, budget_id, state)
     SELECT id, budget_id, $3 FROM transactions WHERE budget_id = $1 AND id = ANY($2)
     ON CONFLICT (transaction_id) DO UPDATE SET state = EXCLUDED.state, released = NULL, created_at = now()`,
    [budgetId, ids, state],
  );
  return r.rowCount ?? 0;
}

// ---- links ----------------------------------------------------------------------

export interface TransferLinkSql {
  transaction_id: string;
  peer_transaction_id: string;
  method: 'auto' | 'rule' | 'user';
  prev_payee_id: string | null;
  prev_category_id: string | null;
  prev_blocked: boolean | null;
  created_mirror: boolean;
}

/** Point both legs at each other with their transfer payees; categories cleared (both accounts on budget). */
export async function writeTransferLeg(
  db: Queryable,
  legId: string,
  peerAccountId: string,
  peerId: string,
  payeeId: string,
  opts: { clearCategory?: boolean } = {},
): Promise<void> {
  await db.query(
    `UPDATE transactions SET transfer_account_id = $2, transfer_transaction_id = $3, payee_id = $4,
            category_id = CASE WHEN $5 THEN NULL ELSE category_id END WHERE id = $1`,
    [legId, peerAccountId, peerId, payeeId, opts.clearCategory ?? true],
  );
}

export async function insertTransferLink(db: Queryable, budgetId: string, link: TransferLinkSql): Promise<void> {
  await db.query(
    `INSERT INTO transfer_links
       (transaction_id, budget_id, peer_transaction_id, method, prev_payee_id, prev_category_id, prev_blocked, created_mirror)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (transaction_id) DO UPDATE SET peer_transaction_id = EXCLUDED.peer_transaction_id,
       method = EXCLUDED.method, prev_payee_id = EXCLUDED.prev_payee_id, prev_category_id = EXCLUDED.prev_category_id,
       prev_blocked = EXCLUDED.prev_blocked, created_mirror = EXCLUDED.created_mirror, created_at = now()`,
    [
      link.transaction_id,
      budgetId,
      link.peer_transaction_id,
      link.method,
      link.prev_payee_id,
      link.prev_category_id,
      link.prev_blocked,
      link.created_mirror,
    ],
  );
}

/** Link records of `ids` and of their peers. */
export async function getTransferLinks(db: Queryable, budgetId: string, ids: readonly string[]): Promise<TransferLinkSql[]> {
  if (ids.length === 0) return [];
  const r = await db.query<TransferLinkSql>(
    `SELECT transaction_id, peer_transaction_id, method, prev_payee_id, prev_category_id, prev_blocked, created_mirror
     FROM transfer_links
     WHERE budget_id = $1 AND (transaction_id = ANY($2) OR peer_transaction_id = ANY($2))`,
    [budgetId, ids],
  );
  return r.rows;
}

export async function deleteTransferLinks(db: Queryable, budgetId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query('DELETE FROM transfer_links WHERE budget_id = $1 AND transaction_id = ANY($2)', [budgetId, ids]);
}

/** Restore a leg's pre-link payee and category and drop its transfer pointers. */
export async function restoreUnlinkedLeg(
  db: Queryable,
  legId: string,
  prev: { payeeId: string | null; categoryId: string | null },
): Promise<void> {
  await db.query(
    `UPDATE transactions SET transfer_account_id = NULL, transfer_transaction_id = NULL, payee_id = $2, category_id = $3 WHERE id = $1`,
    [legId, prev.payeeId, prev.categoryId],
  );
}

/** Who linked each still-linked leg of the budget (rows whose link record matches their pointers). */
export async function listTransferLinkMethods(db: Queryable, budgetId: string): Promise<Map<string, 'auto' | 'rule' | 'user'>> {
  const r = await db.query<{ transaction_id: string; method: 'auto' | 'rule' | 'user' }>(
    `SELECT l.transaction_id, l.method FROM transfer_links l
     JOIN transactions t ON t.id = l.transaction_id
     WHERE l.budget_id = $1 AND NOT t.deleted AND t.transfer_transaction_id = l.peer_transaction_id`,
    [budgetId],
  );
  return new Map(r.rows.map((row) => [row.transaction_id, row.method]));
}

/** The live transfer pointers of `ids` (to tell a still-linked pair from a stale record). */
export async function getTransferPointers(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
): Promise<Map<string, { account_id: string; amount: string; cleared: 'cleared' | 'uncleared' | 'reconciled'; transfer_transaction_id: string | null; deleted: boolean }>> {
  if (ids.length === 0) return new Map();
  const r = await db.query(
    `SELECT id, account_id, amount, cleared, transfer_transaction_id, deleted FROM transactions WHERE budget_id = $1 AND id = ANY($2)`,
    [budgetId, ids],
  );
  return new Map(r.rows.map((row) => [row.id as string, row]));
}

/** A live account of the budget with what linking needs; undefined when absent. */
export async function getTransferAccount(
  db: Queryable,
  budgetId: string,
  accountId: string,
): Promise<{ id: string; name: string; on_budget: boolean; closed: boolean } | undefined> {
  const r = await db.query<{ id: string; name: string; on_budget: boolean; closed: boolean }>(
    'SELECT id, name, on_budget, closed FROM accounts WHERE id = $1 AND budget_id = $2 AND NOT deleted',
    [accountId, budgetId],
  );
  return r.rows[0];
}

// ---- hints ----------------------------------------------------------------------

/** Remember which account an imported row's payee text pointed at (one per row). */
export async function setTransferHint(db: Queryable, budgetId: string, transactionId: string, accountId: string): Promise<void> {
  await db.query(
    `INSERT INTO transfer_hints (transaction_id, budget_id, account_id)
     SELECT id, budget_id, $3 FROM transactions WHERE id = $1 AND budget_id = $2
     ON CONFLICT (transaction_id) DO UPDATE SET account_id = EXCLUDED.account_id, created_at = now()`,
    [transactionId, budgetId, accountId],
  );
}

/** Drop the hints of rows that were linked (the link is the answer). */
export async function clearTransferHints(db: Queryable, budgetId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query('DELETE FROM transfer_hints WHERE budget_id = $1 AND transaction_id = ANY($2)', [budgetId, ids]);
}

// ---- categories on pairs ----------------------------------------------------------

/**
 * A leg of a transfer between two on-budget accounts carries no category
 * ("category not needed"), whatever wrote it. A leg is a row whose transfer
 * pointer names an on-budget peer account; a payee-only row with no pointers
 * (written by main or the other app) is not a pair here and is left as it is,
 * and a leg to an off-budget account keeps its category. Returns how many rows
 * were cleared.
 */
export async function clearCategoryOfOnBudgetTransfers(db: Queryable, budgetId: string, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const r = await db.query(
    `UPDATE transactions t SET category_id = NULL
      WHERE t.id = ANY($2) AND t.budget_id = $1 AND t.category_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM accounts own WHERE own.id = t.account_id AND own.on_budget)
        AND EXISTS (
          SELECT 1 FROM accounts peer
           WHERE peer.budget_id = t.budget_id AND peer.on_budget
             AND peer.id = t.transfer_account_id)`,
    [budgetId, ids],
  );
  return r.rowCount ?? 0;
}

// ---- releasing legs ----------------------------------------------------

/** The link record of one leg (the undo record of the matcher / a person's link), if any. */
export async function getTransferLink(db: Queryable, budgetId: string, transactionId: string): Promise<TransferLinkSql | undefined> {
  const r = await db.query<TransferLinkSql>(
    `SELECT transaction_id, peer_transaction_id, method, prev_payee_id, prev_category_id, prev_blocked, created_mirror
     FROM transfer_links WHERE budget_id = $1 AND transaction_id = $2`,
    [budgetId, transactionId],
  );
  return r.rows[0];
}

/** What releasing a leg's mirror needs to know about the mirror row. */
export interface MirrorFacts {
  id: string;
  account_id: string;
  import_id: string | null;
  import_payee_name: string | null;
  upcoming: boolean;
}

/** A live row of the budget in the shape `releaseMirror` needs; undefined when absent or deleted. */
export async function getMirrorFacts(db: Queryable, budgetId: string, id: string): Promise<MirrorFacts | undefined> {
  const r = await db.query<MirrorFacts>(
    `SELECT id, account_id, import_id, import_payee_name, upcoming FROM transactions
     WHERE id = $1 AND budget_id = $2 AND NOT deleted`,
    [id, budgetId],
  );
  return r.rows[0];
}

/** The user-facing fields of a row (compared against the snapshot of a release). */
export interface RowFields {
  id: string;
  account_id: string;
  amount: string;
  date: string;
  memo: string | null;
  flag_color: string | null;
  flag_name: string | null;
  approved: boolean;
  cleared: 'cleared' | 'uncleared' | 'reconciled';
  payee_id: string | null;
  category_id: string | null;
  deleted: boolean;
}

export async function getRowFields(db: Queryable, budgetId: string, id: string): Promise<RowFields | undefined> {
  const r = await db.query<RowFields>(
    `SELECT id, account_id, amount::text AS amount, date::text AS date, memo, flag_color, flag_name, approved, cleared,
            payee_id, category_id, deleted
       FROM transactions WHERE id = $1 AND budget_id = $2`,
    [id, budgetId],
  );
  return r.rows[0];
}

/** What a released bank row looked like at the release (compared before it is re-linked). */
export interface ReleaseSnapshot {
  by: string;
  payee_id: string | null;
  category_id: string | null;
  date: string;
  amount: string;
  memo: string | null;
  flag_color: string | null;
  flag_name: string | null;
  approved: boolean;
  cleared: string;
}

/**
 * A leg released a bank row: mark it 'manual' (suggested, never auto-linked, as
 * after an unlink) and remember which leg released it and what the row looked
 * like. Any later write of the mark by someone else clears the record.
 */
export async function markReleased(db: Queryable, budgetId: string, row: RowFields, byLegId: string): Promise<void> {
  const snapshot: ReleaseSnapshot = {
    by: byLegId,
    payee_id: row.payee_id,
    category_id: row.category_id,
    date: row.date,
    amount: row.amount,
    memo: row.memo,
    flag_color: row.flag_color,
    flag_name: row.flag_name,
    approved: row.approved,
    cleared: row.cleared,
  };
  await db.query(
    `INSERT INTO transfer_marks (transaction_id, budget_id, state, released)
     VALUES ($1, $2, 'manual', $3)
     ON CONFLICT (transaction_id) DO UPDATE SET state = 'manual', released = EXCLUDED.released, created_at = now()`,
    [row.id, budgetId, JSON.stringify(snapshot)],
  );
}

/**
 * The bank row THIS leg released (see `markReleased`) if it is still exactly as
 * the release left it: live, same account and opposite amount, unlinked, not
 * categorized or split, still marked 'manual' by that release (a later unlink,
 * "not a transfer" or link replaced the mark and with it the record) and with
 * no field changed since (payee, date, memo, flag, approval, cleared state).
 */
export async function findReleasedBankRow(
  db: Queryable,
  budgetId: string,
  legId: string,
  accountId: string,
  amount: number,
): Promise<string | undefined> {
  const r = await db.query<{ id: string; released: ReleaseSnapshot }>(
    `SELECT t.id, m.released FROM transfer_marks m JOIN transactions t ON t.id = m.transaction_id
      WHERE m.budget_id = $1 AND m.state = 'manual' AND m.released->>'by' = $2
        AND t.budget_id = $1 AND t.account_id = $3 AND NOT t.deleted AND NOT t.upcoming AND t.import_id IS NOT NULL
        AND t.amount = $4 AND t.transfer_account_id IS NULL AND t.transfer_transaction_id IS NULL AND t.category_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM subtransactions s WHERE s.transaction_id = t.id AND NOT s.deleted)`,
    [budgetId, legId, accountId, amount],
  );
  if (r.rows.length !== 1) return undefined;
  const found = r.rows[0]!;
  const now = await getRowFields(db, budgetId, found.id);
  const was = found.released;
  const same =
    now &&
    now.payee_id === was.payee_id &&
    now.category_id === was.category_id &&
    now.date === was.date &&
    now.amount === was.amount &&
    now.memo === was.memo &&
    now.flag_color === was.flag_color &&
    now.flag_name === was.flag_name &&
    now.approved === was.approved &&
    now.cleared === was.cleared;
  return same ? found.id : undefined;
}

// ---- assignments (budget-dldp) ------------------------------------------------------

/** The "not a transfer" mark and import hint of each of these rows, before an assignment changes them. */
export async function getMarksAndHints(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
): Promise<Map<string, { mark: StoredTransferMark | null; hint: string | null }>> {
  if (ids.length === 0) return new Map();
  const r = await db.query<{ id: string; mark: StoredTransferMark | null; hint: string | null }>(
    `SELECT t.id, m.state AS mark, h.account_id AS hint
       FROM transactions t
       LEFT JOIN transfer_marks m ON m.transaction_id = t.id
       LEFT JOIN transfer_hints h ON h.transaction_id = t.id
      WHERE t.budget_id = $1 AND t.id = ANY($2::text[])`,
    [budgetId, ids],
  );
  return new Map(r.rows.map((row) => [row.id, { mark: row.mark, hint: row.hint }]));
}

/**
 * Record one step the person can take back. An assign step names the account
 * its rows went to; an answer step (budget-oe8f) names the payee and, when the
 * answer is a category, that category (`accountId` is then the transfer
 * answer's optional default account, or null).
 */
export async function insertAssignment(
  db: Queryable,
  budgetId: string,
  a: { accountId: string | null; payeeId?: string | null; categoryId?: string | null; ruleId: string | null; ruleCreated: boolean },
  rows: readonly {
    transactionId: string;
    prevMark: StoredTransferMark | null;
    prevHint: string | null;
    prevCategoryId?: string | null;
  }[],
): Promise<string> {
  const r = await db.query<{ id: string }>(
    `INSERT INTO transfer_assignments (budget_id, account_id, payee_id, category_id, rule_id, rule_created)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [budgetId, a.accountId, a.payeeId ?? null, a.categoryId ?? null, a.ruleId, a.ruleCreated],
  );
  const id = r.rows[0].id;
  await db.query(
    `INSERT INTO transfer_assignment_rows (assignment_id, transaction_id, budget_id, prev_mark, prev_hint_account_id, prev_category_id, counterpart_id)
     SELECT $1, v.id, $2, v.mark, v.hint, v.category, t.transfer_transaction_id
       FROM unnest($3::text[], $4::text[], $5::text[], $6::text[]) AS v(id, mark, hint, category)
       JOIN transactions t ON t.id = v.id AND t.budget_id = $2`,
    [
      id,
      budgetId,
      rows.map((x) => x.transactionId),
      rows.map((x) => x.prevMark),
      rows.map((x) => x.prevHint),
      rows.map((x) => x.prevCategoryId ?? null),
    ],
  );
  return id;
}

export interface AssignmentSql {
  id: string;
  account_id: string | null;
  /** Answer steps only: the payee whose answer was applied. */
  payee_id: string | null;
  /** Answer steps with a category answer: the category the rows were filled with. */
  category_id: string | null;
  rule_id: string | null;
  rule_created: boolean;
  undone: boolean;
}

/** One assignment of the budget, locked (an undo); undefined when it is another budget's or absent. */
export async function lockAssignment(db: Queryable, budgetId: string, id: string): Promise<AssignmentSql | undefined> {
  const r = await db.query<AssignmentSql>(
    `SELECT id, account_id, payee_id, category_id, rule_id, rule_created, undone_at IS NOT NULL AS undone
       FROM transfer_assignments WHERE budget_id = $1 AND id = $2 FOR UPDATE`,
    [budgetId, id],
  );
  return r.rows[0];
}

/**
 * Does a row still hold what the step did? A transfer step (assign or answer):
 * still linked to the very row the step linked it to (`x.counterpart_id`,
 * recorded when the step was written), so a row the person re-linked by hand
 * is theirs. A category answer: still carrying that category for the same
 * payee (a row moved to another payee is theirs). Alias `a` the step, `x` the
 * step's row, `t` the transaction.
 */
export const STILL_HOLDS_STEP = `(NOT t.deleted AND CASE
   WHEN a.category_id IS NOT NULL THEN
     t.category_id = a.category_id
     AND (a.payee_id IS NULL OR t.payee_id = a.payee_id)
   ELSE t.transfer_transaction_id = x.counterpart_id
 END)`;

export interface AssignmentRowSql {
  transaction_id: string;
  prev_mark: StoredTransferMark | null;
  prev_hint_account_id: string | null;
  /** The category the row had before an answer step filled it (null for the rows an answer may fill). */
  prev_category_id: string | null;
  /** Live and still holding what the step did ({@link STILL_HOLDS_STEP}). */
  still_linked: boolean;
}

export async function listAssignmentRows(db: Queryable, budgetId: string, assignmentId: string): Promise<AssignmentRowSql[]> {
  const r = await db.query<AssignmentRowSql>(
    `SELECT x.transaction_id, x.prev_mark, x.prev_hint_account_id, x.prev_category_id,
            ${STILL_HOLDS_STEP} AS still_linked
       FROM transfer_assignment_rows x
       JOIN transfer_assignments a ON a.id = x.assignment_id
       JOIN transactions t ON t.id = x.transaction_id
      WHERE x.budget_id = $1 AND x.assignment_id = $2
      ORDER BY x.transaction_id`,
    [budgetId, assignmentId],
  );
  return r.rows;
}

export async function markAssignmentUndone(db: Queryable, budgetId: string, id: string): Promise<void> {
  await db.query('UPDATE transfer_assignments SET undone_at = now() WHERE budget_id = $1 AND id = $2', [budgetId, id]);
}

export interface AssignmentListSql {
  id: string;
  created_at: string;
  /** `assign` = rows assigned to an account, `answer` = a payee's standing answer applied. */
  kind: 'assign' | 'answer';
  account_id: string | null;
  account_name: string | null;
  payee_id: string | null;
  payee_name: string | null;
  category_id: string | null;
  category_name: string | null;
  source_account_id: string | null;
  source_account_name: string | null;
  text: string | null;
  rows: number;
  still_linked: number;
  amount: string;
  rule_kept: boolean;
}

/** The budget's steps not undone, newest first (at most `limit`); `accountId` keeps those touching it on either side. */
export async function listAssignments(db: Queryable, budgetId: string, accountId: string | null, limit: number): Promise<AssignmentListSql[]> {
  const r = await db.query<AssignmentListSql>(
    `SELECT a.id, to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at,
            CASE WHEN a.payee_id IS NULL THEN 'assign' ELSE 'answer' END AS kind,
            a.account_id, acc.name AS account_name,
            a.payee_id, pay.name AS payee_name, a.category_id, cat.name AS category_name,
            src.account_id AS source_account_id, sacc.name AS source_account_name,
            COALESCE(rr.condition, src.text) AS text, stats.rows, stats.still_linked, stats.amount::text AS amount,
            (a.rule_created AND rr.id IS NOT NULL) AS rule_kept
       FROM transfer_assignments a
       LEFT JOIN accounts acc ON acc.id = a.account_id
       LEFT JOIN payees pay ON pay.id = a.payee_id AND pay.budget_id = a.budget_id
       LEFT JOIN categories cat ON cat.id = a.category_id AND cat.budget_id = a.budget_id
       LEFT JOIN payee_renaming_rules rr ON rr.id = a.rule_id AND rr.budget_id = a.budget_id
       LEFT JOIN LATERAL (
         SELECT t.account_id, NULLIF(btrim(COALESCE(t.import_payee_name_original, t.import_payee_name, p.name, '')), '') AS text
           FROM transfer_assignment_rows x JOIN transactions t ON t.id = x.transaction_id LEFT JOIN payees p ON p.id = t.payee_id
          WHERE x.assignment_id = a.id ORDER BY t.date DESC, t.id LIMIT 1) src ON true
       LEFT JOIN accounts sacc ON sacc.id = src.account_id
       CROSS JOIN LATERAL (
         SELECT count(*)::int AS rows,
                (count(*) FILTER (WHERE ${STILL_HOLDS_STEP}))::int AS still_linked,
                COALESCE(sum(t.amount) FILTER (WHERE ${STILL_HOLDS_STEP}), 0) AS amount
           FROM transfer_assignment_rows x JOIN transactions t ON t.id = x.transaction_id
          WHERE x.assignment_id = a.id) stats
      WHERE a.budget_id = $1 AND a.undone_at IS NULL
        AND ($2::text IS NULL OR a.account_id = $2 OR src.account_id = $2)
      ORDER BY a.created_at DESC, a.id
      LIMIT $3`,
    [budgetId, accountId, limit],
  );
  return r.rows;
}

/**
 * The steps that applied THIS payee's standing answer and were not taken back
 * (newest first): changing an answer re-opens what the previous one filled, by
 * undoing them (budget-oe8f).
 */
export async function listPayeeAnswerSteps(db: Queryable, budgetId: string, payeeId: string): Promise<string[]> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM transfer_assignments
      WHERE budget_id = $1 AND payee_id = $2 AND undone_at IS NULL
      ORDER BY created_at DESC, id`,
    [budgetId, payeeId],
  );
  return r.rows.map((x) => x.id);
}

