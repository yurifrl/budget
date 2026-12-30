/**
 * Tests for the pure mapping (`./map`): the wire -> local-row rules that must
 * not drift. The fixture is shaped like the production API's answers, not the
 * database, so every assertion is about what the API serves.
 */
import { describe, expect, test } from 'bun:test';

import { ID_RE } from '@shared/id';

import {
  buildPlan,
  isStoredTransaction,
  monthKey,
  monthToDate,
  stableId,
  targetAmountCents,
  type ImportPlan,
  type PreparedTable,
} from './map';

import {
  ACCOUNT_ID,
  BUDGET_ID,
  CATEGORY_ID,
  CONNECTION_ID,
  DEV_USER_ID,
  MEMBER_ID,
  OWNER_ID,
  PAYEE_ID,
  SIMPLE_TXN_ID,
  SPLIT_TXN_ID,
  STORED_TXN_BASE,
  snapshot,
} from './fixture';

const table = (plan: ImportPlan, name: string): PreparedTable => {
  const found = plan.tables.find((t) => t.table === name);
  if (!found) throw new Error(`no ${name} table in the plan`);
  return found;
};

const ids = (plan: ImportPlan, name: string) => table(plan, name).rows.map((r) => r.id);

describe('money and month conversions', () => {
  test('targets convert milliunits to whole cents (rounding, not truncating)', () => {
    expect(targetAmountCents(1500000)).toBe(150000);
    expect(targetAmountCents(1500005)).toBe(150001);
    // Half a cent rounds up (Math.round), never truncates toward zero.
    expect(targetAmountCents(-1500005)).toBe(-150000);
    expect(targetAmountCents(4)).toBe(0);
  });

  test('month keys round-trip first-of-month dates', () => {
    expect(monthKey('2026-11-01')).toBe(202611);
    expect(monthToDate(202611)).toBe('2026-11-01');
    expect(monthToDate(monthKey('2026-01-15'))).toBe('2026-01-01');
  });
});

describe('stableId', () => {
  test('is deterministic, distinct per part, and shaped like an id', () => {
    const a = stableId('assignment', BUDGET_ID, '2026-11-01', CATEGORY_ID);
    expect(a).toBe(stableId('assignment', BUDGET_ID, '2026-11-01', CATEGORY_ID));
    expect(a).not.toBe(stableId('assignment', BUDGET_ID, '2026-12-01', CATEGORY_ID));
    expect(a).not.toBe(stableId('target', BUDGET_ID, CATEGORY_ID));
    expect(a).toMatch(ID_RE);
  });
});

describe('isStoredTransaction', () => {
  test('keeps stored rows and drops derived installment rows', () => {
    expect(snapshot().transactions.filter(isStoredTransaction).map((t) => t.id)).toEqual([SPLIT_TXN_ID, SIMPLE_TXN_ID]);
  });
});

