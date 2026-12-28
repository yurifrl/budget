/** Which account an import goes into: the person's pick, the deep link, or a suggestion for the file's format. */

import type { AccountRow } from '@/budget/data/rows';
import type { StatementFormat } from './fileSummary.logic';
import { preselectedAccount } from './importFlow.logic';

type Candidate = Pick<AccountRow, 'id' | 'name' | 'closed' | 'type'>;

export interface ImportAccount {
  id: string;
  name: string;
  /** Chosen by a rule, not by the person: shown as "Suggested". */
  suggested: boolean;
}

/** "Itaú" and "ITAU" are the same word. */
const fold = (s: string): string => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

const isCard = (a: Candidate): boolean => a.type === 'creditCard' || a.type === 'lineOfCredit';

/**
 * The account whose name carries the format's bank. A card bill only matches
 * a card and a bank statement only a non-card; two fitting accounts are a
 * question for the person, not a guess.
 */
export function accountByFormatName<A extends Candidate>(format: StatementFormat, accounts: readonly A[]): A | null {
  if (format === 'csv') return null;
  const [bank] = format.split('-');
  const wantsCard = format.endsWith('-fatura');
  const hits = accounts.filter((a) => !a.closed && isCard(a) === wantsCard && fold(a.name).includes(bank));
  return hits.length === 1 ? hits[0] : null;
}

/** The first that names an open account: pick, deep link, last used for this format, bank name. */
export function resolveImportAccount({
  accounts,
  pickedId,
  linkedId,
  rememberedId,
  format,
}: {
  accounts: readonly Candidate[] | undefined;
  pickedId: string | null;
  linkedId: string | undefined;
  /** undefined while the device's memory is being read: nothing is suggested yet. */
  rememberedId: string | null | undefined;
  format: StatementFormat | null;
}): ImportAccount | null {
  const chosen = preselectedAccount(accounts, pickedId) ?? preselectedAccount(accounts, linkedId);
  if (chosen) return { ...chosen, suggested: false };
  if (!accounts || !format || rememberedId === undefined) return null;
  const suggestion = preselectedAccount(accounts, rememberedId) ?? accountByFormatName(format, accounts);
  return suggestion ? { id: suggestion.id, name: suggestion.name, suggested: true } : null;
}
