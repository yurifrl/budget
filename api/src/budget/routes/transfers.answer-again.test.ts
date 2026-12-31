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
  const categories = (ids: string[]) =>
    Promise.all(ids.map(async (id) => (await pool.query<{ c: string | null }>('select category_id as c from transactions where id = $1', [id])).rows[0]!.c));
  const undo = (assignmentId: string) => ok('budget_transfers_assignment_undo', { assignment_id: assignmentId });
  /** `state`, except the payee's answer, which an Undo keeps, and with what the next unlink and the steps would put back. */
  const everything = async () => ({
    rows: (await state()).rows,
    links: (await pool.query('select transaction_id, peer_transaction_id, method, prev_payee_id, prev_category_id, prev_blocked, prev_hint_account_id, created_mirror from transfer_links where budget_id = $1 order by 1', [b.budgetId])).rows,
    steps: await steps(),
  });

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
    // The rows it takes apart get the category too (budget-aide), so none of them waits again.
    expect(await setAnswer({ kind: 'category', category_id: b.food })).toMatchObject({ filled: 6, reopened: 0 });
    expect(await links([...mine, ...theirs, late])).toEqual(Array(11).fill(null));
    expect(await categories([...mine, late])).toEqual(Array(6).fill(b.food));
    expect(await categories(theirs)).toEqual(Array(5).fill(null));
  });

  it('the Undo of that category links the pairs again as they were, and "Transfer" and the next category know them (budget-aide)', async () => {
    const { mine, theirs, late } = await fivePairsAndOneLate();
    // Not the answer's: a category given by hand, and a pair the person took apart before.
    const byHand = await row(-5_000, '2026-03-22');
    await pool.query('update transactions set category_id = $2 where id = $1', [byHand, b.dining]);
    await ok('budget_transfers_unlink', { transaction_ids: [mine[0]!] });
    const before = await everything();
    const given = await setAnswer({ kind: 'category', category_id: b.food });
    expect(await categories([...mine.slice(1), late, byHand])).toEqual([...Array(5).fill(b.food), b.dining]);
    expect(await links(mine)).toEqual(Array(5).fill(null));
    await undo(given.assignment_id);
    expect(await everything()).toEqual(before);
    expect(await links(mine)).toEqual([null, ...theirs.slice(1)]);

    // The step that linked them is open again: "Transfer" keeps the pairs, and a category takes them again.
    expect(await transfer()).toMatchObject({ filled: 0, reopened: 0 });
    expect(await links(mine)).toEqual([null, ...theirs.slice(1)]);
    await setAnswer({ kind: 'category', category_id: b.food });
    expect(await links(mine)).toEqual(Array(5).fill(null));
  });

  it('the Undo of a second category puts the first one back, and that one\'s Undo the pairs', async () => {
    await fivePairsAndOneLate();
    const paired = await everything();
    const first = await setAnswer({ kind: 'category', category_id: b.food });
    const food = await everything();
    const second = await setAnswer({ kind: 'category', category_id: b.dining });
    expect(second).toMatchObject({ filled: 6, reopened: 0 });
    await undo(second.assignment_id);
    expect(await everything()).toEqual(food);
    await undo(first.assignment_id);
    expect(await everything()).toEqual(paired);
  });

  it('the Undo of the category leaves alone what the person changed since', async () => {
    const { mine, theirs } = await fivePairsAndOneLate();
    const given = await setAnswer({ kind: 'category', category_id: b.food });
    await pool.query('update transactions set category_id = $2 where id = any($1)', [[mine[0], theirs[1]], b.dining]);
    await mark([theirs[2]!], 'dismissed');
    const elsewhere = await peer(picpay, -40_000, '2026-03-04');
    await ok('budget_transfers_link', { links: [{ transaction_id: elsewhere, counterpart_id: theirs[3] }] });
    await undo(given.assignment_id);
    expect(await links(mine)).toEqual([null, null, null, null, theirs[4]!]);
    expect(await categories(mine)).toEqual([b.dining, null, null, null, null]);
    expect(await linkedTo(theirs[3]!)).toBe(elsewhere);
  });

  it('a row that a text rule or a suggestion calls a transfer gets the category too, and the Undo gives it its hint back', async () => {
    const mine = [await row(-10_000, '2026-03-01'), await row(-20_000, '2026-03-02')];
    const theirs = [await peer(nubank, 10_000, '2026-03-01'), await peer(nubank, 20_000, '2026-03-02')];
    await pool.query('insert into transfer_hints (transaction_id, budget_id, account_id) values ($1, $2, $3)', [mine[0], b.budgetId, nubank]);
    await transfer();
    expect(await links(mine)).toEqual(theirs);
    await pool.query(
      `insert into category_suggestions (transaction_id, budget_id, rank, transfer_account_id, confidence, source, status) values ($1, $2, 1, $3, 0.95, 'jev', 'pending')`,
      [mine[1], b.budgetId, nubank],
    );
    const before = await everything();
    const given = await setAnswer({ kind: 'category', category_id: b.food });
    expect(await categories(mine)).toEqual([b.food, b.food]);
    await undo(given.assignment_id);
    expect(await everything()).toEqual(before);
  });

  it('a pair the person took apart and linked by hand again is theirs: no answer and no Undo takes it apart (budget-tgbh)', async () => {
    for (const [cleared, more] of [[true, 0], [false, 5_000]] as const) {
      const out = await row(-31_000 - more, '2026-04-01');
      const inn = await peer(nubank, 31_000 + more, '2026-04-01');
      const kept = await row(-32_000 - more, '2026-04-02');
      await peer(nubank, 32_000 + more, '2026-04-02');
      const step = await transfer();
      expect(step).toMatchObject({ filled: 2 });
      if (cleared) await setAnswer(null);
      await ok('budget_transfers_unlink', { transaction_ids: [out] });
      await ok('budget_transfers_link', { links: [{ transaction_id: out, counterpart_id: inn }] });
      expect(await steps()).toMatchObject([{ id: step.assignment_id, still_linked: 1 }]);

      const given = await setAnswer({ kind: 'category', category_id: b.food });
      expect(given).toMatchObject({ filled: 1, reopened: 0 });
      expect(await links([out, inn, kept])).toEqual([inn, out, null]);
      await undo(given.assignment_id);
      // The step that linked them is open again, and holds only its own pair.
      expect(await steps()).toMatchObject([{ id: step.assignment_id, still_linked: 1 }]);
      expect(await undo(step.assignment_id)).toMatchObject({ unlinked: 1, skipped: 1 });
      expect(await links([out, inn, kept])).toEqual([inn, out, null]);
      // Out of the way of the second round.
      await pool.query('update transactions set category_id = $2 where id = $1', [kept, b.dining]);
      await setAnswer(null);
    }
  });

  it('money in the person categorized after its pair was taken apart keeps that category, whatever comes next', async () => {
    const next: Record<string, (step: string) => Promise<unknown>> = {
      undo: (step) => undo(step),
      'another category': () => setAnswer({ kind: 'category', category_id: b.dining }),
      'no answer': () => setAnswer(null),
      transfer: () => transfer(),
    };
    let amount = 40_000;
    for (const [name, act] of Object.entries(next)) {
      amount += 1_000;
      const inn = await row(amount, '2026-05-01');
      const out = await peer(nubank, -amount, '2026-05-01');
      await transfer();
      expect(await linkedTo(inn)).toBe(out);
      const given = await setAnswer({ kind: 'category', category_id: b.food });
      await ok('budget_transactions_update', { id: inn, patch: { category_id: b.food } });
      await act(given.assignment_id);
      expect({ name, category: await categories([inn]), links: await links([inn, out]) }).toEqual({ name, category: [b.food], links: [null, null] });
    }
  });

  it('the Undo of the category leaves a pair apart when either row was changed since, and says so (budget-5xyw)', async () => {
    const friend = await newPayee(b.budgetId, 'Joana (refund)');
    const edit = (id: string, patch: Record<string, unknown>) => ok('budget_transactions_update', { id, patch });
    const payeeOf = async (id: string) => (await pool.query<{ payee_id: string }>('select payee_id from transactions where id = $1', [id])).rows[0]!.payee_id;
    const changes: Record<string, (mine: string, theirs: string) => Promise<unknown>> = {
      nothing: async () => undefined,
      'payee of the other side': (_, theirs) => edit(theirs, { payee_id: friend }),
      'account of the other side': (_, theirs) => edit(theirs, { account_id: picpay }),
      'account of the row': (mine) => edit(mine, { account_id: picpay }),
      'amount of both': async (mine, theirs) => {
        await edit(mine, { outflow: 999_000, inflow: 0 });
        await edit(theirs, { outflow: 0, inflow: 999_000 });
      },
      'category of the other side': (_, theirs) => edit(theirs, { category_id: b.dining }),
      // The payee's own row: the step no longer holds it, and its pair is counted all the same.
      'own row: category': (mine) => edit(mine, { category_id: b.dining }),
      'own row: payee': (mine) => edit(mine, { payee_id: friend }),
      'own row: linked again by hand': async (mine, theirs) => {
        await edit(mine, { category_id: null });
        await ok('budget_transfers_link', { links: [{ transaction_id: mine, counterpart_id: theirs }] });
      },
      // A step made before 0036.
      'nothing recorded': (mine) =>
        pool.query(
          `update transfer_assignment_rows set prev_account_id = null, prev_amount = null, prev_counterpart_account_id = null, prev_counterpart_payee_id = null
            where transaction_id = $1`,
          [mine],
        ),
      // Neither changes the row: a deleted payee stays on it, and a merge moves it to the payee that was kept.
      'other payee deleted': async (_, theirs) => ok('budget_payees_delete', { id: await payeeOf(theirs) }),
      'other payee merged': async (_, theirs) => ok('budget_payees_merge', { id: await payeeOf(theirs), target_id: friend }),
      'other payee merged twice': async (_, theirs) => {
        const between = await newPayee(b.budgetId, 'Joana (between)');
        await ok('budget_payees_merge', { id: await payeeOf(theirs), target_id: between });
        await ok('budget_payees_merge', { id: between, target_id: friend });
      },
      // Last: it takes the account away.
      'account of the other side deleted': async () => {
        await ok('budget_accounts_update', { id: nubank, closed: true });
        await ok('budget_accounts_delete', { id: nubank });
      },
    };
    let amount = 50_000;
    for (const [name, change] of Object.entries(changes)) {
      const linkedAgain = name === 'nothing' || name.startsWith('other payee ') || name.endsWith('by hand');
      const held = !name.startsWith('own row');
      amount += 1_000;
      const mine = await row(-amount, '2026-06-01');
      const theirs = await peer(nubank, amount, '2026-06-01');
      await transfer();
      expect({ name, link: await linkedTo(mine) }).toEqual({ name, link: theirs });
      const given = await setAnswer({ kind: 'category', category_id: b.food });
      await change(mine, theirs);
      const { rows: before } = await pool.query('select payee_id, account_id, amount, category_id from transactions where id = $1', [theirs]);
      expect({ name, ...(await undo(given.assignment_id)) }).toMatchObject({
        name,
        unlinked: held ? 1 : 0,
        skipped: held ? 0 : 1,
        pairs_left_apart: linkedAgain ? 0 : 1,
      });
      expect({ name, links: await links([mine, theirs]) }).toEqual({ name, links: linkedAgain ? [theirs, mine] : [null, null] });
      if (!linkedAgain) expect((await pool.query('select payee_id, account_id, amount, category_id from transactions where id = $1', [theirs])).rows).toEqual(before);
      // Out of the way of the next one.
      await pool.query('update transactions set deleted = true where id = any($1)', [[mine, theirs]]);
    }
  }, 60_000);

  it('money in takes no category from an answer; its pair is taken apart and its Undo links it again', async () => {
    const inn = await row(12_000, '2026-03-01');
    const out = await peer(nubank, -12_000, '2026-03-01');
    expect(await transfer()).toMatchObject({ filled: 1 });
    const before = await everything();
    const given = await setAnswer({ kind: 'category', category_id: b.food });
    expect(given).toMatchObject({ filled: 0, reopened: 1 });
    expect(await links([inn, out])).toEqual([null, null]);
    expect(await categories([inn, out])).toEqual([null, null]);
    // Another category changes nothing here, and the pair can still come back.
    expect(await setAnswer({ kind: 'category', category_id: b.dining })).toMatchObject({ filled: 0, reopened: 0, assignment_id: null });
    expect(await steps()).toMatchObject([{ id: given.assignment_id, still_linked: 1 }]);
    await undo(given.assignment_id);
    expect(await everything()).toEqual(before);
  });

  it('money out that a merge moved to the payee after it was linked gets the category too, and the Undo links the pair again (budget-5xyw)', async () => {
    const inn = await row(12_000, '2026-03-01');
    const twin = await newPayee(b.budgetId, 'Same person, other name');
    const out = await newTransaction({ budgetId: b.budgetId, accountId: nubank, payeeId: twin, amount: -12_000, date: '2026-03-01' });
    expect(await transfer()).toMatchObject({ filled: 1 });
    await ok('budget_payees_merge', { id: twin, target_id: payeeId });
    const given = await setAnswer({ kind: 'category', category_id: b.food });
    expect(given).toMatchObject({ filled: 1, reopened: 1 });
    expect(await categories([inn, out])).toEqual([null, b.food]);
    expect(await undo(given.assignment_id)).toMatchObject({ unlinked: 1, skipped: 0, pairs_left_apart: 0 });
    expect(await links([inn, out])).toEqual([out, inn]);
    // Taken apart later, the row has the payee that was kept.
    await ok('budget_transfers_unlink', { transaction_ids: [out] });
    expect((await pool.query('select payee_id from transactions where id = $1', [out])).rows).toEqual([{ payee_id: payeeId }]);
  });

  it('a payee that moves from a category to "Transfer" gives its rows back to be paired', async () => {
    const out = await row(-10_000, '2026-03-01');
    expect(await setAnswer({ kind: 'category', category_id: b.food })).toMatchObject({ filled: 1 });
    const other = await peer(nubank, 10_000, '2026-03-01');
    expect(await transfer()).toMatchObject({ filled: 1, reopened: 0 });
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

  it('undo of a category links a pair again whose other side had waited for the account of the row; not one that waits for another account (budget-hl7l)', async () => {
    const waits = async (id: string, accountId: string) => {
      const { rows } = await pool.query<{ id: string }>(
        `insert into payees (budget_id, name, transfer_account_id) values ($1, 'Transfer : ' || $2, $2)
         on conflict (budget_id, name) do update set name = excluded.name returning id`,
        [b.budgetId, accountId],
      );
      await pool.query('update transactions set transfer_account_id = $2, payee_id = $3 where id = $1', [id, accountId, rows[0]!.id]);
    };
    const waitsFor = async (id: string) =>
      (await pool.query<{ a: string | null }>('select transfer_account_id as a from transactions where id = $1', [id])).rows[0]!.a;
    const mine = await row(-10_000, '2026-03-01');
    const theirs = await peer(nubank, 10_000, '2026-03-01');
    await waits(theirs, itau);
    expect(await transfer()).toMatchObject({ filled: 1 });
    expect(await links([mine, theirs])).toEqual([theirs, mine]);
    const linked = (await everything()).rows;

    const answer = () => setAnswer({ kind: 'category', category_id: b.dining });
    const given = await answer();
    expect([...(await links([mine, theirs])), await waitsFor(theirs)]).toEqual([null, null, itau]);
    expect(await undo(given.assignment_id)).toMatchObject({ unlinked: 1, skipped: 0, pairs_left_apart: 0 });
    expect((await everything()).rows).toEqual(linked);

    const again = await answer();
    // Only the account: another payee keeps the two apart already.
    await pool.query('update transactions set transfer_account_id = $2 where id = $1', [theirs, picpay]);
    expect(await undo(again.assignment_id)).toMatchObject({ pairs_left_apart: 1 });
    expect([...(await links([mine, theirs])), await waitsFor(theirs)]).toEqual([null, null, picpay]);
  });
});
