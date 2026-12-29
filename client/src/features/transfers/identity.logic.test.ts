import { afterEach, describe, expect, test } from 'bun:test';

import { setLocale } from '@shared/i18n';

import type { TransferSuggestion } from '@/budget/data/api';

import {
  accountsLeftOpen,
  againstLines,
  approveAllLabel,
  approveInput,
  approveOneInput,
  bulkPairs,
  evidenceViews,
  identityGroups,
  lostCategoryCount,
  lostCategoryLines,
  proposedCandidate,
  type IdentityEvidence,
  type IdentityKind,
  type IdentityPair,
} from './identity.logic';

afterEach(() => setLocale('en'));

const NAMES: Record<string, string> = { itau: 'Itau', nu: 'Nubank', nu2: 'Nubank 2', pic: 'PicPay' };
const leg = (id: string, account: string, amount: number, categoryId: string | null = null): TransferSuggestion['leg'] => ({
  transaction_id: id,
  account_id: account,
  account_name: NAMES[account]!,
  date: '2026-11-03',
  amount,
  payee_name: `payee ${id}`,
  bank_label: null,
  untouched: true,
  bank_text: null,
  named_account_id: null,
  category_id: categoryId,
});
const evidence = (over: Partial<IdentityEvidence> = {}): IdentityEvidence => ({
  transaction_id: 'o',
  account_id: 'nu',
  kind: 'full',
  fields: { document: 'not_sent', bank: 'not_sent', branch: 'match', account_number: 'match' },
  also_fits: [],
  ...over,
});
const candidate = (id: string, account: string, over: Partial<IdentityPair['candidate']> = {}): IdentityPair['candidate'] => ({
  ...leg(id, account, 1000),
  days_apart: 0,
  identity: { kind: 'full', evidence: [evidence()] },
  ...over,
});
const suggestion = (
  id: string,
  kind: IdentityKind | null,
  candidates: IdentityPair['candidate'][],
  confidence: TransferSuggestion['confidence'] = 'sure',
): TransferSuggestion => ({ id, confidence, basis: 'identity', identity_kind: kind, leg: leg(id, 'itau', -1000), candidates });

describe('groups', () => {
  test('one per kind, strongest first; amount-only suggestions are in none', () => {
    const groups = identityGroups([
      suggestion('p', 'partial', [candidate('p1', 'nu')]),
      suggestion('x', null, [candidate('x1', 'nu', { identity: null })]),
      suggestion('f', 'full', [candidate('f1', 'nu')]),
      suggestion('w', 'weak', [candidate('w1', 'nu')]),
    ]);
    expect(groups.map((g) => [g.kind, g.suggestions.map((s) => s.id)])).toEqual([
      ['full', ['f']],
      ['weak', ['w']],
      ['partial', ['p']],
    ]);
  });

  test('approve all takes only the sure ones, also by destination', () => {
    const [full] = identityGroups([
      suggestion('a', 'full', [candidate('a1', 'pic')]),
      suggestion('b', 'full', [candidate('b1', 'nu')]),
      suggestion('c', 'full', [candidate('c1', 'nu')]),
      suggestion('d', 'full', [candidate('d1', 'nu')], 'choose'),
    ]);
    expect(full!.suggestions).toHaveLength(4);
    expect(full!.sure.map((p) => p.leg.transaction_id)).toEqual(['a', 'b', 'c']);
    expect(full!.destinations.map((d) => [d.accountName, d.pairs.length])).toEqual([
      ['Nubank', 2],
      ['PicPay', 1],
    ]);
    expect(identityGroups([suggestion('b', 'full', [candidate('b1', 'nu')])])[0]!.destinations).toEqual([]);
  });
});

test('nothing is proposed until the person picks, even with one row, when another account fits', () => {
  const s = suggestion('a', 'weak', [candidate('a1', 'nu')], 'choose');
  expect(proposedCandidate(s, null)).toBeNull();
  expect(proposedCandidate(s, 'gone')).toBeNull();
  expect(proposedCandidate(s, 'a1')?.transaction_id).toBe('a1');
  expect(proposedCandidate(suggestion('a', 'weak', [candidate('a1', 'nu')]), null)?.transaction_id).toBe('a1');
});

describe('the request', () => {
  const pair = (i: number): IdentityPair => ({ leg: leg(`o${i}`, 'itau', -1000), candidate: candidate(`i${i}`, 'nu') });

  test('names exactly the pairs shown, and their kind', () => {
    expect(approveInput([pair(1), pair(2)], 'full')).toEqual({
      kind: 'full',
      pairs: [
        { transaction_id: 'o1', counterpart_id: 'i1' },
        { transaction_id: 'o2', counterpart_id: 'i2' },
      ],
    });
  });

  test('a bulk approval takes no more than one request can name', () => {
    const many = Array.from({ length: 1001 }, (_, i) => pair(i));
    expect(bulkPairs(many)).toEqual(many.slice(0, 1000));
    expect(bulkPairs(many.slice(0, 2))).toHaveLength(2);
  });

  test('a sure card is approved as it is; a picked row is a choice, under its own kind', () => {
    const c = candidate('i', 'nu', { identity: { kind: 'weak', evidence: [evidence({ kind: 'weak' })] } });
    const pairs = [{ transaction_id: 'o', counterpart_id: 'i' }];
    const [sure, choose] = (['sure', 'choose'] as const).map((confidence) => identityGroups([suggestion('o', 'full', [c], confidence)])[0]!.suggestions[0]!);
    expect(approveOneInput(sure!, c)).toEqual({ kind: 'full', pairs });
    expect(approveOneInput(choose!, c)).toEqual({ kind: 'weak', pairs, choice: true });
    expect(approveOneInput(choose!, { ...c, identity: null })).toBeNull();
  });
});

