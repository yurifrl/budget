/**
 * Every reader that moved from the bank JSON to columns (budget-m3bj) against what the JSON says of the same rows. The "JSON
 * says" side is the reader as it was.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { bankRecordSchema, type BankRecord } from '@shared/contracts/budget/bank-record';
import { installmentMeta, readInstallmentMeta } from '@shared/domain/installments';
import { listPendingCommitRows } from './budget/store/accounts';
import { listBankRecords } from './budget/store/bank-fields';
import { payeeAnswerCategoriesForRows } from './budget/store/category-rules';
import { listApplyRows } from './budget/store/rename-apply';
import { TRANSACTION_COLUMNS } from './budget/store/transactions';
import { getTransferRows, listTransferCandidates } from './budget/store/transfers';
import { cleanupFixtures, newAccount, newBudget, newPayee, newSuggestion, newTransaction, type BudgetFixture } from './categorize/testing';
import { listQueue } from './categorize/queue-store';
import { runCandidates } from './categorize/run-store';
import { listSuggestions } from './categorize/store';
import { listImportHints, listInstallmentSources, postedInstallmentDescriptions } from './connections/ledger-reads';
import { recordBackfill } from './connections/backfill-record';
import { fullPluggyObject } from './connections/testing';
import { pool } from './core/db';

let dbReady = true;
try {
  await pool.query('select 1');
} catch {
  dbReady = false;
}

type Json = Record<string, any>;
const card = (over: Json, status = 'POSTED', description = 'ACADEMIA 02/12'): Json => ({ description, status, date: '2026-11-03T03:00:00.000Z', creditCardMetadata: over });

/** What banks send, and what they should not: amount in milliunits and the object. */
const ROWS: Record<string, { amount: number; raw: Json | null }> = {
  full: { amount: -45_600, raw: fullPluggyObject() },
  'full, money in': { amount: 45_600, raw: fullPluggyObject({ operationType: 'refund' }) },
  'same person': { amount: -100_000, raw: { description: 'PIX', category: 'Same person transfer', operationType: 'PIX', date: '2026-11-03T12:00:00-03:00' } },
  'card bill': { amount: -200_000, raw: { description: 'PAGTO', category: 'Credit card payment' } },
  'card bill by operation': { amount: -210_000, raw: { description: 'PAGTO', operationType: 'pagamento_fatura_x', date: '2026-11-03' } },
  'other spelling': { amount: -1_000, raw: card({ instalmentNumber: 2, totalInstalments: 12, purchaseDate: '2026-10-01' }) },
  'numbers as text': { amount: -2_000, raw: card({ installmentNumber: '2', totalInstallments: '12', purchaseDate: '2026-10-01T03:00:00.000Z' }) },
  'pending installment': { amount: -3_000, raw: card({ installmentNumber: 3, totalInstallments: 12, purchaseDate: '2026-10-01' }, 'PENDING') },
  'billed by its bill': { amount: -3_500, raw: { ...card({ installmentNumber: 3, totalInstallments: 12, billId: 'b' }), status: null } },
  'one of one': { amount: -4_000, raw: card({ installmentNumber: 1, totalInstallments: 1 }) },
  'beyond the last': { amount: -4_500, raw: card({ installmentNumber: 7, totalInstallments: 6 }) },
  'half an installment': { amount: -5_000, raw: card({ installmentNumber: 1.5, totalInstallments: 6 }) },
  'an empty card object': { amount: -5_500, raw: card({}) },
  'nothing but blanks': { amount: -6_000, raw: { description: '  ', descriptionRaw: ' ', category: '', operationType: '  ', merchant: { name: ' ' }, paymentData: { payer: {}, receiver: null } } },
  'wrong types': { amount: -7_000, raw: { description: 'X', descriptionRaw: { a: 1 }, merchant: 'shop', paymentData: [], creditCardMetadata: 'no', status: null } },
  'spaces around': { amount: -8_000, raw: { description: 'Y', descriptionRaw: '\u00a0 PADARIA \n', merchant: { name: ' Padaria\t', businessName: ' P LTDA ' }, paymentData: { receiver: { name: '  Ze  da Silva ' } } } },
  'never sent': { amount: -9_000, raw: null },
};

