import { describe, expect, test } from 'bun:test';

import { payeeAnswerSchema } from './outputs';
import { payeesSetAnswer } from './payees';

const b = '11141111111';
const p = '22242222222';
const c = '33343333333';
const a = 'f1d11edf5c5';

const result = {
  answer: { kind: 'category', category_id: c },
  filled: 7,
  reopened: 0,
  ambiguous: 0,
  unmatched: 0,
  skipped: [{ reason: 'set_by_hand', count: 2 }],
  remaining: 0,
  assignment_id: a,
};

describe('the payee answer contract', () => {
  test('an answer is a category with a category, or a transfer with an account or none', () => {
    expect(payeeAnswerSchema.safeParse({ kind: 'category', category_id: c }).success).toBe(true);
    expect(payeeAnswerSchema.safeParse({ kind: 'transfer', account_id: a }).success).toBe(true);
    expect(payeeAnswerSchema.safeParse({ kind: 'transfer', account_id: null }).success).toBe(true);
  });

  test('a category answer without a category, and a third kind, are not answers', () => {
    expect(payeeAnswerSchema.safeParse({ kind: 'category', category_id: null }).success).toBe(false);
    expect(payeeAnswerSchema.safeParse({ kind: 'category' }).success).toBe(false);
    expect(payeeAnswerSchema.safeParse({ kind: 'never' }).success).toBe(false);
  });

  test('a category answer carries no account, and a transfer answer no category', () => {
    const categoryAnswer = payeeAnswerSchema.safeParse({ kind: 'category', category_id: c, account_id: a });
    expect(categoryAnswer.success && 'account_id' in categoryAnswer.data).toBe(false);
    const transferAnswer = payeeAnswerSchema.safeParse({ kind: 'transfer', account_id: a, category_id: c });
    expect(transferAnswer.success && 'category_id' in transferAnswer.data).toBe(false);
  });

  test('setting takes an answer or null, and says what it filled and what is left', () => {
    expect(payeesSetAnswer.input.safeParse({ id: p, budget_id: b, answer: { kind: 'category', category_id: c } }).success).toBe(true);
    expect(payeesSetAnswer.input.safeParse({ id: p, budget_id: b, answer: { kind: 'transfer', account_id: null } }).success).toBe(true);
    expect(payeesSetAnswer.input.safeParse({ id: p, budget_id: b, answer: null }).success).toBe(true);
    expect(payeesSetAnswer.input.safeParse({ id: p, budget_id: b }).success).toBe(false);
    expect(payeesSetAnswer.output!.safeParse(result).success).toBe(true);
    expect(payeesSetAnswer.output!.safeParse({ ...result, answer: null, assignment_id: null }).success).toBe(true);
    expect(payeesSetAnswer.output!.safeParse({ ...result, skipped: [{ reason: 'because', count: 1 }] }).success).toBe(false);
  });
});
