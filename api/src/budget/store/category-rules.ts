/**
 * The register's "which rows are waiting for an answer" rules (budget-oe8f),
 * shared by the budget feature (payee standing answers) and the categorize
 * feature (queue, run, decisions). One definition per kind, so the queue and
 * the answer apply the same rows.
 */
import type { Queryable } from '../../core/db';
import { BALANCE_ROW_PAYEES } from '@shared/domain/category-needs';

import { transferMatcherRowIds, transferOverview } from '../domain/transfer-links';
import { CONSOLIDATED_SOURCE } from './payees';
import { TRANSFER_PAIR_DAYS, freeCounterpart } from './transfers';

/** A category a suggestion may name (aliases `c` and `g` for categories and groups). */
export const ASSIGNABLE = `
  c.deleted = false and c.hidden = false and c.internal = false
  and g.deleted = false and g.hidden = false
  and g.is_credit_card_payments = false and g.internal = false`;

/**
 * The register's "needs a category" rule (shared with the run), WITHOUT the
 * run's own bookkeeping. Args: $1 budget, $2 pending transfer ids. A run adds
 * its attempt/suggestion skips; the queue uses this base to show those rows.
 */
export const NEEDS_CATEGORY_FROM = `
  from public.transactions t
  join public.accounts a on a.id = t.account_id and a.budget_id = t.budget_id
  left join (
    select id, name, transfer_account_id, budget_id, default_category_id, transfer_rule, deleted,
           ${CONSOLIDATED_SOURCE} as group_source
      from public.payees p
     where budget_id = $1
    offset 0
  ) p on p.id = t.payee_id and p.budget_id = t.budget_id`;

/**
 * The balance-edit payees as a SQL literal list, built from the shared one so
 * the SQL and the register's rule are the same set by construction (a name
 * added to `BALANCE_ROW_PAYEES` reaches this query with no second edit).
 */
const BALANCE_ROW_PAYEE_SQL = BALANCE_ROW_PAYEES.map((name) => `'${name.replaceAll("'", "''")}'`).join(', ');

/**
 * THE definition of "decided", the one every reader and writer of this feature
 * uses: a decision row `d` of `categorize_decisions` about transaction `t` is the
 * person's STANDING decision about the row while it is still in effect —
 *  - a skip (whatever target column a released build left on it);
 *  - a category accept while the row still carries a category;
 *  - a transfer accept while the row still points at that account.
 * A decision no longer in effect (the category cleared by hand, the link undone
 * or edited in the register) is stale: the row is undecided again. Nothing else
 * decides a row: a "not a transfer" answer ({@link REFUSED}) only ends the
 * row's transfer question (an outflow still needs its category), and a
 * suggestion dismissed as the by-product of another answer is a fact about one
 * suggestion. Aliases: `t` the transaction, `d` the decision.
 */
const DECISION_IN_EFFECT = (d: string): string => `(
      ${d}.kind = 'skip'
      or (${d}.kind = 'accept' and t.category_id is not null)
      -- Never null (a 'transfer' decision always names its account), so
      -- \`not\` of this is exactly "stale".
      or (${d}.kind = 'transfer' and t.transfer_account_id is not distinct from ${d}.transfer_account_id))`;

/** Row `t` carries a standing decision ({@link DECISION_IN_EFFECT}). */
export const DECIDED = `exists (
      select 1 from public.categorize_decisions dd
       where dd.transaction_id = t.id and dd.budget_id = t.budget_id and ${DECISION_IN_EFFECT('dd')}
    )`;

/**
 * Row `t` carries a decision that is no longer in effect: the earlier CATEGORY
 * suggestions it settled (all but the person's own `manual` row) are live again.
 * Its transfer suggestions are not: the person already acted on the row (undid
 * the link, or filed a category over the transfer), so offering that transfer
 * again would undo their answer; a later run may propose one from scratch. The
 * page's own Undo is different: it restores the row exactly
 * (`restorePendingSuggestions`), so its suggestions are pending again.
 */
export const STALE_DECISION = `exists (
      select 1 from public.categorize_decisions sd
       where sd.transaction_id = t.id and sd.budget_id = t.budget_id and not ${DECISION_IN_EFFECT('sd')}
    )`;

/** Selects one boolean column per decision row `d` joined to its transaction `t`. */
export const DECISION_IN_EFFECT_COLUMN = `${DECISION_IN_EFFECT('d')} as in_effect`;

