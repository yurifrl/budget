import { budgetApi } from '@/budget/data/api';
import { groupFlags } from '@/budget/data/mapping';
import type { CategoryRow } from '@/budget/data/rows';
import { groupIdForNewCategory } from '@/domain/pickable';

import type { AppDispatch } from './hooks';

/** A request that never answers must not keep Save waiting, nor the next category. */
const LIMIT_MS = 20_000;

export interface NewCategory {
  budgetId: string;
  groups: Parameters<typeof groupIdForNewCategory>[0];
  name: string;
  sortOrder: number;
}

interface Request<T> {
  unwrap: () => Promise<T>;
  abort: () => void;
}

/**
 * Creates categories where nobody chose a group (the rule is `groupIdForNewCategory`), one at a time: two split legs created
 * together must not each make a group. Each one has `limitMs` for all its requests, then rejects and sends nothing more. A request without a
 * sure answer may have reached the server all the same, so the next try for that name looks for the category before it makes one.
 */
export function categoryCreator(dispatch: AppDispatch, limitMs = LIMIT_MS): (category: NewCategory) => Promise<CategoryRow> {
  const unanswered = new Set<string>();

  const create = async ({ budgetId, groups, name, sortOrder }: NewCategory): Promise<CategoryRow> => {
    const key = JSON.stringify([budgetId, name]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort = () => {};
    const tooLate = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('creating the category took too long'));
        abort();
        // The server may have done it all the same: read again, so the picker offers it instead of making a second one.
        dispatch(budgetApi.util.invalidateTags([{ type: 'Groups', id: budgetId }, { type: 'Categories', id: budgetId }]));
      }, limitMs);
    });
    const send = <T>(request: Request<T>): Promise<T> => {
      abort = () => request.abort();
      return Promise.race([request.unwrap(), tooLate]);
    };
    const { getGroups, getCategories, addGroup, addCategory } = budgetApi.endpoints;
    try {
      const groupId = await groupIdForNewCategory(groups, {
        listGroups: async () => (await send(dispatch(getGroups.initiate({ budgetId }, { forceRefetch: true, subscribe: false })))).map(groupFlags),
        createGroup: (groupName) => send(dispatch(addGroup.initiate({ budgetId, name: groupName, onlyIfNone: true }, { track: false }))),
      });
      if (unanswered.has(key)) {
        const rows = await send(dispatch(getCategories.initiate({ budgetId }, { forceRefetch: true, subscribe: false })));
        const made = rows.find((row) => row.group_id === groupId && row.name === name);
        unanswered.delete(key);
        if (made) return made;
      }
      return await send(dispatch(addCategory.initiate({ budgetId, groupId, name, sortOrder }, { track: false })));
    } catch (err) {
      // Only a 4xx says for sure that it was not made: a proxy can send a 502 or 504 after the server made it.
      const { status } = err as { status?: unknown };
      if (!(typeof status === 'number' && status >= 400 && status < 500)) unanswered.add(key);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };

  let last: Promise<unknown> = Promise.resolve();
  return (category) => {
    const result = last.then(() => create(category));
    last = result.catch(() => undefined);
    return result;
  };
}
