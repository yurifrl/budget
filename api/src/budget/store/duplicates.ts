/**
 * Budget store: potential duplicates (budget-slqx). SQL only; every function
 * takes a Queryable and every statement is scoped by budget_id.
 */
import type { Queryable } from '../../core/db';
import { insideBudget, TRANSFER_PAIR_DAYS, type TransferLinkSql } from './transfers';

export interface DuplicatePairSql {
  source: 'created' | 'by_hand';
  account_id: string;
  account_name: string;
  reconciliation_id: string;
  reconciliation_date: string;
  reconciliation_amount: string;
  reconciliation_payee_id: string | null;
  reconciliation_payee_name: string | null;
  bank_id: string;
  bank_date: string;
  bank_amount: string;
  bank_payee_id: string | null;
  bank_payee_name: string | null;
  other_account_id: string | null;
  other_account_name: string | null;
  other_side_waits: boolean;
  loses_category_id: string | null;
  reconciliation_memo: string | null;
  bank_memo: string | null;
}

/** Did the row come from a bank or a file? */
const fromBank = (row: string) =>
  `(${row}.import_id IS NOT NULL OR EXISTS (SELECT 1 FROM connection_transactions ct WHERE ct.transaction_id = ${row}.id))`;
const isSplit = (row: string) => `EXISTS (SELECT 1 FROM subtransactions s WHERE s.transaction_id = ${row}.id AND NOT s.deleted)`;

/**
 * ONE rule for what a potential duplicate is, for the list and for the decisions, which check it again under lock: `r` is one side
 * of a transfer that is not from the bank and `k` a bank row of the same account and amount without another side.
 *  - `r` was created by the app (`reconciliation_transfer`), or entered by hand; never one the person reconciled. A hand row is a
 *    complete transfer without a split.
 *  - `k` is no transfer yet, or waits for the other account of `r` (budget-hl7l). Next to a hand row it is also one nobody decided
 *    about (UNDECIDED): no category of its own, no split, no "not a transfer" mark.
 * The rule has a part about `r`, a part about `k` and a part about the two together. $1 is the budget.
 */
const IS_NOT_FROM_BANK = `r.budget_id = $1 AND NOT r.deleted AND NOT r.upcoming
        AND r.transfer_account_id IS NOT NULL AND r.cleared <> 'reconciled'
        AND (r.transfer_transaction_id IS NULL OR EXISTS (
          SELECT 1 FROM transactions o
           WHERE o.id = r.transfer_transaction_id AND o.budget_id = r.budget_id AND o.account_id = r.transfer_account_id
             AND o.transfer_transaction_id = r.id AND NOT o.deleted AND NOT o.upcoming))
        AND (r.reconciliation_transfer OR (
          r.transfer_transaction_id IS NOT NULL AND NOT ${fromBank('r')} AND NOT ${isSplit('r')}))
        AND EXISTS (SELECT 1 FROM accounts live WHERE live.id = r.account_id AND live.budget_id = r.budget_id AND NOT live.deleted)`;

const IS_BANK_ROW_ALONE = `k.budget_id = $1 AND NOT k.deleted AND NOT k.upcoming AND NOT k.reconciliation_transfer
        AND k.transfer_transaction_id IS NULL AND ${fromBank('k')}`;

const UNDECIDED = `((k.category_id IS NULL OR k.transfer_account_id IS NOT NULL) AND NOT ${isSplit('k')}
          AND NOT EXISTS (SELECT 1 FROM transfer_marks m WHERE m.transaction_id = k.id AND m.state = 'dismissed'))`;

/** Same account and amount are compared next to this. `days` is the parameter with the days the two may be apart. */
const belongTogether = (undecided: string, days: string) => `k.id <> r.id
        AND (k.transfer_account_id IS NULL OR k.transfer_account_id = r.transfer_account_id)
        AND k.date BETWEEN r.date - ${days}::int AND r.date + ${days}::int
        AND (r.reconciliation_transfer OR ${undecided})`;

/**
 * The potential duplicates of the budget, closest date first; those with a live dismissal are hidden.
 *
 * The FULL JOIN is on purpose: Postgres can only run it with a hash or a sorted merge. As an inner join, with the statistics from
 * before a large import, it compared every `r` with every bank row of the budget, which took minutes. So `same` only marks the
 * duplicates: a WHERE next to the FULL JOIN would make it an inner join again.
 */
