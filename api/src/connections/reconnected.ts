/**
 * A bank connected again gives its accounts and transactions new ids (budget-8c23). The rows the budget has from the old ids are
 * the same payments: each takes over its new id, wherever the person moved it and whatever they changed, instead of being
 * imported a second time. The sync asks this before it writes a pull.
 */
import { compareIdentity, type AccountIdentity } from '@shared/domain/bank-identity';

import type { Queryable } from '../core/db';
import type { ledger as BudgetLedger } from '../budget';
import { cardsFromPull, cardsFromRows, identityFromPull, identityFromRows, providerTables } from './provider-rows';
import type { AggregatedTransaction } from './types';

/** What the bank said about one payment, whatever the person did with the row since. */
export interface BankSaid {
  id: string;
  /** `YYYY-MM-DD`. */
  date: string;
  /** Signed milliunits. */
  amount: number;
  text: string;
}
export interface OldRow extends BankSaid {
  deleted: boolean;
}

/** Different amounts, and different days, among the payments both sides have with equal text, before any row is taken over. */
const ENOUGH_ALIKE = 3;

/** What the bank says of whose account it is: who holds it, and the last digits of its cards. */
export interface AccountMarks {
  holder: AccountIdentity | null;
  cards: ReadonlySet<string>;
}

/**
 * Are these certainly two bank accounts? By another account number, bank, branch or holder, or by cards that all have other
 * digits. What one of them lacks is no difference. Equal marks prove nothing: a savings account can have the number of the
 * checking one, and the provider's account type is not stored.
 */
export function areTwoAccounts(a: AccountMarks, b: AccountMarks): boolean {
  if (a.cards.size > 0 && b.cards.size > 0 && ![...a.cards].some((digits) => b.cards.has(digits))) return true;
  if (!a.holder || !b.holder) return false;
  const { document, ...where } = compareIdentity(a.holder, b.holder).fields;
  if (Object.values(where).includes('conflict')) return true;
  // The rows of a joint account may name either holder.
  return document === 'conflict' && where.accountNumber !== 'match';
}

const groupBy = <T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> => {
  const groups = new Map<string, T[]>();
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) ?? []), row]);
  return groups;
};
const dayAndAmount = (row: BankSaid): string => `${row.date} ${row.amount}`;

/**
 * Which new row is which old one. `old`: the rows of ONE former bank account. `stored`: the rows the new
 * account has already; those `taken` over from this former one speak for both sides.
 *  - Nothing is paired unless, for the days both know, more than half of the payments of EACH side are on the other side too,
 *    and those with equal text have three different amounts on three different days. Another bank account linked to the same
 *    budget account can share a monthly fee, a daily yield of 0.01, pocket money, or the three charges of a bill day. Rows
 *    taken over before are evidence like any other and no proof: one wrong match must not bring all the others.
 *  - Equal day, amount and text: one old for one new, those not deleted first.
 *  - Another text: only when one old and one new are left of that day and amount.
 * `doubtful`: new rows left alone although an old one of the same day and amount is still there. `mostlyThere`: more than half of
 * the old rows are among the new ones, by day and amount.
 */
export function pairReconnected(
  fresh: readonly BankSaid[],
  old: readonly OldRow[],
  stored: readonly (OldRow & { taken: boolean })[] = [],
): { pairs: Map<string, string>; doubtful: string[]; mostlyThere: boolean } {
  const pairs = new Map<string, string>();
  const doubtful: string[] = [];
  const allOld = [...old, ...stored.filter((row) => row.taken)];
  const allFresh = [...fresh, ...stored];
  const live = (rows: readonly OldRow[]) => rows.filter((row) => !row.deleted);

  const within = <T extends BankSaid>(rows: readonly T[], others: readonly BankSaid[]): T[] => {
    const days = others.map((row) => row.date).sort();
    return rows.filter((row) => row.date >= days[0]! && row.date <= days.at(-1)!);
  };
  const known = within(allOld, allFresh);
  const allOldGroups = groupBy(allOld, dayAndAmount);
  let [alike, liveAlike] = [0, 0];
  const amounts = new Set<number>();
  const daysAlike = new Set<string>();
  for (const [key, rows] of groupBy(allFresh, dayAndAmount)) {
    const there = allOldGroups.get(key) ?? [];
    alike += Math.min(rows.length, there.length);
    liveAlike += Math.min(rows.length, live(there).length);
    if (rows.some((row) => there.some((other) => other.text === row.text))) {
      amounts.add(rows[0]!.amount);
      daysAlike.add(rows[0]!.date);
    }
  }
  // Pending copies the bank withdrew are deleted rows it no longer sends; a person may have deleted most of the others.
  const mostlyThere = alike * 2 > known.length || liveAlike * 2 > live(known).length;
  const same = mostlyThere && alike * 2 > within(allFresh, allOld).length && Math.min(amounts.size, daysAlike.size) >= ENOUGH_ALIKE;

  const oldGroups = groupBy(old, dayAndAmount);
  for (const [key, rows] of groupBy(fresh, dayAndAmount)) {
    let there = oldGroups.get(key) ?? [];
    let left = [...rows];
    if (same) {
      const byText = groupBy([...live(there), ...there.filter((row) => row.deleted)], (row) => row.text);
      left = left.filter((row) => {
        const match = byText.get(row.text)?.shift();
        if (match) pairs.set(row.id, match.id);
        return !match;
      });
      there = [...byText.values()].flat();
      const candidates = live(there).length > 0 ? live(there) : there;
      if (left.length === 1 && candidates.length === 1) {
        pairs.set(left[0]!.id, candidates[0]!.id);
        continue;
      }
    }
    if (there.length > 0) doubtful.push(...left.map((row) => row.id));
  }
  return { pairs, doubtful, mostlyThere };
}

