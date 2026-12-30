/** Counting where a rule's two judgements differ: once per object, only for rules from an expression, afresh for another expression. */
import { afterEach, describe, expect, test } from 'bun:test';

import { NO_BANK_FIELDS } from '@shared/domain/field-rule';
import type { KeptRecord } from '@shared/domain/typed-expression';
import { newId } from '@shared/id';
import { cleanupFixtures, newBudget } from '../../categorize/testing';
import { pool } from '../../core/db';
import { dbReady } from '../../core/test-gate';
import type { LoadedRenameRule } from '../store/rename-rules';
import { listShadowCounts } from '../store/rule-shadow';
import { createRuleShadow } from './rule-shadow';

const rule = (condition: string, more: Partial<LoadedRenameRule> = {}): LoadedRenameRule => ({
  id: newId(), payee_id: newId(), match_type: 'metadata', condition, replacement: 'Payee', transfer_account_id: null, dead: false, ...more,
});
/** A row whose JSON and columns say these categories. */
const facts = (json: string, column: string) => ({
  bank_fields: NO_BANK_FIELDS,
  metadata: { category: json },
  kept: { description: null, category: column, operationType: null, paymentData: { paymentMethod: null, payer: null, receiver: null }, merchant: { name: null, cnpj: null }, counterparty: null } satisfies KeptRecord,
});

describe.skipIf(!dbReady)('the comparison of the two judgements', () => {
  afterEach(cleanupFixtures);

  test('counts, adds up over syncs, and starts again with another expression', async () => {
    const { budgetId } = await newBudget('rule-shadow');
    const food = rule('.category == "Food"');
    const rules = [food, rule('.category == "Bar"', { dead: true }), rule('pix', { match_type: 'contains' }), rule('{"category":"Food"}', { match_type: 'field' })];
    const shadow = createRuleShadow(budgetId);
    const same = facts('Food', 'Food');
    shadow.see(rules, 'a', same);
    shadow.see(rules, 'a', { ...same });
    shadow.see(rules, 'a', facts('Food', 'Other'));
    shadow.see(rules, 'a', facts('Other', 'Food'));
    shadow.see(rules, 'a', null);
    await shadow.save(pool);
    await shadow.save(pool);
    // The field rule holds for `column` Food too, and is of another payee; it has no second judgement.
    // The rule of a closed account is compared as well.
    const counts = async (id = food.id) => (await listShadowCounts(pool, budgetId)).find((count) => count.rule_id === id);
    expect(await counts()).toMatchObject({ judged: 3, held: 3, takes: 1, loses: 1, other_payee: 2 });
    expect(await counts(rules[1]!.id)).toMatchObject({ judged: 3, held: 0, takes: 0, loses: 0 });

    const next = createRuleShadow(budgetId);
    next.see(rules, 'a', facts('Food', 'Food'));
    await next.save(pool);
    expect(await counts()).toMatchObject({ judged: 4, held: 4, takes: 1, loses: 1 });

    const edited = createRuleShadow(budgetId);
    edited.see([{ ...food, condition: '.category == "Bar"' }], 'a', facts('Food', 'Food'));
    await edited.save(pool);
    expect(await listShadowCounts(pool, budgetId)).toContainEqual(expect.objectContaining({ rule_id: food.id, expression: '.category == "Bar"', judged: 1, held: 0, takes: 0, loses: 0 }));
  });
});
