/**
 * Account identity (budget-jdwc): the user's edit and its source, and the
 * identity (and note) in export, restore and fresh start.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';

import { contracts } from '@shared/contracts/budget';
import { newId } from '@shared/id';
import { pool, withTransaction } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import { makeOpCaller } from '../../core/test-op';
import { httpOnError } from '../../core/validate';
import type { IdentityUser } from '../../user';
import budget, { ledger } from '..';
import { identityFromBackup, saveIdentityByUser } from '../domain/account-identity';

const user: IdentityUser = { id: newId(), email: 'identity@accountidentity.test', googleSub: null, role: 'user', status: 'active' };
const B = newId();
const R = newId();

const app = new Hono();
app.onError(httpOnError);
app.use('*', (c, next) => {
  c.set('user', user);
  return next();
});
app.route('/', budget);
const op = makeOpCaller(app, contracts);

const EMPTY = {
  document: null, document_type: null, document_source: null,
  bank_code: null, ispb: null, bank_source: null,
  branch: null, branch_source: null,
  account_number: null, account_number_source: null,
  holder_name: null, holder_name_source: null,
};
const FROM_BANK = {
  document: '********909', document_type: 'cpf', document_source: 'bank',
  bank_code: '237', ispb: '60746948', bank_source: 'bank',
  branch: '0001', branch_source: 'bank',
  account_number: '10946-6', account_number_source: 'bank',
  holder_name: 'ANA SOUZA', holder_name_source: 'bank',
};

async function cleanup() {
  await pool.query('DELETE FROM public.budgets WHERE owner_user_id = $1', [user.id]);
  await pool.query(`DELETE FROM public.users WHERE email LIKE '%@accountidentity.test'`);
}

async function createAccount(name: string): Promise<string> {
  const res = await op('budget_accounts_create', { budget_id: B, name, type: 'checking' });
  expect(res.status).toBe(201);
  return res.json.id;
}
async function seedBankIdentity(accountId: string) {
  await pool.query(
    `INSERT INTO account_identities (account_id, budget_id, ${Object.keys(FROM_BANK).join(', ')})
     VALUES ($1, $2, ${Object.keys(FROM_BANK).map((_, i) => `$${i + 3}`).join(', ')})`,
    [accountId, B, ...Object.values(FROM_BANK)],
  );
}
const get = async (id: string, budgetId = B) => (await op('budget_account_identity_get', { id, budget_id: budgetId })).json;
const set = (id: string, edit: Record<string, unknown>) => op('budget_account_identity_set', { id, budget_id: B, ...edit });

beforeAll(async () => {
  if (!dbReady) return;
  await cleanup();
  await pool.query(`INSERT INTO public.users (id, email, role) VALUES ($1, $2, 'user')`, [user.id, user.email]);
  await pool.query(`INSERT INTO budgets (id, name, owner_user_id) VALUES ($1, 'identity', $2), ($3, 'identity-restore', $2)`, [B, user.id, R]);
  await pool.query(`INSERT INTO budget_members (budget_id, user_id) VALUES ($1, $2), ($3, $2)`, [B, user.id, R]);
});
afterAll(async () => {
  if (dbReady) await cleanup();
});

describe.skipIf(!dbReady)('account identity', () => {
  test('typed by hand: punctuation accepted, every field sent becomes the user\'s, the ISPB follows the bank code', async () => {
    const id = await createAccount('Typed');
    expect(await get(id)).toEqual(EMPTY);
    const res = await set(id, { document: '12.345.678/0001-95', bank_code: '341', branch: '1234-5', account_number: '0010946-6', holder_name: ' Acme  Ltda ' });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      document: '12345678000195', document_type: 'cnpj', document_source: 'user',
      bank_code: '341', ispb: '60701190', bank_source: 'user',
      branch: '1234', branch_source: 'user',
      account_number: '10946-6', account_number_source: 'user',
      holder_name: 'Acme Ltda', holder_name_source: 'user',
    });
    expect(await get(id)).toEqual(res.json);
  });

  test('a correction and a removal touch only their field; a new bank drops the old ISPB', async () => {
    const id = await createAccount('Connected');
    await seedBankIdentity(id);
    expect(await get(id)).toEqual(FROM_BANK);
    // 999 is not a listed bank: no ISPB, and above all not Bradesco's.
    const res = await set(id, { bank_code: '999', branch: null, account_number: '  ' });
    expect(res.json).toEqual({
      ...FROM_BANK,
      bank_code: '999', ispb: null, bank_source: 'user',
      branch: null, branch_source: 'user',
      account_number: null, account_number_source: 'user',
    });
  });

  test('reports only the fields whose value changed; repeating the stored value leaves it the bank\'s', async () => {
    const id = await createAccount('Changed');
    await seedBankIdentity(id);
    const save = (edit: Parameters<typeof saveIdentityByUser>[3]) => withTransaction(pool, (client) => saveIdentityByUser(client, B, id, edit));
    expect(await save({ branch: '0001', holderName: 'Ana Souza' })).toEqual(['holderName']);
    expect((await get(id)).branch_source).toBe('bank');
    expect(await save({ branch: '0001', holderName: 'Ana Souza' })).toEqual([]);
    expect(await save({})).toEqual([]);
  });

  test('an unreadable value is a 400 and nothing is saved, the good fields included', async () => {
    const id = await createAccount('Unreadable');
    const res = await set(id, { holder_name: 'Ana', document: '123' });
    expect(res.status).toBe(400);
    expect(res.json.code).toBe('account_identity_unreadable');
    expect(await get(id)).toEqual(EMPTY);
  });

  test('a closed account can be read, not changed; a deleted one is gone', async () => {
    const id = await createAccount('Closed');
    await op('budget_accounts_update', { id, budget_id: B, closed: true });
    expect((await set(id, { holder_name: 'Ana' })).json.code).toBe('account_closed_edit');
    expect(await get(id)).toEqual(EMPTY);
    await op('budget_accounts_delete', { id, budget_id: B });
    expect((await op('budget_account_identity_get', { id, budget_id: B })).status).toBe(404);
  });

  test('saving while a sync writes: waits for it, never a deadlock; a sync that takes too long is a 409', async () => {
    const id = await createAccount('Syncing');
    const bank = { document: '********909', documentType: 'cpf', bankCode: '237', ispb: '60746948', branch: '0002', accountNumber: '10946-6', holderName: 'ANA SOUZA' } as const;
    /** The sync's own calls in its order (connections/sync.ts), with the save sent between its identity and balance writes. */
    const during = async (holdMs: number) => {
      const sync = await pool.connect();
      try {
        await sync.query('BEGIN');
        await ledger.lockBudgetImportWrites(sync, [B], 'shared');
        await ledger.saveBankAccountIdentity(sync, B, id, bank);
        const saving = set(id, { holder_name: `Ana ${holdMs}` });
        await Bun.sleep(holdMs);
        await ledger.applyBalanceDeltas(sync, B, [{ account_id: id, cleared_delta: 1000, uncleared_delta: 0 }]);
        // Past the lock timeout the save has answered; before it, the save is still waiting for this commit.
        const early = holdMs > 5_000 ? await saving : null;
        await sync.query('COMMIT');
        return early ?? (await saving);
      } finally {
        sync.release();
      }
    };
    expect((await during(300)).json).toMatchObject({ holder_name: 'Ana 300', holder_name_source: 'user', branch: '0002', branch_source: 'bank' });
    const late = await during(5_500);
    expect(late.status).toBe(409);
    expect(late.json.code).toBe('bank_sync_running');
    expect((await get(id)).holder_name).toBe('Ana 300');
  }, 20_000);

  test('a mistyped CPF or CNPJ is refused; a masked one cannot be checked and is accepted', async () => {
    const id = await createAccount('Digits');
    for (const document of ['123.456.789-00', '111.111.111-11', '12.345.678/0001-96']) {
      const res = await set(id, { document });
      expect(res.status, document).toBe(400);
      expect(res.json.code).toBe('document_check_digits');
    }
    expect(await get(id)).toEqual(EMPTY);
    expect((await set(id, { document: '***.456.789-**' })).status).toBe(200);
  });

  test('a field handed back to the bank is filled by the next sync, the other user fields stay', async () => {
    const id = await createAccount('Handed back');
    await seedBankIdentity(id);
    await set(id, { document: '***.***.**9-08', branch: null, bank_code: '341', holder_name: 'Ana' });
    const back = await set(id, { use_bank: ['document', 'branch', 'bank_code'] });
    expect(back.status).toBe(200);
    expect(back.json).toMatchObject({
      document: null, document_type: null, document_source: null, branch: null, branch_source: null,
      bank_code: null, ispb: null, bank_source: null, holder_name: 'Ana', holder_name_source: 'user',
    });
    const bank = { document: '12345678909', documentType: 'cpf', bankCode: '237', ispb: '60746948', branch: '0001', accountNumber: '10946-6', holderName: 'ANA SOUZA' } as const;
    await ledger.saveBankAccountIdentity(pool, B, id, bank);
    expect(await get(id)).toEqual({ ...FROM_BANK, document: '12345678909', holder_name: 'Ana', holder_name_source: 'user' });
    // A value that already is the bank's stays: there is nothing to hand back.
    expect((await set(id, { use_bank: ['document'] })).json.document).toBe('12345678909');
    expect((await set(id, { use_bank: ['document'], document: null })).status).toBe(400);
  });

  test('the accounts list never carries a document number', async () => {
    const text = JSON.stringify((await op('budget_accounts_list', { budget_id: B })).json);
    expect(text).toContain('Typed');
    expect(text).not.toContain('12345678000195');
    expect(text).not.toContain('document');
  });

  test('export then restore, and fresh start, keep the note and every value with its source', async () => {
    const id = await createAccount('Noted');
    await op('budget_accounts_update', { id, budget_id: B, note: 'shared with Ana' });
    const byName = async (budgetId: string) => {
      const rows = (await op('budget_accounts_list', { budget_id: budgetId })).json as { id: string; name: string; note: string | null }[];
      return Object.fromEntries(await Promise.all(rows.map(async (a) => [a.name, { note: a.note, identity: await get(a.id, budgetId) }])));
    };
    const before = await byName(B);
    expect(before.Noted).toEqual({ note: 'shared with Ana', identity: EMPTY });
    expect(before.Connected.identity.branch_source).toBe('user');

    const exported = await op('budget_export', { budget_id: B });
    expect((await op('budget_restore', { budget_id: R, ...exported.json })).status).toBe(201);
    expect(await byName(R)).toEqual(before);

    const fresh = await op('budget_fresh_start', { budget_id: R });
    expect(await byName(fresh.json.created.id)).toEqual(before);
  });

  test('a backup with an unreadable identity is refused; one without the keys restores', async () => {
    const payload = (account: Record<string, unknown>) => ({
      budget_id: B, format_version: 2, groups: [], categories: [], transactions: [], assignments: [], accounts: [{ name: 'Acc', ...account }],
    });
    const bad = await op('budget_restore', payload({ identity: { ...FROM_BANK, document: '123' } }));
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe('invalid_backup');
    expect((await op('budget_restore', payload({}))).status).toBe(201);
  });

  test('fresh start leaves the identity of a deleted account behind', async () => {
    await seedBankIdentity(await createAccount('Kept'));
    const id = await createAccount('Gone');
    await seedBankIdentity(id);
    await op('budget_accounts_update', { id, budget_id: B, closed: true });
    await op('budget_accounts_delete', { id, budget_id: B });
    const fresh = await op('budget_fresh_start', { budget_id: B });
    const { rows } = await pool.query(
      `SELECT a.name, a.deleted FROM account_identities i JOIN accounts a ON a.id = i.account_id WHERE i.budget_id = $1`,
      [fresh.json.created.id],
    );
    expect(rows).toEqual([{ name: 'Kept', deleted: false }]);
  });
});

test('identityFromBackup: a value needs a source, and a removed value stays the user\'s', () => {
  const { document_type: _, ...backup } = { ...FROM_BANK, document_source: 'bank', bank_source: 'bank', branch_source: 'bank', account_number_source: 'bank', holder_name_source: 'bank' } as const;
  expect(identityFromBackup(backup)).toEqual({ ...backup, document_type: 'cpf' });
  expect(identityFromBackup({ ...backup, branch: null, branch_source: 'user' })?.branch_source).toBe('user');
  expect(identityFromBackup({ ...backup, branch: null })).toBeUndefined();
  expect(identityFromBackup({ ...backup, branch_source: null })).toBeUndefined();
  expect(identityFromBackup({ ...backup, bank_code: null })?.ispb).toBe('60746948');
  expect(identityFromBackup({ ...backup, ispb: 'x' })).toBeUndefined();
});
