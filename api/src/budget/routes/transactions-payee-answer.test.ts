/**
 * Payee standing category answers on statement import and the shared apply
 * helper (budget-oe8f): fresh uncategorized outflow rows take the payee's live
 * answer, a category from the file wins, inflows and payees without an answer
 * stay waiting, and split / transfer rows are left untouched.
 */
import { fillBankColumns } from '../../connections/testing';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Pool } from 'pg';

import type { IdentityUser } from '../../user';
import { applyPayeeCategoryAnswer } from '../domain/categorization';
import { newId } from '@shared/id';

// Static imports cannot work here: ../db.ts throws at module load when
// DATABASE_URL is unset, and everything below (pool, migrate, the route
// module) transitively requires it. Dynamic import inside try/catch keeps
// `bun test` green for DB-less environments.
let pool: Pool | null = null;
let dbReady = false;

try {
  const db = await import('../../core/db');
  pool = db.pool;
  await pool.query('SELECT 1');
  const schema = await pool.query<{ t: string | null }>(
    "select to_regclass('public.transactions')::text as t",
  );
  dbReady = schema.rows[0]?.t != null;
} catch {
  pool = null;
  dbReady = false;
}

const routeApp = (await import('./transactions')).default;
const app = new (await import('hono')).Hono();
app.onError((await import('../../core/validate')).httpOnError);

const testUserId = newId();
const testUser: IdentityUser = {
  id: testUserId,
  email: 'payee-answer-import-test@syscd.local',
  googleSub: null,
  role: 'user',
  status: 'active',
};
app.use('*', (c, next) => {
  c.set('user', testUser);
  return next();
});
app.route('/', routeApp);

const budgetId = newId();
const accountId = newId();
const peerAccountId = newId();

let foodCategoryId = '';
let otherCategoryId = '';

beforeAll(async () => {
  if (!dbReady || !pool) return;
  await (await import('../../core/migrate')).runMigrations();
  await pool.query(
    `INSERT INTO public.users (id, google_sub, email, role, status)
     VALUES ($1, null, $2, 'user', 'active')`,
    [testUserId, testUser.email],
  );
  await pool.query(
    'INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, $2, $3)',
    [budgetId, 'payee-answer-import-test', testUserId],
  );
  await pool.query(
    `INSERT INTO accounts (id, budget_id, name, type, account_group)
     VALUES ($1, $2, 'Payee Answer Checking', 'checking', 'CASH'),
            ($3, $2, 'Payee Answer Peer', 'checking', 'CASH')`,
    [accountId, budgetId, peerAccountId],
  );
  const group = await pool.query<{ id: string }>(
    `INSERT INTO category_groups (budget_id, name) VALUES ($1, 'Payee Answer Import') RETURNING id`,
    [budgetId],
  );
  const cats = await pool.query<{ id: string; name: string }>(
    `INSERT INTO categories (budget_id, group_id, name) VALUES ($1, $2, 'Food'), ($1, $2, 'Other') RETURNING id, name`,
    [budgetId, group.rows[0]!.id],
  );
  foodCategoryId = cats.rows.find((c) => c.name === 'Food')!.id;
  otherCategoryId = cats.rows.find((c) => c.name === 'Other')!.id;
  await pool.query(
    `INSERT INTO payees (budget_id, name, default_category_id) VALUES ($1, 'Padaria', $2), ($1, 'SemResposta', NULL)`,
    [budgetId, foodCategoryId],
  );
});

afterAll(async () => {
  if (!dbReady || !pool) return;
  await pool.query('DELETE FROM budgets WHERE id = $1', [budgetId]);
  await pool.query('DELETE FROM public.users WHERE id = $1', [testUserId]);
});

