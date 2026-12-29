/** Transfers matched by identity: which account, which row, and one list with the amount matcher's. Pure. */
import { describe, expect, test } from 'bun:test';

import {
  normalizeAccountNumber,
  normalizeBankCode,
  normalizeBranch,
  normalizeDocument,
  withBothBankCodes,
  type ComparableIdentity,
} from '@shared/domain/bank-identity';

import { mergeSuggestions, planIdentity, readParty, rulesOut, type IdentityAccount, type IdentityRow } from './identity-matcher';
import { planTransfers, readView, type MatchRow, type Suggestion } from './transfer-matcher';

const CPF = '123.456.788-44';
const id = (raw: { document?: string; bank?: string; branch?: string; account?: string }): ComparableIdentity => {
  const doc = normalizeDocument(raw.document);
  return {
    document: doc?.document ?? null,
    documentType: doc?.documentType ?? null,
    ...withBothBankCodes({ bankCode: normalizeBankCode(raw.bank), ispb: null }),
    branch: normalizeBranch(raw.branch),
    accountNumber: normalizeAccountNumber(raw.account),
  };
};
const account = (name: string, raw: Parameters<typeof id>[0], kind: IdentityAccount['kind'] = 'cash'): IdentityAccount => ({ id: name, kind, identity: id(raw) });

const itau = account('itau', { document: CPF, bank: '341', branch: '9395', account: '10946-6' });
const nubank = account('nubank', { document: CPF, bank: '260', branch: '0001', account: '5793041-7' });
const ALL = [itau, nubank];
const FULL_NUBANK = { branch: '0001', account: '5793041-7' };
const WEAK_NUBANK = { document: CPF, bank: '260' };

const row = (rowId: string, accountId: string, amount: number, day: number, party?: Parameters<typeof id>[0], accounts = ALL): IdentityRow => ({
  id: rowId,
  accountId,
  amount,
  date: `2026-12-${String(day).padStart(2, '0')}`,
  reading: party ? readParty(id(party), accounts, accountId) : undefined,
});
/** Every opposite pair, as the store returns them. */
const plan = (...rows: IdentityRow[]) =>
  planIdentity(
    rows.flatMap((a) => rows.filter((b) => a.reading && a.amount === -b.amount && a.accountId !== b.accountId).map((b) => [a, b] as const)),
  );

describe('which account', () => {
  test('one account fits: sure, with the kind and the evidence', () => {
    expect(plan(row('o', 'itau', -100, 1, WEAK_NUBANK), row('i', 'nubank', 100, 7))).toEqual([
      {
        id: 'o',
        confidence: 'sure',
        candidates: [
          {
            id: 'i',
            identity: {
              kind: 'weak',
              evidence: [
                {
                  rowId: 'o',
                  accountId: 'nubank',
                  kind: 'weak',
                  fields: { document: 'match', bank: 'match', branch: 'not_sent', accountNumber: 'not_sent' },
                  alsoFits: [],
                },
              ],
            },
          },
        ],
      },
    ]);
  });

  test('two accounts fit, of whatever kind: to choose, naming the other', () => {
    const savings = account('savings', { document: CPF, bank: '260' });
    const accounts = [...ALL, savings];
    for (const party of [WEAK_NUBANK, { ...FULL_NUBANK, ...WEAK_NUBANK }]) {
      const [s] = plan(row('o', 'itau', -100, 1, party, accounts), row('i', 'nubank', 100, 1));
      expect(s).toMatchObject({ confidence: 'choose', candidates: [{ id: 'i', identity: { evidence: [{ alsoFits: ['savings'] }] } }] });
    }
    const [both] = plan(row('o', 'itau', -100, 1, WEAK_NUBANK, accounts), row('i', 'nubank', 100, 1), row('j', 'savings', 100, 2));
    expect(both).toMatchObject({ confidence: 'choose', candidates: [{ id: 'i' }, { id: 'j' }] });
  });

  test("a number without its check digit reads as another account's: to choose while the real one may be meant", () => {
    const wrong = account('wrong', { bank: '341', branch: '9395', account: '1094-6' });
    const party = { branch: '9395', account: '10946' };
    expect(plan(row('i', 'nubank', 100, 1, party, [nubank, wrong]), row('o', 'wrong', -100, 1))).toMatchObject([{ confidence: 'sure' }]);
    expect(plan(row('i', 'nubank', 100, 1, party, [itau, nubank, wrong]), row('o', 'wrong', -100, 1))).toMatchObject([
      { confidence: 'choose', candidates: [{ identity: { kind: 'full', evidence: [{ alsoFits: ['itau'] }] } }] },
    ]);
  });

  test("the row's own account is never the other side, and says so when its number is the one sent", () => {
    const savings = account('savings', { document: CPF, bank: '260' });
    expect(readParty(id({ ...WEAK_NUBANK, ...FULL_NUBANK }), [...ALL, savings], 'nubank').fits.size).toBe(0);
    expect([...readParty(id(WEAK_NUBANK), [...ALL, savings], 'nubank').fits.keys()]).toEqual(['savings']);
  });

  test('a conflict, somebody else, a card: nothing', () => {
    expect(plan(row('o', 'itau', -100, 1, { ...WEAK_NUBANK, account: '999-9' }), row('i', 'nubank', 100, 1))).toEqual([]);
    expect(plan(row('o', 'itau', -100, 1, { document: '999.999.999-99', bank: '260' }), row('i', 'nubank', 100, 1))).toEqual([]);
    const card = account('card', { document: CPF, bank: '260' }, 'card');
    expect(plan(row('o', 'itau', -100, 1, WEAK_NUBANK, [itau, card]), row('i', 'card', 100, 1))).toEqual([]);
  });
});

