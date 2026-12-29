import { describe, expect, test } from 'bun:test';

import type { TransferSuggestion } from '@/budget/data/api';
import type { Transaction } from '@/domain/types';
import {
  aboutCandidates,
  allSelected,
  canRemember,
  bulkSummary,
  chipCounts,
  filterByChip,
  findSuggestion,
  assignedToast,
  linkedToast,
  undoneToast,
  matchKind,
  popoverSides,
  reviewRow,
  ruleReason,
  selectAllRows,
  scopeSuggestions,
  suggestionPairs,
  whyLine,
} from './transfers.logic';

const leg = (id: string, account: string, amount: number, over: Partial<TransferSuggestion['leg']> = {}) => ({
  transaction_id: id,
  account_id: account,
  account_name: account === 'itau' ? 'Itau Conta' : account === 'nu' ? 'Nubank Conta' : 'Nubank Cartão',
  date: '2026-11-03',
  amount,
  payee_name: `payee ${id}`,
  bank_label: null,
  untouched: true,
  bank_text: `payee ${id}`,
  named_account_id: null,
  category_id: null,
  ...over,
});
const cand = (id: string, account: string, amount: number, over: Partial<TransferSuggestion['candidates'][number]> = {}) => ({
  ...leg(id, account, amount),
  days_apart: 0,
  identity: null,
  ...over,
});

const sure: TransferSuggestion = {
  id: 'o1',
  confidence: 'sure',
  basis: 'unique',
  identity_kind: null,
  leg: leg('o1', 'itau', -3_000_000, { bank_label: 'Same person transfer' }),
  candidates: [cand('i1', 'nu', 3_000_000, { bank_label: 'Same person transfer' })],
};
const choose: TransferSuggestion = {
  id: 'o2',
  confidence: 'choose',
  basis: 'ambiguous',
  identity_kind: null,
  leg: leg('o2', 'itau', -100_000, { date: '2026-10-21' }),
  candidates: [cand('i2', 'nu', 100_000), cand('i3', 'card', 100_000, { days_apart: 1, date: '2026-10-22' })],
};
const oneSide: TransferSuggestion = {
  id: 'o3',
  confidence: 'one_side',
  basis: 'unmatched',
  identity_kind: null,
  leg: leg('o3', 'itau', -800_000, { bank_label: 'Same person transfer', date: '2026-10-18' }),
  candidates: [],
};

const tx = (over: Partial<Transaction>): Transaction =>
  ({
    id: 'x',
    accountId: 'itau',
    date: '2026-11-03',
    payee: 'p',
    categoryId: null,
    memo: '',
    outflow: 100,
    inflow: 0,
    cleared: 'cleared',
    approved: true,
    repeat: 'never',
    upcoming: false,
    ...over,
  }) as Transaction;

describe('register chips', () => {
  const rows = [
    tx({ id: 'a' }),
    tx({ id: 'b', categoryId: 'c' }),
    tx({ id: 'c', transferAccountId: 'nu' }),
    tx({ id: 'd', transferPending: 'waiting' }),
    tx({ id: 'e', upcoming: true }),
  ];
  const needs = (t: Transaction) => !t.categoryId && !t.transferAccountId && !t.transferPending;
  test('counts needs-category and transfers (upcoming rows excluded) and takes suggestions from the list', () => {
    expect(chipCounts(rows, needs, [sure, choose])).toEqual({ needsCategory: 1, suggested: 2, transfers: 2 });
  });
  test('filters rows per chip', () => {
    expect(filterByChip(rows, 'needsCategory', needs).map((r) => r.id)).toEqual(['a', 'e']);
    expect(filterByChip(rows, 'transfers', needs).map((r) => r.id)).toEqual(['c', 'd']);
    expect(filterByChip(rows, 'all', needs)).toHaveLength(5);
  });
  test('account scope keeps suggestions touching the account', () => {
    expect(scopeSuggestions([sure, choose, oneSide], 'card').map((s) => s.id)).toEqual(['o2']);
    expect(scopeSuggestions([sure, choose, oneSide], null)).toHaveLength(3);
  });
});

