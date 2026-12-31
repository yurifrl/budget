/**
 * Transfers matched by identity (budget-lm1z), from the sync, the file import and a user's edit to the approval and its undo.
 * On Postgres, through the operations.
 */
import { insertBankRow } from './connections/testing';
import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { Hono } from 'hono';

import type { AccountIdentity } from '@shared/domain/bank-identity';
import { newId } from '@shared/id';
import budget from './budget';
import { contracts } from '@shared/contracts/budget';
import { contracts as categorizeContracts } from '@shared/contracts/categorize';
import categorize from './categorize/router';
import { cleanupFixtures, newAccount, newBudget, newPayee, newTransaction, type BudgetFixture } from './categorize/testing';
import * as connections from './connections/store';
import { syncConnectionTransactions } from './connections/sync';
import type { AggregatedTransaction, BankAggregator } from './connections/types';
import { cardPairs, linkTransfers } from './budget/domain/transfer-links';
import { ensureTransferPayee } from './budget/domain/transfer-payees';
import { lockBudgetImportWrites } from './budget/store/rename-apply';
import { pool, withTransaction } from './core/db';
import { dbReady } from './core/test-gate';
import { makeOpCaller } from './core/test-op';
import { httpOnError } from './core/validate';
import type { IdentityUser } from './user';

let b: BudgetFixture;
const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', { id: b.userId, email: 'lm1z@syscd.local', googleSub: null, role: 'user', status: 'active' } satisfies IdentityUser);
  return next();
});
app.route('/', budget);
app.route('/categorize', categorize);
const op = makeOpCaller(app, [...contracts, ...categorizeContracts]);

const CPF = '12345678909';
const ITAU = { document: CPF, bank_code: '341', branch: '9395', account_number: '10946-6' };
const NUBANK = { document: CPF, bank_code: '260', branch: '0001', account_number: '5793041-7' };
const PICPAY = { document: CPF, bank_code: '380', branch: '0001', account_number: '888123-4' };
type Party = { document?: string; bank_code?: string; branch?: string; account_number?: string };
/** The three kinds, as the banks send them. */
const FULL = { branch: '0001', account_number: '5793041-7' };
const WEAK = { document: CPF, bank_code: '260' };
const PARTIAL = { document: '*********09', branch: '0001', account_number: '*****417' };

interface Suggestion {
  id: string;
  confidence: string;
  basis: string;
  identity_kind: string | null;
  leg: { account_id: string; named_account_id: string | null; category_id: string | null };
  candidates: { transaction_id: string; account_id: string; days_apart: number; waits?: { reason: string; other_rows: { transaction_id: string }[] }; identity_against?: { transaction_id: string; account_id: string; fields: Record<string, string>; names: { account_name: string }[] }[]; identity: null | { kind: string; evidence: { transaction_id: string; account_id: string; fields: Record<string, string>; also_fits: { account_name: string }[] }[] } }[];
}

