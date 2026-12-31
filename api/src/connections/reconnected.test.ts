import { describe, expect, it } from 'bun:test';

import type { AccountIdentity } from '@shared/domain/bank-identity';

import { areTwoAccounts, pairReconnected, type BankSaid, type OldRow } from './reconnected';

const row = (id: string, day: number, amount: number, text = 'Shop'): BankSaid => ({ id, date: `2026-12-${String(day).padStart(2, '0')}`, amount, text });
const old = (id: string, day: number, amount: number, text = 'Shop', deleted = false): OldRow => ({ ...row(id, day, amount, text), deleted });
/** Three payments both sides have. */
const alike = [1, 2, 3];
const pair = (fresh: BankSaid[], before: OldRow[]) => {
  const { pairs, doubtful } = pairReconnected(
    [...alike.map((n) => row(`new${n}`, n, -n)), ...fresh],
    [...alike.map((n) => old(`old${n}`, n, -n)), ...before],
  );
  for (const n of alike) expect(pairs.get(`new${n}`)).toBe(`old${n}`);
  return { pairs: Object.fromEntries([...pairs].filter(([id]) => !id.startsWith('new'))), doubtful };
};

describe('pairReconnected', () => {
  it('pairs another text only when one old and one new are left of a day and amount', () => {
    expect(pair([row('x', 5, -50, 'New text')], [old('a', 5, -50)])).toEqual({ pairs: { x: 'a' }, doubtful: [] });
    expect(pair([row('x', 5, -50), row('y', 5, -50, 'New text')], [old('a', 5, -50, 'Old text'), old('b', 5, -50)])).toEqual({ pairs: { x: 'b', y: 'a' }, doubtful: [] });
    expect(pair([row('x', 5, -50, 'New text')], [old('a', 5, -50, 'One'), old('b', 5, -50, 'Two')])).toEqual({ pairs: {}, doubtful: ['x'] });
    expect(pair([row('x', 5, -50, 'One'), row('y', 5, -50, 'Two')], [old('a', 5, -50, 'Old')])).toEqual({ pairs: {}, doubtful: ['x', 'y'] });
  });

  it('keeps a payment more on either side, and one of another day or amount', () => {
    expect(pair([row('x', 5, -50), row('y', 5, -50)], [old('a', 5, -50)])).toEqual({ pairs: { x: 'a' }, doubtful: [] });
    expect(pair([row('x', 5, -50)], [old('a', 5, -50), old('b', 5, -50)])).toEqual({ pairs: { x: 'a' }, doubtful: [] });
    expect(pair([row('x', 5, -50), row('y', 6, -51)], [old('a', 6, -50), old('b', 5, 50)])).toEqual({ pairs: {}, doubtful: [] });
  });

  it('takes a row that is there before a deleted one, and a deleted one before importing it again', () => {
    expect(pair([row('x', 5, -50)], [old('a', 5, -50, 'Shop', true), old('b', 5, -50)]).pairs).toEqual({ x: 'b' });
    expect(pair([row('x', 5, -50, 'New text')], [old('a', 5, -50, 'Shop', true)]).pairs).toEqual({ x: 'a' });
  });

  it('pairs nothing when the payments do not agree, or too few do', () => {
    const fresh = [row('x', 1, -50), row('y', 2, -7), row('z', 3, -8)];
    expect(pairReconnected(fresh, [old('a', 1, -50), old('b', 2, -9), old('c', 3, -10)])).toEqual({ pairs: new Map(), doubtful: ['x'], mostlyThere: false });
    for (const text of ['Shop', 'New text']) expect(pairReconnected([row('x', 1, -50, text)], [old('a', 1, -50)])).toEqual({ pairs: new Map(), doubtful: ['x'], mostlyThere: true });
    // Equal amounts on equal days, but no text to say they are the same payments.
    expect(pairReconnected(alike.map((n) => row(`x${n}`, n, -n, 'New text')), alike.map((n) => old(`a${n}`, n, -n))).pairs.size).toBe(0);
  });

  it('takes no payment of another real account that shares a fee, a daily yield or pocket money, busy or quiet', () => {
    const days = Array.from({ length: 20 }, (_, n) => n + 1);
    const busy = days.map((n) => ({ day: n, amount: -1000 - n, text: `Shop ${n}` }));
    const shared = {
      fee: [{ day: 5, amount: -32, text: 'Fee' }],
      'fee and pocket money': [1, 8, 15].flatMap((n) => [{ day: n, amount: -32, text: 'Fee' }, { day: n, amount: 200, text: 'From dad' }]),
      yield: days.map((n) => ({ day: n, amount: 0.01, text: 'Yield' })),
    };
    for (const [name, both] of Object.entries(shared))
      for (const [mine, theirs] of [[[], []], [[], busy], [busy, []]] as const) {
        const { pairs, doubtful } = pairReconnected(
          [...both, ...mine].map((r, n) => row(`n${n}`, r.day, r.amount, r.text)),
          [...both, ...theirs].map((r, n) => old(`o${n}`, r.day, r.amount, r.text)),
        );
        expect([name, pairs.size, doubtful.length]).toEqual([name, 0, both.length]);
      }
    // The three charges of one bill day, which is all the old account has.
    const bill = [-32, -9, -5].map((amount) => ({ day: 5, amount, text: `Charge ${amount}` }));
    expect(pairReconnected([...bill, ...busy].map((r, n) => row(`n${n}`, r.day, r.amount, r.text)), bill.map((r, n) => old(`o${n}`, r.day, r.amount, r.text))).pairs.size).toBe(0);
    // Three transfers of equal amounts on one day are no evidence either when the names differ.
    const three = (who: string) => [-100, -200, -300].map((amount) => ({ day: 5, amount, text: `Pix ${who}` }));
    expect(pairReconnected([...three('a'), ...busy].map((r, n) => row(`n${n}`, r.day, r.amount, r.text)), three('b').map((r, n) => old(`o${n}`, r.day, r.amount, r.text))).pairs.size).toBe(0);
  });

  it('pending copies the bank withdrew, and rows the person deleted, do not hide that it is the same account', () => {
    const gone = Array.from({ length: 10 }, (_, n) => old(`g${n}`, 2, -900 - n, 'Pending', true));
    expect(pair([], gone).pairs).toEqual({});
    const deleted = [1, 2, 3, 4].map((n) => old(`d${n}`, n, -n, 'Shop', true));
    expect(pairReconnected([1, 2, 3, 4].map((n) => row(`n${n}`, n, -n)), [...deleted, old('hand', 2, -77)]).pairs.size).toBe(4);
  });

  it('a part of the payments is enough, from either side', () => {
    const many = Array.from({ length: 20 }, (_, n) => n + 1);
    for (const [fresh, before] of [[many, many.slice(5, 9)], [many.slice(5, 9), many]] as const)
      expect(pairReconnected(fresh.map((n) => row(`n${n}`, n, -n)), before.map((n) => old(`o${n}`, n, -n))).pairs.size).toBe(4);
  });
});

