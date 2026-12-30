/**
 * What the bank said about one row of the Transfers tab (budget-zxip, budget-xbap): its named fields, a rule made from
 * them, and the original data as the bank or the file sent it. Opened from the small icon on the row.
 */

import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { counterpartyOf, counterpartyRule } from '@shared/domain/counterparty';
import { fieldRuleText } from '@shared/domain/field-rule';
import { tCommon } from '@shared/i18n/common';

import { useAddPayeeRenameRuleMutation, useGetPayeesWithTransfersQuery } from '@/budget/data/api';
import { displaySystemName } from '@/domain/systemNames';
import { commonFields, fieldRuleProblem, ruleOnField } from '@/domain/fieldRule';
import { FieldRuleEditor } from '@/features/field-rules';
import { apiErrorMessage } from '@/platform/api/baseQuery';
import { BankRecordGroups, bankRecordGroups } from '@/ui/bankRecord';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { Action, Choice, Sheet, r } from '@/ui/ReviewControls';
import { colors } from '@/ui/theme';

import { t } from './i18n';
import type { TransferGroupRow } from './transferPayees.logic';

export function MetadataModal({
  budgetId,
  row,
  ownDocuments,
  accountId,
  onClose,
}: {
  budgetId: string;
  row: TransferGroupRow;
  /** The person's own documents: no rule starts on one of them. */
  ownDocuments: ReadonlySet<string>;
  /** The account picked on the card: a rule made here starts as a transfer with it. */
  accountId: string | null;
  onClose: () => void;
}) {
  const [making, setMaking] = useState(false);
  const known = commonFields([row.bank_fields]);
  const fmt = useMoneyFormat();
  const original = row.bank_record ? bankRecordGroups(row.bank_record, fmt) : [];
  const start = () => {
    const cp = counterpartyOf(row.bank_fields);
    const rule = cp && counterpartyRule(cp, { ownDocuments });
    if (rule) return fieldRuleText(rule);
    // Not a document here: the only one left is the person's own.
    return known.flatMap((other) => (other.field === 'document' ? [] : (ruleOnField(other) ?? [])))[0] ?? '';
  };
  return (
    <Sheet title={t('transferPayee.metadataTitle')} close={onClose}>
      {known.length === 0 ? <Text style={r.note}>{t('transferPayee.metadataEmpty')}</Text> : null}
      {known.map(({ field, label, text }) => (
        <View key={field} style={styles.row}>
          <Text style={styles.label}>{label}</Text>
          <Text style={styles.value} selectable>
            {text}
          </Text>
        </View>
      ))}
      {known.length === 0 ? null : making ? (
        <BankRuleForm budgetId={budgetId} row={row} accountId={accountId} initial={start()} onCancel={() => setMaking(false)} />
      ) : (
        <Action accent icon="plus" label={t('bankRule.make')} onPress={() => setMaking(true)} />
      )}
      {original.length > 0 ? (
        <>
          <Text style={r.eyebrow}>{t('transferPayee.metadataRaw')}</Text>
          <BankRecordGroups groups={original} />
        </>
      ) : null}
    </Sheet>
  );
}

function BankRuleForm({
  budgetId,
  row,
  accountId,
  initial,
  onCancel,
}: {
  budgetId: string;
  row: TransferGroupRow;
  accountId: string | null;
  initial: string;
  onCancel: () => void;
}) {
  const { data } = useGetPayeesWithTransfersQuery({ budgetId });
  const [addRule, adding] = useAddPayeeRenameRuleMutation();
  const [condition, setCondition] = useState(initial);
  const [picked, setPicked] = useState<string | null>(null);
  const [result, setResult] = useState<{ saved: boolean; text: string } | null>(null);
  const payees = (data ?? []).filter((p) => !p.deleted);
  const payeeId = picked ?? payees.find((p) => accountId !== null && p.transfer_account_id === accountId)?.id ?? row.payee_id;
  const save = async () => {
    try {
      await addRule({ budgetId, payeeId, rule: { match_type: 'field', condition } }).unwrap();
      setResult({ saved: true, text: t('bankRule.saved') });
    } catch (err) {
      setResult({ saved: false, text: apiErrorMessage(err, t('bankRule.failed')) });
    }
  };
  if (result?.saved) return <Text style={styles.saved}>{result.text}</Text>;
  return (
    <View style={r.item}>
      <Text style={r.eyebrow}>{t('bankRule.title')}</Text>
      <FieldRuleEditor budgetId={budgetId} condition={condition} tried={{ payeeId }} disabled={adding.isLoading} onChange={setCondition} />
      <Text style={r.bold}>{t('bankRule.payee')}</Text>
      <Choice
        label={t('bankRule.payee')}
        value={payeeId}
        options={payees.map((p) => [p.id, displaySystemName(p.name)])}
        pick={setPicked}
      />
      {result ? (
        <Text style={styles.failed} accessibilityRole="alert">
          {result.text}
        </Text>
      ) : null}
      <View style={r.inline}>
        <Action fill label={tCommon('cancel')} onPress={onCancel} />
        <Action
          fill
          active
          label={t('bankRule.save')}
          disabled={adding.isLoading || fieldRuleProblem(condition) !== null}
          onPress={() => void save()}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: 10, paddingVertical: 5, borderBottomWidth: 1, borderBottomColor: colors.border2 },
  label: { color: colors.muted, fontSize: 13, flexBasis: 150, flexShrink: 1 },
  value: { color: colors.text, fontSize: 14, flex: 1, minWidth: 0 },
  saved: { color: colors.mint, fontSize: 14, lineHeight: 20 },
  failed: { color: colors.redFg, fontSize: 13 },
});
