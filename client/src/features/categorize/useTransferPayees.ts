/**
 * Wiring of the Transfers tab (budget-8l4p, budget-zxip): the server's payee
 * cards regrouped by counterparty, the "Assigned" list of steps that
 * can still be taken back, and the bulk answers on a card — Transfer (links the
 * card's rows with a real match, and for a counterparty group also saves a rule
 * on the bank data on the chosen account's transfer payee), Not a transfer
 * (marks the rows dismissed). They are for the card's rows only; a card that is
 * a whole payee sets and clears the payee's standing answer instead. Also
 * the explicit, default-off "Create the other side" for unmatched rows. Each answer rides a toast with Undo.
 */

import { useMemo } from 'react';

import {
  useAddPayeeRenameRuleMutation,
  useAnswerTransferRowsMutation,
  useCreateTransferPeersMutation,
  useGetAccountsQuery,
  useGetTransferAssignmentsQuery,
  useGetPayeesWithTransfersQuery,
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
import type { PayeeAdminRow } from '@/budget/data/rows';
import type { PayeeAnswer } from '@shared/domain/payees';
import type { TransferToastState } from '@/features/transfers';
import { apiErrorCode, apiErrorMessage } from '@/platform/api/baseQuery';

import { t } from './i18n';
import {
  canSaveRule,
  groupRuleDrafts,
  groupRulesToRemove,
  groupTransferRows,
  otherSidePlan,
  peersResultText,
  payeeCount,
  type TransferGroupView,
} from './transferPayees.logic';

const NO_GROUPS: readonly TransferPayeeGroup[] = [];
const NO_PAYEES: readonly PayeeAdminRow[] = [];
const NO_ASSIGNMENTS: readonly TransferAssignment[] = [];

export function useTransferPayees({
  budgetId,
  active = false,
  showToast: setToast,
}: {
  budgetId: string | null;
  active?: boolean;
  /** The page's one toast, shared with the matches by identity. */
  showToast: (toast: TransferToastState) => void;
}) {
  const scope = { budgetId: budgetId ?? '' };
  // The payee cards also feed the tab badge on every tab; assignments and accounts only matter on this tab.
  const query = useGetTransferPayeesQuery(scope, { skip: !budgetId });
  const assignmentsQuery = useGetTransferAssignmentsQuery(scope, { skip: !budgetId || !active });
  const accountsQuery = useGetAccountsQuery(scope, { skip: !budgetId || !active });
  const payeesQuery = useGetPayeesWithTransfersQuery(scope, { skip: !budgetId || !active });
  const [setAnswer] = useSetPayeeAnswerMutation();
  const [answerRows] = useAnswerTransferRowsMutation();
  const [addRule] = useAddPayeeRenameRuleMutation();
  const [removeRule] = useRemovePayeeRenameRuleMutation();
  const [getRules] = useLazyGetPayeeRenameRulesQuery();
  const [createPeers] = useCreateTransferPeersMutation();
  const [mark] = useMarkTransfersMutation();
  const [undoAssignmentMutation] = useUndoTransferAssignmentMutation();

  const sourceGroups = query.data ?? NO_GROUPS;
  const payees = payeesQuery.data ?? NO_PAYEES;
  const groups = useMemo(() => groupTransferRows(sourceGroups, payees), [sourceGroups, payees]);
  const assignments = assignmentsQuery.data ?? NO_ASSIGNMENTS;

  // The label, lead and empty note count the folded cards the tab renders, not the raw payee cards.
  const header = useMemo(() => payeeCount(groups), [groups]);

  const undoStep = async (assignmentId: string): Promise<void> => {
    if (!budgetId) return;
    try {
      const { pairs_left_apart: apart } = await undoAssignmentMutation({ ...scope, assignmentId }).unwrap();
      setToast({ text: apart > 0 ? t('transferPayee.undoneApart', { count: apart }) : t('transferPayee.undone') });
    } catch (err) {
      setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
    }
  };

  /** Add the group's rules to the account's transfer payee; returns what was created. */
  const saveRules = async (group: TransferGroupView, transferPayeeId: string): Promise<{ payeeId: string; ruleId: string }[]> => {
    const drafts = groupRuleDrafts(group);
    const wanted = [
      ...drafts.field.map((condition) => ({ match_type: 'field' as const, condition })),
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

  /** Give the answer: for the payee when the card is the whole payee, else for the card's rows only. */
  const answer = async (group: TransferGroupView, accountId: string | null): Promise<{ assignmentId: string | null; text: string }> => {
    if (group.answersPayee) {
      const res = await setAnswer({ ...scope, payeeId: group.payees[0]!.payee_id, answer: { kind: 'transfer', account_id: accountId } }).unwrap();
      return { assignmentId: res.assignment_id, text: t('transferPayee.answerToast', { linked: res.filled, unmatched: res.unmatched }) };
    }
    const transactionIds = group.rows.map((row) => row.transaction_id).filter((id) => group.linked.has(id));
    const res = transactionIds.length > 0 ? await answerRows({ ...scope, transactionIds }).unwrap() : { assignment_id: null, linked: 0 };
    return { assignmentId: res.assignment_id, text: t('transferPayee.cardToast', { linked: res.linked, left: group.rows.length - res.linked }) };
  };

  /**
   * "Transfer" (or "Always a transfer with <account>"):
   * links the card's rows with a real match (`answer`). A
   * counterparty group first saves its rule on the chosen account's
   * transfer payee, so future rows keep arriving as transfers.
   */
  const transfer = async (group: TransferGroupView, accountId: string | null): Promise<boolean> => {
    if (!budgetId) return false;
    let createdRules: { payeeId: string; ruleId: string }[] = [];
    try {
      if (canSaveRule(group)) {
        const account = accountsQuery.data?.find((a) => a.id === accountId);
        if (!accountId || !account?.transfer_payee_id) throw new Error('transfer payee missing');
        createdRules = await saveRules(group, account.transfer_payee_id);
      }
      const { assignmentId, text } = await answer(group, accountId);
      const undo = () => {
        void (async () => {
          try {
            if (assignmentId) await undoAssignmentMutation({ ...scope, assignmentId }).unwrap();
            for (const rule of createdRules) await removeRule({ ...scope, ...rule }).unwrap();
            setToast({ text: t('transferPayee.undone') });
          } catch (err) {
            setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
          }
        })();
      };
      setToast({
        text,
        ...(assignmentId || createdRules.length > 0 ? { undo } : {}),
      });
      return true;
    } catch (err) {
      await Promise.all(createdRules.map(({ payeeId, ruleId }) => removeRule({ ...scope, payeeId, ruleId }).unwrap().catch(() => undefined)));
      setToast({ text: apiErrorMessage(err, t('transferPayee.actionFailed')) });
      return false;
    }
  };

  /**
   * "Not a transfer": the card's rows need a category and stop being asked as
   * transfers. A card that is a whole payee also clears the payee's answer; its linked pairs stay. It also removes the chosen account's
   * rules that take these rows (`groupRulesToRemove`), so future rows stop
   * matching that account; undo puts them back as they were.
   */
  const notTransfer = async (group: TransferGroupView, accountId: string | null): Promise<boolean> => {
    if (!budgetId || group.rows.length === 0) return false;
    const ids = group.rows.map((r) => r.transaction_id);
    const previous = (group.answersPayee ? group.payees : [])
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
      if (accountId) {
        const account = accountsQuery.data?.find((a) => a.id === accountId);
        const transferPayeeId = account?.transfer_payee_id;
        if (transferPayeeId) {
          const rules = await getRules({ budgetId, payeeId: transferPayeeId }, false).unwrap();
          for (const rule of groupRulesToRemove(group, rules)) {
            await removeRule({ ...scope, payeeId: transferPayeeId, ruleId: rule.id }).unwrap();
            removedRules.push({ payeeId: transferPayeeId, rule: rule.restore });
          }
        }
      }
      for (const p of previous) await setAnswer({ ...scope, payeeId: p.payeeId, answer: null }).unwrap();
      await mark({ ...scope, transactionIds: ids, state: 'dismissed' }).unwrap();
      const undo = () => {
        void (async () => {
          try {
            // The answer first: it links no marked row, so a pair that waited for the person waits again.
            for (const p of previous) await setAnswer({ ...scope, payeeId: p.payeeId, answer: p.answer }).unwrap();
            await mark({ ...scope, transactionIds: ids, state: null }).unwrap();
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

  /** "Create the other side": only for the rows `otherSidePlan` gives, in the chosen account (default off). */
  const createGroupPeers = async (group: TransferGroupView, accountId: string, accountName: string): Promise<boolean> => {
    if (!budgetId) return false;
    const byPayee = new Map<string, string[]>();
    for (const row of otherSidePlan(group).create) {
      byPayee.set(row.payee_id, [...(byPayee.get(row.payee_id) ?? []), row.transaction_id]);
    }
    if (byPayee.size === 0) return false;
    const assignmentIds: string[] = [];
    let created = 0;
    let skipped = 0;
    try {
      for (const [payeeId, transactionIds] of byPayee) {
        const res = await createPeers({ ...scope, payeeId, accountId, transactionIds }).unwrap();
        if (res.assignment_id) assignmentIds.push(res.assignment_id);
        created += res.created;
        skipped += res.skipped;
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
      text: peersResultText({ created, skipped }, accountName),
      ...(assignmentIds.length > 0 ? { undo } : {}),
    });
    return true;
  };

  return {
    budgetId: scope.budgetId,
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
  };
}

export type TransferPayeesState = ReturnType<typeof useTransferPayees>;