/** The bank facts as they were read from the JSON (categorize/store.ts before budget-m3bj). */
function factsFromJson(raw: Json | null, amount: number): Json | null {
  if (!raw) return null;
  const rec = (v: unknown): Json | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : null);
  const text = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
  const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : undefined);
  const [merchant, payment, meta] = [rec(raw.merchant), rec(raw.paymentData), rec(raw.creditCardMetadata)];
  const facts: Json = {
    description_raw: text(raw.descriptionRaw),
    category: text(raw.category),
    category_id: text(raw.categoryId),
    operation_type: text(raw.operationType),
    status: text(raw.status),
    type: text(raw.type),
    merchant: merchant && { name: text(merchant.name), legal_name: text(merchant.businessName), cnpj: text(merchant.cnpj), category: text(merchant.category), cnae: text(merchant.cnae) },
    payment: payment && { method: text(payment.paymentMethod), reason: text(payment.reason), counterparty_name: text(rec(amount < 0 ? payment.receiver : payment.payer)?.name) },
    card: meta && { installment_number: int(meta.installmentNumber), total_installments: int(meta.totalInstallments), payee_mcc: int(meta.payeeMCC), purchase_date: text(meta.purchaseDate)?.slice(0, 10) },
  };
  for (const [key, value] of Object.entries(facts)) if (value == null || (typeof value === 'object' && Object.values(value).every((v) => v === undefined))) delete facts[key];
  return Object.keys(facts).length > 0 ? JSON.parse(JSON.stringify(facts)) : null;
}
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));

