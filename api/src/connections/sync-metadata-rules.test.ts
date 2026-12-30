/**
 * Field rules on bank sync (budget-xbap): a rule is matched on what the bank says about the other party, read from the provider's
 * transaction as its typed columns will store it, also on the first rows of an account; a field rule that holds beats every text
 * rule. Two Pluggy rows of one text: the company's CNPJ as payer decides. An old `metadata` rule that was not converted still
 * reads the provider's object.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { pool } from '../core/db';
import { convertMetadataRules } from '../budget';
import { dbReady } from '../core/test-gate';
import * as store from './store';
import { syncConnectionTransactions } from './sync';
import type { AggregatedTransaction, BankAggregator } from './types';
import { conversionReasons, type ConversionReason } from '@shared/domain/metadata-rule-conversion';
import { newId } from '@shared/id';

const PROVIDER = 'pluggy';
const userId = newId();
const budgetId = newId();
const accountId = newId();
const EXTERNAL_ACCOUNT = 'up-acc-metadata-1';
const EXTERNAL_ITEM = 'up-item-metadata-1';
const today = () => new Date().toISOString().slice(0, 10);

let upstream: AggregatedTransaction[] = [];
const OWN_CPF = '397.004.978-44';
const aggregator = {
  environment: 'production',
  createConnectToken: async () => ({ token: 't', clientId: 'c', widgetUrl: 'https://widget.example' }),
  listExternalAccounts: async () => [],
  listAccountIdentities: async () => [
    {
      externalId: EXTERNAL_ACCOUNT,
      identity: { document: '39700497844', documentType: 'cpf', bankCode: '260', ispb: '18236120', branch: '0001', accountNumber: '555-1', holderName: null },
    },
  ],
  fetchInstitution: async () => null,
  getItemState: async () => ({ status: 'connected' as const, lastUpdatedAt: null }),
  listTransactions: async () => ({ transactions: upstream.map((t) => ({ ...t })), hasMore: false }),
  deleteConnection: async () => {},
  mapWebhookDelivery: () => null,
  mapStatus: () => 'connected' as const,
  verifyWebhookHeaders: () => false,
} as unknown as BankAggregator;

const TEXT = 'Transferência Recebida|YURI FREIRE LIMA';
const CNPJ = '54.066.665/0001-27';
/** A Pluggy transaction: a PIX received, with the payer's document number in paymentData. */
const pluggy = (externalId: string, payerDocument: string, amount = 200_000): AggregatedTransaction => ({
  externalId,
  externalAccountId: EXTERNAL_ACCOUNT,
  description: TEXT,
  amount,
  date: today(),
  currencyCode: 'BRL',
  cleared: true,
  raw: {
    id: externalId,
    accountId: EXTERNAL_ACCOUNT,
    description: TEXT,
    amount: amount / 1000,
    type: 'CREDIT',
    paymentData: {
      payer: { name: 'YURI FREIRE LIMA', documentNumber: { type: payerDocument.length > 14 ? 'CNPJ' : 'CPF', value: payerDocument } },
      receiver: { name: 'YURI FREIRE LIMA', documentNumber: { type: 'CPF', value: OWN_CPF } },
      paymentMethod: 'PIX',
    },
  },
});

let connectionId = '';
let empresaPayee = '';
let yuriPayee = '';
const sync = () => syncConnectionTransactions({ userId, connectionId, aggregator, ignoreWatermark: true });

const row = async (externalId: string) =>
  (
    await pool.query<{ payee_id: string | null; import_payee_name: string | null; metadata: unknown; payload: { payee: string } }>(
      `SELECT t.payee_id, t.import_payee_name, t.metadata, s.last_synced_payload AS payload
         FROM transactions t JOIN connection_transactions s ON s.transaction_id = t.id
        WHERE t.account_id = $1 AND t.import_id = $2 AND NOT t.deleted`,
      [accountId, `${PROVIDER}:${externalId}`],
    )
  ).rows[0]!;

async function cleanup() {
  await pool.query('DELETE FROM public.budgets WHERE id = $1', [budgetId]);
  await pool.query('DELETE FROM public.connections WHERE external_id = $1', [EXTERNAL_ITEM]);
  await pool.query('DELETE FROM public.users WHERE id = $1', [userId]);
}

