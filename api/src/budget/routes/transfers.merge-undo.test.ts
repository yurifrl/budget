/**
 * Undoing a payee merge also corrects the payee a linked row remembers, so taking the link apart later gives the row its own payee,
 * whatever the order of the steps (budget-7zo9). On Postgres, through the operations.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';

import budget from '..';
import { cleanupFixtures, newAccount, newBudget, newPayee, newTransaction, type BudgetFixture } from '../../categorize/testing';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';

let b: BudgetFixture;
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', { id: b.userId, email: 'merge-undo@syscd.local', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

describe.skipIf(!dbReady)('undoing a payee merge and the payee a linked row remembers (budget-7zo9)', () => {
  let nubank: string;
  let pix: string;
  let own: string;
  let kept: string;
  let day = 0;

  const ok = async (name: string, input: Record<string, unknown>) => {
    const res = await op(name, { budget_id: b.budgetId, ...input });
    expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
    return res.json;
  };
  /** Two rows that can be linked; `payeeId` is the payee of the second one, whose fate the tests follow. */
  const pair = async (payeeId: string) => {
    const date = `2026-06-${String(++day).padStart(2, '0')}`;
    const amount = 10_000 * day;
    return {
      mine: await newTransaction({ budgetId: b.budgetId, accountId: b.accountId, payeeId: pix, amount: -amount, date }),
      theirs: await newTransaction({ budgetId: b.budgetId, accountId: nubank, payeeId, amount, date }),
    };
  };
  type Pair = Awaited<ReturnType<typeof pair>>;
  const link = (p: Pair) => ok('budget_transfers_link', { links: [{ transaction_id: p.mine, counterpart_id: p.theirs }] });
  const unlink = (p: Pair) => ok('budget_transfers_unlink', { transaction_ids: [p.mine] });
  const merge = async (id: string, targetId: string): Promise<string> => {
    await ok('budget_payees_merge', { id, target_id: targetId });
    return (await pool.query<{ id: string }>('select id from payee_merges where budget_id = $1 and target_id = $2 and sources @> $3::jsonb', [b.budgetId, targetId, JSON.stringify([{ id }])])).rows[0]!.id;
  };
  const undoMerge = (mergeId: string) => ok('budget_payees_merge_undo', { merge_id: mergeId });
  const choose = (id: string, payeeId: string) => ok('budget_transactions_update', { id, patch: { payee_id: payeeId } });
  const payeeOf = async (id: string) =>
    (await pool.query<{ name: string }>('select p.name from transactions t join payees p on p.id = t.payee_id where t.id = $1', [id])).rows[0]?.name;
  const linked = async (p: Pair) =>
    (await pool.query<{ to: string | null }>('select transfer_transaction_id as to from transactions where id = $1', [p.mine])).rows[0]!.to === p.theirs;

  beforeEach(async () => {
    b = await newBudget('7zo9');
    nubank = await newAccount(b.budgetId, 'Nubank');
    pix = await newPayee(b.budgetId, 'Pix');
    own = await newPayee(b.budgetId, 'Joana A');
    kept = await newPayee(b.budgetId, 'Joana B');
    day = 0;
  });
  afterAll(cleanupFixtures);

  it('linked before the merge', async () => {
    const p = await pair(own);
    await link(p);
    const m = await merge(own, kept);
    await undoMerge(m);
    expect(await linked(p)).toBe(true);
    await unlink(p);
    expect(await payeeOf(p.theirs)).toBe('Joana A');
  });

  it('linked after the merge', async () => {
    const p = await pair(own);
    const m = await merge(own, kept);
    await link(p);
    expect(await undoMerge(m)).toMatchObject({ restored_transactions: 0, restored_rows: 1 });
    expect(await linked(p)).toBe(true);
    await unlink(p);
    expect(await payeeOf(p.theirs)).toBe('Joana A');
  });

  it('unlinked while the merge stands: the kept payee, and its own once the merge is undone', async () => {
    const p = await pair(own);
    const m = await merge(own, kept);
    await link(p);
    await unlink(p);
    expect(await payeeOf(p.theirs)).toBe('Joana B');
    await undoMerge(m);
    expect(await payeeOf(p.theirs)).toBe('Joana A');
  });

  it('a pair a category answer took apart and its undo linked again after the merge', async () => {
    const p = await pair(own);
    await ok('budget_payees_set_answer', { id: pix, answer: { kind: 'transfer', account_id: null } });
    expect(await linked(p)).toBe(true);
    const given = await ok('budget_payees_set_answer', { id: pix, answer: { kind: 'category', category_id: b.food } });
    expect(await linked(p)).toBe(false);
    const m = await merge(own, kept);
    expect(await ok('budget_transfers_assignment_undo', { assignment_id: given.assignment_id })).toMatchObject({ pairs_left_apart: 0 });
    expect(await linked(p)).toBe(true);
    await undoMerge(m);
    await unlink(p);
    expect(await payeeOf(p.theirs)).toBe('Joana A');
  });

  it('a payee chosen after the merge stays, and so does the kept payee on a row the merge did not move', async () => {
    const other = await newPayee(b.budgetId, 'Marina');
    const [changed, always] = [await pair(own), await pair(kept)];
    const m = await merge(own, kept);
    await choose(changed.theirs, other);
    await link(changed);
    await link(always);
    expect(await undoMerge(m)).toMatchObject({ restored_rows: 0 });
    await unlink(changed);
    await unlink(always);
    expect(await payeeOf(changed.theirs)).toBe('Marina');
    expect(await payeeOf(always.theirs)).toBe('Joana B');
  });

  it('several payees merged at once: each row gets its own', async () => {
    const second = await newPayee(b.budgetId, 'Joana C');
    const [p, q] = [await pair(own), await pair(second)];
    const { merge_id } = await ok('budget_payees_merge_many', { source_ids: [own, second], target_id: kept });
    await link(p);
    await link(q);
    expect(await undoMerge(merge_id)).toMatchObject({ restored_payees: 2, restored_rows: 2 });
    await unlink(p);
    await unlink(q);
    expect([await payeeOf(p.theirs), await payeeOf(q.theirs)]).toEqual(['Joana A', 'Joana C']);
  });

  it('merged twice in a row: each undo goes back one step', async () => {
    const last = await newPayee(b.budgetId, 'Joana C');
    const p = await pair(own);
    const first = await merge(own, kept);
    const then = await merge(kept, last);
    await link(p);
    await undoMerge(then);
    await undoMerge(first);
    await unlink(p);
    expect(await payeeOf(p.theirs)).toBe('Joana A');
  });

  it('undone twice: the second time changes nothing, also not a payee chosen in between', async () => {
    const p = await pair(own);
    const m = await merge(own, kept);
    await link(p);
    await undoMerge(m);
    await unlink(p);
    await choose(p.theirs, kept);
    await link(p);
    expect(await undoMerge(m)).toMatchObject({ restored_payees: 0, restored_transactions: 0, restored_rows: 0 });
    await unlink(p);
    expect(await payeeOf(p.theirs)).toBe('Joana B');
  });

  it('a payee that cannot come back, its name taken since: the link keeps the kept payee', async () => {
    const p = await pair(own);
    const m = await merge(own, kept);
    await link(p);
    await newPayee(b.budgetId, 'Joana A');
    expect(await undoMerge(m)).toMatchObject({ restored_payees: 0, restored_rows: 0 });
    await unlink(p);
    expect(await payeeOf(p.theirs)).toBe('Joana B');
  });
});
