/**
 * Bank identity maintenance on the database in DATABASE_URL (it is in the API image; needs migration 0019):
 *
 *   bun src/bank-identity.ts report           key paths of the stored bank JSON with their columns, and coverage (read only)
 *   bun src/bank-identity.ts backfill         fill the rows still missing their columns (the worker does this at start)
 *   bun src/bank-identity.ts backfill --all   go over every row, after a change in how the object is read
 *
 * `backfill` also does the statement files, `--all` or not: missing rows are added and each other party is read again.
 */
import { backfillStatementRows } from './budget';
import { bankIdentityReport, backfillBankIdentity } from './connections';
import { configureDb, pool, withTransaction } from './core/db';

const [command, flag] = process.argv.slice(2);
if (!['report', 'backfill'].includes(command ?? '') || (flag !== undefined && !(command === 'backfill' && flag === '--all'))) {
  console.error('usage: bun src/bank-identity.ts report | backfill [--all]');
  process.exit(2);
}
configureDb({ connectionString: process.env.DATABASE_URL ?? '' });

let failed = false;
if (command === 'backfill') {
  const done = await backfillBankIdentity(pool, { all: flag === '--all' });
  console.log(JSON.stringify(done));
  const statements = await backfillStatementRows(pool);
  console.log(`statement files: ${JSON.stringify(statements)}`);
  failed = done.failed > 0 || statements.failed > 0;
} else {
  const report = await withTransaction(pool, async (client) => {
    await client.query('SET TRANSACTION READ ONLY');
    return bankIdentityReport(client);
  });
  console.log(`${report.objects} stored Pluggy objects\n\nfilled\tpresent\tpath\tcolumn`);
  for (const { path, present, filled, column } of report.paths) {
    const home = filled === 0 ? `always null${column ? ` (${column})` : ''}` : (column ?? 'NO COLUMN');
    console.log(`${filled}\t${present}\t${path}\t${home}`);
  }
  console.log(`\nfilled paths without a column: ${report.unmodelled.join(', ') || 'none'}`);
  console.log(`objects with another party: ${report.other_party.objects}, of which stored: ${report.other_party.rows} (${report.other_party.swapped} with the sides swapped); the rest did not show which side is ours`);
  for (const account of report.accounts) console.log(`account ${account.id} ${account.name}: ${account.fields.join(', ') || 'no identity'}`);
}
await pool.end();
process.exit(failed ? 1 : 0);