/**
 * The person answered "not a transfer" for row `t`. The answer is about the ROW,
 * whatever account the refused suggestion named (the refusal records it): no
 * transfer is offered, suggested, listed or accepted for the row again. Only the
 * person's own link in the register makes it a transfer after that.
 */
export const REFUSED = `exists (
        select 1 from public.categorize_transfer_refusals rf
         where rf.transaction_id = t.id and rf.budget_id = t.budget_id
      )`;

/**
 * May row `t` be answered "a transfer to/from `account`" right now, apart from
 * the account's own state (open, on budget, not the row's own — the register's
 * link checks that, with its own codes)? No "not a transfer" mark on the row
 * (an old "outside the budget" mark is no answer: budget-dt00), no "not a
 * transfer" answer about it ({@link REFUSED}), and for an INFLOW a free
 * counterpart in THAT account (accept never invents a leg for money that
 * arrived). The Transfers read, the queue's placement and accept all read this.
 */
export const TRANSFER_PAIR_OPEN = (account: string): string => `
      not exists (
        select 1 from public.transfer_marks m
         where m.transaction_id = t.id and m.budget_id = t.budget_id
           and m.state = 'dismissed'
      )
      and not ${REFUSED}
      and (t.amount <= 0 or exists (
        select 1 from public.transactions o
         where o.budget_id = t.budget_id and o.account_id = ${account}
           and ${freeCounterpart({ row: 'o', account: 't.account_id', amount: '-t.amount', date: 't.date', days: String(TRANSFER_PAIR_DAYS) })}
      ))`;

/**
 * What every candidate shares: the row is live, not already a transfer the
 * register recognizes (a linked pointer, a transfer payee, a transfer hint), and
 * not split or refused by the person. Written without a leading `and`, so it can
 * be a parenthesised branch of a bigger test.
 */
const CANDIDATE_BASE = `
    t.deleted = false
    and t.upcoming = false
    -- A linked transfer keeps no category when its other side is an account
    -- still on budget: that is the register's own test (isTransferToOnBudget),
    -- read from the pointer rather than from the payee text.
    -- A pointer at the row's OWN account is not a transfer (the shared helper
    -- answers false on it), and the account must be this budget's: another
    -- budget's on-budget account leaves the money here.
    and (
      t.transfer_account_id is null
      or not exists (
        select 1 from public.accounts ta
         where ta.id = t.transfer_account_id
           and ta.budget_id = t.budget_id
           and ta.id <> t.account_id
           and ta.deleted = false
           and ta.on_budget = true
      )
    )
    and coalesce(p.name, t.import_payee_name, '') not in (${BALANCE_ROW_PAYEE_SQL})
    and (
      p.transfer_account_id is null
      or not exists (
        select 1 from public.accounts ta
         where ta.id = p.transfer_account_id
           and ta.budget_id = t.budget_id
           and ta.id <> t.account_id
           and ta.deleted = false
           and ta.on_budget = true
      )
    )
    and (
      coalesce(p.name, t.import_payee_name, '') !~ '^Transfer[[:space:]]*:'
      or not exists (
        select 1 from public.accounts pa
         where pa.budget_id = t.budget_id
           and pa.deleted = false
           and pa.on_budget = true
           -- The peer is read trimmed, as the shared helper reads it.
           and lower(pa.name) = lower(btrim(regexp_replace(coalesce(p.name, t.import_payee_name, ''), '^Transfer[[:space:]]*:[[:space:]]*', '')))
      )
    )
    and not (t.id in (select s.transaction_id from public.subtransactions s where s.deleted = false))
    and not (t.id = any($2::text[]))`;

/** A candidate in an account the budget still counts. */
const CANDIDATE_LIVE = `${CANDIDATE_BASE}
    and a.deleted = false
    and a.closed = false
    and a.on_budget = true`;

/** An outflow that still needs a category, in an account the budget still counts. */
const CANDIDATE_OUTFLOW = `${CANDIDATE_LIVE}
    and t.amount <= 0`;

/**
 * The extra facts an incoming leg needs: an inflow another account of the
 * budget answered with an opposite-signed row of the same amount within `days`
 * or less. Both sides are then candidates, so either one can be confirmed; the
 * other side must be a live row of an account this budget still has, because a
 * closed account cannot be the transfer's other side. `days` is a placeholder,
 * so the same rule serves the run's batch query ($5) and the single-row
 * re-check an accept does ($4).
 */
