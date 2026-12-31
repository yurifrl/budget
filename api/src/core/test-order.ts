/** Test support: puts two pieces of work in a fixed order by what the database says, not by how long either takes. */
import { Client } from 'pg';

import { pool } from './db';

type Step = () => Promise<void>;
type Query = (this: unknown, ...args: unknown[]) => unknown;

/**
 * Asks `around` about every promise query of the process; the steps it returns run before the query is sent and after it is
 * answered, and the caller of the query waits for them. Returns what puts the client back.
 */
export function interceptQueries(around: (sql: string, values: readonly unknown[]) => { before?: Step; after?: Step } | undefined): () => void {
  const client = Client.prototype as unknown as { query: Query };
  const original = client.query;
  client.query = function (...args) {
    const steps = typeof args[0] === 'string' && typeof args.at(-1) !== 'function' ? around(args[0], Array.isArray(args[1]) ? args[1] : []) : undefined;
    if (!steps) return original.apply(this, args);
    return (async () => {
      await steps.before?.();
      const result = await original.apply(this, args);
      await steps.after?.();
      return result;
    })();
  };
  return () => void (client.query = original);
}

/** Resolves once `work` is done, whatever came of it, or a query of this database waits for a lock: nothing else may wait for one. */
export async function blockedOrDone(work: Promise<unknown>): Promise<void> {
  let done = false;
  const end = () => void (done = true);
  work.then(end, end);
  while (!done) {
    const { rowCount } = await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' LIMIT 1");
    if (rowCount) return;
    await Bun.sleep(10);
  }
}