/**
 * Give the budget's rows of a former bank account of `account` their new ids. A former one is linked to no account of
 * this budget, and no account of this budget has more of its rows than `account` has: with a new budget account for the new
 * connection, the old rows are the old account's and stay there; its new ones are counted as `doubtful`. Which rows were taken
 * over is kept with them: they are evidence for what is left of the same former account, wherever that is now.
 * `account.identity`: what the provider's account object says now, not what is saved of the account, which the person may have
 * entered for the bank account linked before.
 */
export async function takeOverNewIds(
  db: Queryable,
  ledger: typeof BudgetLedger,
  account: { id: string; budgetId: string; provider: string; externalId: string; identity?: AccountIdentity },
  pull: readonly AggregatedTransaction[],
): Promise<{ taken: number; doubtful: number }> {
  const tables = providerTables(account.provider);
  if (!tables) return { taken: 0, doubtful: 0 };
  const { rows: imported } = await db.query<{ id: string }>(
    'SELECT external_transaction_id AS id FROM public.connection_transactions WHERE budget_id = $1 AND provider = $2 AND external_transaction_id = ANY($3::text[])',
    [account.budgetId, account.provider, pull.map((txn) => txn.externalId)],
  );
  const fresh = new Map<string, BankSaid>(
    pull.map((txn) => [txn.externalId, { id: txn.externalId, date: txn.date.slice(0, 10), amount: txn.amount, text: txn.description.trim() }]),
  );
  for (const { id } of imported) fresh.delete(id);
  if (fresh.size === 0) return { taken: 0, doubtful: 0 };

  const { rows: former } = await db.query<{ external_id: string; ours: boolean }>(
    `SELECT external_id, COALESCE(max(n) FILTER (WHERE account_id = $3) = max(n), false) AS ours FROM (
       SELECT p.${tables.account} AS external_id, t.account_id, count(*) AS n, max(s.raw_received_at) AS last
         FROM public.${tables.transactions} p
         JOIN public.connection_transactions s ON s.transaction_id = p.transaction_id AND s.provider = $2
         JOIN public.transactions t ON t.id = p.transaction_id
        WHERE p.budget_id = $1 AND NOT EXISTS (SELECT 1 FROM public.accounts o WHERE o.budget_id = $1 AND o.external_account_id = p.${tables.account} AND NOT o.deleted)
        GROUP BY 1, 2) held
      GROUP BY external_id
      ORDER BY ours DESC, max(last) DESC NULLS LAST, external_id`,
    [account.budgetId, account.provider, account.id],
  );

  if (former.length === 0) return { taken: 0, doubtful: 0 };

  const rowsOf = async <T>(externalId: string, more: string): Promise<(OldRow & T)[]> =>
    (
      await db.query<OldRow & T>(
        `SELECT t.id, s.synced_date::text AS date, s.synced_amount::float8 AS amount, btrim(COALESCE(s.bank_text, t.import_payee_name, '')) AS text, t.deleted ${more}
           FROM public.${tables.transactions} p
           JOIN public.connection_transactions s ON s.transaction_id = p.transaction_id AND s.provider = $2
           JOIN public.transactions t ON t.id = p.transaction_id
          WHERE p.budget_id = $1 AND p.${tables.account} = $3 AND s.synced_date IS NOT NULL AND s.synced_amount IS NOT NULL
            AND s.external_transaction_id <> ALL($4::text[])
          ORDER BY s.synced_date, t.id`,
        [account.budgetId, account.provider, externalId, externalId === account.externalId ? [] : pull.map((txn) => txn.externalId)],
      )
    ).rows;
  // Not one that was imported and is gone: the bank may have withdrawn it.
  const stored = (await rowsOf<{ former: string | null }>(account.externalId, `, p.${tables.formerAccount} AS former`)).filter((row) => !row.deleted || row.former !== null);
  const cards = cardsFromPull(account.provider, pull);
  const inRows = { holder: identityFromPull(account.provider, pull), cards };
  const inObject = { holder: account.identity ?? null, cards };

  let taken = 0;
  const doubtful = new Set<string>();
  for (const { external_id: formerId, ours } of former) {
    if (fresh.size === 0) break;
    const old = await rowsOf(formerId, '');
    if (old.length === 0) continue;
    const bank = { ...account, externalId: formerId };
    const was = { holder: await identityFromRows(db, bank), cards: await cardsFromRows(db, bank) };
    // Rows with rows where they can: a bank may write its number otherwise in the account object.
    const twoAccounts = areTwoAccounts(was, inRows) || (!inRows.holder?.accountNumber && areTwoAccounts(was, inObject));
    const settled = stored.map((row) => ({ ...row, taken: row.former === formerId }));
    const here = ours || settled.some((row) => row.taken);
    const found = pairReconnected([...fresh.values()], here ? old : old.filter((row) => !row.deleted), settled);
    if (twoAccounts) {
      // Two accounts, unless the payments say otherwise: then a person has to look.
      if (found.pairs.size > 0) for (const id of [...found.pairs.keys(), ...found.doubtful]) doubtful.add(id);
      continue;
    }
    if (!here) {
      // Mostly in another account, as after linking the new connection to a new one.
      if (found.mostlyThere) for (const id of [...found.pairs.keys(), ...found.doubtful]) doubtful.add(id);
      continue;
    }
    for (const id of found.doubtful) doubtful.add(id);
    const pairs = [...found.pairs].map(([externalId, id]) => ({ id, externalId, text: fresh.get(externalId)!.text }));
    if (pairs.length === 0) continue;
    await giveNewIds(db, ledger, account, pairs);
    for (const { externalId } of pairs) {
      fresh.delete(externalId);
      doubtful.delete(externalId);
    }
    taken += pairs.length;
  }
  return { taken, doubtful: doubtful.size };
}

