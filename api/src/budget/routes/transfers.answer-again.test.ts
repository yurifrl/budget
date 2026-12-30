/**
 * An answer never takes apart a pair that is already linked, unless it contradicts it (budget-kgyk). `budget_payees_set_answer` is
 * what the Transfers page calls for a card that is a whole payee, and what installed apps call on every card. On Postgres,
 * through the operations, in the order the page and the apps send them.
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
  c.set('user', { id: b.userId, email: 'kgyk@syscd.local', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

type Answer = { kind: 'transfer'; account_id: string | null } | { kind: 'category'; category_id: string };

describe.skipIf(!dbReady)('an answer on a payee whose pairs are linked (budget-kgyk)', () => {
  let itau: string;
  let nubank: string;
  let picpay: string;
  let payeeId: string;
  let others = 0;

  const row = (amount: number, date: string) => newTransaction({ budgetId: b.budgetId, accountId: itau, payeeId, amount, date });
  const peer = async (accountId: string, amount: number, date: string) =>
    newTransaction({ budgetId: b.budgetId, accountId, payeeId: await newPayee(b.budgetId, `Peer ${++others}`), amount, date });
  const ok = async (name: string, input: Record<string, unknown>) => {
    const res = await op(name, { budget_id: b.budgetId, ...input });
    expect(res.status, JSON.stringify(res.json)).toBeLessThan(300);
    return res.json;
  };
  const setAnswer = (answer: Answer | null) => ok('budget_payees_set_answer', { id: payeeId, answer });
  const transfer = (accountId: string | null = null) => setAnswer({ kind: 'transfer', account_id: accountId });
  const mark = (ids: string[], state: 'dismissed' | null) => ok('budget_transfers_mark', { transaction_ids: ids, state });
  const steps = () => ok('budget_transfers_assignments_list', {});
  /** The rows the payee's card shows, in id order. */
  const card = async (): Promise<string[]> =>
    ((await ok('budget_transfer_payees_list', {})) as { payee_id: string; rows: { transaction_id: string }[] }[])
      .filter((g) => g.payee_id === payeeId)
      .flatMap((g) => g.rows.map((r) => r.transaction_id))
      .sort();
  const linkedTo = async (id: string) =>
    (await pool.query<{ to: string | null }>('select transfer_transaction_id as to from transactions where id = $1', [id])).rows[0]!.to;
  /** Everything an answer can change: each row's link, category, mark and hint, and the payee's answer. */
  const state = async () => ({
    rows: (
      await pool.query(
        `select t.id, t.payee_id, t.transfer_transaction_id, t.transfer_account_id, t.category_id, m.state, h.account_id as hint
           from transactions t
           left join transfer_marks m on m.transaction_id = t.id
           left join transfer_hints h on h.transaction_id = t.id
          where t.budget_id = $1 and not t.deleted order by t.id`,
        [b.budgetId],
      )
    ).rows,
    payee: (await pool.query('select transfer_rule, transfer_rule_account_id from payees where id = $1', [payeeId])).rows[0],
  });
  /** Five pairs linked by "Transfer", and then a row that arrives without its other side. */
  const fivePairsAndOneLate = async () => {
    const mine: string[] = [];
    const theirs: string[] = [];
    for (let i = 1; i <= 5; i++) {
      mine.push(await row(-10_000 * i, `2026-03-0${i}`));
      theirs.push(await peer(nubank, 10_000 * i, `2026-03-0${i}`));
    }
    expect(await transfer()).toMatchObject({ filled: 5, reopened: 0, unmatched: 0 });
    const late = await row(-77_000, '2026-03-20');
    return { mine, theirs, late };
  };
  const links = (ids: string[]) => Promise.all(ids.map(linkedTo));

  beforeEach(async () => {
    b = await newBudget('kgyk');
    itau = b.accountId;
    nubank = await newAccount(b.budgetId, 'Nubank');
    picpay = await newAccount(b.budgetId, 'PicPay');
    payeeId = await newPayee(b.budgetId, 'Pix');
  });
  afterAll(cleanupFixtures);

  it('"Transfer" again, also with another account, keeps every pair and changes no row', async () => {
    const { mine, theirs } = await fivePairsAndOneLate();
    const before = await state();
    expect(await transfer()).toMatchObject({ filled: 0, reopened: 0, unmatched: 1, assignment_id: null });
    expect(await state()).toEqual(before);
    expect(await transfer(picpay)).toMatchObject({ filled: 0, reopened: 0, unmatched: 1 });
    expect((await state()).rows).toEqual(before.rows);
    expect(await links(mine)).toEqual(theirs);
  });

  it('"Transfer" again adds the new pair as a step of its own, and its Undo takes back only that one', async () => {
    const { mine, theirs, late } = await fivePairsAndOneLate();
    const latePeer = await peer(picpay, 77_000, '2026-03-20');
    const again = await transfer();
    expect(again).toMatchObject({ filled: 1, reopened: 0, unmatched: 0 });
    expect(await links([...mine, late])).toEqual([...theirs, latePeer]);
    expect(await steps()).toHaveLength(2);
    expect(await ok('budget_transfers_assignment_undo', { assignment_id: again.assignment_id })).toMatchObject({ unlinked: 1 });
    expect(await links([...mine, late])).toEqual([...theirs, null]);
  });

  it('"Not a transfer" is for the rows the card shows, and its Undo puts everything back', async () => {
    const { mine, theirs, late } = await fivePairsAndOneLate();
    const before = await state();
    const shown = await card();
    expect(shown).toEqual([late]);
    // What the page and the installed apps send: clear the answer, then mark the rows of the card.
    expect(await setAnswer(null)).toMatchObject({ filled: 0, reopened: 0 });
    await mark(shown, 'dismissed');
    expect(await links(mine)).toEqual(theirs);
    expect(await card()).toEqual([]);
    expect((await state()).payee.transfer_rule).toBeNull();
    // Undo: the marks go, then the previous answer is set again.
    await mark(shown, null);
    expect(await transfer()).toMatchObject({ filled: 0, reopened: 0 });
    expect(await state()).toEqual(before);
    expect(await card()).toEqual([late]);
    expect(await steps()).toHaveLength(1);
  });

  it('the Undo of the page gives a pair in doubt back as waiting: the answer comes back before the marks go', async () => {
    const CPF = '12345678909';
    const identify = (id: string, bank_code: string, account_number: string) =>
      ok('budget_account_identity_set', { id, document: CPF, bank_code, branch: '0001', account_number });
    await identify(itau, '341', '10946-6');
    await identify(nubank, '260', '5793041-7');
    const { mine, theirs, late } = await fivePairsAndOneLate();
    // It names only the document and the bank, and PicPay has no details, so it may be about PicPay too.
    const doubt = await row(-88_000, '2026-03-21');
    await pool.query(
      `insert into transaction_other_parties (transaction_id, budget_id, direction, document, document_type, bank_code) values ($1, $2, 'receiver', $3, 'cpf', '260')`,
      [doubt, b.budgetId, CPF],
    );
    await peer(nubank, 88_000, '2026-03-21');
    const before = await state();
    const shown = await card();
    expect(shown).toEqual([late, doubt].sort());
    await setAnswer(null);
    await mark(shown, 'dismissed');
    expect(await transfer()).toMatchObject({ filled: 0, reopened: 0 });
    await mark(shown, null);
    expect(await state()).toEqual(before);
    expect(await card()).toEqual(shown);
    expect(await links(mine)).toEqual(theirs);
    // Such a pair does have an answer: "Transfer" links it.
    expect(await transfer()).toMatchObject({ filled: 1, reopened: 0 });
  });

  it('a category does contradict the pairs: they are taken apart, also after the transfer answer was cleared', async () => {
    const { mine, theirs, late } = await fivePairsAndOneLate();
    await setAnswer(null);
    expect(await setAnswer({ kind: 'category', category_id: b.food })).toMatchObject({ reopened: 5 });
    expect(await links([...mine, ...theirs, late])).toEqual(Array(11).fill(null));
  });

  it('a payee that moves from a category to "Transfer" gives its rows back to be paired', async () => {
    const out = await row(-10_000, '2026-03-01');
    expect(await setAnswer({ kind: 'category', category_id: b.food })).toMatchObject({ filled: 1 });
    const other = await peer(nubank, 10_000, '2026-03-01');
    expect(await transfer()).toMatchObject({ filled: 1, reopened: 1 });
    expect(await linkedTo(out)).toBe(other);
  });

  it('a pair the person undid or took apart is not linked again, and no row is created', async () => {
    const { mine, theirs } = await fivePairsAndOneLate();
    await ok('budget_transfers_unlink', { transaction_ids: [mine[0]!] });
    const before = await state();
    await transfer();
    await transfer(picpay);
    await setAnswer(null);
    await transfer();
    expect(await state()).toEqual(before);
    expect(await links(mine)).toEqual([null, ...theirs.slice(1)]);

    const [first] = (await steps()) as { id: string }[];
    await ok('budget_transfers_assignment_undo', { assignment_id: first!.id });
    const undone = await state();
    expect(await transfer()).toMatchObject({ filled: 0, reopened: 0 });
    expect(await state()).toEqual(undone);
  });
});
