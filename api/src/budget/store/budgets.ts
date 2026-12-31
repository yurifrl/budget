/**
 * Budget store: budgets (list, create, rename, archive, delete, fresh start).
 * SQL only (moved verbatim from routes/budgets.ts); every function takes a
 * Queryable. Owner/member predicates come from ../ownership.
 */
import type { Pool } from 'pg';

import { DEFAULT_GROUP_NAME } from '@shared/domain/category-groups';
import type { Queryable } from '../../core/db';
import { personRefSql, type PersonRefRow } from '../../user';
import { accessibleBudgetSql, ownerSql } from '../ownership';
import { KEPT_PAYEES_CTES } from './payee-merge';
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

/** A mark's `released` record (`ReleaseSnapshot`) in the ids of the new budget; null when the row that released it is not carried live. */
const carriedRelease = (released: string) => `(
  SELECT ${released} || jsonb_build_object('by', leg.new, 'payee_id', pay.new, 'category_id', cat.new)
    FROM txn_map leg JOIN transactions n ON n.id = leg.new AND NOT n.deleted
    LEFT JOIN kept k ON k.id = ${released}->>'payee_id'
    LEFT JOIN pay_map pay ON pay.old = COALESCE(k.target_id, ${released}->>'payee_id')
    LEFT JOIN cat_map cat ON cat.old = ${released}->>'category_id'
   WHERE leg.old = ${released}->>'by')`;

/**
 * What belongs to the pairs the copy kept, so they are taken apart there as in the old budget: the link records, and the steps of
 * the Assigned list that made them. A record about a pair that is not in the copy would name a missing row, and is left out; so is a
 * step already taken back, which nothing reads. Merges are not copied: a payee merged since the link is the one that was kept.
 */
async function copyTransferLinks(client: Queryable, oldId: string, newId: string): Promise<void> {
  await client.query(
    `WITH RECURSIVE ${KEPT_PAYEES_CTES}
     INSERT INTO transfer_links
       (transaction_id, budget_id, peer_transaction_id, method, prev_payee_id, prev_category_id, prev_blocked, created_mirror, created_at, prev_hint_account_id, prev_transfer_account_id)
     SELECT n.id, $2, peer.new, l.method, pay.new, cat.new, l.prev_blocked, l.created_mirror, l.created_at, hint.new, waited.new
       FROM transfer_links l
       JOIN txn_map tmap ON tmap.old = l.transaction_id
       JOIN txn_map peer ON peer.old = l.peer_transaction_id
       JOIN transactions n ON n.id = tmap.new AND n.transfer_transaction_id = peer.new
       LEFT JOIN kept k ON k.id = l.prev_payee_id
       LEFT JOIN pay_map pay ON pay.old = COALESCE(k.target_id, l.prev_payee_id)
       LEFT JOIN cat_map cat ON cat.old = l.prev_category_id
       LEFT JOIN acc_map hint ON hint.old = l.prev_hint_account_id
       LEFT JOIN acc_map waited ON waited.old = l.prev_transfer_account_id
      WHERE l.budget_id = $1`,
    [oldId, newId],
  );
  // The rule a step made is the copied one with the same text on the same payee.
  await client.query(
    `WITH step_rows AS (
     SELECT x.assignment_id, n.id AS transaction_id, x.prev_mark, hint.new AS hint, cat.new AS category, peer.new AS counterpart, peer_hint.new AS counterpart_hint
       FROM transfer_assignment_rows x
       JOIN txn_map tmap ON tmap.old = x.transaction_id
       JOIN txn_map peer ON peer.old = x.counterpart_id
       JOIN transactions n ON n.id = tmap.new AND n.transfer_transaction_id = peer.new
       LEFT JOIN acc_map hint ON hint.old = x.prev_hint_account_id
       LEFT JOIN acc_map peer_hint ON peer_hint.old = x.prev_counterpart_hint_account_id
       LEFT JOIN cat_map cat ON cat.old = x.prev_category_id
      WHERE x.budget_id = $1
   ), steps AS MATERIALIZED (
     SELECT a.id AS old_id, gen_short_id() AS new_id, acc.new AS account_id, pay.new AS payee_id, a.identity_kind, a.created_at,
            rule.id AS rule_id, a.rule_created AND rule.id IS NOT NULL AS rule_created
       FROM transfer_assignments a
       LEFT JOIN acc_map acc ON acc.old = a.account_id
       LEFT JOIN pay_map pay ON pay.old = a.payee_id
       LEFT JOIN payee_renaming_rules r ON r.id = a.rule_id AND r.budget_id = $1
       LEFT JOIN pay_map rule_payee ON rule_payee.old = r.payee_id
       LEFT JOIN payee_renaming_rules rule ON rule.budget_id = $2 AND rule.payee_id = rule_payee.new AND rule.match_type = r.match_type AND rule.condition = r.condition
      WHERE a.budget_id = $1 AND a.undone_at IS NULL AND a.category_id IS NULL AND a.id IN (SELECT assignment_id FROM step_rows)
   ), ins AS (
     INSERT INTO transfer_assignments (id, budget_id, account_id, payee_id, identity_kind, created_at, rule_id, rule_created)
     SELECT new_id, $2, account_id, payee_id, identity_kind, created_at, rule_id, rule_created FROM steps
   )
   INSERT INTO transfer_assignment_rows
     (assignment_id, transaction_id, budget_id, prev_mark, prev_hint_account_id, prev_category_id, counterpart_id, prev_counterpart_hint_account_id)
   SELECT s.new_id, x.transaction_id, $2, x.prev_mark, x.hint, x.category, x.counterpart, x.counterpart_hint
     FROM step_rows x JOIN steps s ON s.old_id = x.assignment_id`,
    [oldId, newId],
  );
}

