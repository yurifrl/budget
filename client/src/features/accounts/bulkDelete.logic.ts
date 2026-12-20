/**
 * Bulk delete for the register's selection bar: one DELETE per row, at most
 * `limit` in flight. Firing every row at once (a 150-row selection) made the
 * API queue them on its database pool and on the account's balance lock;
 * the requests past the pool's connect timeout failed with a 500, the
 * failures were dropped, and the rows stayed in the register.
 */

/** Rows in flight at once: enough to be quick, far below the API's pool. */
export const BULK_DELETE_CONCURRENCY = 4;

/** A 404 means the row is already gone (deleted earlier, or as a transfer's other leg): done, not failed. */
export function isAlreadyGone(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 404;
}

/**
 * Delete every id through `deleteOne` (which rejects on failure) with at most
 * `limit` calls in flight. Never rejects: returns the ids that failed, in input order.
 */
export async function deleteEach(
  ids: readonly string[],
  deleteOne: (id: string) => Promise<unknown>,
  limit: number = BULK_DELETE_CONCURRENCY,
): Promise<string[]> {
  const failed = new Set<string>();
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next];
      next += 1;
      try {
        await deleteOne(id);
      } catch (err) {
        if (!isAlreadyGone(err)) failed.add(id);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, ids.length)) }, worker));
  return ids.filter((id) => failed.has(id));
}
