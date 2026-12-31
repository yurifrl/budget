import { useMemo } from 'react';

import { useGetTransferPayeesQuery, useGetTransferSuggestionsQuery } from '@/budget/data/api';
import { bankSection } from '@/features/transfers';

import { groupTransferRows } from './transferPayees.logic';

/** How many cards the Transfers tab has (a row is on one of them only); undefined until both lists were read. */
export function useTransferCardCount(budgetId: string | null): number | undefined {
  const scope = { budgetId: budgetId ?? '' };
  const { currentData: suggestions } = useGetTransferSuggestionsQuery(scope, { skip: !budgetId });
  const { currentData: payees } = useGetTransferPayeesQuery(scope, { skip: !budgetId });
  return useMemo(() => suggestions && payees && bankSection(suggestions).listed.length + groupTransferRows(payees).length, [suggestions, payees]);
}