/**
 * Fresh-start carry-over from `oldId` into `newId`, inside the caller's
 * transaction (the temp id-map tables are ON COMMIT DROP): payees, accounts
 * (linked ones keep balance and history through today, with the transfers between them), plan structure,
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
  // the flag of an imported plan) keep their balance — the materialized
  // cleared/uncleared pair, less the rows not carried (taken off below, once
  // they are known); unlinked ones reset to zero so the fresh plan starts from
  // actuals only. transfer_payee_id is patched from the maps below.
  await client.query(
    `WITH src AS (
     SELECT a.id AS old_id, gen_short_id() AS new_id, name, type, account_group,
            on_budget, l.linked,
            CASE WHEN l.linked THEN cleared_balance ELSE 0 END AS cleared_balance,
            CASE WHEN l.linked THEN uncleared_balance ELSE 0 END AS uncleared_balance,
            sort_order, created_at, closed, note, direct_import_linked,
            direct_import_in_error, debt_interest_rates, debt_minimum_payments,
            debt_escrow_amounts, deleted, connection_id, external_account_id, institution, user_id, currency
       FROM accounts a
      CROSS JOIN LATERAL (SELECT a.direct_import_linked OR (a.connection_id IS NOT NULL AND a.external_account_id IS NOT NULL) AS linked) l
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
  // The two sides of a transfer point at each other again when both are
  // carried live, so a side entered by hand for a later day is carried with an
  // other side that is. When only one is, it stays a transfer to that account
  // (payee, account, no category) without another side.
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
            t.debt_transaction_type, t.repeat, t.reconciliation_transfer, t.deleted OR NOT acc.linked AS deleted,
            acc.new AS new_account_id
       FROM transactions t
       JOIN acc_map acc ON acc.old = t.account_id
       LEFT JOIN connection_transactions cs ON cs.transaction_id = t.id
       LEFT JOIN pluggy_transactions pt ON pt.transaction_id = t.id
      WHERE t.budget_id = $1 AND NOT t.upcoming
        AND CASE WHEN cs.transaction_id IS NULL THEN acc.linked AND NOT t.deleted AND (t.date <= current_date OR EXISTS (
                   SELECT 1 FROM transactions o JOIN acc_map oacc ON oacc.old = o.account_id AND oacc.linked
                    WHERE o.id = t.transfer_transaction_id AND o.transfer_transaction_id = t.id AND NOT o.deleted AND NOT o.upcoming
                      AND (o.date <= current_date OR EXISTS (SELECT 1 FROM connection_transactions ocs WHERE ocs.transaction_id = o.id))))
                 ELSE acc.linked OR t.deleted OR pt.pluggy_account_id IS NULL
                      OR pt.pluggy_account_id IN (SELECT external_account_id FROM acc_map WHERE external_account_id IS NOT NULL) END
   ), ins AS (
     INSERT INTO transactions
       (id, budget_id, account_id, date, amount, payee_id, category_id, memo,
        cleared, approved, flag_color, flag_name,
        transfer_account_id,
        import_id, import_payee_name, import_payee_name_original,
        debt_transaction_type, matched_transaction_id, repeat, reconciliation_transfer, deleted)
     SELECT s.new_id, $2, s.new_account_id, s.date, s.amount, pay.new, cat.new, s.memo,
            s.cleared, s.approved, s.flag_color, s.flag_name,
            acc2.new,
            s.import_id, s.import_payee_name, s.import_payee_name_original,
            s.debt_transaction_type, NULL, s.repeat, s.reconciliation_transfer, s.deleted
       FROM src s
       LEFT JOIN acc_map acc2 ON acc2.old = s.transfer_account_id
       LEFT JOIN pay_map pay ON pay.old = s.payee_id
       LEFT JOIN cat_map cat ON cat.old = s.category_id
   )
   INSERT INTO txn_map SELECT old_id, new_id FROM src`,
    [oldId, newId],
  );
  // The other side is set once both rows exist, through the key of `txn_map`. Joining `src` to itself in the insert compares
  // every row with every row when the table's statistics are old (30 s for 12,000 rows).
  await client.query(
    `UPDATE transactions n SET transfer_transaction_id = peer.new
       FROM txn_map tmap
       JOIN transactions t ON t.id = tmap.old
       JOIN transactions o ON o.id = t.transfer_transaction_id AND o.transfer_transaction_id = t.id
       JOIN txn_map peer ON peer.old = o.id
       JOIN transactions other ON other.id = peer.new AND NOT other.deleted
      WHERE n.id = tmap.new AND NOT n.deleted`,
  );
  await client.query(
    `UPDATE accounts a SET cleared_balance = a.cleared_balance - gone.cleared, uncleared_balance = a.uncleared_balance - gone.uncleared
       FROM (SELECT acc.new,
                    COALESCE(sum(t.amount) FILTER (WHERE t.cleared <> 'uncleared'), 0)::bigint AS cleared,
                    COALESCE(sum(t.amount) FILTER (WHERE t.cleared = 'uncleared'), 0)::bigint AS uncleared
               FROM transactions t JOIN acc_map acc ON acc.old = t.account_id AND acc.linked
              WHERE t.budget_id = $1 AND NOT t.deleted AND NOT t.upcoming AND NOT EXISTS (SELECT 1 FROM txn_map tmap WHERE tmap.old = t.id)
              GROUP BY acc.new) gone
      WHERE a.id = gone.new`,
    [oldId],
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
  // In an account without a link, which starts at zero, no row comes back when the bank sends it again.
  await client.query(
    `UPDATE connection_transactions cs SET removed_by_sync = false
       FROM transactions t JOIN acc_map acc ON acc.new = t.account_id AND NOT acc.linked
      WHERE cs.budget_id = $1 AND cs.transaction_id = t.id AND cs.removed_by_sync`,
    [newId],
  );
  await copyTransferLinks(client, oldId, newId);
  // Two rows the person said are not the same are not offered as duplicates again. A kept bank row needs no record: it is the
  // transfer now, and the created row it replaced is deleted and not carried.
  await client.query(
    `INSERT INTO duplicate_steps (budget_id, kind, reconciliation_id, bank_transaction_id, other_transaction_id, created_at)
     SELECT $2, d.kind, created.new, bank.new, other.new, d.created_at
       FROM duplicate_steps d
       JOIN txn_map created ON created.old = d.reconciliation_id
       JOIN txn_map bank ON bank.old = d.bank_transaction_id
       LEFT JOIN txn_map other ON other.old = d.other_transaction_id
      WHERE d.budget_id = $1 AND d.kind = 'dismiss' AND d.undone_at IS NULL`,
    [oldId, newId],
  );
  // A row the person took out of transfer matching stays out: the next sync matches the new budget's rows. A mark (and the one
  // before a "not a transfer") is carried only while it holds. The row that released it is named by its new id; when that row is
  // not carried, the mark stays without it.
  await client.query(
    `WITH RECURSIVE ${KEPT_PAYEES_CTES}
     INSERT INTO transfer_marks (transaction_id, budget_id, state, created_at, released, previous)
     SELECT tmap.new, $2, m.state, m.created_at, ${carriedRelease('m.released')},
            CASE WHEN m.previous IS NOT NULL
                  AND (m.previous->'released' = 'null' OR EXISTS (SELECT 1 FROM transactions lg WHERE lg.id = m.previous->'released'->>'by' AND NOT lg.deleted))
                 THEN jsonb_build_object('state', m.previous->'state', 'released', ${carriedRelease("m.previous->'released'")}) END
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
  await db.query('INSERT INTO category_groups (budget_id, name, sort_order) VALUES ($1, $2, $3)', [budgetId, DEFAULT_GROUP_NAME, 0]);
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