const candidateInflowConditions = (days: string): string => `t.amount > 0
    -- The person already answered the transfer question about this row: "not a
    -- transfer" (the matcher's mark or Jev's refusal). An inflow has no other
    -- question, so there is nothing left to ask. An old "outside the budget"
    -- mark is no answer (budget-dt00): the row is asked like any other.
    and not exists (
      select 1 from public.transfer_marks m
       where m.transaction_id = t.id and m.budget_id = t.budget_id
         and m.state = 'dismissed'
    )
    and not ${REFUSED}
    -- The other leg, by the ONE rule every lookup uses (see freeCounterpart):
    -- a free, unlinked row of another open ON-BUDGET account, exact opposite
    -- amount, inside the same window. A counterpart that is already someone's
    -- transfer is not a pair, so the inflow is not a question at all.
    and exists (
      select 1
        from public.transactions o
        join public.accounts oa on oa.id = o.account_id and oa.budget_id = o.budget_id
       where o.budget_id = t.budget_id
         and o.account_id <> t.account_id
         and oa.deleted = false
         and oa.closed = false
         and oa.on_budget = true
         and ${freeCounterpart({ row: 'o', account: 't.account_id', amount: '-t.amount', date: 't.date', days })}
    )`;

/**
 * What a run or the Transfers list may ask about: an outflow or inflow that
 * still needs a category. The shared facts appear once so the planner does not
 * evaluate them twice across the two amount signs.
 */
const candidateAskable = (days: string): string => `${CANDIDATE_LIVE}
    and (
      t.amount <= 0
      or (${candidateInflowConditions(days)})
    )`;

/**
 * A transaction's VISIBLE suggestions, best rank first: the ones the page could
 * still apply — a category the budget may use, or a transfer accept would take
 * now (an open on-budget account that is not the row's own, and
 * {@link TRANSFER_PAIR_OPEN}) — live and at or above the threshold. Live is
 * pending, or a category suggestion settled by a decision that is no longer in
 * effect ({@link STALE_DECISION}). A transfer that is not actionable is simply not
 * visible, so the row is placed by what is left. Arg: the threshold placeholder;
 * aliases `t` (the transaction).
 */
export const VISIBLE_SUGGESTIONS = (threshold: string): string => `
  select s.transaction_id, s.rank, s.category_id, s.transfer_account_id, s.confidence
    from public.category_suggestions s
    left join public.categories c on c.id = s.category_id and c.budget_id = s.budget_id
    left join public.category_groups g on g.id = c.group_id and g.budget_id = s.budget_id
    left join public.accounts ta on ta.id = s.transfer_account_id and ta.budget_id = s.budget_id
   where s.transaction_id = t.id
     and s.budget_id = t.budget_id
     and (s.status = 'pending' or (s.source <> 'manual' and s.category_id is not null and ${STALE_DECISION}))
     and s.confidence >= ${threshold}
     and (
       (s.category_id is not null and ${ASSIGNABLE})
       or (s.category_id is null
           and s.transfer_account_id is not null
           and ta.deleted = false and ta.closed = false and ta.on_budget = true
           and ta.id <> t.account_id
           and ${TRANSFER_PAIR_OPEN('s.transfer_account_id')})
     )
   order by s.rank`;

/**
 * The kind of a transaction's TOP visible suggestion ({@link VISIBLE_SUGGESTIONS}),
 * `category` or `transfer`, null when nothing is visible. A row belongs to the
 * Transfers section when this says `transfer` and to the category queue otherwise,
 * never both: the two sections page the same rows, so both count it once. Arg: the
 * threshold placeholder.
 */
export const TOP_SUGGESTION_KIND = (threshold: string): string => `(
  select case when top.category_id is not null then 'category' else 'transfer' end
    from (${VISIBLE_SUGGESTIONS(threshold)} limit 1) top
)`;

/**
 * The register's rule as the queue reads it: outflows that still need a
 * category. Inflows are never the queue's business (they are either transfers or
 * money arriving, and neither takes a category), so this fragment stays
 * outflow-only — the run's own rule below is the one that also asks about them.
 */
const NEEDS_CATEGORY_BODY = `
    and (${CANDIDATE_OUTFLOW})`;

export const NEEDS_CATEGORY_WHERE = `where t.budget_id = $1 and t.category_id is null ${NEEDS_CATEGORY_BODY}`;

