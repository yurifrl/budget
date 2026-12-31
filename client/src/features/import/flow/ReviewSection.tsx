/** Desktop statement review. Only new transactions are editable and selectable. */
import { Text, View } from 'react-native';

import { displaySystemName } from '@/domain/systemNames';
import { AmountCell, GhostButton, IndigoButton } from '@/ui/bits';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { SelectionCheckbox } from '@/ui/SelectionCheckbox';
import { t } from '../i18n';
import { DateCell, MemoCell, PayeeCell } from './cells';
import { duplicateReason, importButtonLabel, importedSummary, payeeDisplay, rulesHeading, type ReviewRow } from './importFlow.logic';
import { ReviewHeader } from './ReviewHeader';
import { styles } from './styles';
import type { ImportFlow } from './useImportFlow';

export function ReviewSection({ flow }: { flow: ImportFlow }) {
  const { review, pageRows, pageCount, safePage, setPage, rules, imported, resetReview, runImport } = flow;
  const { fresh, included, showDuplicates, ready } = review;
  if (imported) {
    return (
      <View style={styles.section}>
        <Text style={styles.doneText}>{importedSummary(imported, imported.rulesSaved)}</Text>
        <GhostButton label={t('review.importAnother')} onPress={resetReview} />
      </View>
    );
  }
  return (
    <View style={styles.section}>
      <ReviewHeader flow={flow} />
      {pageRows.length > 0 ? (
        <View>
          <View style={styles.tableHead}>
            {!showDuplicates ? <View style={styles.checkCell} /> : null}
            <Text style={[styles.thCell, styles.colDate]}>{t('review.colDate')}</Text>
            <Text style={[styles.thCell, styles.colPayee]}>{t('review.colPayee')}</Text>
            <Text style={[styles.thCell, styles.colMemo]}>{t('review.colMemo')}</Text>
            {showDuplicates ? <Text style={[styles.thCell, styles.colReason]}>{t('review.reason')}</Text> : null}
            <Text style={[styles.thCell, styles.colAmount, styles.amountText]}>{t('review.colAmount')}</Text>
          </View>
          {pageRows.map((item) => item.status === 'new'
            ? <EditableRow key={item.index} item={item} flow={flow} />
            : <DuplicateRow key={item.index} item={item} />)}
        </View>
      ) : null}

      {pageCount > 1 ? (
        <View style={styles.pager}>
          <GhostButton label={t('review.prev')} onPress={() => setPage(safePage - 1)} disabled={safePage === 0} />
          <Text style={styles.pageLabel}>{t('review.page', { page: safePage + 1, total: pageCount })}</Text>
          <GhostButton label={t('review.next')} onPress={() => setPage(safePage + 1)} disabled={safePage >= pageCount - 1} />
        </View>
      ) : null}

      {ready && !showDuplicates && rules.length > 0 ? (
        <View style={styles.rulesNote}>
          <Text style={styles.rulesTitle}>{rulesHeading(rules.length)}</Text>
          {rules.slice(0, 4).map((rule) => (
            <Text key={rule.condition} style={styles.rulesLine} numberOfLines={1}>
              {t('rules.line', { condition: rule.condition, replacement: displaySystemName(rule.replacement) })}
            </Text>
          ))}
          {rules.length > 4 ? <Text style={styles.rulesLine}>{t('rules.more', { count: rules.length - 4 })}</Text> : null}
        </View>
      ) : null}
      {showDuplicates ? (
        <GhostButton
          label={fresh.length ? t('review.backToNew') : t('review.importAnother')}
          onPress={fresh.length ? () => flow.setGroup('new') : resetReview}
        />
      ) : fresh.length > 0 ? (
        <IndigoButton label={importButtonLabel(included.length)} disabled={!ready || !included.length || flow.importing} onPress={() => void runImport()} />
      ) : null}
    </View>
  );
}

function EditableRow({ item: { row, index, payee }, flow }: { item: ReviewRow; flow: ImportFlow }) {
  const { patchDraft, payeeById, payeeOptions } = flow;
  const { formatDate, formatMoney } = useMoneyFormat();
  const display = payeeDisplay(row, payeeById);
  const name = payee ? displaySystemName(payee) : t('row.noPayee');
  return (
    <View style={[styles.row, !row.included && styles.rowExcluded]}>
      <View style={styles.checkCell}>
        <SelectionCheckbox
          label={t('row.select', { payee: name, date: formatDate(row.date), amount: formatMoney(row.inflowCents - row.outflowCents) })}
          checked={row.included}
          disabled={flow.importing}
          marginRight={0}
          onToggle={() => patchDraft(index, { included: !row.included })}
        />
      </View>
      <View style={styles.colDate}>
        <DateCell value={row.date} onCommit={(date) => patchDraft(index, { date })} />
      </View>
      <View style={styles.colPayee}>
        <PayeeCell
          display={display}
          original={row.originalPayee}
          bound={row.payeeId != null}
          options={payeeOptions}
          onChange={(patch) => patchDraft(index, patch)}
        />
        {payee !== display && flow.review.ready ? (
          <Text style={styles.hint}>{t('review.resolved', { payee: name })}</Text>
        ) : null}
      </View>
      <View style={styles.colMemo}>
        <MemoCell value={row.memo} onCommit={(memo) => patchDraft(index, { memo })} />
      </View>
      <View style={styles.colAmount}>
        <AmountCell outflowCents={row.outflowCents} inflowCents={row.inflowCents} onChange={(patch) => patchDraft(index, patch)} />
      </View>
    </View>
  );
}

function DuplicateRow({ item: { row, status } }: { item: ReviewRow }) {
  const { formatDate, formatMoney } = useMoneyFormat();
  return (
    <View style={styles.row}>
      <Text style={[styles.cellInput, styles.colDate]}>{formatDate(row.date)}</Text>
      <Text style={[styles.cellInput, styles.colPayee]}>{row.originalPayee || row.payee || t('row.noPayee')}</Text>
      <Text style={[styles.cellInput, styles.colMemo]}>{row.memo}</Text>
      <Text style={[styles.parseSummary, styles.colReason]}>{duplicateReason(status)}</Text>
      <Text style={[styles.cellInput, styles.colAmount, styles.amountText]}>{formatMoney(row.inflowCents - row.outflowCents)}</Text>
    </View>
  );
}
