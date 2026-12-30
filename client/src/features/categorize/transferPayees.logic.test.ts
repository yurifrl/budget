import { describe, expect, test } from 'bun:test';

import { NO_BANK_FIELDS, type BankFields } from '@shared/domain/field-rule';

import type { TransferPayeeGroup, TransferPayeeRow } from '@/budget/data/api';
import type { Account } from '@/domain/types';

import {
  canSaveRule,
  cardRowLabel,
  defaultTransferAccount,
  groupDefaultAccount,
  groupRuleDrafts,
  groupRulesToRemove,
  groupTransferRows,
  identityStepText,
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
  metadata: null,
  bank_text: null,
  bank_fields: NO_BANK_FIELDS,
  ...over,
});

/** What the bank or a file said about a row. */
const bank = (over: Partial<BankFields>): BankFields => ({ ...NO_BANK_FIELDS, source: 'bank', ...over });
const to = (branch: string, account_number: string) => bank({ direction: 'receiver', name: 'Yuri', branch, account_number });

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
  has_counterparties: false,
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

describe('grouping by counterparty', () => {
  test('rows with the same agency and account across payees become one counterparty group', () => {
    const groups = groupTransferRows([
      group({
        payee_id: 'p1',
        payee_name: 'Pix enviado Yuri',
        rows: [row('t1', { amount: -1000, bank_fields: to('0001', '57930417') })],
      }),
      group({
        payee_id: 'p2',
        payee_name: 'PIX TRANSF YURI',
        rows: [row('t2', { amount: -2000, bank_fields: to('1', '579-30417') })],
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

  test('the rules ask for what the bank data names; a text rule covers only rows known by their text', () => {
    const [known] = groupTransferRows([group({ rows: [row('t1', { bank_fields: to('0001', '57930417') })] })]);
    expect(groupRuleDrafts(known!)).toEqual({ field: ['{"branch":"0001","account_number":"57930417"}'], text: [] });

    const [byText] = groupTransferRows([group({ rows: [row('t2', { bank_text: 'PIX Agência: 0001 / Conta: 579-30417' })] })]);
    expect(groupRuleDrafts(byText!)).toEqual({ field: [], text: ['Conta: 579-30417'] });

    const both = groupTransferRows([
      group({
        rows: [
          row('t3', { bank_fields: to('0001', '57930417'), bank_text: 'Agência: 0001 / Conta: 57930417' }),
          row('t4', { bank_text: 'Agência: 1 / Conta: 57930417' }),
        ],
      }),
    ]);
    expect(both).toHaveLength(1);
    expect(groupRuleDrafts(both[0]!)).toEqual({ field: ['{"branch":"0001","account_number":"57930417"}'], text: ['Conta: 57930417'] });

    const [byDocument] = groupTransferRows([group({ rows: [row('t5', { bank_fields: bank({ source: 'file', document: '54066665000127' }) })] })]);
    expect(groupRuleDrafts(byDocument!)).toEqual({ field: ['{"document":"54066665000127"}'], text: [] });
  });

  test('own document rows split back by payee and emit no own-document rule', () => {
    const own = bank({ document: '52998224725', own_document: '52998224725' });
    const groups = groupTransferRows([
      group({ payee_id: 'p1', payee_name: 'Pix enviado Yuri', rows: [row('t1', { amount: 1000, bank_fields: own })] }),
      group({ payee_id: 'p2', payee_name: 'PIX TRANSF YURI', rows: [row('t2', { amount: -500, bank_fields: own })] }),
    ]);
    expect(groups.map((g) => g.key).sort()).toEqual(['payee:p1', 'payee:p2']);
    expect(groups.every((g) => g.counterparty === null)).toBe(true);
    expect(groupRuleDrafts(groups[0]!)).toEqual({ field: [], text: [] });
  });

  test('third-party documents still group and agency/account still wins', () => {
    const company = bank({ direction: 'payer', document: '54066665000127', own_document: '52998224725' });
    const toOwnAccount = bank({ direction: 'receiver', branch: '0001', account_number: '192184-3', document: '52998224725', own_document: '52998224725' });
    const groups = groupTransferRows([
      group({ payee_id: 'p1', rows: [row('t1', { amount: 1000, bank_fields: company })] }),
      group({ payee_id: 'p2', rows: [row('t2', { amount: 1000, bank_fields: company })] }),
      group({ payee_id: 'p3', rows: [row('t3', { bank_fields: toOwnAccount }), row('t4', { bank_fields: toOwnAccount })] }),
    ]);
    expect(groups.map((g) => g.key).sort()).toEqual(['cp:acct:1/1921843', 'cp:doc:54066665000127']);
    const third = groups.find((g) => g.key === 'cp:doc:54066665000127')!;
    expect(third.rows.map((r) => r.transaction_id)).toEqual(['t1', 't2']);
    expect(groupRuleDrafts(third).field).toEqual(['{"document":"54066665000127"}']);
  });

  test('a file names no own side, so a document nobody says is own groups', () => {
    const fromFile = bank({ source: 'file', document: '52998224725' });
    const [g] = groupTransferRows([group({ rows: [row('t1', { bank_fields: fromFile }), row('t2', { bank_fields: fromFile })] })]);
    expect(g!.key).toBe('cp:doc:52998224725');
    expect(groupRuleDrafts(g!)).toEqual({ field: ['{"document":"52998224725"}'], text: [] });
  });

  test("rows the server says name one of the budget's own documents stay with their payees", () => {
    for (const document of ['52998224725', '***982247**']) {
      const own = { bank_fields: bank({ source: 'file', name: 'Yuri', document }), other_party_is_own: true };
      const groups = groupTransferRows([
        group({ payee_id: 'p1', rows: [row('t1', own), row('t2', own)] }),
        group({ payee_id: 'p2', rows: [row('t3', own)] }),
      ]);
      expect(groups.map((g) => g.key).sort()).toEqual(['payee:p1', 'payee:p2']);
      expect(groups.some(canSaveRule)).toBe(false);
      expect(groupRuleDrafts(groups[0]!)).toEqual({ field: [], text: [] });
    }
  });

  test('an own document next to a branch and account number still names one account', () => {
    const own = { bank_fields: bank({ document: '52998224725', branch: '0001', account_number: '192184-3' }), other_party_is_own: true };
    const [g] = groupTransferRows([group({ rows: [row('t1', own), row('t2', own)] })]);
    expect(g!.key).toBe('cp:acct:1/1921843');
    expect(groupRuleDrafts(g!).field).toEqual(['{"branch":"0001","account_number":"192184-3"}']);
  });

  test('a one-row counterparty folds into its payee card', () => {
    const groups = groupTransferRows([
      group({
        payee_id: 'p1',
        payee_name: 'Sem par',
        rows: [row('t1', { amount: -3273, bank_fields: to('0001', '05793041-7') })],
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
        rows: [row('t1', { bank_fields: to('0001', '05793041-7') })],
      }),
      group({
        payee_id: 'p2',
        rows: [row('t2', { bank_fields: to('1', '5793041-7') })],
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
          row('t2', { date: '2026-12-02', amount: -2000, bank_fields: to('0001', '05793041-7') }),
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
      group({ payee_id: 'p1', rows: [row('t1', { bank_fields: to('0001', '05793041-7') })] }),
      group({ payee_id: 'p2', rows: [row('t2', { bank_fields: to('1', '5793041-7') })] }),
    ];
    const groups = groupTransferRows(source);
    expect(groups).toHaveLength(1);
    expect(payeeCount(source)).toEqual({ payees: 2, transactions: 2 });
    expect(payeeCount(groups)).toEqual({ payees: 1, transactions: 2 });
  });

  test('a group known only by a masked document is shown together and saves no rule', () => {
    const masked = bank({ document: '529******25', name: 'Yuri' });
    const [g] = groupTransferRows([group({ rows: [row('t1', { bank_fields: masked }), row('t2', { bank_fields: masked })] })]);
    expect(g!.key).toBe('cp:name:yuri');
    expect(g!.counterparty).not.toBeNull();
    expect(groupRuleDrafts(g!)).toEqual({ field: [], text: [] });
    expect(canSaveRule(g!)).toBe(false);
  });

  test('not-transfer selects the rules saved for the group, the ones an older version saved too', () => {
    const [source] = groupTransferRows([
      group({ rows: [row('t1', { bank_fields: to('0001', '5793041-7') }), row('t2', { bank_fields: to('0001', '5793041-7') })] }),
    ]);
    expect(canSaveRule(source!)).toBe(true);
    const rules = [
      { id: 'saved', match_type: 'field' as const, condition: '{"branch":"0001","account_number":"5793041-7"}' },
      { id: 'converted', match_type: 'field' as const, condition: '{"branch":"0001","account_number":"5793041-7","direction":"receiver","source":"bank"}' },
      { id: 'old text', match_type: 'contains' as const, condition: 'Conta: 57930417' },
      { id: 'other account', match_type: 'contains' as const, condition: 'Conta: 11111111' },
      { id: 'other field', match_type: 'field' as const, condition: '{"account_number":"5793041-7"}' },
      { id: 'own text rule', match_type: 'contains' as const, condition: 'PIX Conta: 57930417' },
      { id: 'old expression', match_type: 'metadata' as const, condition: '.counterparty.account == "57930417"' },
    ];
    expect(groupRulesToRemove(source!, rules).map((r) => r.id)).toEqual(['saved', 'converted', 'old text']);
  });

  test('"not a transfer" removes a rule on an own document from the account, though the card saves none', () => {
    const rules = [
      { id: 'own', match_type: 'field' as const, condition: '{"document":"52998224725"}' },
      { id: 'own, converted', match_type: 'field' as const, condition: '{"document":"52998224725","direction":"receiver","source":"bank"}' },
      { id: 'own, by name', match_type: 'field' as const, condition: '{"document":"52998224725","name":"Yuri"}' },
      { id: 'own, another name', match_type: 'field' as const, condition: '{"document":"52998224725","name":"Ana"}' },
      { id: 'own, one bank', match_type: 'field' as const, condition: '{"document":"52998224725","bank":"341"}' },
      { id: 'somebody else', match_type: 'field' as const, condition: '{"document":"11144477735"}' },
      { id: 'text', match_type: 'contains' as const, condition: 'Conta: 57930417' },
    ];
    for (const document of ['52998224725', '***982247**']) {
      const own = { bank_fields: bank({ source: 'file', name: 'Yuri', document, bank_code: '341' }), other_party_is_own: true };
      const [card] = groupTransferRows([group({ rows: [row('t1', own), row('t2', own)] })]);
      expect(canSaveRule(card!)).toBe(false);
      expect(groupRulesToRemove(card!, rules).map((r) => r.id)).toEqual(['own', 'own, converted', 'own, by name']);
    }
    // A row of somebody else on a payee card takes no rule with it, as before.
    const other = { bank_fields: bank({ document: '11144477735' }), bank_text: 'Agência: 1 / Conta: 57930417' };
    const [folded] = groupTransferRows([group({ rows: [row('t1', other), row('t2')] })]);
    expect(folded!.counterparty).toBeNull();
    expect(groupRulesToRemove(folded!, rules)).toEqual([]);
  });

  test('undoing "not a transfer" puts a rule back as it was: its weight, and the expression it comes from', () => {
    const [card] = groupTransferRows([group({ rows: [row('t1', { bank_fields: to('0001', '5793041-7') }), row('t2', { bank_fields: to('0001', '5793041-7') })] })]);
    const condition = '{"branch":"0001","account_number":"5793041-7"}';
    const old_condition = '.counterparty.agency == "0001" and .counterparty.account == "5793041-7"';
    const removed = groupRulesToRemove(card!, [
      { id: 'converted', match_type: 'field', condition, weight: 3, old_condition },
      { id: 'text', match_type: 'contains', condition: 'Conta: 57930417', weight: 2 },
    ]);
    expect(removed).toEqual([
      { id: 'converted', restore: { match_type: 'metadata', condition: old_condition, weight: 3 } },
      { id: 'text', restore: { match_type: 'contains', condition: 'Conta: 57930417', weight: 2 } },
    ]);
  });

  test('"not a transfer" also removes what an older version saved for a masked account: the rule without the document, and the text', () => {
    const bank_fields = bank({ source: 'file', direction: 'receiver', document: '********844', document_type: 'cpf', branch: '0001', account_number: '*****417' });
    const [masked] = groupTransferRows([group({ rows: [row('t1', { bank_fields }), row('t2', { bank_fields })] })]);
    const rules = [
      { id: 'saved', match_type: 'field' as const, condition: '{"document":"********844","branch":"0001","account_number":"*****417"}' },
      { id: 'converted', match_type: 'field' as const, condition: '{"branch":"0001","account_number":"*****417","source":"file"}' },
      { id: 'old text', match_type: 'contains' as const, condition: 'Conta: *****417' },
      { id: 'another mask', match_type: 'contains' as const, condition: 'Conta: *****418' },
      { id: 'another account', match_type: 'contains' as const, condition: 'Conta: 417' },
    ];
    expect(groupRulesToRemove(masked!, rules).map((r) => r.id)).toEqual(['saved', 'converted', 'old text']);
  });

  test('a counterparty group starts on the Jev suggestion, else the shared answer', () => {
    const targets = [account('a1'), account('a2')];
    const g = groupTransferRows([
      group({ suggested_account_id: 'a2', rows: [row('t1')] }),
    ])[0]!;
    expect(groupDefaultAccount(g, targets)).toBe('a2');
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
    row(id, { candidate_count: 1, bank_fields: bank({ direction: 'receiver', name: 'Ana', branch: '0001', account_number: '55-1' }), ...over });

  test('each row says why it is linked or left alone', () => {
    const label = (over: Partial<TransferPayeeRow>) => rowMatchLabel(row('t', { candidate_count: 1, ...over }));
    expect(label({ matched: true, bank_data: 'confirms' })).toBe('match, the bank data confirms it');
    const pic = { account_id: 'pic', account_name: 'PicPay' };
    expect(label({ matched: true, bank_data: 'in_doubt', also_fits: [pic] })).toBe('match, but it may also be PicPay');
    const fields = { document: 'match', bank: 'conflict', branch: 'not_sent', account_number: 'not_sent' } as const;
    const against = { transaction_id: 't', account_id: 'nu', fields, names: [pic] };
    // Linked, but the bank data names only other accounts: it does not say the pair fits.
    const missing = { ...against, fields: { ...fields, bank: 'not_sent' } } as const;
    expect(label({ matched: true, bank_data: 'in_doubt', also_fits: [pic], identity_against: [missing] })).toBe('match, but the bank data may mean PicPay instead');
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
    expect(view).toMatchObject({ matched: 1, to_check: 5, in_section: 3, in_doubt: 0, answersPayee: true });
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

  test('one payee on two counterparty cards: each counts its own rows only, and neither answers for the payee', () => {
    const ana = (id: string, over: Partial<TransferPayeeRow> = {}) => pix(id, { matched: true, match_transaction_id: `peer ${id}`, ...over });
    const bia = (id: string, over: Partial<TransferPayeeRow> = {}) => ana(id, { bank_fields: bank({ direction: 'receiver', name: 'Bia', branch: '0002', account_number: '66-2' }), ...over });
    const toCheck = { matched: false, match_transaction_id: null };
    const views = groupTransferRows([
      group({
        rows: [ana('a1'), ana('a2'), ana('a3', { ...toCheck, bank_data: 'contradicts' }), bia('b1'), bia('b2', { ...toCheck, bank_data: null, candidate_count: 0 }), bia('b3', { ...toCheck, bank_data: 'choose', identity_suggestion_id: 'b3' })],
        to_check: 2,
      }),
    ]);
    expect(views.map((v) => [v.rows.map((r) => r.transaction_id), [...v.linked], v.matched, v.to_check, v.in_section])).toEqual([
      [['a1', 'a2', 'a3'], ['a1', 'a2'], 2, 1, 0],
      [['b1', 'b2'], ['b1'], 1, 1, 1],
    ]);
    for (const v of views) expect(v).toMatchObject({ answersPayee: false, sharedPayees: ['Yuri'] });
  });

  test('only a card with all the rows of a payee and no counterparty answers for the payee', () => {
    const [whole] = groupTransferRows([group({ rows: [row('a'), row('b')] })]);
    expect(whole).toMatchObject({ answersPayee: true, sharedPayees: [] });
    const [counterparty] = groupTransferRows([group({ rows: [pix('a'), pix('b')] })]);
    expect(counterparty).toMatchObject({ answersPayee: false, sharedPayees: [] });
    const split = groupTransferRows([group({ rows: [pix('a'), pix('b'), row('c')] })]);
    expect(split.map((v) => [v.key, v.answersPayee])).toEqual([[split[0]!.key, false], ['payee:p1', false]]);
  });

  test('the last card left of a payee with counterparties still answers for its own rows, and does not start on the payee answer', () => {
    const sent = { answer: { kind: 'transfer' as const, account_id: 'a1' }, rows: [row('a', { matched: true, match_transaction_id: 'x' }), row('b')] };
    const [last] = groupTransferRows([group({ ...sent, has_counterparties: true })]);
    expect(last).toMatchObject({ key: 'payee:p1', answersPayee: false, sharedPayees: [], hasCounterparties: true, matched: 1 });
    expect(groupDefaultAccount(last!, [account('a1')])).toBeNull();
    const [olderApi] = groupTransferRows([group({ ...sent, has_counterparties: undefined })]);
    expect(olderApi).toMatchObject({ answersPayee: false });
    const [plain] = groupTransferRows([group({ ...sent, has_counterparties: false })]);
    expect(plain).toMatchObject({ answersPayee: true });
    expect(groupDefaultAccount(plain!, [account('a1')])).toBe('a1');
  });

  test('a card answer links no pair in doubt: it is to check; the answer for a payee does, with a warning', () => {
    const doubt = { matched: true, match_transaction_id: 'x', bank_data: 'in_doubt' as const, identity_suggestion_id: 'a' };
    const [card] = groupTransferRows([group({ rows: [pix('a', doubt), pix('b', { matched: true, match_transaction_id: 'y' })] })]);
    expect(card).toMatchObject({ matched: 1, in_doubt: 0, to_check: 1, in_section: 1 });
    expect([...card!.linked]).toEqual(['b']);
    const [payee] = groupTransferRows([group({ rows: [row('a', doubt)] })]);
    expect(payee).toMatchObject({ matched: 1, in_doubt: 1, to_check: 0 });
  });

  test('two rows of a card that want the same other side count as one, and the second says why', () => {
    const same = { matched: true, match_transaction_id: 'x' };
    const [card] = groupTransferRows([group({ rows: [pix('a', same)] }), group({ payee_id: 'p2', rows: [pix('b', same)] })]);
    expect(card).toMatchObject({ matched: 1, sharedPayees: [] });
    expect(card!.rows.map((r) => cardRowLabel(card!, r))).toEqual(['match', 'its match goes to another row of this group']);
  });
});

describe('the account a card starts on', () => {
  const targets = [account('a1'), account('a2')];
  const ana = to('0001', '55-1');
  const bia = to('0002', '66-2');
  const saved = (accountId: string, condition: string) => ({ transfer_account_id: accountId, rename_rules: [{ id: 'r', payee_id: 'tp', match_type: 'field' as const, condition, created_at: '' }] });

  test('is the one its own rule is saved on, not the one another card of the payee was answered with', () => {
    const sent = [group({ answer: { kind: 'transfer', account_id: 'a1' }, rows: [row('a', { bank_fields: ana }), row('b', { bank_fields: ana }), row('c', { bank_fields: bia }), row('d', { bank_fields: bia })] })];
    const start = (...rules: ReturnType<typeof saved>[]) => groupTransferRows(sent, rules).map((v) => groupDefaultAccount(v, targets));
    expect(start()).toEqual([null, null]);
    expect(start(saved('a2', '{"branch":"0001","account_number":"55-1"}'))).toEqual(['a2', null]);
    expect(start(saved('a2', '{"branch":"0001","account_number":"55-1"}'), saved('a1', '{"branch":"0002","account_number":"66-2"}'))).toEqual(['a2', 'a1']);
  });

  test("is the payee's answer when the card has all its rows", () => {
    const [card] = groupTransferRows([group({ answer: { kind: 'transfer', account_id: 'a1' }, suggested_account_id: 'a2', rows: [row('a', { bank_fields: ana }), row('b', { bank_fields: ana })] })]);
    expect(groupDefaultAccount(card!, targets)).toBe('a1');
  });
});

test('one candidate that is no sure match is one to check, not several', () => {
  expect(rowMatchLabel(row('t', { candidate_count: 1 }))).toBe('one match to check');
  expect(rowMatchLabel(row('t', { candidate_count: 2 }))).toBe('several matches');
});

test('rows from an API one version behind, without bank names or fields, still make their card', () => {
  const { bank_names: _names, bank_fields: _fields, ...old } = row('t');
  const [view] = groupTransferRows([group({ rows: [old as TransferPayeeRow] })]);
  expect(view).toMatchObject({ key: 'payee:p1', unmatched: 1 });
  expect(otherSidePlan(view!)).toMatchObject({ create: [{ transaction_id: 't' }], leftOut: 0 });
  expect(rowMatchLabel(old as TransferPayeeRow)).toBe('no match');
  expect(canSaveRule(view!)).toBe(false);
});
