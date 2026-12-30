/**
 * Budget store: budgets (list, create, rename, archive, delete, fresh start).
 * SQL only (moved verbatim from routes/budgets.ts); every function takes a
 * Queryable. Owner/member predicates come from ../ownership.
 */
import type { Pool } from 'pg';

import type { Queryable } from '../../core/db';
import { personRefSql, type PersonRefRow } from '../../user';
import { accessibleBudgetSql, ownerSql } from '../ownership';
import { copyBudgetRules } from './rename-rules';

export interface BudgetRow {
  id: string;
  name: string;
  /** Null for active budgets; the archive moment for archived ones. */
  archived_at: string | null;
}

/** A budget as the list returns it: who owns it, relative to the caller, and how many people are on it. */
export interface BudgetListRow extends BudgetRow, PersonRefRow {
  is_owner: boolean;
  member_count: number;
}

/**
 * Budgets the user owns or is a member of (nothing else, whatever their role),
 * each with its owner (personRefSql columns), whether that owner is the caller, and the number of people on it
 * (budget_members plus the owner: the same set budget_members_list returns).
 */
export async function listAccessibleBudgets(db: Queryable, userId: string): Promise<BudgetListRow[]> {
  return (
    await db.query<BudgetListRow>(
      `SELECT b.id, b.name, b.archived_at,
              (b.owner_user_id = $1::text) AS is_owner,
              (SELECT count(*)::int FROM (
                 SELECT bm.user_id FROM public.budget_members bm WHERE bm.budget_id = b.id
                 UNION SELECT b.owner_user_id) people) AS member_count,
              ${personRefSql('o')}
         FROM public.budgets b
         JOIN public.users o ON o.id = b.owner_user_id
        WHERE ${accessibleBudgetSql('b', '$1')}
        ORDER BY b.created_at`,
      [userId],
    )
  ).rows;
}

/** Lock the budget for a fresh start when the caller owns it. */
export async function lockOwnedBudget(
  db: Queryable,
  budgetId: string,
  user: Caller,
): Promise<Pick<BudgetRow, 'id' | 'name' | 'archived_at'> | undefined> {
  const current = await db.query<Pick<BudgetRow, 'id' | 'name' | 'archived_at'>>(
    `SELECT id, name, archived_at FROM public.budgets
         WHERE id = $1
           AND ${ownerSql('budgets', '$2')}
         FOR UPDATE`,
    [budgetId, user.id],
  );
  return current.rows[0];
}

/** Archive with the timestamp appended to the name ("Casa" -> "Casa 2026-10-24 14:05"). */
export async function archiveWithTimestampedName(db: Queryable, budgetId: string): Promise<BudgetRow> {
  const archived = await db.query<BudgetRow>(
    `UPDATE public.budgets
         SET name = name || ' ' || to_char(now(), 'YYYY-MM-DD HH24:MI'),
             archived_at = now()
       WHERE id = $1
       RETURNING id, name, archived_at`,
    [budgetId],
  );
  return archived.rows[0];
}

/** New budget row (fresh start: returns id, name, archived_at). */
export async function insertBudgetReturningArchive(db: Queryable, name: string, ownerId: string): Promise<BudgetRow> {
  const budgetResult = await db.query<BudgetRow>(
    'INSERT INTO budgets (name, owner_user_id) VALUES ($1, $2) RETURNING id, name, archived_at',
    [name, ownerId],
  );
  return budgetResult.rows[0];
}

/** The old budget's members plus the caller become the new budget's members. */
export async function copyMembersPlusCaller(db: Queryable, oldId: string, newId: string, userId: string): Promise<void> {
  await db.query(
    `INSERT INTO public.budget_members (budget_id, user_id)
       SELECT $2::text, user_id FROM public.budget_members WHERE budget_id = $1
       UNION SELECT $2::text, $3::text
       ON CONFLICT DO NOTHING`,
    [oldId, newId, userId],
  );
}

/** The tables with one or more rows of source data per transaction, each after the one it references. */
const BANK_ROW_TABLES = [
  'connection_transactions',
  'pluggy_transactions',
  'pluggy_card_transactions',
  'pluggy_transaction_parties',
  'transaction_other_parties',
  'statement_rows',
] as const;

