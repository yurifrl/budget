/**
 * The typed copy of a provider's transaction object (epic budget-xqov): its own tables, the other party, and who holds the
 * account according to its rows. One entry per provider; a provider without one keeps only the JSON and the `synced_*`
 * columns. Everything is written on change only.
 */
import { compareIdentity, HIDDEN, type AccountIdentity, type OtherParty } from '@shared/domain/bank-identity';
import { NO_BANK_FIELDS, type BankFields, type OwnSide } from '@shared/domain/field-rule';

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
  saveOtherParties: typeof import('../budget').ledger.saveOtherParties;
  deleteOtherParties: typeof import('../budget').ledger.deleteOtherParties;
}

type Upsert = ProviderColumns & { transaction_id: string };

/**
 * Insert or update rows by transaction id (each at most once), only those with a column that differs. Returns the ids
 * written. Table and column names are this module's constants.
 */
async function upsert(db: Queryable, table: string, budgetId: string, rows: readonly Upsert[]): Promise<string[]> {
  if (rows.length === 0) return [];
  const names = Object.keys(rows[0]!).filter((name) => name !== 'transaction_id');
  const list = (prefix: string) => names.map((name) => prefix + name).join(', ');
  const res = await db.query<{ transaction_id: string }>(
    `INSERT INTO ${table} AS x (transaction_id, budget_id, ${list('')})
     SELECT r.transaction_id, $2, ${list('r.')} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb) r
     ON CONFLICT (transaction_id) DO UPDATE SET ${names.map((name) => `${name} = EXCLUDED.${name}`).join(', ')}
     WHERE (${list('x.')}) IS DISTINCT FROM (${list('EXCLUDED.')})
     RETURNING x.transaction_id`,
    [JSON.stringify(rows), budgetId],
  );
  return res.rows.map((row) => row.transaction_id);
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

/** One imported row to write the typed copy of; its `connection_transactions` row must exist. */
export interface TypedRow {
  transactionId: string;
  /** The amount the bank sent, milliunits. */
  amount: number;
  raw: unknown;
  /** The object this one replaces. */
  previousRaw?: unknown;
}

/** Rows per statement: bounds its size, and how long the sync goes without a heartbeat. */
const WRITE_BATCH = 500;

/**
 * Write everything the provider's objects say about rows of one budget, each row at most once, in a few statements per batch.
 * `holder`: who holds the bank account they came from (`holderOf`), which decides the side that is ours. An other party is
 * removed only when either object has a payer or receiver: otherwise the bank never spoke of one, and another writer (a
 * statement file) may have. Returns the ids of the rows where anything changed.
 */
async function saveProviderRows(
  db: Queryable,
  writers: IdentityWriters,
  to: { provider: string; budgetId: string; holder: AccountIdentity | null },
  rows: readonly TypedRow[],
): Promise<Set<string>> {
  const changed = new Set<string>();
  const provider = PROVIDERS[to.provider];
  if (!provider) return changed;
  const transactions: Upsert[] = [];
  const cards: Upsert[] = [];
  const cardsGone: string[] = [];
  const parties: { transactionId: string; party: OtherParty }[] = [];
  const partiesGone: string[] = [];
  for (const { transactionId, amount, raw, previousRaw } of rows) {
    const next = provider.read(raw);
    const previous = previousRaw == null ? null : provider.read(previousRaw);
    const { own, other } = decideSides(next, amount, to.holder);
    transactions.push({
      transaction_id: transactionId,
      ...next.transaction,
      own_name: own?.holderName ?? null,
      own_document: own?.document ?? null,
      own_document_type: own?.documentType ?? null,
      own_bank_code: own?.bankCode ?? null,
      own_ispb: own?.ispb ?? null,
      own_branch: own?.branch ?? null,
      own_account_number: own?.accountNumber ?? null,
    });
    if (next.card) cards.push({ transaction_id: transactionId, ...next.card });
    else if (previous?.card) cardsGone.push(transactionId);
    if (other) parties.push({ transactionId, party: other });
    else if (next.payer ?? next.receiver ?? previous?.payer ?? previous?.receiver) partiesGone.push(transactionId);
  }
  const wrote = (ids: readonly string[]) => ids.forEach((id) => changed.add(id));
  wrote(await upsert(db, provider.transactions, to.budgetId, transactions));
  wrote(await upsert(db, provider.cards, to.budgetId, cards));
  if (cardsGone.length > 0) {
    const gone = await db.query<{ transaction_id: string }>(`DELETE FROM ${provider.cards} WHERE transaction_id = ANY($1::text[]) RETURNING transaction_id`, [cardsGone]);
    wrote(gone.rows.map((row) => row.transaction_id));
  }
  wrote(await writers.saveOtherParties(db, to.budgetId, parties));
  wrote(await writers.deleteOtherParties(db, to.budgetId, partiesGone));
  return changed;
}

/** `saveProviderRows` for one row. Returns whether anything changed. */
export async function saveProviderRow(
  db: Queryable,
  writers: IdentityWriters,
  { provider, budgetId, holder, ...row }: { provider: string; budgetId: string; holder: AccountIdentity | null } & TypedRow,
): Promise<boolean> {
  return (await saveProviderRows(db, writers, { provider, budgetId, holder }, [row])).size > 0;
}

/**
 * `saveProviderRows` for a whole pull. A batch that fails is written again row by row, so only the rows that cannot be stored
 * are left out (reported to `onFailed`). Needs an open transaction. Returns how many rows changed.
 */
export async function saveProviderRowsEach(
  db: Queryable,
  writers: IdentityWriters,
  to: { provider: string; budgetId: string; holder: AccountIdentity | null },
  rows: readonly TypedRow[],
  hooks: { onProgress?: () => void; onFailed: (transactionId: string, err: unknown) => void },
): Promise<number> {
  const inSavepoint = async (batch: readonly TypedRow[]): Promise<number> => {
    await db.query('SAVEPOINT typed_rows');
    try {
      return (await saveProviderRows(db, writers, to, batch)).size;
    } catch (err) {
      await db.query('ROLLBACK TO SAVEPOINT typed_rows');
      throw err;
    } finally {
      await db.query('RELEASE SAVEPOINT typed_rows');
    }
  };
  let changed = 0;
  for (let start = 0; start < rows.length; start += WRITE_BATCH) {
    hooks.onProgress?.();
    const batch = rows.slice(start, start + WRITE_BATCH);
    try {
      changed += await inSavepoint(batch);
    } catch {
      for (const row of batch) {
        try {
          changed += await inSavepoint([row]);
        } catch (err) {
          hooks.onFailed(row.transactionId, err);
        }
      }
    }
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

/** Our own side as `count` rows of a bank account show it. */
type OwnIdentity = AccountIdentity & { count: number; money_out: boolean };

/** Who holds a bank account according to our own side of its stored rows, wherever those rows are now. */
async function identityFromRows(db: Queryable, { provider, budgetId, externalId }: BankAccountRef): Promise<AccountIdentity | null> {
  const tables = PROVIDERS[provider];
  if (!tables) return null;
  const { rows } = await db.query<OwnIdentity>(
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
  return holderAmong(rows);
}

/**
 * The holder is the document on more than half of the rows (a masked one counts for the full one it fits), money out
 * included: a refund that repeats the original parties shows the shop on our side, but only on money in. Null when no
 * document stands out.
 */
function holderAmong(rows: readonly OwnIdentity[]): AccountIdentity | null {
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
 * `holderOf` for the rows of a pull that are not stored yet: when the stored rows and identity do not name a document, the
 * account object the provider just sent and the pulled rows themselves do, as they will once stored. A field rule on the other
 * party then works on the first rows of an account too.
 */
export async function holderOfPull(
  db: Queryable,
  bank: BankAccountRef,
  fromAccount: AccountIdentity | undefined,
  pulled: readonly Pick<TypedRow, 'amount' | 'raw'>[],
): Promise<AccountIdentity | null> {
  const provider = PROVIDERS[bank.provider];
  if (!provider) return null;
  const stored = await holderOf(db, bank);
  if (stored?.document) return stored;
  if (fromAccount?.document) return fromAccount;
  const rows = holderAmong(
    pulled.flatMap(({ raw, amount }) => {
      const { own } = decideSides(provider.read(raw), amount, null);
      return own?.document ? [{ ...own, count: 1, money_out: amount < 0 }] : [];
    }),
  );
  const account = fromAccount?.accountNumber ? fromAccount : stored;
  return account && rows ? { ...account, ...documentOf(rows) } : (rows ?? account);
}

/** What field rules match on a provider's object, and our own side of it, before it is stored (stored rows: budget/store/bank-fields.ts). */
export function providerBankFields(provider: string, raw: unknown, amount: number, holder: AccountIdentity | null): { bank_fields: BankFields; own_side: OwnSide | null } {
  const from: BankFields = { ...NO_BANK_FIELDS, source: 'bank' };
  const tables = PROVIDERS[provider];
  if (!tables) return { bank_fields: from, own_side: null };
  const row = tables.read(raw);
  const { own, other } = decideSides(row, amount, holder);
  const column = (name: string) => (row.transaction[name] ?? null) as string | null;
  const role = other ? (other.direction === 'payer' ? 'receiver' : 'payer') : amount >= 0 ? 'receiver' : 'payer';
  const ownSide: OwnSide = {
    direction: role,
    name: own?.holderName ?? null,
    document: own?.document ?? null,
    document_type: own?.documentType ?? null,
    bank_code: own?.bankCode ?? null,
    ispb: own?.ispb ?? null,
    branch: own?.branch ?? null,
    account_number: own?.accountNumber ?? null,
  };
  const fields: BankFields = {
    ...from,
    direction: other?.direction ?? null,
    name: other?.name ?? null,
    document: other?.document ?? null,
    document_type: other?.documentType ?? null,
    bank_code: other?.bankCode ?? null,
    ispb: other?.ispb ?? null,
    branch: other?.branch ?? null,
    account_number: other?.accountNumber ?? null,
    category: column('category'),
    operation_type: column('operation_type'),
    payment_method: column('payment_method'),
    merchant_document: column('merchant_cnpj'),
    merchant_name: column('merchant_name'),
    own_document: own?.document ?? null,
  };
  return { bank_fields: fields, own_side: ownSide };
}

/**
 * Decide the rows of a bank account that have a payer or receiver on the other side but no other party, once its holder is
 * known (the first rows of an account are written before it is). Returns the rows written.
 */
export async function settleSides(
  db: Queryable,
  writers: IdentityWriters,
  bank: BankAccountRef,
  hooks: Parameters<typeof saveProviderRowsEach>[4],
): Promise<number> {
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
  return saveProviderRowsEach(
    db,
    writers,
    { provider: bank.provider, budgetId: bank.budgetId, holder },
    rows.map((row) => ({ transactionId: row.id, amount: Number(row.amount), raw: row.raw })),
    hooks,
  );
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
