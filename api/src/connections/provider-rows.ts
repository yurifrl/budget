/**
 * The typed copy of a provider's transaction object (epic budget-xqov): its own tables, the other party, and who holds the
 * account according to its rows. One entry per provider; a provider without one keeps only the JSON and the `synced_*`
 * columns. Everything is written on change only.
 */
import { compareIdentity, type AccountIdentity } from '@shared/domain/bank-identity';

import type { Queryable } from '../core/db';
import { pluggyRow } from './adapters/pluggy/columns';
import type { ProviderColumns, ProviderRow } from './types';

interface ProviderTables {
  read(raw: unknown, amount: number): ProviderRow;
  /** Table of `ProviderRow.transaction`, with the `own_*` columns. */
  transactions: string;
  /** Table of `ProviderRow.card`. */
  cards: string;
}

const PROVIDERS: Readonly<Record<string, ProviderTables>> = {
  pluggy: { read: pluggyRow, transactions: 'pluggy_transactions', cards: 'pluggy_card_transactions' },
};

/** Providers that have tables of their own. */
export const providersWithTables = (): string[] => Object.keys(PROVIDERS);
export const providerTables = (provider: string): Pick<ProviderTables, 'transactions' | 'cards'> | undefined => PROVIDERS[provider];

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

/**
 * Write everything the provider's object says about one imported row; its `connection_transactions` row must exist.
 * `previousRaw`: the object this one replaces. What only that one had is removed; without it nothing is, because another
 * writer (a statement file) may have given the row its other party. Returns whether anything changed.
 */
export async function saveProviderRow(
  db: Queryable,
  writers: IdentityWriters,
  row: { provider: string; transactionId: string; budgetId: string; amount: number; raw: unknown; previousRaw?: unknown },
): Promise<boolean> {
  const provider = PROVIDERS[row.provider];
  if (!provider) return false;
  const { transactionId, budgetId } = row;
  const next = provider.read(row.raw, row.amount);
  const previous = row.previousRaw == null ? null : provider.read(row.previousRaw, row.amount);
  let changed = await upsert(db, provider.transactions, transactionId, budgetId, next.transaction);
  if (next.card) changed = (await upsert(db, provider.cards, transactionId, budgetId, next.card)) || changed;
  else if (previous?.card) {
    const gone = await db.query(`DELETE FROM ${provider.cards} WHERE transaction_id = $1`, [transactionId]);
    changed = gone.rowCount === 1 || changed;
  }
  if (next.otherParty) changed = (await writers.saveOtherParty(db, budgetId, transactionId, next.otherParty)) || changed;
  else if (previous?.otherParty) changed = (await writers.deleteOtherParty(db, budgetId, transactionId)) || changed;
  return changed;
}

/** The one value the rows agree on: a fully visible one over masked ones; null when they name more than one. */
function agreed(values: readonly (string | null)[]): string | null {
  const sent = [...new Set(values.filter((value) => value !== null))];
  const visible = sent.filter((value) => !value.includes('*'));
  const candidates = visible.length > 0 ? visible : sent;
  return candidates.length === 1 ? candidates[0]! : null;
}

/** Who holds an account according to our own side of its transactions; a field the rows disagree on is null. */
async function identityFromRows(db: Queryable, provider: string, accountId: string): Promise<AccountIdentity | null> {
  const tables = PROVIDERS[provider];
  if (!tables) return null;
  const { rows } = await db.query<{
    own_name: string | null;
    own_document: string | null;
    own_document_type: 'cpf' | 'cnpj' | null;
    own_bank_code: string | null;
    own_ispb: string | null;
    own_branch: string | null;
    own_account_number: string | null;
  }>(
    `SELECT p.own_name, p.own_document, p.own_document_type, p.own_bank_code, p.own_ispb, p.own_branch, p.own_account_number
       FROM ${tables.transactions} p JOIN transactions t ON t.id = p.transaction_id
      WHERE t.account_id = $1 AND NOT t.deleted
        AND coalesce(p.own_name, p.own_document, p.own_bank_code, p.own_ispb, p.own_branch, p.own_account_number) IS NOT NULL
      GROUP BY 1, 2, 3, 4, 5, 6, 7 ORDER BY count(*) DESC, p.own_name`,
    [accountId],
  );
  if (rows.length === 0) return null;
  const document = agreed(rows.map((r) => r.own_document));
  const bankCode = agreed(rows.map((r) => r.own_bank_code));
  const ispb = agreed(rows.map((r) => r.own_ispb));
  return {
    document,
    documentType: rows.find((r) => r.own_document === document)?.own_document_type ?? null,
    bankCode,
    ispb,
    branch: agreed(rows.map((r) => r.own_branch)),
    accountNumber: agreed(rows.map((r) => r.own_account_number)),
    // Banks spell a name several ways and it is only read by people: the most common spelling.
    holderName: rows.find((r) => r.own_name !== null)?.own_name ?? null,
  };
}

/** The account object's identity, with the document its rows show in full when the object hides digits of the same one. */
function withVisibleDocument(account: AccountIdentity, rows: AccountIdentity): AccountIdentity {
  if (!account.document?.includes('*') || !rows.document || rows.document.includes('*')) return account;
  const same = compareIdentity({ ...NOTHING, ...documentOf(account) }, { ...NOTHING, ...documentOf(rows) }).fields.document === 'match';
  return same ? { ...account, ...documentOf(rows) } : account;
}
const NOTHING = { bankCode: null, ispb: null, branch: null, accountNumber: null };
const documentOf = ({ document, documentType }: AccountIdentity) => ({ document, documentType });

/**
 * Record who holds a linked account: what the account object says (`fromAccount`, when the provider gave it) replaces what
 * the bank said before; our own side of the account's rows only fills what is still empty.
 */
export async function saveAccountIdentity(
  db: Queryable,
  save: typeof import('../budget').ledger.saveBankAccountIdentity,
  account: { id: string; budgetId: string; provider: string },
  fromAccount?: AccountIdentity,
): Promise<boolean> {
  const fromRows = await identityFromRows(db, account.provider, account.id);
  let changed = false;
  if (fromAccount) changed = await save(db, account.budgetId, account.id, fromRows ? withVisibleDocument(fromAccount, fromRows) : fromAccount);
  if (fromRows) changed = (await save(db, account.budgetId, account.id, fromRows, { onlyMissing: true })) || changed;
  return changed;
}