/**
 * Fresh-start carry-over from `oldId` into `newId`, inside the caller's
 * transaction (the temp id-map tables are ON COMMIT DROP): payees, accounts
 * (linked ones keep balance and history through today), plan structure,
 * repeat rules with their upcoming rows, targets, category notes, and each
 * payee's standing answer. Assignments and month notes are not copied.
 *
 * Bank links are the one thing that MOVES: a bank account feeds one budget
 * account (`accounts_link_unique`), so the archived one is unlinked. The caller
 * holds the old budget's import lock, so no sync is writing into it.
 */
export async function copyBudgetForFreshStart(client: Queryable, oldId: string, newId: string): Promise<void> {
  // Temp old→new id maps, dropped with the transaction (no leak, no naming
  // collisions between concurrent fresh-starts). Every copy pairs rows
  // through a `src` CTE that generates the new id right next to the old one,
  // so the maps are exact — never rebuilt by name (names are not unique).
  // acc_map also holds the bank link while it moves, and whether the account's history is carried.
  await client.query(
    `CREATE TEMP TABLE acc_map (old text COLLATE "C" PRIMARY KEY, new text COLLATE "C" NOT NULL, linked boolean NOT NULL,
                                connection_id text COLLATE "C", external_account_id text) ON COMMIT DROP`,
  );
  await client.query(`CREATE TEMP TABLE pay_map (old text COLLATE "C" PRIMARY KEY, new text COLLATE "C" NOT NULL) ON COMMIT DROP`);
  await client.query(`CREATE TEMP TABLE grp_map (old text COLLATE "C" PRIMARY KEY, new text COLLATE "C" NOT NULL) ON COMMIT DROP`);
  await client.query(`CREATE TEMP TABLE cat_map (old text COLLATE "C" PRIMARY KEY, new text COLLATE "C" NOT NULL) ON COMMIT DROP`);
  await client.query(`CREATE TEMP TABLE txn_map (old text COLLATE "C" PRIMARY KEY, new text COLLATE "C" NOT NULL) ON COMMIT DROP`);
  await client.query(`CREATE TEMP TABLE rule_map (old text COLLATE "C" PRIMARY KEY, new text COLLATE "C" NOT NULL) ON COMMIT DROP`);

  // ---- payees (YNAB: payees carry), with their standing answer (budget-oe8f):
  // `transfer_rule` is copied verbatim here; its cross-table pointers
  // (transfer_account_id, transfer_rule_account_id, default_category_id) are
  // patched from the maps below, once the accounts and categories exist.
  await client.query(
    `WITH src AS (
     SELECT id AS old_id, gen_short_id() AS new_id, name, hidden, deleted,
            transfer_rule
       FROM payees WHERE budget_id = $1
   ), ins AS (
     INSERT INTO payees (id, budget_id, name, hidden, deleted,
                         transfer_rule)
     SELECT new_id, $2, name, hidden, deleted,
            transfer_rule
       FROM src
   )
   INSERT INTO pay_map SELECT old_id, new_id FROM src`,
    [oldId, newId],
  );
  // The payees' renaming rules follow their payees.
  await copyBudgetRules(client, oldId, newId);

  // ---- accounts (YNAB: "All your accounts"). Linked accounts (a bank link, or
  // the flag of an imported plan) keep today's balance — the materialized
  // cleared/uncleared pair, less the rows entered for later days, which are not
  // carried; unlinked ones reset to zero so the fresh plan starts from actuals
  // only. transfer_payee_id is patched from the maps below.
  await client.query(
    `WITH src AS (
     SELECT a.id AS old_id, gen_short_id() AS new_id, name, type, account_group,
            on_budget, l.linked,
            CASE WHEN l.linked THEN cleared_balance - later.cleared ELSE 0 END AS cleared_balance,
            CASE WHEN l.linked THEN uncleared_balance - later.uncleared ELSE 0 END AS uncleared_balance,
            sort_order, created_at, closed, note, direct_import_linked,
            direct_import_in_error, debt_interest_rates, debt_minimum_payments,
            debt_escrow_amounts, deleted, connection_id, external_account_id, institution, user_id, currency
       FROM accounts a
      CROSS JOIN LATERAL (SELECT a.direct_import_linked OR (a.connection_id IS NOT NULL AND a.external_account_id IS NOT NULL) AS linked) l
      CROSS JOIN LATERAL (
        SELECT COALESCE(sum(t.amount) FILTER (WHERE t.cleared <> 'uncleared'), 0)::bigint AS cleared,
               COALESCE(sum(t.amount) FILTER (WHERE t.cleared = 'uncleared'), 0)::bigint AS uncleared
          FROM transactions t
         WHERE t.account_id = a.id AND NOT t.deleted AND NOT t.upcoming AND t.date > current_date
           AND NOT EXISTS (SELECT 1 FROM connection_transactions cs WHERE cs.transaction_id = t.id)) later
      WHERE a.budget_id = $1
   ), ins AS (
     INSERT INTO accounts
       (id, budget_id, name, type, account_group, on_budget, cleared_balance,
        uncleared_balance, sort_order, created_at, closed, note, direct_import_linked,
        direct_import_in_error, debt_interest_rates, debt_minimum_payments,
        debt_escrow_amounts, deleted, institution, user_id, currency)
     SELECT new_id, $2, name, type, account_group, on_budget, cleared_balance,
            uncleared_balance, sort_order, created_at, closed, note, direct_import_linked,
            direct_import_in_error, debt_interest_rates, debt_minimum_payments,
            debt_escrow_amounts, deleted, institution, user_id, currency
       FROM src
   )
   INSERT INTO acc_map SELECT old_id, new_id, linked, connection_id, external_account_id FROM src`,
    [oldId, newId],
  );
  // The bank link moves, with the point a long history import continues from.
  await client.query(
    `UPDATE accounts SET connection_id = NULL, external_account_id = NULL, institution = NULL
      WHERE budget_id = $1 AND connection_id IS NOT NULL`,
    [oldId],
  );
  await client.query(
    `UPDATE accounts a SET connection_id = acc.connection_id, external_account_id = acc.external_account_id
       FROM acc_map acc WHERE a.budget_id = $1 AND a.id = acc.new AND acc.connection_id IS NOT NULL`,
    [newId],
  );
  await client.query('UPDATE connection_account_backfill b SET account_id = acc.new FROM acc_map acc WHERE b.account_id = acc.old');
  // Who holds each account and at which bank, with the source of each value.
  await client.query(
    `INSERT INTO account_identities
       (account_id, budget_id, document, document_type, document_source, bank_code, ispb, bank_source,
        branch, branch_source, account_number, account_number_source, holder_name, holder_name_source)
     SELECT acc.new, $2, i.document, i.document_type, i.document_source, i.bank_code, i.ispb, i.bank_source,
            i.branch, i.branch_source, i.account_number, i.account_number_source, i.holder_name, i.holder_name_source
       FROM account_identities i JOIN acc_map acc ON acc.old = i.account_id
       JOIN accounts a ON a.id = i.account_id AND NOT a.deleted
      WHERE i.budget_id = $1`,
    [oldId, newId],
  );
  // Transfer links: the copied "Transfer : <name>" payee points at the new
  // account; the new account points back at the copied payee.
  await client.query(
    `UPDATE payees p_new SET transfer_account_id = acc.new
     FROM pay_map pay, acc_map acc, payees p_old
    WHERE p_new.budget_id = $1 AND pay.new = p_new.id
      AND pay.old = p_old.id AND p_old.transfer_account_id = acc.old`,
    [newId],
  );
  await client.query(
    `UPDATE accounts a_new SET transfer_payee_id = pay.new
     FROM acc_map acc, accounts a_old, pay_map pay
    WHERE a_new.budget_id = $1 AND acc.new = a_new.id
      AND acc.old = a_old.id AND a_old.transfer_payee_id = pay.old`,
    [newId],
  );
  // A transfer answer's default account (where a missing other side would be
  // created) points at the copied account too.
  await client.query(
    `UPDATE payees p_new SET transfer_rule_account_id = acc.new
     FROM pay_map pay, acc_map acc, payees p_old
    WHERE p_new.budget_id = $1 AND pay.new = p_new.id
      AND pay.old = p_old.id AND p_old.transfer_rule_account_id = acc.old`,
    [newId],
  );
  // Accounts left without a transfer payee get one from the caller once the
  // copy is done; duplicates are copied as they are.

  // ---- plan structure maps (YNAB: groups + categories carry; assignments
  // reset — the plan starts empty). Built before the transaction copy:
  // every carried txn/rule references its category through cat_map. No name
  // joins — the maps are captured at insert time.
  await client.query(
    `WITH src AS (
     SELECT id AS old_id, gen_short_id() AS new_id, name, sort_order,
            is_credit_card_payments, hidden, internal, deleted
       FROM category_groups WHERE budget_id = $1
   ), ins AS (
     INSERT INTO category_groups
       (id, budget_id, name, sort_order, is_credit_card_payments, hidden, internal, deleted)
     SELECT new_id, $2, name, sort_order, is_credit_card_payments, hidden, internal, deleted
       FROM src
   )
   INSERT INTO grp_map SELECT old_id, new_id FROM src`,
    [oldId, newId],
  );
  await client.query(
    `WITH src AS (
     SELECT c.id AS old_id, gen_short_id() AS new_id,
            c.group_id, c.name, c.sort_order, c.note, c.hidden, c.internal,
            c.deleted, c.goal_type, c.goal_needs_whole_amount, c.goal_day,
            c.goal_cadence, c.goal_cadence_frequency, c.goal_creation_month,
            c.goal_target, c.goal_target_date, c.goal_snoozed_at, c.user_id
       FROM categories c WHERE c.budget_id = $1
   ), ins AS (
     INSERT INTO categories
       (id, budget_id, group_id, name, sort_order, note, hidden, internal,
        deleted, goal_type, goal_needs_whole_amount, goal_day, goal_cadence,
        goal_cadence_frequency, goal_creation_month, goal_target,
        goal_target_date, goal_snoozed_at, user_id)
     SELECT s.new_id, $2, grp.new, s.name, s.sort_order, s.note, s.hidden,
            s.internal, s.deleted, s.goal_type, s.goal_needs_whole_amount,
            s.goal_day, s.goal_cadence, s.goal_cadence_frequency,
            s.goal_creation_month, s.goal_target, s.goal_target_date,
            s.goal_snoozed_at, s.user_id
       FROM src s
       JOIN grp_map grp ON grp.old = s.group_id
   )
   INSERT INTO cat_map SELECT old_id, new_id FROM src`,
    [oldId, newId],
  );

  // ---- transactions (linked accounts carry history through today). A row the
  // bank sent is carried whatever its date, and a deleted one as deleted: the
  // next sync knows them by their bank id and would import a missing one again.
  // An account without a link starts at zero without history, so its bank rows
  // are carried only to be known, as deleted: those the person deleted, and
  // those a linked account would get again (moved from there, or its bank
  // account feeds another one now; also when the bank account is not known). A
  // live row of a bank account nobody feeds is left out: linking that account
  // again in the new budget brings its history back.
  // The partial unique index on (account_id, import_id) among live rows
  // makes the straight copy collision-free; upcoming occurrences (which
  // withhold their balance delta) are excluded here — the rules step below
  // copies them with the rule they belong to. Split parents are inserted
  // before their legs (FK transaction_id), with splits re-aggregated
  // server-side so the register total can't drift from the legs.
  await client.query(
    `WITH src AS (
     SELECT t.id AS old_id, gen_short_id() AS new_id,
            t.date, t.amount, t.payee_id, t.category_id, t.memo,
            t.cleared, t.approved, t.flag_color, t.flag_name,
            t.transfer_account_id,
            t.import_id, t.import_payee_name, t.import_payee_name_original,
            t.debt_transaction_type, t.repeat, t.deleted OR NOT acc.linked AS deleted,
            acc.new AS new_account_id
       FROM transactions t
       JOIN acc_map acc ON acc.old = t.account_id
       LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id
       LEFT JOIN pluggy_transactions pt ON pt.transaction_id = t.id
      WHERE t.budget_id = $1 AND NOT t.upcoming
        AND CASE WHEN cs.transaction_id IS NULL THEN acc.linked AND NOT t.deleted AND t.date <= current_date
                 ELSE acc.linked OR t.deleted OR pt.pluggy_account_id IS NULL
                      OR pt.pluggy_account_id IN (SELECT external_account_id FROM acc_map WHERE external_account_id IS NOT NULL) END
   ), ins AS (
     INSERT INTO transactions
       (id, budget_id, account_id, date, amount, payee_id, category_id, memo,
        cleared, approved, flag_color, flag_name,
        transfer_account_id, transfer_transaction_id,
        import_id, import_payee_name, import_payee_name_original,
        debt_transaction_type, matched_transaction_id, repeat, deleted)
     SELECT s.new_id, $2, s.new_account_id, s.date, s.amount, pay.new, cat.new, s.memo,
            s.cleared, s.approved, s.flag_color, s.flag_name,
            acc2.new, NULL,
            s.import_id, s.import_payee_name, s.import_payee_name_original,
            s.debt_transaction_type, NULL, s.repeat, s.deleted
       FROM src s
       LEFT JOIN acc_map acc2 ON acc2.old = s.transfer_account_id
       LEFT JOIN pay_map pay ON pay.old = s.payee_id
       LEFT JOIN cat_map cat ON cat.old = s.category_id
   )
   INSERT INTO txn_map SELECT old_id, new_id FROM src`,
    [oldId, newId],
  );
  // Split legs follow their parents through the txn map; a row carried as
  // deleted has none, like one a person deleted.
  await client.query(
    `INSERT INTO subtransactions
     (budget_id, transaction_id, amount, memo, payee_id, category_id,
      transfer_account_id, transfer_transaction_id, deleted)
   SELECT $2, tmap.new, s.amount, s.memo, pay.new, cat.new,
          acc2.new, NULL, false
     FROM subtransactions s
     JOIN transactions t_old ON t_old.id = s.transaction_id AND t_old.budget_id = $1
     JOIN txn_map tmap ON tmap.old = t_old.id
     JOIN acc_map acc ON acc.old = t_old.account_id AND acc.linked
     LEFT JOIN pay_map pay ON pay.old = s.payee_id
     LEFT JOIN cat_map cat ON cat.old = s.category_id
     LEFT JOIN acc_map acc2 ON acc2.old = s.transfer_account_id
    WHERE NOT s.deleted`,
    [oldId, newId],
  );
  // What the bank or the statement file said about each carried row, whole, whatever columns the tables have. A table comes
  // after the one it references. LATERAL, because (f(...)).* calls the function once per column.
  for (const table of BANK_ROW_TABLES) {
    await client.query(
      `INSERT INTO ${table}
       SELECT r.*
         FROM ${table} s JOIN txn_map tmap ON tmap.old = s.transaction_id
        CROSS JOIN LATERAL jsonb_populate_record(NULL::${table}, to_jsonb(s) || jsonb_build_object('transaction_id', tmap.new, 'budget_id', $2::text)) r
        WHERE s.budget_id = $1`,
      [oldId, newId],
    );
  }
  // A row the person took out of transfer matching stays out: the next sync matches the new budget's rows. `released` names
  // rows of the old budget, so a mark (and the one before a "not a transfer") is carried only while it holds, and then without it.
  await client.query(
    `INSERT INTO transfer_marks (transaction_id, budget_id, state, created_at, previous)
     SELECT tmap.new, $2, m.state, m.created_at,
            CASE WHEN m.previous IS NOT NULL
                  AND (m.previous->'released' = 'null' OR EXISTS (SELECT 1 FROM transactions lg WHERE lg.id = m.previous->'released'->>'by' AND NOT lg.deleted))
                 THEN jsonb_build_object('state', m.previous->'state', 'released', NULL) END
       FROM transfer_marks m JOIN txn_map tmap ON tmap.old = m.transaction_id
      WHERE m.budget_id = $1
        AND (m.released IS NULL OR EXISTS (SELECT 1 FROM transactions lg WHERE lg.id = m.released->>'by' AND NOT lg.deleted))`,
    [oldId, newId],
  );
  await client.query(
    `INSERT INTO transfer_hints (transaction_id, budget_id, account_id, created_at)
     SELECT tmap.new, $2, acc.new, h.created_at
       FROM transfer_hints h JOIN txn_map tmap ON tmap.old = h.transaction_id JOIN acc_map acc ON acc.old = h.account_id
      WHERE h.budget_id = $1`,
    [oldId, newId],
  );

  // ---- repeat rules + their upcoming occurrences (scheduled transactions
  // carry; future stays scheduled). Rules for ALL accounts copy — a rule on
  // an unlinked account still belongs to the fresh plan. Upcoming rows copy
  // through rule_map with their delta still withheld, exactly as
  // generateDueOccurrences materializes them.
  await client.query(
    `WITH src AS (
     SELECT r.id AS old_id, gen_short_id() AS new_id,
            r.account_id, r.payee_id, r.category_id, r.memo, r.amount,
            r.frequency, r.next_due_date, r.month_last_day, r.deleted
       FROM txn_repeat_rules r
      WHERE r.budget_id = $1
   ), ins AS (
     INSERT INTO txn_repeat_rules
       (id, budget_id, account_id, payee_id, category_id, memo, amount,
        frequency, next_due_date, month_last_day, deleted)
     SELECT s.new_id, $2, acc.new, pay.new, cat.new, s.memo, s.amount,
            s.frequency, s.next_due_date, s.month_last_day, s.deleted
       FROM src s
       JOIN acc_map acc ON acc.old = s.account_id
       LEFT JOIN pay_map pay ON pay.old = s.payee_id
       LEFT JOIN cat_map cat ON cat.old = s.category_id
   )
   INSERT INTO rule_map SELECT old_id, new_id FROM src`,
    [oldId, newId],
  );
  await client.query(
    `INSERT INTO transactions
     (budget_id, account_id, date, amount, payee_id, category_id, memo,
      cleared, approved, repeat, repeat_rule_id, occurrence_date, upcoming, deleted)
   SELECT $2, acc.new, t_old.date, t_old.amount, pay.new, cat.new, t_old.memo,
          'uncleared', true, t_old.repeat, rmap.new, t_old.occurrence_date, true, false
     FROM transactions t_old
     JOIN txn_repeat_rules r_old ON r_old.id = t_old.repeat_rule_id
     JOIN rule_map rmap ON rmap.old = r_old.id
     JOIN acc_map acc ON acc.old = t_old.account_id
     LEFT JOIN pay_map pay ON pay.old = t_old.payee_id
     LEFT JOIN cat_map cat ON cat.old = t_old.category_id
    WHERE t_old.budget_id = $1 AND t_old.upcoming AND NOT t_old.deleted`,
    [oldId, newId],
  );

  // ---- targets, notes, payee pointers (assignments reset — YNAB parity).
  // YNAB targets carry; assignments (budgeted amounts) reset.
  await client.query(
    `INSERT INTO category_targets (budget_id, category_id, kind, amount_cents, config, snooze_month)
   SELECT $2, cat.new, t.kind, t.amount_cents, t.config, t.snooze_month
     FROM category_targets t
     JOIN cat_map cat ON cat.old = t.category_id
    WHERE t.budget_id = $1`,
    [oldId, newId],
  );
  // Category notes carry (all months); month notes reset.
  await client.query(
    `INSERT INTO category_notes (budget_id, category_id, month, note)
   SELECT $2, cat.new, n.month, n.note
     FROM category_notes n
     JOIN cat_map cat ON cat.old = n.category_id
    WHERE n.budget_id = $1`,
    [oldId, newId],
  );
  await client.query(
    `UPDATE payees p_new SET default_category_id = cat.new
     FROM pay_map pay, cat_map cat, payees p_old
    WHERE p_new.budget_id = $1 AND pay.new = p_new.id
      AND pay.old = p_old.id AND p_old.default_category_id = cat.old`,
    [newId],
  );
}