describe('which row', () => {
  test('either row may name the other account; both give two pieces of evidence and the stronger kind', () => {
    const [s] = plan(row('o', 'itau', -100, 1, WEAK_NUBANK), row('i', 'nubank', 100, 1, { branch: '9395', account: '10946-6' }));
    expect(s).toMatchObject({ confidence: 'sure', candidates: [{ identity: { kind: 'full', evidence: [{ rowId: 'o', kind: 'weak' }, { rowId: 'i', kind: 'full' }] } }] });
    expect(plan(row('o', 'itau', -100, 1), row('i', 'nubank', 100, 1, { document: CPF, bank: '341' }))).toMatchObject([{ id: 'o', confidence: 'sure' }]);
  });

  test('a row whose own bank data says somebody else, or another account, is no candidate', () => {
    expect(plan(row('o', 'itau', -100, 1, WEAK_NUBANK), row('i', 'nubank', 100, 1, { document: '999.999.999-99' }))).toEqual([]);
    const inter = account('inter', { document: CPF, bank: '077' });
    const accounts = [...ALL, inter].map((a) => (a.id === 'itau' ? { ...a, identity: id({}) } : a));
    expect(plan(row('o', 'itau', -100, 1, WEAK_NUBANK, accounts), row('i', 'nubank', 100, 1, { document: CPF, bank: '077' }, accounts))).toEqual([]);
  });

  test('repeats pair in date order when one order fits, else the person chooses', () => {
    const o = (rowId: string, day: number) => row(rowId, 'itau', -100, day, FULL_NUBANK);
    const i = (rowId: string, day: number) => row(rowId, 'nubank', 100, day);
    expect(plan(o('o1', 24), o('o2', 26), i('i1', 24), i('i2', 26))).toMatchObject([
      { id: 'o1', confidence: 'sure', candidates: [{ id: 'i1' }] },
      { id: 'o2', confidence: 'sure', candidates: [{ id: 'i2' }] },
    ]);
    expect(plan(o('o1', 24), i('i2', 26), i('i1', 24))).toMatchObject([{ id: 'o1', confidence: 'choose', candidates: [{ id: 'i1' }, { id: 'i2' }] }]);
  });
});

describe('rulesOut', () => {
  const reading = (party: Parameters<typeof id>[0], accounts = ALL) => readParty(id(party), accounts, 'itau');
  test('another bank, or another account of the budget; never without evidence', () => {
    expect(rulesOut(reading({ document: CPF, bank: '380' }), 'nubank')).toBe(true);
    const inter = account('inter', { document: CPF, bank: '077' });
    const blank = account('blank', { branch: '0001' });
    expect(rulesOut(reading({ document: CPF, bank: '077' }, [itau, inter, blank]), 'blank')).toBe(true);
    expect(rulesOut(reading({ document: CPF, bank: '077' }, [itau, blank]), 'blank')).toBe(false);
    expect(rulesOut(reading(WEAK_NUBANK), 'nubank')).toBe(false);
    expect(rulesOut(undefined, 'nubank')).toBe(false);
  });
  test('a card or a loan is not ruled out by the bank being the one paid', () => {
    const bankItself = { document: '54.066.665/0001-27' };
    expect(rulesOut(reading(bankItself, [account('card', { document: CPF }, 'card')]), 'card')).toBe(false);
    expect(rulesOut(reading(bankItself, [account('loan', { document: CPF }, 'other')]), 'loan')).toBe(false);
  });
});

