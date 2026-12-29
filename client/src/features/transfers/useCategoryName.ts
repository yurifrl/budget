/** The name of a category id of the active budget, also one that was deleted since. */
import { useMemo } from 'react';

import { displaySystemName } from '@/domain/systemNames';
import { useBudgetModel } from '@/state/useBudgetModel';

import { t } from './i18n';

export function useCategoryName(): (id: string) => string {
  const { budget } = useBudgetModel();
  return useMemo(() => {
    const names = new Map([...(budget?.categories ?? []), ...(budget?.deletedCategories ?? [])].map((c) => [c.id, c.name]));
    return (id: string) => {
      const name = names.get(id);
      return name ? displaySystemName(name) : t('identity.unknownCategory');
    };
  }, [budget]);
}
