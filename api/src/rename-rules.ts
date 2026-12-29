/**
 * Old `metadata` renaming rules and the field rules they become, on the database in DATABASE_URL (it is in the API image; `convert`
 * needs migration 0023, `report` runs on a copy from before 0022 too):
 *
 *   bun src/rename-rules.ts report    what converting would do with each rule that is still an expression (writes nothing)
 *   bun src/rename-rules.ts convert   convert them (the worker does this at start)
 *
 * The JSON of the bank data cannot be deleted (budget-wsl8) while `report` finds an old rule: it prints "0 old rules: ..." when there is
 * none left. The first line counts, and names nobody. The details under it name people's payees, documents and accounts.
 */
import { conversionSummary, convertMetadataRules } from './budget';
import { configureDb, pool } from './core/db';

const [command, ...rest] = process.argv.slice(2);
if ((command !== 'report' && command !== 'convert') || rest.length > 0) {
  console.error('usage: bun src/rename-rules.ts report | convert');
  process.exit(2);
}
configureDb({ connectionString: process.env.DATABASE_URL ?? '' });

const result = await convertMetadataRules(pool, { dryRun: command === 'report', final: true });
console.log(conversionSummary(result));
if (result.converted.length + result.not_converted.length > 0) console.log('\nDetails (names, documents and accounts):');
for (const rule of result.converted) {
  const notes = [
    `${rule.rows_before} rows before, ${rule.rows_after} after`,
    ...(rule.rows_own_side ? [`${rule.rows_own_side} held through your own side`] : []),
    ...(rule.rows_undecided ? [`${rule.rows_undecided} whose other party is not known`] : []),
  ];
  console.log(`converts\t${rule.budget_id}\t${rule.payee_name}\t${rule.old_condition}\t${rule.new_condition}\t${notes.join(', ')}`);
}
for (const rule of result.not_converted) {
  const rows = rule.rows_after === null ? `${rule.rows_before} rows` : `${rule.rows_before} rows, a field rule would take ${rule.rows_after}`;
  console.log(`does not\t${rule.budget_id}\t${rule.payee_name}\t${rule.old_condition}\t${rule.reason}\t${rows}`);
}
await pool.end();
process.exit(result.failed > 0 ? 1 : 0);
