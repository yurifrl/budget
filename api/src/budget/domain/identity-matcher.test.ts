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

import { MAX_IDENTITY_CANDIDATES, mergeSuggestions, planIdentity, readParty, rulesOut, type IdentityAccount, type IdentityRow } from './identity-matcher';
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
const account = (name: string, raw: Parameters<typeof id>[0], kind: IdentityAccount['kind'] = 'cash', bank: string | null = null): IdentityAccount => ({
  id: name,
  kind,
  deposit: kind === 'cash',
  bank,
  connectionId: null,
  identity: id(raw),
});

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
const plan = (...rows: IdentityRow[]) => planIdentity(rows, 7);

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

  test('an account whose details are missing may be the one meant: to choose, whatever is missing', () => {
    for (const details of [{}, { document: CPF }, { bank: '260' }]) {
      const accounts = [...ALL, account('savings', details)];
      expect(plan(row('o', 'itau', -100, 1, WEAK_NUBANK, accounts), row('i', 'nubank', 100, 1))).toMatchObject([
        { confidence: 'choose', candidates: [{ id: 'i', identity: { kind: 'weak', evidence: [{ alsoFits: ['savings'] }] } }] },
      ]);
      // The number is the account's own: no doubt left.
      expect(plan(row('o', 'itau', -100, 1, FULL_NUBANK, accounts), row('i', 'nubank', 100, 1))).toMatchObject([{ confidence: 'sure' }]);
    }
  });

  test('without details, not one at another bank, a card or a loan nothing ties to the party', () => {
    const at = (bank: string | null) => account('nubank', { document: CPF, bank: '260' }, 'cash', bank);
    const alsoFits = (blank: IdentityAccount, bank: string | null = 'nubank', party: Parameters<typeof id>[0] = WEAK_NUBANK) =>
      readParty(id(party), [itau, at(bank), blank], 'itau').fits.get('nubank')?.alsoFits;
    expect(alsoFits(account('x', {}, 'cash', 'itau'))).toEqual([]);
    expect(alsoFits(account('x', {}, 'cash', 'nubank'))).toEqual(['x']);
    expect(alsoFits(account('x', {}, 'cash', 'itau'), null)).toEqual(['x']);
    expect(alsoFits(account('x', {}, 'card', 'nubank'))).toEqual([]);
    expect(alsoFits(account('x', {}, 'other'))).toEqual([]);
    expect(alsoFits(account('x', {}, 'other', 'nubank'))).toEqual(['x']);
    // The bank was not sent, so another bank excludes nobody.
    const partial = { document: '***.***.**8-44', branch: '0001', account: '*****417' };
    expect(readParty(id(partial), [itau, nubank, account('x', {}, 'cash', 'itau')], 'itau').fits.get('nubank')).toMatchObject({ kind: 'partial', alsoFits: ['x'] });
  });

  test("the row's own account is never the other side, and says so when its number is the one sent", () => {
    const savings = account('savings', { document: CPF, bank: '260' });
    expect(readParty(id({ ...WEAK_NUBANK, ...FULL_NUBANK }), [...ALL, savings], 'nubank').fits.size).toBe(0);
    expect(rulesOut(readParty(id({ ...WEAK_NUBANK, ...FULL_NUBANK }), ALL, 'nubank'), 'itau')).toBe(false);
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

  test('a row whose own bank data says somebody else is no candidate, one that names another account never sure', () => {
    expect(plan(row('o', 'itau', -100, 1, WEAK_NUBANK), row('i', 'nubank', 100, 1, { document: '999.999.999-99' }))).toEqual([]);
    const inter = account('inter', { document: CPF, bank: '077' });
    const accounts = [...ALL, inter].map((a) => (a.id === 'itau' ? { ...a, identity: id({}) } : a));
    expect(plan(row('o', 'itau', -100, 1, WEAK_NUBANK, accounts), row('i', 'nubank', 100, 1, { document: CPF, bank: '077' }, accounts))).toMatchObject([
      // Itau has no details here, so nothing rules it out, but the row names Inter: never sure.
      { id: 'o', confidence: 'choose' },
    ]);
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
  test('a field that conflicts, or an account that is fully another one; never missing details', () => {
    expect(rulesOut(reading({ document: CPF, bank: '380' }), 'nubank')).toBe(true);
    const inter = account('inter', { document: CPF, bank: '077' });
    const blank = account('blank', { branch: '0001' });
    for (const accounts of [[itau, inter, blank], [itau, blank], [itau, inter, account('blank', {})]])
      expect(rulesOut(reading({ document: CPF, bank: '077' }, accounts), 'blank')).toBe(false);
    expect(rulesOut(reading(FULL_NUBANK, [...ALL, account('blank', {})]), 'blank')).toBe(true);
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
  const merge = (suggestions: Suggestion[], identity = sure) =>
    mergeSuggestions({ suggestions }, identity, () => false, new Map([['held', 'i']])).map((s) => [s.id, s.confidence, s.basis, s.candidateIds, s.identity.size]);

  test('a pair both found is one entry that keeps its basis', () => {
    expect(merge([byAmount('o', ['i'])])).toEqual([['o', 'sure', 'unique', ['i'], 1]]);
  });
  test('the rows of a sure pair are offered nowhere else, alone or as a candidate', () => {
    expect(merge([byAmount('o', []), byAmount('i', []), byAmount('p', ['i']), byAmount('q', ['i', 'z'])])).toEqual([
      ['o', 'sure', 'identity', ['i'], 1],
      ['q', 'choose', 'ambiguous', ['z'], 0],
    ]);
  });
  test('but a pair that waits for the person stays, next to it', () => {
    expect(merge([byAmount('held', ['i'])])).toEqual([['o', 'sure', 'identity', ['i'], 1], ['held', 'sure', 'unique', ['i'], 0]]);
  });
  test('also in the entry of the same outflow, however many candidates that has', () => {
    const many = plan(row('held', 'itau', -100, 1, FULL_NUBANK), ...Array.from({ length: 30 }, (_, n) => row(`n${n}`, 'nubank', 100, 1)));
    expect(merge([byAmount('held', ['i'])], many)[0]![3]).toHaveLength(MAX_IDENTITY_CANDIDATES + 1);
  });
  test('to choose: the other candidates follow, last those the bank data speaks against', () => {
    const choose = plan(row('o', 'itau', -100, 1, FULL_NUBANK), row('i', 'nubank', 100, 1), row('j', 'nubank', 100, 2));
    expect(merge([byAmount('o', ['z', 'i']), byAmount('j', [])], choose)).toEqual([['o', 'choose', 'identity', ['i', 'j', 'z'], 2]]);
    expect(mergeSuggestions({ suggestions: [byAmount('o', ['y', 'z', 'i'])] }, choose, (_row, c) => c === 'y', new Map())[0]!.candidateIds).toEqual(['i', 'j', 'z', 'y']);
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

  test('its pair is offered to choose, not linked; alone, the hint is no reason to show the row', () => {
    expect(run(hinted(), match('i', 'nubank', 100)).links).toHaveLength(1);
    const planned = run(hinted({ hintOverruled: true }), match('i', 'nubank', 100));
    expect(planned.links).toEqual([]);
    expect(planned.suggestions).toMatchObject([{ id: 'o', confidence: 'choose', candidateIds: ['i'] }]);
    expect(run(hinted()).suggestions).toMatchObject([{ confidence: 'one_side' }]);
    expect(run(hinted({ hintOverruled: true })).suggestions).toEqual([]);
  });

  test('every other pair of its amount links as if the hint had counted', () => {
    const pix = { category: 'Transfers', operationType: 'PIX' };
    const rows = (hintOverruled: boolean) => [
      hinted({ hintOverruled, hint: pix }),
      match('p', 'itau', -100, { date: '2026-12-02', hint: pix }),
      match('i1', 'nubank', 100, { hint: pix }),
      match('i2', 'nubank', 100, { date: '2026-12-02', hint: pix }),
    ];
    const pairs = (overruled: boolean) => run(...rows(overruled)).links.map((l) => [l.outflowId, l.inflowId]);
    expect(pairs(false)).toEqual([['o', 'i1'], ['p', 'i2']]);
    expect(pairs(true)).toEqual([['p', 'i2']]);
  });
});

describe('many equal amounts', () => {
  test('each entry lists the closest candidates only, and the plan takes no time', () => {
    const out = (n: number) => n % 3 !== 0;
    const rows = Array.from({ length: 2000 }, (_, n) => row(`r${n}`, out(n) ? 'itau' : 'nubank', out(n) ? -100 : 100, 1 + (n % 30), out(n) ? WEAK_NUBANK : undefined));
    const started = performance.now();
    const list = planIdentity(rows, 7);
    // Before: every pair was built, 1.6 s with the query.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(list).toHaveLength(1333);
    expect(new Set(list.map((s) => s.candidates.length))).toEqual(new Set([MAX_IDENTITY_CANDIDATES]));
  });
});
