/**
 * SQL for the Categorize PAGE (queue, bundles, threshold). These reads return
 * the owner's own text and bank data exactly as stored, because the person is
 * looking at their own transactions.
 *
 * Every query is scoped by budget_id in SQL and shares the register's
 * "needs a category" rule (the budget feature's category-rules store, plus the
 * transfer-plan ids) — the queue does not re-state that rule.
 */
import { createHash } from 'crypto';
import type { Queryable } from '../core/db';
import {
  ASSIGNABLE,
  DECISION_IN_EFFECT_COLUMN,
  getConfidenceThreshold,
  jsTrim,
  matcherRowIds,
  NEEDS_CATEGORY_FROM,
  NEEDS_CATEGORY_WHERE,
  TRANSFER_PAIR_OPEN,
} from '../budget';
import type { MerchantPanel, SuggestionSource } from './store';
import { ID_RE } from '@shared/id';

export type QueueSuggestion = {
  category_id: string;
  category_name: string;
  confidence: number;
  reason: string | null;
  source: SuggestionSource;
};

export type QueueState = 'has_suggestions' | 'below_threshold' | 'no_suggestion' | 'failed' | 'not_classified';

export type QueueRow = {
  transaction_id: string;
  date: string;
  /** Signed integer milliunits; an outflow is negative. */
  amount: number;
  account_id: string;
  account_name: string;
  payee_id: string | null;
  payee: string | null;
  memo: string | null;
  raw_bank_description: string | null;
  merchant: MerchantPanel | null;
  state: QueueState;
  suggestions: QueueSuggestion[];
};

export type QueueBundle = {
  /** Opaque key: pass it back as the queue `bundle` filter or to accept. */
  bundle_key: string;
  payee_id: string | null;
  payee: string;
  count: number;
  /** Signed integer milliunits: the sum of the bundle's transactions. */
  total: number;
  first_date: string;
  last_date: string;
  suggestion: QueueSuggestion;
};

/**
 * The decoded bundle key: a payee and the category its rows share (a bundle is
 * a category suggestion repeated across one payee's rows). A payee row is
 * identified by its id; an unlinked payee has no id, so its name is represented
 * by a hash (the key never carries the name itself, which has no length or
 * charset bound). Jev's transfer suggestions are not bundles: they live in the
 * Transfers section, so no key names an account.
 */
export type BundleKey = {
  payee_id: string | null;
  payee_hash: string | null;
  category_id: string;
};

export type QueueCounts = {
  left_to_categorize: number;
  above_threshold: number;
  has_suggestions: number;
  below_threshold: number;
  no_suggestion: number;
  failed: number;
  not_classified: number;
};

export type QueuePage = { rows: QueueRow[]; counts: QueueCounts; bundles: QueueBundle[] };

function payeeHash(name: string): string {
  return createHash('md5').update(name, 'utf8').digest('hex');
}

/** A deterministic, URL-safe key for one bundle (payee + top suggestion). */
export function encodeBundleKey(key: BundleKey): string {
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

/** The decoded key, or null when the text is not one this server issued. */
export function decodeBundleKey(value: string): BundleKey | null {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<BundleKey> | null;
    if (parsed === null || typeof parsed !== 'object') return null;
    if (parsed.payee_id !== null && (typeof parsed.payee_id !== 'string' || !ID_RE.test(parsed.payee_id))) return null;
    if (parsed.payee_id === null) {
      if (typeof parsed.payee_hash !== 'string' || !/^[0-9a-f]{32}$/.test(parsed.payee_hash)) return null;
    } else if (parsed.payee_hash !== null && parsed.payee_hash !== undefined) {
      return null;
    }
    if (typeof parsed.category_id !== 'string' || !ID_RE.test(parsed.category_id)) return null;
    return {
      payee_id: parsed.payee_id,
      payee_hash: parsed.payee_id === null ? (parsed.payee_hash as string) : null,
      category_id: parsed.category_id,
    };
  } catch {
    return null;
  }
}

/** The payee half of a bundle match. Args: $4 payee id, $5 payee-name hash. */
const bundlePayeeMatch = (alias: string): string => `(
  ${alias}.payee_id is not distinct from $4
  and ($4::text is not null or md5(${alias}.payee) = $5)
)`;

