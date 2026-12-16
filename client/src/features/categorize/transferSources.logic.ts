/**
 * The Transfers tab's sources (budget-dldp): the rows the matcher found no
 * other side for ("one side": the bank says it is a transfer to yourself, no
 * matching row in another account), grouped by source with the ONE definition
 * of a source (`@shared/domain/transferSources`: the account the row is in,
 * its direction and the bank's text, compared as an `is` rule compares). A
 * source is answered at once: "these are transfers with <account>" (the rows
 * linked, the rule remembered) or "not transfers".
 *
 * The other suggestions (a real row on the other side to accept or pick) stay
 * pairs (`otherSuggestions`). Wire-typed view logic; tested in
 * transferSources.logic.test.ts.
 */

import type { TransferSuggestion } from '@/budget/data/api';
import { milliToCents } from '@/budget/data/mapping';
import type { Cents } from '@/domain/types';
import { directionOf, sourceRule, sourceText, transferSourceKey, type TransferDirection } from '@shared/domain/transferSources';

export type SourceLeg = TransferSuggestion['leg'];

export interface TransferSourceView {
  key: string;
  accountId: string;
  accountName: string;
  direction: TransferDirection;
  /** The bank's text as the bank wrote it (the first row's); the payee when the text is not known. */
  text: string;
  /** The rule a source remembers ("is <text>"); null when the bank text is not known. */
  rule: { matchType: 'is'; text: string } | null;
  /** Newest first. */
  rows: SourceLeg[];
  /** Sum of the rows, absolute cents. */
  total: Cents;
  firstDate: string;
  lastDate: string;
  /** The account most of its rows' bank text names (an import hint or a transfer payee's rule); null when none. */
  namedAccountId: string | null;
}

/** The suggestions that are sources: one side, no candidate. */
const isSource = (s: TransferSuggestion): boolean => s.confidence === 'one_side' && s.candidates.length === 0;

/** The suggestions that are not sources: a pair to accept, several to pick from, a refused pair. */
export function otherSuggestions(suggestions: readonly TransferSuggestion[]): TransferSuggestion[] {
  return suggestions.filter((s) => !isSource(s));
}

function mostNamed(rows: readonly SourceLeg[]): string | null {
  const counts = new Map<string, number>();
  for (const row of rows) if (row.named_account_id) counts.set(row.named_account_id, (counts.get(row.named_account_id) ?? 0) + 1);
  let best: string | null = null;
  for (const [id, n] of counts) if (best === null || n > counts.get(best)!) best = id;
  return best;
}

/** The one-side suggestions as sources, the most rows first (then the newest). */
export function transferSources(suggestions: readonly TransferSuggestion[]): TransferSourceView[] {
  const byKey = new Map<string, SourceLeg[]>();
  for (const s of suggestions) {
    if (!isSource(s)) continue;
    const key = transferSourceKey(s.leg);
    byKey.set(key, [...(byKey.get(key) ?? []), s.leg]);
  }
  const sources = [...byKey].map(([key, legs]): TransferSourceView => {
    const rows = [...legs].sort((a, b) => b.date.localeCompare(a.date) || a.transaction_id.localeCompare(b.transaction_id));
    const first = rows[0]!;
    const rule = sourceRule(first);
    return {
      key,
      accountId: first.account_id,
      accountName: first.account_name,
      direction: directionOf(first.amount),
      text: sourceText(first.bank_text) ?? first.payee_name ?? '',
      rule: rule ? { matchType: 'is', text: rule.condition } : null,
      rows,
      total: rows.reduce((sum, row) => sum + Math.abs(milliToCents(row.amount)), 0),
      firstDate: rows[rows.length - 1]!.date,
      lastDate: first.date,
      namedAccountId: mostNamed(rows),
    };
  });
  return sources.sort(
    (a, b) => b.rows.length - a.rows.length || b.lastDate.localeCompare(a.lastDate) || a.accountName.localeCompare(b.accountName) || a.text.localeCompare(b.text),
  );
}

/** The accounts a source can be assigned to: open, on budget, not its own. */
export function sourceTargets<A extends { id: string; onBudget: boolean; group: string }>(accounts: readonly A[], source: Pick<TransferSourceView, 'accountId'>): A[] {
  return accounts.filter((a) => a.onBudget && a.group !== 'CLOSED' && a.id !== source.accountId);
}

/** The account a card starts with: the one its rows name, when it can take them; else none (the person picks). */
export function initialTarget(source: Pick<TransferSourceView, 'namedAccountId'>, targets: readonly { id: string }[]): string | null {
  return source.namedAccountId && targets.some((a) => a.id === source.namedAccountId) ? source.namedAccountId : null;
}

/** The rows an Assign or "Not transfers" acts on: the source's rows the person did not leave out. */
export function includedRows(source: Pick<TransferSourceView, 'rows'>, leftOut: ReadonlySet<string>): SourceLeg[] {
  return source.rows.filter((row) => !leftOut.has(row.transaction_id));
}
