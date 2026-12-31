import { useState } from 'react';

import type { CategoryRow } from '@/budget/data/rows';

import { categoryCreator, type NewCategory } from './categoryCreator';
import { useAppDispatch } from './hooks';

/** Create a category from a picker (`categoryCreator`). Rejects when it could not; the caller shows why. */
export function useCreateCategory() {
  const dispatch = useAppDispatch();
  const [create] = useState(() => categoryCreator(dispatch));
  const [pending, setPending] = useState(0);

  const createCategory = async (category: NewCategory): Promise<CategoryRow> => {
    setPending((n) => n + 1);
    try {
      return await create(category);
    } finally {
      setPending((n) => n - 1);
    }
  };

  return { createCategory, creating: pending > 0 };
}