/** The rows are the bank's `externalId` from here on; `text`: what it says about them now, when that is to count as known. */
async function giveNewIds(
  db: Queryable,
  ledger: typeof BudgetLedger,
  account: { provider: string; externalId: string },
  pairs: readonly { id: string; externalId: string; text?: string }[],
): Promise<void> {
  const tables = providerTables(account.provider)!;
  const ids = pairs.map((pair) => pair.id);
  await db.query(
    `UPDATE public.connection_transactions s
        SET external_transaction_id = n.external_id, bank_text = CASE WHEN n.text IS NULL THEN s.bank_text ELSE NULLIF(n.text, '') END, updated_at = now()
       FROM unnest($1::text[], $2::text[], $3::text[]) AS n(id, external_id, text) WHERE s.transaction_id = n.id`,
    [ids, pairs.map((pair) => pair.externalId), pairs.map((pair) => pair.text ?? null)],
  );
  // Of the rows that came from another bank account, which one it was is kept.
  await db.query(
    `UPDATE public.${tables.transactions} SET ${tables.formerAccount} = ${tables.account}, ${tables.account} = $2
      WHERE transaction_id = ANY($1::text[]) AND ${tables.account} IS DISTINCT FROM $2`,
    [ids, account.externalId],
  );
  await ledger.setImportIds(db, pairs.map(({ id, externalId }) => ({ id, importId: `${account.provider}:${externalId}` })));
}

/** A pending row is booked at most this many days from its own day: the amount and the day are all that says they are one payment. */
const BOOKED_WITHIN_DAYS = 10;

export interface DayAndAmount {
  date: string;
  amount: number;
}
const daysApart = (a: DayAndAmount, b: DayAndAmount): number => Math.abs(Date.parse(a.date) - Date.parse(b.date)) / 86_400_000;
const mayBeBooked = (pending: DayAndAmount, booked: DayAndAmount): boolean => Number(pending.amount) === booked.amount && daysApart(pending, booked) <= BOOKED_WITHIN_DAYS;

/**
 * Which pending row (by id) goes for which booked one: one for one, the first `booked` ones first and for each the nearest day, but
 * so that as many as possible find theirs, since a pending row left over next to its booked one counts twice.
 */
export function pairOff<P extends DayAndAmount & { id: string }, B extends DayAndAmount>(pending: readonly P[], booked: readonly B[]): Map<string, B> {
  const goesFor = new Map<string, B>();
  // A row that is taken is given up when the one it goes for finds another.
  const place = (row: B, tried: Set<string>): boolean =>
    pending
      .filter((old) => mayBeBooked(old, row))
      .sort((a, b) => daysApart(a, row) - daysApart(b, row))
      .some((old) => {
        if (tried.has(old.id)) return false;
        tried.add(old.id);
        const other = goesFor.get(old.id);
        if (other && !place(other, tried)) return false;
        goesFor.set(old.id, row);
        return true;
      });
  for (const row of booked) place(row, new Set());
  return goesFor;
}
