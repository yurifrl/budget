/**
 * Rows that arrive after an old rule was converted (budget-xbap): while the bank's JSON is stored, a converted rule decides every
 * row as the expression it came from did, also one written in another way, of somebody else, or in an account whose holder the app
 * does not know. Real sync and statement import.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { newId } from '@shared/id';
import budgetRouter, { convertMetadataRules } from './budget';
import { contracts } from './catalog';
import * as connections from './connections/store';
import { syncConnectionTransactions } from './connections/sync';
import type { AggregatedTransaction, BankAggregator } from './connections/types';
import { pool } from './core/db';
import { dbReady } from './core/test-gate';
import { makeOpCaller } from './core/test-op';
import { httpOnError } from './core/validate';
import type { IdentityUser } from './user';

const user: IdentityUser = { id: newId(), email: 'later-rows@syscd.local', googleSub: null, role: 'user', status: 'active' };
const budgetId = newId();
/** `known`: the app knows it is mine; `unknown`: not whose it is; `joint`: my partner pays from it too; `file`: statement imports. */
const accounts = { known: newId(), unknown: newId(), joint: newId(), file: newId() };
type Account = keyof typeof accounts;
interface Row {
  account: Account;
  amount: number;
  json: Record<string, unknown>;
}

const document = (value: string) => ({ documentNumber: { type: 'CPF', value } });
const ME = { name: 'Me', ...document('529.982.247-25') };
const PARTNER = { name: 'Partner', ...document('111.444.777-35') };
const pix = (payer: object, receiver: object, more: object = {}) => ({ ...more, paymentData: { payer, receiver, paymentMethod: 'PIX' } });
const paid = (receiver: object, more: object = {}): Row => ({ account: 'known', amount: -10_000, json: pix(ME, receiver, more) });
const statement = (name: string, account: string | null): Row => ({
  account: 'file',
  amount: -10_000,
  json: {
    description: account ? `Pix enviado - ${name}\nAgência: 0001 / Conta: ${account}` : 'Pix sem nome',
    counterparty: { name, document: null, agency: account && '0001', account },
  },
});
const receiverIs = (value: string) => `.paymentData.receiver.documentNumber.value == "${value}"`;