describe('popover', () => {
  test('a row finds its suggestion as subject or as the proposed other side', () => {
    expect(findSuggestion([sure, choose], 'o1')?.id).toBe('o1');
    expect(findSuggestion([sure, choose], 'i1')?.id).toBe('o1');
    expect(findSuggestion([sure, choose], 'i3')?.id).toBe('o2');
    expect(findSuggestion([sure], 'zzz')).toBeUndefined();
  });
  test('sure pair: outflow first, link from the tapped row', () => {
    const fromIn = popoverSides(sure, 'i1');
    expect(fromIn.from?.transaction_id).toBe('o1');
    expect(fromIn.to?.transaction_id).toBe('i1');
    expect(fromIn.link).toEqual({ transaction_id: 'i1', counterpart_id: 'o1' });
  });
  test('several candidates: nothing to link until one is picked', () => {
    expect(popoverSides(choose, 'o2').link).toBeNull();
    expect(popoverSides(choose, 'o2').choices).toHaveLength(2);
    expect(popoverSides(choose, 'o2', 'i3').link).toEqual({ transaction_id: 'o2', counterpart_id: 'i3' });
  });
  test('one side: no other row', () => {
    const s = popoverSides(oneSide, 'o3');
    expect(s.to).toBeNull();
    expect(s.link).toBeNull();
  });
  test('why line names the distance, the bank labels and the basis', () => {
    expect(whyLine(sure, popoverSides(sure, 'o1'))).toBe('Why: same amount, same day · Pluggy says "Same person transfer" on both sides · only candidate');
    const edited = { ...sure, leg: { ...sure.leg, untouched: false, bank_label: null } };
    expect(whyLine(edited, popoverSides(edited, 'o1'))).toBe(
      'Why: same amount, same day · Pluggy says "Same person transfer" · only candidate · edited after import, so not linked on its own',
    );
    expect(whyLine(choose, popoverSides(choose, 'o2', 'i3'))).toBe('Why: same amount, 1 day apart · 2 possible matches');
    expect(whyLine(oneSide, popoverSides(oneSide, 'o3'))).toBe('Why: Pluggy says "Same person transfer" · no matching row in your accounts');
  });
});