describe('areTwoAccounts', () => {
  const who = (fields: Partial<AccountIdentity>): AccountIdentity => ({ document: null, documentType: null, bankCode: null, ispb: null, branch: null, accountNumber: null, holderName: null, ...fields });
  const ana = { document: '11144477735', documentType: 'cpf' } as const;
  const bia = { document: '52998224725', documentType: 'cpf' } as const;
  const full = who({ ...ana, bankCode: '341', branch: '0001', accountNumber: '12345-6' });
  const two = (a: AccountIdentity | null, b: AccountIdentity | null, cards: [string[], string[]] = [[], []]) => areTwoAccounts({ holder: a, cards: new Set(cards[0]) }, { holder: b, cards: new Set(cards[1]) });

  it('by another number, bank or branch, or another holder where the number does not agree', () => {
    for (const other of [{ accountNumber: '65432-1' }, { bankCode: '260' }, { branch: '0002' }]) expect(two(full, { ...full, ...other })).toBe(true);
    expect(two(who(ana), who(bia))).toBe(true);
    // A joint account.
    expect(two(full, { ...full, ...bia })).toBe(false);
  });

  it('not by what one of them lacks, hides or writes otherwise', () => {
    for (const other of [null, who({}), who(ana), full, { ...full, accountNumber: '0012345-6' }, { ...full, accountNumber: '***45-6' }, { ...full, accountNumber: null, branch: null }])
      expect(two(full, other)).toBe(false);
  });

  it('by cards that all have other digits', () => {
    expect(two(null, null, [['1111'], ['2222']])).toBe(true);
    expect(two(null, null, [['1111', '2222'], ['2222', '3333']])).toBe(false);
    expect(two(null, null, [['1111'], []])).toBe(false);
  });
});

describe('pairReconnected after rows were taken over', () => {
  const took = (id: string, day: number, amount: number, text = 'Shop', taken = true) => ({ ...old(id, day, amount, text), taken });
  const before = alike.map((n) => took(`t${n}`, n, -n));

  it('a single payment follows them, and one more still stays', () => {
    expect(pairReconnected([row('x', 9, -50)], [old('a', 9, -50)], before)).toMatchObject({ pairs: new Map([['x', 'a']]), doubtful: [] });
    expect(pairReconnected([row('x', 9, -50, 'New text')], [old('a', 9, -50)], before).pairs).toEqual(new Map([['x', 'a']]));
    expect(pairReconnected([row('x', 9, -50), row('y', 9, -50)], [old('a', 9, -50)], before).pairs).toEqual(new Map([['x', 'a']]));
  });

  it('not when the rows the new account has by now say it is another one', () => {
    const own = Array.from({ length: 12 }, (_, n) => took(`own${n}`, n + 1, -1000 - n, 'Own', false));
    expect(pairReconnected([row('x', 12, -50)], [old('a', 12, -50)], [...before, ...own])).toMatchObject({ pairs: new Map(), doubtful: ['x'] });
  });
});
