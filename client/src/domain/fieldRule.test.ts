import { afterEach, describe, expect, test } from 'bun:test';

import { NO_BANK_FIELDS, ruleFields, type BankFields } from '@shared/domain/field-rule';
import { setLocale } from '@shared/i18n';

import {
  FIELD_LABEL,
  commonFields,
  draftConditions,
  draftText,
  fieldRuleProblem,
  freeFields,
  isFilledIn,
  ruleConditionText,
  ruleOnField,
  withField,
} from './fieldRule';

afterEach(() => setLocale('en'));

const row = (over: Partial<BankFields>): BankFields => ({ ...NO_BANK_FIELDS, source: 'bank', ...over });

describe('the draft', () => {
  test('a new rule, and a text that is no field rule, start on one empty line', () => {
    for (const text of ['', 'NETFLIX', '[]', '{"amount":"3"}']) expect(draftConditions(text)).toEqual([{ field: 'document', value: '' }]);
  });

  test('what is typed is kept as typed, in its own order', () => {
    const lines = [
      { field: 'name' as const, value: 'Ana ' },
      { field: 'document' as const, value: '54.0' },
    ];
    expect(draftConditions(draftText(lines))).toEqual(lines);
    expect(isFilledIn(draftText(lines))).toBe(true);
    expect(isFilledIn(draftText([...lines, { field: 'branch', value: ' ' }]))).toBe(false);
  });

  test('a field is offered once', () => {
    const lines = draftConditions('{"document":"1","branch":"2"}');
    expect(freeFields(lines)).not.toContain('document');
    expect(freeFields(lines, 'document')).toContain('document');
    expect(freeFields(lines, 'document')).not.toContain('branch');
  });

  test('another field keeps a value it can have, and a fixed choice starts on its first answer', () => {
    expect(withField({ field: 'document', value: '54.066.665/0001-27' }, 'merchant_document').value).toBe('54.066.665/0001-27');
    expect(withField({ field: 'document', value: '54.066.665/0001-27' }, 'branch').value).toBe('');
    expect(withField({ field: 'name', value: 'Ana' }, 'direction').value).toBe('payer');
    expect(withField({ field: 'direction', value: 'payer' }, 'name').value).toBe('');
  });
});

test('a problem is said in words, for the field that has it', () => {
  expect(fieldRuleProblem('{"document":"54.066.665/0001-27"}')).toBeNull();
  expect(fieldRuleProblem('{"document":"540"}')).toBe('A CPF has 11 digits and a CNPJ has 14 characters.');
  expect(fieldRuleProblem('{"direction":"payer"}')).toContain('Say who or what too');
  expect(fieldRuleProblem('{"document":"***.***.*78-**"}')).toContain('Too many hidden digits');
});

test('a rule reads as its fields and values, in both languages; a text rule as its text', () => {
  const rule = { match_type: 'field' as const, condition: '{"document":"54066665000127","direction":"payer"}' };
  expect(ruleConditionText(rule)).toBe('Other party’s CPF or CNPJ: 54.066.665/0001-27 · Money in or out: in, they paid');
  setLocale('pt-BR');
  expect(ruleConditionText(rule)).toBe('CPF ou CNPJ da outra parte: 54.066.665/0001-27 · Entrada ou saída: entrada, a outra parte pagou');
  expect(ruleConditionText({ match_type: 'contains', condition: 'UBER' })).toBe('UBER');
});

test('every field has its own name', () => {
  expect(new Set(ruleFields.map((field) => FIELD_LABEL[field])).size).toBe(ruleFields.length);
});

test('only what every row says alike is offered', () => {
  const ana = { document: '39053344705', ispb: '18236120', direction: 'receiver' as const };
  const common = commonFields([row({ ...ana, name: 'Ana' }), row({ ...ana, name: 'ANA B' })]);
  expect(common.map(({ field, text }) => [field, text])).toEqual([
    ['document', '390.533.447-05'],
    ['bank', '18236120'],
    ['direction', 'out, they were paid'],
    ['source', 'Connected bank'],
  ]);
  expect(commonFields([row(ana), null])).toEqual([]);
  expect(commonFields([])).toEqual([]);
  expect(common.map((field) => ruleOnField(field))).toEqual(['{"document":"39053344705"}', '{"bank":"18236120"}', null, null]);
});
