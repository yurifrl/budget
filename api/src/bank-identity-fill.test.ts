/** The bank sync and the backfill writing the typed bank columns (migrations 0014 to 0016), on Postgres. */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';

import type { AccountIdentity } from '@shared/domain/bank-identity';
import { newId } from '@shared/id';
import { cleanupFixtures, newAccount, newBudget, newPayee, newTransaction, type BudgetFixture } from './categorize/testing';
import { pool } from './core/db';
import { PLUGGY_KEY_COLUMNS, pluggyRow } from './connections/adapters/pluggy/columns';
import { backfillBankIdentity, backfillBankIdentityOnce } from './connections/identity-backfill';
import { listBankRecords } from './budget/store/bank-fields';
import { listRowsForConversion } from './budget/store/rule-conversion';
import { lockBudgetImportWrites } from './budget/store/rename-apply';
import { listQueue } from './categorize/queue-store';
import { bankIdentityReport } from './connections/identity-report';
import { listImportHints } from './connections/ledger-reads';
import * as store from './connections/store';
import { syncConnectionTransactions } from './connections/sync';
import { fullPluggyObject } from './connections/testing';
import type { AggregatedTransaction, BankAggregator } from './connections/types';

let reachable = true;
try {
  await pool.query('select 1');
} catch {
  reachable = false;
}

const today = new Date().toISOString().slice(0, 10);
const OWNER = { name: 'Ana Lima', documentNumber: { type: 'CPF', value: '123.456.788-44' } };
const SHOP = { name: 'Loja X', documentNumber: { type: 'CNPJ', value: '54.066.665/0001-27' }, routingNumber: '341', branchNumber: '1', accountNumber: '10946-6' };
const EMPTY: AccountIdentity = { document: null, documentType: null, bankCode: null, ispb: null, branch: null, accountNumber: null, holderName: null };
const FULL: AccountIdentity = {
  document: '12345678844',
  documentType: 'cpf',
  bankCode: '260',
  ispb: '18236120',
  branch: '0001',
  accountNumber: '555-1',
  holderName: 'Ana Lima',
};

const one = async (sql: string, values: unknown[]) => (await pool.query(sql, values)).rows[0];

