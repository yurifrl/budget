/**
 * Jobs worker entrypoint: the Temporal worker + the outbox relay. Boot never
 * depends on Temporal being up — both loops keep retrying while it is down and
 * runs stay `queued` in the ledger meanwhile.
 *
 *   TEMPORAL_ADDRESS    host:port (default localhost:7233)
 *   TEMPORAL_NAMESPACE  default `default` locally; `budget` in prod
 *   TEMPORAL_TASK_QUEUE default `budget-jobs`
 *   JOBS_INSTANCE_ID    deployment/environment id stamped on runs (default `budget-local`)
 */
import { hostname } from 'node:os';

import { configureDb, pool } from './core/db';
import { runMigrations } from './core/migrate';
import { configureSecretsFromEnv } from './secrets-env';
import { createConnectionsActivities } from './connections/activities';
import { createCategorizeActivities } from './categorize/activities';
import { configureJevEnv } from './jev';
import { configureFeatureDefaultsFromEnv } from './features';
import { loadDevEnvFile } from './env-file';
// Registers the `categorize_run` job type so the relay resolves its workflow.
import './categorize/job';
import {
  configurePluggyEnv,
  CONNECTIONS_SWEEP_CRON,
  CONNECTIONS_SWEEP_SCHEDULE_ID,
  PLUGGY_ACTIVITIES_PER_SECOND,
  PLUGGY_QUEUE_SUFFIX,
} from './connections';
import { createLedgerActivities } from './jobs/activities';
import { configureJobs, createTemporalClient, startRelay } from './jobs';
import { startWorkerHost } from './jobs/worker-host';
import { backfillBankIdentity, backfillBankIdentityOnce } from './connections';
import { backfillStatementRows, conversionSummary, convertMetadataRules, findBalanceDrift, findUnequalTransfers } from './budget';

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
});

loadDevEnvFile(process.env);

configureDb({ connectionString: process.env.DATABASE_URL ?? '' });

const address = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
const namespace = process.env.TEMPORAL_NAMESPACE || 'default';
const taskQueue = process.env.TEMPORAL_TASK_QUEUE || 'budget-jobs';
const instanceId = process.env.JOBS_INSTANCE_ID || 'budget-local';
const workerId = `${hostname()}:${process.pid}`;

configurePluggyEnv(process.env);
configureJevEnv(process.env);
// Dev-only feature defaults (DEV_FEATURES_ON), e.g. the shared Jev key.
configureFeatureDefaultsFromEnv(process.env);
// Same master key as the API: the sync activities decrypt users' own provider secrets.
configureSecretsFromEnv(process.env);
await runMigrations();

configureJobs({ instanceId, taskQueue });
const temporal = createTemporalClient({ address, namespace, taskQueue });

// trackedAttempt is stripped from the Temporal-visible bag; features that
// write attempts (connections) receive it by injection instead.
const { trackedAttempt, ...ledgerActivities } = createLedgerActivities(pool, workerId);
const activities = {
  ...ledgerActivities,
  ...createConnectionsActivities(pool, trackedAttempt),
  ...createCategorizeActivities(pool, trackedAttempt),
};

const worker = startWorkerHost({
  address,
  namespace,
  taskQueue,
  activities,
  // Provider-calling activities run on their own queue so the ~1/s limit
  // (shared across pods, enforced server-side) never throttles ledger writes.
  activityQueues: [
    { taskQueue: `${taskQueue}${PLUGGY_QUEUE_SUFFIX}`, maxTaskQueueActivitiesPerSecond: PLUGGY_ACTIVITIES_PER_SECOND },
  ],
  onConnected: async () => {
    await temporal.ensureRetentionSchedule();
    await temporal.ensureSchedule({ scheduleId: CONNECTIONS_SWEEP_SCHEDULE_ID, workflowType: 'connectionsSweep', cron: CONNECTIONS_SWEEP_CRON });
  },
});
const relay = startRelay({ pool, starter: temporal.starter, instanceId, defaultTaskQueue: taskQueue });
console.log(`jobs worker ${workerId} up (instance=${instanceId}, ${namespace}/${taskQueue} @ ${address})`);

// Rows imported before migration 0014 get their typed columns from the stored JSON. In the background, and free once done:
// it reads only the rows still missing them.
const bankFilled = backfillBankIdentity(pool)
  .then((done) => console.log(`bank identity backfill: ${JSON.stringify(done)}`))
  .catch((err: unknown) => console.error('bank identity backfill failed; it runs again at the next start:', err));
// The same for rows imported from statement files: missing columns are added, and the other party is read again.
const statementsFilled = backfillStatementRows(pool)
  .then((done) => console.log(`statement backfill: ${JSON.stringify(done)}`))
  .catch((err: unknown) => console.error('statement backfill failed; it runs again at the next start:', err));
// Then the old `metadata` renaming rules become field rules, where the filled rows prove it (`src/rename-rules.ts report`).
// What it is about to do is logged first, so the log says what changed even when the conversion itself stops midway.
const convertRules = async (final: boolean) => {
  try {
    const plan = await convertMetadataRules(pool, { final, dryRun: true });
    if (plan.converted.length + plan.not_converted.length + plan.waiting + plan.failed === 0) return;
    console.log(`metadata rules, about to convert: ${conversionSummary(plan)}`);
    console.log(`metadata rules, done: ${conversionSummary(await convertMetadataRules(pool, { final }))}`);
  } catch (err) {
    console.error('metadata rule conversion failed; it runs again at the next start:', err);
  }
};
void Promise.all([bankFilled, statementsFilled]).then(() => convertRules(false));
// Balances that writers racing each other left wrong before budget-zrgt: reported once per start, never repaired (`src/balances.ts`).
void findBalanceDrift(pool)
  .then((found) =>
    console.log(
      `balance check: ${found.length} accounts differ from their transactions${found.length ? ' (a balance typed by hand also does), as stored minus transactions: ' : ''}` +
        found.map((a) => `${a.account_id} cleared ${a.cleared - a.ledger_cleared} uncleared ${a.uncleared - a.ledger_uncleared}`).join('; '),
    ),
  )
  .catch((err: unknown) => console.error('balance check failed:', err));
void findUnequalTransfers(pool)
  .then((found) =>
    console.log(
      `transfer check: ${found.length} transfers whose two sides are not equal${found.length ? ': ' : ''}` +
        found.map((t) => `${t.transaction_id} ${t.amount} / ${t.other_id} ${t.other_amount}`).join('; '),
    ),
  )
  .catch((err: unknown) => console.error('transfer check failed:', err));
// Once per database, over every row. Late, so that no worker of the version before is still writing rows its way; a worker that
// stops earlier leaves it to the next one.
const ONCE_AFTER_MS = 15 * 60_000;
setTimeout(() => {
  void backfillBankIdentityOnce(pool)
    .then((done) => done && console.log(`one-time full bank identity backfill: ${JSON.stringify(done)}`))
    .catch((err: unknown) => console.error('one-time full bank identity backfill failed; it runs again after the next start:', err))
    .then(() => convertRules(true));
}, ONCE_AFTER_MS);

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.allSettled([relay.stop(), worker.stop()]);
  await pool.end().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
