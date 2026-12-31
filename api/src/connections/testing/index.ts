import { pool, type Queryable } from '../../core/db';
import { saveProviderRow } from '../provider-rows';

export interface BankRow {
  /** Whatever it is, `raw` has Pluggy's shape. */
  provider?: string;
  externalId?: string;
  raw?: Record<string, unknown> | null;
  /** What the row was last synced as. */
  synced?: { date?: string; amount?: number; memo?: string; payee?: string };
  /** The bank's text, when `raw` does not say it as `description`. */
  text?: string;
  blocked?: boolean;
  receivedAt?: string;
}

/**
 * For tests that make a synced row by hand: the `connection_transactions` row of an existing transaction and what the sync writes
 * next to it, through the sync's own writer. The holder of the account is not known, so no other party is decided.
 */
export async function insertBankRow(db: Queryable, transactionId: string, row: BankRow = {}): Promise<void> {
  const { ledger } = await import('../../budget');
  const { raw = null, synced = {} } = row;
  const text = row.text ?? (typeof raw?.description === 'string' ? raw.description.trim() : '');
  const { rows } = await db.query<{ budget_id: string; amount: number }>(
    `INSERT INTO connection_transactions (transaction_id, budget_id, provider, external_transaction_id, blocked, bank_text, raw_received_at,
                                          synced_date, synced_amount, synced_memo, synced_payee_name)
     SELECT id, budget_id, $2, $3, $4, $5, $6, $7, $8, $9, $10 FROM transactions WHERE id = $1
     RETURNING budget_id, (SELECT amount FROM transactions WHERE id = $1) AS amount`,
    [
      transactionId, row.provider ?? 'pluggy', row.externalId ?? `ext-${transactionId}`, row.blocked ?? false, text || null,
      row.receivedAt ?? (raw && new Date()), synced.date ?? null, synced.amount ?? null, synced.memo ?? null, synced.payee ?? null,
    ],
  );
  const { budget_id: budgetId, amount } = rows[0]!;
  if (raw !== null) await saveProviderRow(db, ledger, { provider: 'pluggy', budgetId, holder: null, transactionId, amount: Number(amount), raw });
}

/**
 * How many of a budget's rows hold anything in the bank JSON columns, which nothing writes any more (budget-wsl8). The columns are
 * read from the catalog, so this also works once they are dropped.
 */
export async function storedJson(budgetId: string): Promise<{ rows: number; json: number }> {
  const { rows: columns } = await pool.query<{ of: string; name: string }>(
    `SELECT table_name AS of, column_name AS name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type = 'jsonb' AND table_name IN ('connection_transactions', 'transactions')`,
  );
  const filled = (table: string) => columns.filter((c) => c.of === table).map((c) => `COALESCE(x.${c.name}, '{}') <> '{}'`).join(' OR ') || 'false';
  const { rows } = await pool.query<{ rows: number; json: number }>(
    `SELECT count(*)::int AS rows,
            count(*) FILTER (WHERE EXISTS (SELECT 1 FROM transactions x WHERE x.id = t.id AND (${filled('transactions')}))
                                OR EXISTS (SELECT 1 FROM connection_transactions x WHERE x.transaction_id = t.id AND (${filled('connection_transactions')})))::int AS json
       FROM transactions t WHERE t.budget_id = $1`,
    [budgetId],
  );
  return rows[0]!;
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

/** Every row an answer lacked has been missing for a day and an hour more: the next complete answer without it deletes it. */
export const aDayLater = (budgetId: string) =>
  pool.query("UPDATE connection_transactions SET missing_since = missing_since - interval '25 hours' WHERE budget_id = $1", [budgetId]);
