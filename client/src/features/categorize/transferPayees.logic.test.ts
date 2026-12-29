import { describe, expect, test } from 'bun:test';

import type { TransferPayeeGroup, TransferPayeeRow } from '@/budget/data/api';
import type { Account } from '@/domain/types';

import {
  defaultTransferAccount,
  groupDefaultAccount,
  groupRuleDrafts,
  groupRulesToRemove,
  groupTransferRows,
  identityStepText,
  isMetadataGroup,
  metadataEntries,
  otherSidePlan,
  payeeCount,
  peersResultText,
  rowMatchLabel,
  targetAccounts,
  transferCountLabel,
} from './transferPayees.logic';

const account = (id: string, over: Partial<Account> = {}): Account =>
  ({
    id,
    name: id,
    type: 'checking',
    group: 'CASH',
    onBudget: true,
    clearedBalance: 0,
    unclearedBalance: 0,
    workingBalance: 0,
    reconciledBalance: null,
    ...over,
  }) as Account;

const row = (id: string, over: Partial<TransferPayeeRow> = {}): TransferPayeeRow => ({
  transaction_id: id,
  account_id: 'a1',
  account_name: 'Conta',
  date: '2026-12-01',
  amount: -1000,
  bank_label: null,
  matched: false,
  candidate_count: 0,
  identity_suggestion_id: null,
  bank_data: null,
  also_fits: [],
  bank_names: [],
  bank_text: null,
  metadata: null,
  ...over,
});

const group = (over: Partial<TransferPayeeGroup> = {}): TransferPayeeGroup => ({
  payee_id: 'p1',
  payee_name: 'Yuri',
  answer: null,
  rows: [row('t1')],
  total: -1000,
  first_date: '2026-12-01',
  last_date: '2026-12-01',
  matched: 0,
  ambiguous: 0,
  unmatched: 1,
  to_check: 0,
  suggested_account_id: null,
  ...over,
});

describe('payee counts', () => {
  test('the tab counts payees and their waiting rows together, as the label says', () => {
    const groups = [group(), group({ payee_id: 'p2', rows: [row('t2'), row('t3')] })];
    expect(payeeCount(groups)).toEqual({ payees: 2, transactions: 3 });
    expect(transferCountLabel({ payees: 12, transactions: 340 })).toBe('12 payees / 340 transactions');
    expect(transferCountLabel({ payees: 1, transactions: 1 })).toBe('1 payee / 1 transaction');
  });

  test('the label shows a neutral ellipsis while the payees read is loading', () => {
    expect(transferCountLabel({ payees: 0, transactions: 0 }, true)).toBe('…');
    expect(transferCountLabel({ payees: 2, transactions: 7 }, true)).toBe('…');
  });
});

describe('target accounts', () => {
  test('closed and off-budget accounts are never offered', () => {
    const all = [
      account('open'),
      account('closed', { group: 'CLOSED' }),
      account('off', { onBudget: false }),
    ];
    expect(targetAccounts(all).map((a) => a.id)).toEqual(['open']);
  });

  test('the picker starts on the answer account, else the Jev suggestion, else nothing', () => {
    const targets = [account('a1'), account('a2')];
    expect(
      defaultTransferAccount({ answer: { kind: 'transfer', account_id: 'a1' }, suggested_account_id: 'a2' }, targets),
    ).toBe('a1');
    expect(
      defaultTransferAccount({ answer: { kind: 'transfer', account_id: 'gone' }, suggested_account_id: 'a2' }, targets),
    ).toBe('a2');
    expect(defaultTransferAccount({ answer: null, suggested_account_id: 'a2' }, targets)).toBe('a2');
    expect(defaultTransferAccount({ answer: { kind: 'transfer', account_id: null }, suggested_account_id: null }, targets)).toBeNull();
  });
});

describe('match status', () => {
  test('only rows with no candidate at all can have the other side created', () => {
    const g = group({
      rows: [
        row('matched', { matched: true, candidate_count: 1 }),
        row('ambiguous', { candidate_count: 2 }),
        row('unmatched', { candidate_count: 0 }),
      ],
    });
    expect(otherSidePlan(g)).toEqual({ create: [g.rows[2]!], leftOut: 0 });
    expect(rowMatchLabel(g.rows[0]!)).toBe('match');
    expect(rowMatchLabel(g.rows[1]!)).toBe('several matches');
    expect(rowMatchLabel(g.rows[2]!)).toBe('no match');
  });
});