/**
 * Tell the planner about the copied rows. Until autovacuum does, it takes the new budget for an empty one, and the first
 * reads of a large one took up to 20 s. Run it after the copy is committed: the import lock is free by then, and nothing here
 * can undo the copy. Best effort: Postgres skips a table that is locked (by another ANALYZE or autovacuum) or that the role does not
 * own, which is not logged; an error is logged and goes no further.
 *
 * Waits `waitMs` at most, because the copy is done and the person is waiting. A slower ANALYZE goes on in the background: `db` is the
 * pool, whose `query` gives the connection back when the statement ends, and the handler on `done` still takes a late error.
 */
export async function analyzeCopiedTables(db: Pick<Pool, 'query'>, waitMs = 5_000): Promise<void> {
  const done = db.query(`ANALYZE (SKIP_LOCKED) accounts, payees, transactions, subtransactions, ${BANK_ROW_TABLES.join(', ')}`).then(
    () => undefined,
    (err: unknown) => console.warn(`fresh start: statistics not refreshed: ${err instanceof Error ? err.message : String(err)}`),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([done, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); })]);
  clearTimeout(timer);
}

/** New budget row (create: returns id, name). */
export async function insertBudget(db: Queryable, name: string, ownerId: string): Promise<BudgetRow> {
  const budgetResult = await db.query<BudgetRow>(
    'INSERT INTO budgets (name, owner_user_id) VALUES ($1, $2) RETURNING id, name',
    [name, ownerId],
  );
  return budgetResult.rows[0];
}

