/**
 * A card for a whole payee links exactly the pairs it shows (budget-vfxx): the Transfers list and the payee's answer
 * (`budget_payees_set_answer`, also what installed apps send) must choose the same pairs. On Postgres.
 */
import { afterAll, describe, expect, it } from 'bun:test';

import { cleanupFixtures, newAccount, newBudget, newPayee, newTransaction } from '../../categorize/testing';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { setPayeeAnswer } from '../domain/payee-answer';
import { cardPairs, listTransferPayeeGroups } from '../domain/transfer-links';

/** Budgets where the card and the answer disagreed before budget-vfxx. */
const SEEDS = [8, 23, 32, 36, 46, 62, 66, 98, 105, 107];
const ME = '12345678909';
const STRANGER = '98765432100';
type Party = { document?: string; branch?: string; account_number?: string };
type Details = Party & { bank_code?: string };

async function account(budgetId: string, name: string, bank: string, details: Details | null, type?: string): Promise<string> {
  const id = await newAccount(budgetId, name, type === undefined ? {} : { type, group: type === 'creditCard' ? 'CREDIT' : 'CASH' });
  await pool.query('update accounts set institution = $2 where id = $1', [id, bank]);
  if (details)
    await pool.query(
      `insert into account_identities (account_id, budget_id, document, document_type, bank_code, branch, account_number, document_source, bank_source, branch_source, account_number_source)
       values ($1, $2, $3::text, case when $3::text is not null then 'cpf' end, $4::text, $5::text, $6::text,
               case when $3::text is not null then 'user' end, case when $4::text is not null then 'user' end, case when $5::text is not null then 'user' end, case when $6::text is not null then 'user' end)`,
      [id, budgetId, details.document ?? null, details.bank_code ?? null, details.branch ?? null, details.account_number ?? null],
    );
  return id;
}

async function row(budgetId: string, accountId: string, payeeId: string | null, amount: number, date: string, party: Party | null): Promise<string> {
  const id = await newTransaction({ budgetId, accountId, payeeId, amount, date });
  if (party)
    await pool.query(
      `insert into transaction_other_parties (transaction_id, budget_id, direction, document, document_type, branch, account_number) values ($1, $2, $3, $4::text, case when $4::text is not null then 'cpf' end, $5, $6)`,
      [id, budgetId, amount < 0 ? 'receiver' : 'payer', party.document ?? null, party.branch ?? null, party.account_number ?? null],
    );
  return id;
}

/**
 * The pairs of the payee's rows the page shows on its card, and those the payee's answer links from the same start (rolled back).
 * Null when the payee has no card.
 */
async function shownAndLinked(budgetId: string, payeeId: string) {
  const card = (await listTransferPayeeGroups(pool, budgetId)).find((g) => g.payee_id === payeeId);
  if (!card) return null;
  const shown = card.rows.flatMap((r) => (r.matched ? [[r.transaction_id, r.match_transaction_id!]] : [])).sort();
  const sure = card.rows.flatMap((r) => (r.matched && r.bank_data !== 'in_doubt' ? [[r.transaction_id, r.match_transaction_id!]] : [])).sort();
  const ids = card.rows.map((r) => r.transaction_id);
  const byCard = [...(await cardPairs(pool, budgetId, ids))].map(([a, b]) => [a, b]).sort();
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { filled } = await setPayeeAnswer(client, budgetId, payeeId, { kind: 'transfer', account_id: null });
    const linked = await client.query<{ id: string; other: string }>(
      `select id, transfer_transaction_id as other from transactions where budget_id = $1 and transfer_transaction_id is not null
          and id in (select transaction_id from transfer_assignment_rows)`,
      [budgetId],
    );
    // The same answer again, and cleared and given back ("Not a transfer" and its Undo), leave every link in place (budget-kgyk).
    const links = async () =>
      (await client.query<{ id: string; other: string }>('select id, transfer_transaction_id as other from transactions where budget_id = $1 and transfer_transaction_id is not null', [budgetId])).rows.map((r) => `${r.id} ${r.other}`);
    const before = await links();
    for (const answer of [{ kind: 'transfer', account_id: null }, null, { kind: 'transfer', account_id: null }] as const) {
      expect((await setPayeeAnswer(client, budgetId, payeeId, answer)).reopened).toBe(0);
      expect(await links()).toEqual(expect.arrayContaining(before));
    }
    return { shown, sure, byCard, filled, linked: linked.rows.map((r) => [r.id, r.other]).sort() };
  } finally {
    await client.query('rollback');
    client.release();
  }
}