describe('grouping by counterparty metadata', () => {
  const pluggy = (branch: string, accountNo: string) => ({
    paymentData: {
      receiver: { name: 'Yuri', branchNumber: branch, accountNumber: accountNo },
    },
  });

  test('rows with the same agency and account across payees become one counterparty group', () => {
    const groups = groupTransferRows([
      group({
        payee_id: 'p1',
        payee_name: 'Pix enviado Yuri',
        rows: [row('t1', { amount: -1000, metadata: pluggy('0001', '57930417') })],
      }),
      group({
        payee_id: 'p2',
        payee_name: 'PIX TRANSF YURI',
        rows: [row('t2', { amount: -2000, metadata: pluggy('1', '579-30417') })],
      }),
    ]);
    expect(groups).toHaveLength(1);
    const [g] = groups;
    expect(g!.key).toBe('cp:acct:1/57930417');
    expect(g!.label).toBe('Agency 0001 / Account 57930417');
    expect(g!.rows.map((r) => r.transaction_id)).toEqual(['t1', 't2']);
    expect(g!.payees.map((p) => p.payee_name)).toEqual(['Pix enviado Yuri', 'PIX TRANSF YURI']);
    expect(g!.total).toBe(-3000);
    expect(g!.unmatched).toBe(2);
  });

  test('rows with no counterparty stay in their payee group', () => {
    const groups = groupTransferRows([
      group({ payee_id: 'p1', payee_name: 'Sem metadado', rows: [row('t1')] }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe('payee:p1');
    expect(groups[0]!.label).toBe('Sem metadado');
    expect(groups[0]!.counterparty).toBeNull();
  });

  test('the rule drafts follow the row shape and keep the text fallback for old rows', () => {
    const pluggyGroup = groupTransferRows([
      group({ rows: [row('t1', { amount: -1000, metadata: pluggy('0001', '57930417') })] }),
    ])[0]!;
    expect(groupRuleDrafts(pluggyGroup)).toEqual({
      metadata: [
        '.paymentData.receiver.branchNumber == "0001" and .paymentData.receiver.accountNumber == "57930417"',
      ],
      text: ['Conta: 57930417'],
    });

    const statementGroup = groupTransferRows([
      group({
        rows: [row('t2', { metadata: { counterparty: { document: '54.066.665/0001-27' } } })],
      }),
    ])[0]!;
    expect(groupRuleDrafts(statementGroup)).toEqual({
      metadata: ['.counterparty.document == "54.066.665/0001-27"'],
      text: [],
    });
  });

  test('own document rows split back by payee and emit no own-document rule', () => {
    const ownDoc = {
      paymentData: {
        payer: {
          name: 'Pix enviado Yuri',
          branchNumber: null,
          accountNumber: null,
          documentNumber: { type: 'CPF', value: '397.004.978-44' },
        },
        receiver: {
          name: 'Yuri',
          branchNumber: null,
          accountNumber: null,
          documentNumber: { type: 'CPF', value: '397.004.978-44' },
        },
      },
    };
    const groups = groupTransferRows([
      group({ payee_id: 'p1', payee_name: 'Pix enviado Yuri', rows: [row('t1', { amount: 1000, metadata: ownDoc })] }),
      group({ payee_id: 'p2', payee_name: 'PIX TRANSF YURI', rows: [row('t2', { amount: -500, metadata: ownDoc })] }),
    ]);
    expect(groups.map((g) => g.key).sort()).toEqual(['payee:p1', 'payee:p2']);
    expect(groups.every((g) => g.counterparty === null)).toBe(true);
    expect(groupRuleDrafts(groups[0]!)).toEqual({ metadata: [], text: [] });
  });

  test('third-party documents still group and agency/account still wins', () => {
    const thirdPartyDoc = {
      paymentData: {
        payer: { documentNumber: { value: '54.066.665/0001-27' } },
      },
    };
    const ownDocWithAccount = {
      paymentData: {
        payer: { documentNumber: { value: '397.004.978-44' } },
        receiver: {
          branchNumber: '0001',
          accountNumber: '00192184-3',
          documentNumber: { value: '397.004.978-44' },
        },
      },
    };
    const groups = groupTransferRows([
      group({ payee_id: 'p1', rows: [row('t1', { amount: 1000, metadata: thirdPartyDoc })] }),
      group({ payee_id: 'p2', rows: [row('t2', { amount: 1000, metadata: thirdPartyDoc })] }),
      group({ payee_id: 'p3', rows: [row('t3', { amount: -1000, metadata: ownDocWithAccount })] }),
    ]);
    expect(groups.map((g) => g.key).sort()).toEqual(['cp:doc:54066665000127', 'payee:p3']);
    expect(groups.find((g) => g.key === 'payee:p3')!.counterparty).toBeNull();
    const third = groups.find((g) => g.key === 'cp:doc:54066665000127')!;
    expect(third.rows.map((r) => r.transaction_id)).toEqual(['t1', 't2']);
    expect(groupRuleDrafts(third).metadata).toEqual([
      '.paymentData.payer.documentNumber.value == "54.066.665/0001-27"',
    ]);
  });

  test('statement rows with no own side keep grouping as before', () => {
    const groups = groupTransferRows([
      group({
        payee_id: 'p1',
        rows: [
          row('t1', { metadata: { counterparty: { document: '397.004.978-44' } } }),
          row('t2', { metadata: { counterparty: { document: '397.004.978-44' } } }),
        ],
      }),
    ]);
    expect(groups[0]!.key).toBe('cp:doc:39700497844');
    expect(groupRuleDrafts(groups[0]!)).toEqual({
      metadata: ['.counterparty.document == "397.004.978-44"'],
      text: [],
    });
  });

  test('a one-row counterparty folds into its payee card', () => {
    const groups = groupTransferRows([
      group({
        payee_id: 'p1',
        payee_name: 'Sem par',
        rows: [row('t1', { amount: -3273, metadata: pluggy('0001', '05793041-7') })],
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe('payee:p1');
    expect(groups[0]!.label).toBe('Sem par');
    expect(groups[0]!.counterparty).toBeNull();
    expect(groups[0]!.rows.map((r) => r.transaction_id)).toEqual(['t1']);
    expect(groups[0]!.total).toBe(-3273);
  });

  test('two rows with the same counterparty stay one counterparty card', () => {
    const groups = groupTransferRows([
      group({
        payee_id: 'p1',
        rows: [row('t1', { metadata: pluggy('0001', '05793041-7') })],
      }),
      group({
        payee_id: 'p2',
        rows: [row('t2', { metadata: pluggy('1', '5793041-7') })],
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe('cp:acct:1/57930417');
    expect(groups[0]!.counterparty).not.toBeNull();
    expect(groups[0]!.rows).toHaveLength(2);
  });

  test('a one-row counterparty joins its payee card when that payee already has one', () => {
    const groups = groupTransferRows([
      group({
        payee_id: 'p1',
        payee_name: 'Yuri',
        rows: [
          row('t1', { date: '2026-12-01', amount: -1000 }),
          row('t2', { date: '2026-12-02', amount: -2000, metadata: pluggy('0001', '05793041-7') }),
        ],
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe('payee:p1');
    expect(groups[0]!.counterparty).toBeNull();
    expect(groups[0]!.rows.map((r) => r.transaction_id)).toEqual(['t2', 't1']);
    expect(groups[0]!.total).toBe(-3000);
    expect(payeeCount(groups)).toEqual({ payees: 1, transactions: 2 });
  });

  test('tab counts follow the folded cards, not raw payee cards', () => {
    const source = [
      group({ payee_id: 'p1', rows: [row('t1', { metadata: pluggy('0001', '05793041-7') })] }),
      group({ payee_id: 'p2', rows: [row('t2', { metadata: pluggy('1', '5793041-7') })] }),
    ];
    const groups = groupTransferRows(source);
    expect(groups).toHaveLength(1);
    expect(payeeCount(source)).toEqual({ payees: 2, transactions: 2 });
    expect(payeeCount(groups)).toEqual({ payees: 1, transactions: 2 });
  });

  test('a masked-document-only group is not a metadata group and emits no rules', () => {
    const masked = { counterparty: { document: '397.***.***-44', name: 'Yuri' } };
    const groups = groupTransferRows([
      group({
        payee_id: 'p1',
        rows: [row('t1', { metadata: masked }), row('t2', { metadata: masked })],
      }),
    ]);
    expect(groups[0]!.key).toBe('cp:name:yuri');
    expect(groups[0]!.counterparty).not.toBeNull();
    expect(groupRuleDrafts(groups[0]!)).toEqual({ metadata: [], text: [] });
    expect(isMetadataGroup(groups[0]!)).toBe(false);
  });

  test('not-transfer selects the exact metadata and text rules saved for the group', () => {
    const source = groupTransferRows([
      group({
        payee_id: 'p1',
        rows: [
          row('t1', { amount: -1000, metadata: pluggy('0001', '57930417') }),
          row('t2', { amount: -2000, metadata: pluggy('0001', '57930417') }),
        ],
      }),
    ])[0]!;
    expect(isMetadataGroup(source)).toBe(true);
    const metadataRule = '.paymentData.receiver.branchNumber == "0001" and .paymentData.receiver.accountNumber == "57930417"';
    const rules = [
      { id: 'r1', match_type: 'metadata' as const, condition: metadataRule },
      { id: 'r2', match_type: 'contains' as const, condition: 'Conta: 57930417' },
      { id: 'r3', match_type: 'contains' as const, condition: 'Conta: 11111111' },
      { id: 'r4', match_type: 'metadata' as const, condition: '.counterparty.document == "397"' },
    ];
    expect(groupRulesToRemove(source, rules).map((r) => r.id)).toEqual(['r1', 'r2']);
  });

  test('a metadata group starts on the Jev suggestion, else the shared answer', () => {
    const targets = [account('a1'), account('a2')];
    const g = groupTransferRows([
      group({ suggested_account_id: 'a2', rows: [row('t1')] }),
    ])[0]!;
    expect(groupDefaultAccount(g, targets)).toBe('a2');
  });
});

describe('metadata entries', () => {
  test('flattens nested objects and arrays with readable paths', () => {
    expect(metadataEntries({ paymentData: { receiver: { branchNumber: '0001' } }, tags: ['a'] })).toEqual([
      { path: 'paymentData.receiver.branchNumber', value: '0001' },
      { path: 'tags[0]', value: 'a' },
    ]);
    expect(metadataEntries(null)).toEqual([]);
  });
});

describe('matches by identity', () => {
  test('a row only to approve in the bank-data section is on no card, and a card left without rows is gone', () => {
    const hidden = row('t2', { identity_suggestion_id: 't2', bank_data: 'offered' });
    const views = groupTransferRows([group({ rows: [row('t1'), hidden] }), group({ payee_id: 'p2', rows: [{ ...hidden, transaction_id: 't3' }] })]);
    expect(views.map((v) => v.rows.map((r) => r.transaction_id))).toEqual([['t1']]);
    expect(views[0]).toMatchObject({ total: -1000, unmatched: 1 });
  });

  test('a row the payee answer links is on the card, also when identity offers it: nothing unseen is linked', () => {
    const linked = row('t2', { identity_suggestion_id: 't2', matched: true, candidate_count: 1, bank_data: 'confirms' });
    const [view] = groupTransferRows([group({ rows: [row('t1'), linked] })]);
    expect(view!.rows.map((r) => r.transaction_id)).toEqual(['t1', 't2']);
  });

  test('a past approval says what it rested on', () => {
    expect(identityStepText('full')).toBe('Approved by branch and account digits');
    expect(identityStepText('mixed')).toBe('Approved by the bank data');
  });
});

describe('what the bank data says on a payee card', () => {
  const pix = (id: string, over: Partial<TransferPayeeRow> = {}) =>
    row(id, { candidate_count: 1, metadata: { paymentData: { receiver: { name: 'Ana', branchNumber: '0001', accountNumber: '55-1' } } }, ...over });

  test('each row says why it is linked or left alone', () => {
    const label = (over: Partial<TransferPayeeRow>) => rowMatchLabel(row('t', { candidate_count: 1, ...over }));
    expect(label({ matched: true, bank_data: 'confirms' })).toBe('match, the bank data confirms it');
    const pic = { account_id: 'pic', account_name: 'PicPay' };
    expect(label({ matched: true, bank_data: 'in_doubt', also_fits: [pic] })).toBe('match, but it may also be PicPay');
    const fields = { document: 'match', bank: 'conflict', branch: 'not_sent', account_number: 'not_sent' } as const;
    const against = { transaction_id: 't', account_id: 'nu', fields, names: [pic] };
    expect(label({ bank_data: 'contradicts', identity_against: [against, against] })).toBe('to check: the bank data points to PicPay');
    expect(label({ bank_data: 'contradicts', identity_against: [{ ...against, names: [] }] })).toBe('to check: the bank data points to another account');
    expect(label({ bank_data: 'other_pair' })).toBe('to check: the bank data points to another row');
    expect(label({ bank_data: 'choose' })).toBe('to check: the bank data fits several');
  });

  test('rows to check are counted in one line; only those the bank-data section does not have are listed', () => {
    const rows = [
      row('a', { matched: true, candidate_count: 1, bank_data: 'confirms', identity_suggestion_id: 'a' }),
      row('b', { candidate_count: 1, bank_data: 'other_pair', identity_suggestion_id: 'b' }),
      row('c', { candidate_count: 1, bank_data: 'contradicts' }),
      row('d', { candidate_count: 1, bank_data: 'offered', identity_suggestion_id: 'd' }),
      row('e', { candidate_count: 2, bank_data: 'choose', identity_suggestion_id: 'e' }),
      row('f', { candidate_count: 1, bank_data: 'other_pair' }),
    ];
    const [view] = groupTransferRows([group({ rows, to_check: 5 })]);
    expect(view!.rows.map((r) => r.transaction_id)).toEqual(['a', 'c', 'f']);
    expect(view).toMatchObject({ matched: 1, to_check: 5, in_section: 3, in_doubt: 0, matchedElsewhere: 0 });
    const [lone] = groupTransferRows([group({ rows: [rows[2]!], to_check: 1 })]);
    expect(lone).toMatchObject({ to_check: 1, in_section: 0 });
    const doubt = row('g', { matched: true, candidate_count: 1, bank_data: 'in_doubt', identity_suggestion_id: 'g' });
    expect(groupTransferRows([group({ rows: [doubt] })])[0]).toMatchObject({ matched: 1, to_check: 0, in_doubt: 1 });
  });

  test('no other side is created for a row the bank data speaks about', () => {
    const rows = [row('a'), row('b', { bank_data: 'other_pair', identity_suggestion_id: 'b' })];
    expect(otherSidePlan({ rows })).toEqual({ create: [rows[0]!], leftOut: 0 });
  });

  test('a row without a match whose bank data names an account says which, and gets no created side', () => {
    const picpay = { account_id: 'a4', account_name: 'PicPay' };
    const rows = [row('a'), row('b', { bank_names: [picpay] }), row('c')];
    expect(rowMatchLabel(rows[1]!)).toBe('no match yet: the bank data names PicPay');
    expect(otherSidePlan({ rows })).toEqual({ create: [rows[0]!, rows[2]!], leftOut: 1 });
    // It has no match, so it is still counted as such; a matched row that names its account is no part of this.
    expect(groupTransferRows([group({ rows })])[0]).toMatchObject({ unmatched: 3, to_check: 0 });
    expect(otherSidePlan({ rows: [row('d', { matched: true, candidate_count: 1, bank_names: [picpay] })] })).toEqual({ create: [], leftOut: 0 });
  });

  test('the message after creating other sides also says how many rows the server left out', () => {
    expect(peersResultText({ created: 2, skipped: 0 }, 'Nubank')).toBe('2 other sides created in Nubank');
    expect(peersResultText({ created: 2, skipped: 1 }, 'Nubank')).toBe('2 other sides created in Nubank. 1 row left out: the bank data names one of your accounts');
    expect(peersResultText({ created: 0, skipped: 2 }, 'Nubank')).toBe('2 rows left out: the bank data names one of your accounts');
  });

  test('a card counts the rows of its payees that its answer links on another card', () => {
    const linked = { matched: true };
    const views = groupTransferRows([group({ rows: [pix('a', linked), pix('b', linked), row('c', { candidate_count: 1, ...linked }), row('d')] })]);
    expect(views).toHaveLength(2);
    expect(views.map((v) => [v.rows.length, v.matched, v.matchedElsewhere])).toEqual([[2, 2, 1], [2, 1, 2]]);
    for (const v of views) expect(v.matched + v.matchedElsewhere).toBe(3);
  });
});

test('one candidate that is no sure match is one to check, not several', () => {
  expect(rowMatchLabel(row('t', { candidate_count: 1 }))).toBe('one match to check');
  expect(rowMatchLabel(row('t', { candidate_count: 2 }))).toBe('several matches');
});