/**
 * The Categorize page's category-queue rule (budget-oe8f): a row that still needs
 * a category ({@link NEEDS_CATEGORY_WHERE}), carries no standing decision
 * ({@link DECIDED}), and whose top visible suggestion is not a transfer
 * ({@link TOP_SUGGESTION_KIND}). The queue read and a payee's standing category
 * answer both use this one fragment, so "waiting here" and "filled by the answer"
 * are the same rows. Args: $1 budget, $2 the rows the transfer matcher holds
 * (`matcherRowIds`), the threshold placeholder, and which rows count even
 * when that suggestion is a transfer.
 */
export const CATEGORY_QUEUE_WHERE = (threshold: string, anyway = 'false'): string => `${NEEDS_CATEGORY_WHERE}
  and not ${DECIDED}
  and (${anyway} or ${TOP_SUGGESTION_KIND(threshold)} is distinct from 'transfer')`;

/**
 * What a run may ask about: an outflow that needs a category, or an inflow whose
 * transfer counterpart exists. Args: $1 budget, $2 pending transfer ids,
 * $5 the counterpart window in days.
 */
export const RUN_CANDIDATE_WHERE = `
  where t.budget_id = $1
    and t.category_id is null
    and ${candidateAskable('$5')}`;

/**
 * May this row still be answered as a transfer? ONE rule, read by the Transfers
 * section and re-checked by accept, so the list cannot offer a row accept would
 * refuse: the run's candidate rule (an outflow needing a category, or an inflow
 * whose other leg is free) and no standing decision ({@link DECIDED}). The
 * per-account half (marks, refusals, an inflow's leg) is {@link TRANSFER_PAIR_OPEN}.
 *
 * Args: $1 budget, $2 the rows the transfer matcher holds, `days` the
 * counterpart window in days. Callers add their own predicates (a row id, a
 * confidence threshold) afterwards.
 */
export const TRANSFER_ASKABLE_WHERE = (days: string): string => `
  where t.budget_id = $1
    and t.category_id is null
    and ${candidateAskable(days)}
    and not ${DECIDED}`;

/**
 * The same rule for ONE row and ONE account, which accept re-checks before
 * turning a suggestion into a transfer. Args: $1 budget, $2 the rows the
 * transfer matcher holds, $3 transaction id, $4 the counterpart window in days,
 * $5 the account.
 */
export const TRANSFER_OPEN_FOR_ROW = `${TRANSFER_ASKABLE_WHERE('$4')}
    and t.id = $3
    and ${TRANSFER_PAIR_OPEN('$5::text')}`;

/**
 * The same rule without the "still uncategorized" term. Undo re-checks it so a
 * row that became an inflow, transfer or split since accept is left alone.
 */
export const NEEDS_CATEGORY_WHERE_IGNORING_CATEGORY = `where t.budget_id = $1 ${NEEDS_CATEGORY_BODY}`;

/** The ids the app's transfer plan marks pending for this budget (register `transferPending`). */
export async function pendingTransferIds(db: Queryable, budgetId: string): Promise<string[]> {
  return [...(await transferOverview(db, budgetId)).pending.keys()];
}

/**
 * Every row the transfer matcher holds an opinion about: its current suggestions
 * and its pending rows. Those rows are shown — and decided — in the transfer
 * lists, so neither the Jev run nor Jev's own transfer read asks about them
 * again: a row appears once, where the person can see both of its sides.
 */
export async function matcherRowIds(db: Queryable, budgetId: string): Promise<string[]> {
  return transferMatcherRowIds(db, budgetId);
}

/** The budget's confidence threshold when it never set one. */
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.8;

/** The budget's threshold; the default when it never set one. */
export async function getConfidenceThreshold(db: Queryable, budgetId: string): Promise<number> {
  const { rows } = await db.query<{ confidence_threshold: number }>(
    'select confidence_threshold from public.categorize_settings where budget_id = $1',
    [budgetId],
  );
  return rows[0]?.confidence_threshold ?? DEFAULT_CONFIDENCE_THRESHOLD;
}

/** Upsert the threshold, returning the stored value. */
export async function setConfidenceThreshold(db: Queryable, budgetId: string, value: number): Promise<number> {
  const { rows } = await db.query<{ confidence_threshold: number }>(
    `insert into public.categorize_settings (budget_id, confidence_threshold)
     values ($1, $2)
     on conflict (budget_id) do update
       set confidence_threshold = excluded.confidence_threshold, updated_at = now()
     returning confidence_threshold`,
    [budgetId, value],
  );
  return rows[0]!.confidence_threshold;
}