export async function listDuplicatePairs(db: Queryable, budgetId: string): Promise<DuplicatePairSql[]> {
  const r = await db.query<DuplicatePairSql>(
    `WITH r AS MATERIALIZED (
       SELECT r.id, r.account_id, r.amount, r.date, r.payee_id, r.memo, r.transfer_account_id, r.reconciliation_transfer,
              r.transfer_transaction_id IS NULL AS waits, ${insideBudget('r', 'r.transfer_account_id')} AS inside
         FROM transactions r WHERE ${IS_NOT_FROM_BANK}),
     k AS MATERIALIZED (
       SELECT k.id, k.account_id, k.amount, k.date, k.payee_id, k.category_id, k.memo, k.transfer_account_id, ${UNDECIDED} AS undecided
         FROM transactions k WHERE ${IS_BANK_ROW_ALONE}),
     same AS MATERIALIZED (
       SELECT r.id, r.account_id, r.amount, r.date, r.payee_id, r.transfer_account_id, r.reconciliation_transfer, r.waits,
              CASE WHEN r.inside THEN k.category_id END AS loses_category_id, k.id AS bank_id, k.date AS bank_date, k.payee_id AS bank_payee_id,
              r.memo, k.memo AS bank_memo,
              ${belongTogether('k.undecided', '$2')} AS is_duplicate
         FROM r FULL JOIN k ON k.account_id = r.account_id AND k.amount = r.amount)
     SELECT CASE WHEN d.reconciliation_transfer THEN 'created' ELSE 'by_hand' END AS source,
            d.account_id,
            a.name AS account_name,
            d.id AS reconciliation_id,
            d.date::text AS reconciliation_date,
            d.amount::text AS reconciliation_amount,
            d.payee_id AS reconciliation_payee_id,
            pr.name AS reconciliation_payee_name,
            d.bank_id,
            d.bank_date::text AS bank_date,
            d.amount::text AS bank_amount,
            d.bank_payee_id,
            pk.name AS bank_payee_name,
            d.transfer_account_id AS other_account_id,
            oa.name AS other_account_name,
            d.waits AS other_side_waits,
            d.loses_category_id,
            d.memo AS reconciliation_memo,
            d.bank_memo
       FROM same d
       JOIN accounts a ON a.id = d.account_id
       LEFT JOIN payees pr ON pr.id = d.payee_id AND pr.budget_id = $1
       LEFT JOIN payees pk ON pk.id = d.bank_payee_id AND pk.budget_id = $1
       LEFT JOIN accounts oa ON oa.id = d.transfer_account_id AND oa.budget_id = $1
      WHERE d.is_duplicate
        AND NOT EXISTS (
          SELECT 1 FROM duplicate_steps s
           WHERE s.budget_id = $1
             AND s.reconciliation_id = d.id
             AND s.bank_transaction_id = d.bank_id
             AND s.kind = 'dismiss'
             AND s.undone_at IS NULL
        )
      ORDER BY ABS(d.bank_date - d.date), d.date DESC, d.id, d.bank_date DESC, d.bank_id`,
    [budgetId, TRANSFER_PAIR_DAYS],
  );
  return r.rows;
}