/** A JSON payload's string field trimmed like `String.prototype.trim`, ignoring non-strings. */
const trimmedJsonString = (expr: string): string =>
  `CASE WHEN jsonb_typeof(${expr}) = 'string' THEN NULLIF(${jsTrim(`${expr} #>> '{}'`)}, '') END`;

/**
 * A transaction's decisions and its suggestion facts, folded once per
 * transaction. The queue is read three times per page (its rows, the counts,
 * the bundles) and a backlog of thousands of uncategorized rows made the
 * per-row correlated EXISTS form take seconds; here every consumer joins these
 * sets instead.
 *
 * `decided` is the one definition of a standing decision (store.ts
 * `DECISION_IN_EFFECT`); `stale` is a decision no longer in effect. `p_*`
 * (plain) is the pending view, `r_*` (revived) adds the earlier CATEGORY rows a
 * stale decision settled (store.ts `STALE_DECISION`: never its transfer rows) —
 * a manual row there is the person's removed choice, so `r_*` is the union of
 * pending and non-manual, never just non-manual.
 *
 * `top_visible` is the per-transaction `VISIBLE_SUGGESTIONS` pick: the same
 * live, assignable-or-actionable, thresholded rule, folded set-wise over the
 * budget's suggestions instead of re-running its lateral scan per candidate
 * row. A row belongs to the corpus only while its top visible suggestion is
 * not a transfer.
 */
const QUEUE_FACTS = `decisions as (
  select d.transaction_id, ${DECISION_IN_EFFECT_COLUMN}
    from public.categorize_decisions d
    join public.transactions t on t.id = d.transaction_id and t.budget_id = d.budget_id
   where d.budget_id = $1
), decided as (
  select transaction_id, bool_or(in_effect) as decided, bool_or(not in_effect) as stale
    from decisions
   group by 1
), sugg_rows as materialized (
  select s.transaction_id, s.rank, s.category_id, s.transfer_account_id,
         s.confidence, s.reason, s.source, s.status,
         c.name as category_name,
         (${ASSIGNABLE}) as assignable
    from public.category_suggestions s
    left join public.categories c on c.id = s.category_id and c.budget_id = $1
    left join public.category_groups g on g.id = c.group_id and g.budget_id = $1
   where s.budget_id = $1
), sugg as (
  select sr.transaction_id,
         bool_or(sr.status = 'pending' and sr.assignable) as p_vis,
         bool_or(sr.status = 'pending' and sr.confidence >= $3 and sr.assignable) as p_above,
         bool_or(sr.status = 'pending') as p_any,
         bool_or((sr.status = 'pending' or sr.source <> 'manual') and sr.assignable) as r_vis,
         bool_or((sr.status = 'pending' or sr.source <> 'manual') and sr.confidence >= $3 and sr.assignable) as r_above,
         bool_or(sr.status = 'pending' or (sr.source <> 'manual' and sr.category_id is not null)) as r_any
    from sugg_rows sr
   group by 1
), top_visible as (
  select distinct on (sr.transaction_id)
         sr.transaction_id, sr.category_id, sr.category_name,
         sr.confidence, sr.reason, sr.source
    from sugg_rows sr
    join public.transactions t on t.id = sr.transaction_id and t.budget_id = $1
    left join public.accounts ta on ta.id = sr.transfer_account_id and ta.budget_id = $1
    left join decided td on td.transaction_id = sr.transaction_id
   where t.category_id is null and t.deleted = false and t.upcoming = false
     and (sr.status = 'pending'
          or (sr.source <> 'manual' and sr.category_id is not null and coalesce(td.stale, false)))
     and sr.confidence >= $3
     and (
       (sr.category_id is not null and sr.assignable)
       or (sr.category_id is null
           and sr.transfer_account_id is not null
           and ta.deleted = false and ta.closed = false and ta.on_budget = true
           and ta.id <> t.account_id
           and ${TRANSFER_PAIR_OPEN('sr.transfer_account_id')})
     )
   order by sr.transaction_id, sr.rank
)`;

/**
 * The queue: live transactions of this budget that the shared rule says need a
 * category, minus the ones with a standing decision. A decision no longer in
 * effect (an accept whose category was cleared by hand, a transfer accept the
 * register unlinked) is STALE and the row comes back with its earlier
 * suggestions (nothing on the shared transactions table cleans the record). `has_visible` / `has_above` / `has_any` are the three
 * questions the counts and the page ask of a row, answered from the folded
 * facts. Args: $1 budget, $2 the rows the transfer matcher holds
 * (`matcherRowIds`). The threshold is $3 in every
 * query that uses this CTE; the page's limit/offset are the last two args.
 */
