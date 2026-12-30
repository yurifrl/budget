/**
 * View logic of the transaction page (TransactionDetailScreen): the known
 * fields as label/value rows. What the bank or a file sent is `@/ui/bankRecord`.
 */

import { formatMilli, type MoneyFormat } from '@/domain/format';
import type { TransactionDetails } from '@/budget/data/api';

import { t } from './i18n';

type Detail = TransactionDetails['transaction'];

/** One label/value line of a section; `mono` marks ids (selectable, monospace). */
export interface FieldRow {
  key: string;
  label: string;
  value: string;
  mono?: boolean;
}

function clearedLabel(cleared: Detail['cleared']): string {
  if (cleared === 'cleared') return t('value.cleared');
  if (cleared === 'reconciled') return t('value.reconciled');
  return t('value.uncleared');
}

function categoryLabel(txn: Detail): string {
  if (txn.subtransactions.length > 0) return t('value.split');
  return txn.category_name ?? t('value.uncategorized');
}

/**
 * The "Details" section: the register fields formatted. Optional fields
 * (memo, flag, import id, ...) appear only when set; the ids last.
 */
export function detailFields(
  txn: Detail,
  fmt: Pick<MoneyFormat, 'formatMoney' | 'formatDate'>,
  names: { payee: string; flag: string | null },
): FieldRow[] {
  const rows: (FieldRow | null)[] = [
    { key: 'date', label: t('field.date'), value: fmt.formatDate(txn.date) },
    { key: 'payee', label: t('field.payee'), value: names.payee },
    { key: 'category', label: t('field.category'), value: categoryLabel(txn) },
    { key: 'account', label: t('field.account'), value: txn.account_name },
    { key: 'amount', label: t('field.amount'), value: formatMilli(fmt, txn.amount) },
    txn.memo ? { key: 'memo', label: t('field.memo'), value: txn.memo } : null,
    { key: 'cleared', label: t('field.cleared'), value: clearedLabel(txn.cleared) },
    { key: 'approved', label: t('field.approved'), value: txn.approved ? t('value.yes') : t('value.no') },
    names.flag ? { key: 'flag', label: t('field.flag'), value: names.flag } : null,
    txn.repeat_rule_id
      ? { key: 'repeat', label: t('field.repeat'), value: txn.upcoming ? t('value.upcoming') : txn.repeat }
      : null,
    txn.matched_transaction_id
      ? { key: 'matched', label: t('field.matched'), value: txn.matched_transaction_id, mono: true }
      : null,
    txn.import_payee_name_original
      ? { key: 'importPayee', label: t('field.importPayee'), value: txn.import_payee_name_original }
      : null,
    txn.import_id ? { key: 'importId', label: t('field.importId'), value: txn.import_id, mono: true } : null,
    { key: 'id', label: t('field.id'), value: txn.id, mono: true },
  ];
  return rows.filter((r): r is FieldRow => r !== null);
}

/** What the last sync wrote of the row; what it did not send is left out. */
export function syncedFields(
  synced: NonNullable<TransactionDetails['import']>['last_synced_payload'],
  fmt: Pick<MoneyFormat, 'formatMoney' | 'formatDate'>,
): FieldRow[] {
  const rows: (FieldRow | null)[] = [
    synced.date ? { key: 'date', label: t('field.date'), value: fmt.formatDate(synced.date) } : null,
    synced.payee ? { key: 'payee', label: t('field.payee'), value: synced.payee } : null,
    typeof synced.amount === 'number' ? { key: 'amount', label: t('field.amount'), value: formatMilli(fmt, synced.amount) } : null,
    synced.memo ? { key: 'memo', label: t('field.memo'), value: synced.memo } : null,
  ];
  return rows.filter((r): r is FieldRow => r !== null);
}
