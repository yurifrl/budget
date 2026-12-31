/**
 * What budget needs from the connections tables (`connections`,
 * `connection_transactions`), behind one module exported from the
 * connections barrel. Budget never names these tables in its own SQL except
 * where noted in docs/decisions.md (the accounts list's display join).
 *
 * Every function takes a Queryable so it runs inside the caller's
 * transaction (account linking, card-payment pairing).
 */
import type { InstallmentFacts } from '@shared/domain/installments';

import type { Queryable } from '../core/db';

/** The bank's timestamp of a row as ISO text in UTC (text order is time order), over `pluggy_transactions pt`. */
export const BANK_TIME_SQL = `to_char(pt.bank_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** `InstallmentFacts`, over `pluggy_transactions pt` and `pluggy_card_transactions pc`; null for a row without card data. */
export const INSTALLMENT_FACTS_SQL = `CASE WHEN pc.transaction_id IS NOT NULL THEN jsonb_build_object(
              'number', pc.installment_number, 'total', pc.total_installments, 'purchaseDate', pc.purchase_date,
              'status', pt.status, 'billId', pc.pluggy_bill_id) END`;

/**
 * The caller's own connection (owner-scoped: another user's id is
 * indistinguishable from a bogus one). Used when a budget account is linked.
 */
export async function findUserConnection(
  db: Queryable,
  connectionId: string,
  userId: string,
): Promise<{ institution: string | null; status: string } | undefined> {
  const conn = await db.query<{ institution: string | null; status: string }>(
    'SELECT institution, status FROM connections WHERE id = $1 AND user_id = $2',
    [connectionId, userId],
  );
  return conn.rows[0];
}

/** Of `transactionIds`, the ones whose sync shadow row is `blocked`. */
export async function blockedImportShadowIds(db: Queryable, transactionIds: readonly string[]): Promise<Set<string>> {
  if (transactionIds.length === 0) return new Set();
  const r = await db.query<{ transaction_id: string }>(
    'SELECT transaction_id FROM connection_transactions WHERE transaction_id = ANY($1) AND blocked',
    [transactionIds],
  );
  return new Set(r.rows.map((row) => row.transaction_id));
}

/**
 * Freeze the sync shadow rows of `transactionIds` (later syncs leave the
 * transactions alone). Rows without a shadow are unaffected.
 */
export async function blockImportShadows(db: Queryable, transactionIds: readonly string[]): Promise<void> {
  await db.query(
    `UPDATE connection_transactions SET blocked = true, updated_at = now() WHERE transaction_id = ANY($1)`,
    [transactionIds],
  );
}

/** Set the sync shadow `blocked` flag of `transactionIds` (rows without a shadow are unaffected). */
export async function setImportShadowsBlocked(db: Queryable, transactionIds: readonly string[], blocked: boolean): Promise<void> {
  if (transactionIds.length === 0) return;
  await db.query(
    `UPDATE connection_transactions SET blocked = $2, updated_at = now() WHERE transaction_id = ANY($1) AND blocked <> $2`,
    [transactionIds, blocked],
  );
}

/** The provider's transfer hints for one imported row (see `listImportHints`). */
export type ImportHint = {
  /** Pluggy `category` (e.g. "Same person transfer", "Transfer - PIX"); null when absent. */
  category: string | null;
  /** Pluggy `operationType` (PIX, TED, PAGAMENTO_FATURA, ...); null when absent. */
  operationType: string | null;
  /** The bank's own timestamp for the row (`BANK_TIME_SQL`); null when absent. */
  bankTime: string | null;
  /** The sync shadow is frozen (a person edited the row). */
  blocked: boolean;
};

/**
 * The bank's transfer hints of `transactionIds` that have a sync shadow, by
 * transaction id. Input of the transfer matcher (budget-mit6).
 */
export async function listImportHints(db: Queryable, transactionIds: readonly string[]): Promise<Map<string, ImportHint>> {
  if (transactionIds.length === 0) return new Map();
  const r = await db.query<{
    transaction_id: string;
    category: string | null;
    operation_type: string | null;
    bank_time: string | null;
    blocked: boolean;
  }>(
    `SELECT cs.transaction_id, cs.blocked, pt.category, pt.operation_type, ${BANK_TIME_SQL} AS bank_time
     FROM connection_transactions cs LEFT JOIN pluggy_transactions pt ON pt.transaction_id = cs.transaction_id
     WHERE cs.transaction_id = ANY($1)`,
    [transactionIds],
  );
  return new Map(
    r.rows.map((row) => [
      row.transaction_id,
      { category: row.category, operationType: row.operation_type, bankTime: row.bank_time, blocked: row.blocked },
    ]),
  );
}

/** What the bank sent for one imported transaction (see `getImportMetadata`). */
export type ImportMetadata = {
  provider: string;
  externalTransactionId: string;
  /** The provider's object as last received. For installed apps until it is dropped (budget-wsl8); then null. */
  raw: Record<string, unknown> | null;
  /** When the bank last sent the row; null when nothing it sent is stored. */
  receivedAt: Date | null;
  /** The engine-owned fields as the sync last wrote them, amount in signed milliunits. */
  synced: { date: string | null; amount: number | null; memo: string | null; payee: string | null };
  blocked: boolean;
  updatedAt: Date;
};

/**
 * The sync shadow of `transactionId`, or
 * undefined for a transaction the bank sync never imported. Not scoped: the
 * caller authorises the transaction (by budget) first.
 */
export async function getImportMetadata(db: Queryable, transactionId: string): Promise<ImportMetadata | undefined> {
  const r = await db.query<{
    provider: string;
    external_transaction_id: string;
    raw_payload: Record<string, unknown> | null;
    raw_received_at: Date | null;
    synced: ImportMetadata['synced'];
    blocked: boolean;
    updated_at: Date;
  }>(
    `SELECT provider, external_transaction_id, raw_payload, raw_received_at, blocked, updated_at,
            jsonb_build_object('date', synced_date, 'amount', synced_amount, 'memo', synced_memo, 'payee', synced_payee_name) AS synced
     FROM connection_transactions WHERE transaction_id = $1`,
    [transactionId],
  );
  const row = r.rows[0];
  if (!row) return undefined;
  return {
    provider: row.provider,
    externalTransactionId: row.external_transaction_id,
    raw: row.raw_payload,
    receivedAt: row.raw_received_at,
    synced: row.synced,
    blocked: row.blocked,
    updatedAt: row.updated_at,
  };
}

/** One imported card row carrying installment metadata (see `listInstallmentSources`). */
export type InstallmentSourceRow = {
  id: string;
  account_id: string;
  /** `YYYY-MM-DD`. */
  date: string;
  /** Signed milliunits (bigint arrives as a string). */
  amount: string | number;
  category_id: string | null;
  deleted: boolean;
  /** The bank's description as last received (falls back to the import payee name). */
  description: string | null;
  installment: InstallmentFacts;
};

/**
 * Every bank-imported row of the budget's open accounts whose card
 * data says it is an installment (only card rows carry it, whatever type the
 * budget account was given), deleted rows
 * included (they still prove that installment was billed). Input of the
 * register's derived upcoming installments.
 */
export async function listInstallmentSources(db: Queryable, budgetId: string): Promise<InstallmentSourceRow[]> {
  const r = await db.query<InstallmentSourceRow>(
    `SELECT t.id, t.account_id, t.date::text AS date, t.amount, t.category_id, t.deleted,
            COALESCE(s.bank_text, t.import_payee_name) AS description,
            ${INSTALLMENT_FACTS_SQL} AS installment
     FROM connection_transactions s
     JOIN pluggy_transactions pt ON pt.transaction_id = s.transaction_id
     JOIN pluggy_card_transactions pc ON pc.transaction_id = s.transaction_id
     JOIN transactions t ON t.id = s.transaction_id
     JOIN accounts ac ON ac.id = t.account_id
     WHERE s.budget_id = $1 AND t.budget_id = $1
       AND NOT ac.deleted AND NOT ac.closed
       AND pc.total_installments IS NOT NULL`,
    [budgetId],
  );
  return r.rows;
}

/**
 * Descriptions of the POSTED (billed) live rows of the bank account linked to
 * `accountId` that are installment `number` of `total` of a purchase made on
 * `purchaseDate`, wherever the person moved them. A row in `accountId` whose
 * own bank account no account of the budget is linked to counts too. The
 * sync compares their stems to skip a PENDING copy of an installment that was
 * already paid (Itaú keeps listing it after an early payment). `except`: bank
 * ids whose stored columns are older than what the caller holds.
 */
export async function postedInstallmentDescriptions(
  db: Queryable,
  accountId: string,
  installment: { number: number; total: number; purchaseDate: string | null },
  except: readonly string[] = [],
): Promise<string[]> {
  const r = await db.query<{ description: string | null }>(
    `SELECT COALESCE(s.bank_text, t.import_payee_name) AS description
     FROM connection_transactions s
     JOIN pluggy_transactions pt ON pt.transaction_id = s.transaction_id
     JOIN pluggy_card_transactions pc ON pc.transaction_id = s.transaction_id
     JOIN transactions t ON t.id = s.transaction_id
     JOIN accounts a ON a.id = $1 AND a.budget_id = t.budget_id
     WHERE NOT t.deleted
       AND (pt.pluggy_account_id = a.external_account_id
            OR (t.account_id = a.id AND NOT EXISTS (
                  SELECT 1 FROM accounts o WHERE o.budget_id = a.budget_id AND o.external_account_id = pt.pluggy_account_id AND NOT o.deleted)))
       AND upper(pt.status) = 'POSTED' AND pc.installment_number = $2 AND pc.total_installments = $3
       -- As text: what a bank sends as the date need not be one.
       AND COALESCE(pc.purchase_date::text, '') = $4 AND s.external_transaction_id <> ALL($5::text[])`,
    [accountId, installment.number, installment.total, installment.purchaseDate ?? '', except],
  );
  return r.rows.map((row) => row.description ?? '');
}

/** How many of these bank ids were imported into the budget and are deleted there. */
export async function countDeletedImports(db: Queryable, budgetId: string, provider: string, externalIds: readonly string[]): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM connection_transactions s JOIN transactions t ON t.id = s.transaction_id
      WHERE s.budget_id = $1 AND s.provider = $2 AND s.external_transaction_id = ANY($3::text[]) AND t.deleted`,
    [budgetId, provider, externalIds],
  );
  return rows[0]!.n;
}
