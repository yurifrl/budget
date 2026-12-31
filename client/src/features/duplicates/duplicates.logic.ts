/**
 * What the Possible duplicates tab says (budget-ylp1): one card per row next to its bank row, and per transfer entered by hand next to
 * the same transfer from the bank. PURE.
 */
import type { DuplicatePair, DoubleTransfer, DuplicateUndoResult } from '@/budget/data/api';
import { displaySystemName } from '@/domain/systemNames';
import { transferPayeeName } from '@shared/domain/transfers';

import { t } from './i18n';

/** What an answer names: the row (or the money-out row of the transfer) that is not from the bank, and the bank's. */
export interface DuplicateTarget {
  kind: 'row' | 'transfer';
  ownId: string;
  bankId: string;
}

export interface DuplicateField {
  label: string;
  value: string;
  /** The other box says something else. */
  differs: boolean;
}

export interface DuplicateCardView {
  key: string;
  target: DuplicateTarget;
  /** The account both rows are in, or the two of a transfer, money out first. */
  accounts: string[];
  /** Milliunits: signed for one row, positive for a transfer. */
  amount: number;
  source: 'created' | 'by_hand';
  own: DuplicateField[];
  bank: DuplicateField[];
  keepLabel: string;
  keepEffect: string;
  /** What else the person loses by keeping, one line each. */
  keepLosses: string[];
}

type FormatDate = (iso: string) => string;

/** The two boxes of a card from [label, value of the own row, value of the bank row]. */
function boxes(lines: readonly (readonly [string, string, string])[]): Pick<DuplicateCardView, 'own' | 'bank'> {
  const side = (at: 1 | 2) => lines.map((line) => ({ label: line[0], value: line[at], differs: line[1] !== line[2] }));
  return { own: side(1), bank: side(2) };
}

function rowCard(pair: DuplicatePair, formatDate: FormatDate, categoryName: (id: string) => string): DuplicateCardView {
  const { reconciliation: own, bank } = pair;
  const other = pair.other_account_name ?? '';
  const payee = (side: typeof own) => (side.payee_name ? displaySystemName(side.payee_name) : (side.bank_text ?? t('field.none')));
  return {
    key: `${own.transaction_id}:${bank.transaction_id}`,
    target: { kind: 'row', ownId: own.transaction_id, bankId: bank.transaction_id },
    accounts: [pair.account_name],
    amount: bank.amount,
    source: pair.source,
    ...boxes([
      [t('field.date'), formatDate(own.date), formatDate(bank.date)],
      [t('field.payee'), other ? displaySystemName(transferPayeeName(other)) : payee(own), payee(bank)],
    ]),
    keepLabel: t('keep.one'),
    keepEffect: t(pair.other_side_waits ? 'keep.oneEffectWaits' : 'keep.oneEffect', { account: other }),
    keepLosses: [
      ...(pair.loses_category_id ? [t('keep.losesCategory', { category: categoryName(pair.loses_category_id) })] : []),
      ...(pair.loses_memo ? [t('keep.losesMemo')] : []),
    ],
  };
}

function transferCard(pair: DoubleTransfer, formatDate: FormatDate, categoryName: (id: string) => string): DuplicateCardView {
  const { by_hand: hand, bank } = pair;
  return {
    key: `${hand.out_transaction_id}:${bank.out_transaction_id}`,
    target: { kind: 'transfer', ownId: hand.out_transaction_id, bankId: bank.out_transaction_id },
    accounts: [pair.from_account_name, pair.to_account_name],
    amount: pair.amount,
    source: 'by_hand',
    ...boxes([
      [pair.from_account_name, formatDate(hand.out_date), formatDate(bank.out_date)],
      [pair.to_account_name, formatDate(hand.in_date), formatDate(bank.in_date)],
    ]),
    keepLabel: t('keep.pair'),
    keepEffect: t('keep.pairEffect'),
    keepLosses: [
      ...(pair.loses_category_id ? [t('keep.pairLosesCategory', { category: categoryName(pair.loses_category_id) })] : []),
      ...(pair.loses_memo ? [t('keep.pairLosesMemo')] : []),
    ],
  };
}

/** Whole transfers first, then single rows; each in the server's order. */
export function duplicateCards(
  transfers: readonly DoubleTransfer[],
  pairs: readonly DuplicatePair[],
  formatDate: FormatDate,
  categoryName: (id: string) => string,
): DuplicateCardView[] {
  return [...transfers.map((pair) => transferCard(pair, formatDate, categoryName)), ...pairs.map((pair) => rowCard(pair, formatDate, categoryName))];
}

/** The toast after an answer that was saved. */
export function answeredText(answer: 'keep' | 'dismiss', target: DuplicateTarget): string {
  if (answer === 'dismiss') return t('toast.dismissed');
  return target.kind === 'transfer' ? t('toast.keptPair') : t('toast.kept');
}

/** The toast after Undo: nothing was taken back when a row changed since. Already taken back elsewhere is as good as done. */
export function undoneText({ undone, reason }: DuplicateUndoResult): { text: string; failed?: true } {
  return undone || reason === 'already_undone' ? { text: t('toast.undone') } : { text: t('undo.changed'), failed: true };
}