/** Are these two rows (still) a potential duplicate, dismissed or not? Lock them and the transfer's other side first. */
export async function isDuplicatePair(db: Queryable, budgetId: string, reconciliationId: string, bankTransactionId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM transactions r JOIN transactions k ON k.account_id = r.account_id AND k.amount = r.amount
      WHERE r.id = $3 AND k.id = $4 AND ${IS_NOT_FROM_BANK} AND ${IS_BANK_ROW_ALONE} AND ${belongTogether(UNDECIDED, '$2')}`,
    [budgetId, TRANSFER_PAIR_DAYS, reconciliationId, bankTransactionId],
  );
  return r.rows.length > 0;
}

// ---- the same transfer twice (budget-cxvi) ----------------------------------

/** A transfer entered by hand (`hand_*`) next to the same one from the bank (`bank_*`), each with its money-out and money-in row. */
export interface DoubleTransferSql {
  from_account_id: string;
  from_account_name: string;
  to_account_id: string;
  to_account_name: string;
  amount: string;
  hand_out_id: string;
  hand_out_date: string;
  hand_in_id: string;
  hand_in_date: string;
  bank_out_id: string;
  bank_out_date: string;
  bank_in_id: string;
  bank_in_date: string;
  dismissed: boolean;
  /** The bank row of that side gets the category of the row entered by hand. */
  gives_out_category: boolean;
  gives_in_category: boolean;
  /** The category of the row entered by hand that the bank row cannot take over. */
  loses_category_id: string | null;
  hand_out_memo: string | null;
  hand_in_memo: string | null;
  bank_out_memo: string | null;
  bank_in_memo: string | null;
}

/**
 * Every transfer entered by hand next to every one from the bank that may be the same, closest dates first: the same two accounts,
 * direction and amount, each side within the days of a transfer. Both rows of the one are from the bank and both of the other are
 * not, nor reconciled or split. A transfer from the bank that was kept in place of one entered by hand is not offered again: it is one transfer, and
 * the next one entered by hand is probably a second one. With `only`, just these two money-out rows: the decisions ask again under lock with the same rule.
 * The FULL JOIN is there for the reason given at `listDuplicatePairs`, and OFFSET 0 so that the other side is looked up by its id.
 */
export async function listDoubleTransfers(
  db: Queryable,
  budgetId: string,
  only: { handOutId: string; bankOutId: string } | null = null,
): Promise<DoubleTransferSql[]> {
  const r = await db.query<DoubleTransferSql>(
    `WITH transfers AS MATERIALIZED (
       SELECT o.id AS out_id, o.date AS out_date, o.account_id AS from_id, i.id AS in_id, i.date AS in_date, i.account_id AS to_id,
              i.amount, ${fromBank('o')} AS out_from_bank, ${fromBank('i')} AS in_from_bank,
              o.cleared = 'reconciled' OR i.cleared = 'reconciled' AS reconciled,
              o.category_id AS out_category, i.category_id AS in_category, ${isSplit('o')} AS out_split, ${isSplit('i')} AS in_split,
              ${insideBudget('o', 'o.transfer_account_id')} AS inside, o.memo AS out_memo, i.memo AS in_memo
         FROM transactions o
        CROSS JOIN LATERAL (SELECT * FROM transactions other WHERE other.id = o.transfer_transaction_id OFFSET 0) i
        WHERE o.budget_id = $1 AND i.budget_id = $1 AND o.amount < 0 AND i.amount = -o.amount AND i.transfer_transaction_id = o.id
          AND i.account_id = o.transfer_account_id AND i.transfer_account_id = o.account_id
          AND NOT o.deleted AND NOT i.deleted AND NOT o.upcoming AND NOT i.upcoming
          AND ($3::text IS NULL OR o.id IN ($3, $4))),
     hand AS MATERIALIZED (SELECT * FROM transfers WHERE NOT out_from_bank AND NOT in_from_bank AND NOT reconciled AND NOT out_split AND NOT in_split),
     bank AS MATERIALIZED (
       SELECT * FROM transfers WHERE out_from_bank AND in_from_bank AND NOT EXISTS (
         SELECT 1 FROM duplicate_steps used JOIN transactions r ON r.id = used.reconciliation_id AND NOT r.reconciliation_transfer
          WHERE used.budget_id = $1 AND used.bank_transaction_id IN (transfers.out_id, transfers.in_id)
            AND used.kind IN ('keep', 'keep_pair') AND used.undone_at IS NULL)),
     same AS MATERIALIZED (
       SELECT hand.from_id, hand.to_id, hand.amount,
              hand.out_id AS hand_out_id, hand.out_date AS hand_out_date, hand.in_id AS hand_in_id, hand.in_date AS hand_in_date,
              bank.out_id AS bank_out_id, bank.out_date AS bank_out_date, bank.in_id AS bank_in_id, bank.in_date AS bank_in_date,
              hand.out_memo AS hand_out_memo, hand.in_memo AS hand_in_memo, bank.out_memo AS bank_out_memo, bank.in_memo AS bank_in_memo,
              hand.out_category, hand.in_category, bank.out_category AS bank_out_category, bank.in_category AS bank_in_category,
              hand.out_category IS NOT NULL AND bank.out_category IS NULL AND NOT bank.out_split AND NOT bank.inside AS gives_out,
              hand.in_category IS NOT NULL AND bank.in_category IS NULL AND NOT bank.in_split AND NOT bank.inside AS gives_in,
              ABS(bank.out_date - hand.out_date) AS out_days, ABS(bank.in_date - hand.in_date) AS in_days
         FROM hand FULL JOIN bank ON bank.from_id = hand.from_id AND bank.to_id = hand.to_id AND bank.amount = hand.amount)
     SELECT s.from_id AS from_account_id, f.name AS from_account_name, s.to_id AS to_account_id, t.name AS to_account_name,
            s.amount::text AS amount,
            s.hand_out_id, s.hand_out_date::text AS hand_out_date, s.hand_in_id, s.hand_in_date::text AS hand_in_date,
            s.bank_out_id, s.bank_out_date::text AS bank_out_date, s.bank_in_id, s.bank_in_date::text AS bank_in_date,
            EXISTS (SELECT 1 FROM duplicate_steps d
                     WHERE d.budget_id = $1 AND d.reconciliation_id = s.hand_out_id AND d.bank_transaction_id = s.bank_out_id
                       AND d.kind = 'dismiss' AND d.undone_at IS NULL) AS dismissed,
            s.gives_out AS gives_out_category, s.gives_in AS gives_in_category, s.hand_out_memo, s.hand_in_memo, s.bank_out_memo, s.bank_in_memo,
            CASE WHEN NOT s.gives_out AND s.out_category IS DISTINCT FROM s.bank_out_category AND s.out_category IS NOT NULL THEN s.out_category
                 WHEN NOT s.gives_in AND s.in_category IS DISTINCT FROM s.bank_in_category THEN s.in_category END AS loses_category_id
       FROM same s
       JOIN accounts f ON f.id = s.from_id AND NOT f.deleted
       JOIN accounts t ON t.id = s.to_id AND NOT t.deleted
      WHERE s.out_days <= $2::int AND s.in_days <= $2::int
        AND ($3::text IS NULL OR (s.hand_out_id = $3 AND s.bank_out_id = $4))
      ORDER BY s.out_days + s.in_days, s.hand_out_date DESC, s.hand_out_id, s.bank_out_date DESC, s.bank_out_id`,
    [budgetId, TRANSFER_PAIR_DAYS, only?.handOutId ?? null, only?.bankOutId ?? null],
  );
  return r.rows;
}

/**
 * Make the two deleted rows of a transfer live again, linked to each other. Both or neither: none when a row is gone, was changed so
 * that they are no longer two sides of one transfer, or lost its account. A category deleted since does not come back. Returns the restored rows, for the balances.
 */
export async function restoreTransferRows(
  db: Queryable,
  budgetId: string,
  ids: [string, string],
): Promise<Pick<DuplicateTxnSql, 'id' | 'account_id' | 'amount' | 'cleared'>[]> {
  const r = await db.query<Pick<DuplicateTxnSql, 'id' | 'account_id' | 'amount' | 'cleared'>>(
    `UPDATE transactions t SET deleted = false, transfer_transaction_id = peer.id,
            category_id = (SELECT c.id FROM categories c WHERE c.id = t.category_id AND NOT c.deleted)
       FROM transactions peer
      WHERE t.budget_id = $1 AND peer.budget_id = $1 AND t.id = ANY($2::text[]) AND peer.id = ANY($2::text[]) AND t.id <> peer.id
        AND t.deleted AND peer.deleted AND t.transfer_transaction_id IS NULL AND peer.transfer_transaction_id IS NULL
        AND t.transfer_account_id = peer.account_id AND peer.transfer_account_id = t.account_id AND t.amount = -peer.amount
        AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id IN (t.account_id, peer.account_id) AND a.deleted)
      RETURNING t.id, t.account_id, t.amount::text AS amount, t.cleared`,
    [budgetId, ids],
  );
  return r.rows;
}

/** Give a bank row the category of the row entered by hand that is deleted next to it. */
export async function giveCategory(db: Queryable, budgetId: string, fromId: string, bankId: string): Promise<void> {
  await db.query('UPDATE transactions k SET category_id = r.category_id FROM transactions r WHERE k.id = $3 AND r.id = $2 AND k.budget_id = $1 AND r.budget_id = $1', [budgetId, fromId, bankId]);
}

/** Take that category off the bank row again, unless the person picked another one since. */
export async function takeCategoryBack(db: Queryable, budgetId: string, fromId: string, bankId: string): Promise<void> {
  await db.query(
    `UPDATE transactions k SET category_id = NULL FROM transactions r
      WHERE k.id = $3 AND r.id = $2 AND k.budget_id = $1 AND r.budget_id = $1 AND k.category_id = r.category_id`,
    [budgetId, fromId, bankId],
  );
}

// ---- decisions (budget-slqx) ------------------------------------------------

/** One transaction row as the decisions need it, with the fields they lock and restore. */
export interface DuplicateTxnSql {
  id: string;
  account_id: string;
  date: string;
  amount: string;
  cleared: 'cleared' | 'uncleared' | 'reconciled';
  payee_id: string | null;
  category_id: string | null;
  transfer_account_id: string | null;
  transfer_transaction_id: string | null;
  reconciliation_transfer: boolean;
  deleted: boolean;
  upcoming: boolean;
  import_id: string | null;
  import_payee_name: string | null;
  memo: string | null;
  flag_color: string | null;
  flag_name: string | null;
}

export async function getDuplicateTransaction(
  db: Queryable,
  budgetId: string,
  id: string,
  lock = false,
): Promise<DuplicateTxnSql | undefined> {
  const r = await db.query<DuplicateTxnSql>(
    `SELECT id, account_id, date::text AS date, amount::text AS amount, cleared, payee_id, category_id,
            transfer_account_id, transfer_transaction_id, reconciliation_transfer, deleted, upcoming,
            import_id, import_payee_name, memo, flag_color, flag_name
       FROM transactions WHERE id = $1 AND budget_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [id, budgetId],
  );
  return r.rows[0];
}