describe('buildPlan', () => {
  test('copies one users row per referenced user, in members order', () => {
    const plan = buildPlan(snapshot());
    expect(plan.users.map((u) => u.id)).toEqual([OWNER_ID, MEMBER_ID]);
    expect(plan.users[1]).toMatchObject({ name: 'Gabriele', email: 'gaabs_nascimento@hotmail.com' });
  });

  test('budgets row carries the owner id, name, archive state and production revision', () => {
    const plan = buildPlan(snapshot());
    expect(table(plan, 'budgets').rows).toEqual([
      { id: BUDGET_ID, name: 'Casa', owner_user_id: OWNER_ID, archived_at: null, revision: 41 },
    ]);
    expect(plan.budgetRevision).toBe(41);
  });

  test('every planned row is scoped to the budget, except the budgets row itself', () => {
    const plan = buildPlan(snapshot());
    for (const t of plan.tables) {
      // `connections` is scoped by user, not by budget.
      if (t.table === 'budgets' || t.table === 'connections') continue;
      for (const row of t.rows) expect(row.budget_id).toBe(BUDGET_ID);
    }
  });

  test('assignments and targets get deterministic ids so a second run is a no-op', () => {
    const first = buildPlan(snapshot());
    const second = buildPlan(snapshot());
    expect(ids(first, 'assignments')).toEqual(ids(second, 'assignments'));
    expect(ids(first, 'category_targets')).toEqual(ids(second, 'category_targets'));
    expect(ids(first, 'assignments')[0]).toBe(stableId('assignment', BUDGET_ID, '2026-11-01', CATEGORY_ID));
    expect(ids(first, 'category_targets')[0]).toBe(stableId('target', BUDGET_ID, CATEGORY_ID));
  });

  test('a category target stores whole cents, not the milliunit wire amount', () => {
    const plan = buildPlan(snapshot());
    expect(table(plan, 'category_targets').rows[0]).toMatchObject({ amount_cents: 150001, kind: 'monthly' });
  });

  test('stored transactions are copied without derived installment rows, legacy fields kept', () => {
    const plan = buildPlan(snapshot());
    const rows = table(plan, 'transactions').rows;
    expect(rows.map((r) => r.id)).toEqual([SPLIT_TXN_ID, SIMPLE_TXN_ID]);
    expect(rows[1]).toMatchObject({
      import_id: 'imp-1',
      import_payee_name: 'PIX ENVIADO',
      flag_color: 'red',
      flag_name: 'Pagar',
      cleared: 'uncleared',
      upcoming: false,
      deleted: false,
    });
    expect(rows[0]).not.toHaveProperty('payee_name');
    expect(rows[0]).not.toHaveProperty('subtransactions');
    expect(rows[0]).not.toHaveProperty('installment');
  });

  test('split legs become subtransactions of their stored parent', () => {
    const plan = buildPlan(snapshot());
    const rows = table(plan, 'subtransactions').rows;
    expect(rows.map((r) => r.transaction_id)).toEqual([SPLIT_TXN_ID, SPLIT_TXN_ID]);
    expect(rows.reduce((sum, r) => sum + Number(r.amount), 0)).toBe(-300000);
  });

  test('split legs hanging off a derived installment row never appear', () => {
    const derivedSplitId = 'eeee0000000';
    const transactions = snapshot().transactions.map((t) =>
      'installment' in t
        ? {
            ...t,
            subtransactions: [
              {
                id: derivedSplitId,
                transaction_id: t.id,
                amount: -50000,
                memo: null,
                payee_id: null,
                category_id: CATEGORY_ID,
                transfer_account_id: null,
                transfer_transaction_id: null,
                deleted: false,
              },
            ],
          }
        : t,
    );
    expect(ids(buildPlan(snapshot({ transactions })), 'subtransactions')).not.toContain(derivedSplitId);
  });

  test('payee renaming rules are copied in order, without the identity seq', () => {
    const plan = buildPlan(snapshot());
    const rows = table(plan, 'payee_renaming_rules').rows;
    expect(rows.map((r) => r.condition)).toEqual(['IMOBILIARIA', 'IMOB']);
    expect(rows[1]).toMatchObject({ payee_id: PAYEE_ID, match_type: 'starts_with', created_at: '2026-01-03T00:00:00.000Z' });
    for (const row of rows) expect(row).not.toHaveProperty('seq');
  });

  test('a field rule keeps its weight and the expression it is judged by; a rule without one has no record', () => {
    const [payee, ...others] = snapshot().payees;
    const rule = { payee_id: PAYEE_ID, match_type: 'metadata' as const, condition: '.a == "b"', created_at: '2026-01-04T00:00:00.000Z' };
    const plan = buildPlan(
      snapshot({
        payees: [
          {
            ...payee,
            rename_rules: [
              { ...rule, id: 'aaaaaaaaaaa', weight: 3, field_condition: '{"document":"52998224725"}', old_condition: '.a == "b"' },
              { ...rule, id: 'bbbbbbbbbbb', field_condition: '{"document":"11144477735"}' },
              { ...rule, id: 'ccccccccccc' },
            ],
          },
          ...others,
        ],
      }),
    );
    expect(table(plan, 'payee_renaming_rules').rows).toMatchObject([
      { match_type: 'field', condition: '{"document":"52998224725"}', weight: 3 },
      { match_type: 'field', condition: '{"document":"11144477735"}', weight: 0 },
      { match_type: 'metadata', condition: '.a == "b"', weight: 0 },
    ]);
    expect(table(plan, 'rename_rule_conversions').rows).toEqual([
      { rule_id: 'aaaaaaaaaaa', budget_id: BUDGET_ID, old_condition: '.a == "b"', new_condition: '{"document":"52998224725"}', rows_before: 0 },
    ]);
  });

  test('payees carry their answer columns and keep the transfer account link', () => {
    const plan = buildPlan(snapshot());
    const rows = table(plan, 'payees').rows;
    expect(rows[0]).toMatchObject({ default_category_id: CATEGORY_ID, transfer_rule: null, transfer_rule_account_id: null });
    expect(rows[0]).not.toHaveProperty('rename_condition');
    expect(rows[1]).toMatchObject({ transfer_account_id: ACCOUNT_ID, name: 'Transfer : Nubank conta' });
  });

  test('only the connections an account of this budget points at are copied', () => {
    const plan = buildPlan(snapshot());
    const rows = table(plan, 'connections').rows;
    expect(rows.map((r) => r.id)).toEqual([CONNECTION_ID]);
    expect(rows[0]).toMatchObject({ user_id: MEMBER_ID, provider: 'pluggy', external_id: 'item-1' });
  });

  test('a connection with no linked_by falls back to the budget owner', () => {
    const connections = snapshot().connections.map((c) => ({ ...c, linked_by: null }));
    expect(table(buildPlan(snapshot({ connections })), 'connections').rows[0].user_id).toBe(OWNER_ID);
  });

  test('notes carry their month', () => {
    const plan = buildPlan(snapshot());
    expect(table(plan, 'category_notes').rows[0]).toEqual({
      budget_id: BUDGET_ID,
      category_id: CATEGORY_ID,
      month: '2026-11-01',
      note: 'subiu',
    });
    expect(table(plan, 'month_notes').rows[0]).toEqual({ budget_id: BUDGET_ID, month: '2026-11-01', note: 'mes apertado' });
  });

  test('repeat rules keep their payee, category and account links', () => {
    const plan = buildPlan(snapshot());
    expect(table(plan, 'txn_repeat_rules').rows[0]).toMatchObject({
      account_id: ACCOUNT_ID,
      payee_id: PAYEE_ID,
      category_id: CATEGORY_ID,
      amount: -150000,
      frequency: 'monthly',
    });
  });

  test('plan order is parent-first: rules before transactions, groups before categories', () => {
    const order = buildPlan(snapshot()).tables.map((t) => t.table);
    expect(order.indexOf('budgets')).toBeLessThan(order.indexOf('accounts'));
    expect(order.indexOf('category_groups')).toBeLessThan(order.indexOf('category_bundles'));
    expect(order.indexOf('category_bundles')).toBeLessThan(order.indexOf('categories'));
    expect(order.indexOf('accounts')).toBeLessThan(order.indexOf('payees'));
    expect(order.indexOf('payees')).toBeLessThan(order.indexOf('payee_renaming_rules'));
    expect(order.indexOf('txn_repeat_rules')).toBeLessThan(order.indexOf('transactions'));
    expect(order.indexOf('transactions')).toBeLessThan(order.indexOf('subtransactions'));
    expect(order.indexOf('categories')).toBeLessThan(order.indexOf('category_targets'));
  });

  test('a reference to a row the API did not serve is nulled, or the row dropped when NOT NULL, and reported', () => {
    const gone = 'dead0000000';
    const orphanCategory = { ...STORED_TXN_BASE, id: 'aaaa0000001', date: '2026-11-02', amount: -1000, category_id: gone };
    const orphanAccount = { ...STORED_TXN_BASE, id: 'aaaa0000002', date: '2026-11-03', amount: -2000, account_id: gone };
    const plan = buildPlan(snapshot({ transactions: [...snapshot().transactions, orphanCategory, orphanAccount] }));
    const rows = table(plan, 'transactions').rows;

    expect(rows.some((r) => r.id === orphanAccount.id)).toBe(false);
    expect(rows.find((r) => r.id === orphanCategory.id)?.category_id).toBeNull();
    expect(plan.drops).toEqual([
      { table: 'transactions', column: 'account_id', nulled: 0, dropped: 1 },
      { table: 'transactions', column: 'category_id', nulled: 1, dropped: 0 },
    ]);
  });

  test('a bank connection is copied disabled, whatever production says', () => {
    const plan = buildPlan(snapshot());
    expect(table(plan, 'connections').rows[0]).toMatchObject({
      id: CONNECTION_ID,
      provider: 'pluggy',
      external_id: 'item-1',
      status: 'disconnected',
      paused_from: null,
    });
    // The disabled state carries the reason, so the local UI shows why sync is off.
    expect(String(table(plan, 'connections').rows[0].status_message)).toMatch(/disabled/i);
  });

  test('the provider record of an imported row is carried, with `edited` blocking the sync', () => {
    const plan = buildPlan(snapshot());
    expect(table(plan, 'connection_transactions').rows).toEqual([
      {
        transaction_id: SIMPLE_TXN_ID,
        budget_id: BUDGET_ID,
        provider: 'pluggy',
        external_transaction_id: 'bank-1',
        bank_text: 'PIX ENVIADO',
        synced_date: '2026-11-03',
        synced_amount: -50000,
        synced_memo: '',
        synced_payee_name: 'PIX ENVIADO',
        last_synced_payload: JSON.stringify({ date: '2026-11-03', amount: -50000, memo: '', payee: 'PIX ENVIADO' }),
        raw_payload: JSON.stringify({ description: 'PIX ENVIADO', operationType: 'PIX' }),
        raw_received_at: '2026-11-03T12:00:00.000Z',
        blocked: true,
        updated_at: '2026-11-03T12:00:00.000Z',
      },
    ]);
    const row = { transaction_id: SIMPLE_TXN_ID, budget_id: BUDGET_ID };
    expect(table(plan, 'pluggy_transactions').rows).toMatchObject([{ ...row, operation_type: 'PIX', category: null, own_name: 'Ana Lima', own_document: '12345678844' }]);
    expect(table(plan, 'pluggy_card_transactions').rows).toMatchObject([{ ...row, installment_number: 1, total_installments: 3, card_number: null }]);
    expect(table(plan, 'pluggy_transaction_parties').rows).toMatchObject([{ ...row, role: 'payer', name: 'Ana Lima' }, { ...row, role: 'receiver', name: 'Loja X', document: null }]);
    expect(table(plan, 'transaction_other_parties').rows).toMatchObject([{ ...row, direction: 'receiver', name: 'Loja X' }]);
    expect(table(plan, 'statement_rows').rows).toEqual([]);
  });

  test('a local-only member is added to the copy, and never replaces production members', () => {
    const plan = buildPlan(snapshot(), { extraMemberIds: [OWNER_ID, DEV_USER_ID] });
    expect(table(plan, 'budget_members').rows.map((r) => r.user_id)).toEqual([OWNER_ID, MEMBER_ID, DEV_USER_ID]);
    expect(plan.localMemberIds).toEqual([DEV_USER_ID]);
  });
});
