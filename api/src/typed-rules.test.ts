/**
 * An old expression over the typed columns against the same expression over the JSON (budget-k3hh), for rows and values written in
 * random spellings, masks and cases, through the same readers the sync and the import use. The columns lose no row, and take one more
 * only when it carries the same value in another spelling. No database.
 */
import { expect, test } from 'bun:test';

import { evaluateMatch, parseMatchExpression } from '@shared/domain/metadata-match';
import { typedExpression, typedExpressionHolds, type KeptRecord } from '@shared/domain/typed-expression';
import { statementKept } from './budget/domain/statement-row';
import { providerBankFields } from './connections/provider-rows';

/** A fixed sequence, so a failure can be run again. */
function random(seed: number) {
  let state = seed;
  const next = () => ((state = (state * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
  return { chance: (p: number) => next() < p, pick: <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]! };
}
type Random = ReturnType<typeof random>;

const DOCUMENTS = ['12345678909', '98745678910', '01234567890', '11222333000181', '00222333000162'];
const ACCOUNTS = ['10946-6', '10946-0', '109466', '777-1', '57930417'];
const NAMES = ['Maria Silva', 'Ana Dias', 'Bar do Zé'];

const punctuated = (d: string) => (d.length === 11 ? d.replace(/^(...)(...)(...)(..)$/, '$1.$2.$3-$4') : d.replace(/^(..)(...)(...)(....)(..)$/, '$1.$2.$3/$4-$5'));
const maskedCpf = (d: string) => punctuated(d.length === 11 ? `***${d.slice(3, 9)}**` : d);
const documentText = (r: Random) => {
  const d = r.pick(DOCUMENTS);
  return r.pick([punctuated(d), punctuated(d), d, maskedCpf(d), maskedCpf(d).replaceAll('*', '•'), d.replace(/^0+/, '')]);
};
const accountText = (r: Random) => {
  const a = r.pick(ACCOUNTS);
  return r.pick([a, a, `00${a}`, `*****${a.slice(-3)}`]);
};
const branchText = (r: Random) => r.pick(['0001', '1', '9395', '9395-1', '9395']);
const bankText = (r: Random) => r.pick(['260', '077', '77', '18236120', '341']);
const nameText = (r: Random) => {
  const n = r.pick(NAMES);
  return r.pick([n, n, n.toUpperCase(), n.replace(' ', '  '), ` ${n}`]);
};
const word = (r: Random) => r.pick(['Food', 'FOOD', 'Transfers', 'PIX', 'Pix']);

/** Lost its zeros: kept only when its type came with it (the one value the columns do not keep). */
const needsType = (document: string) => /^(\d{8,10}|\d{12,13})$/.test(document);
const side = (r: Random) => {
  const document = documentText(r);
  return {
    ...(r.chance(0.9) ? { name: nameText(r) } : {}),
    ...(r.chance(0.9) ? { documentNumber: { value: document, ...(needsType(document) || r.chance(0.7) ? { type: document.replace(/[./-]/g, '').length > 11 ? 'CNPJ' : 'CPF' } : {}) } } : {}),
    ...(r.chance(0.8) ? { branchNumber: branchText(r), accountNumber: accountText(r) } : {}),
    ...(r.chance(0.7) ? { routingNumber: bankText(r) } : {}),
    ...(r.chance(0.2) ? { routingNumberISPB: '18236120' } : {}),
  };
};
interface Sent {
  json: Record<string, unknown>;
  kept: KeptRecord | null;
}
const bankRow = (r: Random): Sent => {
  const text = `${word(r)} ${nameText(r).trim()}`;
  const json = {
    description: text,
    category: word(r),
    operationType: word(r),
    merchant: { name: nameText(r), cnpj: documentText(r) },
    paymentData: { paymentMethod: word(r), ...(r.chance(0.9) ? { payer: side(r) } : {}), ...(r.chance(0.9) ? { receiver: side(r) } : {}) },
  };
  return { json, kept: providerBankFields('pluggy', json, text, r.pick([-1000, 1000]), null).kept };
};
const fileRow = (r: Random): Sent => {
  const [name, document, agency, account] = [nameText(r), punctuated(r.pick(DOCUMENTS)), branchText(r), accountText(r)];
  const description = `Pix enviado - ${name}\n${document}\nAgência: ${agency} / Conta: ${account}`;
  const json = { source: 'contabilizei', description, counterparty: { name, document: r.chance(0.5) ? document : maskedCpf(document.replace(/\D/g, '')), agency, account } };
  return { json, kept: statementKept({ metadata: json, text: description, amount: -1000, importId: 'YNAB:x' }) };
};

/** Where an expression can look, and a value of the kind found there. */
const PATHS: Record<string, (r: Random) => string> = {
  category: word,
  operationType: word,
  'paymentData.paymentMethod': word,
  'merchant.name': nameText,
  'merchant.cnpj': documentText,
  'counterparty.name': nameText,
  'counterparty.document': (r) => punctuated(r.pick(DOCUMENTS)),
  'counterparty.agency': branchText,
  'counterparty.account': accountText,
  ...Object.fromEntries(
    ['payer', 'receiver'].flatMap((role) => [
      [`paymentData.${role}.name`, nameText],
      [`paymentData.${role}.documentNumber.value`, documentText],
      [`paymentData.${role}.branchNumber`, branchText],
      [`paymentData.${role}.accountNumber`, accountText],
      [`paymentData.${role}.routingNumber`, bankText],
      [`paymentData.${role}.routingNumberISPB`, () => '18236120'],
    ]),
  ),
};
const TEXTS = /^(category|operationType|merchant\..*|paymentData\.paymentMethod|paymentData\.\w+\.name)$/;

const at = (json: unknown, path: string) => path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], json);
/** One value whatever its spelling, written apart from the normalizers: digits and hidden positions without their zeros and marks; a name by its words. */
const same = (path: string, a: string, b: string): boolean => {
  if (TEXTS.test(path)) return a === b;
  if (path.endsWith('name')) return a.trim().split(/\s+/).join(' ') === b.trim().split(/\s+/).join(' ');
  const digits = (text: string) => text.replace(/[./\s]/g, '').replaceAll('•', '*').replace(/^0+/, '');
  if (/account(Number)?$/.test(path)) return digits(a) === digits(b);
  if (/branchNumber|agency/.test(path)) return digits(a).split('-')[0] === digits(b).split('-')[0];
  return digits(a).replaceAll('-', '') === digits(b).replaceAll('-', '');
};
/** The bank by its code and by its ISPB is one bank. */
const NUBANK = new Set(['260', '18236120']);
function carries(json: unknown, path: string, value: string): boolean {
  const sent = at(json, path);
  if (typeof sent === 'string' && same(path, sent, value)) return true;
  if (!/routingNumber/.test(path)) return false;
  const root = path.slice(0, path.lastIndexOf('.'));
  return NUBANK.has(value) && ['routingNumber', 'routingNumberISPB'].some((key) => NUBANK.has(String(at(json, `${root}.${key}`))));
}

