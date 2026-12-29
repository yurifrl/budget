import { describe, expect, it } from 'bun:test';

import { PLUGGY_KEY_COLUMNS, pluggyAccountIdentity, pluggyRow } from './columns';
import type { Account } from './types';

const account = (fields: Partial<Account>): Account => ({ id: 'a', itemId: 'i', type: 'BANK', ...fields }) as Account;

const pix = {
  id: 't',
  date: '2026-06-10T15:04:05.000Z',
  order: 2,
  category: 'Transfer - PIX',
  operationType: 'PIX',
  amountInAccountCurrency: 12.34,
  paymentData: {
    paymentMethod: 'PIX',
    payer: { name: ' Ana  Lima ', documentNumber: { type: 'CPF', value: '***.***.**8-44' }, branchNumber: null },
    receiver: {
      name: 'Loja X',
      documentNumber: { type: 'CNPJ', value: '54.066.665/0001-27' },
      routingNumber: '341',
      branchNumber: '1',
      accountNumber: '0010946-6',
    },
  },
};

describe('pluggyRow', () => {
  it('takes the receiver as the other party of money out and keeps the payer as our own side', () => {
    const { otherParty, transaction, card } = pluggyRow(pix, -12340);
    expect(otherParty).toEqual({
      direction: 'receiver',
      name: 'Loja X',
      document: '54066665000127',
      documentType: 'cnpj',
      bankCode: '341',
      ispb: '60701190',
      branch: '0001',
      accountNumber: '10946-6',
    });
    expect(transaction).toMatchObject({
      own_name: 'Ana Lima',
      own_document: '********844',
      own_document_type: 'cpf',
      own_bank_code: null,
      bank_time: '2026-06-10T15:04:05.000Z',
      day_order: 2,
      amount_in_account_currency: 12340,
      payment_method: 'PIX',
    });
    expect(card).toBeNull();
  });

  it('swaps the sides for money in', () => {
    const { otherParty, transaction } = pluggyRow(pix, 12340);
    expect(otherParty).toMatchObject({ direction: 'payer', name: 'Ana Lima', document: '********844' });
    expect(transaction).toMatchObject({ own_document: '54066665000127', own_account_number: '10946-6' });
  });

  it('has no other party when the side is absent or says nothing readable', () => {
    for (const receiver of [undefined, null, 'x', {}, { name: ' ', documentNumber: { value: '***' } }]) {
      expect(pluggyRow({ paymentData: { receiver } }, -1).otherParty).toBeNull();
    }
    for (const raw of [null, 'x', [], { paymentData: 'nope' }]) expect(pluggyRow(raw, -1).otherParty).toBeNull();
  });

  it('reads an ISPB sent as the routing number', () => {
    expect(pluggyRow({ paymentData: { payer: { routingNumber: '60701190' } } }, 1).otherParty).toMatchObject({ bankCode: '341', ispb: '60701190' });
  });

  it('turns malformed values into null', () => {
    const { transaction, card } = pluggyRow(
      {
        date: 'soon',
        order: 1.5,
        balance: 'x',
        category: { id: 1 },
        createdAt: '2026-02-31T00:00:00Z',
        creditCardMetadata: { payeeMCC: '99999999999', purchaseDate: '2026-13-01', totalAmount: 1e300, installmentNumber: 'two' },
      },
      -1,
    );
    expect(Object.values(transaction).every((value) => value === null)).toBe(true);
    expect(Object.values(card!).every((value) => value === null)).toBe(true);
  });

  it('reads the card data, in both spellings of installment', () => {
    const { card } = pluggyRow(
      { creditCardMetadata: { cardNumber: '1234', payeeMCC: '5411', instalmentNumber: 2, totalInstallments: 6, totalAmount: 901.5, purchaseDate: '2026-02-10T00:00:00.000Z', transactionDateTime: '2026-02-10T09:30:00' } },
      -1,
    );
    expect(card).toMatchObject({
      card_number: '1234',
      payee_mcc: 5411,
      installment_number: 2,
      total_installments: 6,
      total_amount: 901500,
      purchase_date: '2026-02-10',
      transaction_date_time: '2026-02-10T09:30:00.000Z',
    });
  });
});

describe('pluggyAccountIdentity', () => {
  it('reads owner, tax number and the combined transfer number', () => {
    expect(
      pluggyAccountIdentity(account({ number: '12345-6', owner: 'Ana Lima', taxNumber: '123.456.788-44', bankData: { transferNumber: '341/0001/12345-6' } })),
    ).toEqual({
      document: '12345678844',
      documentType: 'cpf',
      bankCode: '341',
      ispb: '60701190',
      branch: '0001',
      accountNumber: '12345-6',
      holderName: 'Ana Lima',
    });
  });

  it('reads branch/account from number, and keeps the marked check digit when only one of the two has it', () => {
    expect(pluggyAccountIdentity(account({ number: '0001/12345-6' }))).toMatchObject({ bankCode: null, branch: '0001', accountNumber: '12345-6' });
    expect(pluggyAccountIdentity(account({ number: '0001/12345-6', bankData: { transferNumber: '260/0001/123456' } }))).toMatchObject({
      bankCode: '260',
      accountNumber: '12345-6',
    });
  });

  it('never takes card digits for an account number', () => {
    expect(pluggyAccountIdentity(account({ type: 'CREDIT', number: '1234', owner: 'Ana', taxNumber: '12345678844' }))).toEqual({
      document: '12345678844',
      documentType: 'cpf',
      bankCode: null,
      ispb: null,
      branch: null,
      accountNumber: null,
      holderName: 'Ana',
    });
  });

  it('is empty when the bank says nothing', () => {
    expect(Object.values(pluggyAccountIdentity(account({}))).every((value) => value === null)).toBe(true);
  });
});

it('every documented key of the transaction object has a column', () => {
  const party = ['name', 'documentNumber.value', 'documentNumber.type', 'accountNumber', 'branchNumber', 'routingNumber', 'routingNumberISPB'];
  // pluggy-sdk's Transaction type.
  const documented = [
    ...'id accountId date description descriptionRaw type amount amountInAccountCurrency balance currencyCode category status providerCode categoryId operationType operationTypeAdditionalInfo providerId order createdAt updatedAt'.split(' '),
    ...['payer', 'receiver'].flatMap((side) => party.map((key) => `paymentData.${side}.${key}`)),
    ...'receiverReferenceId paymentMethod referenceNumber reason authenticationCode'.split(' ').map((key) => `paymentData.${key}`),
    ...'digitableLine barcode baseAmount penaltyAmount interestAmount discountAmount'.split(' ').map((key) => `paymentData.boletoMetadata.${key}`),
    ...'installmentNumber totalInstallments totalAmount payeeMCC purchaseDate billId cardNumber feeType feeTypeAdditionalInfo otherCreditsType otherCreditsAdditionalInfo billForecastDate paymentType billPostDate transactionDateTime'
      .split(' ')
      .map((key) => `creditCardMetadata.${key}`),
    ...'name businessName cnpj cnae category'.split(' ').map((key) => `merchant.${key}`),
  ];
  expect(documented.filter((path) => !PLUGGY_KEY_COLUMNS.has(path))).toEqual([]);
});