/** `keep_pair`: the two rows of a transfer entered by hand were deleted, next to the same one from the bank (budget-cxvi). */
export type DuplicateStepKind = 'keep' | 'dismiss' | 'keep_pair';

/** The memo and flag "keep the bank row" copied to the bank row; null where it wrote nothing. */
export interface WrittenByKeep {
  written_memo: string | null;
  written_flag_color: string | null;
  written_flag_name: string | null;
}

export interface DuplicateStepSql extends WrittenByKeep {
  id: string;
  kind: DuplicateStepKind;
  reconciliation_id: string;
  bank_transaction_id: string;
  other_transaction_id: string | null;
  snapshot: unknown;
  /** The bank rows that got the category of the money-out and the money-in row (`keep_pair`). */
  out_category_to: string | null;
  in_category_to: string | null;
  /** The bank's money-in row of `keep_pair` and what was written on it; `written_*` is about the money-out row. */
  bank_in_transaction_id: string | null;
  written_in_memo: string | null;
  written_in_flag_color: string | null;
  written_in_flag_name: string | null;
  undone: boolean;
}

export interface KeepRowSnapshot {
  id: string;
  account_id: string;
  transfer_account_id: string | null;
  transfer_transaction_id: string | null;
  payee_id: string | null;
  category_id: string | null;
}