const ROWS = 400;
const RULES = 1500;

test('the typed columns answer an expression as the JSON did, but for the spelling of a value', () => {
  const r = random(20261230);
  const rows = Array.from({ length: ROWS }, (_, i) => (i % 3 === 0 ? fileRow(r) : bankRow(r)));
  const seen = { held: 0, spelled: 0, negated: 0 };
  for (let n = 0; n < RULES; n++) {
    const asked = Array.from({ length: r.pick([1, 1, 2]) }, () => {
      const path = r.pick(Object.keys(PATHS));
      // A value some row has, or any other.
      const sent = at(r.pick(rows).json, path);
      return { path, value: r.chance(0.7) && typeof sent === 'string' ? sent : PATHS[path]!(r) };
    });
    const condition = asked.map(({ path, value }) => `.${path} == ${JSON.stringify(value)}`).join(' and ');
    const [json, typed] = [parseMatchExpression(condition), typedExpression(condition)];
    if (!json.ok || !typed.ok) throw new Error(`${condition}: ${JSON.stringify([json, typed])}`);
    const [not, typedNot] = [parseMatchExpression(`(${condition}) | not`), typedExpression(`(${condition}) | not`)];
    if (!not.ok || !typedNot.ok) throw new Error(condition);
    for (const row of rows) {
      const why = () => `${condition}\n${JSON.stringify(row)}`;
      const [before, after] = [evaluateMatch(json.expr, row.json), typedExpressionHolds(typed.expr, row.kept)];
      if (before) seen.held += 1;
      if (before && !after) throw new Error(`lost: ${why()}`);
      if (after && !before) {
        seen.spelled += 1;
        if (!asked.every(({ path, value }) => carries(row.json, path, value))) throw new Error(`took another value: ${why()}`);
      }
      if (typedExpressionHolds(typedNot.expr, row.kept) === after) throw new Error(`not: ${why()}`);
      if (evaluateMatch(not.expr, row.json)) seen.negated += 1;
    }
  }
  // The sequence did meet each kind.
  expect(seen.held).toBeGreaterThan(5_000);
  expect(seen.spelled).toBeGreaterThan(1_000);
  expect(seen.negated).toBeGreaterThan(100_000);
});
