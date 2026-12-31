/**
 * "Transfer" on one card of the Transfers page (budget-5bjy): it answers for the rows sent and for nothing else. One payee can be
 * on several cards (one per counterparty), so an answer never reaches the payee's other rows. On Postgres, through the operations.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { cardLinks } from '@shared/domain/transfers';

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
  c.set('user', { id: b.userId, email: '5bjy@syscd.local', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

const CPF = '12345678909';
type Party = { document?: string; bank_code?: string; branch?: string; account_number?: string };
/** Two counterparties of one payee; no account of the budget has these details. */
const ANA = { branch: '1111', account_number: '10001-1' };
const BIA = { branch: '2222', account_number: '20002-2' };

interface Row {
  transaction_id: string;
  matched: boolean;
  match_transaction_id: string | null;
  bank_data: string | null;
}

describe.skipIf(!dbReady)('"Transfer" on one card (budget-5bjy)', () => {
  let itau: string;
  let nubank: string;
  let picpay: string;
  let payeeId: string;

  const row = async (accountId: string, amount: number, date: string, party?: Party, payee: string = payeeId) => {
    const id = await newTransaction({ budgetId: b.budgetId, accountId, payeeId: payee, amount, date });
    if (party)
      await pool.query(
        `insert into transaction_other_parties (transaction_id, budget_id, direction, document, document_type, bank_code, branch, account_number)
         values ($1, $2, 'receiver', $3, $4, $5, $6, $7)`,
        [id, b.budgetId, party.document ?? null, party.document ? 'cpf' : null, party.bank_code ?? null, party.branch ?? null, party.account_number ?? null],
      );
    return id;
  };
  let others = 0;
  const peer = async (accountId: string, amount: number, date: string) => row(accountId, amount, date, undefined, await newPayee(b.budgetId, `Peer ${++others}`));
  const linkedTo = async (id: string) =>
    (await pool.query<{ to: string | null }>('select transfer_transaction_id as to from transactions where id = $1', [id])).rows[0]!.to;
  const answerRows = (ids: string[]) => op('budget_transfers_answer_rows', { budget_id: b.budgetId, transaction_ids: ids });
  const answerPayee = (accountId: string | null) => op('budget_payees_set_answer', { budget_id: b.budgetId, id: payeeId, answer: { kind: 'transfer', account_id: accountId } });
  const undo = (assignmentId: string) => op('budget_transfers_assignment_undo', { budget_id: b.budgetId, assignment_id: assignmentId });
  const standing = async () => (await pool.query('select transfer_rule, transfer_rule_account_id from payees where id = $1', [payeeId])).rows[0];
  const listed = async (): Promise<Row[]> => {
    const res = await op('budget_transfer_payees_list', { budget_id: b.budgetId });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return (res.json as { rows: Row[] }[]).flatMap((g) => g.rows);
  };
  /** The rows the page says "Transfer" links on a card with these rows. */
  const counted = async (ids: string[]) => {
    const rows = new Map((await listed()).map((r) => [r.transaction_id, r]));
    return cardLinks(ids, (id) => (rows.get(id)?.bank_data === 'in_doubt' ? null : rows.get(id)?.match_transaction_id)).linked.size;
  };
  /** Two cards of the payee, two rows each: Ana's other sides are in Nubank, Bia's in PicPay. */
  const twoCards = async () => {
    const ana = [await row(itau, -10_000, '2026-03-01', ANA), await row(itau, -11_000, '2026-03-02', ANA)];
    const bia = [await row(itau, -20_000, '2026-03-01', BIA), await row(itau, -21_000, '2026-03-02', BIA)];
    const anaPeers = [await peer(nubank, 10_000, '2026-03-01'), await peer(nubank, 11_000, '2026-03-02')];
    const biaPeers = [await peer(picpay, 20_000, '2026-03-01'), await peer(picpay, 21_000, '2026-03-02')];
    return { ana, bia, anaPeers, biaPeers };
  };
  const links = (ids: string[]) => Promise.all(ids.map(linkedTo));

  beforeEach(async () => {
    b = await newBudget('5bjy');
    itau = b.accountId;
    nubank = await newAccount(b.budgetId, 'Nubank');
    picpay = await newAccount(b.budgetId, 'PicPay');
    payeeId = await newPayee(b.budgetId, 'Pix');
  });
  afterAll(cleanupFixtures);

  it('two cards of one payee are answered and undone independently, and the payee gets no answer', async () => {
    const { ana, bia, anaPeers, biaPeers } = await twoCards();
    const before = await standing();
    expect([await counted(ana), await counted(bia)]).toEqual([2, 2]);

    const first = await answerRows(ana);
    expect(first).toMatchObject({ status: 200, json: { linked: 2, left: 0 } });
    expect(await links(ana)).toEqual(anaPeers);
    expect(await links(bia)).toEqual([null, null]);
    expect(await counted(bia)).toBe(2);

    const second = await answerRows(bia);
    expect(second).toMatchObject({ status: 200, json: { linked: 2, left: 0 } });
    expect(await links(bia)).toEqual(biaPeers);
    expect(await links(ana)).toEqual(anaPeers);
    expect(await standing()).toEqual(before);

    const steps = (await op('budget_transfers_assignments_list', { budget_id: b.budgetId })).json as { id: string; kind: string; account_name: string | null; payee_id: string | null }[];
    expect(new Map(steps.map((s) => [s.id, [s.kind, s.account_name, s.payee_id]]))).toEqual(
      new Map([[first.json.assignment_id, ['assign', 'Nubank', null]], [second.json.assignment_id, ['assign', 'PicPay', null]]]),
    );
    expect((await undo(first.json.assignment_id)).json).toMatchObject({ unlinked: 2 });
    expect(await links(ana)).toEqual([null, null]);
    expect(await links(bia)).toEqual(biaPeers);
  });

  it('an answer for the whole payee, as installed apps give it, keeps what a card linked, and a card keeps the answer', async () => {
    const { ana, bia, anaPeers, biaPeers } = await twoCards();
    await answerRows(ana);
    expect(await answerPayee(picpay)).toMatchObject({ status: 200, json: { filled: 2, reopened: 0 } });
    expect(await links([...ana, ...bia])).toEqual([...anaPeers, ...biaPeers]);
    const given = await standing();
    const late = await row(itau, -30_000, '2026-03-05', ANA);
    const latePeer = await peer(nubank, 30_000, '2026-03-05');
    expect(await answerRows([late])).toMatchObject({ json: { linked: 1 } });
    expect(await standing()).toEqual(given);
    // The answer again, with another account, keeps every pair (budget-kgyk); a category takes back only what the payee's own answer linked.
    expect(await answerPayee(nubank)).toMatchObject({ status: 200, json: { filled: 0, reopened: 0 } });
    expect(await links([...ana, late, ...bia])).toEqual([...anaPeers, latePeer, ...biaPeers]);
    const category = await op('budget_payees_set_answer', { budget_id: b.budgetId, id: payeeId, answer: { kind: 'category', category_id: b.food } });
    expect(category).toMatchObject({ status: 200, json: { filled: 2, reopened: 0 } });
    expect(await links([...ana, late, ...bia])).toEqual([...anaPeers, latePeer, null, null]);
  });

  it('pairs the bank data contradicts or leaves in doubt are not linked, and are not counted', async () => {
    const identify = (accountId: string, fields: Party) => op('budget_account_identity_set', { id: accountId, budget_id: b.budgetId, ...fields });
    await identify(itau, { document: CPF, bank_code: '341', branch: '9395', account_number: '10946-6' });
    await identify(nubank, { document: CPF, bank_code: '260', branch: '0001', account_number: '5793041-7' });
    // PicPay has no details, so a row that names only the document and the bank may be about it too.
    const doubt = await row(itau, -10_000, '2026-03-01', { document: CPF, bank_code: '260' });
    await peer(nubank, 10_000, '2026-03-02');
    const against = await row(itau, -20_000, '2026-03-01', { document: CPF, bank_code: '341', branch: '0001', account_number: '777-7' });
    await peer(nubank, 20_000, '2026-03-02');
    const plain = await row(itau, -30_000, '2026-03-01');
    const plainPeer = await peer(nubank, 30_000, '2026-03-02');
    const rows = new Map((await listed()).map((r) => [r.transaction_id, r]));
    expect(rows.get(doubt)).toMatchObject({ matched: true, bank_data: 'in_doubt' });
    expect(rows.get(against)).toMatchObject({ matched: false, match_transaction_id: null, bank_data: 'contradicts' });
    expect(rows.get(plain)).toMatchObject({ matched: true, match_transaction_id: plainPeer });
    expect(await counted([doubt, against, plain])).toBe(1);
    expect(await answerRows([doubt, against, plain])).toMatchObject({ status: 200, json: { linked: 1, left: 2 } });
    expect(await links([doubt, against, plain])).toEqual([null, null, plainPeer]);
  });

  it('two payees on one card that want the same other side: one pair is made, and one is counted', async () => {
    const second = await newPayee(b.budgetId, 'Pix enviado');
    const rows = [await row(itau, -10_000, '2026-03-01', ANA), await row(itau, -10_000, '2026-03-01', ANA, second)];
    const there = await peer(nubank, 10_000, '2026-03-01');
    expect(await counted(rows)).toBe(1);
    expect(await answerRows(rows)).toMatchObject({ status: 200, json: { linked: 1, left: 1 } });
    expect(await links(rows)).toEqual([there, null]);
  });

  it('a row marked "not a transfer" leaves the page also while its payee has a transfer answer, and the other card stays', async () => {
    const { ana, bia } = await twoCards();
    const alone = await row(itau, -99_000, '2026-03-03', ANA);
    await answerPayee(nubank);
    const waiting = await row(itau, -98_000, '2026-03-03', BIA);
    expect((await listed()).map((r) => r.transaction_id).sort()).toEqual([alone, waiting].sort());
    await op('budget_transfers_mark', { budget_id: b.budgetId, transaction_ids: [alone], state: 'dismissed' });
    expect((await listed()).map((r) => r.transaction_id)).toEqual([waiting]);
    expect((await links([...ana, ...bia])).every((to) => to !== null)).toBe(true);
    await op('budget_transfers_mark', { budget_id: b.budgetId, transaction_ids: [alone], state: null });
    expect((await listed()).map((r) => r.transaction_id).sort()).toEqual([alone, waiting].sort());
  });

  describe('the last card left of a payee with counterparties', () => {
    const card = async () => ((await op('budget_transfer_payees_list', { budget_id: b.budgetId })).json as { payee_id: string; has_counterparties: boolean }[]).find((g) => g.payee_id === payeeId);
    /** "Transfer" on the card with the rows that name nobody: the page gives the payee's answer only without counterparties. */
    const answerRest = async (ids: string[]) => ((await card())!.has_counterparties ? answerRows(ids) : answerPayee(null));

    it('answers for its own rows whichever card is answered first, and a new counterparty later follows no answer', async () => {
      const ends = [];
      for (const restFirst of [false, true]) {
        payeeId = await newPayee(b.budgetId, `Pix ${restFirst}`);
        const day = restFirst ? '2026-05-01' : '2026-03-01';
        const ana = [await row(itau, -10_000, day, ANA), await row(itau, -11_000, day, ANA)];
        const rest = [await row(itau, -20_000, day), await row(itau, -21_000, day)];
        const peers = [await peer(nubank, 10_000, day), await peer(nubank, 11_000, day), await peer(picpay, 20_000, day), await peer(picpay, 21_000, day)];
        for (const press of restFirst ? [() => answerRest(rest), () => answerRows(ana)] : [() => answerRows(ana), () => answerRest(rest)]) expect((await press()).status).toBe(200);
        expect(await links([...ana, ...rest])).toEqual(peers);
        const late = await row(itau, -30_000, restFirst ? '2026-05-09' : '2026-03-09', BIA);
        ends.push({ answer: await standing(), lateOnPage: (await listed()).some((r) => r.transaction_id === late) });
      }
      const none = { answer: { transfer_rule: null, transfer_rule_account_id: null }, lateOnPage: false };
      expect(ends).toEqual([none, none]);
    });

    it('is told by the payee, however the rows of the counterparty left the page', async () => {
      const ana = [await row(itau, -10_000, '2026-03-01', ANA), await row(itau, -11_000, '2026-03-02', ANA)];
      await peer(nubank, 10_000, '2026-03-01');
      await peer(nubank, 11_000, '2026-03-02');
      await row(itau, -20_000, '2026-03-01');
      await peer(picpay, 20_000, '2026-03-01');
      expect(await card()).toMatchObject({ has_counterparties: true });
      const { json } = await answerRows(ana);
      expect(await card()).toMatchObject({ has_counterparties: true });
      await undo(json.assignment_id);
      await op('budget_transfers_mark', { budget_id: b.budgetId, transaction_ids: ana, state: 'dismissed' });
      expect(await card()).toMatchObject({ has_counterparties: true });
      await pool.query('update transactions set category_id = $1 where id = any($2)', [b.food, ana]);
      expect(await card()).toMatchObject({ has_counterparties: true });
    });

    it('links only its own rows after the counterparty rows were marked "not a transfer"', async () => {
      const ana = [await row(itau, -10_000, '2026-03-01', ANA), await row(itau, -11_000, '2026-03-02', ANA)];
      const rest = await row(itau, -20_000, '2026-03-01');
      const restPeer = await peer(picpay, 20_000, '2026-03-01');
      await op('budget_transfers_mark', { budget_id: b.budgetId, transaction_ids: ana, state: 'dismissed' });
      expect(await answerRest([rest])).toMatchObject({ status: 200, json: { linked: 1 } });
      expect(await links([rest])).toEqual([restPeer]);
      expect(await standing()).toEqual({ transfer_rule: null, transfer_rule_account_id: null });
    });

    it('a payee whose rows name nobody, or one counterparty once, has none', async () => {
      await row(itau, -20_000, '2026-03-01');
      await peer(picpay, 20_000, '2026-03-01');
      expect(await card()).toMatchObject({ has_counterparties: false });
      await row(itau, -10_000, '2026-03-01', ANA);
      expect(await card()).toMatchObject({ has_counterparties: false });
    });

    it('goes with the payee when it is merged after its rows were linked, also twice, and comes back with the undo', async () => {
      const old = payeeId;
      const ana = [await row(itau, -10_000, '2026-03-01', ANA), await row(itau, -11_000, '2026-03-02', ANA)];
      await peer(nubank, 10_000, '2026-03-01');
      await peer(nubank, 11_000, '2026-03-02');
      expect(await answerRows(ana)).toMatchObject({ json: { linked: 2 } });
      const merge = async (into: string, from: string) => {
        const res = await op('budget_payees_merge_many', { budget_id: b.budgetId, target_id: into, source_ids: [from] });
        expect(res.status, JSON.stringify(res.json)).toBe(200);
        return res.json.merge_id as string;
      };
      const kept = await newPayee(b.budgetId, 'Pix enviado');
      payeeId = await newPayee(b.budgetId, 'Pix geral');
      const rest = await row(itau, -20_000, '2026-03-01');
      const restPeer = await peer(picpay, 20_000, '2026-03-01');
      expect(await card()).toMatchObject({ has_counterparties: false });
      await merge(kept, old);
      const second = await merge(payeeId, kept);
      expect(await card()).toMatchObject({ has_counterparties: true });
      expect((await op('budget_payees_merge_undo', { budget_id: b.budgetId, merge_id: second })).status).toBe(200);
      expect(await card()).toMatchObject({ has_counterparties: false });
      await merge(payeeId, kept);
      expect(await answerRest([rest])).toMatchObject({ status: 200, json: { linked: 1 } });
      expect(await links([rest])).toEqual([restPeer]);
      expect(await standing()).toEqual({ transfer_rule: null, transfer_rule_account_id: null });
    });

    it('a counterparty shared with another payee counts for both, also once linked', async () => {
      const second = await newPayee(b.budgetId, 'Pix enviado');
      const ana = [await row(itau, -10_000, '2026-03-01', ANA), await row(itau, -11_000, '2026-03-02', ANA, second)];
      await peer(nubank, 10_000, '2026-03-01');
      await peer(nubank, 11_000, '2026-03-02');
      await row(itau, -20_000, '2026-03-01');
      await peer(picpay, 20_000, '2026-03-01');
      expect(await answerRows(ana)).toMatchObject({ json: { linked: 2 } });
      expect(await card()).toMatchObject({ has_counterparties: true });
    });
  });

  it('sent twice it links nothing more; a row listed twice or of another budget is refused', async () => {
    const { ana, anaPeers } = await twoCards();
    await answerRows(ana);
    expect(await answerRows(ana)).toMatchObject({ status: 200, json: { assignment_id: null, linked: 0, left: 2 } });
    expect(await links(ana)).toEqual(anaPeers);
    expect((await answerRows([ana[0]!, ana[0]!])).status).toBe(400);
    const own = b;
    const foreign = await newBudget('5bjy other');
    b = own;
    const theirs = await newTransaction({ budgetId: foreign.budgetId, accountId: foreign.accountId, payeeId: await newPayee(foreign.budgetId, 'X'), amount: -1, date: '2026-03-01' });
    expect((await answerRows([theirs])).status).toBe(404);
  });
});
