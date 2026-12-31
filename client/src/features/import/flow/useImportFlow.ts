/**
 * State and actions of the import-transactions page: the flow reducer
 * (pick → mapping → preview), the payee association pools and the file /
 * mapping / import handlers. The account is `useImportAccount`; a file from
 * the picker and one shared by another app both enter through `receiveFile`.
 */

import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useIsFocused, useRouter } from 'expo-router';

import { apiErrorMessage } from '@/platform/api/baseQuery';
import { useService } from '@/platform/di/ServiceContext';
import { pickImportFile, type PickedImportFile } from '@/platform/import/pickImportFile';
import { pendingImportFile } from '@/platform/import/sharedFile';
import { usePendingImportFile } from '@/platform/import/usePendingImportFile';

import {
  useGetAccountsQuery,
  useGetPayeesQuery,
  useImportTransactionsMutation,
  useSetPayeeRenameRuleMutation,
} from '@/budget/data/api';
import {
  emptyMapping,
  ImportMappingStoreToken,
  makeDraftRows,
  parseMappedCsv,
  parseStatementFile,
  sniffDelimiter,
  type CsvMapping,
  type DraftImportRow,
  type ImportMappingStore,
} from '../parsers';
import { useBudgetModel } from '@/state/useBudgetModel';
import { t } from '../i18n';
import { fileSummary } from './fileSummary.logic';
import {
  headerColumnCount,
  importFlowReducer,
  initialImportFlow,
  parsedOutcome,
  payeeOptions as toPayeeOptions,
  payeesById,
  pendingRules,
  reviewPage,
  type ReviewGroup,
  startingMapping,
  visiblePayees as toVisiblePayees,
} from './importFlow.logic';
import { parserMessage } from './parserMessages';
import { useImportAccount } from './useImportAccount';
import { useImportPreview } from './useImportPreview';

export type ImportFlow = ReturnType<typeof useImportFlow>;