const QUEUE_CTE = `with ${QUEUE_FACTS}, q as (
  select t.id as transaction_id, t.date::text as date, t.amount as amount,
         t.account_id, a.name as account_name,
         t.payee_id, coalesce(p.name, t.import_payee_name) as payee, t.memo,
         tv.category_id as top_category_id,
         tv.category_name as top_category_name,
         tv.confidence as top_confidence,
         tv.reason as top_reason,
         tv.source as top_source,
         coalesce(d.stale, false) as revived,
         case when coalesce(d.stale, false) then coalesce(sg.r_vis, false)
              else coalesce(sg.p_vis, false) end as has_visible,
         case when coalesce(d.stale, false) then coalesce(sg.r_above, false)
              else coalesce(sg.p_above, false) end as has_above,
         case when coalesce(d.stale, false) then coalesce(sg.r_any, false)
              else coalesce(sg.p_any, false) end as has_any
    ${NEEDS_CATEGORY_FROM}
    left join decided d on d.transaction_id = t.id
    left join sugg sg on sg.transaction_id = t.id
    left join top_visible tv on tv.transaction_id = t.id
   ${NEEDS_CATEGORY_WHERE}
     and not coalesce(d.decided, false)
     and (tv.transaction_id is null or tv.category_id is not null)
)`;

/**
 * What the queue shows as a pending suggestion: a pending row, or — for a
 * stale decision, whose earlier rows are accepted/dismissed — the suggested rows
 * again (a manual row is the person's removed choice, not a suggestion).
 */
const QUEUE_PENDING = (alias: string, row = 'q'): string =>
  `(${alias}.status = 'pending' or (${row}.revived and ${alias}.source <> 'manual'))`;

/** The visible suggestion set of one queue row, best rank first (JSON). */
const SUGGESTIONS_JSON = (row: string): string => `(
  select coalesce(json_agg(json_build_object(
           'category_id', s.category_id,
           'category_name', c.name,
           'confidence', s.confidence,
           'reason', s.reason,
           'source', s.source
         ) order by s.rank), '[]'::json)
    from public.category_suggestions s
    join public.categories c on c.id = s.category_id and c.budget_id = $1
    join public.category_groups g on g.id = c.group_id and g.budget_id = $1
   where s.transaction_id = ${row}.transaction_id and ${QUEUE_PENDING('s', row)} and s.confidence >= $3
     and ${ASSIGNABLE}
)`;

type RawQueueRow = Omit<QueueRow, 'state'> & {
  suggestions: QueueSuggestion[];
  has_pending: boolean;
  has_any_pending: boolean;
  attempt_outcome: string | null;
};

function stateOf(row: RawQueueRow): QueueState {
  if (row.suggestions.length > 0) return 'has_suggestions';
  if (row.has_pending) return 'below_threshold';
  // A pending suggestion that is not visible (hidden/deleted category) is a
  // classified row with no usable suggestion, never below_threshold.
  if (row.has_any_pending) return 'no_suggestion';
  switch (row.attempt_outcome) {
    case 'failed':
      return 'failed';
    // 'suggested' with nothing visible (hidden/deleted/uncategorizable
    // categories) is the same as a classified row with no usable suggestion.
    case null:
      return 'not_classified';
    default:
      return 'no_suggestion';
  }
}

function countsOf(rows: { state: QueueState; n: number }[]): QueueCounts {
  const counts: QueueCounts = {
    left_to_categorize: 0,
    above_threshold: 0,
    has_suggestions: 0,
    below_threshold: 0,
    no_suggestion: 0,
    failed: 0,
    not_classified: 0,
  };
  for (const row of rows) {
    counts[row.state] = row.n;
    counts.left_to_categorize += row.n;
  }
  counts.above_threshold = counts.has_suggestions;
  return counts;
}

/**
 * One page of the queue, plus counts and bundles computed over the WHOLE
 * queue (never just the page). With a bundle key, the rows are that bundle's
 * rows (still paged); counts and bundles stay whole-queue. The threshold is
 * read at call time, so a change applies to the very next read.
 */
