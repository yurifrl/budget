import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { newId } from '@shared/id';

import { pool } from '../core/db';
import { dbReady } from '../core/test-gate';
import { findUnfilledBudgets, unfilledWarning } from './unfilled';

const [user, budget, account, row] = [newId(), newId(), newId(), newId()];
const ALL = 'bank-identity-backfill-all-3';
const listed = async () => (await findUnfilledBudgets(pool)).includes(budget);
const record = (name: string) => pool.query("INSERT INTO one_time_jobs (name, result) VALUES ($1, '{}')", [name]);
const forget = (name: string) => pool.query('DELETE FROM one_time_jobs WHERE name = $1', [name]);

beforeAll(async () => {
  if (!dbReady) return;
  await pool.query("INSERT INTO users (id, email, role) VALUES ($1, 'unfilled@columns.test', 'user')", [user]);
  await pool.query("INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, 'unfilled', $2)", [budget, user]);
  await pool.query("INSERT INTO accounts (id, budget_id, name, type, account_group) VALUES ($1, $2, 'A', 'checking', 'CASH')", [account, budget]);
  await pool.query("INSERT INTO transactions (id, budget_id, account_id, date, amount, import_id) VALUES ($1, $2, $3, '2026-01-02', -1, 'pluggy:1')", [row, budget, account]);
});
afterAll(async () => {
  if (!dbReady) return;
  await pool.query('DELETE FROM budgets WHERE id = $1', [budget]);
  await pool.query('DELETE FROM users WHERE id = $1', [user]);
});

describe.skipIf(!dbReady)('a database the bank columns were never filled in', () => {
  test('is named by its budgets, not when its rows are newer than the columns or the backfill is on record', async () => {
    expect(await listed()).toBe(false);

    await pool.query("UPDATE transactions SET created_at = '2026-01-02' WHERE id = $1", [row]);
    expect(await listed()).toBe(true);
    for (const name of [ALL, `${ALL}:${budget}`]) {
      await record(name);
      expect(await listed()).toBe(false);
      await forget(name);
    }
    await record(`${ALL}:${newId()}`);
    expect(await listed()).toBe(true);
    await pool.query('DELETE FROM one_time_jobs WHERE name LIKE $1', [`${ALL}:%`]);

    // Typed by hand: no bank ever said anything about it.
    await pool.query('UPDATE transactions SET import_id = NULL WHERE id = $1', [row]);
    expect(await listed()).toBe(false);
  });
});

test('the warning names the budgets; without any there is none', () => {
  expect(unfilledWarning([])).toBeNull();
  expect(unfilledWarning(['a', 'b'])).toContain('2 budgets were imported before their bank columns existed and were never filled: a, b.');
});
