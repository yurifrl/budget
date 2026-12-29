/**
 * The typed copy of a provider's transaction object (epic budget-xqov): its own tables, the other party, and who holds the
 * account according to its rows. One entry per provider; a provider without one keeps only the JSON and the `synced_*`
 * columns. Everything is written on change only.
 */
import { compareIdentity, HIDDEN, type AccountIdentity } from '@shared/domain/bank-identity';

import type { Queryable } from '../core/db';
import { pluggyRow } from './adapters/pluggy/columns';
import { decideSides } from './parties';
import type { ProviderColumns, ProviderRow } from './types';

interface ProviderTables {
  read(raw: unknown): ProviderRow;
  /** Table of `ProviderRow.transaction`, with the `own_*` columns. */
  transactions: string;
  /** Its column with the provider's id of the bank account the row came from. */
  account: string;
  /** Table of `ProviderRow.card`. */
  cards: string;
}

const PROVIDERS: Readonly<Record<string, ProviderTables>> = {
  pluggy: { read: pluggyRow, transactions: 'pluggy_transactions', account: 'pluggy_account_id', cards: 'pluggy_card_transactions' },
};

/** Providers that have tables of their own. */
export const providersWithTables = (): string[] => Object.keys(PROVIDERS);
export const providerTables = (provider: string): Pick<ProviderTables, 'transactions' | 'account'> | undefined => PROVIDERS[provider];

/** The budget-side writers (budget's ledger API, loaded by the caller: a static import would be a cycle). */
export interface IdentityWriters {
  saveOtherParty: typeof import('../budget').ledger.saveOtherParty;
  deleteOtherParty: typeof import('../budget').ledger.deleteOtherParty;
}

/** Insert or update one row by transaction id, only when a column differs. Table and column names are this module's constants. */
async function upsert(db: Queryable, table: string, transactionId: string, budgetId: string, columns: ProviderColumns): Promise<boolean> {
  const names = Object.keys(columns);
  const list = (prefix: string) => names.map((name) => prefix + name).join(', ');
  const res = await db.query(
    `INSERT INTO ${table} AS x (transaction_id, budget_id, ${list('')})
     VALUES ($1, $2, ${names.map((_, i) => `$${i + 3}`).join(', ')})
     ON CONFLICT (transaction_id) DO UPDATE SET ${names.map((name) => `${name} = EXCLUDED.${name}`).join(', ')}
     WHERE (${list('x.')}) IS DISTINCT FROM (${list('EXCLUDED.')})`,
    [transactionId, budgetId, ...Object.values(columns)],
  );
  return res.rowCount === 1;
}

/** The amount the bank sent, over `connection_transactions cs` and `transactions t`; the user may have edited the row's own. */
export const BANK_AMOUNT_SQL = `CASE WHEN jsonb_typeof(cs.last_synced_payload->'amount') = 'number'
       THEN (cs.last_synced_payload->>'amount')::numeric::bigint ELSE t.amount END`;

/** One bank account of a provider, as seen in one budget. */
export interface BankAccountRef {
  provider: string;
  budgetId: string;
  /** The provider's id of it. */
  externalId: string;
}

/**
 * Write everything the provider's object says about one imported row; its `connection_transactions` row must exist.
 * `holder`: who holds the bank account it came from (`holderOf`), which decides the side that is ours.
 * `previousRaw`: the object this one replaces. An other party is removed only when either object has a payer or receiver:
 * otherwise the bank never spoke of one, and another writer (a statement file) may have. Returns whether anything changed.
 */
