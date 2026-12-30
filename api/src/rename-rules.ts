/**
 * Old `metadata` renaming rules and the field rules they become, on the database in DATABASE_URL (it is in the API image; both need its
 * migrations):
 *
 *   bun src/rename-rules.ts report    what converting would do with each rule that is still an expression, and what judging every
 *                                     rule from an expression on the typed columns would change (writes nothing)
 *   bun src/rename-rules.ts convert   convert them (the worker does this at start)
 *
 * The JSON of the bank data cannot be deleted (budget-wsl8) before `report` says "0 differences" and "0 of these rules cannot be answered
 * by the columns", and somebody has looked at the rules listed as "not met": they held for no row since the counting began. The summary names nobody. The details under it name people's payees, documents and accounts.
 */
import { conversionSummary, convertMetadataRules, differingRules, typedRulesReport, typedRulesSummary, unmetRules } from './budget';
import { configureDb, pool } from './core/db';

const WAITING_SHOWN = 50;

const [command, ...rest] = process.argv.slice(2);
if ((command !== 'report' && command !== 'convert') || rest.length > 0) {
  console.error('usage: bun src/rename-rules.ts report | convert');
  process.exit(2);
}
configureDb({ connectionString: process.env.DATABASE_URL ?? '' });

const result = await convertMetadataRules(pool, { dryRun: command === 'report', final: true });
console.log(conversionSummary(result));
const typed = command === 'report' ? await typedRulesReport(pool) : null;
if (typed) for (const line of typedRulesSummary(typed)) console.log(line);

const details: string[] = [];
for (const rule of result.converted) {
  details.push(`converts\t${rule.budget_id}\t${rule.payee_name}\t${rule.old_condition}\t${rule.new_condition}\t${rule.rows_before} rows before, ${rule.rows_after} after`);
}
for (const rule of result.not_converted) {
  const rows = rule.rows_after === null ? `${rule.rows_before} rows` : `${rule.rows_before} rows, ${rule.rows_after} on the typed columns`;
  details.push(`does not\t${rule.budget_id}\t${rule.payee_name}\t${rule.old_condition}\t${rule.reason}\t${rows}`);
}
if (typed) {
  const counts = ({ takes, loses, other_payee }: { takes: number; loses: number; other_payee: number }) => `takes ${takes}, loses ${loses}, another payee ${other_payee}`;
  for (const rule of differingRules(typed)) {
    const since = rule.since ? `judged since ${rule.since.at}: ${counts(rule.since)}` : 'no row judged since';
    const why = rule.unanswered ? `\tthe columns cannot answer it: ${rule.unanswered}` : '';
    details.push(`differs\t${rule.budget_id}\t${rule.payee_name}\t${rule.expression}\tstored rows: ${counts(rule.stored)}\t${since}${why}`);
  }
  // All of them wait before a backfill has run; the few that stay after it are the ones to look at.
  for (const row of typed.waiting.slice(0, WAITING_SHOWN)) details.push(`not filled\t${row.budget_id}\ttransaction ${row.transaction_id}`);
  if (typed.waiting.length > WAITING_SHOWN) details.push(`not filled\tand ${typed.waiting.length - WAITING_SHOWN} more rows`);
  for (const rule of unmetRules(typed)) {
    details.push(`not met\t${rule.budget_id}\t${rule.payee_name}\t${rule.expression}\theld for ${rule.stored.held} stored rows, none since`);
  }
  for (const row of typed.moved_rows) {
    details.push(
      `whose row\t${row.budget_id}\t${row.date}\t${row.amount / 1000}\t${row.text ?? ''}\tsent as ${row.sent.join(', ')}\tnow ${row.payee_now ?? '(nobody)'}\twould be ${row.payee_then ?? '(nobody)'}; ${row.expression}`,
    );
  }
}
if (details.length > 0) console.log(['\nDetails (names, documents and accounts):', ...details].join('\n'));
await pool.end();
process.exit(result.failed > 0 ? 1 : 0);
