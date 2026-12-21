/**
 * Wiring of the Transfers tab (budget-8l4p, budget-zxip): the server's payee
 * cards regrouped by counterparty metadata, the "Assigned" list of steps that
 * can still be taken back, and the bulk answers on a card — Transfer (sets the
 * payee's transfer answer, links every row with a real match, and for a
 * metadata group also saves the metadata rule plus its text fallback on the
 * chosen account's transfer payee), Not a transfer (clears the answer and
 * marks the rows dismissed), and the explicit, default-off "Create the other
 * side" for unmatched rows. Each answer rides a toast with Undo.
 */

import { useEffect, useMemo, useState } from 'react';

import {
  useAddPayeeRenameRuleMutation,
  useCreateTransferPeersMutation,
  useGetAccountsQuery,
  useGetTransferAssignmentsQuery,
  useGetTransferPayeesQuery,
  useLazyGetPayeeRenameRulesQuery,
  useMarkTransfersMutation,
  useRemovePayeeRenameRuleMutation,
  useSetPayeeAnswerMutation,
  useUndoTransferAssignmentMutation,
  type RenameRuleBody,
  type TransferAssignment,
  type TransferPayeeGroup,
} from '@/budget/data/api';
import type { PayeeAnswer } from '@shared/domain/payees';
import type { TransferToastState } from '@/features/transfers';
import { apiErrorCode, apiErrorMessage } from '@/platform/api/baseQuery';

import { t } from './i18n';
import {
  groupRuleDrafts,
  groupRulesToRemove,
  groupTransferRows,
  isMetadataGroup,
  isUnmatchedRow,
  payeeCount,
  type TransferGroupView,
} from './transferPayees.logic';

const NO_GROUPS: readonly TransferPayeeGroup[] = [];
const NO_ASSIGNMENTS: readonly TransferAssignment[] = [];

