/**
 * Old `metadata` renaming rules and the field rules they become, on the database in DATABASE_URL (it is in the API image; needs
 * migration 0022):
 *
 *   bun src/rename-rules.ts report    what converting would do with each rule that is still an expression (writes nothing)
 *   bun src/rename-rules.ts convert   convert them (the worker does this at start)
 *
 * The output names people's payees, documents and accounts.
 */
import { convertMetadataRules } from './budget';
import { configureDb, pool } from './core/db';

const [command, ...rest] = process.argv.slice(2);
if ((command !== 'report' && command !== 'convert') || rest.length > 0) {
  console.error('usage: bun src/rename-rules.ts report | convert');
  process.exit(2);
}
configureDb({ connectionString: process.env.DATABASE_URL ?? '' });

const { converted, not_converted: notConverted, ...counts } = await convertMetadataRules(pool, { dryRun: command === 'report', final: true });
for (const rule of converted) {
  console.log(`converted\t${rule.budget_id}\t${rule.payee_name}\t${rule.old_condition}\t${rule.new_condition}\t${rule.rows_before} rows`);
}
for (const rule of notConverted) {
  const rows = rule.rows_after === null ? `${rule.rows_before} rows` : `${rule.rows_before} rows, a field rule would take ${rule.rows_after}`;
  console.log(`not converted\t${rule.budget_id}\t${rule.payee_name}\t${rule.old_condition}\t${rule.reason}\t${rows}`);
}
console.log(JSON.stringify({ converted: converted.length, not_converted: notConverted.length, ...counts }));
await pool.end();
process.exit(counts.failed > 0 ? 1 : 0);