describe.skipIf(!reachable)('typed bank columns', () => {
  let b: BudgetFixture;
  let accountId: string;
  let connectionId: string;
  let upstream: AggregatedTransaction[];
  let identity: AccountIdentity | Error | null;

  const txn = (id: string, raw: Record<string, unknown>, amount = -12340): AggregatedTransaction => ({
    externalId: id,
    externalAccountId: 'up',
    description: 'Pix enviado',
    amount,
    cleared: true,
    date: today,
    currencyCode: null,
    raw: { id, accountId: 'up', description: 'Pix enviado', date: `${today}T12:00:00.000Z`, ...raw },
  });
  const sync = () =>
    syncConnectionTransactions({
      userId: b.userId,
      connectionId,
      aggregator: {
        environment: 'production',
        listExternalAccounts: async () => [],
        listAccountIdentities: async () => {
          if (identity instanceof Error) throw identity;
          return identity ? [{ externalId: 'up', identity }] : [];
        },
        listTransactions: async () => ({ transactions: structuredClone(upstream), hasMore: false }),
      } as unknown as BankAggregator,
    });
  const idOf = async (externalId: string) =>
    (await one('select transaction_id as id from connection_transactions where budget_id = $1 and external_transaction_id = $2', [b.budgetId, externalId])).id as string;
  const party = (id: string) => one('select * from transaction_other_parties where transaction_id = $1', [id]);
  const details = (id: string) => one('select * from pluggy_transactions where transaction_id = $1', [id]);
  const card = (id: string) => one('select * from pluggy_card_transactions where transaction_id = $1', [id]);
  const stored = (id = accountId) => one('select * from account_identities where account_id = $1', [id]);
  const revision = async () => (await one('select revision from budgets where id = $1', [b.budgetId])).revision as number;

  beforeEach(async () => {
    b = await newBudget('identity-fill');
    accountId = await newAccount(b.budgetId, 'Bank');
    const connection = await store.upsertConnection({
      userId: b.userId,
      provider: 'pluggy',
      externalId: `item-${newId()}`,
      clientUserId: b.userId,
      status: 'connected',
      environment: 'production',
    });
    connectionId = connection.id;
    await pool.query("update accounts set connection_id = $1, external_account_id = 'up', currency = 'BRL' where id = $2", [connectionId, accountId]);
    upstream = [];
    identity = null;
  });
  afterAll(cleanupFixtures);

  describe('sync', () => {
    it('writes every table next to the JSON, and nothing on a second identical run', async () => {
      upstream = [
        txn('pix', { category: 'Transfers', paymentData: { payer: OWNER, receiver: SHOP } }),
        txn('card', { creditCardMetadata: { installmentNumber: 1, totalInstallments: 3, billId: 'bill' } }),
      ];
      identity = FULL;
      expect(await sync()).toMatchObject({ added: 2, failed: 0 });

      const pix = await idOf('pix');
      expect(await party(pix)).toMatchObject({ direction: 'receiver', name: 'Loja X', document: '54066665000127', bank_code: '341', branch: '0001', account_number: '10946-6' });
      expect(await details(pix)).toMatchObject({ category: 'Transfers', own_document: '12345678844', own_name: 'Ana Lima' });
      expect(await card(pix)).toBeUndefined();
      expect(await card(await idOf('card'))).toMatchObject({ installment_number: 1, total_installments: 3, pluggy_bill_id: 'bill' });
      expect(await party(await idOf('card'))).toBeUndefined();
      expect(
        await one(
          `select synced_date::text as date, synced_amount as amount, synced_memo as memo, synced_payee_name as payee, last_synced_payload, raw_payload->>'id' as raw_id
             from connection_transactions where transaction_id = $1`,
          [pix],
        ),
      ).toEqual({
        date: today,
        amount: -12340,
        memo: '',
        payee: 'Pix enviado',
        last_synced_payload: { date: today, amount: -12340, memo: '', payee: 'Pix enviado' },
        raw_id: 'pix',
      });
      expect(await stored()).toMatchObject({ document: '12345678844', document_source: 'bank', bank_code: '260', bank_source: 'bank', account_number: '555-1' });

      const before = await revision();
      expect(await sync()).toMatchObject({ added: 0, updated: 0, duplicates: 2, failed: 0 });
      expect(await revision()).toBe(before);
    });

    it('follows what the bank changes, on a row the user edited too', async () => {
      upstream = [txn('a', { status: 'PENDING', creditCardMetadata: { billId: 'x' }, paymentData: { receiver: SHOP } })];
      await sync();
      const id = await idOf('a');
      await pool.query("update transactions set memo = 'mine' where id = $1", [id]);
      upstream = [txn('a', { status: 'POSTED' })];
      expect(await sync()).toMatchObject({ blocked: 1 });
      expect(await details(id)).toMatchObject({ status: 'POSTED' });
      expect(await card(id)).toBeUndefined();
      expect(await party(id)).toBeUndefined();
    });

    it('moves synced_* with the amount the bank changed', async () => {
      upstream = [txn('a', {})];
      await sync();
      upstream = [txn('a', {}, -20000)];
      expect(await sync()).toMatchObject({ updated: 1 });
      expect(await one('select synced_amount, synced_payee_name from connection_transactions where transaction_id = $1', [await idOf('a')])).toEqual({
        synced_amount: -20000,
        synced_payee_name: 'Pix enviado',
      });
    });

    it('moves synced_payee_name with a payee a renaming rule applies to past rows', async () => {
      upstream = [txn('a', {})];
      await sync();
      const id = await idOf('a');
      const { setRowPayees } = await import('./budget');
      await setRowPayees(pool, b.budgetId, [{ id, payeeId: await newPayee(b.budgetId, 'Loja') }]);
      expect(await one("select synced_payee_name, last_synced_payload->>'payee' as payee from connection_transactions where transaction_id = $1", [id])).toEqual({
        synced_payee_name: 'Loja',
        payee: 'Loja',
      });
    });

    it('stores the shop as the other party of a refund that repeats the original payer and receiver', async () => {
      upstream = [
        txn('refund', { paymentData: { payer: OWNER, receiver: SHOP } }, 12340),
        txn('buy', { paymentData: { payer: OWNER, receiver: SHOP } }),
        txn('buy2', { paymentData: { payer: OWNER, receiver: SHOP } }),
      ];
      expect(await sync()).toMatchObject({ added: 3 });
      const id = await idOf('refund');
      const expectSwapped = async () => {
        expect(await party(id)).toMatchObject({ direction: 'receiver', name: 'Loja X' });
        expect(await details(id)).toMatchObject({ own_document: '12345678844' });
      };
      await expectSwapped();
      await pool.query('delete from pluggy_transactions where budget_id = $1', [b.budgetId]);
      await pool.query('delete from transaction_other_parties where budget_id = $1', [b.budgetId]);
      await pool.query('delete from account_identities where budget_id = $1', [b.budgetId]);
      await backfillBankIdentity(pool, { batch: 1 });
      await expectSwapped();
      const rev = await revision();
      await sync();
      await backfillBankIdentity(pool, { all: true });
      expect(await revision()).toBe(rev);
    });

    it('a row whose typed columns the database refuses is imported with its transfer hints', async () => {
      await pool.query("alter table pluggy_transactions add constraint test_refuse check (merchant_name is distinct from 'refuse')");
      const refused = (category: string) => txn('a', { category, operationType: 'PIX', status: 'POSTED', merchant: { name: 'refuse' } });
      const hint = async () => (await listImportHints(pool, [await idOf('a')])).get(await idOf('a'));
      const bankTime = `${today}T12:00:00.000Z`;
      try {
        upstream = [refused('Same person transfer'), txn('b', {})];
        expect(await sync()).toMatchObject({ added: 2, failed: 0 });
        expect(await hint()).toMatchObject({ category: 'Same person transfer', operationType: 'PIX', bankTime });
        expect(await details(await idOf('a'))).toMatchObject({ status: null, merchant_name: null });
        expect(await details(await idOf('b'))).toBeDefined();
        // Also over a row stored before: it follows the bank.
        upstream = [refused('Shopping'), txn('b', {})];
        expect(await sync()).toMatchObject({ duplicates: 2, failed: 0 });
        expect(await hint()).toMatchObject({ category: 'Shopping' });
        // The backfill has the same net.
        await pool.query('delete from pluggy_transactions where transaction_id = $1', [await idOf('a')]);
        expect((await backfillBankIdentity(pool)).failed).toBeGreaterThan(0);
        expect(await hint()).toMatchObject({ category: 'Shopping', bankTime });
      } finally {
        await pool.query('alter table pluggy_transactions drop constraint test_refuse');
      }
      await sync();
      expect(await details(await idOf('a'))).toMatchObject({ status: 'POSTED', merchant_name: 'refuse' });
    });

    it('a row that cannot keep even its hints is imported and counted as failed', async () => {
      await pool.query("alter table pluggy_transactions add constraint test_refuse check (category is distinct from 'refuse')");
      try {
        upstream = [txn('a', { category: 'refuse' }), txn('b', {})];
        expect(await sync()).toMatchObject({ added: 2, failed: 1, failures: [{ external_id: 'a', reason: expect.stringContaining('test_refuse') }] });
        expect(await details(await idOf('a'))).toBeUndefined();
        expect(await details(await idOf('b'))).toBeDefined();
      } finally {
        await pool.query('alter table pluggy_transactions drop constraint test_refuse');
      }
      expect(await sync()).toMatchObject({ duplicates: 2, failed: 0 });
      expect(await details(await idOf('a'))).toMatchObject({ category: 'refuse' });
    });

    it('keeps an other party that did not come from the bank object', async () => {
      upstream = [txn('a', {})];
      await sync();
      const id = await idOf('a');
      await pool.query("insert into transaction_other_parties (transaction_id, budget_id, direction, name) values ($1, $2, 'receiver', 'From a file')", [id, b.budgetId]);
      await sync();
      expect(await party(id)).toMatchObject({ name: 'From a file' });
    });

    /** Every stored line of the budget's bank columns with the transaction that last wrote it. */
    const versions = async () =>
      Promise.all(
        ['pluggy_transactions', 'pluggy_card_transactions', 'pluggy_transaction_parties', 'transaction_other_parties', 'account_identities'].map(
          async (table) => (await pool.query(`select x.xmin::text as written, to_jsonb(x) as row from ${table} x where budget_id = $1 order by 2`, [b.budgetId])).rows,
        ),
      );

    it('sees a change of any field the bank sends, and writes nothing when there is none', async () => {
      const at = (raw: Record<string, any>, path: string) => path.split('.').reduce<any>((value, key) => value?.[key], raw);
      // Not columns of these tables (id, amount, description), and a type that follows from the number.
      const paths = [...PLUGGY_KEY_COLUMNS.keys()].filter((path) => at(fullPluggyObject(), path) !== undefined && !['id', 'accountId', 'amount', 'description'].includes(path) && !path.endsWith('.type'));
      expect(paths.length).toBeGreaterThan(55);
      const change = (path: string): Record<string, unknown> => {
        const raw = fullPluggyObject() as Record<string, any>;
        const keys = path.split('.');
        const leaf = keys.pop()!;
        const holder = keys.reduce<any>((value, key) => value[key], raw);
        const value = holder[leaf];
        const next: Record<string, unknown> = {
          'documentNumber.value': '987.654.321-00',
          routingNumber: '033',
          routingNumberISPB: '00000000',
          branchNumber: '77',
          accountNumber: '900-1',
        };
        const known = next[path.split('.').slice(2).join('.')];
        holder[leaf] = known ?? (typeof value === 'number' ? value + 1 : /^\d{4}-\d{2}-\d{2}/.test(value) ? value.replace('2026', '2025') : `${value}X`);
        return raw;
      };
      const at0 = (path: string, raw: Record<string, unknown>) => txn(path, { ...raw, id: path, accountId: 'up' });
      upstream = [...paths.map((path) => at0(path, fullPluggyObject())), at0('same', fullPluggyObject())];
      expect(await sync()).toMatchObject({ added: paths.length + 1, failed: 0 });
      const first = await versions();
      expect(await sync()).toMatchObject({ added: 0, updated: 0, blocked: 0, duplicates: paths.length + 1, failed: 0 });
      expect(await versions()).toEqual(first);

      upstream = [...paths.map((path) => at0(path, change(path))), at0('same', fullPluggyObject())];
      expect(await sync()).toMatchObject({ added: 0, updated: 0, failed: 0 });
      const same = await idOf('same');
      const stored = async (id: string) =>
        Object.fromEntries(
          await Promise.all(
            ['pluggy_transactions', 'pluggy_card_transactions', 'pluggy_transaction_parties'].map(async (table) => [
              table,
              (await pool.query(`select to_jsonb(x) - 'transaction_id' as row from ${table} x where transaction_id = $1 order by to_jsonb(x)->>'role'`, [id])).rows.map((r) => r.row),
            ]),
          ),
        ) as Record<string, Record<string, unknown>[]>;
      const untouched = await stored(same);
      for (const path of paths) {
        const [table, column] = PLUGGY_KEY_COLUMNS.get(path)!.split('.') as [string, string];
        const now = await stored(await idOf(path));
        const differs = now[table]!.some((row, i) => row[column] !== untouched[table]![i]![column]);
        expect([path, differs]).toEqual([path, true]);
      }
      const wrote = (rows: { written: string; row: Record<string, unknown> }[][]) => rows.map((table) => table.filter((r) => r.row.transaction_id === same));
      expect(wrote(await versions())).toEqual(wrote(first));
    });

    it('drops what an earlier object had and the new one has not', async () => {
      const sides = async (id: string) => (await pool.query('select role, name from pluggy_transaction_parties where transaction_id = $1 order by role', [id])).rows;
      upstream = [txn('a', { paymentData: { payer: OWNER, receiver: SHOP } })];
      await sync();
      const id = await idOf('a');
      expect(await sides(id)).toEqual([{ role: 'payer', name: 'Ana Lima' }, { role: 'receiver', name: 'Loja X' }]);
      upstream = [txn('a', { paymentData: { payer: OWNER } })];
      await sync();
      expect(await sides(id)).toEqual([{ role: 'payer', name: 'Ana Lima' }]);
      expect(await party(id)).toBeUndefined();
      upstream = [txn('a', {})];
      await sync();
      expect(await sides(id)).toEqual([]);
    });

    it('takes the text of a row the bank first sent without one', async () => {
      upstream = [{ ...txn('a', { description: '' }), description: '' }];
      await sync();
      upstream = [txn('a', {})];
      expect(await sync()).toMatchObject({ updated: 1 });
      expect((await one('select bank_text from connection_transactions where transaction_id = $1', [await idOf('a')])).bank_text).toBe('Pix enviado');
      expect(await sync()).toMatchObject({ updated: 0, duplicates: 1 });
    });
  });

  describe('account identity', () => {
    it('never overwrites a value the user set or cleared', async () => {
      await pool.query(
        `insert into account_identities (account_id, budget_id, document_source, bank_code, bank_source, branch, branch_source)
         values ($1, $2, 'user', '341', 'user', '0002', 'bank')`,
        [accountId, b.budgetId],
      );
      upstream = [txn('a', { paymentData: { payer: OWNER, receiver: SHOP } })];
      identity = FULL;
      await sync();
      expect(await stored()).toMatchObject({
        document: null,
        document_type: null,
        document_source: 'user',
        bank_code: '341',
        ispb: null,
        bank_source: 'user',
        branch: '0001',
        branch_source: 'bank',
        account_number: '555-1',
        holder_name: 'Ana Lima',
      });
    });

    it('is completed from our own side of the rows, which never replaces what the account object said', async () => {
      upstream = [
        txn('out', { paymentData: { payer: OWNER, receiver: SHOP } }),
        txn('in', { paymentData: { payer: SHOP, receiver: { documentNumber: { value: '***.456.788-**' } } } }, 5000),
      ];
      identity = { ...EMPTY, accountNumber: '555-1', holderName: 'ANA' };
      await sync();
      expect(await stored()).toMatchObject({ document: '12345678844', document_type: 'cpf', holder_name: 'ANA', account_number: '555-1' });

      // The object hides digits of the same document: the visible one stays. Another document is the bank's correction.
      identity = { ...FULL, document: '***456788**' };
      await sync();
      expect(await stored()).toMatchObject({ document: '12345678844' });
      identity = { ...FULL, document: '99999999999' };
      await sync();
      expect(await stored()).toMatchObject({ document: '99999999999' });
      identity = null;
      await sync();
      expect(await stored()).toMatchObject({ document: '99999999999' });
    });

    it('is left empty where the rows do not agree on a holder, and a failed account listing does not stop the sync', async () => {
      upstream = [
        txn('a', { paymentData: { payer: OWNER } }),
        txn('b', { paymentData: { payer: { documentNumber: { value: '999.999.999-99' } } } }),
      ];
      identity = new Error('bank down');
      expect(await sync()).toMatchObject({ added: 2 });
      expect(await stored()).toBeUndefined();
    });

    it('comes from the rows of the linked bank account only: not from a moved row, and never for an unlinked account', async () => {
      const loose = await newAccount(b.budgetId, 'Never linked');
      upstream = [txn('a', { paymentData: { payer: OWNER, receiver: SHOP } }), txn('b', { paymentData: { payer: OWNER, receiver: SHOP } })];
      await sync();
      await pool.query('delete from account_identities where budget_id = $1', [b.budgetId]);
      await pool.query('update transactions set account_id = $1 where id = $2', [loose, await idOf('a')]);
      await backfillBankIdentity(pool, { all: true });
      expect(await stored(loose)).toBeUndefined();
      expect(await stored()).toMatchObject({ document: '12345678844' });

      // The account now shows another bank account: its old rows say nothing about that one.
      await pool.query('delete from account_identities where budget_id = $1', [b.budgetId]);
      await pool.query("update accounts set external_account_id = 'new-up' where id = $1", [accountId]);
      await backfillBankIdentity(pool, { all: true });
      expect(await stored()).toBeUndefined();
      upstream = [];
      await sync();
      expect(await stored()).toBeUndefined();
    });

    it('loses what the bank said, not what the user said, when the account is linked to another bank account', async () => {
      const { linkAccount } = await import('./budget/store/accounts');
      identity = FULL;
      await sync();
      await pool.query("update account_identities set branch = '0007', branch_source = 'user' where account_id = $1", [accountId]);
      await linkAccount(pool, accountId, connectionId, 'up', 'Bank');
      expect(await stored()).toMatchObject({ document: '12345678844', branch: '0007' });
      await linkAccount(pool, accountId, connectionId, 'new-up', 'Bank');
      expect(await stored()).toMatchObject({
        document: null,
        document_type: null,
        document_source: null,
        bank_code: null,
        ispb: null,
        bank_source: null,
        branch: '0007',
        branch_source: 'user',
        account_number: null,
        account_number_source: null,
        holder_name: null,
        holder_name_source: null,
      });
    });

    it('is not taken from a masked minority or a single refund', async () => {
      const masked = { documentNumber: { value: '***.111.222-**' } };
      upstream = [
        txn('a', { paymentData: { payer: masked } }),
        txn('b', { paymentData: { payer: masked } }),
        txn('c', { paymentData: { payer: OWNER } }),
      ];
      await sync();
      expect(await stored()).toMatchObject({ document: '***111222**' });

      await pool.query('delete from account_identities where budget_id = $1', [b.budgetId]);
      await pool.query('delete from transactions where budget_id = $1', [b.budgetId]);
      upstream = [txn('refund', { paymentData: { payer: OWNER, receiver: SHOP } }, 12340)];
      await sync();
      expect(await stored()).toBeUndefined();
      expect(await party(await idOf('refund'))).toBeUndefined();
    });
  });

  describe('sides of a payment the backfill has not stored yet', () => {
    const forget = () => pool.query('delete from one_time_jobs');
    beforeEach(forget);
    // The tests after these count what is left to fill in the whole database.
    afterAll(async () => {
      await backfillBankIdentity(pool, { all: true });
      await forget();
    });

    /** A row as the version before `pluggy_transaction_parties` left it: every other column filled, the holder not known. */
    const before = async (raw: Record<string, unknown>, amount = -12340) => {
      const id = await newTransaction({
        budgetId: b.budgetId, accountId, date: today, amount, payeeId: await newPayee(b.budgetId, `P${newId()}`), rawPayload: { accountId: 'up', description: 'Pix', ...raw },
      });
      await pool.query('delete from pluggy_transaction_parties where transaction_id = $1', [id]);
      await pool.query('delete from transaction_other_parties where transaction_id = $1', [id]);
      await pool.query('update pluggy_transactions set own_name = null, own_document = null, own_document_type = null where transaction_id = $1', [id]);
      return id;
    };
    /** What the transaction page, a categorize run and the Categorize queue say about the two sides. */
    const shown = async (ids: string[]) => {
      const records = await listBankRecords(pool, b.budgetId, ids);
      const queue = await listQueue(pool, b.budgetId, { limit: 100, offset: 0 });
      return ids.map((id) => {
        const { payer, receiver } = records.get(id)!;
        return { payer, receiver, merchant: queue.rows.find((row) => row.transaction_id === id)!.merchant };
      });
    };

    it('are read from the JSON as they will be stored, and only until the budget is on record', async () => {
      const paymentData = { payer: OWNER, receiver: SHOP };
      const ids = [await before({ paymentData }), await before({ paymentData, operationType: 'PIX' }), await before({}), await before({ paymentData: { receiver: { name: ' ' } } })];
      const early = await shown(ids);
      expect(early[0]).toMatchObject({ payer: { name: 'Ana Lima', document: '12345678844' }, receiver: { name: 'Loja X', bank_code: '341' }, merchant: { counterparty_name: 'Loja X', operation_type: null } });
      expect(early[1]!.merchant).toMatchObject({ counterparty_name: 'Loja X', operation_type: 'PIX' });
      expect(early.slice(2)).toEqual([{ payer: null, receiver: null, merchant: null }, { payer: null, receiver: null, merchant: null }]);

      // On record without its sides: nothing looks in the JSON any more.
      for (const name of [`bank-identity-backfill-all-3:${b.budgetId}`, 'bank-identity-backfill-all-3']) {
        await forget();
        await pool.query("insert into one_time_jobs (name, result) values ($1, '{}')", [name]);
        expect(await shown(ids)).toEqual([
          { payer: null, receiver: null, merchant: null },
          { payer: null, receiver: null, merchant: { ...early[1]!.merchant!, counterparty_name: null } },
          { payer: null, receiver: null, merchant: null },
          { payer: null, receiver: null, merchant: null },
        ]);
      }

      await forget();
      expect(await backfillBankIdentityOnce(pool)).toMatchObject({ stopped: 0 });
      expect(await shown(ids)).toEqual(early);
    });

    it('a column added after the row was stored is read from the JSON, then filled as sent', async () => {
      const sent = { name: 'Loja  X', documentNumber: { value: '54066665000127', type: 'CNPJ' }, branchNumber: '1', accountNumber: '0123-4', routingNumber: '18236120', routingNumberISPB: 260 };
      const id = await before({ paymentData: { payer: { documentNumber: { value: 'SEM15' } }, receiver: sent } });
      const columns = ['sent_document', 'sent_bank_code', 'sent_ispb', 'sent_branch', 'sent_account_number'];
      const stored = async () => (await pool.query(`select role, name, ${columns} from pluggy_transaction_parties where transaction_id = $1 order by role`, [id])).rows;
      const asSent = [
        { role: 'payer', name: null, sent_document: 'SEM15', sent_bank_code: null, sent_ispb: null, sent_branch: null, sent_account_number: null },
        { role: 'receiver', name: 'Loja  X', sent_document: '54066665000127', sent_bank_code: '18236120', sent_ispb: null, sent_branch: '1', sent_account_number: '0123-4' },
      ];
      const kept = async () => (await listRowsForConversion(pool, b.budgetId, '', 1000)).find((row) => row.id === id)!.kept!.paymentData;
      // As 0028 finds a row of the version before: none for a side it could not read.
      await pool.query(
        `insert into pluggy_transaction_parties (transaction_id, budget_id, role, name, document, document_type, bank_code, ispb, branch, account_number)
         values ($1, $2, 'receiver', 'Loja  X', '54066665000127', 'cnpj', '260', '18236120', '0001', '123-4')`,
        [id, b.budgetId],
      );
      const early = await kept();
      expect(early).toMatchObject({ payer: { documentNumber: { value: 'SEM15' } }, receiver: { documentNumber: { value: '54066665000127' }, routingNumber: '18236120', routingNumberISPB: null } });

      expect(await backfillBankIdentityOnce(pool)).toMatchObject({ stopped: 0 });
      expect(await stored()).toEqual(asSent);
      expect(await kept()).toEqual(early);
    });

    it('a side nothing could be read of is no party: the one from a file stays', async () => {
      identity = FULL;
      upstream = [txn('odd', { paymentData: { receiver: { documentNumber: { value: 'SEM15' } } } })];
      await sync();
      const id = await idOf('odd');
      expect(await party(id)).toBeUndefined();
      await pool.query("insert into transaction_other_parties (transaction_id, budget_id, direction, name) values ($1, $2, 'receiver', 'From a file')", [id, b.budgetId]);
      for (const recorded of [false, true]) {
        if (recorded) await backfillBankIdentityOnce(pool);
        // The first asks the JSON of before, the second the stored sides.
        upstream = [txn('odd', recorded ? {} : { paymentData: { receiver: { documentNumber: { value: 'SEM16' } } } })];
        expect(await sync()).toMatchObject({ failed: 0 });
        expect((await party(id))?.name).toBe('From a file');
      }
    });

    it("another budget's record does not count", async () => {
      const id = await before({ paymentData: { receiver: SHOP } });
      await pool.query("insert into one_time_jobs (name, result) values ($1, '{}')", [`bank-identity-backfill-all-3:${newId()}`]);
      expect((await shown([id]))[0]!.receiver).toMatchObject({ name: 'Loja X' });
    });

    it('decide the other party once the holder is known, from the JSON before the record and not after', async () => {
      const id = await before({ paymentData: { payer: OWNER, receiver: SHOP } });
      upstream = [txn('other', {})];
      identity = FULL;
      await pool.query("insert into one_time_jobs (name, result) values ('bank-identity-backfill-all-3', '{}')");
      expect(await sync()).toMatchObject({ failed: 0 });
      expect(await party(id)).toBeUndefined();

      await forget();
      expect(await sync()).toMatchObject({ failed: 0 });
      expect(await party(id)).toMatchObject({ direction: 'receiver', name: 'Loja X', document: '54066665000127', branch: '0001' });
      expect(await details(id)).toMatchObject({ own_document: '12345678844', own_name: 'Ana Lima' });
    });

    it('taken back by the bank before the backfill: the other party goes, and one from a file stays', async () => {
      const paymentData = { payer: OWNER, receiver: SHOP };
      identity = FULL;
      upstream = [txn('a', { paymentData }), txn('kept', { paymentData }), txn('file', {})];
      await sync();
      const [a, kept, file] = [await idOf('a'), await idOf('kept'), await idOf('file')];
      expect(await party(a)).toMatchObject({ name: 'Loja X' });
      await pool.query("insert into transaction_other_parties (transaction_id, budget_id, direction, name) values ($1, $2, 'receiver', 'From a file')", [file, b.budgetId]);
      // As the version before `pluggy_transaction_parties` left them.
      await pool.query('delete from pluggy_transaction_parties where budget_id = $1', [b.budgetId]);

      upstream = [txn('a', {}), txn('kept', { paymentData }), txn('file', {})];
      expect(await sync()).toMatchObject({ duplicates: 3, failed: 0 });
      const after = async () => [await party(a), (await party(kept))?.name, (await party(file))?.name];
      expect(await after()).toEqual([undefined, 'Loja X', 'From a file']);
      await sync();
      await backfillBankIdentityOnce(pool);
      expect(await after()).toEqual([undefined, 'Loja X', 'From a file']);

      // On record: the stored sides say it, the JSON is not asked.
      upstream = [txn('a', {}), txn('kept', {}), txn('file', {})];
      await sync();
      expect(await after()).toEqual([undefined, undefined, 'From a file']);
    });

    it('wait for a running sync, and a budget is not done twice when another one stops', async () => {
      const id = await before({ paymentData: { payer: OWNER, receiver: SHOP } });
      const recorded = async () => (await pool.query('select 1 from one_time_jobs where name = $1', [`bank-identity-backfill-all-3:${b.budgetId}`])).rowCount === 1;
      const syncing = await pool.connect();
      let running: ReturnType<typeof backfillBankIdentityOnce>;
      try {
        await syncing.query('begin');
        await lockBudgetImportWrites(syncing, [b.budgetId], 'shared');
        running = backfillBankIdentityOnce(pool);
        await Bun.sleep(300);
        expect(await recorded()).toBe(false);
        expect((await shown([id]))[0]!.receiver).toMatchObject({ name: 'Loja X' });
      } finally {
        await syncing.query('commit');
        syncing.release();
      }
      expect(await running).toMatchObject({ stopped: 0 });
      expect(await recorded()).toBe(true);

      // Only this budget was finished before the worker stopped: the next one leaves it alone.
      await pool.query("delete from one_time_jobs where name = 'bank-identity-backfill-all-3'");
      await pool.query('delete from pluggy_transaction_parties where transaction_id = $1', [id]);
      expect(await backfillBankIdentityOnce(pool)).toMatchObject({ rows: 0, stopped: 0 });
      expect((await shown([id]))[0]!.receiver).toBeNull();
      expect(await backfillBankIdentityOnce(pool)).toBeNull();
    });
  });

  describe('backfill', () => {
    const old = async (raw: Record<string, unknown>, payload: Record<string, unknown>, amount = -12340) => {
      const id = await newTransaction({ budgetId: b.budgetId, accountId, date: today, amount, rawPayload: { accountId: 'up', ...raw }, bankColumns: false });
      await pool.query('update connection_transactions set last_synced_payload = $2 where transaction_id = $1', [id, JSON.stringify(payload)]);
      return id;
    };
    const snapshot = async () =>
      Promise.all(
        ['connection_transactions', 'pluggy_transactions', 'pluggy_card_transactions', 'pluggy_transaction_parties', 'transaction_other_parties', 'account_identities'].map(
          async (table) => (await pool.query(`select * from ${table} where budget_id = $1 order by 1`, [b.budgetId])).rows,
        ),
      );

    it('fills history from the JSON, and a second run changes nothing', async () => {
      const paid = await old(
        { description: ' Pix enviado ', paymentData: { payer: OWNER, receiver: SHOP } },
        { date: '2026-01-05', amount: -12340, memo: '', payee: 'Loja' },
      );
      // The user turned the amount around since: the side is the one of the amount the bank sent.
      const edited = await old({ paymentData: { receiver: SHOP } }, { date: '2026-01-06', amount: -1000, memo: '', payee: '' }, 1000);
      const bare = await old({ creditCardMetadata: { billId: 'x' } }, {});

      expect(await backfillBankIdentity(pool, { batch: 2 })).toMatchObject({ failed: 0 });
      expect(
        await one('select synced_date::text as d, synced_amount as a, synced_memo as m, synced_payee_name as p, bank_text from connection_transactions where transaction_id = $1', [paid]),
      ).toEqual({ d: '2026-01-05', a: -12340, m: '', p: 'Loja', bank_text: 'Pix enviado' });
      expect(await party(paid)).toMatchObject({ direction: 'receiver', name: 'Loja X' });
      expect(await party(edited)).toMatchObject({ direction: 'receiver', name: 'Loja X' });
      expect(await card(bare)).toMatchObject({ pluggy_bill_id: 'x' });
      expect(await stored()).toMatchObject({ document: '12345678844', document_source: 'bank' });

      const [before, rev] = [await snapshot(), await revision()];
      expect(await backfillBankIdentity(pool)).toEqual({ rows: 0, changed: 0, failed: 0, stopped: 0, accounts: 0 });
      const all = await backfillBankIdentity(pool, { all: true, batch: 2 });
      expect(all).toMatchObject({ changed: 0, failed: 0, accounts: 0 });
      expect(all.rows).toBeGreaterThanOrEqual(3);
      expect(await snapshot()).toEqual(before);
      expect(await revision()).toBe(rev);
    });

    it('goes over every row once per database, and again only when a budget stopped half-way', async () => {
      const id = await old({ paymentData: { payer: OWNER, receiver: SHOP } }, { date: '2026-01-05', amount: -12340, memo: '', payee: 'Loja' });
      await backfillBankIdentity(pool);
      // What a worker of the version before leaves: the JSON moves, the columns do not.
      const oldWorker = (payee: string) =>
        pool.query("update connection_transactions set last_synced_payload = last_synced_payload || jsonb_build_object('payee', $2::text) where transaction_id = $1", [id, payee]);
      const synced = async () => (await one('select synced_payee_name as p from connection_transactions where transaction_id = $1', [id])).p;
      await oldWorker('Renamed');
      expect(await backfillBankIdentity(pool)).toMatchObject({ rows: 0 });
      expect(await synced()).toBe('Loja');
      await pool.query('delete from one_time_jobs');

      // The first budget lock cannot be had: nothing is recorded, so the next start does it.
      const stopping = { ...pool, query: pool.query.bind(pool), connect: () => Promise.reject(new Error('no connection')) } as unknown as typeof pool;
      expect((await backfillBankIdentityOnce(stopping))?.stopped).toBeGreaterThan(0);
      expect(await synced()).toBe('Loja');

      expect(await backfillBankIdentityOnce(pool, { batch: 2 })).toMatchObject({ stopped: 0 });
      expect(await synced()).toBe('Renamed');
      expect((await one('select result from one_time_jobs where name = $1', ['bank-identity-backfill-all-3'])).result).toMatchObject({ stopped: 0 });

      await oldWorker('Again');
      expect(await backfillBankIdentityOnce(pool)).toBeNull();
      expect(await synced()).toBe('Renamed');
    });

    it('keeps the columns of a row that has no JSON (a local copy of production)', async () => {
      upstream = [txn('a', { category: 'Transfers' })];
      await sync();
      const id = await idOf('a');
      await pool.query(`update connection_transactions set raw_payload = null, last_synced_payload = '{}' where transaction_id = $1`, [id]);
      const before = await snapshot();
      await backfillBankIdentity(pool, { all: true });
      expect(await snapshot()).toEqual(before);
      // And the next sync does not take it for a row a person edited.
      expect(await sync()).toMatchObject({ duplicates: 1, blocked: 0 });
    });

    const fillOf0025 = async () => {
      const sql = await Bun.file(new URL('../db/migrations/0025_bank_json_readers.sql', import.meta.url)).text();
      return sql.slice(sql.indexOf('UPDATE public.'), sql.indexOf('-- connection_transactions_transfer_evidence_idx'));
    };

    it('migration 0025 makes the sync judge every row as its JSON did: none is frozen by it, none set free', async () => {
      const names = ['kept', 'renamed', 'moved', 'noted', 'amount', 'frozen'];
      upstream = names.map((name) => txn(name, {}));
      await sync();
      const id = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await idOf(name)] as const)));
      // What a person changed before the migration; `frozen` was found by an earlier sync already, and edited back since.
      await pool.query('update transactions set payee_id = $2 where id = $1', [id.renamed, await newPayee(b.budgetId, 'Mine')]);
      await pool.query("update transactions set date = date - 1 where id = $1", [id.moved]);
      await pool.query("update transactions set memo = 'mine' where id = $1", [id.noted]);
      await pool.query('update transactions set amount = amount - 1 where id = $1', [id.amount]);
      await pool.query('update connection_transactions set blocked = true where transaction_id = $1', [id.frozen]);
      /** The rule before the migration: a row is a person's when it is not what `last_synced_payload` says. */
      const editedByJson = async () =>
        (
          await pool.query<{ name: string }>(
            `select cs.external_transaction_id as name from connection_transactions cs join transactions t on t.id = cs.transaction_id left join payees p on p.id = t.payee_id
              where cs.budget_id = $1 and (cs.blocked or jsonb_build_object('date', t.date, 'amount', t.amount, 'memo', coalesce(t.memo, ''), 'payee', coalesce(p.name, '')) <> cs.last_synced_payload) order by 1`,
            [b.budgetId],
          )
        ).rows.map((row) => row.name);
      const expected = ['amount', 'frozen', 'moved', 'noted', 'renamed'];
      expect(await editedByJson()).toEqual(expected);

      for (const columns of [
        "synced_date = null, synced_amount = null, synced_memo = null, synced_payee_name = null, bank_text = null",
        "synced_date = '2020-01-01', synced_amount = 1, synced_memo = 'old', synced_payee_name = 'Old', bank_text = 'Old'",
        // Older than the JSON, and equal to what the person made of the row: only the JSON tells it was edited.
        "synced_date = t.date, synced_amount = t.amount, synced_memo = coalesce(t.memo, ''), synced_payee_name = (select name from payees where id = t.payee_id)",
      ]) {
        await pool.query("update connection_transactions set blocked = false where budget_id = $1 and transaction_id <> $2", [b.budgetId, id.frozen]);
        await pool.query(`update connection_transactions cs set ${columns} from transactions t where t.id = cs.transaction_id and cs.budget_id = $1`, [b.budgetId]);
        await pool.query(await fillOf0025());
        expect((await pool.query('select 1 from connection_transactions where budget_id = $1 and blocked', [b.budgetId])).rowCount).toBe(1);
        expect(await sync()).toMatchObject({ added: 0, updated: 0, duplicates: 1, blocked: 5, failed: 0 });
        const blocked = await pool.query<{ name: string }>('select external_transaction_id as name from connection_transactions where budget_id = $1 and blocked order by 1', [b.budgetId]);
        expect(blocked.rows.map((row) => row.name)).toEqual(expected);
      }
      // The row nobody edited still follows the bank; the others stay the person's.
      upstream = names.map((name) => ({ ...txn(name, {}), amount: -99_000 }));
      expect(await sync()).toMatchObject({ updated: 1, blocked: 5 });
      expect(await one('select amount from transactions where id = $1', [id.kept])).toEqual({ amount: -99_000 });
      expect(await one('select memo, amount from transactions where id = $1', [id.noted])).toEqual({ memo: 'mine', amount: -12340 });
    });

    it('is not needed for what the sync compares: migration 0025 fills that itself', async () => {
      const missing = await old({ description: '\u00a0 Pix enviado\n' }, { date: '2026-01-05', amount: -12340, memo: '', payee: 'Loja' });
      const stale = await old({ description: 'Novo' }, { date: '2026-01-06', amount: -5000, memo: 'm', payee: 'Loja' });
      await pool.query(`update connection_transactions set synced_date = '2026-01-01', synced_amount = 1, synced_memo = 'x', synced_payee_name = 'Antiga', bank_text = 'Antigo' where transaction_id = $1`, [stale]);
      const copy = await old({}, {});
      await pool.query(`update connection_transactions set raw_payload = null, synced_date = '2026-01-07', synced_amount = 7, bank_text = 'Cópia' where transaction_id = $1`, [copy]);
      const odd = await old({ description: 7 }, { date: 'not a date', amount: 'x' });

      const fill = await fillOf0025();
      const read = async () =>
        (await pool.query(`select transaction_id as id, synced_date::text as d, synced_amount as a, synced_memo as m, synced_payee_name as p, bank_text as t, xmin::text as written from connection_transactions where budget_id = $1`, [b.budgetId])).rows;
      await pool.query(fill);
      const rows = await read();
      const of = (id: string) => rows.map(({ written: _w, ...row }) => row).find((row) => row.id === id);
      expect(of(missing)).toEqual({ id: missing, d: '2026-01-05', a: -12340, m: '', p: 'Loja', t: 'Pix enviado' });
      expect(of(stale)).toEqual({ id: stale, d: '2026-01-06', a: -5000, m: 'm', p: 'Loja', t: 'Novo' });
      expect(of(copy)).toMatchObject({ d: '2026-01-07', a: 7, t: 'Cópia' });
      expect(of(odd)).toMatchObject({ d: null, a: null, t: null });
      await pool.query(fill);
      expect(await read()).toEqual(rows);
      await pool.query('delete from transactions where budget_id = $1', [b.budgetId]);
    });

    it('leaves the identity the user set or cleared alone', async () => {
      await pool.query(`insert into account_identities (account_id, budget_id, document_source, holder_name, holder_name_source) values ($1, $2, 'user', 'Mine', 'user')`, [accountId, b.budgetId]);
      await old({ paymentData: { payer: OWNER } }, {});
      await backfillBankIdentity(pool);
      expect(await stored()).toMatchObject({ document: null, document_source: 'user', holder_name: 'Mine', holder_name_source: 'user' });
    });

    it('reads the accounts again at the next run, also when no row is missing', async () => {
      await old({ paymentData: { payer: OWNER, receiver: SHOP } }, {});
      await backfillBankIdentity(pool);
      await pool.query('delete from account_identities where budget_id = $1', [b.budgetId]);
      expect(await backfillBankIdentity(pool)).toMatchObject({ rows: 0, accounts: 1 });
    });

    it('does not read a row again for a null date or a description that is not text', async () => {
      await old({ description: 7 }, { date: null });
      await backfillBankIdentity(pool);
      expect(await backfillBankIdentity(pool)).toMatchObject({ rows: 0 });
    });

    it('skips a row it cannot write and does the others', async () => {
      const bad = await old({}, { date: 'not a date' });
      const good = await old({ paymentData: { payer: OWNER, receiver: SHOP } }, {});
      expect(await backfillBankIdentity(pool)).toMatchObject({ failed: 1 });
      expect(await party(good)).toBeDefined();
      await pool.query('delete from transactions where id = $1', [bad]);
    });

    it('gives a stored row exactly what a sync of the same object writes', async () => {
      upstream = [txn('a', { type: 'DEBIT', balance: 10.5, merchant: { name: 'M' }, creditCardMetadata: { cardNumber: '1' }, paymentData: { payer: OWNER, receiver: SHOP } })];
      await sync();
      const synced = await snapshot();
      await pool.query('delete from pluggy_transactions where budget_id = $1', [b.budgetId]);
      await pool.query('delete from transaction_other_parties where budget_id = $1', [b.budgetId]);
      await pool.query('delete from account_identities where budget_id = $1', [b.budgetId]);
      await pool.query('update connection_transactions set synced_date = null, synced_amount = null, synced_memo = null, synced_payee_name = null, bank_text = null where budget_id = $1', [b.budgetId]);
      await backfillBankIdentity(pool);
      const strip = (tables: Record<string, unknown>[][]) => tables.map((rows) => rows.map(({ created_at: _c, updated_at: _u, ...row }) => row));
      expect(strip(await snapshot())).toEqual(strip(synced));
    });

    it('reports filled paths without a column, and how many other parties are stored', async () => {
      // The report is of the whole database: settle what the tests before left.
      await backfillBankIdentity(pool);
      await old({ description: 'x', novelty: { deep: [{ code: 7 }] }, empty: '', paymentData: { payer: OWNER, receiver: SHOP } }, {});
      const before = await bankIdentityReport(pool);
      await backfillBankIdentity(pool);
      const after = await bankIdentityReport(pool);
      expect(after.unmodelled).toContain('novelty.deep[].code');
      expect(after.unmodelled).not.toContain('empty');
      expect(after.unmodelled.filter((path) => path.startsWith('paymentData'))).toEqual([]);
      expect(after.other_party.rows).toBe(before.other_party.rows + 1);
      expect(after.accounts.find((a) => a.id === accountId)).toEqual({ id: accountId, name: 'Bank', fields: ['document', 'holder_name'] });
    });
  });

  it('every column the mapping names exists', async () => {
    const { transaction, card: cardColumns, sent } = pluggyRow({ creditCardMetadata: {} });
    const parties = Object.fromEntries([...PLUGGY_KEY_COLUMNS.values()].filter((home) => home.startsWith('pluggy_transaction_parties.')).map((home) => [home.split('.')[1]!, null]));
    for (const [table, columns] of [['pluggy_transactions', transaction], ['pluggy_card_transactions', cardColumns!], ['pluggy_transaction_parties', { ...parties, ...sent.payer, role: null }]] as const) {
      const { rows } = await pool.query('select column_name as name from information_schema.columns where table_schema = $1 and table_name = $2', ['public', table]);
      // The former account is this app's own note, not something the object says.
      const real = rows.map((r) => r.name).filter((name) => !['transaction_id', 'budget_id', 'pluggy_former_account_id'].includes(name));
      expect(Object.keys(columns).sort()).toEqual(real.filter((name) => !name.startsWith('own_')).sort());
    }
  });
});
