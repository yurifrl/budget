/**
 * "Looks like a transfer" popover (mock ①): both sides, why, the "Always
 * treat <payee> as a transfer" checkbox, and Not a transfer / Other account… /
 * Link as transfer. Anchored under the ⇄ at desktop width, a bottom sheet on
 * phones. "Other account…" swaps the body for the account picker (another
 * on-budget account of the budget).
 *
 * Linking here is an assignment of a source of one (budget_transfers_assign,
 * the Categorize Transfers tab's own step): the row, its other side or the
 * account, and the rule to remember go in one request, and the toast's Undo
 * (or the Transfers tab's "Assigned" list) takes all of it back.
 */
import { useState, type ReactNode } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';

import type { TransferSuggestion } from '@/budget/data/api';
import type { Account } from '@/domain/types';
import { transferPayeeName } from '@shared/domain/transfers';
import { displaySystemName } from '@/domain/systemNames';
import { colors, radius } from '@/ui/theme';
import { t } from './i18n';
import { transferTargets } from '@/domain/transfers';
import { IdentityCard } from './IdentityCard';
import { againstLines, isIdentitySuggestion, kindNote, kindTitle, type IdentitySuggestion } from './identity.logic';
import { LegBox, legStyles } from './LegBox';
import { RememberRule } from './RememberRule';
import { suggestRule } from './transferRule.logic';
import { isAgainst, popoverSides, whyLine } from './transfers.logic';
import { useCategoryName } from './useCategoryName';
import type { TransfersState } from './useTransfers';

const WIDTH = 392;

/** The side with no row yet: one to pick below, or none at all. */
function EmptySide({ pick }: { pick: boolean }) {
  if (pick) {
    return (
      <View style={[legStyles.box, legStyles.boxEmpty]}>
        <Text style={styles.muted}>{t('popover.pick')}</Text>
      </View>
    );
  }
  return (
    <View style={[legStyles.box, legStyles.boxEmpty]}>
      <Text style={legStyles.payee}>{t('popover.noMatch')}</Text>
      <Text style={styles.muted}>{t('popover.noMatchSub')}</Text>
    </View>
  );
}