describe('refused suggestions (account rules)', () => {
  const refusedSure: TransferSuggestion = {
    id: 'r1',
    confidence: 'sure',
    basis: 'refused',
    identity_kind: null,
    leg: leg('r1', 'itau', -250_000),
    candidates: [cand('r2', 'card', 250_000, { rule: 'card_payment_other_bank' })],
  };
  const refusedChoose: TransferSuggestion = {
    id: 'r3',
    confidence: 'choose',
    basis: 'refused',
    identity_kind: null,
    leg: leg('r3', 'card', -90_000),
    candidates: [cand('r4', 'nu', 90_000, { rule: 'card_outflow' }), cand('r5', 'itau', 90_000, { rule: 'cash_same_bank' })],
  };
  test('a lone refused pair is "confirm", never "sure"; a sure pair stays sure', () => {
    expect(matchKind(refusedSure)).toBe('confirm');
    expect(matchKind(sure)).toBe('sure');
    expect(matchKind(refusedChoose)).toBe('choose');
    expect(reviewRow(refusedSure)).toMatchObject({ match: 'confirm', link: { transaction_id: 'r1', counterpart_id: 'r2' }, reason: 'card paid from another bank' });
    expect(reviewRow(refusedChoose).reason).toBe('a card cannot pay a transfer / same bank, checking to checking');
    expect(reviewRow(sure).reason).toBeNull();
  });
  test('the why line names the broken rule instead of "no matching row"', () => {
    expect(whyLine(refusedSure, popoverSides(refusedSure, 'r1'))).toBe('Why: same amount, same day · card paid from another bank');
    expect(whyLine(refusedChoose, popoverSides(refusedChoose, 'r3'))).toBe('Why: a card cannot pay a transfer / same bank, checking to checking');
    expect(whyLine(refusedChoose, popoverSides(refusedChoose, 'r3', 'r5'))).toBe('Why: same amount, same day · same bank, checking to checking');
  });
  test('a refused pair never says it was edited after import', () => {
    const edited: TransferSuggestion = { ...refusedSure, leg: leg('r1', 'itau', -250_000, { untouched: false }) };
    expect(whyLine(edited, popoverSides(edited, 'r1'))).toBe('Why: same amount, same day · card paid from another bank');
  });
  test('an unknown rule falls back to the generic reason, never an empty part', () => {
    const unknown = { ...refusedSure, candidates: [cand('r2', 'card', 250_000, { rule: 'brand_new' as never })] };
    expect(ruleReason('brand_new' as never)).toBe('the account rules do not link it on their own');
    expect(whyLine(unknown, popoverSides(unknown, 'r1'))).toBe('Why: same amount, same day · the account rules do not link it on their own');
    expect(reviewRow(unknown).reason).toBe('the account rules do not link it on their own');
  });
  test('the list shows the reason of refused candidates on a suggestion that is not refused itself', () => {
    const mixed: TransferSuggestion = { ...choose, candidates: [choose.candidates[0], { ...choose.candidates[1], rule: 'card_outflow' }] };
    expect(reviewRow(mixed).reason).toBe('a card cannot pay a transfer');
    expect(reviewRow(choose).reason).toBeNull();
  });
  test('Select all skips refused pairs but keeps one ticked by hand; the bulk bar counts it', () => {
    const rows = [reviewRow(sure), reviewRow(refusedSure), reviewRow(choose)];
    expect(rows.map((r) => r.needsConfirm)).toEqual([false, true, false]);
    expect([...selectAllRows(rows, new Set())]).toEqual(['o1', 'o2']);
    expect([...selectAllRows(rows, new Set(['r1']))].sort()).toEqual(['o1', 'o2', 'r1']);
    expect(allSelected(rows, new Set(['o1']))).toBe(false);
    expect(allSelected(rows, new Set(['o1', 'o2']))).toBe(true);
    expect(allSelected([reviewRow(refusedSure)], new Set())).toBe(false);
    const all = bulkSummary(rows.filter((r) => selectAllRows(rows, new Set()).has(r.id)));
    expect(all.needConfirm).toBe(0);
    expect(all.links).toEqual([{ transaction_id: 'o1', counterpart_id: 'i1' }]);
    const hand = bulkSummary(rows.filter((r) => r.id === 'r1' || r.id === 'o1'));
    expect(hand.needConfirm).toBe(1);
    expect(hand.links).toContainEqual({ transaction_id: 'r1', counterpart_id: 'r2' });
  });
  test('a pick that breaks a rule adds its reason after the usual basis', () => {
    const mixed: TransferSuggestion = { ...choose, candidates: [choose.candidates[0], { ...choose.candidates[1], rule: 'card_outflow' }] };
    expect(whyLine(mixed, popoverSides(mixed, 'o2', 'i3'))).toBe('Why: same amount, 1 day apart · 2 possible matches · a card cannot pay a transfer');
  });
});

