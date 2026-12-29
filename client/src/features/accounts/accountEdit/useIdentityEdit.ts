/** Drafts and saving of the bank-details section (rules in ./identity.logic). */
import { useEffect, useState } from 'react';

import { useGetAccountIdentityQuery, useSetAccountIdentityMutation } from '@/budget/data/api';
import type { IdentityField } from '@shared/domain/account-identity';
import { identityForm, settledDraft, type IdentityDrafts } from './identity.logic';

export type IdentityEditState = ReturnType<typeof useIdentityEdit>;

export function useIdentityEdit(accountId: string | null, budgetId: string) {
  const query = useGetAccountIdentityQuery({ budgetId, accountId: accountId ?? '' }, { skip: accountId === null });
  const [setIdentity, { isLoading: saving }] = useSetAccountIdentityMutation();
  const [drafts, setDrafts] = useState<IdentityDrafts>({});
  // A half-typed number is not an error yet: the message waits until the field is left.
  const [focused, setFocused] = useState<IdentityField | null>(null);

  useEffect(() => {
    setDrafts({});
    setFocused(null);
  }, [accountId]);

  /** Move the focus: every field left behind shows its text as it will be saved. */
  const focus = (next: IdentityField | null) => {
    setFocused(next);
    setDrafts((d) =>
      Object.fromEntries((Object.keys(d) as IdentityField[]).map((field) => [field, field === next ? d[field]! : settledDraft(field, d[field]!)])),
    );
  };

  const identity = query.currentData ?? null;
  const form = identity ? identityForm(identity, drafts) : null;

  return {
    identity,
    form,
    drafts,
    focused,
    saving,
    loadFailed: query.isError && identity === null,
    retry: () => void query.refetch(),
    setDraft: (field: IdentityField, text: string) => setDrafts((d) => ({ ...d, [field]: text })),
    focus,
    invalid: form !== null && Object.keys(form.errors).length > 0,
    /** Sends the changed fields; nothing to send is a success. Throws the request's error. */
    save: async () => {
      if (accountId === null || !form || form.changed.length === 0) return;
      await setIdentity({ budgetId, accountId, edit: form.edit }).unwrap();
    },
  };
}
