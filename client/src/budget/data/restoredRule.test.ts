import { expect, test } from 'bun:test';

import { restoredRule } from './restoredRule';

test('undoing a removal sends the rule as it was, one that comes from an expression by that expression', () => {
  const condition = '{"document":"11222333000181"}';
  const old_condition = '.counterparty.document == "11.222.333/0001-81"';
  expect(restoredRule({ match_type: 'field', condition, weight: 3 })).toEqual({ match_type: 'field', condition, weight: 3 });
  expect(restoredRule({ match_type: 'field', condition, weight: 3, old_condition })).toEqual({ match_type: 'metadata', condition: old_condition, weight: 3 });
});