beforeAll(async () => {
  if (!dbReady) return;
  await cleanup();
  await pool.query(
    `INSERT INTO public.users (id, google_sub, email, role, status) VALUES ($1, $2, 'sync-metadata@syscd.local', 'user', 'active')`,
    [userId, userId],
  );
  await pool.query('INSERT INTO public.budgets (id, name, owner_user_id) VALUES ($1, $2, $3)', [budgetId, 'sync-metadata', userId]);
  await pool.query(`INSERT INTO public.accounts (id, budget_id, name, type, account_group) VALUES ($1, $2, 'Nubank', 'checking', 'CASH')`, [
    accountId,
    budgetId,
  ]);
  const conn = await store.upsertConnection({
    userId,
    provider: PROVIDER,
    externalId: EXTERNAL_ITEM,
    clientUserId: `cu-${userId}`,
    status: 'connected',
    environment: 'production',
  });
  connectionId = conn.id;
  await pool.query('UPDATE public.accounts SET connection_id = $1, external_account_id = $2 WHERE id = $3', [connectionId, EXTERNAL_ACCOUNT, accountId]);
  const payees = await pool.query<{ id: string; name: string }>(
    `INSERT INTO payees (budget_id, name) VALUES ($1, 'Empresa'), ($1, 'Yuri') RETURNING id, name`,
    [budgetId],
  );
  empresaPayee = payees.rows.find((p) => p.name === 'Empresa')!.id;
  yuriPayee = payees.rows.find((p) => p.name === 'Yuri')!.id;
  // The text rule is the older one: a field rule still wins over it.
  await pool.query(`INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition) VALUES ($1, $2, 'contains', 'YURI')`, [budgetId, yuriPayee]);
  await pool.query(`INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition) VALUES ($1, $2, 'field', $3)`, [
    budgetId,
    empresaPayee,
    `{"document":"${CNPJ.replace(/\D/g, '')}","direction":"payer"}`,
  ]);
});

afterAll(async () => {
  if (dbReady) await cleanup();
});