/** Repeatable random numbers (mulberry32). */
function randomOf(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (p: number) => next() < p, pick: <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]! };
}

describe.skipIf(!dbReady)('a card for a whole payee', () => {
  afterAll(cleanupFixtures);

  it('shows the pair its answer takes from a row of another answered payee', async () => {
    const { budgetId } = await newBudget('vfxx');
    const itau = await account(budgetId, 'Itau', 'Itau', { document: ME, bank_code: '341', branch: '9395', account_number: '10061-0' });
    const picpay = await account(budgetId, 'PicPay', 'PicPay', { document: ME });
    const inter = await account(budgetId, 'Inter', 'Inter', { document: ME });
    const answered = await newPayee(budgetId, 'Answered', { transferAnswer: true });
    const payeeId = await newPayee(budgetId, 'Pix');
    const out = await row(budgetId, itau, null, -50_000, '2026-11-04', { document: ME });
    const mine = await row(budgetId, picpay, payeeId, 50_000, '2026-11-04', { branch: '9395', account_number: '10061-0' });
    // A day later, so the answer always takes `out` for the row above.
    await row(budgetId, inter, answered, 50_000, '2026-11-05', null);
    const { shown, linked } = (await shownAndLinked(budgetId, payeeId))!;
    expect(linked).toEqual([[mine, out]]);
    expect(shown).toEqual(linked);
  });

  it('shows and links the same pairs, on random budgets', async () => {
    let shownPairs = 0;
    for (const seed of SEEDS) {
      const { chance, pick } = randomOf(seed);
      const { budgetId, food } = await newBudget(`vfxx ${seed}`);
      const accounts: { id: string; own: Party }[] = [];
      for (const [i, bank] of ['Itau', 'Nubank', 'PicPay', 'Inter'].entries()) {
        const own = { document: ME, branch: '0001', account_number: `1000${i}-${i}` };
        accounts.push({ own, id: await account(budgetId, bank, bank, pick([own, own, { document: ME }, { document: ME }, null]), i === 3 ? pick(['savings', 'creditCard', 'checking']) : undefined) });
      }
      const payees = [await newPayee(budgetId, 'A'), await newPayee(budgetId, 'B'), await newPayee(budgetId, 'C', { transferAnswer: true })];
      const says = (own: Party): Party | null => pick([null, null, own, { document: ME }, { branch: own.branch, account_number: own.account_number }, chance(0.3) ? { document: STRANGER } : null]);
      const add = async (accountId: string, amount: number, party: Party | null) => {
        const id = await row(budgetId, accountId, pick([payees[0]!, payees[0]!, payees[1]!, payees[2]!, null]), amount, `2026-11-0${pick([3, 4, 4, 5, 6, 9])}`, party);
        const state = chance(0.2) ? pick(['manual', 'dismissed', 'category']) : null;
        if (state === 'category') await pool.query('update transactions set category_id = $2 where id = $1', [id, food]);
        else if (state) await pool.query('insert into transfer_marks (transaction_id, budget_id, state) values ($1, $2, $3)', [id, budgetId, state]);
      };
      // Only rows of one amount can pair, so each amount is a case of its own.
      for (let amount = 1_000; amount <= 20_000; amount += 1_000) {
        for (let i = pick([1, 2, 3, 4]); i > 0; i--) {
          const from = pick(accounts);
          const to = pick(accounts.filter((a) => a !== from));
          await add(from.id, -amount, says(to.own));
          if (chance(0.8)) await add(to.id, amount, says(from.own));
        }
      }
      for (const payeeId of payees) {
        const card = await shownAndLinked(budgetId, payeeId);
        if (!card) continue;
        expect(card.linked, `seed ${seed}`).toEqual(card.shown);
        expect(card.filled).toBe(card.shown.length);
        expect(card.byCard).toEqual(card.sure);
        shownPairs += card.shown.length;
      }
    }
    expect(shownPairs).toBeGreaterThan(SEEDS.length * 10);
  }, 60_000);
});