/** What "keep the bank row" changed, so one undo puts every row, mark, shadow and link back. */
export interface KeepSnapshot {
  version: 1;
  reconciliation: KeepRowSnapshot & { amount: string; cleared: DuplicateTxnSql['cleared'] };
  /** `mark_before`: the mark before a "not a transfer" one; steps from before 0031 have none. */
  bank: KeepRowSnapshot & { mark: string | null; mark_before?: string | null; hint: string | null; shadow_blocked: boolean | null };
  /** Null when the created row waited for its other side. */
  other: KeepRowSnapshot | null;
  links: TransferLinkSql[];
}

export async function insertDuplicateStep(
  db: Queryable,
  budgetId: string,
  step: {
    kind: DuplicateStepKind;
    reconciliationId: string;
    bankTransactionId: string;
    otherTransactionId: string | null;
    snapshot: KeepSnapshot | null;
    written?: WrittenByKeep;
    categoryTo?: { out: string | null; in: string | null };
    bankIn?: { id: string; written: WrittenByKeep };
  },
): Promise<string> {
  const r = await db.query<{ id: string }>(
    `INSERT INTO duplicate_steps (budget_id, kind, reconciliation_id, bank_transaction_id, other_transaction_id, snapshot,
                                  written_memo, written_flag_color, written_flag_name, out_category_to, in_category_to,
                                  bank_in_transaction_id, written_in_memo, written_in_flag_color, written_in_flag_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
    [
      budgetId, step.kind, step.reconciliationId, step.bankTransactionId, step.otherTransactionId, step.snapshot,
      step.written?.written_memo ?? null, step.written?.written_flag_color ?? null, step.written?.written_flag_name ?? null,
      step.categoryTo?.out ?? null, step.categoryTo?.in ?? null,
      step.bankIn?.id ?? null, step.bankIn?.written.written_memo ?? null, step.bankIn?.written.written_flag_color ?? null, step.bankIn?.written.written_flag_name ?? null,
    ],
  );
  return r.rows[0]!.id;
}

export async function getDuplicateStep(
  db: Queryable,
  budgetId: string,
  id: string,
  lock = false,
): Promise<DuplicateStepSql | undefined> {
  const r = await db.query<DuplicateStepSql>(
    `SELECT id, kind, reconciliation_id, bank_transaction_id, other_transaction_id, snapshot,
            written_memo, written_flag_color, written_flag_name, out_category_to, in_category_to,
            bank_in_transaction_id, written_in_memo, written_in_flag_color, written_in_flag_name, undone_at IS NOT NULL AS undone
       FROM duplicate_steps WHERE id = $1 AND budget_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [id, budgetId],
  );
  return r.rows[0];
}