/**
 * The rows the Categorize page's category queue shows as waiting under this
 * payee: exactly the queue's own placement rule ({@link CATEGORY_QUEUE_WHERE}),
 * so "N rows waiting" on the page and "N filled" by the answer are the same N.
 * `released`: rows an earlier answer of the payee gave up for this category
 * (budget-aide). That they look like transfers does not keep them out: the
 * person just said what they are.
 */
export async function payeeRowsWaitingForCategory(db: Queryable, budgetId: string, payeeId: string, released: ReadonlySet<string> = new Set()): Promise<string[]> {
  const matcherRows = (await matcherRowIds(db, budgetId)).filter((id) => !released.has(id));
  const threshold = await getConfidenceThreshold(db, budgetId);
  const { rows } = await db.query<{ id: string }>(
    `select t.id ${NEEDS_CATEGORY_FROM} ${CATEGORY_QUEUE_WHERE('$3', 't.id = any($5::text[])')} and t.payee_id = $4
      order by t.date, t.id`,
    [budgetId, matcherRows, threshold, payeeId, [...released]],
  );
  return rows.map((r) => r.id);
}

/**
 * The category answer each of these freshly imported rows takes (budget-oe8f):
 * a row the Categorize queue would still count as waiting, whose payee has a
 * live category answer. Uses the queue's own rule ({@link CATEGORY_QUEUE_WHERE});
 * a category already on the row (from the import file) wins, and splits,
 * transfers and inflows yield nothing.
 */
export async function payeeAnswerCategoriesForRows(
  db: Queryable,
  budgetId: string,
  transactionIds: readonly string[],
): Promise<{ transaction_id: string; category_id: string }[]> {
  if (transactionIds.length === 0) return [];
  const matcherRows = await matcherRowIds(db, budgetId);
  const threshold = await getConfidenceThreshold(db, budgetId);
  const { rows } = await db.query<{ transaction_id: string; category_id: string }>(
    `select t.id as transaction_id, p.default_category_id as category_id
       ${NEEDS_CATEGORY_FROM}
       where t.budget_id=$1 and t.category_id is null and (${CANDIDATE_LIVE})
       and (t.amount<=0 or exists (
         select 1 from pluggy_transactions refund
         where refund.budget_id=$1 and refund.transaction_id=t.id
         and upper(refund.operation_type)='REFUND'
       ))
       and not ${DECIDED}
       and ${TOP_SUGGESTION_KIND('$3')} is distinct from 'transfer'
       and t.payee_id is not null
       and p.deleted = false
       and p.transfer_rule is null
       and p.default_category_id is not null
       and exists (
         select 1 from public.categories c
          where c.id = p.default_category_id and c.budget_id = $1 and c.deleted = false
       )
       and t.id = any($4::text[])
     order by t.date, t.id`,
    [budgetId, matcherRows, threshold, transactionIds],
  );
  return rows;
}

/**
 * The rows the Categorize page's Transfers section shows as waiting under this
 * payee: the transfer answer pairs exactly these rows.
 */
export async function payeeRowsWaitingForTransfer(db: Queryable, budgetId: string, payeeId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `select t.id ${NEEDS_CATEGORY_FROM} ${TRANSFER_ASKABLE_WHERE('$4')} and t.payee_id = $3
      order by t.date, t.id`,
    [budgetId, [], payeeId, TRANSFER_PAIR_DAYS],
  );
  return rows.map((r) => r.id);
}

/** Of these rows, which a payee's transfer answer may link (`askable`: waiting, as above) and which were answered "not a transfer". */
export async function answerableTransferRows(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
): Promise<{ askable: Set<string>; refused: Set<string> }> {
  if (ids.length === 0) return { askable: new Set(), refused: new Set() };
  const askable = await db.query<{ id: string }>(
    `select t.id ${NEEDS_CATEGORY_FROM} ${TRANSFER_ASKABLE_WHERE('$4')} and t.id = any($3::text[])`,
    [budgetId, [], ids, TRANSFER_PAIR_DAYS],
  );
  const refused = await db.query<{ id: string }>(
    `select t.id from public.transactions t where t.budget_id = $1 and t.id = any($2::text[]) and ${REFUSED}`,
    [budgetId, ids],
  );
  return { askable: new Set(askable.rows.map((r) => r.id)), refused: new Set(refused.rows.map((r) => r.id)) };
}
