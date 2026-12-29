/** The transaction of a person's own write, which may meet a bank sync or another person on the same rows. */
import type { Pool, PoolClient } from 'pg';

import { withTransaction } from '../../core/db';
import { syncRunning } from './rename-apply';

/**
 * Well under Postgres's deadlock_timeout (1 s): when a person's write and a sync wait for each other, the person's gives up
 * before the server looks for a deadlock, so it is never the sync that is cancelled.
 */
const LOCK_WAIT = '300ms';
const RETRY_FOR_MS = 30_000;

/**
 * `withTransaction` for a write a person asked for: a lock that is not free in time (55P03), or a deadlock with another person
 * (40P01), rolls everything back and runs `body` again, for up to 30 s; then 409 `bank_sync_running`. `body` must do nothing
 * outside its transaction.
 */
export async function withPersonWrite<T>(db: Pick<Pool, 'connect'>, body: (client: PoolClient) => Promise<T>): Promise<T> {
  const giveUpAt = Date.now() + RETRY_FOR_MS;
  for (;;) {
    try {
      return await withTransaction(db, async (client) => {
        await client.query(`SET LOCAL lock_timeout = '${LOCK_WAIT}'`);
        return body(client);
      });
    } catch (err) {
      const { code } = err as { code?: string };
      if (code !== '55P03' && code !== '40P01') throw err;
      if (Date.now() >= giveUpAt) throw syncRunning();
      await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 100));
    }
  }
}