/** `rules`: old rules of the payees "<case> 0", "<case> 1"; `stored`: the row that converts them; `winner`: whose the later row is. */
interface Case {
  rules: string[];
  text?: true;
  stored: Row;
  later: Row;
  winner: 0 | 1 | null;
}
const cases: Record<string, Case> = {
  'a masked document, then somebody else whose visible digits agree': {
    rules: [receiverIs('***.431.777-**')],
    stored: paid({ name: 'Bia', ...document('***.431.777-**') }),
    later: paid({ name: 'Carlos', ...document('987.431.777-10') }),
    winner: null,
  },
  'a whole document, then somebody else masked': {
    rules: [receiverIs('123.432.778-44')],
    stored: paid({ name: 'Bia', ...document('123.432.778-44') }),
    later: paid({ name: 'Carlos', ...document('***.432.778-**') }),
    winner: null,
  },
  'an account number, then the same digits at another bank': {
    rules: ['.paymentData.receiver.accountNumber == "33333-3"'],
    stored: paid({ name: 'Joao', branchNumber: '0001', accountNumber: '33333-3', routingNumber: '260' }),
    later: paid({ name: 'Rui', branchNumber: '0001', accountNumber: '333333', routingNumber: '077' }),
    winner: null,
  },
  'a branch and account number, then the same digits at another bank': {
    rules: ['.paymentData.receiver.branchNumber == "0001" and .paymentData.receiver.accountNumber == "34343-4"'],
    stored: paid({ name: 'Joao', branchNumber: '0001', accountNumber: '34343-4', routingNumber: '260' }),
    later: paid({ name: 'Rui', branchNumber: '1', accountNumber: '343434', routingNumber: '077' }),
    winner: null,
  },
  'a name, then a namesake in capitals': {
    rules: ['.paymentData.receiver.name == "Maria Silva"'],
    stored: paid({ name: 'Maria Silva', ...document('100.277.165-15') }),
    later: paid({ name: 'MARIA  SILVA', ...document('102.771.650-10') }),
    winner: null,
  },
  'a document, then without punctuation, where a text rule decides': {
    rules: [receiverIs('100.285.084-16'), 'LATER 5'],
    text: true,
    stored: paid({ name: 'Ana', ...document('100.285.084-16') }),
    later: paid({ name: 'Ana', ...document('10028508416') }),
    winner: 1,
  },
  'a document, then without punctuation, as the rule of another payee has it': {
    rules: [receiverIs('100.293.003-17'), receiverIs('10029300317')],
    stored: paid({ name: 'Ana', ...document('100.293.003-17') }),
    later: paid({ name: 'Ana', ...document('10029300317') }),
    winner: 1,
  },
  'a category, then in capitals': {
    rules: ['.category == "Food38"'],
    stored: paid({ name: 'Bar', ...document('100.300.922-18') }, { category: 'Food38' }),
    later: paid({ name: 'Bar', ...document('100.300.922-18') }, { category: 'FOOD38' }),
    winner: null,
  },
  'an account number of a file, then without its dash': {
    rules: ['.counterparty.agency == "0001" and .counterparty.account == "45946-6"'],
    stored: statement('Gil', '45946-6'),
    later: statement('Outro', '459466'),
    winner: null,
  },
  'a person, then paid from an account whose holder is not known': {
    rules: [receiverIs('100.308.841-19')],
    stored: paid({ name: 'Ana', ...document('100.308.841-19') }),
    later: { account: 'unknown', amount: -10_000, json: pix({ name: 'Me' }, { name: 'Ana', ...document('100.308.841-19') }) },
    winner: 0,
  },
  'a person, then paid by my partner from the joint account': {
    rules: [receiverIs('100.316.760-10')],
    stored: paid({ name: 'Ana', ...document('100.316.760-10') }),
    later: { account: 'joint', amount: -10_000, json: pix(PARTNER, { name: 'Ana', ...document('100.316.760-10') }) },
    winner: 0,
  },
  'a person, then a refund that repeats the parties and leaves out the document of the payer': {
    rules: [receiverIs('100.324.679-11')],
    stored: paid({ name: 'Ana', ...document('100.324.679-11') }),
    later: { account: 'known', amount: 10_000, json: pix({ name: 'Me' }, { name: 'Ana', ...document('100.324.679-11') }) },
    winner: 0,
  },
  'a person, then a refund that repeats the parties': {
    rules: [receiverIs('100.332.598-12')],
    stored: paid({ name: 'Ana', ...document('100.332.598-12') }),
    later: { account: 'known', amount: 10_000, json: pix(ME, { name: 'Ana', ...document('100.332.598-12') }) },
    winner: 0,
  },
  'my partner, then somebody pays them into their account': {
    rules: [receiverIs('111.444.777-35')],
    stored: paid(PARTNER),
    later: { account: 'joint', amount: 10_000, json: pix({ name: 'Caio', ...document('100.340.517-13') }, PARTNER) },
    winner: 0,
  },
  'my own name, then somebody pays me': {
    rules: ['.paymentData.receiver.name == "Me 44"'],
    stored: paid({ ...ME, name: 'Me 44', branchNumber: '7777', accountNumber: '1-9', routingNumber: '341' }),
    later: { account: 'known', amount: 10_000, json: pix({ name: 'Caio', ...document('100.348.436-14') }, { ...ME, name: 'Me 44' }) },
    winner: 0,
  },
  'a name in a file, then without an account': {
    rules: ['.counterparty.name == "Hugo"'],
    stored: statement('Hugo', '46946-6'),
    later: statement('Hugo', null),
    winner: 0,
  },
};

const names = Object.keys(cases);
const day = new Date().toISOString().slice(0, 10);
const upstream: AggregatedTransaction[] = [];
const aggregator = {
  environment: 'production',
  listExternalAccounts: async () => [],
  fetchInstitution: async () => null,
  getItemState: async () => ({ status: 'connected' as const, lastUpdatedAt: null }),
  listTransactions: async (external: string) => ({ transactions: upstream.filter((t) => t.externalAccountId === external).map((t) => ({ ...t })), hasMore: false }),
} as unknown as BankAggregator;

const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budgetRouter);
const op = makeOpCaller(app, contracts);

