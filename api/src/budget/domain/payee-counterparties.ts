/**
 * Which payees have counterparties of their own (budget-5bjy). The Transfers page shows such a counterparty on a card with its own
 * answer, so no card may then answer for the whole payee. It is read from the payee's rows and not from the page: a row that was
 * linked, marked "not a transfer" or categorized still counts, so the order in which the cards are answered does not matter.
 */
import type { Queryable } from '../../core/db';
import { counterpartyKey, counterpartyOf, isOwnDocument, ownDocuments } from '@shared/domain/counterparty';
import { listOwnDocuments } from '../store/account-identity';
import { listTransferPayeeHistory, type PayeeHistoryRow } from '../store/transfers';

/** The payees with a row of a counterparty that two of these rows name (the page makes no card for a single row). `accountDocuments`: those of the budget's accounts. */
export function payeesOfCounterparties(rows: readonly Omit<PayeeHistoryRow, 'id'>[], accountDocuments: readonly string[]): Set<string> {
  const documents = [...new Set(rows.flatMap((row) => row.document ?? []))];
  const own = ownDocuments(rows, documents.filter((document) => isOwnDocument(document, accountDocuments)));
  const payeesOf = new Map<string, string[]>();
  for (const row of rows) {
    const cp = counterpartyOf(row, row.text);
    const key = cp && counterpartyKey(cp, { ownDocuments: own });
    if (key === null) continue;
    const payees = payeesOf.get(key);
    if (payees) payees.push(row.payee_id);
    else payeesOf.set(key, [row.payee_id]);
  }
  return new Set([...payeesOf.values()].filter((payees) => payees.length > 1).flat());
}

/** Of these payees, the ones with counterparties. */
export async function payeesWithCounterparties(db: Queryable, budgetId: string, payeeIds: readonly string[]): Promise<Set<string>> {
  const [rows, accountDocuments] = await Promise.all([listTransferPayeeHistory(db, budgetId, payeeIds), listOwnDocuments(db, budgetId)]);
  return payeesOfCounterparties(rows, accountDocuments);
}
