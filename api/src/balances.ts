/**
 * Compares every account's stored balances with the sum of its transactions, and the two sides of every transfer, on the database in DATABASE_URL (it is in the API
 * image). Read only: nothing is repaired.
 *
 *   bun src/balances.ts check
 *
 * One line per account or transfer that differs, amounts in milliunits. A working balance typed by hand differs too and is not a fault: it
 * books no transaction, and nothing records that it was typed. Reconciling the account to its real balance settles either case.
 */
import { findBalanceDrift, findUnequalTransfers } from './budget';
import { configureDb, pool, withTransaction } from './core/db';

if (process.argv[2] !== 'check' || process.argv.length > 3) {
  console.error('usage: bun src/balances.ts check');
  process.exit(2);
}
configureDb({ connectionString: process.env.DATABASE_URL ?? '' });
const [found, transfers] = await withTransaction(pool, async (client) => {
  await client.query('SET TRANSACTION READ ONLY');
  return [await findBalanceDrift(client), await findUnequalTransfers(client)] as const;
});
console.log('budget\taccount\tname\tstored cleared\tstored uncleared\tcleared rows\tuncleared rows\ttotal off by');
for (const a of found) {
  const off = a.cleared + a.uncleared - a.ledger_cleared - a.ledger_uncleared;
  console.log([a.budget_id, a.account_id, a.name + (a.closed ? ' (closed)' : ''), a.cleared, a.uncleared, a.ledger_cleared, a.ledger_uncleared, off].join('\t'));
}
console.log(`accounts whose balance differs from their transactions: ${found.length}`);
for (const t of transfers) console.log(`transfer ${t.transaction_id} / ${t.other_id} of budget ${t.budget_id}: ${t.amount} and ${t.other_amount}`);
console.log(`transfers whose two sides are not equal: ${transfers.length}`);
await pool.end();
