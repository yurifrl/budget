/**
 * Which payees have counterparties of their own (budget-5bjy). The Transfers page shows such a counterparty on a card with its own
 * answer, so no card may then answer for the whole payee. It is read from the payee's rows and not from the page: a row that was
 * linked, marked "not a transfer" or categorized still counts, so the order in which the cards are answered does not matter.
 */
import type { Queryable } from '../../core/db';
import { counterpartyKey, counterpartyOf, isOwnDocument, ownDocuments } from '@shared/domain/counterparty';
import { listOwnDocuments } from '../store/account-identity';
import { listBankFields } from '../store/bank-fields';
import { listBankTexts } from '../store/rename-apply';
import { listTransferPayeeHistory } from '../store/transfers';

/** Of these payees, the ones with a row of a counterparty that two rows name (the page makes no card for a single row). */
export async function payeesWithCounterparties(db: Queryable, budgetId: string, payeeIds: readonly string[]): Promise<Set<string>> {
  const rows = await listTransferPayeeHistory(db, budgetId, payeeIds);
  const ids = rows.map((r) => r.id);
  const [fields, texts, accountDocuments] = await Promise.all([listBankFields(db, budgetId, ids), listBankTexts(db, budgetId, ids), listOwnDocuments(db, budgetId)]);
  const own = ownDocuments([...fields.values()], [...fields.values()].flatMap((f) => (f.document !== null && isOwnDocument(f.document, accountDocuments) ? [f.document] : [])));
  const payeesOf = new Map<string, string[]>();
  for (const { id, payee_id } of rows) {
    const cp = counterpartyOf(fields.get(id) ?? null, texts.get(id));
    const key = cp && counterpartyKey(cp, { ownDocuments: own });
    if (key === null) continue;
    const payees = payeesOf.get(key);
    if (payees) payees.push(payee_id);
    else payeesOf.set(key, [payee_id]);
  }
  return new Set([...payeesOf.values()].filter((payees) => payees.length > 1).flat());
}