export async function liveDismissStepId(
  db: Queryable,
  budgetId: string,
  reconciliationId: string,
  bankTransactionId: string,
): Promise<string | undefined> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM duplicate_steps
      WHERE budget_id = $1 AND reconciliation_id = $2 AND bank_transaction_id = $3
        AND kind = 'dismiss' AND undone_at IS NULL
      ORDER BY created_at DESC, id LIMIT 1`,
    [budgetId, reconciliationId, bankTransactionId],
  );
  return r.rows[0]?.id;
}

export async function markDuplicateStepUndone(db: Queryable, budgetId: string, id: string): Promise<void> {
  await db.query('UPDATE duplicate_steps SET undone_at = now() WHERE budget_id = $1 AND id = $2', [budgetId, id]);
}

/** Give the bank row the category, memo and flag it takes over from the row that is deleted; null leaves the field as it is. */
export async function writeTakenOver(db: Queryable, id: string, categoryId: string | null, written: WrittenByKeep): Promise<void> {
  await db.query(
    `UPDATE transactions SET category_id = COALESCE($2, category_id), memo = COALESCE($3, memo),
            flag_color = COALESCE($4, flag_color), flag_name = COALESCE($5, flag_name) WHERE id = $1`,
    [id, categoryId, written.written_memo, written.written_flag_color, written.written_flag_name],
  );
}

/** Take the memo and the flag `keep` wrote off the bank row again, each only when it is still what was written. */
export async function clearTakenOver(db: Queryable, id: string, written: WrittenByKeep): Promise<void> {
  await db.query('UPDATE transactions SET memo = NULL WHERE id = $1 AND memo = $2', [id, written.written_memo]);
  await db.query(
    `UPDATE transactions SET flag_color = NULL, flag_name = NULL
      WHERE id = $1 AND COALESCE($2, $3) IS NOT NULL AND flag_color IS NOT DISTINCT FROM $2 AND flag_name IS NOT DISTINCT FROM $3`,
    [id, written.written_flag_color, written.written_flag_name],
  );
}

/** Put the rows "keep the bank row" changed back to their recorded state. */
export async function restoreKeepRows(db: Queryable, budgetId: string, snapshot: KeepSnapshot): Promise<void> {
  const restore = async (row: KeepRowSnapshot, deleted: boolean | null) => {
    if (deleted === null) {
      await db.query(
        `UPDATE transactions
            SET transfer_account_id = $3, transfer_transaction_id = $4, payee_id = $5, category_id = $6
          WHERE id = $1 AND budget_id = $2`,
        [row.id, budgetId, row.transfer_account_id, row.transfer_transaction_id, row.payee_id, row.category_id],
      );
    } else {
      await db.query(
        `UPDATE transactions
            SET transfer_account_id = $3, transfer_transaction_id = $4, payee_id = $5, category_id = $6, deleted = $7
          WHERE id = $1 AND budget_id = $2`,
        [row.id, budgetId, row.transfer_account_id, row.transfer_transaction_id, row.payee_id, row.category_id, deleted],
      );
    }
  };
  await restore(snapshot.reconciliation, false);
  await restore(snapshot.bank, null);
  if (snapshot.other) await restore(snapshot.other, null);
}