describe('review list and bulk bar', () => {
  test('rows: sure has a link and dismisses both legs; choose waits for a pick; one side has no target', () => {
    expect(reviewRow(sure)).toMatchObject({ match: 'sure', amount: 300_000, link: { transaction_id: 'o1', counterpart_id: 'i1' }, dismissIds: ['o1', 'i1'] });
    expect(reviewRow(choose)).toMatchObject({ match: 'choose', link: null, dismissIds: ['o2'] });
    expect(reviewRow(choose).choices).toHaveLength(2);
    expect(reviewRow(choose, 'i2').choices).toHaveLength(0);
    expect(reviewRow(oneSide)).toMatchObject({ match: 'oneSide', to: null, link: null });
  });
  test('summary: totals out / in and only the links that can be sent', () => {
    const s = bulkSummary([reviewRow(sure), reviewRow(choose), reviewRow(oneSide)]);
    expect(s.count).toBe(3);
    expect(s.out).toBe(300_000 + 10_000 + 80_000);
    expect(s.in).toBe(300_000);
    expect(s.links).toEqual([{ transaction_id: 'o1', counterpart_id: 'i1' }]);
    expect(s.dismissIds).toEqual(['o1', 'i1', 'o2', 'o3']);
  });
  test('toast text', () => {
    expect(linkedToast({ linked: ['a', 'b', 'c', 'd', 'e', 'f'] })).toBe('3 linked as transfers');
    expect(linkedToast({ linked: ['a', 'b'] })).toBe('1 linked as transfer');
  });
  test('assignment toasts: what was assigned, the rule, and what an undo brought back', () => {
    expect(assignedToast({ linked: 3, rule_id: 'r', rule_created: true }, 'Empresa')).toBe('3 assigned to Empresa as transfers · rule saved');
    expect(assignedToast({ linked: 1, rule_id: 'r', rule_created: false }, 'Empresa')).toBe('1 assigned to Empresa as a transfer · rule already there');
    expect(assignedToast({ linked: 2, rule_id: null, rule_created: false }, 'Empresa')).toBe('2 assigned to Empresa as transfers');
    expect(undoneToast({ unlinked: 3, skipped: 0, rule_removed: true })).toBe('3 back to review · rule removed');
    expect(undoneToast({ unlinked: 1, skipped: 2, rule_removed: false })).toBe('1 back to review · 2 changed since, left as they are');
  });
});

describe('suggestionPairs', () => {
  test('one card per account pair and payee, summed, most rows first', () => {
    const twin = { ...sure, id: 'o1b', leg: leg('o1b', 'itau', -3_000_000, { payee_name: 'payee o1' }) };
    const pairs = suggestionPairs([sure, choose, twin]);
    expect(pairs.map((p) => [p.fromAccount, p.toAccount, p.rows.length])).toEqual([
      ['Itau Conta', 'Nubank Conta', 2],
      ['Itau Conta', null, 1],
    ]);
    expect(pairs[0]!.total).toBe(600_000);
  });

  test('a suggestion whose other side is still to pick keeps its known side', () => {
    const pair = suggestionPairs([choose])[0]!;
    expect(pair.fromAccount).toBe('Itau Conta');
    expect(pair.toAccount).toBeNull();
    expect(pair.rows[0]!.choices).toHaveLength(2);
  });
});

test('a lone candidate left to choose is not picked for the person', () => {
  const lone: TransferSuggestion = { ...choose, candidates: [choose.candidates[0]!] };
  expect(popoverSides(lone, 'o2')).toMatchObject({ other: null, link: null, choices: [{ transaction_id: 'i2' }] });
  expect(popoverSides(lone, 'o2', 'i2').link).toEqual({ transaction_id: 'o2', counterpart_id: 'i2' });
  expect(reviewRow(lone)).toMatchObject({ link: null, choices: [{ transaction_id: 'i2' }] });
});

test('a pair the bank data speaks against is never proposed, from either row, sure or not', () => {
  const fields = { document: 'not_sent', bank: 'conflict', branch: 'not_sent', account_number: 'not_sent' } as const;
  const c = { ...sure.candidates[0]!, identity_against: [{ transaction_id: 'o1', account_id: 'nu', fields, names: [] }] };
  for (const confidence of ['sure', 'choose'] as const) {
    const s: TransferSuggestion = { ...sure, confidence, candidates: [c] };
    expect(popoverSides(s, 'o1')).toMatchObject({ other: null, link: null, choices: [{ transaction_id: 'i1' }] });
    expect(popoverSides(s, 'i1')).toMatchObject({ other: null, link: null, choices: [{ transaction_id: 'o1' }] });
    expect(popoverSides(s, 'i1', 'o1').link).toEqual({ transaction_id: 'i1', counterpart_id: 'o1' });
    expect(reviewRow(s)).toMatchObject({ match: 'choose', link: null, reason: 'the bank data points elsewhere', needsConfirm: true });
  }
});

