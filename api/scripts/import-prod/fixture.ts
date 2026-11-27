/**
* A production-shaped snapshot of one budget, shared by the importer's tests:
* `map.test.ts` (the pure rules) and `sink.test.ts` (the write side).
* Shaped like the production API's answers, not the database.
 */
import type { ProdSnapshot } from './source';

export const BUDGET_ID = 'b35979ff-cce2-4226-9d70-bfc8b45bf1ec';
export const OWNER_ID = 'b51bdaf3-8f9c-4f32-a1e3-b505e9caaa19';
export const MEMBER_ID = '869b0fe0-865a-4a96-a4c8-9a00395b226c';
export const GROUP_ID = '11111111-1111-1111-1111-111111111111';
export const BUNDLE_ID = '22222222-2222-2222-2222-222222222222';
export const CATEGORY_ID = '33333333-3333-3333-3333-333333333333';
export const ACCOUNT_ID = '44444444-4444-4444-4444-444444444444';
export const PAYEE_ID = '55555555-5555-5555-5555-555555555555';
/** The local dev user the API resolves to when auth is off. */
export const DEV_USER_ID = '2a384fca-40c7-4781-bef1-79c1b59deb1d';
export const TRANSFER_PAYEE_ID = '66666666-6666-6666-6666-666666666666';
export const CONNECTION_ID = '77777777-7777-7777-7777-777777777777';
export const SPLIT_TXN_ID = '88888888-8888-8888-8888-888888888888';
export const SIMPLE_TXN_ID = '99999999-9999-9999-9999-999999999999';
export const UNREFERENCED_CONNECTION_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

export const avatar = (seed: string) => ({ seed, image_version: null });

export const STORED_TXN_BASE = {
  account_id: ACCOUNT_ID,
  payee_id: null,
  payee_name: null,
  category_id: CATEGORY_ID,
  memo: null,
  cleared: 'uncleared' as const,
  approved: false,
  flag_color: '' as const,
  flag_name: '',
  transfer_account_id: null,
  transfer_transaction_id: null,
  matched_transaction_id: null,
  import_id: null,
  import_payee_name: null,
  import_payee_name_original: null,
  debt_transaction_type: null,
  repeat: '',
  repeat_rule_id: null,
  occurrence_date: null,
  upcoming: false,
  deleted: false,
};

