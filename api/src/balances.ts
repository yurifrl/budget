/**
 * Read-only checks of the database in DATABASE_URL (it is in the API image). Nothing is repaired; amounts are in milliunits.
 *
 *   bun src/balances.ts check
 *
 * Compares every account's stored balances with the sum of its transactions, and the two sides of every transfer: one line per account
 * or transfer that differs. A working balance typed by hand differs too and is not a fault: it books no transaction, and nothing
 * records that it was typed. Reconciling the account to its real balance settles either case.
 *
 *   bun src/balances.ts closed-accounts
 *
 * Counts only, no names and no amounts: closed accounts that show zero although their transactions do not add up to it, because
 * closing one with money booked no adjustment before budget-alb2. To repair one: reopen it, reconcile it with 0 typed as the
 * balance ("Yes, it matches" books nothing), close it.
 *
 *   bun src/balances.ts stuck-payees
 *
 * Lists, per budget, the rows still on a payee that was merged into another and deleted (budget-pamj).
 * Undoing that merge is not a repair for these rows alone: it also moves back every other row the merge moved, and it does nothing
 * while the kept payee is deleted, so rows marked "(deleted too)" stay stuck.
 */
import type { PoolClient } from 'pg';

import { countClosedAccounts, findBalanceDrift, findRowsOnMergedPayees, findUnequalTransfers } from './budget';
import { configureDb, pool, withTransaction } from './core/db';

const ROWS_PER_BUDGET = 50;

async function check(client: PoolClient): Promise<void> {
  const found = await findBalanceDrift(client);
  const transfers = await findUnequalTransfers(client);
  console.log('budget\taccount\tname\tstored cleared\tstored uncleared\tcleared rows\tuncleared rows\ttotal off by');
  for (const a of found) {
    const off = a.cleared + a.uncleared - a.ledger_cleared - a.ledger_uncleared;
    console.log([a.budget_id, a.account_id, a.name + (a.closed ? ' (closed)' : ''), a.cleared, a.uncleared, a.ledger_cleared, a.ledger_uncleared, off].join('\t'));
  }
  console.log(`accounts whose balance differs from their transactions: ${found.length}`);
  for (const t of transfers) console.log(`transfer ${t.transaction_id} / ${t.other_id} of budget ${t.budget_id}: ${t.amount} and ${t.other_amount}`);
  console.log(`transfers whose two sides are not equal: ${transfers.length}`);
}

async function closedAccounts(client: PoolClient): Promise<void> {
  const n = await countClosedAccounts(client);
  console.log(`closed accounts: ${n.closed}`);
  console.log(`balance zero, transactions not: ${n.off_cash + n.off_card + n.off_outside_plan} in ${n.budgets_off} budgets`);
  console.log(`  cash accounts, in Ready to Assign: ${n.off_cash}`);
  console.log(`  cards: ${n.off_card}`);
  console.log(`  outside the plan: ${n.off_outside_plan}`);
  console.log(`closed with a balance that is not zero: ${n.with_money}`);
}

async function stuckPayees(client: PoolClient): Promise<void> {
  const found = await findRowsOnMergedPayees(client, ROWS_PER_BUDGET);
  let total = 0;
  for (const budgetId of new Set(found.map((r) => r.budget_id))) {
    const rows = found.filter((r) => r.budget_id === budgetId);
    const { budget_rows: count, budget_deleted_rows: deleted } = rows[0]!;
    total += count;
    console.log(`budget ${budgetId}: ${count} rows on a merged payee, ${deleted} of them deleted rows`);
    console.log('transaction\tdate\tamount\tpayee before the merge\tmerged into');
    for (const r of rows) {
      const into = (r.merged_into ?? '(unknown)') + (r.merged_into_deleted ? ' (deleted too)' : '');
      console.log([r.transaction_id + (r.deleted ? ' (deleted row)' : ''), r.date, r.amount, r.payee_before ?? '(unknown)', into].join('\t'));
    }
    if (count > rows.length) console.log(`only the newest ${rows.length} of ${count} rows are listed`);
  }
  console.log(`rows on a merged payee, all budgets: ${total} rows`);
}

const commands: Record<string, (client: PoolClient) => Promise<void>> = { check, 'closed-accounts': closedAccounts, 'stuck-payees': stuckPayees };
const command = Object.hasOwn(commands, process.argv[2] ?? '') ? commands[process.argv[2]!] : undefined;
if (!command || process.argv.length > 3) {
  console.error('usage: bun src/balances.ts check | closed-accounts | stuck-payees');
  process.exit(2);
}
configureDb({ connectionString: process.env.DATABASE_URL ?? '' });
await withTransaction(pool, async (client) => {
  await client.query('SET TRANSACTION READ ONLY');
  await command(client);
});
await pool.end();