describe('what the popover may do on its own', () => {
  const fields = { document: 'not_sent', bank: 'conflict', branch: 'not_sent', account_number: 'not_sent' } as const;
  const against = (id: string, names: { account_id: string; account_name: string }[] = []) =>
    cand(id, 'nu', 100_000, { identity_against: [{ transaction_id: 'o2', account_id: 'nu', fields, names }] });

  test('a pair left to choose is not proposed from the money-in row either', () => {
    expect(popoverSides(choose, 'i2')).toMatchObject({ other: null, link: null, choices: [{ transaction_id: 'o2' }] });
    expect(popoverSides(choose, 'i2', 'o2').link).toEqual({ transaction_id: 'i2', counterpart_id: 'o2' });
    expect(popoverSides(sure, 'i1').link).not.toBeNull();
  });

  test('it is about the row opened or picked, else about every candidate', () => {
    expect(aboutCandidates(choose, 'i3', null).map((c) => c.transaction_id)).toEqual(['i3']);
    expect(aboutCandidates(choose, 'o2', 'i2').map((c) => c.transaction_id)).toEqual(['i2']);
    expect(aboutCandidates(choose, 'o2', null)).toHaveLength(2);
  });

  test('no rule is remembered while the bank data speaks against the pair', () => {
    const mixed: TransferSuggestion = { ...choose, candidates: [against('i2'), choose.candidates[1]!] };
    expect(canRemember(choose, 'i2', null)).toBe(true);
    expect(canRemember({ ...choose, basis: 'refused' }, 'i2', null)).toBe(false);
    expect(canRemember(mixed, 'i2', null)).toBe(false);
    expect(canRemember(mixed, 'o2', null)).toBe(false);
    expect(canRemember(mixed, 'o2', 'i3')).toBe(true);
    expect(canRemember({ ...sure, leg: { ...sure.leg, bank_text: ' ' } }, 'o1', null)).toBe(false);
  });

  test('the list names the accounts the bank data points to, and Select all leaves the row out', () => {
    const row = reviewRow({ ...choose, candidates: [against('i2', [{ account_id: 'pic', account_name: 'PicPay' }])] });
    expect(row.reason).toBe('the bank data points to PicPay');
    expect(selectAllRows([row, reviewRow(sure)], new Set())).toEqual(new Set(['o1']));
    expect(bulkSummary([row])).toMatchObject({ links: [], needConfirm: 0 });
  });
});

test('a row held by an identity suggestion always opens that one, whatever else holds it', () => {
  const identity: TransferSuggestion = { ...choose, id: 'o9', basis: 'identity', identity_kind: 'full', leg: leg('o9', 'itau', -100_000) };
  const amountOnly: TransferSuggestion = { ...sure, id: 'i2', leg: leg('i2', 'nu', 100_000), candidates: [cand('o8', 'card', -100_000)] };
  const asCandidate: TransferSuggestion = { ...sure, id: 'o7', leg: leg('o7', 'card', -100_000), candidates: [cand('i3', 'nu', 100_000)] };
  const list = [amountOnly, asCandidate, identity];
  for (const id of ['o9', 'i2', 'i3']) expect(findSuggestion(list, id)?.id).toBe('o9');
  expect(findSuggestion(list, 'o7')?.id).toBe('o7');
  // The same receipt in two bank-data entries: it opens on its sure match, whatever the order; a waiting row still opens its own.
  const waiting: TransferSuggestion = { ...identity, id: 'o6', confidence: 'choose', leg: leg('o6', 'card', -100_000) };
  const certain: TransferSuggestion = { ...identity, confidence: 'sure', candidates: [cand('i2', 'nu', 100_000)] };
  for (const both of [[waiting, certain], [certain, waiting]]) {
    expect(findSuggestion(both, 'i2')?.id).toBe('o9');
    expect(findSuggestion(both, 'o6')?.id).toBe('o6');
  }
});
