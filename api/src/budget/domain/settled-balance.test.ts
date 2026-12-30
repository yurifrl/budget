import { describe, expect, test } from 'bun:test';

import { isCommittedPending, settledBalance, type PendingRow } from './settled-balance';

/** Card data of a PENDING row. */
const card = (number: number | null = null, total: number | null = null) => ({ status: 'PENDING', number, total, purchaseDate: null, billId: null });

const pending = (over: Partial<PendingRow> = {}): PendingRow => ({
  amount: -296_980,
  transferred: false,
  fromBank: true,
  installment: card(),
  ...over,
});

describe('isCommittedPending', () => {
  test('a pending installment is committed, whatever its amount or payee', () => {
    expect(isCommittedPending(pending({ amount: -562_280, installment: card(1, 2) }))).toBe(true);
  });

  test('a pending single purchase is not committed — the bank leaves it out', () => {
    expect(isCommittedPending(pending())).toBe(false);
  });

  test('a pending transfer leg is committed — a card payment the bank received', () => {
    expect(isCommittedPending(pending({ amount: 900_000, transferred: true }))).toBe(true);
  });

  test('a manual pending row (nothing from the bank) is never committed', () => {
    expect(isCommittedPending(pending({ fromBank: false, installment: null }))).toBe(false);
  });

  test('a manual transfer between two accounts is not a bank event', () => {
    expect(isCommittedPending(pending({ amount: -100_000, transferred: true, fromBank: false }))).toBe(false);
    expect(isCommittedPending(pending({ amount: -100_000, transferred: true, fromBank: false, peerFromBank: false }))).toBe(false);
  });

  test('a transfer leg is committed when the bank sent its peer', () => {
    expect(isCommittedPending(pending({ amount: 900_000, transferred: true, fromBank: false, peerFromBank: true }))).toBe(true);
  });

  test('card data that is no usable installment is not committed', () => {
    expect(isCommittedPending(pending({ installment: card(1) }))).toBe(false);
  });
});

describe('settledBalance', () => {
  test('equals the cleared balance when nothing pending is committed', () => {
    expect(settledBalance(-20_588_880, [])).toBe(-20_588_880);
    expect(settledBalance(-20_588_880, [pending(), pending()])).toBe(-20_588_880);
  });

  test('Itau: cleared − pending installment, without the pending single purchase', () => {
    const cleared = -20_588_880;
    const rows = [
      pending({ amount: -562_280, installment: card(1, 2) }),
      pending({ amount: -296_980 }),
    ];
    expect(settledBalance(cleared, rows)).toBe(-21_151_160);
  });

  test('Nubank: cleared + the pending card payment', () => {
    const cleared = -2_950_360;
    const rows = [pending({ amount: 900_000, transferred: true }), pending({ amount: -866 })];
    expect(settledBalance(cleared, rows)).toBe(-2_050_360);
  });

  test('committed rows add with their own sign', () => {
    expect(settledBalance(100_000, [pending({ amount: -30_000, transferred: true })])).toBe(70_000);
    expect(settledBalance(-100_000, [pending({ amount: 30_000, transferred: true })])).toBe(-70_000);
  });
});