/** Anchored under the pressed point at desktop width, a bottom sheet on phones. */
function PopoverFrame({ anchor, isPhone, onClose, children }: { anchor: { x: number; y: number }; isPhone: boolean; onClose: () => void; children: ReactNode }) {
  const win = useWindowDimensions();
  const cardStyle = isPhone
    ? styles.sheet
    : [
        styles.card,
        {
          left: Math.max(8, Math.min(anchor.x - 40, win.width - WIDTH - 8)),
          top: Math.max(8, Math.min(anchor.y + 16, win.height - 380)),
        },
      ];
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={[styles.scrim, isPhone && styles.scrimPhone]} onPress={onClose} accessibilityLabel={t('popover.close')}>
        <Pressable style={cardStyle} onPress={(e) => e.stopPropagation()}>
          <ScrollView style={{ maxHeight: isPhone ? win.height * 0.8 : 520 }} contentContainerStyle={{ paddingBottom: 2 }}>
            {children}
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

interface PopoverProps<S extends TransferSuggestion> {
  item: S;
  txnId: string;
  anchor: { x: number; y: number };
  isPhone: boolean;
  accounts: readonly Account[];
  actions: Pick<TransfersState, 'assign' | 'approveIdentity' | 'linkMany' | 'dismiss'>;
  onClose: () => void;
}

export function TransferPopover(props: PopoverProps<TransferSuggestion>) {
  const { item } = props;
  return isIdentitySuggestion(item) ? <IdentityPopover {...props} item={item} /> : <AmountPopover {...props} />;
}

/** A pair the bank data names: approved or not, never sent to another account or given a created row. */
function IdentityPopover({ item, anchor, isPhone, actions, onClose }: PopoverProps<IdentitySuggestion>) {
  const categoryName = useCategoryName();
  return (
    <PopoverFrame anchor={anchor} isPhone={isPhone} onClose={onClose}>
      <Text style={styles.title}>{kindTitle(item.identity_kind)}</Text>
      <Text style={[styles.muted, { marginBottom: 10 }]}>{kindNote(item.identity_kind)}</Text>
      <IdentityCard suggestion={item} categoryName={categoryName} actions={actions} onDone={onClose} />
    </PopoverFrame>
  );
}

function AmountPopover({
  item,
  txnId,
  anchor,
  isPhone,
  accounts,
  actions,
  onClose,
}: PopoverProps<TransferSuggestion>) {
  const [pick, setPick] = useState<string | null>(null);
  const [remember, setRemember] = useState(true);
  const [mode, setMode] = useState<'main' | 'other'>('main');
  const sides = popoverSides(item, txnId, pick);
  // The text the bank sent for this row (as renaming rules read it): the rule is built from it.
  const bankText = sides.row.bank_text?.trim() ?? '';
  const [rule, setRule] = useState(() => suggestRule(bankText));
  // The candidate this popover is about: the row pressed, the one picked, or the only one.
  const candidate =
    item.candidates.find((c) => c.transaction_id === txnId || c.transaction_id === pick) ?? (item.candidates.length === 1 ? item.candidates[0] : undefined);
  const against = candidate !== undefined && isAgainst(candidate);
  // The bank rules still apply under a rule, so a refused pair cannot promise automatic links; nor can one the bank data contradicts.
  const canRemember = bankText !== '' && item.basis !== 'refused' && !against;
  const rememberOn = canRemember && remember;
  const assignTo = (account: { id: string; name: string }, counterpartId?: string) =>
    actions.assign({
      rows: [{ transaction_id: sides.row.transaction_id, ...(counterpartId ? { counterpart_id: counterpartId } : {}) }],
      accountId: account.id,
      accountName: account.name,
      rule: rememberOn ? rule : null,
    });
  const remembered = (
    <RememberRule
      bankText={bankText}
      payeeLabel={mode === 'main' && sides.other ? displaySystemName(transferPayeeName(sides.other.account_name)) : null}
      on={remember}
      onToggle={() => setRemember(!remember)}
      draft={rule}
      onChange={setRule}
    />
  );

  const done = (ok: boolean) => {
    if (ok) onClose();
  };
  return (
    <PopoverFrame anchor={anchor} isPhone={isPhone} onClose={onClose}>
      {mode === 'main' ? (
        <>
          <Text style={styles.title}>{t('popover.title')}</Text>
          <Text style={styles.muted}>{t('popover.sub')}</Text>
          <View style={[legStyles.pair, styles.pair]}>
            {sides.from ? <LegBox leg={sides.from} /> : <EmptySide pick={sides.choices.length > 0} />}
            <Text style={legStyles.arrow}>→</Text>
            {sides.to ? <LegBox leg={sides.to} /> : <EmptySide pick={sides.choices.length > 0} />}
          </View>
          {sides.choices.length > 0 ? (
            <View style={styles.choices}>
              {sides.choices.map((c) => (
                <LegBox key={c.transaction_id} leg={c} selected={pick === c.transaction_id} onPress={() => setPick(c.transaction_id)} />
              ))}
            </View>
          ) : null}
          <Text style={styles.why}>{whyLine(item, sides)}</Text>
          {candidate
            ? againstLines({ leg: item.leg, candidate }).map((line) => (
                <Text key={line} style={styles.against}>
                  {line}
                </Text>
              ))
            : null}
          {canRemember ? remembered : null}
          <View style={styles.actions}>
            <Pressable style={styles.btn} accessibilityRole="button" onPress={() => void actions.dismiss([sides.row.transaction_id]).then(done)}>
              <Text style={styles.btnText}>{t('popover.notTransfer')}</Text>
            </Pressable>
            <Pressable style={styles.btn} accessibilityRole="button" onPress={() => setMode('other')}>
              <Text style={styles.btnText}>{t('popover.otherAccount')}</Text>
            </Pressable>
            <View style={{ flex: 1 }} />
            <Pressable
              style={[styles.btn, styles.primary, !sides.link && styles.disabled]}
              accessibilityRole="button"
              accessibilityState={{ disabled: !sides.link }}
              disabled={!sides.link}
              onPress={() => {
                if (!sides.other || !sides.link) return;
                const linking = against
                  ? actions.linkMany([sides.link])
                  : assignTo({ id: sides.other.account_id, name: sides.other.account_name }, sides.other.transaction_id);
                void linking.then(done);
              }}>
              <Text style={styles.primaryText}>{t('popover.link')}</Text>
            </Pressable>
          </View>
        </>
      ) : (
        <>
          <Text style={styles.title}>{t('other.title')}</Text>
          {canRemember ? remembered : null}
          {transferTargets(accounts, sides.row.account_id)
            .filter((a) => a.onBudget)
            .map((a) => (
              <Pressable key={a.id} style={styles.option} accessibilityRole="button" onPress={() => void assignTo(a).then(done)}>
                <Text style={styles.checkText}>{a.name}</Text>
              </Pressable>
            ))}
          <View style={styles.actions}>
            <Pressable style={styles.btn} accessibilityRole="button" onPress={() => setMode('main')}>
              <Text style={styles.btnText}>{t('other.back')}</Text>
            </Pressable>
          </View>
        </>
      )}
    </PopoverFrame>
  );
}

const styles = StyleSheet.create({
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,.25)' },
  scrimPhone: { justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,.55)' },
  card: {
    position: 'absolute',
    width: WIDTH,
    backgroundColor: colors.card2,
    borderWidth: 1,
    borderColor: colors.blueBorder,
    borderRadius: radius.r,
    padding: 14,
    shadowColor: colors.black,
    shadowOpacity: 0.5,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 12 },
  },
  sheet: {
    backgroundColor: colors.card2,
    borderTopLeftRadius: radius.r,
    borderTopRightRadius: radius.r,
    borderWidth: 1,
    borderColor: colors.blueBorder,
    padding: 16,
    paddingBottom: 28,
  },
  title: { color: colors.text, fontSize: 14, fontWeight: '700', marginBottom: 2 },
  muted: { color: colors.muted, fontSize: 11 },
  pair: { marginVertical: 10 },
  choices: { gap: 6, marginBottom: 8 },
  against: { color: colors.yellowPillFg, fontSize: 12, marginBottom: 6 },
  why: { color: colors.muted, fontSize: 11, marginVertical: 6 },
  checkText: { color: colors.text, fontSize: 12 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, rowGap: 8, marginTop: 10 },
  btn: { borderWidth: 1, borderColor: colors.border, borderRadius: 7, paddingVertical: 5, paddingHorizontal: 9 },
  btnText: { color: colors.text, fontSize: 12, fontWeight: '600' },
  primary: { backgroundColor: colors.indigo, borderColor: colors.indigo },
  primaryText: { color: colors.white, fontSize: 12, fontWeight: '700' },
  disabled: { opacity: 0.4 },
  option: { borderBottomWidth: 1, borderBottomColor: colors.border, paddingVertical: 9, gap: 2 },
});
