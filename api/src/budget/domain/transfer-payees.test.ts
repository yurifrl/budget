/** Pure rules of the transfer payee lifecycle: names and the canonical pick. */
import { describe, expect, test } from 'bun:test';

import { pickCanonical, transferPayeeCandidate } from './transfer-payees';

describe('transfer payee names', () => {
  test('the first claimant gets the plain name, later ones a number', () => {
    expect(transferPayeeCandidate('Nubank', 1)).toBe('Transfer : Nubank');
    expect(transferPayeeCandidate('Nubank', 2)).toBe('Transfer : Nubank (2)');
  });

});

describe('pickCanonical', () => {
  const rows = [
    { id: 'a', deleted: true },
    { id: 'b', deleted: false },
    { id: 'c', deleted: false },
  ];
  test('the account pointer wins when it is live, else the oldest live, else a retired one', () => {
    expect(pickCanonical('c', rows)?.id).toBe('c');
    expect(pickCanonical('a', rows)?.id).toBe('b');
    expect(pickCanonical(null, rows)?.id).toBe('b');
    expect(pickCanonical('a', [rows[0]!])?.id).toBe('a');
    expect(pickCanonical(null, [])).toBeUndefined();
  });
});
