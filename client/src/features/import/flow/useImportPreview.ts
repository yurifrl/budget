/** Ask the importer which rows it would add before enabling the final write. */
import { skipToken } from '@reduxjs/toolkit/query';
import { useEffect, useMemo, useState } from 'react';

import { STATEMENT_BATCH_LIMIT } from '@shared/contracts/budget';
import { usePreviewImportTransactionsQuery, type ImportPreview } from '@/budget/data/api';
import type { PayeeAdminRow } from '@/budget/data/rows';
import { apiErrorMessage } from '@/platform/api/baseQuery';
import { t } from '../i18n';
import type { DraftImportRow } from '../parsers';
import type { FileSummary } from './fileSummary.logic';
import { reviewRows, statementRows, type ReviewGroup } from './importFlow.logic';

interface PreviewInput {
  budgetId: string | null | undefined;
  accountId: string | undefined;
  file: FileSummary | null;
  drafts: DraftImportRow[] | null;
  byId: ReadonlyMap<string, PayeeAdminRow>;
  group: ReviewGroup;
}

export function useImportPreview({ budgetId, accountId, file, drafts, byId, group }: PreviewInput) {
  const tooLarge = (drafts?.length ?? 0) > STATEMENT_BATCH_LIMIT;
  const batch = useMemo(() => budgetId && accountId && file && drafts?.length && !tooLarge
    ? { budgetId, accountId, txns: statementRows(drafts, byId) }
    : null, [budgetId, accountId, file, drafts, byId, tooLarge]);

  // A payee can be typed character by character. Wait for a pause before
  // checking the file again. Selection is absent from the wire rows.
  const [sent, setSent] = useState(batch);
  const typing = batch && sent && batch.accountId === sent.accountId && batch.budgetId === sent.budgetId &&
    batch.txns.some((txn, i) => txn.payee !== sent.txns[i]?.payee);
  useEffect(() => {
    if (!typing) {
      setSent(batch);
      return;
    }
    const timer = setTimeout(() => setSent(batch), 250);
    return () => clearTimeout(timer);
  }, [batch, typing]);
  const query = usePreviewImportTransactionsQuery((typing ? sent : batch) ?? skipToken, { refetchOnMountOrArgChange: true });

  // Keep the active editor mounted during a recheck, never across files or
  // accounts. Only a complete response for the current batch enables import.
  const [last, setLast] = useState<Pick<PreviewInput, 'budgetId' | 'accountId' | 'file'> & { preview: ImportPreview }>();
  const current = typing ? undefined : query.currentData;
  useEffect(() => {
    if (current) setLast({ budgetId, accountId, file, preview: current });
    else if (!file || !accountId || !budgetId) setLast(undefined);
  }, [current, budgetId, accountId, file]);
  const previous = last && last.budgetId === budgetId && last.accountId === accountId && last.file === file ? last.preview : undefined;
  const preview = current ?? previous;
  const review = useMemo(() => reviewRows(drafts ?? [], preview, group), [drafts, preview, group]);
  const complete = !!batch && current?.rows?.length === batch.txns.length;
  const failed = !!batch && !typing && (query.isError || (query.isSuccess && !query.isFetching && !complete));
  const ready = complete && !failed && !query.isFetching;
  return {
    ...review,
    ready,
    error: tooLarge
      ? t('review.tooLarge', { limit: STATEMENT_BATCH_LIMIT })
      : failed ? apiErrorMessage(query.error, t('review.checkFailed')) : null,
    checking: !!batch && !failed && !ready,
    retry: failed ? query.refetch : null,
    selected: ready ? review.included.map(({ index }) => batch.txns[index]) : [],
  };
}
