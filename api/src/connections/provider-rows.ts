/**
 * The typed copy of a provider's transaction object (epic budget-xqov): its own tables, the other party, and who holds the
 * account according to its rows. One entry per provider; a provider without one keeps only the JSON and the `synced_*`
 * columns. Everything is written on change only.
 */
import { compareIdentity, HIDDEN, normalizeHolderName, type AccountIdentity, type OtherParty } from '@shared/domain/bank-identity';
import { NO_BANK_FIELDS, type BankFields } from '@shared/domain/field-rule';
import type { KeptRecord, KeptSide } from '@shared/domain/typed-expression';

import type { Queryable } from '../core/db';
import { pluggyRow } from './adapters/pluggy/columns';
import { backfillDoneSql } from './backfill-record';
import { decideSides } from './parties';
import type { ProviderColumns, ProviderRow, SentSide } from './types';

interface ProviderTables {
  read(raw: unknown): ProviderRow;
  /** Table of `ProviderRow.transaction`, with the `own_*` columns. */
  transactions: string;
  /** Its column with the provider's id of the bank account the row came from. */
  account: string;
  /** Its column with the one before, of a row that took over a new id (`takeOverNewIds`). */
  formerAccount: string;
  /** Its columns the transfer matcher decides by: stored even when the rest of an object cannot be (`saveProviderRowsEach`). */
  matched: readonly string[];
  /** Table of `ProviderRow.card`. */
  cards: string;
  /** Its column with the last digits of the card. */
  cardNumber: string;
  /** Table of both sides of the payment as sent, one row per side (`role`). */
  parties: string;
}

const PROVIDERS: Readonly<Record<string, ProviderTables>> = {
  pluggy: {
    read: pluggyRow,
    transactions: 'pluggy_transactions',
    account: 'pluggy_account_id',
    formerAccount: 'pluggy_former_account_id',
    matched: ['category', 'operation_type', 'bank_time'],
    cards: 'pluggy_card_transactions',
    cardNumber: 'card_number',
    parties: 'pluggy_transaction_parties',
  },
};

/** Providers that have tables of their own. */
export const providersWithTables = (): string[] => Object.keys(PROVIDERS);
export const providerTables = (provider: string): Pick<ProviderTables, 'transactions' | 'account' | 'formerAccount'> | undefined => PROVIDERS[provider];

/** The budget-side writers (budget's ledger API, loaded by the caller: a static import would be a cycle). */
export interface IdentityWriters {
  saveOtherParties: typeof import('../budget').ledger.saveOtherParties;
  deleteOtherParties: typeof import('../budget').ledger.deleteOtherParties;
}

type Upsert = ProviderColumns & { transaction_id: string };

/**
 * Insert or update rows by `key` (each at most once), only those with a column that differs. Returns the transaction ids
 * written. Table and column names are this module's constants.
 */
async function upsert(db: Queryable, table: string, budgetId: string, rows: readonly Upsert[], key = ['transaction_id']): Promise<string[]> {
  if (rows.length === 0) return [];
  const names = Object.keys(rows[0]!).filter((name) => name !== 'transaction_id');
  const values = names.filter((name) => !key.includes(name));
  const list = (prefix: string, of = names) => of.map((name) => prefix + name).join(', ');
  const res = await db.query<{ transaction_id: string }>(
    `INSERT INTO ${table} AS x (transaction_id, budget_id, ${list('')})
     SELECT r.transaction_id, $2, ${list('r.')} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb) r
     ON CONFLICT (${key.join(', ')}) DO UPDATE SET ${values.map((name) => `${name} = EXCLUDED.${name}`).join(', ')}
     WHERE (${list('x.', values)}) IS DISTINCT FROM (${list('EXCLUDED.', values)})
     RETURNING x.transaction_id`,
    [JSON.stringify(rows), budgetId],
  );
  return res.rows.map((row) => row.transaction_id);
}

/** The amount the bank sent, over `connection_transactions cs` and `transactions t`; the user may have edited the row's own. */
const BANK_AMOUNT_SQL = 'COALESCE(cs.synced_amount, t.amount)';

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
  /** The object this one replaces had a readable payer or receiver, where `ProviderTables.parties` cannot say so yet (`sidesFromJson`). */
  hadSides?: boolean;
}

