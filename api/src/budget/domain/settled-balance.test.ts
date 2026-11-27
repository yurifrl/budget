import { describe, expect, test } from 'bun:test';

import { isCommittedPending, settledBalance, type PendingRow } from './settled-balance';

/** Provider payload of a PENDING card row, shaped the way Pluggy sends it. */
const cardRaw = (over: { installmentNumber?: number; totalInstallments?: number; status?: string } = {}) => ({
  status: over.status ?? 'PENDING',
  creditCardMetadata: {
    paymentType: over.totalInstallments ? 'INSTALLMENT' : 'SINGLE',
    billId: over.status === 'POSTED' ? 'bill-1' : null,
    ...(over.installmentNumber ? { installmentNumber: over.installmentNumber } : {}),
    ...(over.totalInstallments ? { totalInstallments: over.totalInstallments } : {}),
  },
});

const pending = (over: Partial<PendingRow> = {}): PendingRow => ({
  amount: -296_980,
  transferred: false,
  raw: cardRaw(),
  ...over,
});

describe('isCommittedPending', () => {
  test('a pending installment is committed, whatever its amount or payee', () => {
    expect(isCommittedPending(pending({ amount: -562_280, raw: cardRaw({ installmentNumber: 1, totalInstallments: 2 }) }))).toBe(true);
  });

  test('a pending single purchase is not committed — the bank leaves it out', () => {
    expect(isCommittedPending(pending())).toBe(false);
  });

  test('a pending transfer leg is committed — a card payment the bank received', () => {
    expect(isCommittedPending(pending({ amount: 900_000, transferred: true }))).toBe(true);
  });

  test('a manual pending row (no provider payload) is never committed', () => {
    expect(isCommittedPending(pending({ raw: null }))).toBe(false);
    expect(isCommittedPending(pending({ raw: undefined }))).toBe(false);
  });

  test('a manual transfer between two accounts is not a bank event', () => {
    expect(isCommittedPending(pending({ amount: -100_000, transferred: true, raw: null }))).toBe(false);
    expect(isCommittedPending(pending({ amount: -100_000, transferred: true, raw: null, peerRaw: null }))).toBe(false);
  });

  test('a transfer leg is committed when the bank payload sits on its peer', () => {
    expect(isCommittedPending(pending({ amount: 900_000, transferred: true, raw: null, peerRaw: cardRaw() }))).toBe(true);
  });

  test('a payload without usable installment metadata is not committed', () => {
    expect(isCommittedPending(pending({ raw: { creditCardMetadata: { installmentNumber: 1 } } }))).toBe(false);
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
      pending({ amount: -562_280, raw: cardRaw({ installmentNumber: 1, totalInstallments: 2 }) }),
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
