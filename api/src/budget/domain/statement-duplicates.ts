/** Statement identity for both preview and import. All stored rows belong to one account. */
import type { bulkTxnSchema } from '@shared/contracts/budget/schemas';
import type { z } from '@shared/zod';
import type { ImportRowTexts } from '../store/transactions';

export type StatementTxn = z.output<typeof bulkTxnSchema>;

export const statementBase = (txn: StatementTxn) => `YNAB:${txn.inflow - txn.outflow}:${txn.date}`;

// An association may have changed since the previous file. Keep both the
// original statement text and the payee the client sent for it.
function identity(name?: string | null, original?: string | null) {
  return [name?.trim(), original?.trim()].filter((text): text is string => !!text);
}

type Decision =
  | { status: 'existing' | 'repeated' }
  | { status: 'new'; occurrence: number | null };

/**
 * Classify in file order. A bank id can be taken only once. Without an id,
 * a second identical charge in the same file is a real second occurrence.
 * Only rows in the account before this batch count as matching statement text.
 */
export function statementDecisions(stored: ImportRowTexts[]) {
  const existingIds = new Set<string>();
  const fileIds = new Set<string>();
  const textsByBase = new Map<string, Set<string>>();
  const textsByPrefix = new Map<string, Set<string>>();
  const lastOccurrence = new Map<string, number>();

  for (const { import_id, name, original } of stored) {
    existingIds.add(import_id);
    const parts = import_id.split(':');
    if (parts.length !== 5 || parts[0] !== 'YNAB') continue;
    const base = parts.slice(0, 3).join(':');
    const texts = identity(name, original);
    const atBase = textsByBase.get(base) ?? new Set<string>();
    for (const text of texts) atBase.add(text);
    textsByBase.set(base, atBase);

    const occurrence = Number(parts[4]);
    if (!Number.isInteger(occurrence)) continue;
    const prefix = parts.slice(0, 4).join(':');
    lastOccurrence.set(prefix, Math.max(lastOccurrence.get(prefix) ?? 0, occurrence));
    const atPrefix = textsByPrefix.get(prefix) ?? new Set<string>();
    for (const text of texts) atPrefix.add(text.toLowerCase());
    textsByPrefix.set(prefix, atPrefix);
  }

  return (txn: StatementTxn, payeeKey: string): Decision => {
    let id = txn.import_id;
    let occurrence: number | null = null;
    if (!id) {
      const base = statementBase(txn);
      const prefix = `${base}:${payeeKey}`;
      const texts = identity(txn.import_payee_name ?? txn.payee, txn.import_payee_name_original);
      // Across changed rules the same text still matches. Under the same
      // resolved payee the importer has always ignored case as well.
      if (texts.some((text) => textsByBase.get(base)?.has(text) || textsByPrefix.get(prefix)?.has(text.toLowerCase()))) {
        return { status: 'existing' };
      }
      occurrence = (lastOccurrence.get(prefix) ?? 0) + 1;
      lastOccurrence.set(prefix, occurrence);
      id = `${prefix}:${occurrence}`;
    }
    if (existingIds.has(id)) return { status: 'existing' };
    if (fileIds.has(id)) return { status: 'repeated' };
    fileIds.add(id);
    return { status: 'new', occurrence };
  };
}