export async function listQueue(
  db: Queryable,
  budgetId: string,
  options: { limit: number; offset: number; bundle?: BundleKey },
): Promise<QueuePage> {
  // The rows the transfer matcher holds (suggested or pending) are shown and
  // decided in its own list, as the run, the status and the Transfers read
  // treat them: one row, one place, counted once.
  const [matcherRows, threshold] = await Promise.all([
    matcherRowIds(db, budgetId),
    getConfidenceThreshold(db, budgetId),
  ]);
  const scope = [budgetId, matcherRows, threshold];
  const bundle = options.bundle;

  const bundleFilter = bundle
    ? `, filtered as (
         select q.* from q
          where q.payee is not null
            and ${bundlePayeeMatch('q')}
            and q.top_category_id = $6
       )`
    : '';
  const source = bundle ? 'filtered' : 'q';
  const pageParams = bundle ? [...scope, bundle.payee_id, bundle.payee_hash, bundle.category_id] : scope;

  const limitParam = pageParams.length + 1;
  const offsetParam = pageParams.length + 2;
  const { rows: resultRows } = await db.query<{
    counts: { state: QueueState; n: number }[];
    bundles: {
      payee_id: string | null;
      payee: string;
      category_id: string;
      category_name: string;
      confidence: number;
      reason: string | null;
      source: SuggestionSource;
      count: number;
      total: number;
      first_date: string;
      last_date: string;
    }[];
    rows: RawQueueRow[];
  }>(
    `${QUEUE_CTE}${bundleFilter},
     attempts as materialized (
       select transaction_id, outcome from public.categorize_attempts where budget_id = $1
     ),
     counts as (
       select json_build_array(
         json_build_object('state', 'has_suggestions',
           'n', (count(*) filter (where q.has_above))::int),
         json_build_object('state', 'below_threshold',
           'n', (count(*) filter (where not q.has_above and q.has_visible))::int),
         json_build_object('state', 'no_suggestion',
           'n', (count(*) filter (where not q.has_above and not q.has_visible
             and (q.has_any or (ca.outcome is not null and ca.outcome <> 'failed'))))::int),
         json_build_object('state', 'failed',
           'n', (count(*) filter (where not q.has_above and not q.has_visible
             and not q.has_any and ca.outcome = 'failed'))::int),
         json_build_object('state', 'not_classified',
           'n', (count(*) filter (where not q.has_above and not q.has_visible
             and not q.has_any and ca.outcome is null))::int)
       ) as data
         from q
         left join attempts ca on ca.transaction_id = q.transaction_id
     ),
     bundles as (
       select json_agg(json_build_object(
                'payee_id', payee_id,
                'payee', payee,
                'category_id', category_id,
                'category_name', category_name,
                'confidence', confidence,
                'reason', reason,
                'source', source,
                'count', count,
                'total', total,
                'first_date', first_date,
                'last_date', last_date
              ) order by count desc, payee, category_name) as data
         from (
           select payee_id, payee, top_category_id as category_id,
                  top_category_name as category_name,
                  max(top_confidence) as confidence,
                  (array_agg(top_reason order by top_confidence desc, date desc, transaction_id))[1] as reason,
                  (array_agg(top_source order by top_confidence desc, date desc, transaction_id))[1] as source,
                  count(*)::int as count,
                  sum(amount)::bigint as total,
                  min(date)::text as first_date,
                  max(date)::text as last_date
             from q
            where payee is not null and top_category_id is not null
            group by payee_id, payee, top_category_id, top_category_name
         ) b
     ),
     paged as materialized (
       select q.*
         from ${source} q
        order by q.date desc, q.transaction_id desc
        limit $${limitParam} offset $${offsetParam}
     ),
     bank_facts as (
       select p.transaction_id,
              ${trimmedJsonString("ct.raw_payload->'descriptionRaw'")} as raw_bank_description,
              ${trimmedJsonString("ct.raw_payload->'merchant'->'name'")} as merchant_name,
              ${trimmedJsonString("ct.raw_payload->'merchant'->'businessName'")} as merchant_legal_name,
              ${trimmedJsonString("ct.raw_payload->'merchant'->'cnpj'")} as merchant_cnpj,
              ${trimmedJsonString("ct.raw_payload->'merchant'->'category'")} as merchant_category,
              ${trimmedJsonString("ct.raw_payload->'operationType'")} as operation_type,
              case when p.amount < 0
                then ${trimmedJsonString("ct.raw_payload->'paymentData'->'receiver'->'name'")}
                else ${trimmedJsonString("ct.raw_payload->'paymentData'->'payer'->'name'")}
              end as counterparty_name
         from paged p
         left join public.connection_transactions ct
                on ct.transaction_id = p.transaction_id and ct.budget_id = $1
     ),
     page_rows as (
       select p.*,
              b.raw_bank_description,
              case when (b.merchant_name is not null or b.merchant_legal_name is not null
                         or b.merchant_cnpj is not null or b.merchant_category is not null
                         or b.operation_type is not null or b.counterparty_name is not null)
                then json_build_object(
                  'name', b.merchant_name,
                  'legal_name', b.merchant_legal_name,
                  'cnpj', b.merchant_cnpj,
                  'business_category', b.merchant_category,
                  'operation_type', b.operation_type,
                  'counterparty_name', b.counterparty_name
                )
              end as merchant_panel,
              ${SUGGESTIONS_JSON('p')} as suggestions,
              ca.outcome as attempt_outcome
         from paged p
         left join bank_facts b on b.transaction_id = p.transaction_id
         left join public.categorize_attempts ca
                on ca.transaction_id = p.transaction_id and ca.budget_id = $1
     )
     select (select data from counts) as counts,
            (select data from bundles) as bundles,
            coalesce((
              select json_agg(json_build_object(
                       'transaction_id', p.transaction_id,
                       'date', p.date,
                       'amount', p.amount,
                       'account_id', p.account_id,
                       'account_name', p.account_name,
                       'payee_id', p.payee_id,
                       'payee', p.payee,
                       'memo', p.memo,
                       'suggestions', p.suggestions,
                       'raw_bank_description', p.raw_bank_description,
                       'merchant', p.merchant_panel,
                       'has_pending', p.has_visible,
                       'has_any_pending', p.has_any,
                       'attempt_outcome', p.attempt_outcome
                     ) order by p.date desc, p.transaction_id desc)
                from page_rows p
            ), '[]'::json) as rows`,
    [...pageParams, options.limit, options.offset],
  );
  const result = resultRows[0];

  return {
    rows: result.rows.map(({ has_pending, has_any_pending, attempt_outcome, ...row }) => ({
      ...row,
      state: stateOf({ ...row, has_pending, has_any_pending, attempt_outcome }),
    })),
    counts: countsOf(result.counts ?? []),
    bundles: (result.bundles ?? []).map((bundleRow) => ({
      bundle_key: encodeBundleKey({
        payee_id: bundleRow.payee_id,
        payee_hash: bundleRow.payee_id === null ? payeeHash(bundleRow.payee) : null,
        category_id: bundleRow.category_id,
      }),
      payee_id: bundleRow.payee_id,
      payee: bundleRow.payee,
      count: bundleRow.count,
      total: Number(bundleRow.total),
      first_date: bundleRow.first_date,
      last_date: bundleRow.last_date,
      suggestion: {
        category_id: bundleRow.category_id,
        category_name: bundleRow.category_name,
        confidence: bundleRow.confidence,
        reason: bundleRow.reason,
        source: bundleRow.source,
      },
    })),
  };
}

/**
 * The transaction ids of one bundle, resolved inside the caller's transaction
 * over the same rows the queue lists (matcher rows excluded), so the count
 * matches the bundle the page showed. One extra row is fetched so accept can
 * refuse a bundle above its 1000 cap.
 */
export async function bundleTransactionIds(db: Queryable, budgetId: string, key: BundleKey): Promise<string[]> {
  const [threshold, matcherRows] = await Promise.all([
    getConfidenceThreshold(db, budgetId),
    matcherRowIds(db, budgetId),
  ]);
  const { rows } = await db.query<{ transaction_id: string }>(
    `${QUEUE_CTE}
     select transaction_id from q
      where ${bundlePayeeMatch('q')}
        and q.top_category_id = $6
      order by date desc, transaction_id desc
      limit 1001`,
    [budgetId, matcherRows, threshold, key.payee_id, key.payee_hash, key.category_id],
  );
  return rows.map((row) => row.transaction_id);
}

