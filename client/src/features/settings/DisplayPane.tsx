import { useAppDispatch, useAppSelector } from '@/state/hooks';

import {
  selectShowArchivedCategories,
  selectShowClosedAccounts,
  selectShowProgressBars,
  setShowArchivedCategories,
  setShowClosedAccounts,
  setShowProgressBars,
} from '@/state/ui';
import { t } from './i18n';
import { LanguageRow } from './LanguageRow';
import { ToggleRow } from './menuRows';

/** Display Options: the RTK display toggles, persisted via the blob. */
export function DisplayPane() {
  const dispatch = useAppDispatch();
  const showBars = useAppSelector((s) =>
    selectShowProgressBars(s),
  );
  const showArchived = useAppSelector((s) =>
    selectShowArchivedCategories(s),
  );
  const showClosed = useAppSelector((s) =>
    selectShowClosedAccounts(s),
  );
  return (
    <>
      <ToggleRow
        label={t('display.bars')}
        sub={t('display.barsSub')}
        value={showBars}
        onChange={(v) => {
          dispatch(setShowProgressBars(v));
        }}
      />
      <ToggleRow
        label={t('display.archived')}
        sub={t('display.archivedSub')}
        value={showArchived}
        onChange={(v) => {
          dispatch(setShowArchivedCategories(v));
        }}
      />
      <ToggleRow
        label={t('display.closed')}
        sub={t('display.closedSub')}
        value={showClosed}
        onChange={(v) => {
          dispatch(setShowClosedAccounts(v));
        }}
      />
      <LanguageRow />
    </>
  );
}
