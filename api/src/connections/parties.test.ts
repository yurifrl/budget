import { describe, expect, it } from 'bun:test';

import type { AccountIdentity } from '@shared/domain/bank-identity';
import { decideSides } from './parties';

const side = (fields: Partial<AccountIdentity>): AccountIdentity => ({
  document: null,
  documentType: fields.document ? (fields.document.length === 11 ? 'cpf' : 'cnpj') : null,
  bankCode: null,
  ispb: null,
  branch: null,
  accountNumber: null,
  holderName: null,
  ...fields,
});
const HOLDER = side({ document: '12345678844', bankCode: '341', branch: '9395', accountNumber: '10946-6' });
const ME = side({ document: '12345678844', holderName: 'Ana' });
const MY_NUBANK = side({ document: '12345678844', bankCode: '260', branch: '0001', accountNumber: '555-1' });
const SPOUSE = side({ document: '99999999999' });
const SHOP = side({ document: '54066665000127', holderName: 'Loja' });
const NAME = side({ holderName: 'Fulano' });

const decide = (payer: AccountIdentity | null, receiver: AccountIdentity | null, amount: number, holder: AccountIdentity | null = HOLDER) => {
  const { own, other } = decideSides({ payer, receiver }, amount, holder);
  return { own, direction: other?.direction ?? null, document: other?.document ?? null, name: other?.name ?? null };
};

describe('decideSides', () => {
  it('follows the sign when our side is the holder', () => {
    expect(decide(ME, SHOP, -1)).toEqual({ own: ME, direction: 'receiver', document: SHOP.document, name: 'Loja' });
    expect(decide(SHOP, ME, 1)).toMatchObject({ own: ME, direction: 'payer', document: SHOP.document });
    // Between two accounts of the same person, both sides carry the document.
    expect(decide(MY_NUBANK, ME, 1)).toMatchObject({ own: ME, direction: 'payer', document: ME.document });
    expect(decide(ME, ME, 1)).toMatchObject({ direction: 'payer' });
  });

  it('swaps the sides of a refund that repeats the original payment', () => {
    expect(decide(ME, SHOP, 1)).toEqual({ own: ME, direction: 'receiver', document: SHOP.document, name: 'Loja' });
    expect(decide(SHOP, ME, -1)).toMatchObject({ own: ME, direction: 'payer', document: SHOP.document });
    // A returned transfer to the person's own account elsewhere.
    expect(decide(ME, MY_NUBANK, 1)).toMatchObject({ own: ME, direction: 'receiver', document: ME.document });
    expect(decide(ME, null, 1)).toEqual({ own: ME, direction: null, document: null, name: null });
  });

  it('keeps the other side when ours is absent or says too little', () => {
    expect(decide(null, SHOP, -1)).toMatchObject({ direction: 'receiver', document: SHOP.document });
    expect(decide(null, NAME, -1)).toMatchObject({ direction: 'receiver', name: 'Fulano' });
    expect(decide(NAME, SHOP, -1)).toMatchObject({ own: NAME, direction: 'receiver', document: SHOP.document });
  });

  it('stores nothing when neither side can be told', () => {
    for (const [payer, receiver] of [[SPOUSE, SHOP], [NAME, NAME], [SHOP, NAME], [SHOP, null]] as const) {
      expect(decide(payer, receiver, -1)).toEqual({ own: null, direction: null, document: null, name: null });
    }
  });

  it('decides nothing without a holder, and keeps our side by the sign as evidence', () => {
    expect(decide(ME, SHOP, -1, null)).toEqual({ own: ME, direction: null, document: null, name: null });
  });

  it('recognizes the holder by branch and account when no document was sent', () => {
    const account = side({ bankCode: '341', branch: '9395', accountNumber: '10946-6' });
    expect(decide(account, SHOP, 1, HOLDER)).toMatchObject({ own: account, direction: 'receiver' });
  });
});
