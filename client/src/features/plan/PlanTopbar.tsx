/**
 * Plan topbar: month switcher + Ready-to-Assign banner, and the negative-RTA
 * "Fix This" strip. With an account chip selected the banner becomes that
 * account's own figures (`AccountHeader`): a cash account has no budget-wide
 * Ready to Assign, and a card has none at all.
 */
import { useRef, type ComponentRef } from 'react';
import { Pressable, Text, View, type ViewInstance } from 'react-native';

import { useAppDispatch } from '@/state/hooks';

import { formatMonth, nextMonth, prevMonth } from '@/domain/format';
import { PERSON_ALL } from '@/domain/people';
import { useMoneyFormat } from '@/ui/moneyFormat';
import { setActiveMonth } from '@/state/ui';
import { IndigoButton } from '@/ui/bits';
import { colors } from '@/ui/theme';
import { t } from './i18n';
import { assignDropdownAnchor } from './planGeometry.logic';
import { AccountHeader } from './AccountHeader';
import { styles } from './styles';
import type { PlanGrid } from './types';

export function PlanTopbar({
  grid,
}: {
  grid: Pick<PlanGrid, 'mode' | 'shell' | 'month' | 'bm' | 'byPerson' | 'view' | 'overlays' | 'anchorAt'>;
}) {
  const { mode, shell, month, byPerson, view, overlays, anchorAt } = grid;
  const { formatMoney } = useMoneyFormat();
  const dispatch = useAppDispatch();
  const assignBtnRef = useRef<ViewInstance>(null);
  const fixBtnRef = useRef<ComponentRef<typeof Pressable>>(null);
  const rta = grid.bm.readyToAssign;
  return (
    <>
      {/* topbar: month switcher + RTA banner */}
      <View style={[styles.topbar, shell.isPhone && { flexWrap: 'wrap', justifyContent: 'center' }]}>
        <View style={styles.month}>
          <Pressable
            style={styles.navm}
            onPress={() => dispatch(setActiveMonth(prevMonth(month)))}
            accessibilityLabel={t('topbar.prevMonth')}>
            <Text style={{ color: colors.muted }}>‹</Text>
          </Pressable>
          <Text style={styles.monthLabel}>{formatMonth(month)}</Text>
          <Pressable
            style={styles.navm}
            onPress={() => dispatch(setActiveMonth(nextMonth(month)))}
            accessibilityLabel={t('topbar.nextMonth')}>
            <Text style={{ color: colors.muted }}>›</Text>
          </Pressable>
        </View>
        {/* The Archived page wears the same month row, but no Ready to Assign:
            assigning is the plan's job, not the archive's. */}
        {mode === 'archived' ? null : view.kind === 'budget' ? (
          <View style={[styles.rta, shell.isPhone && { flexBasis: '100%', marginLeft: 0 }]}>
            <View>
              <Text style={[styles.rtaAmount, rta < 0 && { color: colors.redFg }]}>{formatMoney(rta)}</Text>
              <Text style={styles.rtaSub}>
                {byPerson.person !== PERSON_ALL ? t('topbar.readyToAssignHousehold') : t('topbar.readyToAssign')}
              </Text>
            </View>
            <View ref={assignBtnRef}>
              <IndigoButton
                label={t('topbar.assign')}
                onPress={() => {
                  assignBtnRef.current?.measureInWindow((x, y, width, height) => {
                    overlays.setAssignPos(assignDropdownAnchor({ x, y, width, height }, window.innerWidth));
                  });
                  overlays.setAssignOpen(true);
                }}
              />
            </View>
          </View>
        ) : (
          <AccountHeader view={view} phone={shell.isPhone} />
        )}
      </View>
      {/* ubgb: YNAB negative-RTA banner — red strip + Fix This opening the
          un-assign popover (web) / minimal sheet (native). */}
      {rta < 0 && mode !== 'archived' && view.kind === 'budget' ? (
        <View style={styles.rtaFixBanner}>
          <Text style={styles.rtaFixText}>{t('topbar.overassigned')}</Text>
          <Pressable
            ref={fixBtnRef}
            accessibilityRole="button"
            accessibilityLabel={t('topbar.fixLabel')}
            onPress={() =>
              // ubgb: measureInWindow anchor (event coords are unreliable for
              // synthetic/CDP presses — same rationale as the pill popovers).
              fixBtnRef.current?.measureInWindow((px, py, pw, ph) =>
                anchorAt(px + pw, py + ph + 3, (x, y) =>
                  overlays.openMoveAt({ from: null, to: null, unassign: true }, x, y),
                ),
              )
            }>
            <Text style={styles.rtaFixAction}>{t('topbar.fix')}</Text>
          </Pressable>
        </View>
      ) : null}
    </>
  );
}