describe('one list', () => {
  const byAmount = (rowId: string, candidateIds: string[], over: Partial<Suggestion> = {}): Suggestion => ({
    id: rowId,
    confidence: candidateIds.length === 1 ? 'sure' : candidateIds.length ? 'choose' : 'one_side',
    basis: candidateIds.length === 1 ? 'unique' : candidateIds.length ? 'ambiguous' : 'unmatched',
    candidateIds,
    ...over,
  });
  const sure = plan(row('o', 'itau', -100, 1, WEAK_NUBANK), row('i', 'nubank', 100, 1));
  const merge = (suggestions: Suggestion[], identity = sure, ruledOut = false) =>
    mergeSuggestions({ suggestions }, identity, () => ruledOut).map((s) => [s.id, s.confidence, s.basis, s.candidateIds, s.identity.size]);

  test('a pair both found is one entry that keeps its basis', () => {
    expect(merge([byAmount('o', ['i'])])).toEqual([['o', 'sure', 'unique', ['i'], 1]]);
  });
  test('the rows of a sure pair are offered nowhere else, alone or as a candidate', () => {
    expect(merge([byAmount('o', []), byAmount('i', []), byAmount('p', ['i']), byAmount('q', ['i', 'z'])])).toEqual([
      ['o', 'sure', 'identity', ['i'], 1],
      ['q', 'choose', 'ambiguous', ['z'], 0],
    ]);
  });
  test('to choose: the other candidates follow, unless the bank data rules them out', () => {
    const choose = plan(row('o', 'itau', -100, 1, FULL_NUBANK), row('i', 'nubank', 100, 1), row('j', 'nubank', 100, 2));
    expect(merge([byAmount('o', ['z', 'i']), byAmount('j', [])], choose)).toEqual([['o', 'choose', 'identity', ['i', 'j', 'z'], 2]]);
    expect(merge([byAmount('o', ['z', 'i'])], choose, true)).toEqual([['o', 'choose', 'identity', ['i', 'j'], 2]]);
  });
});

describe('a hint the bank data overrules', () => {
  const match = (rowId: string, accountId: string, amount: number, over: Partial<MatchRow> = {}): MatchRow => ({
    id: rowId, budgetId: 'b', accountId, accountKind: 'cash', onBudget: true, amount, date: '2026-12-01', bankTime: null, categoryId: null,
    splitCount: 0, transferAccountId: null, transferTransactionId: null, untouched: true, payeeId: null, hint: null, mark: null, bank: accountId,
    connectionId: null, checking: true, hintAccountId: null, ...over,
  });
  const run = (...rows: MatchRow[]) => planTransfers(rows, new Map(), '2026-12-02');
  const hinted = (over: Partial<MatchRow> = {}) => match('o', 'itau', -100, { hintAccountId: 'nubank', ...over });

  test('counts for nothing: no pair, no lone row, no name', () => {
    expect(run(hinted(), match('i', 'nubank', 100)).links).toHaveLength(1);
    const plain = readView(run(hinted({ hintOverruled: true }), match('i', 'nubank', 100)));
    expect(plain.suggestions).toEqual([]);
    expect(run(hinted()).suggestions).toMatchObject([{ confidence: 'one_side' }]);
    expect(run(hinted({ hintOverruled: true })).suggestions).toEqual([]);
  });
  test('and makes no link on its own: what it competed for is only suggested', () => {
    const planned = run(hinted({ hintOverruled: true }), match('p', 'itau', -100), match('i', 'nubank', 100));
    expect(planned.links).toEqual([]);
    expect(planned.suggestions).toMatchObject([{ id: 'p', confidence: 'sure', candidateIds: ['i'], held: true }]);
  });
});