const ownColumns = (own: AccountIdentity | null) => ({
  own_name: own?.holderName ?? null,
  own_document: own?.document ?? null,
  own_document_type: own?.documentType ?? null,
  own_bank_code: own?.bankCode ?? null,
  own_ispb: own?.ispb ?? null,
  own_branch: own?.branch ?? null,
  own_account_number: own?.accountNumber ?? null,
});

const ROLES = ['payer', 'receiver'] as const;

/** One side of the payment as stored, what could be read next to what was sent; null when the bank said nothing about it. */
function partyColumns(side: AccountIdentity | null, sent: SentSide): StoredSide | null {
  const columns = {
    ...sent,
    document: side?.document ?? null,
    document_type: side?.documentType ?? null,
    bank_code: side?.bankCode ?? null,
    ispb: side?.ispb ?? null,
    branch: side?.branch ?? null,
    account_number: side?.accountNumber ?? null,
  };
  return Object.values(columns).some((value) => value !== null) ? columns : null;
}

/** Rows per statement: bounds its size, and how long the sync goes without a heartbeat. */
const WRITE_BATCH = 500;

/**
 * Write everything the provider's objects say about rows of one budget, each row at most once, in a few statements per batch.
 * `holder`: who holds the bank account they came from (`holderOf`), which decides the side that is ours. An other party is
 * removed only when this object or the one stored before it has a payer or receiver: otherwise the bank never spoke of one, and
 * another writer (a statement file) may have. Returns the ids of the rows where anything changed.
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
  const sides: Upsert[] = [];
  const parties: { transactionId: string; party: OtherParty }[] = [];
  const partiesGone: string[] = [];
  const ids = rows.map((row) => row.transactionId);
  const before = await db.query<{ transaction_id: string }>(
    `SELECT DISTINCT transaction_id FROM ${provider.parties}
      WHERE transaction_id = ANY($1::text[]) AND num_nonnulls(name, document, bank_code, ispb, branch, account_number) > 0`,
    [ids],
  );
  const hadSides = new Set([...before.rows.map((row) => row.transaction_id), ...rows.filter((row) => row.hadSides).map((row) => row.transactionId)]);
  for (const { transactionId, amount, raw } of rows) {
    const next = provider.read(raw);
    const { own, other } = decideSides(next, amount, to.holder);
    transactions.push({
      transaction_id: transactionId,
      ...next.transaction,
      ...ownColumns(own),
    });
    if (next.card) cards.push({ transaction_id: transactionId, ...next.card });
    for (const role of ROLES) {
      const side = partyColumns(next[role], next.sent[role]);
      if (side) sides.push({ transaction_id: transactionId, role, ...side });
    }
    if (other) parties.push({ transactionId, party: other });
    else if (next.payer ?? next.receiver ?? hadSides.has(transactionId)) partiesGone.push(transactionId);
  }
  const wrote = (ids: readonly string[]) => ids.forEach((id) => changed.add(id));
  wrote(await upsert(db, provider.transactions, to.budgetId, transactions));
  wrote(await upsert(db, provider.cards, to.budgetId, cards));
  wrote(await upsert(db, provider.parties, to.budgetId, sides, ['transaction_id', 'role']));
  // What an earlier object had and this one has not.
  const gone = await db.query<{ transaction_id: string }>(
    `WITH cards AS (DELETE FROM ${provider.cards} WHERE transaction_id = ANY($1::text[]) AND transaction_id <> ALL($2::text[]) RETURNING transaction_id),
          sides AS (DELETE FROM ${provider.parties} WHERE transaction_id = ANY($1::text[])
                       AND (transaction_id, role) NOT IN (SELECT * FROM unnest($3::text[], $4::text[])) RETURNING transaction_id)
     SELECT transaction_id FROM cards UNION SELECT transaction_id FROM sides`,
    [ids, cards.map((row) => row.transaction_id), sides.map((row) => row.transaction_id), sides.map((row) => row.role)],
  );
  wrote(gone.rows.map((row) => row.transaction_id));
  wrote(await writers.saveOtherParties(db, to.budgetId, parties));
  wrote(await writers.deleteOtherParties(db, to.budgetId, partiesGone));
  return changed;
}

/** `saveProviderRows` for one row, for tests that insert it by hand. Returns whether anything changed. */
export async function saveProviderRow(
  db: Queryable,
  writers: IdentityWriters,
  { provider, budgetId, holder, ...row }: { provider: string; budgetId: string; holder: AccountIdentity | null } & TypedRow,
): Promise<boolean> {
  return (await saveProviderRows(db, writers, { provider, budgetId, holder }, [row])).size > 0;
}