describe('evidence', () => {
  test('field by field, for the row the data was on', () => {
    const [view] = evidenceViews({ leg: leg('o', 'itau', -1000), candidate: candidate('i', 'nu') });
    expect(view).toEqual({
      key: 'o',
      title: 'Bank data on the Itau row, compared with Nubank:',
      lines: [
        { state: 'match', text: 'Matches: account number, branch' },
        { state: 'not_sent', text: 'Not compared: bank, document (not sent or hidden by the bank, or missing on the account)' },
      ],
      alsoFits: null,
    });
  });

  test('the weakest kind claims only the digits it saw', () => {
    const fields = { document: 'match', bank: 'not_sent', branch: 'match', account_number: 'match' } as const;
    const c = candidate('i', 'nu', { identity: { kind: 'partial', evidence: [evidence({ kind: 'partial', fields })] } });
    const [view] = evidenceViews({ leg: leg('o', 'itau', -1000), candidate: c });
    expect(view!.lines[0]!.text).toBe('Matches: the few account digits shown, branch, document');
  });

  test('data on the other row is compared the other way; other accounts it may be are named', () => {
    const c = candidate('i', 'nu', {
      identity: { kind: 'weak', evidence: [evidence({ transaction_id: 'i', account_id: 'itau', also_fits: [{ account_id: 'nu2', account_name: 'Nubank 2' }] })] },
    });
    const [view] = evidenceViews({ leg: leg('o', 'itau', -1000), candidate: c });
    expect(view!.title).toBe('Bank data on the Nubank row, compared with Itau:');
    expect(view!.alsoFits).toBe('It may also be Nubank 2. Check which account it was.');
  });

  test('a row suggested by amount and date only has none', () => {
    expect(evidenceViews({ leg: leg('o', 'itau', -1000), candidate: candidate('i', 'nu', { identity: null }) })).toEqual([]);
  });
});

test('the categories an approval removes, by row', () => {
  const both: IdentityPair = { leg: leg('o', 'itau', -1000, 'rent'), candidate: candidate('i', 'nu', { category_id: 'income' }) };
  const none: IdentityPair = { leg: leg('o', 'itau', -1000), candidate: candidate('i', 'nu') };
  expect(lostCategoryLines(both, (id) => id.toUpperCase())).toEqual(['The Itau row loses its category: RENT', 'The Nubank row loses its category: INCOME']);
  expect(lostCategoryLines(none, (id) => id)).toEqual([]);
  expect(lostCategoryCount([both, none])).toBe(2);
});

test('the bulk label says what matched and how many', () => {
  expect(approveAllLabel('full', 12)).toBe('Approve all 12 where the account number matches');
  setLocale('pt-BR');
  expect(approveAllLabel('weak', 1)).toBe('Aprovar 1 em que banco e documento conferem');
});

test('what the bank data says against a pair: what differs, and who it may be instead', () => {
  const fields = { document: 'match', bank: 'conflict', branch: 'not_sent', account_number: 'not_sent' } as const;
  const against = { transaction_id: 'o', account_id: 'nu', fields, names: [{ account_id: 'pic', account_name: 'PicPay' }] };
  const pair = (over: Partial<typeof against>): IdentityPair => ({
    leg: leg('o', 'itau', -1000),
    candidate: candidate('i', 'nu', { identity: null, identity_against: [{ ...against, ...over }] }),
  });
  expect(againstLines(pair({}))).toEqual(['The bank data on the Itau row does not fit Nubank. Different: bank. It may be PicPay instead.']);
  expect(againstLines(pair({ transaction_id: 'i', account_id: 'itau', names: [] }))).toEqual(['The bank data on the Nubank row does not fit Itau. Different: bank.']);
  expect(againstLines({ leg: leg('o', 'itau', -1000), candidate: candidate('i', 'nu') })).toEqual([]);
});

test('the hint to fill in bank details shows only when another account may be meant', () => {
  const open = candidate('a1', 'nu', { identity: { kind: 'weak', evidence: [evidence({ also_fits: [{ account_id: 'nu2', account_name: 'Nubank 2' }] })] } });
  expect(accountsLeftOpen([suggestion('a', 'weak', [open], 'choose')])).toBe(true);
  expect(accountsLeftOpen([suggestion('a', 'weak', [candidate('a1', 'nu')], 'choose')])).toBe(false);
});
