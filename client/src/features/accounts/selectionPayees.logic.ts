/**
 * Pure view-model for the selection bar's Payee menu: the ordinary visible
 * payees it offers, the search filter and the "create this payee" row.
 * Transfers are excluded: turning rows into transfers in bulk needs a flow of
 * its own (a transfer payee is an account, not just a label).
 */

import { displaySystemName, matchesSystemName } from '@/domain/systemNames';

/** The fields of a GET /payees row the menu decides on. */
export interface BulkPayeeSource {
  id: string;
  name: string;
  hidden: boolean;
  deleted: boolean;
  transfer_account_id: string | null;
}

export interface BulkPayeeOption {
  id: string;
  /** Name as shown (system payees translated). */
  label: string;
  /** Stored name sent as text when the payee has to be created. */
  name: string;
}

export type BulkPayeeEdit =
  | { kind: 'id'; id: string }
  | { kind: 'name'; name: string }
  | { kind: 'none' };

export interface BulkPayeeMenu {
  items: BulkPayeeOption[];
  /** Trimmed typed text that matches no payee: the "create payee" row. Null when empty or already taken. */
  createName: string | null;
}

export function bulkPayeeOptions(payees: readonly BulkPayeeSource[]): BulkPayeeOption[] {
  return payees
    .filter((p) => !p.deleted && !p.hidden && !p.transfer_account_id)
    .map((p) => ({ id: p.id, label: displaySystemName(p.name), name: p.name }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function bulkPayeeMenu(options: readonly BulkPayeeOption[], query: string): BulkPayeeMenu {
  const trimmed = query.trim();
  const q = trimmed.toLowerCase();
  if (!q) return { items: [...options], createName: null };
  const items = options.filter((o) => matchesSystemName(o.name, q));
  const exists = options.some((o) => o.label.toLowerCase() === q || o.name.toLowerCase() === q);
  return { items, createName: exists ? null : trimmed };
}
