/**
 * The payee history is read with only the columns that tell a counterparty (budget-5bjy). On random budgets it must say the same as
 * the full reading of the bank fields and texts that the Transfers page shows.
 */
import { afterAll, describe, expect, it } from 'bun:test';

import { cleanupFixtures, newBudget, newPayee, newTransaction } from '../../categorize/testing';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { NO_BANK_FIELDS } from '@shared/domain/field-rule';

import { listOwnDocuments } from '../store/account-identity';
import { listBankFields } from '../store/bank-fields';
import { listBankTexts } from '../store/rename-apply';
import { listTransferPayeeHistory } from '../store/transfers';
import { payeesOfCounterparties, payeesWithCounterparties } from './payee-counterparties';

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

const OWN = '12345678909';
const DOCUMENTS = [null, OWN, OWN, '***456789**', '***111222**', '***111222**', '98765432100'];
const TEXTS = [null, 'Pix enviado', '\u00a0 Agência: 0001 / Conta: 10001-1\t', 'Agencia: 1 / Conta: 100011', 'TED Agência: 2222 / Conta: 777'];

describe.skipIf(!dbReady)('payees with counterparties', () => {
  afterAll(cleanupFixtures);

  it('the short reading says the same as the full one, on random budgets', async () => {
    const flags = { some: 0, none: 0 };
    for (let seed = 1; seed <= 80; seed++) {
      const { chance, pick } = randomOf(seed);
      const b = await newBudget(`5bjy random ${seed}`);
      const payees = [];
      for (let i = 0; i < 5; i++) payees.push(await newPayee(b.budgetId, `Payee ${i}`));
      if (chance(0.5))
        await pool.query(`insert into account_identities (account_id, budget_id, document, document_type, document_source) values ($1, $2, $3, 'cpf', 'user')`, [b.accountId, b.budgetId, OWN]);
      const ids: string[] = [];
      for (let i = 0; i < 9; i++) {
        const id = await newTransaction({ budgetId: b.budgetId, accountId: b.accountId, payeeId: pick(payees), amount: -1000 - i, date: '2026-03-01' });
        ids.push(id);
        const text = pick(TEXTS);
        if (chance(0.5)) {
          await pool.query(`insert into connection_transactions (transaction_id, budget_id, provider, external_transaction_id, bank_text) values ($1, $2, 'pluggy', $1, $3)`, [id, b.budgetId, text]);
          await pool.query(`insert into pluggy_transactions (transaction_id, budget_id, own_document, own_document_type) values ($1, $2, $3, $4)`, [id, b.budgetId, ...(chance(0.6) ? [pick([OWN, '***456789**']), 'cpf'] : [null, null])]);
        } else await pool.query('update transactions set import_id = $1, import_payee_name = $2 where id = $1', [id, text]);
        if (chance(0.5)) {
          const document = pick(DOCUMENTS);
          await pool.query(
            `insert into transaction_other_parties (transaction_id, budget_id, direction, name, document, document_type, branch, account_number) values ($1, $2, 'receiver', $3, $4, $5, $6, $7)`,
            [id, b.budgetId, pick([null, 'Ana', ' ANA ', 'Bia', 'Caio']), document, document && 'cpf', pick([null, '0001', '2222']), pick([null, null, '10001-1', '777'])],
          );
        }
        if (chance(0.2)) await pool.query(`insert into transfer_marks (transaction_id, budget_id, state) values ($1, $2, 'dismissed')`, [id, b.budgetId]);
        if (chance(0.2)) await pool.query(`insert into transfer_links (transaction_id, budget_id, peer_transaction_id, method, prev_payee_id) values ($1, $2, $1, 'user', $3)`, [id, b.budgetId, pick(payees)]);
      }

      const asked = payees.slice(0, 3);
      const [history, fields, texts, documents] = await Promise.all([
        listTransferPayeeHistory(pool, b.budgetId, asked),
        listBankFields(pool, b.budgetId, ids),
        listBankTexts(pool, b.budgetId, ids),
        listOwnDocuments(pool, b.budgetId),
      ]);
      const full = history.map(({ id, payee_id }) => ({ ...(fields.get(id) ?? NO_BANK_FIELDS), payee_id, text: texts.get(id) ?? null }));
      const expected = [...payeesOfCounterparties(full, documents)].sort();
      expect([...(await payeesWithCounterparties(pool, b.budgetId, asked))].sort(), `seed ${seed}`).toEqual(expected);
      for (const id of asked) flags[expected.includes(id) ? 'some' : 'none'] += 1;
    }
    // Both answers come up often, else the comparison says little.
    expect(Math.min(flags.some, flags.none)).toBeGreaterThan(20);
  }, 60_000);
});