describe.skipIf(!dbReady)('transfers matched by identity (budget-lm1z)', () => {
  let itau: string;
  let nubank: string;
  let connectionId: string;
  let upstream: AggregatedTransaction[];
  let identities: Record<string, AccountIdentity>;

  const count = async () => Number((await pool.query('select count(*) from transactions where budget_id = $1', [b.budgetId])).rows[0].count);
  const state = async (id: string) =>
    (
      await pool.query(
        `select t.category_id, p.name as payee, t.transfer_account_id, t.transfer_transaction_id, m.state as mark, h.account_id as hint
           from transactions t left join payees p on p.id = t.payee_id left join transfer_marks m on m.transaction_id = t.id left join transfer_hints h on h.transaction_id = t.id where t.id = $1`,
        [id],
      )
    ).rows[0];
  const identify = (accountId: string, fields: Party & { holder_name?: string }) => op('budget_account_identity_set', { id: accountId, budget_id: b.budgetId, ...fields });
  let payees = 0;
  const row = async (accountId: string, amount: number, date: string, party?: Party, categoryId: string | null = null) => {
    const payeeId = await newPayee(b.budgetId, `Somebody ${++payees}`);
    const id = await newTransaction({ budgetId: b.budgetId, accountId, payeeId, amount, date, categoryId });
    if (party)
      await pool.query(
        `insert into transaction_other_parties (transaction_id, budget_id, direction, document, document_type, bank_code, branch, account_number)
         values ($1, $2, 'receiver', $3, $4, $5, $6, $7)`,
        [id, b.budgetId, party.document ?? null, party.document ? (party.document.length > 11 ? 'cnpj' : 'cpf') : null, party.bank_code ?? null, party.branch ?? null, party.account_number ?? null],
      );
    return id;
  };
  /** What a saved text rule leaves on an imported row. */
  const hint = (id: string, accountId: string) =>
    pool.query('insert into transfer_hints (transaction_id, budget_id, account_id) values ($1, $2, $3)', [id, b.budgetId, accountId]);
  const suggestions = async () => {
    const res = await op('budget_transfer_suggestions_list', { budget_id: b.budgetId });
    expect(res.status).toBe(200);
    return res.json as Suggestion[];
  };
  const byIdentity = async () => (await suggestions()).filter((s) => s.identity_kind !== null);
  const approve = (input: Record<string, unknown>) => op('budget_transfers_identity_approve', { budget_id: b.budgetId, ...input });
  /** Approve what the page shows as sure for one kind, as its button does. */
  const approveShown = async (kind: string, accountId?: string) => {
    const shown = (await byIdentity()).filter((s) => s.confidence === 'sure' && s.identity_kind === kind && (!accountId || s.candidates[0]!.account_id === accountId));
    return approve({ kind, pairs: shown.map((s) => ({ transaction_id: s.id, counterpart_id: s.candidates[0]!.transaction_id })) });
  };
  const undo = (assignmentId: string) => op('budget_transfers_assignment_undo', { budget_id: b.budgetId, assignment_id: assignmentId });

  const upstreamRow = (id: string, account: string, amount: number, date: string, paymentData?: unknown): AggregatedTransaction => ({
    externalId: id,
    externalAccountId: account,
    description: `Bank ${id}`,
    amount,
    cleared: true,
    date,
    currencyCode: null,
    raw: { id, accountId: account, description: `Bank ${id}`, date: `${date}T12:00:00.000Z`, ...(paymentData ? { paymentData } : {}) },
  });
  const sync = () =>
    syncConnectionTransactions({
      userId: b.userId,
      connectionId,
      aggregator: {
        environment: 'production',
        listExternalAccounts: async () => [],
        listAccountIdentities: async () => Object.entries(identities).map(([externalId, identity]) => ({ externalId, identity })),
        listTransactions: async () => ({ transactions: structuredClone(upstream), hasMore: false }),
      } as unknown as BankAggregator,
    });
  const linkUpstream = (accountId: string, externalId: string) =>
    pool.query("update accounts set connection_id = $1, external_account_id = $2, currency = 'BRL' where id = $3", [connectionId, externalId, accountId]);

  beforeEach(async () => {
    b = await newBudget('lm1z');
    itau = b.accountId;
    nubank = await newAccount(b.budgetId, 'Nubank');
    connectionId = (
      await connections.upsertConnection({ userId: b.userId, provider: 'pluggy', externalId: `item-${newId()}`, clientUserId: b.userId, status: 'connected', environment: 'production' })
    ).id;
    upstream = [];
    identities = {};
    expect((await identify(itau, ITAU)).status).toBe(200);
    expect((await identify(nubank, NUBANK)).status).toBe(200);
  });
  afterAll(cleanupFixtures);

  describe('what is offered', () => {
    for (const [kind, party, fields] of [
      ['full', FULL, { document: 'not_sent', bank: 'not_sent', branch: 'match', account_number: 'match' }],
      ['weak', WEAK, { document: 'match', bank: 'match', branch: 'not_sent', account_number: 'not_sent' }],
      ['partial', PARTIAL, { document: 'match', bank: 'not_sent', branch: 'match', account_number: 'match' }],
    ] as const)
      it(`${kind}: one entry with its evidence, up to 7 days apart, and nothing is linked`, async () => {
        const out = await row(itau, -50_000, '2026-03-01', party);
        const inn = await row(nubank, 50_000, '2026-03-08');
        const list = await suggestions();
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({
          id: out,
          confidence: 'sure',
          basis: 'identity',
          identity_kind: kind,
          candidates: [{ transaction_id: inn, account_id: nubank, days_apart: 7, identity: { kind, evidence: [{ transaction_id: out, account_id: nubank, fields, also_fits: [] }] } }],
        });
        expect(await state(out)).toMatchObject({ transfer_transaction_id: null });
      });

    it('8 days apart, or another amount: nothing', async () => {
      await row(itau, -50_000, '2026-03-01', FULL);
      await row(nubank, 50_000, '2026-03-09');
      await row(nubank, 50_010, '2026-03-01');
      expect(await byIdentity()).toEqual([]);
    });

    it('two accounts fit: to choose, and never in a bulk approval', async () => {
      const savings = await newAccount(b.budgetId, 'Nubank 2');
      await identify(savings, { document: CPF, bank_code: '260' });
      const out = await row(itau, -50_000, '2026-03-01', WEAK);
      const inn = await row(nubank, 50_000, '2026-03-02');
      const [s] = await byIdentity();
      expect(s).toMatchObject({ id: out, confidence: 'choose', candidates: [{ transaction_id: inn, identity: { evidence: [{ also_fits: [{ account_name: 'Nubank 2' }] }] } }] });
      const pairs = [{ transaction_id: out, counterpart_id: inn }];
      expect(await approve({ kind: 'weak', pairs })).toMatchObject({ status: 409, json: { code: 'transfer_suggestions_changed' } });
      expect(await approve({ kind: 'weak', pairs, choice: true })).toMatchObject({ status: 200, json: { approved: 1 } });
      expect(await state(out)).toMatchObject({ transfer_transaction_id: inn });
    });

    it('a field that conflicts: nothing', async () => {
      await row(itau, -50_000, '2026-03-01', { ...WEAK, account_number: '111-1' });
      await row(nubank, 50_000, '2026-03-02');
      expect(await byIdentity()).toEqual([]);
    });

    it('no opposite row, or a party that is nobody of the budget: not offered, not waiting, nothing created, and not approvable', async () => {
      const lone = await row(itau, -50_000, '2026-03-01', FULL);
      const stranger = await row(itau, -70_000, '2026-03-01', { document: '99999999999', bank_code: '260' });
      const other = await row(nubank, 90_000, '2026-03-01');
      const before = await count();
      expect(await suggestions()).toEqual([]);
      expect((await op('budget_transfer_payees_list', { budget_id: b.budgetId })).json).toEqual([]);
      for (const id of [lone, stranger]) expect(await approve({ kind: 'full', pairs: [{ transaction_id: id, counterpart_id: other }] })).toMatchObject({ status: 409 });
      expect(await count()).toBe(before);
    });

    it('a refund: money in whose party is a receiver', async () => {
      const inn = await row(itau, 50_000, '2026-03-03', FULL);
      const out = await row(nubank, -50_000, '2026-03-01');
      expect(await byIdentity()).toMatchObject([{ id: out, confidence: 'sure', candidates: [{ transaction_id: inn, account_id: itau }] }]);
    });

    it('what the bank says beats the account a text rule named', async () => {
      const picpay = await newAccount(b.budgetId, 'PicPay');
      const hinted = await row(itau, -50_000, '2026-03-01', { document: CPF, bank_code: '380' });
      const plain = await row(itau, -60_000, '2026-03-01');
      for (const id of [hinted, plain]) await hint(id, nubank);
      // Nubank is ruled out by its bank alone, before PicPay has any details.
      const wrong = await row(nubank, 50_000, '2026-03-01');
      let list = await suggestions();
      expect(list.map((s) => [s.id, s.confidence, s.leg.named_account_id])).toEqual([
        [hinted, 'choose', null],
        [plain, 'one_side', nubank],
      ].sort((x, y) => x[0]!.localeCompare(y[0]!)));
      expect(list.find((s) => s.id === hinted)!.candidates).toMatchObject([
        { transaction_id: wrong, identity: null, identity_against: [{ transaction_id: hinted, account_id: nubank, fields: { document: 'match', bank: 'conflict' }, names: [] }] },
      ]);
      const right = await row(picpay, 50_000, '2026-03-04');
      await identify(picpay, PICPAY);
      list = await byIdentity();
      expect(list).toMatchObject([{ id: hinted, confidence: 'sure', leg: { named_account_id: null }, candidates: [{ transaction_id: right, account_id: picpay }] }]);
      expect(list[0]!.candidates).toHaveLength(1);
    });
  });

  /** The review of 4e9ce07. PIX rows as the sync writes them; `link` is the pass that runs after every sync. */
  describe('missing details and overruled hints', () => {
    const pix = async (accountId: string, amount: number, day: number, party?: Party) => {
      const id = await row(accountId, amount, `2026-11-0${day}`, party);
      await insertBankRow(pool, id, { externalId: id, raw: { category: 'Transfers', operationType: 'PIX' } });
      await pool.query(
        "update transactions t set import_id = 'pluggy:' || t.id, import_payee_name = p.name, import_payee_name_original = p.name from payees p where p.id = t.payee_id and t.id = $1",
        [id],
      );
      return id;
    };
    const link = () => withTransaction(pool, (client) => linkTransfers(client, b.budgetId));
    let caixinha: string;
    beforeEach(async () => {
      caixinha = await newAccount(b.budgetId, 'Caixinha', { type: 'savings' });
      await pool.query("update accounts set institution = case when id = $1 then 'Itau' else 'Nubank' end where budget_id = $2", [itau, b.budgetId]);
    });

    it('a hint to an account without details waits too when the bank data names another account', async () => {
      const out = await pix(itau, -50_000, 1, WEAK);
      await hint(out, caixinha);
      await pix(caixinha, 50_000, 1);
      await pix(nubank, 50_000, 5);
      expect(await link()).toBe(0);
      expect(await state(out)).toMatchObject({ transfer_transaction_id: null });
    });

    describe('the accounts are certain, only the row is not', () => {
      beforeEach(() => identify(caixinha, PICPAY));

      it('repeated transfers between the same two accounts link by amount and date', async () => {
        const out = await pix(itau, -50_000, 8, FULL);
        // The same amount went the same way before, in rows somebody edited.
        const edited = await row(itau, -50_000, '2026-11-01');
        await row(nubank, 50_000, '2026-11-01');
        const inn = await pix(nubank, 50_000, 8);
        expect(await byIdentity()).toMatchObject([{ id: out, confidence: 'choose', candidates: [{ transaction_id: inn }, {}] }]);
        expect(await link()).toBe(1);
        expect(await state(out)).toMatchObject({ transfer_transaction_id: inn });
        expect(await state(edited)).toMatchObject({ transfer_transaction_id: null });
      });

      it('but not when a payment from another account names the row too', async () => {
        const out = await pix(itau, -50_000, 4, FULL);
        const rival = await row(caixinha, -50_000, '2026-11-01', FULL);
        const inn = await pix(nubank, 50_000, 4);
        expect(await link()).toBe(0);
        expect((await byIdentity()).map((s) => [s.id, s.confidence, s.candidates[0]!.transaction_id]).sort()).toEqual([[out, 'choose', inn], [rival, 'choose', inn]].sort());
      });
    });

    it('a payment from another account is no doubt when both rows name each other', async () => {
      await identify(caixinha, PICPAY);
      const out = await pix(itau, -50_000, 8, FULL);
      await row(caixinha, -50_000, '2026-11-01', FULL);
      const inn = await pix(nubank, 50_000, 8, ITAU);
      expect(await link()).toBe(1);
      expect(await state(out)).toMatchObject({ transfer_transaction_id: inn });
    });

    it('a row that waits is never hidden by a sure match of its other side: both are to choose', async () => {
      // The receipt names Itaú. One payment of Itaú names Nubank or Caixinha, whose details are missing; the other one a stranger.
      const right = await pix(itau, -50_000, 6, WEAK);
      const inn = await pix(caixinha, 50_000, 6, { branch: ITAU.branch, account_number: ITAU.account_number });
      const stranger = await pix(itau, -50_000, 2, { document: '11144477735', bank_code: '260' });
      expect(await link()).toBe(0);
      expect((await suggestions()).map((s) => [s.id, s.confidence, s.candidates.map((c) => c.transaction_id)])).toEqual([[right, 'choose', [inn]], [stranger, 'choose', [inn]]]);
    });

    it('a pair that waits stays on the page when its other side has a sure match elsewhere', async () => {
      await identify(caixinha, PICPAY);
      const out = await pix(itau, -50_000, 8);
      const inn = await pix(nubank, 50_000, 8, { document: CPF, bank_code: '380' });
      const sure = await row(caixinha, -50_000, '2026-11-01', FULL);
      expect(await link()).toBe(0);
      const list = await suggestions();
      expect(list.find((s) => s.id === sure)).toMatchObject({ confidence: 'sure', candidates: [{ transaction_id: inn }] });
      expect(list.find((s) => s.id === out)).toMatchObject({ confidence: 'choose', candidates: [{ transaction_id: inn, identity_against: [{ transaction_id: inn, account_id: itau }] }] });
    });

    it('a held receipt is offered next to the older one identity finds, which is then no sure match', async () => {
      await identify(caixinha, PICPAY);
      const payment = await pix(itau, -50_000, 6, { document: CPF, bank_code: '260', ...FULL });
      const receipt = await pix(nubank, 50_000, 6, { document: '60701190000104', bank_code: '341' });
      const older = await pix(nubank, 50_000, 1);
      expect(await link()).toBe(0);
      const list = await suggestions();
      expect(list).toMatchObject([
        {
          id: payment,
          confidence: 'choose',
          candidates: [
            { transaction_id: older, identity: { kind: 'full' } },
            { transaction_id: receipt, identity: null, identity_against: [{ transaction_id: receipt, account_id: itau }], waits: { reason: 'contradicts' } },
          ],
        },
      ]);
      const pick = { kind: 'full', pairs: [{ transaction_id: payment, counterpart_id: older }] };
      expect((await approve(pick)).status).toBe(409);
      expect((await approve({ ...pick, choice: true })).status).toBe(200);
    });

    it('a held pair the person linked and undid is as it was: listed with its reason, and no sure match takes its place', async () => {
      const lone = await pix(itau, -70_000, 6, WEAK);
      const there = await pix(caixinha, 70_000, 6);
      await pool.query('update transactions set payee_id = null where id = any($1)', [[lone, there]]);
      const payment = await pix(itau, -50_000, 6, { document: CPF, bank_code: '260', ...FULL });
      const receipt = await pix(nubank, 50_000, 6, { document: '60701190000104', bank_code: '341' });
      await pix(nubank, 50_000, 1);
      expect(await link()).toBe(0);
      const before = await suggestions();
      expect(before.map((s) => [s.id, s.confidence, s.candidates.at(-1)!.waits?.reason]).sort()).toEqual([[lone, 'choose', 'names_other'], [payment, 'choose', 'contradicts']].sort());
      for (const [out, inn] of [[lone, there], [payment, receipt]]) {
        expect((await op('budget_transfers_link', { budget_id: b.budgetId, links: [{ transaction_id: out, counterpart_id: inn }] })).status).toBe(200);
        expect((await op('budget_transfers_unlink', { budget_id: b.budgetId, transaction_ids: [out] })).status).toBe(200);
        expect(await state(out!)).toMatchObject({ transfer_transaction_id: null, mark: 'manual' });
      }
      const pairs = (list: Suggestion[]) => list.map((s) => [s.id, s.confidence, s.candidates.map((c) => [c.transaction_id, c.waits])]);
      expect(pairs(await suggestions())).toEqual(pairs(before));
      expect(await link()).toBe(0);
    });

    it("a payment to a stranger's CPF is not linked to money on a card, with or without details; one to a company is", async () => {
      await identify(caixinha, PICPAY);
      const bare = await newAccount(b.budgetId, 'Card', { type: 'creditCard', group: 'CREDIT' });
      const known = await newAccount(b.budgetId, 'Known card', { type: 'creditCard', group: 'CREDIT' });
      await pool.query("update accounts set institution = 'Nubank' where id = any($1)", [[bare, known]]);
      await identify(known, WEAK);
      for (const [card, amount] of [[bare, 81_000], [known, 82_000]] as const) {
        const out = await pix(nubank, -amount, 3, { document: '11144477735', bank_code: '341', branch: '0500', account_number: '998877-1' });
        const refund = await pix(card, amount, 4);
        expect(await link()).toBe(0);
        expect((await suggestions()).find((s) => s.id === out)).toMatchObject({
          confidence: 'choose',
          candidates: [{ transaction_id: refund, identity_against: [{ transaction_id: out, account_id: card, names: [] }], waits: { reason: 'contradicts' } }],
        });
      }
      const bill = await pix(nubank, -83_000, 3, { document: '60701190000104', bank_code: '341' });
      const paid = await pix(known, 83_000, 4);
      expect(await link()).toBe(1);
      expect(await state(bill)).toMatchObject({ transfer_transaction_id: paid });
    });

    const random = (seed: number) => () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const pairsOf = async (db: Pick<typeof pool, 'query'>) =>
      (await db.query('select id, transfer_transaction_id as peer from transactions where budget_id = $1 and amount < 0 and transfer_transaction_id is not null', [b.budgetId])).rows.map((r) => `${r.id} ${r.peer}`);
    /** What a sync would link now, with the bank data or as if there were none. */
    const wouldLink = async (bankData: boolean) => {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const before = new Set(await pairsOf(client));
        if (!bankData) await client.query('delete from transaction_other_parties where budget_id = $1', [b.budgetId]);
        await linkTransfers(client, b.budgetId);
        return (await pairsOf(client)).filter((pair) => !before.has(pair));
      } finally {
        await client.query('rollback');
        client.release();
      }
    };
    /** The time a random test has for its budgets, and the limit to give it. */
    const WORLDS_MS = 240_000;
    const WORLDS_LIMIT = WORLDS_MS + 60_000;
    /**
     * 0 to `n` - 1. Fails when the time is up, before the test's own limit is: a test over its limit is reported but not stopped,
     * and would go on putting its budgets in `b` under the tests after it.
     */
    function* worlds(n: number): Generator<number> {
      const end = Date.now() + WORLDS_MS;
      for (let world = 0; world < n; world++) {
        if (Date.now() > end) throw new Error(`only ${world} of ${n} random budgets in ${WORLDS_MS} ms`);
        yield world;
      }
    }
    /** A budget of random rows, bank data, payee answers and, with `hints`, import hints. */
    const randomBudget = async (rnd: () => number, hints = false) => {
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
      b = await newBudget('lm1z-held');
      const accounts = [b.accountId, await newAccount(b.budgetId, 'Nubank'), await newAccount(b.budgetId, 'Savings', { type: 'savings' }), await newAccount(b.budgetId, 'PicPay'), await newAccount(b.budgetId, 'Card', { type: 'creditCard', group: 'CREDIT' })];
      await pool.query("update accounts set institution = (array['Itau', 'Nubank', 'Nubank', 'PicPay', 'Nubank'])[array_position($1::text[], id::text)] where budget_id = $2", [accounts, b.budgetId]);
      await identify(accounts[0]!, ITAU);
      await identify(accounts[1]!, NUBANK);
      if (rnd() < 0.5) await identify(accounts[3]!, PICPAY);
      const parties: (Party | undefined)[] = [undefined, undefined, WEAK, { ...WEAK, ...FULL }, FULL, ITAU, { document: CPF, bank_code: '380' }, { document: '11144477735', bank_code: '260' }, { document: '60701190000104', bank_code: '341' }];
      for (let n = 0; n < 14; n++) {
        const id = await pix(pick(accounts), pick([-50_000, 50_000, -80_000, 80_000]), 1 + Math.floor(rnd() * 9), pick(parties));
        if (rnd() < 0.3) await pool.query("update payees set transfer_rule = 'account' where id = (select payee_id from transactions where id = $1)", [id]);
        if (rnd() < 0.2) await pool.query('update transactions set payee_id = null, import_payee_name = null, import_payee_name_original = null where id = $1', [id]);
        if (rnd() < 0.15) await pool.query('update transactions set category_id = $1 where id = $2', [b.food, id]);
        if (hints && rnd() < 0.2) await hint(id, pick(accounts));
      }
    };

    describe('"Not a transfer" taken back (budget-4ied)', () => {
      const mark = async (ids: string[], to: 'dismissed' | null) => {
        expect((await op('budget_transfers_mark', { budget_id: b.budgetId, transaction_ids: ids, state: to })).status).toBe(200);
      };
      const everything = async () => ({
        rows: (
          await pool.query(
            `select t.id, t.payee_id, t.category_id, t.transfer_transaction_id, m.state as mark, m.released, h.account_id as hint
               from transactions t left join transfer_marks m on m.transaction_id = t.id left join transfer_hints h on h.transaction_id = t.id where t.budget_id = $1 order by t.id`,
            [b.budgetId],
          )
        ).rows,
        list: (await suggestions()).sort((x, y) => x.id.localeCompare(y.id)),
        links: (await wouldLink(true)).sort(),
      });

      it('the row has its import hint again, and is offered as before', async () => {
        const out = await pix(itau, -50_000, 1);
        await hint(out, nubank);
        await pix(nubank, 50_000, 5);
        const before = await everything();
        expect(before.list).toHaveLength(1);
        await mark([out], 'dismissed');
        expect(await suggestions()).toEqual([]);
        expect(await link()).toBe(0);
        await mark([out], null);
        expect(await everything()).toEqual(before);
      });

      it('a hint that ended while the row was marked does not come back', async () => {
        const out = await pix(itau, -50_000, 1);
        await hint(out, nubank);
        await mark([out], 'dismissed');
        expect((await op('budget_transactions_update', { budget_id: b.budgetId, id: out, patch: { category_id: b.food } })).status).toBeLessThan(300);
        await mark([out], null);
        expect(await state(out)).toMatchObject({ mark: null, hint: null });
      });

      it('a pair the person took back is still theirs: marked, marked again and cleared twice, the app does not link it', async () => {
        const out = await pix(itau, -50_000, 1);
        const inn = await pix(nubank, 50_000, 1);
        expect(await link()).toBe(1);
        expect((await op('budget_transfers_unlink', { budget_id: b.budgetId, transaction_ids: [out] })).status).toBe(200);
        const before = await everything();
        await mark([out, inn], 'dismissed');
        await mark([out, inn], 'dismissed');
        for (let n = 0; n < 2; n++) {
          await mark([out, inn], null);
          expect(await everything()).toEqual(before);
          expect(await link()).toBe(0);
        }
      });

      it('a marked row that is linked by hand and undone is marked again, and cleared the app does not link it', async () => {
        const out = await pix(itau, -50_000, 1);
        const inn = await pix(nubank, 50_000, 1);
        await hint(out, nubank);
        await mark([out], 'dismissed');
        const { assignment_id } = (await op('budget_transfers_assign', { budget_id: b.budgetId, account_id: nubank, rows: [{ transaction_id: out, counterpart_id: inn }] })).json as { assignment_id: string };
        expect((await undo(assignment_id)).status).toBe(200);
        expect(await state(out)).toMatchObject({ mark: 'dismissed', hint: nubank, transfer_transaction_id: null });
        await mark([out], null);
        expect(await state(out)).toMatchObject({ mark: 'manual', hint: nubank });
        expect(await link()).toBe(0);
      });

      it('a marked bank row kept as the real one of a duplicate, undone and cleared, has the mark from before', async () => {
        const out = await pix(itau, -50_000, 1);
        const { payee_id: payeeId } = (await pool.query('select payee_id from transactions where id = $1', [out])).rows[0];
        expect((await op('budget_transfers_create_peers', { budget_id: b.budgetId, payee_id: payeeId, account_id: nubank, transaction_ids: [out] })).status).toBe(200);
        const created = (await state(out)).transfer_transaction_id;
        const bank = await pix(nubank, 50_000, 1);
        await pool.query("insert into transfer_marks (transaction_id, budget_id, state) values ($1, $2, 'manual')", [bank, b.budgetId]);
        await mark([bank], 'dismissed');
        const kept = await op('budget_duplicates_keep_bank_row', { budget_id: b.budgetId, reconciliation_id: created, bank_transaction_id: bank });
        expect(kept.status, JSON.stringify(kept.json)).toBe(200);
        expect(await state(bank)).toMatchObject({ mark: null, transfer_transaction_id: out });
        expect((await op('budget_duplicates_undo', { budget_id: b.budgetId, step_id: (kept.json as { step_id: string }).step_id })).status).toBe(200);
        expect(await state(bank)).toMatchObject({ mark: 'dismissed', transfer_transaction_id: null });
        await mark([bank], null);
        expect(await state(bank)).toMatchObject({ mark: 'manual' });
      });

      it('random budgets: every row, the list and what the app would link are as before', async () => {
        const rnd = random(41);
        let [held, manual, hinted] = [0, 0, 0];
        for (const world of worlds(40)) {
          await randomBudget(rnd, true);
          if (world % 2 === 0) {
            // Pairs the app linked and the person took back.
            await link();
            const linked = (await pool.query('select id from transactions where budget_id = $1 and transfer_transaction_id is not null and amount < 0 order by id', [b.budgetId])).rows.map((r) => r.id as string);
            const some = linked.filter(() => rnd() < 0.7);
            if (some.length > 0) expect((await op('budget_transfers_unlink', { budget_id: b.budgetId, transaction_ids: some })).status).toBe(200);
            // And some it did not link itself: any row can have been undone before.
            await pool.query("insert into transfer_marks (transaction_id, budget_id, state) select id, budget_id, 'manual' from transactions where budget_id = $1 and transfer_transaction_id is null and date = '2026-11-03' on conflict do nothing", [b.budgetId]);
          }
          const before = await everything();
          const ids = before.rows.filter((r) => r.transfer_transaction_id === null && rnd() < 0.6).map((r) => r.id as string);
          if (ids.length === 0) continue;
          await mark(ids, 'dismissed');
          await mark(ids, null);
          expect({ world, ...(await everything()) }).toEqual({ world, ...before });
          held += before.list.flatMap((s) => s.candidates).filter((c) => c.waits).length;
          manual += before.rows.filter((r) => ids.includes(r.id) && r.mark === 'manual').length;
          hinted += before.rows.filter((r) => ids.includes(r.id) && r.hint !== null).length;
        }
        expect(Math.min(held, manual, hinted)).toBeGreaterThan(5);
      }, WORLDS_LIMIT);
    });

    it('a held pair linked and undone, by any way there is, leaves the list as it was, and the app never links it again', async () => {
      const rnd = random(11);
      const undone = new Set<string>();
      const payeeOf = async (id: string) =>
        (await pool.query('select t.payee_id as id, p.transfer_rule as answer from transactions t left join payees p on p.id = t.payee_id where t.id = $1', [id])).rows[0] as { id: string | null; answer: string | null };
      const ok = <T extends { status: number }>(res: T): T => {
        expect(res.status).toBe(200);
        return res;
      };
      const linkByHand = async (from: string, to: string) => {
        ok(await op('budget_transfers_link', { budget_id: b.budgetId, links: [{ transaction_id: from, counterpart_id: to }] }));
        return () => op('budget_transfers_unlink', { budget_id: b.budgetId, transaction_ids: [from] });
      };
      const approveChoice = async (out: string, inn: string, kind: string | undefined, byStep: boolean) => {
        if (!kind) return null;
        const { json } = ok(await approve({ kind, choice: true, pairs: [{ transaction_id: out, counterpart_id: inn }] }));
        return () => (byStep ? undo((json as { assignment_id: string }).assignment_id) : op('budget_transfers_unlink', { budget_id: b.budgetId, transaction_ids: [out] }));
      };
      const answerCard = async (id: string) => {
        const payee = await payeeOf(id);
        if (payee.id === null) return null;
        const { json } = ok(await op('budget_payees_set_answer', { budget_id: b.budgetId, id: payee.id, answer: { kind: 'transfer', account_id: null } }));
        const step = (json as { assignment_id: string | null }).assignment_id;
        return async () => {
          const res = step ? await undo(step) : { status: 200 };
          // Only the answer that was not there before is the step's to take away.
          if (payee.answer === null) ok(await op('budget_payees_set_answer', { budget_id: b.budgetId, id: payee.id!, answer: null }));
          return res;
        };
      };
      for (const world of worlds(40)) {
        await randomBudget(rnd, true);
        await link();
        const listed = async () => (await suggestions()).sort((a, z) => a.id.localeCompare(z.id));
        const held = (await listed()).flatMap((s) => s.candidates.filter((c) => c.waits).map((c) => ({ out: s.id, inn: c.transaction_id, kind: c.identity?.kind })));
        for (const { out, inn, kind } of held) {
          const ways = {
            'from the payment': () => linkByHand(out, inn),
            'from the receipt': () => linkByHand(inn, out),
            'approve, undo the step': () => approveChoice(out, inn, kind, true),
            'approve, unlink': () => approveChoice(out, inn, kind, false),
            'answer of the receipt': () => answerCard(inn),
            'answer of the payment': () => answerCard(out),
          };
          // An answer links no pair that was taken back before, so every other budget starts with the answers.
          const order = Object.entries(ways);
          for (const [way, go] of world % 2 === 0 ? order : order.reverse()) {
            const before = await listed();
            const takeBack = await go();
            if (!takeBack) continue;
            if ((await state(out)).transfer_transaction_id === inn) undone.add(way);
            ok(await takeBack());
            expect({ world, way, list: await listed() }).toEqual({ world, way, list: before });
            expect(await wouldLink(true)).toEqual([]);
          }
        }
      }
      // The answers link few held pairs: they have their own test below.
      expect([...undone]).toEqual(expect.arrayContaining(['from the payment', 'from the receipt', 'approve, undo the step', 'approve, unlink']));
    }, WORLDS_LIMIT);

    for (const side of ['payment', 'receipt'] as const) {
      it(`a held pair linked by the answer of the payee of the ${side} is held and listed as before once that is undone`, async () => {
        const out = await pix(itau, -50_000, 1, WEAK);
        await pix(caixinha, 50_000, 1);
        await hint(out, caixinha);
        await link();
        const before = await suggestions();
        const [{ transaction_id: inn, waits }] = before.find((s) => s.id === out)!.candidates;
        expect(waits).toMatchObject({ reason: 'names_other' });
        const { payee_id: payeeId } = (await pool.query('select payee_id from transactions where id = $1', [side === 'payment' ? out : inn])).rows[0];
        const answer = await op('budget_payees_set_answer', { budget_id: b.budgetId, id: payeeId, answer: { kind: 'transfer', account_id: null } });
        expect(answer).toMatchObject({ status: 200, json: { filled: 1 } });
        expect(await state(out)).toMatchObject({ transfer_transaction_id: inn, hint: null });
        expect((await undo((answer.json as { assignment_id: string }).assignment_id)).status).toBe(200);
        expect(await suggestions()).toEqual(before);
        expect(await link()).toBe(0);
        expect(await state(out)).toMatchObject({ transfer_transaction_id: null, hint: caixinha });
      });
    }

    it('a pair linked by hand keeps its import hints through the undo', async () => {
      const out = await pix(itau, -50_000, 1, WEAK);
      const inn = await pix(caixinha, 50_000, 1);
      await hint(out, caixinha);
      const before = await suggestions();
      expect((await op('budget_transfers_link', { budget_id: b.budgetId, links: [{ transaction_id: out, counterpart_id: inn }] })).status).toBe(200);
      expect(await state(out)).toMatchObject({ transfer_transaction_id: inn, hint: null });
      expect((await op('budget_transfers_unlink', { budget_id: b.budgetId, transaction_ids: [out] })).status).toBe(200);
      expect(await state(out)).toMatchObject({ transfer_transaction_id: null, hint: caixinha, mark: 'manual' });
      expect(await suggestions()).toEqual(before);
      expect(await link()).toBe(0);
    });

    it('a pair accepted in Categorize is not linked again after that is undone', async () => {
      const out = await pix(itau, -50_000, 1);
      const inn = await pix(nubank, 50_000, 1);
      expect(await op('categorize_accept', { budget_id: b.budgetId, items: [{ transaction_id: out, transfer_account_id: nubank }] })).toMatchObject({ status: 200, json: { accepted: 1 } });
      expect(await state(out)).toMatchObject({ transfer_transaction_id: inn });
      expect(await op('categorize_undo', { budget_id: b.budgetId, transaction_ids: [out] })).toMatchObject({ status: 200, json: { restored: 1 } });
      expect(await link()).toBe(0);
      expect(await state(out)).toMatchObject({ transfer_transaction_id: null });
    });

    it('a pair whose two rows are of the answered payee is not linked again after the answer is undone', async () => {
      const out = await pix(itau, -50_000, 1);
      const inn = await pix(nubank, 50_000, 1);
      const { payee_id: payeeId } = (await pool.query('update transactions set payee_id = (select payee_id from transactions where id = $1) where id = $2 returning payee_id', [out, inn])).rows[0];
      const answer = await op('budget_payees_set_answer', { budget_id: b.budgetId, id: payeeId, answer: { kind: 'transfer', account_id: null } });
      expect(answer).toMatchObject({ status: 200, json: { filled: 2 } });
      expect(await state(out)).toMatchObject({ transfer_transaction_id: inn });
      expect((await undo((answer.json as { assignment_id: string }).assignment_id)).status).toBe(200);
      expect(await link()).toBe(0);
      expect(await state(out)).toMatchObject({ transfer_transaction_id: null, mark: 'manual' });
      expect((await suggestions()).find((s) => s.id === out)).toMatchObject({ confidence: 'sure', candidates: [{ transaction_id: inn }] });
    });

    it('a row marked "not a transfer" goes from the Transfers page to the category queue, also while its payee has a transfer answer', async () => {
      const out = await pix(itau, -50_000, 1);
      const { payee_id: payeeId } = (await pool.query('select payee_id from transactions where id = $1', [out])).rows[0];
      expect((await op('budget_payees_set_answer', { budget_id: b.budgetId, id: payeeId, answer: { kind: 'transfer', account_id: null } })).status).toBe(200);
      const shows = async (name: string) => {
        const res = await op(name, { budget_id: b.budgetId });
        expect(res.status).toBe(200);
        return JSON.stringify(res.json).includes(out);
      };
      const mark = (state: 'dismissed' | null) => op('budget_transfers_mark', { budget_id: b.budgetId, transaction_ids: [out], state });
      expect(await shows('budget_transfer_payees_list')).toBe(true);
      await mark('dismissed');
      expect([await shows('budget_transfer_payees_list'), await shows('categorize_queue_list')]).toEqual([false, true]);
      await mark(null);
      expect(await shows('budget_transfer_payees_list')).toBe(true);
    });

    it('"Transfer" on a card links no pair the app holds for the person, and the list marks exactly the rows it links', async () => {
      const rnd = random(23);
      let linked = 0;
      let held = 0;
      for (const world of worlds(60)) {
        await randomBudget(rnd, world % 2 === 0);
        // Payees with several rows, as on the page.
        const some = (await pool.query('select id from payees where budget_id = $1 and transfer_account_id is null order by id limit 3', [b.budgetId])).rows.map((r) => r.id as string);
        await pool.query('update transactions set payee_id = ($2::text[])[1 + abs(hashtext(id)) % 3] where budget_id = $1 and payee_id is not null and transfer_transaction_id is null', [b.budgetId, some]);
        // Some as a sync leaves them; in the others the pairs the app is sure of are still there to answer.
        if (world % 4 === 0) await link();
        const groups = (await op('budget_transfer_payees_list', { budget_id: b.budgetId })).json as { rows: { transaction_id: string; matched: boolean; match_transaction_id: string | null; bank_data: string | null }[] }[];
        const rows = groups.flatMap((g) => g.rows);
        const pairs = await cardPairs(pool, b.budgetId, rows.map((r) => r.transaction_id));
        expect({ world, pairs }).toEqual({ world, pairs: new Map(rows.filter((r) => r.matched && r.bank_data !== 'in_doubt').map((r) => [r.transaction_id, r.match_transaction_id!])) });
        const waits = (await suggestions()).flatMap((s) => s.candidates.filter((c) => c.waits).map((c) => [s.id, c.transaction_id, c.waits!.reason] as const));
        expect({ world, taken: waits.filter(([out, inn]) => pairs.get(out) === inn || pairs.get(inn) === out) }).toEqual({ world, taken: [] });
        linked += pairs.size;
        held += waits.length;
      }
      expect(linked).toBeGreaterThan(10);
      expect(held).toBeGreaterThan(10);
    }, WORLDS_LIMIT);

    it('every pair the app holds is listed with a reason, before and after a sync, and no bulk approval takes one of its rows elsewhere', async () => {
      const rnd = random(7);
      const reasons = new Set<string>();
      for (const world of worlds(60)) {
        await randomBudget(rnd);
        const heldAreShown = async () => {
          const makes = new Set(await wouldLink(true));
          const held = (await wouldLink(false)).filter((pair) => !makes.has(pair));
          const list = await suggestions();
          expect(new Set(list.map((s) => s.id)).size).toBe(list.length);
          for (const [out, inn] of held.map((pair) => pair.split(' '))) {
            const entry = list.find((s) => s.id === out);
            expect(entry).toMatchObject({ confidence: 'choose' });
            const candidate = entry!.candidates.find((c) => c.transaction_id === inn)!;
            const { reason, other_rows } = candidate.waits!;
            reasons.add(reason);
            if (reason === 'in_doubt') expect(candidate.identity!.evidence.some((e) => e.also_fits.length > 0)).toBe(true);
            else if (reason === 'other_rows') expect(other_rows.length).toBeGreaterThan(0);
            else expect(candidate.identity_against!.length).toBeGreaterThan(0);
          }
          expect(list.flatMap((s) => s.candidates.filter((c) => c.waits).map((c) => `${s.id} ${c.transaction_id}`)).sort()).toEqual(held.sort());
        };
        await heldAreShown();
        await link();
        await heldAreShown();
      }
      expect([...reasons].sort()).toEqual(['contradicts', 'in_doubt', 'names_other', 'other_rows']);
    }, WORLDS_LIMIT);

    it('the payee card warns, as the list does, about a pair whose bank data names another account', async () => {
      const out = await row(itau, -50_000, '2026-11-01', WEAK);
      const inn = await row(caixinha, 50_000, '2026-11-01');
      const against = (await suggestions()).find((s) => s.id === out)!.candidates[0]!.identity_against;
      expect(against).toMatchObject([{ transaction_id: out, account_id: caixinha, names: [{ account_name: 'Nubank' }] }]);
      const payeeId = (await pool.query('select payee_id from transactions where id = $1', [out])).rows[0].payee_id;
      const cards = (await op('budget_transfer_payees_list', { budget_id: b.budgetId })).json as { payee_id: string; rows: unknown[] }[];
      expect(cards.find((c) => c.payee_id === payeeId)!.rows).toMatchObject([
        { transaction_id: out, matched: true, bank_data: 'in_doubt', also_fits: [{ account_id: nubank, account_name: 'Nubank' }], identity_against: against },
      ]);
      expect(await op('budget_payees_set_answer', { budget_id: b.budgetId, id: payeeId, answer: { kind: 'transfer', account_id: null } })).toMatchObject({ status: 200, json: { filled: 1 } });
      expect(await state(out)).toMatchObject({ transfer_transaction_id: inn });
    });

    // Both automatic ways a pair links: amount and date alone, and the standing "Transfer" answer of a payee (rows a person edited).
    for (const standing of [false, true]) {
      describe(standing ? 'a standing payee answer' : 'amount and date alone', () => {
        const payment = async (party?: Party) => {
          if (!standing) return pix(itau, -50_000, 1, party);
          const id = await row(itau, -50_000, '2026-11-01', party);
          await pool.query("update payees set transfer_rule = 'account' where id = (select payee_id from transactions where id = $1)", [id]);
          return id;
        };
        const receipt = (accountId: string, day = 1, party?: Party) => (standing ? row(accountId, 50_000, `2026-11-0${day}`, party) : pix(accountId, 50_000, day, party));
        const otherBank = { document: CPF, bank_code: '380' };
        const waits = async (out: string) => {
          const before = await count();
          expect(await link()).toBe(0);
          expect(await state(out)).toMatchObject({ transfer_transaction_id: null, transfer_account_id: null });
          expect(await count()).toBe(before);
          return (await suggestions()).find((s) => s.id === out)!;
        };

        it('waits when the bank data of either row rules the other account out, and says what differs', async () => {
          const out = await payment(otherBank);
          const inn = await receipt(nubank);
          expect(await waits(out)).toMatchObject({ confidence: 'choose', candidates: [{ transaction_id: inn, identity_against: [{ transaction_id: out, fields: { bank: 'conflict' } }] }] });
        });

        it('waits when it is the other row that says so', async () => {
          const out = await payment();
          const inn = await receipt(nubank, 1, otherBank);
          expect(await waits(out)).toMatchObject({ confidence: 'choose', candidates: [{ transaction_id: inn, identity_against: [{ transaction_id: inn, account_id: itau }] }] });
        });

        it('waits when the bank data names another account that has no row, and says which', async () => {
          const out = await payment(WEAK);
          const inn = await receipt(caixinha);
          expect(await waits(out)).toMatchObject({
            confidence: 'choose',
            identity_kind: null,
            candidates: [{ transaction_id: inn, identity_against: [{ transaction_id: out, account_id: caixinha, names: [{ account_name: 'Nubank' }] }] }],
          });
        });

        it('waits when an account without details may be meant too', async () => {
          const out = await payment(WEAK);
          const inn = await receipt(nubank);
          expect(await waits(out)).toMatchObject({ confidence: 'choose', candidates: [{ transaction_id: inn, identity: { evidence: [{ also_fits: [{ account_name: 'Caixinha' }] }] } }] });
        });

        it('waits when the bank data leaves several rows to choose from', async () => {
          await identify(caixinha, PICPAY);
          const out = await payment(WEAK);
          const inn = [await receipt(nubank, 1), await receipt(nubank, 4)];
          expect(await waits(out)).toMatchObject({ confidence: 'choose', candidates: inn.map((transaction_id) => ({ transaction_id })) });
        });

        it('waits when two payments may be the one that was received', async () => {
          await identify(caixinha, PICPAY);
          const outs = [await payment(WEAK), await row(itau, -50_000, '2026-11-03', WEAK)];
          await receipt(nubank);
          await waits(outs[0]!);
          expect(await byIdentity()).toMatchObject(outs.map((id) => ({ id, confidence: 'choose' })).reverse());
        });

        for (const [what, party, back] of [
          ['is silent', undefined, undefined],
          ['agrees', FULL, undefined],
          ["is the row's own account", ITAU, undefined],
          ['is in doubt on one row and certain on the other', WEAK, ITAU],
        ] as const)
          it(`links when the bank data ${what}`, async () => {
            const out = await payment(party);
            const inn = await receipt(nubank, 1, back);
            expect(await link()).toBe(1);
            expect(await state(out)).toMatchObject({ transfer_transaction_id: inn });
          });

        it('a link made before stays when the bank data would now make it wait', async () => {
          const out = await payment();
          const inn = await receipt(nubank);
          expect(await link()).toBe(1);
          await pool.query(
            "insert into transaction_other_parties (transaction_id, budget_id, direction, document, document_type, bank_code) values ($1, $2, 'receiver', $3, 'cpf', '380')",
            [out, b.budgetId, CPF],
          );
          expect(await link()).toBe(0);
          expect(await state(out)).toMatchObject({ transfer_transaction_id: inn });
        });
      });
    }

    it('the wrong account is not sure while one without details may be meant', async () => {
      const out = await pix(itau, -50_000, 1, WEAK);
      const wrong = await pix(nubank, 50_000, 5);
      expect(await byIdentity()).toMatchObject([
        { id: out, confidence: 'choose', candidates: [{ transaction_id: wrong, identity: { evidence: [{ also_fits: [{ account_name: 'Caixinha' }] }] } }] },
      ]);
      expect((await approve({ kind: 'weak', pairs: [{ transaction_id: out, counterpart_id: wrong }] })).status).toBe(409);
    });

    it("clearing an account's details never makes the other one sure", async () => {
      await identify(caixinha, { document: CPF, bank_code: '260' });
      const out = await pix(itau, -50_000, 1, WEAK);
      await pix(nubank, 50_000, 5);
      expect(await byIdentity()).toMatchObject([{ id: out, confidence: 'choose' }]);
      const cleared = await op('budget_account_identity_set', { id: caixinha, budget_id: b.budgetId, document: null, bank_code: null });
      expect(cleared.status).toBe(200);
      expect(await byIdentity()).toMatchObject([{ id: out, confidence: 'choose' }]);
    });

    it('an overruled row costs no other row its link, and stays offered with the reason', async () => {
      const o = await pix(itau, -50_000, 1, { document: CPF, bank_code: '380' });
      await hint(o, nubank);
      const p = await pix(itau, -50_000, 2);
      const i1 = await pix(nubank, 50_000, 1);
      const i2 = await pix(nubank, 50_000, 2);
      expect(await link()).toBe(1);
      expect(await state(p)).toMatchObject({ transfer_transaction_id: i2 });
      expect(await link()).toBe(0);
      expect(await suggestions()).toMatchObject([{ id: o, confidence: 'choose', identity_kind: null, candidates: [{ transaction_id: i1, identity_against: [{ fields: { bank: 'conflict' } }] }] }]);
    });

    it('the wrong bank typed on the account: to choose, with what differs, and the person can still link it', async () => {
      await identify(nubank, { bank_code: '077' });
      const out = await pix(itau, -50_000, 1, { ...WEAK, ...FULL });
      await hint(out, nubank);
      const inn = await pix(nubank, 50_000, 1);
      expect(await link()).toBe(0);
      expect(await suggestions()).toMatchObject([
        {
          id: out,
          confidence: 'choose',
          candidates: [{ transaction_id: inn, identity: null, identity_against: [{ transaction_id: out, account_id: nubank, fields: { document: 'match', bank: 'conflict', branch: 'match', account_number: 'match' } }] }],
        },
      ]);
      expect((await op('budget_transfers_link', { budget_id: b.budgetId, links: [{ transaction_id: out, counterpart_id: inn }] })).status).toBe(200);
      expect(await state(out)).toMatchObject({ transfer_transaction_id: inn });
    });

    it("a party that is the row's own account says nothing against the hint", async () => {
      const out = await pix(itau, -50_000, 1, ITAU);
      await hint(out, nubank);
      await pix(nubank, 50_000, 1);
      expect(await link()).toBe(1);
    });
  });

  describe('the look-back', () => {
    it('a user edit: past rows are offered, a categorized one too', async () => {
      const picpay = await newAccount(b.budgetId, 'PicPay');
      const out = await row(itau, -50_000, '2020-03-01', { document: CPF, bank_code: '380' }, b.food);
      const inn = await row(picpay, 50_000, '2020-03-02', undefined, b.dining);
      expect(await byIdentity()).toEqual([]);
      expect((await identify(picpay, PICPAY)).status).toBe(200);
      expect(await byIdentity()).toMatchObject([{ id: out, identity_kind: 'weak', leg: { category_id: b.food }, candidates: [{ transaction_id: inn, category_id: b.dining }] }]);
    });

    it('a bank sync that learns who holds the account', async () => {
      const picpay = await newAccount(b.budgetId, 'PicPay');
      await linkUpstream(picpay, 'up-picpay');
      const out = await row(itau, -50_000, '2020-03-01', { document: CPF, bank_code: '380' }, b.food);
      await row(picpay, 50_000, '2020-03-02', undefined, b.dining);
      await sync();
      expect(await byIdentity()).toEqual([]);
      identities = { 'up-picpay': { document: CPF, documentType: 'cpf', bankCode: '380', ispb: '22896431', branch: '0001', accountNumber: '888123-4', holderName: 'Ana' } };
      await sync();
      expect(await byIdentity()).toMatchObject([{ id: out, identity_kind: 'weak' }]);
    });

    it('the other row arriving later, by sync', async () => {
      await linkUpstream(nubank, 'up-nu');
      const out = await row(itau, -50_000, '2026-03-01', FULL, b.food);
      await sync();
      expect(await byIdentity()).toEqual([]);
      upstream = [upstreamRow('in', 'up-nu', 50_000, '2026-03-02')];
      expect(await sync()).toMatchObject({ added: 1, failed: 0 });
      expect(await byIdentity()).toMatchObject([{ id: out, identity_kind: 'full', confidence: 'sure' }]);
      expect(await count()).toBe(2);
    });

    it('the other row arriving later, by file import, with the party a Contabilizei row hides', async () => {
      const empresa = await newAccount(b.budgetId, 'Empresa');
      const inn = await row(nubank, 1_800_000, '2026-03-10', undefined, b.food);
      expect(await byIdentity()).toEqual([]);
      const res = await op('budget_transactions_bulk_import', {
        budget_id: b.budgetId,
        account_id: empresa,
        txns: [
          {
            date: '2026-03-12',
            inflow: 0,
            outflow: 1_800_000,
            category_id: null,
            payee: 'Pix enviado',
            memo: 'PIX',
            metadata: {
              source: 'contabilizei',
              line: 2,
              columns: {},
              description: 'Pix enviado',
              type: 'PIX',
              counterparty: { name: 'Ana', document: '***.***.**9-09', agency: '0001', account: '*****417' },
            },
          },
        ],
      });
      expect(res.status).toBe(201);
      expect(await byIdentity()).toMatchObject([{ identity_kind: 'partial', confidence: 'sure', leg: { account_id: empresa }, candidates: [{ transaction_id: inn }] }]);
      expect(await count()).toBe(2);
    });
  });

  describe('approving', () => {
    it('one: both rows become the transfer and lose their category; the undo gives everything back', async () => {
      const out = await row(itau, -50_000, '2026-03-01', FULL, b.food);
      const inn = await row(nubank, 50_000, '2026-03-02', undefined, b.dining);
      await hint(out, nubank);
      await hint(inn, itau);
      const before = [await state(out), await state(inn)];
      const rows = await count();
      const res = await approve({ kind: 'full', pairs: [{ transaction_id: out, counterpart_id: inn }] });
      expect(res).toMatchObject({ status: 200, json: { approved: 1 } });
      expect(await state(out)).toMatchObject({ category_id: null, transfer_account_id: nubank, transfer_transaction_id: inn });
      expect(await state(inn)).toMatchObject({ category_id: null, transfer_account_id: itau, transfer_transaction_id: out });
      expect(await count()).toBe(rows);
      expect(await suggestions()).toEqual([]);

      expect((await undo(res.json.assignment_id)).status).toBe(200);
      const after = [await state(out), await state(inn)];
      const { mark: _a, ...outAfter } = after[0]!;
      const { mark: _b, ...outBefore } = before[0]!;
      expect(outAfter).toEqual(outBefore);
      expect({ ...after[1], mark: null }).toEqual({ ...before[1], mark: null });
      expect(await byIdentity()).toMatchObject([{ id: out }]);
      expect((await undo(res.json.assignment_id)).json).toMatchObject({ unlinked: 0 });
    });

    it('every one of a kind, one account or all, is one step to undo', async () => {
      const picpay = await newAccount(b.budgetId, 'PicPay');
      await identify(picpay, PICPAY);
      const pair = async (to: string, amount: number, party: Party) => [await row(itau, -amount, '2026-03-01', party, b.food), await row(to, amount, '2026-03-02')] as const;
      const a = await pair(nubank, 10_000, WEAK);
      const c = await pair(nubank, 20_000, WEAK);
      const d = await pair(picpay, 30_000, { document: CPF, bank_code: '380' });
      const full = await pair(nubank, 40_000, FULL);
      const linked = async () => Promise.all([a, c, d, full].map(async ([o]) => (await state(o)).transfer_transaction_id !== null));

      const some = await approveShown('weak', nubank);
      expect(some).toMatchObject({ status: 200, json: { approved: 2 } });
      expect(await linked()).toEqual([true, true, false, false]);
      expect((await op('budget_transfers_assignments_list', { budget_id: b.budgetId })).json).toMatchObject([
        { id: some.json.assignment_id, kind: 'identity', identity_kind: 'weak', account_id: nubank },
      ]);
      expect((await undo(some.json.assignment_id)).status).toBe(200);
      expect(await linked()).toEqual([false, false, false, false]);

      const all = await approveShown('weak');
      expect(all.json.approved).toBe(3);
      expect(await linked()).toEqual([true, true, true, false]);
      expect((await undo(all.json.assignment_id)).status).toBe(200);
      expect(await linked()).toEqual([false, false, false, false]);
      expect((await state(a[0])).category_id).toBe(b.food);
    });

    it('takes only named pairs, of one kind, and one at a time for a choice', async () => {
      const pairs = [1, 2].map(() => ({ transaction_id: newId(), counterpart_id: newId() }));
      for (const input of [{}, { kind: 'full' }, { pairs }, { kind: 'full', pairs: [] }, { kind: 'full', pairs, choice: true }]) expect((await approve(input)).status).toBe(400);
      expect((await approve({ kind: 'full', pairs })).status).toBe(404);
    });

    it('all or nothing: refused when any pair is no longer as it was shown, also when the number is the same', async () => {
      const pair = async (amount: number, party: Party = WEAK) => ({ transaction_id: await row(itau, -amount, '2026-03-01', party), counterpart_id: await row(nubank, amount, '2026-03-01') });
      const pairs = [await pair(10_000), await pair(20_000)];
      const nothing = async () => {
        for (const p of pairs) expect(await state(p.transaction_id)).toMatchObject({ transfer_transaction_id: null });
      };
      expect(await approve({ kind: 'full', pairs })).toMatchObject({ status: 409, json: { code: 'transfer_suggestions_changed' } });
      // A second equal row arrives in Nubank: the first pair is to choose now.
      const second = await row(nubank, 10_000, '2026-03-02');
      expect(await approve({ kind: 'weak', pairs })).toMatchObject({ status: 409, json: { code: 'transfer_suggestions_changed' } });
      await nothing();
      // It leaves, and another sure pair comes: still two sure ones, but not the two that were shown.
      await pool.query('update transactions set deleted = true where id = any($1)', [[second, pairs[1]!.counterpart_id]]);
      await pair(30_000);
      expect((await byIdentity()).filter((s) => s.confidence === 'sure')).toHaveLength(2);
      expect((await approve({ kind: 'weak', pairs: [pairs[0]!, pairs[0]!] })).status).toBe(400);
      expect((await approve({ kind: 'weak', pairs })).status).toBe(404);
      await nothing();
      // A pick made while it was to choose is refused once it is sure.
      expect((await approve({ kind: 'weak', pairs: [pairs[0]!], choice: true })).status).toBe(409);
      expect((await approve({ kind: 'weak', pairs: [pairs[0]!] })).status).toBe(200);
    });
  });

  describe('nothing else applies what identity offers', () => {
    const named = (code: string) => ({ status: 409, json: { code } });
    const payeeOf = async (id: string) => (await pool.query('select payee_id from transactions where id = $1', [id])).rows[0].payee_id as string;
    const answerTransfer = (payeeId: string) => op('budget_payees_set_answer', { budget_id: b.budgetId, id: payeeId, answer: { kind: 'transfer', account_id: null } });

    const cardOf = async (payeeId: string) =>
      ((await op('budget_transfer_payees_list', { budget_id: b.budgetId })).json as { payee_id: string; matched: number; to_check: number; rows: { transaction_id: string; matched: boolean; identity_suggestion_id: string | null; bank_data: string | null; also_fits: { account_id: string; account_name: string }[]; identity_against?: unknown[] }[] }[]).find((g) => g.payee_id === payeeId)!;
    const linkPass = () => withTransaction(pool, (client) => linkTransfers(client, b.budgetId));
    /** Four pairs of edited rows (amount and date alone never link them), the outflows of one payee, and what is to happen to each. */
    const answered = async () => {
      const savings = await newAccount(b.budgetId, 'Savings');
      await identify(savings, PICPAY);
      const payeeId = await payeeOf(await row(itau, -1_000, '2025-01-01'));
      const out = async (amount: number, party?: Party) => {
        const id = await row(itau, amount, '2026-03-01', party);
        await pool.query('update transactions set payee_id = $1 where id = $2', [payeeId, id]);
        return id;
      };
      const plain = await out(-10_000);
      const plainPeer = await row(nubank, 10_000, '2026-03-02');
      const same = await out(-20_000, WEAK);
      const samePeer = await row(nubank, 20_000, '2026-03-02');
      // Identity offers the row in Nubank six days later, amount and date the one in Savings.
      const other = await out(-30_000, FULL);
      await row(savings, 30_000, '2026-03-02');
      const otherPeer = await row(nubank, 30_000, '2026-03-07');
      const choose = await out(-40_000, WEAK);
      await row(nubank, 40_000, '2026-03-02');
      await row(nubank, 40_000, '2026-03-06');
      // Nubank's account by its number, and the only row of the amount is in Savings.
      const against = await out(-50_000, FULL);
      await row(savings, 50_000, '2026-03-02');
      return { payeeId, links: [[plain, plainPeer], [same, samePeer]] as const, waits: [other, choose, against], other, otherPeer };
    };
    const expectAnswered = async ({ links, waits, other, otherPeer }: Awaited<ReturnType<typeof answered>>, method: string) => {
      for (const [id, peer] of links) expect(await state(id)).toMatchObject({ transfer_transaction_id: peer });
      expect((await pool.query('select distinct method from transfer_links where budget_id = $1', [b.budgetId])).rows).toEqual([{ method }]);
      for (const id of waits) expect(await state(id)).toMatchObject({ transfer_transaction_id: null });
      expect((await suggestions()).map((s) => s.id)).toEqual(expect.arrayContaining(waits));
      // The pair the answer would have made is held, so it is listed too, last and with the reason.
      expect((await byIdentity()).find((s) => s.id === other)).toMatchObject({
        confidence: 'choose',
        candidates: [{ transaction_id: otherPeer }, { identity: null, waits: { reason: 'contradicts' } }],
      });
    };

    it('a payee answer links the pairs identity agrees with or is silent on, and its card shows exactly those', async () => {
      const a = await answered();
      const card = await cardOf(a.payeeId);
      expect(card.rows.filter((r) => r.matched).map((r) => r.transaction_id).sort()).toEqual(a.links.map(([id]) => id).sort());
      expect(card).toMatchObject({ matched: 2, to_check: 3 });
      const [[plain], [same]] = a.links;
      const [other, choose, against] = a.waits;
      // Every row says what the bank data says about the answer; the pair both agree on stays in the identity list too.
      expect(new Map(card.rows.map((r) => [r.transaction_id, [r.bank_data, r.identity_suggestion_id]]))).toEqual(
        new Map([[plain, [null, null]], [same, ['confirms', same]], [other!, ['other_pair', other!]], [choose!, ['choose', choose!]], [against!, ['contradicts', null]]]),
      );
      expect((await byIdentity()).map((s) => s.id)).toContain(same);
      expect(await answerTransfer(a.payeeId)).toMatchObject({ status: 200, json: { filled: card.matched, ambiguous: card.to_check } });
      expect((await suggestions()).map((s) => s.id)).not.toContain(same);
      // What is left on the card is what to check, and the lone row that now waits under the answer.
      const left = (await cardOf(a.payeeId)).rows;
      expect(left.filter((r) => r.bank_data !== null).map((r) => r.transaction_id).sort()).toEqual([...a.waits].sort());
      expect(left).toHaveLength(4);
      await expectAnswered(a, 'user');
      expect(await linkPass()).toBe(0);
    });

    it('the card counts the closest of several, which the answer takes, and not a row once answered "not a transfer"', async () => {
      const payeeId = await payeeOf(await row(itau, -1_000, '2025-01-01'));
      const several = await row(itau, -10_000, '2026-03-01');
      const refused = await row(itau, -20_000, '2026-03-01');
      await pool.query('update transactions set payee_id = $1 where id = any($2)', [payeeId, [several, refused]]);
      const closest = await row(nubank, 10_000, '2026-03-02');
      await row(nubank, 10_000, '2026-03-04');
      await row(nubank, 20_000, '2026-03-02');
      await pool.query('insert into categorize_transfer_refusals (transaction_id, budget_id, transfer_account_id) values ($1, $2, $3)', [refused, b.budgetId, nubank]);
      expect((await cardOf(payeeId)).rows.filter((r) => r.matched).map((r) => r.transaction_id)).toEqual([several]);
      expect(await answerTransfer(payeeId)).toMatchObject({ status: 200, json: { filled: 1 } });
      expect(await state(several)).toMatchObject({ transfer_transaction_id: closest });
      expect(await state(refused)).toMatchObject({ transfer_transaction_id: null });
    });

    it('approving the pair in the identity list takes it off the card; a pair only identity finds is to check there', async () => {
      const savings = await newAccount(b.budgetId, 'Savings');
      await identify(savings, PICPAY);
      const same = await row(itau, -20_000, '2026-03-01', WEAK);
      const payeeId = await payeeOf(same);
      const far = await row(itau, -30_000, '2026-03-01', WEAK);
      await pool.query('update transactions set payee_id = $1 where id = $2', [payeeId, far]);
      await row(nubank, 20_000, '2026-03-02');
      await row(nubank, 30_000, '2026-03-07');
      const card = await cardOf(payeeId);
      expect(card).toMatchObject({ matched: 1, to_check: 1 });
      expect(card.rows.find((r) => r.transaction_id === far)).toMatchObject({ matched: false, bank_data: 'offered', identity_suggestion_id: far });
      const pair = (await byIdentity()).find((s) => s.id === same)!;
      expect((await approve({ kind: 'weak', pairs: [{ transaction_id: same, counterpart_id: pair.candidates[0]!.transaction_id }] })).status).toBe(200);
      expect((await cardOf(payeeId)).rows.map((r) => r.transaction_id)).toEqual([far]);
    });

    for (const standing of [false, true]) {
      it(`an account without details ${standing ? 'makes a standing answer wait' : 'does not stop an answer given on the card'}: to choose, but between nothing else`, async () => {
        const savings = await newAccount(b.budgetId, 'Savings');
        const only = await row(itau, -20_000, '2026-03-01', WEAK);
        const payeeId = await payeeOf(only);
        const mine = async (amount: number, date: string) => {
          const id = await row(itau, amount, date, WEAK);
          await pool.query('update transactions set payee_id = $1 where id = $2', [payeeId, id]);
          return id;
        };
        const onlyPeer = await row(nubank, 20_000, '2026-03-02');
        // Identity's only candidate is another row than the one amount and date take.
        const other = await mine(-30_000, '2026-03-01');
        await row(savings, 30_000, '2026-03-02');
        await row(nubank, 30_000, '2026-03-07');
        // One row in Nubank, wanted by two.
        const two = [await mine(-40_000, '2026-03-01'), await mine(-40_000, '2026-03-02')];
        await row(nubank, 40_000, '2026-03-02');
        expect((await byIdentity()).every((s) => s.confidence === 'choose' && s.candidates[0]!.identity!.evidence[0]!.also_fits.length === 1)).toBe(true);
        const card = await cardOf(payeeId);
        expect(new Map(card.rows.map((r) => [r.transaction_id, [r.matched, r.bank_data]]))).toEqual(
          new Map([[only, [true, 'in_doubt']], [other, [false, 'other_pair']], [two[0]!, [false, 'choose']], [two[1]!, [false, 'choose']]]),
        );
        // The card names the same accounts as the entry in the identity list, and only for the pair it links.
        const entry = (await byIdentity()).find((s) => s.id === only)!;
        expect(card.rows.map((r) => [r.transaction_id === only, r.also_fits])).toEqual(card.rows.map((r) => (r.transaction_id === only ? [true, [{ account_id: savings, account_name: 'Savings' }]] : [false, []])));
        expect(entry.candidates[0]!.identity!.evidence[0]!.also_fits).toMatchObject([{ account_name: 'Savings' }]);
        if (standing) {
          await pool.query("update payees set transfer_rule = 'account' where id = $1", [payeeId]);
          expect(await linkPass()).toBe(0);
        } else expect(await answerTransfer(payeeId)).toMatchObject({ status: 200, json: { filled: card.matched } });
        expect(await state(only)).toMatchObject({ transfer_transaction_id: standing ? null : onlyPeer });
        for (const id of [other, ...two]) expect(await state(id)).toMatchObject({ transfer_transaction_id: null });
      });
    }

    it('the card says so when the bank data rules out the only row there is, though the answer takes none', async () => {
      const picpay = await newAccount(b.budgetId, 'PicPay');
      await identify(picpay, PICPAY);
      const out = await row(itau, -91_000, '2026-03-01', { document: CPF, bank_code: '380' });
      await hint(out, nubank);
      const inn = await row(nubank, 91_000, '2026-03-01');
      const [candidate] = (await suggestions()).find((s) => s.id === out)!.candidates;
      expect(candidate).toMatchObject({ transaction_id: inn, identity_against: [{ transaction_id: out, account_id: nubank, fields: { bank: 'conflict' }, names: [{ account_name: 'PicPay' }] }] });
      for (const id of [out, inn]) {
        const card = await cardOf(await payeeOf(id));
        expect(card.rows.find((r) => r.transaction_id === id)).toMatchObject({ matched: false, bank_data: 'contradicts', identity_against: candidate!.identity_against });
        expect(card.to_check).toBeGreaterThan(0);
      }
      expect(await answerTransfer(await payeeOf(out))).toMatchObject({ status: 200, json: { filled: 0 } });
    });

    it('an answer leaves a lone pair alone when the other row names another account', async () => {
      const savings = await newAccount(b.budgetId, 'Savings');
      // Money out of an account without details to Nubank, and money into Nubank that came from Itaú.
      const out = await row(savings, -20_000, '2026-03-01', WEAK);
      await row(nubank, 20_000, '2026-03-02', { document: CPF, bank_code: '341' });
      const payeeId = await payeeOf(out);
      expect(await byIdentity()).toMatchObject([{ id: out, confidence: 'choose' }]);
      expect((await cardOf(payeeId)).rows).toMatchObject([{ transaction_id: out, matched: false, bank_data: 'choose', also_fits: [] }]);
      expect(await answerTransfer(payeeId)).toMatchObject({ status: 200, json: { filled: 0, ambiguous: 1 } });
    });

    it('an amount someone edits while the row is being linked never gives a transfer with two amounts', async () => {
      const editing = async (id: string, act: () => Promise<{ status: number }>) => {
        const other = await pool.connect();
        try {
          await other.query('begin');
          await other.query('update transactions set amount = amount * 2 where id = $1', [id]);
          const acting = act();
          await Bun.sleep(300);
          await other.query('commit');
          return (await acting).status;
        } finally {
          other.release();
        }
      };
      const links = (link: Record<string, string>) => op('budget_transfers_link', { budget_id: b.budgetId, links: [link] });
      const out = await row(itau, -50_000, '2026-03-01');
      const inn = await row(nubank, 50_000, '2026-03-01');
      expect(await editing(inn, () => links({ transaction_id: out, counterpart_id: inn }))).toBe(400);
      expect(await state(out)).toMatchObject({ transfer_transaction_id: null });
      const found = await row(itau, -70_000, '2026-03-01');
      const there = await row(nubank, 70_000, '2026-03-01');
      expect(await editing(there, () => links({ transaction_id: found, account_id: nubank }))).toBe(400);
      expect(await state(found)).toMatchObject({ transfer_transaction_id: null });
      for (const act of [
        (id: string) => links({ transaction_id: id, account_id: nubank }),
        (id: string) => op('budget_transfers_assign', { budget_id: b.budgetId, account_id: nubank, rows: [{ transaction_id: id }] }),
      ]) {
        const lone = await row(itau, -90_000, '2026-03-01');
        expect(await editing(lone, () => act(lone))).toBeLessThan(300);
        const peer = (await state(lone)).transfer_transaction_id;
        expect((await pool.query('select amount::int as amount from transactions where id = $1', [peer])).rows[0].amount).toBe(180_000);
      }
    });

    it('a standing payee answer does the same at the end of a sync or an import', async () => {
      const a = await answered();
      await pool.query(`update payees set transfer_rule = 'account' where id = $1`, [a.payeeId]);
      expect(await linkPass()).toBe(2);
      await expectAnswered(a, 'rule');
      expect(await linkPass()).toBe(0);
    });

    it('no path creates the other side of a row the bank data names an account for, or picks a row for it', async () => {
      const fourth = await newAccount(b.budgetId, 'Fourth');
      const lone = await row(itau, -50_000, '2026-03-01', WEAK);
      const out = await row(itau, -60_000, '2026-03-01', WEAK);
      const inn = await row(nubank, 60_000, '2026-03-02');
      const plain = await row(itau, -80_000, '2026-03-01');
      const before = await count();
      const assign = (accountId: string, id: string, counterpart?: string) =>
        op('budget_transfers_assign', { budget_id: b.budgetId, account_id: accountId, rows: [{ transaction_id: id, ...(counterpart ? { counterpart_id: counterpart } : {}) }] });
      const link = (accountId: string, id: string) => op('budget_transfers_link', { budget_id: b.budgetId, links: [{ transaction_id: id, account_id: accountId }] });
      const edit = async (accountId: string, id: string) => {
        const payeeId = (await pool.query('select id from payees where budget_id = $1 and transfer_account_id = $2', [b.budgetId, accountId])).rows[0].id;
        return op('budget_transactions_update', { budget_id: b.budgetId, id, patch: { payee_id: payeeId } });
      };
      for (const accountId of [fourth, nubank]) await withTransaction(pool, (client) => ensureTransferPayee(client, b.budgetId, accountId));
      for (const act of [assign, link, edit]) {
        for (const id of [lone, out]) for (const accountId of [fourth, nubank]) expect(await act(accountId, id)).toMatchObject(named('transfer_named_by_bank'));
        expect(await act(fourth, inn)).toMatchObject(named('transfer_named_by_bank'));
      }
      const payeeId = await payeeOf(lone);
      await hint(lone, nubank);
      await answerTransfer(payeeId);
      expect(await op('budget_transfers_create_peers', { budget_id: b.budgetId, payee_id: payeeId, account_id: nubank, transaction_ids: [lone] })).toMatchObject({ status: 200, json: { created: 0, skipped: 1, assignment_id: null } });
      expect(await count()).toBe(before);
      for (const id of [lone, out, inn]) expect(await state(id)).toMatchObject({ transfer_account_id: null, transfer_transaction_id: null });

      // The row the person points at is linked, and a row the bank data says nothing about gets its other side as before.
      expect((await assign(nubank, out, inn)).status).toBe(200);
      expect(await assign(fourth, plain)).toMatchObject({ status: 200, json: { mirrors: 1 } });
    });

    it('creating the other side for several rows leaves out those the bank data names an account for, and the card says which', async () => {
      const picpay = await newAccount(b.budgetId, 'PicPay');
      await identify(picpay, PICPAY);
      const named = await row(itau, -10_000, '2026-03-01', { document: CPF, bank_code: '380' });
      const payeeId = await payeeOf(named);
      const plain = [await row(itau, -20_000, '2026-03-01'), await row(itau, -30_000, '2026-03-01', { document: '11144477735', bank_code: '001' })];
      await pool.query('update transactions set payee_id = $1 where id = any($2)', [payeeId, plain]);
      await answerTransfer(payeeId);
      const rows = (await cardOf(payeeId)).rows as unknown as { transaction_id: string; bank_names: unknown[] }[];
      for (const r of rows) expect(r).toMatchObject({ matched: false, candidate_count: 0, identity_suggestion_id: null, bank_data: null });
      expect(new Map(rows.map((r) => [r.transaction_id, r.bank_names]))).toEqual(new Map([[named, [{ account_id: picpay, account_name: 'PicPay' }]], [plain[0]!, []], [plain[1]!, []]]));
      const before = await count();
      const create = (ids: string[]) => op('budget_transfers_create_peers', { budget_id: b.budgetId, payee_id: payeeId, account_id: nubank, transaction_ids: ids });
      const steps = async () => (await pool.query('select count(*)::int as n from transfer_assignments where budget_id = $1', [b.budgetId])).rows[0].n as number;
      const recorded = await steps();
      expect(await create([named])).toMatchObject({ status: 200, json: { created: 0, skipped: 1, assignment_id: null } });
      expect([await count(), await steps()]).toEqual([before, recorded]);
      const res = await create([named, ...plain]);
      expect(res).toMatchObject({ status: 200, json: { created: 2, skipped: 1 } });
      expect([await count(), await steps()]).toEqual([before + 2, recorded + 1]);
      expect(await state(named)).toMatchObject({ transfer_account_id: null, transfer_transaction_id: null });
      expect((await undo(res.json.assignment_id)).status).toBe(200);
      expect(await state(named)).toMatchObject({ transfer_account_id: null });
      for (const id of plain) expect(await state(id)).toMatchObject({ transfer_transaction_id: null });
    });

    it('accepting a suggested account in Categorize does not either', async () => {
      const lone = await row(itau, -50_000, '2026-03-01', WEAK);
      const before = await count();
      const res = await op('categorize_accept', { budget_id: b.budgetId, items: [{ transaction_id: lone, transfer_account_id: nubank }] });
      expect(res).toMatchObject(named('transfer_named_by_bank'));
      expect(await count()).toBe(before);
    });

    it('"not a transfer" marks the row it is given: an inflow takes only itself out', async () => {
      const out = await row(itau, -50_000, '2026-03-01', WEAK);
      const first = await row(nubank, 50_000, '2026-03-01');
      const second = await row(nubank, 50_000, '2026-03-03');
      expect(await byIdentity()).toMatchObject([{ id: out, confidence: 'choose' }]);
      expect((await op('budget_transfers_mark', { budget_id: b.budgetId, transaction_ids: [first], state: 'dismissed' })).status).toBe(200);
      expect(await state(out)).toMatchObject({ mark: null });
      expect(await byIdentity()).toMatchObject([{ id: out, confidence: 'sure', candidates: [{ transaction_id: second }] }]);
    });
  });

  it('a dismissed one stays dismissed, through a sync and an identity edit, until it is taken back', async () => {
    const out = await row(itau, -50_000, '2026-03-01', FULL, b.food);
    await row(nubank, 50_000, '2026-03-02');
    expect(await byIdentity()).toHaveLength(1);
    await op('budget_transfers_mark', { budget_id: b.budgetId, transaction_ids: [out], state: 'dismissed' });
    expect(await suggestions()).toEqual([]);
    await linkUpstream(nubank, 'up-nu');
    await sync();
    await identify(nubank, { account_number: '5793041-7', holder_name: 'Ana Lima' });
    expect(await suggestions()).toEqual([]);
    await op('budget_transfers_mark', { budget_id: b.budgetId, transaction_ids: [out], state: null });
    expect(await byIdentity()).toHaveLength(1);
  });

  it('a decision is about the rows, so no later identity edit changes it', async () => {
    const picpay = await newAccount(b.budgetId, 'PicPay');
    await identify(picpay, PICPAY);
    const pair = async (amount: number) =>
      [await row(itau, -amount, '2026-03-01', WEAK, b.food), await row(nubank, amount, '2026-03-02'), await row(picpay, amount, '2026-03-02')] as const;
    const [dismissed] = await pair(10_000);
    const [approved, approvedIn] = await pair(20_000);
    const [undone, undoneIn] = await pair(30_000);
    expect(await byIdentity()).toHaveLength(3);
    await op('budget_transfers_mark', { budget_id: b.budgetId, transaction_ids: [dismissed], state: 'dismissed' });
    const kept = await approve({ kind: 'weak', pairs: [{ transaction_id: approved, counterpart_id: approvedIn }] });
    const taken = await approve({ kind: 'weak', pairs: [{ transaction_id: undone, counterpart_id: undoneIn }] });
    expect((await undo(taken.json.assignment_id)).json).toMatchObject({ unlinked: 1 });
    const open = async () => (await byIdentity()).map((s) => [s.id, s.confidence, s.candidates.filter((c) => c.identity).map((c) => c.transaction_id)]);
    // Undone: the suggestion it was, once.
    expect(await open()).toEqual([[undone, 'sure', [undoneIn]]]);

    // Other fields of the same account.
    await identify(nubank, { branch: '0002', holder_name: 'Ana Lima' });
    expect(await open()).toEqual([[undone, 'sure', [undoneIn]]]);

    // The bank moves to another account: only the open one follows. The dismissed row stays out, the approved pair linked.
    await identify(nubank, { bank_code: '077' });
    await identify(picpay, { document: CPF, bank_code: '260' });
    const moved = await open();
    expect(moved.map((s) => s[0])).toEqual([undone]);
    expect(moved[0]![2]).not.toContain(undoneIn);
    expect(await state(dismissed)).toMatchObject({ mark: 'dismissed', transfer_transaction_id: null });
    expect(await state(approved)).toMatchObject({ transfer_transaction_id: approvedIn });
    expect((await undo(kept.json.assignment_id)).json).toMatchObject({ unlinked: 1 });
    expect(await state(approved)).toMatchObject({ transfer_transaction_id: null, category_id: b.food });
  });

  it('a link and an unlink by hand wait for the budget\'s other writers, so they cannot deadlock with an approval', async () => {
    const out = await row(itau, -50_000, '2026-03-01', FULL);
    const inn = await row(nubank, 50_000, '2026-03-02');
    const whileLocked = async (request: () => Promise<{ status: number }>) => {
      const holder = await pool.connect();
      try {
        await holder.query('begin');
        await lockBudgetImportWrites(holder, [b.budgetId], 'exclusive');
        let done = false;
        const running = request().then((res) => ((done = true), res));
        await Bun.sleep(300);
        const early = done;
        await holder.query('commit');
        return { early, status: (await running).status };
      } finally {
        holder.release();
      }
    };
    const link = () => op('budget_transfers_link', { budget_id: b.budgetId, links: [{ transaction_id: out, counterpart_id: inn }] });
    expect(await whileLocked(link)).toEqual({ early: false, status: 200 });
    expect(await state(out)).toMatchObject({ transfer_transaction_id: inn });
    expect(await whileLocked(() => op('budget_transfers_unlink', { budget_id: b.budgetId, transaction_ids: [out] }))).toEqual({ early: false, status: 200 });
    expect(await state(out)).toMatchObject({ transfer_transaction_id: null });
  });

  it('a payee card marks the row the identity list shows, and creates no other side for it', async () => {
    const out = await row(itau, -50_000, '2026-03-01', FULL);
    await row(nubank, 50_000, '2026-03-07');
    await hint(out, nubank);
    const groups = (await op('budget_transfer_payees_list', { budget_id: b.budgetId })).json as { payee_id: string; rows: { transaction_id: string; identity_suggestion_id: string | null }[] }[];
    const card = groups.find((g) => g.rows.some((r) => r.transaction_id === out))!;
    expect(card.rows).toMatchObject([{ transaction_id: out, identity_suggestion_id: out }]);
    const before = await count();
    const res = await op('budget_transfers_create_peers', { budget_id: b.budgetId, payee_id: card.payee_id, account_id: nubank, transaction_ids: [out] });
    expect(res).toMatchObject({ status: 409, json: { code: 'transfer_has_match' } });
    expect(await count()).toBe(before);
  });

  for (const [change, before] of [
    ['created', false],
    ['deleted', true],
  ] as const)
    it(`an account ${change} between the two reads of the register is left out until the next load (budget-dswg)`, async () => {
      // The row names Nubank, and the only row opposite it is in the account that comes or goes.
      const out = await row(itau, -50_000, '2026-03-01', FULL);
      const make = async () => {
        const accountId = await newAccount(b.budgetId, 'PicPay');
        return { accountId, inn: await row(accountId, 50_000, '2026-03-02') };
      };
      let other = before ? await make() : null;
      // The rows are read with the account there, and the accounts without it.
      const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
      const gate = Promise.withResolvers<void>();
      let raced = 0;
      const spy = spyOn(pool, 'query').mockImplementation((async (...args: unknown[]) => {
        const sql = typeof args[0] === 'string' ? args[0] : '';
        const rows = sql.includes('kept_tx');
        const accounts = sql.includes('LEFT JOIN account_identities');
        if (!rows && !accounts) return query(...args);
        raced++;
        const first = rows === before;
        if (!first) await gate.promise;
        const result = await query(...args);
        if (!first) return result;
        if (other) await query('update accounts set deleted = true where id = $1', [other.accountId]);
        else other = await make();
        gate.resolve();
        return result;
      }) as never);
      try {
        expect(await suggestions()).toEqual([]);
      } finally {
        spy.mockRestore();
      }
      expect(raced).toBe(2);
      await pool.query('update accounts set deleted = false where id = $1', [other!.accountId]);
      // Loads of one moment share their reads.
      await Bun.sleep(350);
      expect(await suggestions()).toMatchObject([{ id: out, confidence: 'choose', candidates: [{ transaction_id: other!.inn }] }]);
    });
});