export async function saveProviderRow(
  db: Queryable,
  writers: IdentityWriters,
  row: { provider: string; transactionId: string; budgetId: string; amount: number; raw: unknown; previousRaw?: unknown; holder: AccountIdentity | null },
): Promise<boolean> {
  const provider = PROVIDERS[row.provider];
  if (!provider) return false;
  const { transactionId, budgetId } = row;
  const next = provider.read(row.raw);
  const previous = row.previousRaw == null ? null : provider.read(row.previousRaw);
  const { own, other } = decideSides(next, row.amount, row.holder);
  let changed = await upsert(db, provider.transactions, transactionId, budgetId, {
    ...next.transaction,
    own_name: own?.holderName ?? null,
    own_document: own?.document ?? null,
    own_document_type: own?.documentType ?? null,
    own_bank_code: own?.bankCode ?? null,
    own_ispb: own?.ispb ?? null,
    own_branch: own?.branch ?? null,
    own_account_number: own?.accountNumber ?? null,
  });
  if (next.card) changed = (await upsert(db, provider.cards, transactionId, budgetId, next.card)) || changed;
  else if (previous?.card) {
    const gone = await db.query(`DELETE FROM ${provider.cards} WHERE transaction_id = $1`, [transactionId]);
    changed = gone.rowCount === 1 || changed;
  }
  if (other) changed = (await writers.saveOtherParty(db, budgetId, transactionId, other)) || changed;
  else if (next.payer ?? next.receiver ?? previous?.payer ?? previous?.receiver) {
    changed = (await writers.deleteOtherParty(db, budgetId, transactionId)) || changed;
  }
  return changed;
}

const documentOf = ({ document, documentType }: Pick<AccountIdentity, 'document' | 'documentType'>) => ({ document, documentType });
const NOTHING = { bankCode: null, ispb: null, branch: null, accountNumber: null };
const sameDocument = (a: Pick<AccountIdentity, 'document' | 'documentType'>, b: Pick<AccountIdentity, 'document' | 'documentType'>): boolean =>
  compareIdentity({ ...NOTHING, ...documentOf(a) }, { ...NOTHING, ...documentOf(b) }).fields.document === 'match';

/** The one value the rows agree on: a fully visible one over masked ones; null when they name more than one. */
function agreed(values: readonly (string | null)[]): string | null {
  const sent = [...new Set(values.filter((value) => value !== null))];
  const visible = sent.filter((value) => !value.includes(HIDDEN));
  const candidates = visible.length > 0 ? visible : sent;
  return candidates.length === 1 ? candidates[0]! : null;
}

/**
 * Who holds a bank account according to our own side of its rows, wherever those rows are now. The holder is the document
 * on more than half of them (a masked one counts for the full one it fits), money out included: a refund that repeats the
 * original parties shows the shop on our side, but only on money in. Null when no document stands out.
 */
async function identityFromRows(db: Queryable, { provider, budgetId, externalId }: BankAccountRef): Promise<AccountIdentity | null> {
  const tables = PROVIDERS[provider];
  if (!tables) return null;
  const { rows } = await db.query<AccountIdentity & { count: number; money_out: boolean }>(
    `SELECT p.own_name AS "holderName", p.own_document AS document, p.own_document_type AS "documentType", p.own_bank_code AS "bankCode",
            p.own_ispb AS ispb, p.own_branch AS branch, p.own_account_number AS "accountNumber",
            count(*)::int AS count, bool_or(${BANK_AMOUNT_SQL} < 0) AS money_out
       FROM ${tables.transactions} p
       JOIN connection_transactions cs ON cs.transaction_id = p.transaction_id
       JOIN transactions t ON t.id = p.transaction_id
      WHERE p.budget_id = $1 AND p.${tables.account} = $2 AND cs.provider = $3 AND NOT t.deleted AND p.own_document IS NOT NULL
      GROUP BY 1, 2, 3, 4, 5, 6, 7 ORDER BY count(*) DESC, 1, 2`,
    [budgetId, externalId, provider],
  );
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const candidates = rows
    .map((row) => ({ row, support: rows.filter((other) => sameDocument(row, other)) }))
    .map(({ row, support }) => ({ row, support, count: support.reduce((sum, other) => sum + other.count, 0) }))
    .filter(({ support, count }) => count * 2 > total && support.some((other) => other.money_out))
    .sort((a, b) => Number(a.row.document!.includes(HIDDEN)) - Number(b.row.document!.includes(HIDDEN)) || b.count - a.count);
  const holder = candidates[0];
  if (!holder) return null;
  const { support } = holder;
  return {
    ...documentOf(holder.row),
    bankCode: agreed(support.map((r) => r.bankCode)),
    ispb: agreed(support.map((r) => r.ispb)),
    branch: agreed(support.map((r) => r.branch)),
    accountNumber: agreed(support.map((r) => r.accountNumber)),
    // Banks spell a name several ways and it is only read by people: the most common spelling.
    holderName: support.find((r) => r.holderName !== null)?.holderName ?? null,
  };
}

