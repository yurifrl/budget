/**
 * For tests that insert a `connection_transactions` row by hand with an object of Pluggy's shape (whatever provider name the
 * row has): writes the columns the sync writes next to it, through the sync's own writer. The holder of the account is not
 * known, so no other party is decided.
 */
import type { Queryable } from '../../core/db';
import { rawBankText } from '../bank-text';
import { saveProviderRow } from '../provider-rows';

export async function fillBankColumns(db: Queryable, transactionIds: readonly string[]): Promise<void> {
  const { ledger } = await import('../../budget');
  const { rows } = await db.query<{ id: string; budget_id: string; raw: unknown; amount: number }>(
    `SELECT cs.transaction_id AS id, cs.budget_id, cs.raw_payload AS raw, t.amount
       FROM connection_transactions cs JOIN transactions t ON t.id = cs.transaction_id WHERE cs.transaction_id = ANY($1::text[])`,
    [transactionIds],
  );
  for (const { id, budget_id: budgetId, raw, amount } of rows) {
    await db.query(
      `UPDATE connection_transactions
          SET synced_date = (last_synced_payload->>'date')::date, synced_amount = (last_synced_payload->>'amount')::bigint,
              synced_memo = last_synced_payload->>'memo', synced_payee_name = last_synced_payload->>'payee',
              bank_text = COALESCE(bank_text, $2), raw_received_at = CASE WHEN raw_payload IS NOT NULL THEN COALESCE(raw_received_at, now()) END
        WHERE transaction_id = $1`,
      [id, rawBankText(raw) || null],
    );
    if (raw !== null) await saveProviderRow(db, ledger, { provider: 'pluggy', budgetId, holder: null, transactionId: id, amount: Number(amount), raw });
  }
}

/** A Pluggy transaction object with every key that has a column. */
export const fullPluggyObject = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'full',
  accountId: 'up',
  description: 'MERCADO LIVRE 02/06',
  descriptionRaw: '  MERCADO LIVRE*LOJA 02/06 SAO PAULO ',
  date: '2026-11-03T15:04:05.678Z',
  order: 3,
  type: 'DEBIT',
  status: 'POSTED',
  amount: -45.6,
  amountInAccountCurrency: -46.7,
  currencyCode: 'BRL',
  balance: 1200.5,
  category: 'Online shopping',
  categoryId: '08010000',
  operationType: 'PIX',
  operationTypeAdditionalInfo: 'PIX QR',
  providerCode: 'P1',
  providerId: 'ref-1',
  createdAt: '2026-11-03T16:00:00.000Z',
  updatedAt: '2026-11-04T16:00:00.000Z',
  merchant: { name: 'Mercado Livre', businessName: 'MERCADO LIVRE LTDA', cnpj: '03007331000141', cnae: '4751201', category: 'Shopping' },
  paymentData: {
    payer: { name: 'ANA  LIMA', documentNumber: { type: 'CPF', value: '123.456.788-44' }, routingNumber: '260', routingNumberISPB: '18236120', branchNumber: '0001', accountNumber: '555-1' },
    receiver: { name: 'Loja X', documentNumber: { type: 'CNPJ', value: '54.066.665/0001-27' }, routingNumber: '341', routingNumberISPB: '60701190', branchNumber: '1', accountNumber: '10946-6' },
    paymentMethod: 'PIX',
    reason: 'pedido 12',
    referenceNumber: 'E123',
    receiverReferenceId: 'R9',
    authenticationCode: 'AUTH1',
    boletoMetadata: { digitableLine: '34191790010104351004791020150008291070026000', barcode: '34192910700000260001790001043510049102015000', baseAmount: 40, penaltyAmount: 2, interestAmount: 3.6, discountAmount: 1 },
  },
  creditCardMetadata: {
    cardNumber: '4321',
    billId: 'bill-1',
    billPostDate: '2026-11-20',
    billForecastDate: '2026-12-01',
    transactionDateTime: '2026-11-03T15:04:05.000Z',
    paymentType: 'PARCELADO',
    payeeMCC: 5999,
    installmentNumber: 2,
    totalInstallments: 6,
    totalAmount: 273.6,
    purchaseDate: '2026-10-03',
    otherCreditsType: 'ESTORNO',
    otherCreditsAdditionalInfo: 'parcial',
    feeType: 'ANUIDADE',
    feeTypeAdditionalInfo: 'x',
  },
  ...over,
});