describe('payee standing answer on imported rows', () => {
  test.skipIf(!dbReady)('statement import fills new outflows, file category wins, inflow and unanswered payee stay waiting', async () => {
    const res = await app.request('/bulk', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        budget_id: budgetId,
        account_id: accountId,
        txns: [
          { date: '2025-06-01', payee: 'Padaria', memo: '', outflow: 12000, inflow: 0, category_id: null, import_id: 'pa-1' },
          {
            date: '2025-06-02',
            payee: 'Padaria',
            memo: '',
            outflow: 13000,
            inflow: 0,
            category_id: otherCategoryId,
            import_id: 'pa-2',
          },
          { date: '2025-06-03', payee: 'Padaria', memo: '', outflow: 0, inflow: 40000, category_id: null, import_id: 'pa-3' },
          { date: '2025-06-04', payee: 'SemResposta', memo: '', outflow: 9000, inflow: 0, category_id: null, import_id: 'pa-4' },
        ],
      }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ imported: 4, duplicates: 0 });

    const rows = await pool!.query<{ import_id: string; category_id: string | null }>(
      'SELECT import_id, category_id FROM transactions WHERE account_id = $1',
      [accountId],
    );
    const byImport = new Map(rows.rows.map((r) => [r.import_id, r.category_id]));
    expect(byImport.get('pa-1')).toBe(foodCategoryId);
    expect(byImport.get('pa-2')).toBe(otherCategoryId);
    expect(byImport.get('pa-3')).toBeNull();
    expect(byImport.get('pa-4')).toBeNull();
  });

  test.skipIf(!dbReady)('identified Pluggy refunds inherit the merchant category', async () => {
    const refund = await pool!.query<{id:string}>(`
      INSERT INTO transactions (budget_id, account_id, date, amount, payee_id)
      SELECT $1,$2,'2025-07-10',5000,id FROM payees WHERE budget_id=$1 AND name='Padaria' RETURNING id`,
      [budgetId,accountId]);
    const id=refund.rows[0]!.id;
    await pool!.query(`INSERT INTO connection_transactions
      (transaction_id,budget_id,provider,external_transaction_id,raw_payload)
      VALUES ($1,$2,'pluggy',$1,'{"operationType":"REFUND"}')`,[id,budgetId]);
    await fillBankColumns(pool!,[id]);
    await applyPayeeCategoryAnswer(pool!,budgetId,[id]);
    expect((await pool!.query('select category_id from transactions where id=$1',[id])).rows[0].category_id).toBe(foodCategoryId);
  });

  test.skipIf(!dbReady)('split parent and linked transfer rows are left untouched while a plain outflow takes the answer', async () => {
    const split = await pool!.query<{ id: string }>(
      `INSERT INTO transactions (budget_id, account_id, date, amount, payee_id, category_id)
       SELECT $1, $2, '2025-07-01', -5000, id, NULL FROM payees WHERE budget_id = $1 AND name = 'Padaria'
       RETURNING id`,
      [budgetId, accountId],
    );
    const splitId = split.rows[0]!.id;
    await pool!.query(
      `INSERT INTO subtransactions (budget_id, transaction_id, amount, category_id)
       VALUES ($1, $2, -5000, $3)`,
      [budgetId, splitId, foodCategoryId],
    );

    const transfer = await pool!.query<{ id: string }>(
      `INSERT INTO transactions (budget_id, account_id, date, amount, payee_id, category_id, transfer_account_id)
       SELECT $1, $2, '2025-07-02', -7000, id, NULL, $3 FROM payees WHERE budget_id = $1 AND name = 'Padaria'
       RETURNING id`,
      [budgetId, accountId, peerAccountId],
    );
    const transferId = transfer.rows[0]!.id;

    const plain = await pool!.query<{ id: string }>(
      `INSERT INTO transactions (budget_id, account_id, date, amount, payee_id, category_id)
       SELECT $1, $2, '2025-07-03', -8000, id, NULL FROM payees WHERE budget_id = $1 AND name = 'Padaria'
       RETURNING id`,
      [budgetId, accountId],
    );
    const plainId = plain.rows[0]!.id;

    await applyPayeeCategoryAnswer(pool!, budgetId, [splitId, transferId, plainId]);

    const rows = await pool!.query<{ id: string; category_id: string | null }>(
      'SELECT id, category_id FROM transactions WHERE id = ANY($1::text[])',
      [[splitId, transferId, plainId]],
    );
    const byId = new Map(rows.rows.map((r) => [r.id, r.category_id]));
    expect(byId.get(splitId)).toBeNull();
    expect(byId.get(transferId)).toBeNull();
    expect(byId.get(plainId)).toBe(foodCategoryId);
  });
});

test.skipIf(!dbReady)('manual choices teach once, edits stay exceptions, clearing enables relearning',async()=>{
 const row=await pool!.query(`insert into transactions(budget_id,account_id,date,amount,payee_id)
 select $1,$2,current_date,-5000,id from payees where name='SemResposta' and budget_id=$1 returning id,payee_id`,[budgetId,accountId]);
 const {id,payee_id}=row.rows[0];
 async function assign(category_id:string){
  const response=await app.request('/'+id,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({budget_id:budgetId,patch:{category_id}})});
  expect(response.status).toBe(204);
  const result=await pool!.query('select default_category_id from payees where id=$1',[payee_id]);
  return result.rows[0].default_category_id;
 }
 expect(await assign(foodCategoryId)).toBe(foodCategoryId);
 expect(await assign(otherCategoryId)).toBe(foodCategoryId);
 await pool!.query('update payees set default_category_id=null where id=$1',[payee_id]);
 expect(await assign(otherCategoryId)).toBe(otherCategoryId);
});
