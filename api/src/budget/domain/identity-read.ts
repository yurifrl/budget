/** What the bank data of the budget's rows says about its own accounts (budget-lm1z): the reads the identity matcher and the write paths share. */
import type { ComparableIdentity } from '@shared/domain/bank-identity';

import type { Queryable } from '../../core/db';
import { HttpError } from '../../core/validate';
import * as identityStore from '../store/transfer-identity';
import { TRANSFER_PAIR_DAYS } from '../store/transfers';
import { bankKey } from './bank-key';
import { planIdentity, readParty, type IdentityAccount, type IdentityRow, type PartyReading } from './identity-matcher';

export type IdentityAccounts = Map<string, IdentityAccount & { name: string }>;

/** `readParty` for rows of these accounts. The same few parties repeat over the years, so each is read once. */
function partyReader(accounts: IdentityAccounts): (party: ComparableIdentity, own: string) => PartyReading {
  const list = [...accounts.values()];
  const seen = new Map<string, PartyReading>();
  return (party, own) => {
    const key = [own, party.document, party.documentType, party.bankCode, party.ispb, party.branch, party.accountNumber].join('|');
    let reading = seen.get(key);
    if (!reading) seen.set(key, (reading = readParty(party, list, own)));
    return reading;
  };
}

/** What the other party of each of these rows (id to account) says about the budget's accounts; a row without one is absent. */
export async function readParties(
  db: Queryable,
  budgetId: string,
  accounts: IdentityAccounts,
  rows: ReadonlyMap<string, string>,
): Promise<Map<string, PartyReading>> {
  const read = partyReader(accounts);
  const parties = await identityStore.listOtherParties(db, budgetId, [...rows.keys()]);
  return new Map([...parties].map(([id, party]) => [id, read(party, rows.get(id)!)]));
}

/**
 * The accounts, and the linkable rows that may pair by identity: those that name an account, and what stands opposite them.
 * `amounts` (absolute) narrows it; rows of different amounts never affect each other.
 */
export async function readIdentityRows(db: Queryable, budgetId: string, amounts?: readonly number[]): Promise<{ accounts: IdentityAccounts; rows: IdentityRow[] }> {
  const accounts: IdentityAccounts = new Map(
    (await identityStore.listIdentityAccounts(db, budgetId)).map(({ id, name, kind, deposit, institution, connection_id, ...identity }) => [
      id,
      { id, name, kind, deposit, bank: bankKey(institution), connectionId: connection_id, identity },
    ]),
  );
  const read = partyReader(accounts);
  const rows = new Map<string, IdentityRow>();
  const add = ({ id, account_id, amount, date, waits_for, ...party }: identityStore.LinkableRowSql) =>
    rows.set(id, { id, accountId: account_id, amount: Number(amount), date, waitsFor: waits_for, reading: read(party, account_id) });
  for (const row of await identityStore.listNamedRows(db, budgetId, [...accounts.values()].map((a) => a.identity), amounts)) add(row);
  const wanted = new Map<string, { accountId: string; amount: number; date: string }>();
  for (const { reading, amount, date } of rows.values()) {
    for (const accountId of reading!.fits.keys()) wanted.set(`${accountId}|${amount}|${date}`, { accountId, amount: -amount, date });
  }
  for (const row of await identityStore.listOppositeRows(db, budgetId, [...wanted.values()])) add(row);
  return { accounts, rows: [...rows.values()] };
}

/** What a write that was not told the other row must know: it neither picks one for these rows nor creates one. */
export interface BankNamed {
  /** Rows whose other party may be an account of the budget. */
  named: ReadonlySet<string>;
  /** Rows on either side of a suggestion by identity, those these rows could be paired with included. */
  offered: ReadonlySet<string>;
}

/** Read once per request, before its first write. */
export async function readBankNamed(
  db: Queryable,
  budgetId: string,
  rows: readonly { id: string; account_id: string; amount: string | number }[],
): Promise<BankNamed> {
  if (rows.length === 0) return { named: new Set(), offered: new Set() };
  const { accounts, rows: identityRows } = await readIdentityRows(db, budgetId, [...new Set(rows.map((r) => Math.abs(Number(r.amount))))]);
  const readings = await readParties(db, budgetId, accounts, new Map(rows.map((r) => [r.id, r.account_id])));
  return {
    named: new Set([...readings].filter(([, reading]) => reading.fits.size > 0).map(([id]) => id)),
    offered: new Set(planIdentity(identityRows, TRANSFER_PAIR_DAYS).flatMap((s) => [s.id, ...s.candidates.map((c) => c.id)])),
  };
}

export const namedByBank = () =>
  new HttpError(409, "the bank's data names one of the budget's accounts for this row: approve its match, or name the other row", 'transfer_named_by_bank');