interface WriteHooks {
  onProgress?: () => void;
  /** `partly`: what the matcher reads was stored all the same. */
  onFailed: (transactionId: string, err: unknown, partly: boolean) => void;
}

/**
 * Write rows in batches. A batch that fails is written again row by row, so only the rows that cannot be stored are left out
 * (reported to `onFailed`), or stored with `least` when there is one. Needs an open transaction. `write` returns the ids it
 * changed; the sum of those is returned.
 */
async function writeEach<T>(
  db: Queryable,
  rows: readonly T[],
  idOf: (row: T) => string,
  write: (batch: readonly T[]) => Promise<Set<string>>,
  hooks: WriteHooks,
  least?: (row: T) => Promise<Set<string>>,
): Promise<number> {
  const inSavepoint = async (batch: readonly T[], write: (batch: readonly T[]) => Promise<Set<string>>): Promise<number> => {
    await db.query('SAVEPOINT typed_rows');
    try {
      return (await write(batch)).size;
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
      changed += await inSavepoint(batch, write);
    } catch {
      for (const row of batch) {
        try {
          changed += await inSavepoint([row], write);
        } catch (err) {
          let partly = false;
          if (least) {
            try {
              changed += await inSavepoint([row], () => least(row));
              partly = true;
            } catch {
              // Reported below with the first reason.
            }
          }
          hooks.onFailed(idOf(row), err, partly);
        }
      }
    }
  }
  return changed;
}

/** Only what the matcher decides by and the bank account the row came from, over what is stored of the row. */
async function saveMatchedColumns(db: Queryable, to: { provider: string; budgetId: string }, row: TypedRow): Promise<Set<string>> {
  const provider = PROVIDERS[to.provider];
  if (!provider) return new Set();
  const { transaction } = provider.read(row.raw);
  const columns = Object.fromEntries([...provider.matched, provider.account].map((name) => [name, transaction[name] ?? null]));
  return new Set(await upsert(db, provider.transactions, to.budgetId, [{ transaction_id: row.transactionId, ...columns }]));
}

/**
 * `saveProviderRows` for a whole pull, in batches (`writeEach`). A row the database refuses keeps at least its transfer hints:
 * without them the matcher would judge it as if the bank had said nothing. Returns how many rows changed.
 */