let connectionId = '';
/** Bring in one row per case, by the way it comes; returns who got it, by case. */
async function arrive(when: 'stored' | 'later'): Promise<Record<string, string | null>> {
  const files: object[] = [];
  names.forEach((name, i) => {
    const { account, amount, json } = cases[name]![when];
    const id = `${when}-${i}`;
    const text = `PIX ${when} ${i}`;
    if (account === 'file') {
      files.push({ date: day, payee: text, memo: '', outflow: amount < 0 ? -amount : 0, inflow: amount > 0 ? amount : 0, category_id: null, import_payee_name_original: text, metadata: { source: 'contabilizei', line: i, columns: {}, ...json } });
      return;
    }
    const externalAccountId = `up-later-${account}`;
    const raw = { id, accountId: externalAccountId, description: text, amount: amount / 1000, type: amount > 0 ? 'CREDIT' : 'DEBIT', ...json };
    upstream.push({ externalId: id, externalAccountId, description: text, amount, date: day, currencyCode: 'BRL', cleared: true, raw } as AggregatedTransaction);
  });
  await syncConnectionTransactions({ userId: user.id, connectionId, aggregator, ignoreWatermark: true });
  const imported = await op('budget_transactions_bulk_import', { budget_id: budgetId, account_id: accounts.file, txns: files });
  expect(imported.status, JSON.stringify(imported.json)).toBe(201);
  const { rows } = await pool.query<{ text: string; payee: string }>(
    'SELECT t.import_payee_name_original AS text, p.name AS payee FROM transactions t JOIN payees p ON p.id = t.payee_id WHERE t.budget_id = $1 AND NOT t.deleted',
    [budgetId],
  );
  const payeeOf = new Map(rows.map((row) => [row.text, row.payee]));
  return Object.fromEntries(names.map((name, i) => [name, payeeOf.get(`PIX ${when} ${i}`) ?? null]));
}
const payeeName = (i: number, rule: number) => `Payee ${i}.${rule}`;

async function cleanup() {
  await pool.query('DELETE FROM budgets WHERE id = $1', [budgetId]);
  await pool.query('DELETE FROM connections WHERE user_id = $1', [user.id]);
  await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
}

describe.skipIf(!dbReady)('rows that arrive after the conversion', () => {
  let converted: string[] = [];
  let later: Record<string, string | null> = {};

  beforeAll(async () => {
    await pool.query("INSERT INTO users (id, google_sub, email, role, status) VALUES ($1, $1, $2, 'user', 'active')", [user.id, user.email]);
    await pool.query("INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, 'later-rows', $2)", [budgetId, user.id]);
    const connection = await connections.upsertConnection({ userId: user.id, provider: 'pluggy', externalId: `later-${user.id}`, clientUserId: 'cu', status: 'connected', environment: 'production' });
    connectionId = connection.id;
    for (const [name, id] of Object.entries(accounts)) {
      await pool.query("INSERT INTO accounts (id, budget_id, name, type, account_group) VALUES ($1, $2, $3, 'checking', 'CASH')", [id, budgetId, name]);
      if (name !== 'file') await pool.query('UPDATE accounts SET connection_id = $1, external_account_id = $2 WHERE id = $3', [connectionId, `up-later-${name}`, id]);
      if (name === 'known' || name === 'joint') {
        await pool.query(
          `INSERT INTO account_identities (account_id, budget_id, document, document_type, document_source, account_number, account_number_source)
           VALUES ($1, $2, '52998224725', 'cpf', 'bank', $3, 'bank')`,
          [id, budgetId, name === 'known' ? '555-1' : '999-9'],
        );
      }
    }
    const add = async (payee: string, type: string, condition: string) => {
      const { rows } = await pool.query<{ id: string }>('INSERT INTO payees (budget_id, name) VALUES ($1, $2) RETURNING id', [budgetId, payee]);
      await pool.query('INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition) VALUES ($1, $2, $3, $4)', [budgetId, rows[0]!.id, type, condition]);
    };
    await add('Any PIX', 'contains', 'PIX');
    for (const [i, name] of names.entries()) {
      const { rules, text } = cases[name]!;
      for (const [j, condition] of rules.entries()) await add(payeeName(i, j), text && j === 1 ? 'contains' : 'metadata', condition);
    }
    const stored = await arrive('stored');
    expect(stored).toEqual(Object.fromEntries(names.map((name, i) => [name, payeeName(i, 0)])));
    const result = await convertMetadataRules(pool, { final: true });
    converted = result.converted.filter((rule) => rule.budget_id === budgetId).map((rule) => rule.payee_name);
    later = await arrive('later');
  });
  afterAll(cleanup);

  for (const [i, name] of names.entries()) {
    test(name, () => {
      expect(converted).toContain(payeeName(i, 0));
      const { winner } = cases[name]!;
      expect(later[name]).toBe(winner === null ? 'Any PIX' : payeeName(i, winner));
    });
  }

  test('a second conversion changes no winner', async () => {
    expect((await convertMetadataRules(pool, { final: true })).winner_changed).toBe(0);
  });
});