describe.skipIf(!dbReady)('columns say what the JSON says', () => {
  let b: BudgetFixture;
  let payee: string;
  const ids = new Map<string, string>();
  const names = Object.keys(ROWS);
  const all = () => [...ids.values()];
  const nameOf = (id: string) => [...ids].find(([, v]) => v === id)![0];
  /** What the bank JSON itself says, read back from Postgres so jsonb has had its way with it. */
  const json = new Map<string, Json | null>();

  beforeAll(async () => {
    b = await newBudget('json-readers');
    // The backfill is through with it: no reader may fall back to the JSON (bank-identity-fill.test.ts has the time before).
    await recordBackfill(pool, b.budgetId);
    payee = await newPayee(b.budgetId, 'Shop', { defaultCategoryId: b.food });
    for (const [name, { amount, raw }] of Object.entries(ROWS)) {
      const id = await newTransaction({ budgetId: b.budgetId, accountId: b.accountId, date: '2026-11-03', amount, payeeId: payee, importPayeeName: 'IMPORTED', rawPayload: raw });
      ids.set(name, id);
      await pool.query(`update transactions set cleared = 'uncleared', import_id = 'pluggy:' || id where id = $1`, [id]);
    }
    const { rows } = await pool.query<{ id: string; raw: Json | null }>('select transaction_id as id, raw_payload as raw from connection_transactions where transaction_id = any($1)', [all()]);
    for (const name of names) json.set(name, rows.find((r) => r.id === ids.get(name))?.raw ?? null);
  });
  afterAll(cleanupFixtures);

  const isoOf = (raw: Json | null) => (typeof raw?.date === 'string' ? new Date(raw.date).toISOString() : null);
  const textOf = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value : null);

  test('the transfer hints, in both readers', async () => {
    const hints = await listImportHints(pool, all());
    const rows = await getTransferRows(pool, b.budgetId, all());
    for (const name of names) {
      const id = ids.get(name)!;
      const raw = json.get(name) ?? null;
      const expected = { category: textOf(raw?.category), operationType: textOf(raw?.operationType), bankTime: isoOf(raw) };
      if (raw) expect({ name, ...hints.get(id) }).toMatchObject({ name, ...expected });
      else expect(hints.has(id)).toBe(false);
      const row = rows.find((r) => r.id === id)!;
      expect([name, row.hint_present, row.hint_category, row.hint_operation_type, row.hint_bank_time]).toEqual([
        name, raw !== null, expected.category, expected.operationType, expected.bankTime,
      ]);
    }
  });

  test('the rows the matcher looks at because of what the bank says', async () => {
    const byJson = await pool.query<{ id: string }>(
      `select transaction_id as id from connection_transactions where budget_id = $1
         and (coalesce(raw_payload->>'category', '') ~* '(same person transfer|credit card payment)'
              or upper(coalesce(raw_payload->>'operationType', '')) like '%PAGAMENTO_FATURA%')`,
      [b.budgetId],
    );
    const expected = byJson.rows.map((r) => nameOf(r.id)).sort();
    expect(expected).toEqual(['card bill', 'card bill by operation', 'same person']);
    const found = (await listTransferCandidates(pool, b.budgetId)).map((r) => nameOf(r.id));
    // The money-in row is a possible other leg of a plain amount, whatever the bank says.
    expect(found.filter((name) => !name.startsWith('full')).sort()).toEqual(expected);
  });

  test('installments: the rows of the projection, and the billed copy the sync looks for', async () => {
    const sources = await listInstallmentSources(pool, b.budgetId);
    for (const name of names) {
      const source = sources.find((s) => s.id === ids.get(name));
      expect([name, source ? installmentMeta(source.installment) : null]).toEqual([name, readInstallmentMeta(json.get(name))]);
      if (source) expect(source.description).toBe(json.get(name)!.description);
    }
    for (const wanted of [{ number: 2, total: 12, purchaseDate: '2026-10-01' }, { number: 3, total: 12, purchaseDate: '2026-10-01' }, { number: 3, total: 12, purchaseDate: null }, { number: 2, total: 6, purchaseDate: '2026-10-03' }]) {
      const expected = names.flatMap((name) => {
        const meta = readInstallmentMeta(json.get(name));
        // The reader asks for the status itself: a row billed only by its bill id was not one before either.
        const posted = String(json.get(name)?.status).toUpperCase() === 'POSTED';
        return posted && meta?.number === wanted.number && meta.total === wanted.total && meta.purchaseDate === wanted.purchaseDate ? [json.get(name)!.description] : [];
      });
      expect((await postedInstallmentDescriptions(pool, b.accountId, wanted)).sort()).toEqual(expected.sort());
    }
  });

  test('what is committed of a pending row', async () => {
    const rows = await listPendingCommitRows(pool, b.budgetId, [b.accountId]);
    expect(rows).toHaveLength(names.length);
    const sig = (amount: number, fromBank: boolean, meta: unknown) => JSON.stringify([amount, fromBank, meta]);
    expect(rows.map((r) => sig(Number(r.amount), r.from_bank, r.installment && installmentMeta(r.installment))).sort()).toEqual(
      names.map((name) => sig(ROWS[name]!.amount, json.get(name) != null, readInstallmentMeta(json.get(name)))).sort(),
    );
  });

  test('a refund takes the category answer of its payee', async () => {
    const taken = (await payeeAnswerCategoriesForRows(pool, b.budgetId, all())).map((r) => nameOf(r.transaction_id));
    expect(taken).toContain('full, money in');
    await pool.query(`update pluggy_transactions set operation_type = 'PIX' where transaction_id = $1`, [ids.get('full, money in')]);
    const without = (await payeeAnswerCategoriesForRows(pool, b.budgetId, all())).map((r) => nameOf(r.transaction_id));
    await pool.query(`update pluggy_transactions set operation_type = 'refund' where transaction_id = $1`, [ids.get('full, money in')]);
    expect(taken.filter((name) => !without.includes(name))).toEqual(['full, money in']);
  });

  test('the Categorize page, its suggestions and the text a run sends', async () => {
    for (const id of all()) await newSuggestion({ transactionId: id, budgetId: b.budgetId, categoryId: b.food, confidence: 0.9 });
    const { rows } = await listSuggestions(pool, b.budgetId, { minConfidence: 0, limit: 100, offset: 0 });
    expect(rows).toHaveLength(names.length);
    for (const row of rows) {
      const name = nameOf(row.transaction_id);
      const expected = factsFromJson(json.get(name) ?? null, row.amount_milliunits);
      // A gap of the old reader: it did not know the other spelling, nor numbers sent as text, which the installments always did.
      if (name === 'other spelling' || name === 'numbers as text') expected!.card = { ...expected!.card, installment_number: 2, total_installments: 12 };
      // Half an installment is no number of one: it was shown as the first.
      if (name === 'half an installment') delete expected!.card.installment_number;
      expect([name, plain(row.bank)]).toEqual([name, expected]);
    }
    const queue = await listQueue(pool, b.budgetId, { limit: 100, offset: 0 });
    let seen = 0;
    for (const row of queue.rows) {
      const name = nameOf(row.transaction_id);
      const facts = factsFromJson(json.get(name) ?? null, ROWS[name]!.amount);
      const panel = {
        name: facts?.merchant?.name ?? null,
        legal_name: facts?.merchant?.legal_name ?? null,
        cnpj: facts?.merchant?.cnpj ?? null,
        business_category: facts?.merchant?.category ?? null,
        operation_type: facts?.operation_type ?? null,
        counterparty_name: facts?.payment?.counterparty_name ?? null,
      };
      expect([name, row.raw_bank_description, plain(row.merchant)]).toEqual([name, facts?.description_raw ?? null, Object.values(panel).some((v) => v !== null) ? panel : null]);
      seen += 1;
    }
    expect(seen).toBeGreaterThan(8);
    await pool.query('delete from category_suggestions where budget_id = $1', [b.budgetId]);
    const run = await runCandidates(pool, b.budgetId, [], 3, 'run-x', 100, []);
    expect(run.length).toBeGreaterThan(8);
    for (const row of run) {
      const name = nameOf(row.transaction_id);
      expect([name, row.raw_bank_description]).toEqual([name, factsFromJson(json.get(name) ?? null, ROWS[name]!.amount)?.description_raw ?? null]);
    }
  });

  test('what a past row was synced as, for a renaming rule', async () => {
    const id = ids.get('spaces around')!;
    const payload = { date: '2026-11-03', amount: -8000, memo: 'm', payee: 'Shop' };
    await pool.query(
      `update connection_transactions set last_synced_payload = $2::jsonb, synced_date = '2026-11-03', synced_amount = -8000, synced_memo = 'm', synced_payee_name = 'Shop' where transaction_id = $1`,
      [id, JSON.stringify(payload)],
    );
    const rows = await listApplyRows(pool, b.budgetId, { match_type: 'is', condition: 'Y' });
    expect(rows.find((r) => r.id === id)?.shadow_synced).toEqual(payload);
    expect(rows.find((r) => r.id === ids.get('never sent'))?.shadow_synced ?? null).toBeNull();
  });

  test('the stored record holds every value of a full object', async () => {
    const records = await listBankRecords(pool, b.budgetId, all());
    for (const [, record] of records) expect(bankRecordSchema.strict().parse(record)).toEqual(record);
    const record = records.get(ids.get('full')!)!;
    const leaves = (value: unknown): string[] =>
      typeof value === 'object' && value !== null ? Object.values(value).flatMap(leaves) : value == null ? [] : [String(value)];
    const stored = new Set(leaves(record));
    // Money is stored in milliunits and documents without punctuation, days as days; the rest is as sent.
    const asStored = (value: string) => [value, String(Math.round(Number(value) * 1000)), value.replace(/[./-]/g, '')];
    const { id: _id, amount: _amount, ...sent } = json.get('full')!;
    const missing = leaves(sent).filter((value) => !['CPF', 'CNPJ'].includes(value) && !asStored(value).some((form) => stored.has(form)) && !stored.has(value.replace('.000Z', '+00:00')) && !stored.has(value.replace('Z', '+00:00')));
    expect(missing).toEqual([]);
    expect(record.payer).toMatchObject({ name: 'ANA  LIMA', document: '12345678844', document_type: 'cpf', bank_code: '260' });
    expect(record.receiver).toMatchObject({ name: 'Loja X', document_type: 'cnpj' });
    expect(records.get(ids.get('never sent')!)).toMatchObject({ bank: null, card: null, payer: null, receiver: null, file: null });
  });

  test('the record and the register name every column there is', async () => {
    const columns = async (table: string) => (await pool.query<{ name: string }>(`select column_name as name from information_schema.columns where table_schema = 'public' and table_name = $1`, [table])).rows.map((r) => r.name);
    const keys = (part: keyof BankRecord) => Object.keys((bankRecordSchema.shape[part] as unknown as { unwrap(): { shape: object } }).unwrap().shape).sort();
    const without = (list: string[], ...gone: string[]) => list.filter((name) => !['transaction_id', 'budget_id', ...gone].includes(name)).sort();
    expect(keys('bank')).toEqual(without((await columns('pluggy_transactions')).filter((name) => !name.startsWith('own_')), 'pluggy_former_account_id'));
    expect(keys('card')).toEqual(without(await columns('pluggy_card_transactions')));
    expect(keys('payer')).toEqual(without(await columns('pluggy_transaction_parties'), 'role'));
    expect(keys('file')).toEqual(without(await columns('statement_rows')));
    expect(keys('other_party')).toEqual(without(await columns('transaction_other_parties'), 'created_at', 'updated_at'));
    expect([...TRANSACTION_COLUMNS].sort()).toEqual((await columns('transactions')).filter((name) => name !== 'metadata').sort() as never);
  });

  test('another budget never reads the record', async () => {
    const other = await newBudget('json-readers-other');
    await newAccount(other.budgetId, 'Other');
    expect((await listBankRecords(pool, other.budgetId, all())).size).toBe(0);
  });
});
