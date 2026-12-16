/**
 * Transfer sources (budget-dldp): the ONE definition of "rows of the same
 * source". A source is the account a row is in, its direction (money in or out)
 * and the bank's text for the row, compared exactly as an `is` renaming rule
 * compares a text with its pattern: the text trimmed (as the bank sync and the
 * statement import trim it before any rule sees it), then `normalizeRuleText`.
 *
 * So the `is <text>` rule a source saves fires for exactly the rows that share
 * its key: the group a person assigns and the rule remembered for future
 * imports cannot disagree. A row whose bank text is not known is a source of
 * its own (keyed by its id) and has no rule to offer.
 *
 * Pure; the client groups suggestions with it and the server checks a saved
 * rule against every assigned row with `matchRule` (shared/domain/payees).
 */

import { normalizeRuleText, type RenameRule } from './payees';

export type TransferDirection = 'in' | 'out';

/** The facts of a row a source is read from (amount: signed milliunits). */
export interface SourceRow {
  transaction_id: string;
  account_id: string;
  amount: number;
  /** The text the bank sent, as renaming rules read it; null when unknown. */
  bank_text: string | null;
}

export const directionOf = (amount: number): TransferDirection => (amount < 0 ? 'out' : 'in');

/** The source text of a bank text: trimmed; null when there is none. */
export function sourceText(bankText: string | null): string | null {
  const text = bankText?.trim() ?? '';
  return text === '' ? null : text;
}

/** The key rows of one source share. */
export function transferSourceKey(row: SourceRow): string {
  const text = sourceText(row.bank_text);
  const tail = text === null ? `row:${row.transaction_id}` : `text:${normalizeRuleText(text)}`;
  return `${row.account_id}\u0000${directionOf(row.amount)}\u0000${tail}`;
}

/**
 * The renaming rule a source remembers: `is <its text>`, which fires for every
 * row of the source and for nothing else; null for a row without a known text.
 */
export function sourceRule(row: Pick<SourceRow, 'bank_text'>): Pick<RenameRule, 'match_type' | 'condition'> | null {
  const text = sourceText(row.bank_text);
  return text === null ? null : { match_type: 'is', condition: text };
}