/**
 * Who holds a bank account, for telling its rows' sides apart: the identity of the account linked to it, else what its rows
 * say. Null when neither names a document or an account number.
 */
export async function holderOf(db: Queryable, bank: BankAccountRef): Promise<AccountIdentity | null> {
  if (!PROVIDERS[bank.provider]) return null;
  const linked = (
    await db.query<AccountIdentity>(
      `SELECT i.document, i.document_type AS "documentType", i.bank_code AS "bankCode", i.ispb, i.branch, i.account_number AS "accountNumber",
              i.holder_name AS "holderName"
         FROM accounts a JOIN account_identities i ON i.account_id = a.id
        WHERE a.budget_id = $1 AND a.external_account_id = $2 AND NOT a.deleted ORDER BY a.id LIMIT 1`,
      [bank.budgetId, bank.externalId],
    )
  ).rows[0];
  if (linked?.document) return linked;
  const rows = await identityFromRows(db, bank);
  if (linked && rows) return { ...linked, ...documentOf(rows) };
  return rows ?? (linked?.accountNumber ? linked : null);
}

/**
 * Decide the rows of a bank account that have a payer or receiver on the other side but no other party, once its holder is
 * known (the first rows of an account are written before it is). Returns the rows written.
 */
export async function settleSides(db: Queryable, writers: IdentityWriters, bank: BankAccountRef): Promise<number> {
  const tables = PROVIDERS[bank.provider];
  const holder = tables ? await holderOf(db, bank) : null;
  if (!tables || !holder) return 0;
  const { rows } = await db.query<{ id: string; raw: unknown; amount: number }>(
    `SELECT s.id, s.raw, s.amount
       FROM (SELECT cs.transaction_id AS id, cs.raw_payload AS raw, ${BANK_AMOUNT_SQL} AS amount
               FROM ${tables.transactions} p
               JOIN connection_transactions cs ON cs.transaction_id = p.transaction_id
               JOIN transactions t ON t.id = p.transaction_id
              WHERE p.budget_id = $1 AND p.${tables.account} = $2 AND cs.provider = $3
                AND NOT EXISTS (SELECT 1 FROM transaction_other_parties o WHERE o.transaction_id = p.transaction_id)) s
      WHERE jsonb_typeof(s.raw->'paymentData'->(CASE WHEN s.amount >= 0 THEN 'payer' ELSE 'receiver' END)) = 'object'`,
    [bank.budgetId, bank.externalId, bank.provider],
  );
  let written = 0;
  for (const row of rows) {
    const saved = await saveProviderRow(db, writers, {
      provider: bank.provider,
      transactionId: row.id,
      budgetId: bank.budgetId,
      amount: Number(row.amount),
      raw: row.raw,
      holder,
    });
    if (saved) written += 1;
  }
  return written;
}

/** The account object's identity, with the document its rows show in full when the object hides digits of the same one. */
function withVisibleDocument(account: AccountIdentity, rows: AccountIdentity): AccountIdentity {
  if (!account.document?.includes(HIDDEN) || !rows.document || rows.document.includes(HIDDEN)) return account;
  return sameDocument(account, rows) ? { ...account, ...documentOf(rows) } : account;
}

/**
 * Record who holds the account linked to a bank account: what the account object says (`fromAccount`, when the provider gave
 * it) replaces what the bank said before; our own side of that bank account's rows only fills what is still empty.
 */
export async function saveAccountIdentity(
  db: Queryable,
  save: typeof import('../budget').ledger.saveBankAccountIdentity,
  accountId: string,
  bank: BankAccountRef,
  fromAccount?: AccountIdentity,
): Promise<boolean> {
  const fromRows = await identityFromRows(db, bank);
  let changed = false;
  if (fromAccount) changed = await save(db, bank.budgetId, accountId, fromRows ? withVisibleDocument(fromAccount, fromRows) : fromAccount);
  if (fromRows) changed = (await save(db, bank.budgetId, accountId, fromRows, { onlyMissing: true })) || changed;
  return changed;
}
