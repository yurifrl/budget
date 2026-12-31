/** The bank sync writing the typed bank columns (migrations 0014 to 0016), on Postgres. */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';

import type { AccountIdentity } from '@shared/domain/bank-identity';
import { newId } from '@shared/id';
import { cleanupFixtures, newAccount, newBudget, newPayee, newTransaction, type BudgetFixture } from './categorize/testing';
import { pool } from './core/db';
import { PLUGGY_KEY_COLUMNS, pluggyRow } from './connections/adapters/pluggy/columns';
import { listBankRecords } from './budget/store/bank-fields';
import { listQueue } from './categorize/queue-store';
import { listImportHints } from './connections/ledger-reads';
import * as store from './connections/store';
import { syncConnectionTransactions } from './connections/sync';
import { fullPluggyObject, storedJson } from './connections/testing';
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
    it('writes every table, and nothing on a second identical run', async () => {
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
          `select synced_date::text as date, synced_amount as amount, synced_memo as memo, synced_payee_name as payee
             from connection_transactions where transaction_id = $1`,
          [pix],
        ),
      ).toEqual({
        date: today,
        amount: -12340,
        memo: '',
        payee: 'Pix enviado',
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
      expect(await one("select synced_payee_name from connection_transactions where transaction_id = $1", [id])).toEqual({
        synced_payee_name: 'Loja',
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
      const rev = await revision();
      await sync();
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
      await sync();
      expect(await stored(loose)).toBeUndefined();
      expect(await stored()).toMatchObject({ document: '12345678844' });

      // The account now shows another bank account: its old rows say nothing about that one.
      await pool.query('delete from account_identities where budget_id = $1', [b.budgetId]);
      await pool.query("update accounts set external_account_id = 'new-up' where id = $1", [accountId]);
      await sync();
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

  describe('sides of a payment', () => {
    it('that nothing could be read of are no party: the one from a file stays', async () => {
      identity = FULL;
      const odd = (value: string) => txn('odd', { paymentData: { receiver: { documentNumber: { value } } } });
      upstream = [odd('SEM15')];
      await sync();
      const id = await idOf('odd');
      expect(await party(id)).toBeUndefined();
      await pool.query("insert into transaction_other_parties (transaction_id, budget_id, direction, name) values ($1, $2, 'receiver', 'From a file')", [id, b.budgetId]);
      for (const next of [odd('SEM16'), txn('odd', {})]) {
        upstream = [next];
        expect(await sync()).toMatchObject({ failed: 0 });
        expect((await party(id))?.name).toBe('From a file');
      }
    });

    it('decide the other party of rows stored before the holder was known', async () => {
      const paymentData = { payer: OWNER, receiver: SHOP };
      upstream = [txn('a', { paymentData }), txn('b', { paymentData: { payer: { ...OWNER, documentNumber: { value: '999.999.999-99' } }, receiver: SHOP } })];
      await sync();
      const id = await idOf('a');
      await pool.query('delete from transaction_other_parties where transaction_id = $1', [id]);
      await pool.query('update pluggy_transactions set own_name = null, own_document = null, own_document_type = null where transaction_id = $1', [id]);

      // The row itself is not in this pull: its stored sides are enough.
      upstream = [txn('other', {})];
      identity = FULL;
      expect(await sync()).toMatchObject({ failed: 0 });
      expect(await party(id)).toMatchObject({ direction: 'receiver', name: 'Loja X', document: '54066665000127', branch: '0001' });
      expect(await details(id)).toMatchObject({ own_document: '12345678844', own_name: 'Ana Lima' });
    });

    it('stay as stored when a later pull cannot tell them: the user named another holder', async () => {
      identity = FULL;
      upstream = [txn('a', { paymentData: { payer: OWNER, receiver: SHOP } })];
      await sync();
      const id = await idOf('a');
      const before = await party(id);
      expect(before).toMatchObject({ direction: 'receiver', name: 'Loja X' });
      await pool.query("update account_identities set document = '99999999999', document_source = 'user' where account_id = $1", [accountId]);
      expect(await sync()).toMatchObject({ duplicates: 1, failed: 0 });
      expect(await party(id)).toEqual(before);
    });

    it('stay as stored when nobody can say who holds the account: linked again while the account listing fails', async () => {
      const { linkAccount } = await import('./budget/store/accounts');
      identity = FULL;
      upstream = [txn('a', { paymentData: { receiver: SHOP } })];
      await sync();
      const id = await idOf('a');
      const before = await party(id);
      expect(before).toMatchObject({ direction: 'receiver', name: 'Loja X' });
      await linkAccount(pool, accountId, connectionId, 'new-up', 'Bank');
      identity = new Error('bank down');
      expect(await sync()).toMatchObject({ duplicates: 1, failed: 0 });
      expect(await party(id)).toEqual(before);
    });

    it('go when the bank no longer sends them, also when nobody can say who holds the account', async () => {
      const { linkAccount } = await import('./budget/store/accounts');
      const OTHER_SHOP = { name: 'Loja Y', documentNumber: { type: 'CNPJ', value: '11.222.333/0001-81' } };
      identity = FULL;
      upstream = ['none', 'replaced'].map((id) => txn(id, { paymentData: { receiver: SHOP } }));
      await sync();
      const ids = [await idOf('none'), await idOf('replaced')];
      expect(await Promise.all(ids.map(async (id) => (await party(id))?.name))).toEqual(['Loja X', 'Loja X']);
      await linkAccount(pool, accountId, connectionId, 'new-up', 'Bank');
      identity = new Error('bank down');
      upstream = [txn('none', {}), txn('replaced', { paymentData: { receiver: OTHER_SHOP } })];
      expect(await sync()).toMatchObject({ duplicates: 2, failed: 0 });
      expect(await Promise.all(ids.map(party))).toEqual([undefined, undefined]);
    });

    const holderIs = (document: string) =>
      pool.query("update account_identities set document = $2, document_type = $3, document_source = 'user' where account_id = $1", [accountId, document, document.length === 11 ? 'cpf' : 'cnpj']);
    const NOBODY = '99999999999';

    it('go when the holder cannot be told and the money now moves the other way, or the sides are swapped', async () => {
      identity = FULL;
      const paymentData = { payer: OWNER, receiver: SHOP };
      upstream = [txn('sign', { paymentData }), txn('swap', { paymentData })];
      await sync();
      const ids = [await idOf('sign'), await idOf('swap')];
      expect(await Promise.all(ids.map(async (id) => (await party(id))?.name))).toEqual(['Loja X', 'Loja X']);
      await holderIs(NOBODY);
      upstream = [txn('sign', { paymentData }, 12340), txn('swap', { paymentData: { payer: SHOP, receiver: OWNER } })];
      expect(await sync()).toMatchObject({ failed: 0 });
      expect(await Promise.all(ids.map(party))).toEqual([undefined, undefined]);
    });

    it('go when the stored other party turns out to be the holder', async () => {
      identity = { ...EMPTY, accountNumber: '12345-6' };
      upstream = [txn('refund', { paymentData: { payer: { ...OWNER, accountNumber: '99999-1' }, receiver: { name: 'Loja X', documentNumber: SHOP.documentNumber } } }, 12340)];
      await sync();
      const id = await idOf('refund');
      expect(await party(id)).toMatchObject({ direction: 'payer', document: '12345678844' });
      await holderIs('12345678844');
      expect(await sync()).toMatchObject({ duplicates: 1, failed: 0 });
      expect(await party(id)).toBeUndefined();
    });

    it('stay on a transfer between the person\'s own accounts, where both sides carry their document, when only the number or the bank saved for the account is wrong', async () => {
      identity = FULL;
      const MINE = { ...OWNER, routingNumber: '260', branchNumber: '1', accountNumber: '555-1' };
      const MINE_TOO = { ...OWNER, routingNumber: '341', branchNumber: '7', accountNumber: '10946-6' };
      upstream = [txn('out', { paymentData: { payer: MINE, receiver: MINE_TOO } }), txn('in', { paymentData: { payer: MINE_TOO, receiver: MINE } }, 12340)];
      await sync();
      const ids = [await idOf('out'), await idOf('in')];
      const before = await Promise.all(ids.map(party));
      expect(before).toMatchObject([
        { direction: 'receiver', document: '12345678844', account_number: '10946-6' },
        { direction: 'payer', document: '12345678844', account_number: '10946-6' },
      ]);
      for (const [column, wrong, right] of [['account_number', '777-7', '555-1'], ['bank_code', '001', '260']]) {
        const save = (value: string) => pool.query(`update account_identities set ${column} = $2, ${column === 'bank_code' ? "ispb = null, bank_source" : 'account_number_source'} = 'user' where account_id = $1`, [accountId, value]);
        for (const value of [wrong, right]) {
          await save(value);
          expect(await sync()).toMatchObject({ duplicates: 2, failed: 0 });
          expect(await Promise.all(ids.map(party))).toEqual(before);
        }
      }
    });

    it('from a file stay, also when the bank starts sending sides that give no other party', async () => {
      identity = FULL;
      upstream = [txn('undecided', {}), txn('none', {})];
      await sync();
      const ids = [await idOf('undecided'), await idOf('none')];
      for (const id of ids) await pool.query("insert into transaction_other_parties (transaction_id, budget_id, direction, name) values ($1, $2, 'receiver', 'From a file')", [id, b.budgetId]);
      upstream = [txn('undecided', { paymentData: { payer: { documentNumber: { value: '111.111.111-11' } }, receiver: SHOP } }), txn('none', { paymentData: { payer: OWNER } })];
      for (let run = 0; run < 2; run++) {
        expect(await sync()).toMatchObject({ failed: 0 });
        expect(await Promise.all(ids.map(async (id) => (await party(id))?.name))).toEqual(['From a file', 'From a file']);
      }
    });

    it('kept without a decision are decided when a later pull has the row, not before', async () => {
      identity = FULL;
      const row = txn('a', { paymentData: { payer: OWNER, receiver: { name: SHOP.name, documentNumber: SHOP.documentNumber } } });
      upstream = [txn('b', {})];
      await sync();
      await holderIs('54066665000127');
      upstream = [row, txn('b', {})];
      await sync();
      const id = await idOf('a');
      expect(await party(id)).toMatchObject({ direction: 'payer', name: 'Ana Lima' });
      await holderIs(NOBODY);
      await sync();
      expect(await party(id)).toMatchObject({ name: 'Ana Lima' });
      await holderIs('12345678844');
      upstream = [];
      await sync();
      expect(await party(id)).toMatchObject({ name: 'Ana Lima' });
      upstream = [row, txn('b', {})];
      await sync();
      expect(await party(id)).toMatchObject({ direction: 'receiver', name: 'Loja X' });
    });

    it('of a row moved to another account stay when nobody can say who holds its bank account, and go when the money moves the other way (budget-qsou)', async () => {
      const elsewhere = await newAccount(b.budgetId, 'Elsewhere');
      const paymentData = { payer: OWNER, receiver: SHOP };
      identity = FULL;
      upstream = [txn('moved', { paymentData }), txn('sign', { paymentData })];
      await sync();
      const ids = [await idOf('moved'), await idOf('sign')];
      const before = await Promise.all(ids.map(party));
      expect(before.map((row) => row?.name)).toEqual(['Loja X', 'Loja X']);
      await pool.query('update transactions set account_id = $1 where id = any($2)', [elsewhere, ids]);
      await holderIs(NOBODY);
      for (let run = 0; run < 2; run++) {
        expect(await sync()).toMatchObject({ skipped_other_account: 2, failed: 0 });
        expect(await Promise.all(ids.map(party))).toEqual(before);
      }
      upstream = [txn('moved', { paymentData }), txn('sign', { paymentData }, 12340)];
      await sync();
      expect(await Promise.all(ids.map(party))).toEqual([before[0], undefined]);
    });

    it('taken back by the bank: the other party goes, and one from a file stays', async () => {
      identity = FULL;
      upstream = [txn('a', { paymentData: { payer: OWNER, receiver: SHOP } }), txn('kept', { paymentData: { payer: OWNER, receiver: SHOP } }), txn('file', {})];
      await sync();
      const [a, kept, file] = [await idOf('a'), await idOf('kept'), await idOf('file')];
      expect(await party(a)).toMatchObject({ name: 'Loja X' });
      await pool.query("insert into transaction_other_parties (transaction_id, budget_id, direction, name) values ($1, $2, 'receiver', 'From a file')", [file, b.budgetId]);
      upstream = [txn('a', {}), upstream[1]!, txn('file', {})];
      expect(await sync()).toMatchObject({ duplicates: 3, failed: 0 });
      expect([await party(a), (await party(kept))?.name, (await party(file))?.name]).toEqual([undefined, 'Loja X', 'From a file']);
    });
  });

  it('the sync writes no JSON, on a new row, a changed one and a renamed one', async () => {
    const { setRowPayees } = await import('./budget');
    upstream = [txn('a', { category: 'Transfers', paymentData: { payer: OWNER, receiver: SHOP } }), txn('b', {})];
    await sync();
    await setRowPayees(pool, b.budgetId, [{ id: await idOf('b'), payeeId: await newPayee(b.budgetId, 'Loja') }]);
    upstream = [txn('a', { category: 'Shopping' }, -20000), txn('b', {})];
    expect(await sync()).toMatchObject({ updated: 1, duplicates: 1, failed: 0 });
    expect(await storedJson(b.budgetId)).toEqual({ rows: 2, json: 0 });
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