describe.skipIf(!dbReady)('sync: field rules on the provider object', () => {
  test('the payer CNPJ rule beats the "contains YURI" text rule; the same text from another payer takes the text rule', async () => {
    upstream = [pluggy('m1', CNPJ), pluggy('m2', '529.982.247-25', 150_000)];
    const result = await sync();
    expect(result.added).toBe(2);
    const m1 = await row('m1');
    expect(m1).toMatchObject({ payee_id: empresaPayee, import_payee_name: TEXT, payload: { payee: 'Empresa' } });
    expect(await row('m2')).toMatchObject({ payee_id: yuriPayee, payload: { payee: 'Yuri' } });
  });

  test('a re-sync of the same rows changes nothing', async () => {
    const result = await sync();
    expect(result.added).toBe(0);
    expect(result.duplicates).toBe(2);
    expect((await row('m1')).payee_id).toBe(empresaPayee);
  });

  test('the row is in the typed tables with the party the rule was matched on', async () => {
    const stored = await pool.query(
      `SELECT o.direction, o.document FROM transaction_other_parties o JOIN connection_transactions s ON s.transaction_id = o.transaction_id
        WHERE s.budget_id = $1 AND s.external_transaction_id = 'm1'`,
      [budgetId],
    );
    expect(stored.rows).toEqual([{ direction: 'payer', document: CNPJ.replace(/\D/g, '') }]);
  });

  test('an old metadata rule that was not converted, whatever the reason, still decides new rows', async () => {
    const own = { documentNumber: { type: 'CPF', value: OWN_CPF } };
    const from = (payer: Record<string, unknown>) => ({ paymentData: { payer, receiver: own } });
    const cases: Record<ConversionReason, { condition: string; raw: Record<string, unknown>; amount?: number }> = {
      not_a_comparison: { condition: '.note | test("^legacy")', raw: { note: 'legacy a' } },
      field_not_kept: { condition: '.providerCode == "B"', raw: { providerCode: 'B' } },
      both_sides: {
        condition: '.paymentData.payer.branchNumber == "1111" and .paymentData.receiver.branchNumber == "2222"',
        raw: { paymentData: { payer: { branchNumber: '1111' }, receiver: { ...own, branchNumber: '2222' } } },
      },
      own_side: {
        condition: '.paymentData.receiver.branchNumber == "3333"',
        raw: { paymentData: { payer: { name: 'Caio' }, receiver: { ...own, branchNumber: '3333' } } },
      },
      other_party_unknown: {
        condition: '.paymentData.receiver.branchNumber == "4444"',
        raw: { paymentData: { payer: { documentNumber: { value: '529.982.247-25' } }, receiver: { name: 'Loja', branchNumber: '4444' } } },
        amount: -5_000,
      },
      value_unreadable: { condition: '.paymentData.payer.documentNumber.value == "SEM"', raw: from({ documentNumber: { value: 'SEM' } }) },
      value_hidden: { condition: '.paymentData.payer.documentNumber.value == "***.***.**7-25"', raw: from({ documentNumber: { value: '***.***.**7-25' } }) },
      maybe_phone: { condition: '.counterparty.document == "31987654321"', raw: { counterparty: { document: '31987654321' } } },
      different_rows: { condition: '.description | contains("Conta: 12345")', raw: { description: 'Agência: 0001 / Conta: 123456' } },
      same_rule_exists: { condition: '.merchant.name == "Loja H"', raw: { merchant: { name: 'Loja H' } } },
      same_rule_other_payee: { condition: '.merchant.name == "Loja I"', raw: { merchant: { name: 'Loja I' } } },
      changes_winner: { condition: '.paymentData.payer.documentNumber.value == "11.444.777/0001-61"', raw: from({ documentNumber: { value: '11.444.777/0001-61' } }) },
      not_proven: { condition: '.description | contains("Conta: 98765")', raw: { description: 'Conta: 98765' } },
    };
    const reasons = Object.keys(cases) as ConversionReason[];
    expect(reasons.sort()).toEqual([...conversionReasons].sort());
    const txn = (prefix: string, reason: string, raw: Record<string, unknown>, amount = 5_000): AggregatedTransaction => {
      const base = pluggy(`${prefix}-${reason}`, CNPJ, amount);
      const description = `Pix ${reason}`;
      return { ...base, description, raw: { id: base.externalId, accountId: EXTERNAL_ACCOUNT, description, amount: amount / 1000, type: amount > 0 ? 'CREDIT' : 'DEBIT', ...raw } };
    };
    const pull = (prefix: string, some: ConversionReason[] = reasons.filter((reason) => reason !== 'not_proven')) => some.map((reason) => txn(prefix, reason, cases[reason].raw, cases[reason].amount));
    // Somebody else with the same account number at another bank.
    upstream = [
      ...pull('past'),
      txn('past', 'other', from({ name: 'Rui', branchNumber: '0001', accountNumber: '123456', routingNumber: '077' })),
      // Its row without punctuation is one the old expression leaves to nobody.
      txn('past', 'plain', from({ documentNumber: { value: '11444777000161' } })),
    ];
    expect((await sync()).added).toBe(reasons.length + 1);

    const [other] = (
      await pool.query<{ id: string }>(`INSERT INTO accounts (budget_id, name, type, account_group) VALUES ($1, 'Itau', 'checking', 'CASH') RETURNING id`, [budgetId])
    ).rows;
    const payeeOf = new Map<string, string>();
    const add = (payeeId: string, type: string, condition: string, weight = 0) =>
      pool.query('INSERT INTO payee_renaming_rules (budget_id, payee_id, match_type, condition, weight) VALUES ($1, $2, $3, $4, $5)', [budgetId, payeeId, type, condition, weight]);
    const named = async (name: string) => (await pool.query<{ id: string }>('INSERT INTO payees (budget_id, name) VALUES ($1, $2) RETURNING id', [budgetId, name])).rows[0]!.id;
    for (const reason of reasons) {
      const id = await named(reason === 'own_side' ? 'Transfer : Itau' : `Rule ${reason}`);
      if (reason === 'own_side') await pool.query('UPDATE payees SET transfer_account_id = $2 WHERE id = $1', [id, other!.id]);
      payeeOf.set(reason, id);
      // The rules that already say the same would tie at equal weight.
      await add(id, 'metadata', cases[reason].condition, reason.startsWith('same_rule') ? 1 : 0);
    }
    await add(payeeOf.get('same_rule_exists')!, 'field', '{"merchant_name":"Loja H"}');
    await add(await named('Loja I'), 'field', '{"merchant_name":"Loja I"}');

    const works = async (prefix: string, reasons: ConversionReason[]) => {
      // A pull without the earlier rows would take them out again.
      upstream = [...upstream, ...pull(prefix, reasons)];
      expect((await sync()).added).toBe(reasons.length);
      for (const reason of reasons) {
        const stored = await row(`${prefix}-${reason}`);
        if (reason !== 'own_side') {
          expect(stored.payee_id, reason).toBe(payeeOf.get(reason)!);
          continue;
        }
        // On an account's transfer payee it hints at that account.
        const hint = await pool.query('SELECT h.account_id FROM transfer_hints h JOIN transactions t ON t.id = h.transaction_id WHERE t.budget_id = $1 AND t.import_id = $2', [
          budgetId,
          `${PROVIDER}:${prefix}-${reason}`,
        ]);
        expect(hint.rows, reason).toEqual([{ account_id: other!.id }]);
      }
    };
    // The one no row proves has its first row only after the conversion.
    const early = reasons.filter((reason) => reason !== 'not_proven');
    await works('waiting', early);
    expect((await convertMetadataRules(pool, { final: true })).winner_changed).toBe(0);
    const listed = await pool.query<{ condition: string; reason: string }>(
      `SELECT r.condition, c.reason FROM payee_renaming_rules r JOIN rename_rule_conversions c ON c.rule_id = r.id WHERE r.budget_id = $1 AND r.match_type = 'metadata'`,
      [budgetId],
    );
    expect(Object.fromEntries(listed.rows.map((r) => [r.condition, r.reason]))).toEqual(
      // Given before the columns kept both sides in their roles and every number as sent: such a rule converts now, and still
      // decides below.
      Object.fromEntries(reasons.filter((reason) => !['own_side', 'other_party_unknown', 'changes_winner'].includes(reason)).map((reason) => [cases[reason].condition, reason])),
    );
    await works('after', reasons);
  });
});