export const saveProviderRowsEach = (
  db: Queryable,
  writers: IdentityWriters,
  to: { provider: string; budgetId: string; holder: AccountIdentity | null },
  rows: readonly TypedRow[],
  hooks: WriteHooks,
): Promise<number> => writeEach(db, rows, (row) => row.transactionId, (batch) => saveProviderRows(db, writers, to, batch), hooks, (row) => saveMatchedColumns(db, to, row));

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
export async function identityFromRows(db: Queryable, { provider, budgetId, externalId }: BankAccountRef): Promise<AccountIdentity | null> {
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

const lastDigits = (numbers: readonly unknown[]): Set<string> =>
  new Set(numbers.flatMap((number) => /\d{4}$/.exec(String(number ?? '').trim())?.[0] ?? []));

/** The last four digits of the cards the stored rows of a bank account name, wherever those rows are now. */
export async function cardsFromRows(db: Queryable, { provider, budgetId, externalId }: BankAccountRef): Promise<Set<string>> {
  const tables = PROVIDERS[provider];
  if (!tables) return new Set();
  const { rows } = await db.query<{ number: string }>(
    `SELECT DISTINCT c.${tables.cardNumber} AS number FROM ${tables.transactions} p JOIN ${tables.cards} c ON c.transaction_id = p.transaction_id
      WHERE p.budget_id = $1 AND p.${tables.account} = $2 AND c.${tables.cardNumber} IS NOT NULL`,
    [budgetId, externalId],
  );
  return lastDigits(rows.map((row) => row.number));
}

/** `cardsFromRows` for the rows of a pull. */
export function cardsFromPull(provider: string, pulled: readonly Pick<TypedRow, 'raw'>[]): Set<string> {
  const tables = PROVIDERS[provider];
  return lastDigits(tables ? pulled.map(({ raw }) => tables.read(raw).card?.[tables.cardNumber]) : []);
}

/** `identityFromRows` for the rows of a pull. */
export function identityFromPull(provider: string, pulled: readonly Pick<TypedRow, 'amount' | 'raw'>[]): AccountIdentity | null {
  const tables = PROVIDERS[provider];
  if (!tables) return null;
  // Equal ones together, as identityFromRows reads them: holderAmong compares each with every other.
  const groups = new Map<string, OwnIdentity>();
  for (const { raw, amount } of pulled) {
    const { own } = decideSides(tables.read(raw), amount, null);
    if (!own?.document) continue;
    const key = JSON.stringify(own);
    const group = groups.get(key) ?? { ...own, count: 0, money_out: false };
    groups.set(key, { ...group, count: group.count + 1, money_out: group.money_out || amount < 0 });
  }
  return holderAmong([...groups.values()].sort((a, b) => b.count - a.count));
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
  const rows = identityFromPull(bank.provider, pulled);
  const account = fromAccount?.accountNumber ? fromAccount : stored;
  return account && rows ? { ...account, ...documentOf(rows) } : (rows ?? account);
}

/** A stored side under the names of the provider's object, as old expressions ask for it. */
export const keptSide = (side: StoredSide | null): KeptSide | null =>
  side && {
    name: side.name,
    documentNumber: { value: side.sent_document },
    branchNumber: side.sent_branch,
    accountNumber: side.sent_account_number,
    routingNumber: side.sent_bank_code,
    routingNumberISPB: side.sent_ispb,
  };

/** What rules match on a provider's object before it is stored: the fields, and what the typed tables will keep of it (stored rows: budget/store/bank-fields.ts). */
export function providerBankFields(
  provider: string,
  raw: unknown,
  text: string,
  amount: number,
  holder: AccountIdentity | null,
): { bank_fields: BankFields; kept: KeptRecord | null } {
  const from: BankFields = { ...NO_BANK_FIELDS, source: 'bank' };
  const tables = PROVIDERS[provider];
  if (!tables) return { bank_fields: from, kept: null };
  const row = tables.read(raw);
  const { own, other } = decideSides(row, amount, holder);
  const column = (name: string) => (row.transaction[name] ?? null) as string | null;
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
  const side = (role: (typeof ROLES)[number]) => keptSide(partyColumns(row[role], row.sent[role]));
  const kept: KeptRecord = {
    description: text.trim() || null,
    category: fields.category,
    operationType: fields.operation_type,
    paymentData: { paymentMethod: fields.payment_method, payer: side('payer'), receiver: side('receiver') },
    merchant: { name: fields.merchant_name, cnpj: fields.merchant_document },
    counterparty: null,
  };
  return { bank_fields: fields, kept };
}

/**
 * Decide the rows of a bank account that have a payer or receiver on the other side but no other party, once its holder is
 * known (the first rows of an account are written before it is). Returns the rows written.
 */
export async function settleSides(
  db: Queryable,
  writers: IdentityWriters,
  bank: BankAccountRef,
  hooks: WriteHooks,
): Promise<number> {
  const tables = PROVIDERS[bank.provider];
  const holder = tables ? await holderOf(db, bank) : null;
  if (!tables || !holder) return 0;
  const { rows: stored } = await db.query<{ id: string; amount: number; payer: StoredSide | null; receiver: StoredSide | null }>(
    `SELECT s.id, s.amount::float8 AS amount, to_jsonb(payer) AS payer, to_jsonb(receiver) AS receiver
       FROM (SELECT cs.transaction_id AS id, ${BANK_AMOUNT_SQL} AS amount
               FROM ${tables.transactions} p
               JOIN connection_transactions cs ON cs.transaction_id = p.transaction_id
               JOIN transactions t ON t.id = p.transaction_id
              WHERE p.budget_id = $1 AND p.${tables.account} = $2 AND cs.provider = $3
                AND NOT EXISTS (SELECT 1 FROM transaction_other_parties o WHERE o.transaction_id = p.transaction_id)) s
       LEFT JOIN ${tables.parties} payer ON payer.transaction_id = s.id AND payer.role = 'payer'
       LEFT JOIN ${tables.parties} receiver ON receiver.transaction_id = s.id AND receiver.role = 'receiver'
      WHERE CASE WHEN s.amount >= 0 THEN payer.transaction_id ELSE receiver.transaction_id END IS NOT NULL OR NOT ${backfillDoneSql('$1::text')}`,
    [bank.budgetId, bank.externalId, bank.provider],
  );
  const json = await sidesFromJson(db, bank.budgetId, stored.map((row) => row.id));
  const rows = stored.map((row) => ({ ...row, ...json.get(row.id) })).filter((row) => storedSide(row.amount >= 0 ? row.payer : row.receiver) !== null);
  return writeEach(db, rows, (row) => row.id, (batch) => saveSides(db, writers, tables, bank.budgetId, holder, batch), hooks);
}

/** A row of `ProviderTables.parties`. */
export interface StoredSide extends SentSide {
  document: string | null;
  document_type: AccountIdentity['documentType'];
  bank_code: string | null;
  ispb: string | null;
  branch: string | null;
  account_number: string | null;
}

/**
 * Both sides of the payment, read from the JSON, of the rows among `ids` that name one: only until the backfill has finished for the
 * budget, then none (and the JSON is not read). Rows with stored sides too: a column added later is still empty there. The one
 * fallback to the JSON: `settleSides`, the sync,
 * `listBankRecords` and the Categorize queue use it. It goes with the JSON (budget-wsl8).
 */
export async function sidesFromJson(
  db: Queryable,
  budgetId: string,
  ids: readonly string[],
): Promise<Map<string, { payer: StoredSide | null; receiver: StoredSide | null }>> {
  const sides = new Map<string, { payer: StoredSide | null; receiver: StoredSide | null }>();
  if (ids.length === 0) return sides;
  for (const [name, provider] of Object.entries(PROVIDERS)) {
    const { rows } = await db.query<{ id: string; raw: unknown }>(
      `SELECT cs.transaction_id AS id, cs.raw_payload AS raw
         FROM connection_transactions cs
        WHERE cs.budget_id = $1 AND cs.transaction_id = ANY($2::text[]) AND cs.provider = $3 AND NOT ${backfillDoneSql('$1::text')}`,
      [budgetId, ids, name],
    );
    for (const { id, raw } of rows) {
      const { payer, receiver, sent } = provider.read(raw);
      const stored = { payer: partyColumns(payer, sent.payer), receiver: partyColumns(receiver, sent.receiver) };
      if (stored.payer ?? stored.receiver) sides.set(id, stored);
    }
  }
  return sides;
}

/** What a stored side says; null when nothing of what was sent could be read. */
export function storedSide(side: StoredSide | null): AccountIdentity | null {
  if (side === null) return null;
  const identity: AccountIdentity = {
    document: side.document,
    documentType: side.document_type,
    bankCode: side.bank_code,
    ispb: side.ispb,
    branch: side.branch,
    accountNumber: side.account_number,
    holderName: normalizeHolderName(side.name),
  };
  return Object.values(identity).some((value) => value !== null) ? identity : null;
}

/** Decide stored rows again, from both sides as sent, and write what that gives. Returns the ids where anything changed. */
async function saveSides(
  db: Queryable,
  writers: IdentityWriters,
  tables: ProviderTables,
  budgetId: string,
  holder: AccountIdentity,
  rows: readonly { id: string; amount: number; payer: StoredSide | null; receiver: StoredSide | null }[],
): Promise<Set<string>> {
  const decided = rows.map((row) => ({ id: row.id, ...decideSides({ payer: storedSide(row.payer), receiver: storedSide(row.receiver) }, row.amount, holder) }));
  const names = Object.keys(ownColumns(null));
  const list = (prefix: string) => names.map((name) => prefix + name).join(', ');
  const own = await db.query<{ transaction_id: string }>(
    `UPDATE ${tables.transactions} p SET ${names.map((name) => `${name} = r.${name}`).join(', ')}
       FROM jsonb_populate_recordset(NULL::${tables.transactions}, $1::jsonb) r
      WHERE p.transaction_id = r.transaction_id AND (${list('p.')}) IS DISTINCT FROM (${list('r.')})
      RETURNING p.transaction_id`,
    [JSON.stringify(decided.map((row) => ({ transaction_id: row.id, ...ownColumns(row.own) })))],
  );
  const parties = decided.flatMap((row) => (row.other ? [{ transactionId: row.id, party: row.other }] : []));
  return new Set([...own.rows.map((row) => row.transaction_id), ...(await writers.saveOtherParties(db, budgetId, parties))]);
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