export function snapshot(overrides: Partial<ProdSnapshot> = {}): ProdSnapshot {
  const base: ProdSnapshot = {
    budget: {
      id: BUDGET_ID,
      name: 'Casa',
      archived_at: null,
      is_owner: true,
      owner: { user_id: OWNER_ID, name: 'Yuri Freire', email: 'yurifl03@gmail.com', avatar: avatar(OWNER_ID) },
      member_count: 2,
      revision: 41,
    },
    members: [
      {
        user_id: OWNER_ID,
        email: 'yurifl03@gmail.com',
        name: 'Yuri Freire',
        avatar: avatar(OWNER_ID),
        is_owner: true,
        is_me: true,
        pending: false,
      },
      {
        user_id: MEMBER_ID,
        email: 'gaabs_nascimento@hotmail.com',
        name: 'Gabriele',
        avatar: avatar(MEMBER_ID),
        is_owner: false,
        is_me: false,
        pending: false,
      },
    ],
    groups: [
      {
        id: GROUP_ID,
        name: 'Gastos fixos',
        sort_order: 0,
        is_credit_card_payments: false,
        hidden: false,
        internal: false,
        deleted: false,
        account_id: null,
      },
    ],
    bundles: [{ id: BUNDLE_ID, group_id: GROUP_ID, name: 'Casa' }],
    categories: [
      {
        id: CATEGORY_ID,
        group_id: GROUP_ID,
        name: 'Aluguel',
        sort_order: 0,
        note: null,
        hidden: false,
        internal: false,
        deleted: false,
        goal_type: 'MF',
        goal_needs_whole_amount: false,
        goal_day: null,
        goal_cadence: 1,
        goal_cadence_frequency: 1,
        goal_creation_month: '2026-01-01',
        goal_target: 1500000,
        goal_target_date: null,
        goal_snoozed_at: null,
        user_id: null,
        bundle_id: BUNDLE_ID,
        account_id: null,
      },
    ],
    targets: [
      {
        budget_id: BUDGET_ID,
        category_id: CATEGORY_ID,
        kind: 'monthly',
        amount: 1500005,
        snooze_month: null,
        config: {},
      },
    ],
    accounts: [
      {
        id: ACCOUNT_ID,
        name: 'Nubank conta',
        type: 'checking',
        account_group: 'CASH',
        on_budget: true,
        closed: false,
        note: null,
        cleared_balance: 100560,
        uncleared_balance: 0,
        transfer_payee_id: TRANSFER_PAYEE_ID,
        direct_import_linked: true,
        direct_import_in_error: false,
        connection_id: CONNECTION_ID,
        external_account_id: 'ext-1',
        institution: 'Nubank',
        user_id: null,
        currency: 'BRL',
        last_reconciled_at: null,
        debt_interest_rates: null,
        debt_minimum_payments: null,
        debt_escrow_amounts: null,
        sort_order: 0,
        deleted: false,
      },
    ],
    payees: [
      {
        id: PAYEE_ID,
        name: 'Imobiliaria',
        transfer_account_id: null,
        deleted: false,
        hidden: false,
        categorization_mode: 'auto',
        default_category_id: CATEGORY_ID,
        rename_match_type: 'contains',
        rename_condition: 'IMOBILIARIA',
        rename_rules: [
          {
            id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            payee_id: PAYEE_ID,
            match_type: 'contains',
            condition: 'IMOBILIARIA',
            created_at: '2026-01-02T00:00:00.000Z',
          },
          {
            id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
            payee_id: PAYEE_ID,
            match_type: 'starts_with',
            condition: 'IMOB',
            created_at: '2026-01-03T00:00:00.000Z',
          },
        ],
        transaction_count: 4,
        last_used_date: '2026-11-02',
        inferred_category_id: CATEGORY_ID,
        inferred_category_name: 'Aluguel',
        transfer_rule: null,
        transfer_rule_account_id: null,
      },
      {
        id: TRANSFER_PAYEE_ID,
        name: 'Transfer : Nubank conta',
        transfer_account_id: ACCOUNT_ID,
        deleted: false,
        hidden: false,
        categorization_mode: 'auto',
        default_category_id: null,
        rename_match_type: null,
        rename_condition: null,
        transaction_count: 0,
        last_used_date: null,
        inferred_category_id: null,
        inferred_category_name: null,
        transfer_rule: null,
        transfer_rule_account_id: null,
      },
    ],
    transactions: [
      {
        ...STORED_TXN_BASE,
        id: SPLIT_TXN_ID,
        date: '2026-11-02',
        amount: -300000,
        payee_id: PAYEE_ID,
        payee_name: 'Imobiliaria',
        category_id: null,
        cleared: 'cleared',
        approved: true,
        subtransactions: [
          {
            id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
            transaction_id: SPLIT_TXN_ID,
            amount: -200000,
            memo: 'aluguel',
            payee_id: PAYEE_ID,
            category_id: CATEGORY_ID,
            transfer_account_id: null,
            transfer_transaction_id: null,
            deleted: false,
          },
          {
            id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
            transaction_id: SPLIT_TXN_ID,
            amount: -100000,
            memo: 'condominio',
            payee_id: PAYEE_ID,
            category_id: CATEGORY_ID,
            transfer_account_id: null,
            transfer_transaction_id: null,
            deleted: false,
          },
        ],
      },
      {
        ...STORED_TXN_BASE,
        id: SIMPLE_TXN_ID,
        date: '2026-11-03',
        amount: -50000,
        flag_color: 'red',
        flag_name: 'Pagar',
        import_id: 'imp-1',
        import_payee_name: 'PIX ENVIADO',
        import_payee_name_original: 'PIX ENVIADO',
        subtransactions: [],
      },
      {
        // Derived, never stored: a card installment the bank has not billed.
        ...STORED_TXN_BASE,
        id: `installment:${SIMPLE_TXN_ID}:2`,
        date: '2026-12-03',
        amount: -50000,
        upcoming: true,
        installment: { number: 2, total: 3 },
      },
    ],
    assignments: [{ month: '2026-11-01', category_id: CATEGORY_ID, budgeted: -300000 }],
    repeatRules: [
      {
        id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
        account_id: ACCOUNT_ID,
        payee_id: PAYEE_ID,
        category_id: CATEGORY_ID,
        memo: null,
        amount: -150000,
        frequency: 'monthly',
        next_due_date: '2026-12-05',
        month_last_day: false,
        deleted: false,
      },
    ],
    monthNotes: [{ month: '2026-11-01', note: 'mes apertado' }],
    categoryNotes: [{ category_id: CATEGORY_ID, note: 'subiu', month: '2026-11-01' }],
    connections: [
      {
        id: CONNECTION_ID,
        provider: 'pluggy',
        external_id: 'item-1',
        client_user_id: 'client-1',
        status: 'connected',
        status_message: null,
        environment: 'production',
        key_source: 'shared',
        institution: 'Nubank',
        last_synced_at: '2026-11-27T10:00:00.000Z',
        sync_window_days: null,
        linked_by: { user_id: MEMBER_ID, name: 'Gabriele', email: 'gaabs_nascimento@hotmail.com', avatar: avatar(MEMBER_ID) },
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-11-27T10:00:00.000Z',
      },
      {
        // Not referenced by any account of this budget: must not be copied.
        id: UNREFERENCED_CONNECTION_ID,
        provider: 'pluggy',
        external_id: 'item-2',
        client_user_id: null,
        status: 'connected',
        status_message: null,
        environment: 'production',
        key_source: 'own',
        institution: 'Itau',
        last_synced_at: null,
        sync_window_days: null,
        linked_by: null,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    imports: [
      {
        transaction_id: SIMPLE_TXN_ID,
        provider: 'pluggy',
        bank_transaction_id: 'bank-1',
        connection_id: CONNECTION_ID,
        bank_name: 'Itau',
        state: 'edited',
        last_synced_payload: { amount: -50000 },
        raw: { description: 'PIX ENVIADO', creditCardMetadata: { installmentNumber: 1, totalInstallments: 3 } },
        raw_received_at: '2026-11-03T12:00:00.000Z',
        updated_at: '2026-11-03T12:00:00.000Z',
      },
    ],
  };
  return { ...base, ...overrides };
}