export async function insertBudgetMember(db: Queryable, budgetId: string, userId: string): Promise<void> {
  await db.query('INSERT INTO public.budget_members (budget_id, user_id) VALUES ($1, $2)', [budgetId, userId]);
}

export async function insertDefaultGroup(db: Queryable, budgetId: string): Promise<void> {
  await db.query('INSERT INTO category_groups (budget_id, name, sort_order) VALUES ($1, $2, $3)', [budgetId, 'Geral', 0]);
}

/** The signed-in caller; owner-only writes match on its id. */
type Caller = { id: string };

export async function renameOwnedBudget(db: Queryable, id: string, name: string, user: Caller) {
  const updated = await db.query(
    `UPDATE public.budgets
       SET name = $1
     WHERE id = $2
       AND ${ownerSql('budgets', '$3')}
     RETURNING id, name`,
    [name, id, user.id],
  );
  return updated.rows[0];
}

export async function archiveOwnedBudget(db: Queryable, id: string, user: Caller) {
  const archived = await db.query(
    `UPDATE public.budgets SET archived_at = now()
       WHERE id = $1
         AND ${ownerSql('budgets', '$2')}
     RETURNING id, name, archived_at`,
    [id, user.id],
  );
  return archived.rows[0];
}

export async function unarchiveOwnedBudget(db: Queryable, id: string, user: Caller) {
  const restored = await db.query(
    `UPDATE public.budgets SET archived_at = NULL
       WHERE id = $1
         AND ${ownerSql('budgets', '$2')}
     RETURNING id, name, archived_at`,
    [id, user.id],
  );
  return restored.rows[0];
}

/** Delete (cascades to every budget-scoped table); undefined when not owned. */
export async function deleteOwnedBudget(db: Queryable, id: string, user: Caller) {
  const deleted = await db.query(
    `DELETE FROM public.budgets
       WHERE id = $1
         AND ${ownerSql('budgets', '$2')}
       RETURNING id`,
    [id, user.id],
  );
  return deleted.rows[0];
}

/** The budget's change revision (bumped by the budget_revision_bump triggers); undefined when no such budget. */
export async function getBudgetRevision(db: Queryable, budgetId: string): Promise<string | undefined> {
  const r = await db.query<{ revision: string }>('SELECT revision FROM public.budgets WHERE id = $1', [budgetId]);
  return r.rows[0]?.revision;
}
