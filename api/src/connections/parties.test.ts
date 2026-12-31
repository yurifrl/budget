import { describe, expect, it } from 'bun:test';

import type { AccountIdentity } from '@shared/domain/bank-identity';
import { decideSides, partyStays, stillSent } from './parties';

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

  it('says when it could not decide: sides were sent, but not which one is ours', () => {
    const decided = (payer: AccountIdentity | null, receiver: AccountIdentity | null, holder: AccountIdentity | null) => decideSides({ payer, receiver }, -1, holder).decided;
    expect([decided(ME, SHOP, null), decided(SPOUSE, SHOP, HOLDER), decided(NAME, null, HOLDER)]).toEqual([false, false, false]);
    // Also when the answer is that there is no other party.
    expect([decided(ME, SHOP, HOLDER), decided(ME, null, HOLDER), decided(null, null, HOLDER), decided(null, null, null)]).toEqual([true, true, true, true]);
  });

  it('recognizes the holder by branch and account when no document was sent', () => {
    const account = side({ bankCode: '341', branch: '9395', accountNumber: '10946-6' });
    expect(decide(account, SHOP, 1, HOLDER)).toMatchObject({ own: account, direction: 'receiver' });
  });
});

describe('stillSent', () => {
  const { holderName: name, ...fields } = SHOP;
  const STORED = { ...fields, name, direction: 'receiver' as const };

  it('finds a stored other party on the side it was stored from, however much of it is shown', () => {
    expect(stillSent(STORED, { payer: ME, receiver: SHOP })).toBe(true);
    expect(stillSent(STORED, { payer: null, receiver: side({ document: '54066665******', documentType: 'cnpj', holderName: 'LOJA LTDA' }) })).toBe(true);
    expect(stillSent({ ...STORED, document: null, documentType: null }, { payer: null, receiver: SHOP })).toBe(true);
  });

  it('does not find it when that side is gone or somebody else', () => {
    expect(stillSent(STORED, { payer: SHOP, receiver: null })).toBe(false);
    expect(stillSent(STORED, { payer: null, receiver: { ...SPOUSE, holderName: 'Loja' } })).toBe(false);
    expect(stillSent(STORED, { payer: null, receiver: NAME })).toBe(false);
    // The same bank and branch is not the same person.
    const at = { bankCode: '341', branch: '0001' };
    expect(stillSent({ ...STORED, ...at, document: null, documentType: null }, { payer: null, receiver: side({ ...at, holderName: 'Fulano' }) })).toBe(false);
  });
});

describe('partyStays', () => {
  it('keeps a party the bank still sends while the sides cannot be told apart, and drops it once they are decided without it', () => {
    const { holderName: name, ...fields } = SHOP;
    const sides = { payer: ME, receiver: SHOP };
    const stays = (decided: boolean) => partyStays({ ...fields, name, direction: 'receiver' }, { before: sides, now: sides, decided, sameSign: true, holder: null });
    expect([stays(false), stays(true)]).toEqual([true, false]);
  });

  it('drops our own account, stored as the other party while somebody else was saved as the holder', () => {
    const account = side({ bankCode: '341', branch: '9395', accountNumber: '10946-6' });
    const { holderName: name, ...fields } = account;
    const now = { payer: account, receiver: null };
    const { decided, other } = decideSides(now, -1, account);
    expect([decided, other]).toEqual([true, null]);
    expect(partyStays({ ...fields, name, direction: 'payer' }, { before: { payer: account, receiver: ME }, now, decided, sameSign: true, holder: account })).toBe(false);
  });

  it('drops a party with the document of the holder, unless the opposite side carries it too: then both are accounts of the person', () => {
    const { holderName: name, ...fields } = { ...ME, accountNumber: '10946-6' };
    const party = { ...fields, name, direction: 'receiver' as const };
    const stays = (payer: AccountIdentity | null) => {
      const sides = { payer, receiver: { ...fields, holderName: name } };
      return partyStays(party, { before: sides, now: sides, decided: false, sameSign: true, holder: HOLDER });
    };
    expect([stays(ME), stays(SHOP), stays(NAME), stays(null)]).toEqual([true, false, false, false]);
  });

  it('drops a party with the branch and number of the account itself, whatever document is saved for it', () => {
    const stays = (account: Partial<AccountIdentity>) => {
      const { holderName: name, ...fields } = { ...ME, bankCode: '341', ...account };
      const sides = { payer: SHOP, receiver: { ...fields, holderName: name } };
      return partyStays({ ...fields, name, direction: 'receiver' }, { before: sides, now: sides, decided: false, sameSign: true, holder: { ...HOLDER, document: SPOUSE.document } });
    };
    expect(stays({ branch: '9395', accountNumber: '10946-6' })).toBe(false);
    // Another number, or one too hidden to tell.
    expect([stays({ branch: '9395', accountNumber: '777-7' }), stays({ branch: '9395', accountNumber: '*****-6' }), stays({})]).toEqual([true, true, true]);
  });
});