export function useTransferPayees({ budgetId, active = false }: { budgetId: string | null; active?: boolean }) {
  const scope = { budgetId: budgetId ?? '' };
  // The payee cards also feed the tab badge on every tab; assignments and accounts only matter on this tab.
  const query = useGetTransferPayeesQuery(scope, { skip: !budgetId });
  const assignmentsQuery = useGetTransferAssignmentsQuery(scope, { skip: !budgetId || !active });
  const accountsQuery = useGetAccountsQuery(scope, { skip: !budgetId || !active });
  const [setAnswer] = useSetPayeeAnswerMutation();
  const [addRule] = useAddPayeeRenameRuleMutation();
  const [removeRule] = useRemovePayeeRenameRuleMutation();
  const [getRules] = useLazyGetPayeeRenameRulesQuery();
  const [createPeers] = useCreateTransferPeersMutation();
  const [mark] = useMarkTransfersMutation();
  const [undoAssignmentMutation] = useUndoTransferAssignmentMutation();

  const sourceGroups = query.data ?? NO_GROUPS;
  const groups = useMemo(() => groupTransferRows(sourceGroups), [sourceGroups]);
  const assignments = assignmentsQuery.data ?? NO_ASSIGNMENTS;

  const [toast, setToast] = useState<TransferToastState | null>(null);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), toast.undo ? 10_000 : 3500);
    return () => clearTimeout(id);
  }, [toast]);

  // The label, lead and empty note count the folded cards the tab renders, not the raw payee cards.
  const header = useMemo(() => payeeCount(groups), [groups]);

  const undoStep = async (assignmentId: string): Promise<void> => {
    if (!budgetId) return;
    try {
      await undoAssignmentMutation({ ...scope, assignmentId }).unwrap();
      setToast({ text: t('transferPayee.undone') });
    } catch (err) {
      setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
    }
  };

  /** Add the group's metadata rules (and text fallbacks) to the account's transfer payee; returns what was created. */
  const saveRules = async (group: TransferGroupView, transferPayeeId: string): Promise<{ payeeId: string; ruleId: string }[]> => {
    const drafts = groupRuleDrafts(group);
    const wanted = [
      ...drafts.metadata.map((condition) => ({ match_type: 'metadata' as const, condition })),
      ...drafts.text.map((condition) => ({ match_type: 'contains' as const, condition })),
    ];
    const created: { payeeId: string; ruleId: string }[] = [];
    try {
      for (const rule of wanted) {
        try {
          const row = await addRule({ ...scope, payeeId: transferPayeeId, rule }).unwrap();
          created.push({ payeeId: transferPayeeId, ruleId: row.id });
        } catch (err) {
          // Already saved by an earlier step or another payee: keep it, do not undo it later.
          if (apiErrorCode(err) === 'rename_rule_exists') continue;
          throw err;
        }
      }
    } catch (err) {
      await Promise.all(
        created.map(({ payeeId, ruleId }) =>
          removeRule({ ...scope, payeeId, ruleId })
            .unwrap()
            .catch(() => undefined),
        ),
      );
      throw err;
    }
    return created;
  };

  /** Set the transfer answer on every payee in the group, collecting the recorded steps. */
  const answerPayees = async (
    group: TransferGroupView,
    accountId: string | null,
  ): Promise<{ assignmentIds: string[]; linked: number; unmatched: number }> => {
    const answer: PayeeAnswer = { kind: 'transfer', account_id: accountId };
    const assignmentIds: string[] = [];
    let linked = 0;
    let unmatched = 0;
    try {
      for (const payee of group.payees) {
        const res = await setAnswer({ ...scope, payeeId: payee.payee_id, answer }).unwrap();
        if (res.assignment_id) assignmentIds.push(res.assignment_id);
        linked += res.filled;
        unmatched += res.unmatched;
      }
    } catch (err) {
      await Promise.all(assignmentIds.map((id) => undoAssignmentMutation({ ...scope, assignmentId: id }).unwrap().catch(() => undefined)));
      throw err;
    }
    return { assignmentIds, linked, unmatched };
  };

  /**
   * "Transfer" (or "Rows with this metadata are transfers with <account>"):
   * sets the payee answer(s) and links every row with a real match. A
   * counterparty group first saves the metadata rule on the chosen account's
   * transfer payee, so future rows keep arriving as transfers.
   */
  const transfer = async (group: TransferGroupView, accountId: string | null): Promise<boolean> => {
    if (!budgetId) return false;
    let createdRules: { payeeId: string; ruleId: string }[] = [];
    try {
      if (isMetadataGroup(group)) {
        const account = accountsQuery.data?.find((a) => a.id === accountId);
        if (!accountId || !account?.transfer_payee_id) throw new Error('transfer payee missing');
        createdRules = await saveRules(group, account.transfer_payee_id);
      }
      const res = await answerPayees(group, accountId);
      const undo = () => {
        void (async () => {
          try {
            for (const id of res.assignmentIds) await undoAssignmentMutation({ ...scope, assignmentId: id }).unwrap();
            for (const rule of createdRules) await removeRule({ ...scope, ...rule }).unwrap();
            setToast({ text: t('transferPayee.undone') });
          } catch (err) {
            setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
          }
        })();
      };
      setToast({
        text: t('transferPayee.answerToast', { linked: res.linked, unmatched: res.unmatched }),
        ...(res.assignmentIds.length > 0 || createdRules.length > 0 ? { undo } : {}),
      });
      return true;
    } catch (err) {
      await Promise.all(createdRules.map(({ payeeId, ruleId }) => removeRule({ ...scope, payeeId, ruleId }).unwrap().catch(() => undefined)));
      setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
      return false;
    }
  };

  /**
   * "Not a transfer": an ordinary payee needing a category; its waiting rows
   * stop being asked as transfers. A metadata group also removes the metadata
   * rule and text fallback saved on the chosen account's transfer payee, so
   * future rows stop matching that account; undo puts them back.
   */
  const notTransfer = async (group: TransferGroupView, accountId: string | null): Promise<boolean> => {
    if (!budgetId || group.rows.length === 0) return false;
    const ids = group.rows.map((r) => r.transaction_id);
    const previous = group.payees
      .filter((p) => p.answer?.kind === 'transfer')
      .map((p) => ({ payeeId: p.payee_id, answer: p.answer as PayeeAnswer }));
    const removedRules: { payeeId: string; rule: RenameRuleBody }[] = [];
    /** Re-add a rule this action removed; a concurrent duplicate is the same rule, so keep it. */
    const restoreRule = async (entry: { payeeId: string; rule: RenameRuleBody }) => {
      try {
        await addRule({ ...scope, payeeId: entry.payeeId, rule: entry.rule }).unwrap();
      } catch (err) {
        if (apiErrorCode(err) !== 'rename_rule_exists') throw err;
      }
    };
    try {
      if (isMetadataGroup(group) && accountId) {
        const account = accountsQuery.data?.find((a) => a.id === accountId);
        const transferPayeeId = account?.transfer_payee_id;
        if (transferPayeeId) {
          const rules = await getRules({ budgetId, payeeId: transferPayeeId }, false).unwrap();
          for (const rule of groupRulesToRemove(group, rules)) {
            await removeRule({ ...scope, payeeId: transferPayeeId, ruleId: rule.id }).unwrap();
            removedRules.push({
              payeeId: transferPayeeId,
              rule: { match_type: rule.match_type, condition: rule.condition },
            });
          }
        }
      }
      for (const p of previous) await setAnswer({ ...scope, payeeId: p.payeeId, answer: null }).unwrap();
      await mark({ ...scope, transactionIds: ids, state: 'dismissed' }).unwrap();
      const undo = () => {
        void (async () => {
          try {
            await mark({ ...scope, transactionIds: ids, state: null }).unwrap();
            for (const p of previous) await setAnswer({ ...scope, payeeId: p.payeeId, answer: p.answer }).unwrap();
            for (const entry of removedRules) await restoreRule(entry);
            setToast({ text: t('transferPayee.undone') });
          } catch (err) {
            setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
          }
        })();
      };
      setToast({ text: t('transferPayee.notTransferToast', { count: ids.length }), undo });
      return true;
    } catch (err) {
      await Promise.all(removedRules.map((entry) => restoreRule(entry).catch(() => undefined)));
      setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
      return false;
    }
  };

  /** "Create the other side": only for unmatched rows of each payee in the group, in the chosen account (default off). */
  const createGroupPeers = async (group: TransferGroupView, accountId: string, accountName: string): Promise<boolean> => {
    if (!budgetId) return false;
    const byPayee = new Map<string, string[]>();
    for (const row of group.rows) {
      if (!isUnmatchedRow(row)) continue;
      byPayee.set(row.payee_id, [...(byPayee.get(row.payee_id) ?? []), row.transaction_id]);
    }
    if (byPayee.size === 0) return false;
    const assignmentIds: string[] = [];
    let created = 0;
    try {
      for (const [payeeId, transactionIds] of byPayee) {
        const res = await createPeers({ ...scope, payeeId, accountId, transactionIds }).unwrap();
        assignmentIds.push(res.assignment_id);
        created += res.created;
      }
    } catch (err) {
      await Promise.all(assignmentIds.map((id) => undoAssignmentMutation({ ...scope, assignmentId: id }).unwrap().catch(() => undefined)));
      setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
      return false;
    }
    const undo = () => {
      void (async () => {
        try {
          for (const id of assignmentIds) await undoAssignmentMutation({ ...scope, assignmentId: id }).unwrap();
          setToast({ text: t('transferPayee.undone') });
        } catch (err) {
          setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
        }
      })();
    };
    setToast({
      text: t('transferPayee.peersToast', { count: created, account: accountName }),
      undo,
    });
    return true;
  };

  return {
    groups,
    assignments,
    header,
    loading: query.isLoading || (active && assignmentsQuery.isLoading),
    failed: query.isError,
    retry: () => {
      void query.refetch();
      if (active) {
        void assignmentsQuery.refetch();
        void accountsQuery.refetch();
      }
    },
    transfer,
    notTransfer,
    createPeers: createGroupPeers,
    undoAssignment: (id: string) => void undoStep(id),
    toast,
    closeToast: () => setToast(null),
  };
}

export type TransferPayeesState = ReturnType<typeof useTransferPayees>;