export function useImportFlow(
  initialAccountId: string | undefined,
  /** The page shows its own result instead of going back after an import. */
  { showsResult }: { showsResult: boolean },
) {
  const router = useRouter();
  const { budgetId } = useBudgetModel();
  const scope = { budgetId: budgetId ?? '' };
  const accounts = useGetAccountsQuery(scope, { skip: !budgetId });
  const payees = useGetPayeesQuery(scope, { skip: !budgetId });
  const [importTxns] = useImportTransactionsMutation();
  const [setRenameRule] = useSetPayeeRenameRuleMutation();
  const mappingStore: ImportMappingStore = useService(ImportMappingStoreToken);

  const [flow, dispatch] = useReducer(importFlowReducer, undefined, initialImportFlow);
  const { fileName, stage, rawText, mapping, mappingNote, drafts, summary, issues, handMapped, page, importing, imported, rulesError, error } = flow;
  const [payeesOpen, setPayeesOpen] = useState(false);
  const { account, chooseAccount, remember } = useImportAccount({
    budgetId,
    accounts: accounts.data,
    linkedId: initialAccountId,
    summary,
    idle: stage === 'pick' || imported !== null,
  });
  const importingNow = useRef(importing);
  importingNow.current = importing;

  // Visible payees for the per-row association dropdown (hidden payees
  // vanish from pickers; deleted rows are inert history).
  const payeeOptions = useMemo(() => toPayeeOptions(payees.data ?? []), [payees.data]);
  const payeeById = useMemo(() => payeesById(payees.data ?? []), [payees.data]);
  const review = useImportPreview({
    budgetId, accountId: imported ? undefined : account?.id, file: summary, drafts, byId: payeeById, group: flow.group,
  });

  // Auto-selection pool (same visibility filter as the dropdown): statement
  // text that case-insensitively equals a payee name is pre-associated.
  const visiblePayees = useMemo(() => toVisiblePayees(payees.data ?? []), [payees.data]);

  // Pending associations: statement text → chosen payee name, shown so the
  // user sees what will be saved as rename rules (conflicts are dropped, and
  // payees that already carry a different rule keep their saved rule).
  const rules = useMemo(() => pendingRules(review.included.map(({ row }) => row), payeeById), [review.included, payeeById]);

  // Column count of the (suspected) header row drives the mapper dropdowns.
  const columnCount = useMemo(
    () => headerColumnCount(rawText, { delimiter: mapping.delimiter, headerRow: mapping.headerRow }),
    [rawText, mapping.delimiter, mapping.headerRow],
  );

  // Live re-parse while the user adjusts the mapping.
  const mapped = useMemo(
    () => (stage === 'mapping' && rawText ? parseMappedCsv(rawText, mapping, { metadata: true }) : null),
    [stage, rawText, mapping],
  );

  const lastFile = useRef(0);
  /**
   * The one way in for a file, wherever it comes from; null = nothing chosen.
   * An account chosen ahead of the first file is meant for it; one chosen for
   * a file that is being replaced is not carried over (`replaces`).
   */
  const receiveFile = async (load: () => Promise<PickedImportFile | null>, replaces: boolean) => {
    if (importingNow.current) return;
    const turn = ++lastFile.current;
    const accept = (file: PickedImportFile) => {
      if (replaces) chooseAccount(null);
      dispatch({ type: 'fileRead', name: file.name, text: file.text });
    };
    dispatch({ type: 'pickStarted' });
    try {
      const picked = await load();
      // A file that arrived meanwhile (a share while the picker was open) wins.
      if (!picked || turn !== lastFile.current || importingNow.current) return;
      const result = parseStatementFile(picked.name, picked, { metadata: true });
      const outcome = parsedOutcome(result);
      if (outcome === 'unrecognized') {
        // Unknown layout → column mapper, prefilled from this account's
        // saved mapping when there is one.
        const firstLine = picked.text.split('\n', 1)[0] ?? '';
        const base: CsvMapping = { ...emptyMapping(), delimiter: sniffDelimiter(firstLine) };
        const saved = account && !account.suggested && !replaces ? await mappingStore.load(account.id) : null;
        if (turn !== lastFile.current || importingNow.current) return;
        accept(picked);
        dispatch({ type: 'mappingNeeded', mapping: startingMapping(base, saved), note: saved ? t('mapping.savedNote') : null });
      } else if (outcome === 'empty') {
        // Nothing parsed out of the file — surface the parser's rejection
        // (unreadable XLS, unsupported legacy OFC, …) instead of an empty
        // review table.
        accept(picked);
        dispatch({
          type: 'fileRejected',
          error: result.errors.map(parserMessage).join('; '),
        });
      } else {
        accept(picked);
        dispatch({
          type: 'rowsReady',
          drafts: makeDraftRows(result.rows, visiblePayees),
          summary: fileSummary(result.rows),
          issues: result.errors,
          handMapped: false,
        });
      }
    } catch (err) {
      if (turn !== lastFile.current) return;
      dispatch({ type: 'pickFailed', error: apiErrorMessage(err, t('error.readFailed')) });
    }
  };

  const chooseFile = () => receiveFile(pickImportFile, stage !== 'pick');

  // A file shared by another app. Taken once this page is on screen in a
  // budget, and once the payees are here: the rows are associated with them
  // as they are parsed.
  const focused = useIsFocused();
  const shared = usePendingImportFile();
  const payeesSettled = payees.data !== undefined || payees.isError;
  useEffect(() => {
    if (!shared || !focused || !budgetId || !payeesSettled || importing) return;
    const file = pendingImportFile.take();
    if (!file) return;
    dispatch({ type: 'reviewReset' });
    chooseAccount(null);
    void receiveFile(file.read, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs per shared file, not per render's receiveFile
  }, [shared, focused, budgetId, payeesSettled, importing]);

  const setMapping = (next: CsvMapping) => dispatch({ type: 'mappingChanged', mapping: next });

  const confirmMapping = () => {
    if (!mapped || mapped.rows.length === 0) return;
    if (account) mappingStore.save(account.id, mapping);
    dispatch({
      type: 'rowsReady',
      drafts: makeDraftRows(mapped.rows, visiblePayees),
      summary: fileSummary(mapped.rows),
      issues: mapped.errors,
      handMapped: true,
    });
  };

  /** Reset the page so another file, for any account, can be imported. */
  const resetReview = () => {
    chooseAccount(null);
    dispatch({ type: 'reviewReset' });
  };

  const setGroup = (group: ReviewGroup) => dispatch({ type: 'groupSet', group });
  const pickAccount = (accountId: string) => {
    if (importing) return;
    chooseAccount(accountId);
    setGroup('new');
  };

  // Reducer update: a blur commit and the click that follows it (e.g.
  // pressing the amount's −/+ toggle) must not race on a stale drafts array.
  const patchDraft = (index: number, patch: Partial<DraftImportRow>) => dispatch({ type: 'draftPatched', index, patch });
  const setAllIncluded = (included: boolean) =>
    dispatch({ type: 'allIncluded', included, indices: new Set(review.fresh.map(({ index }) => index)) });
  const setPage = (next: number) => dispatch({ type: 'pageSet', page: next });

  const { pageCount, safePage, rows: pageRows } = reviewPage(review.visible, page);

  const runImport = async () => {
    if (!account || !review.selected.length || !budgetId || importing || imported) return;
    dispatch({ type: 'importStarted' });
    try {
      const result = await importTxns({
        budgetId,
        accountId: account.id,
        txns: review.selected,
      }).unwrap();
      dispatch({
        type: 'imported',
        outcome: {
          ...result,
          // The server reports only duplicates found since the preview.
          duplicates: review.duplicates.length + result.duplicates,
          account: { id: account.id, name: account.name },
          rulesSaved: 0,
        },
      });
      remember(account.id);
      if (handMapped) void mappingStore.save(account.id, mapping).catch(() => {});
      chooseAccount(null);
      let rulesOk = true;
      if (result.imported > 0 && rules.length > 0) {
        try {
          await Promise.all(
            rules.map((rule) =>
              setRenameRule({
                budgetId,
                payeeId: rule.payeeId,
                matchType: 'contains',
                condition: rule.condition,
              }).unwrap(),
            ),
          );
          dispatch({ type: 'rulesSaved', count: rules.length });
        } catch (err) {
          rulesOk = false;
          dispatch({
            type: 'rulesFailed',
            error: apiErrorMessage(err, t('error.rulesFailed')),
          });
        }
      }
      // Import (and any rename rules) persisted — back to where the user
      // came from. A rule-save failure keeps the page: it is told here.
      if (!showsResult && rulesOk) router.back();
    } catch (err) {
      dispatch({ type: 'importFailed', error: apiErrorMessage(err, t('error.importFailed')) });
    }
  };

  return {
    budgetId,
    accounts,
    account,
    pickAccount,
    fileName,
    /** Name of a shared file still being taken in. */
    incomingName: shared?.name ?? null,
    summary,
    issues,
    stage,
    rawText,
    mapping,
    setMapping,
    mappingNote,
    columnCount,
    mapped,
    confirmMapping,
    chooseFile,
    drafts,
    review,
    setGroup,
    pageCount,
    safePage,
    pageRows,
    setPage,
    patchDraft,
    setAllIncluded,
    payeeOptions,
    payeeById,
    rules,
    imported,
    importing,
    runImport,
    resetReview,
    rulesError,
    error,
    payeesOpen,
    setPayeesOpen,
  };
}
