import { describe, expect, test } from 'bun:test';

import { transactionRowSchema } from './outputs';
import {
  TRANSFER_ASSIGN_MAX,
  transferSuggestionsList,
  transfersAnswerRows,
  transfersAssign,
  transfersAssignmentsList,
  transfersAssignmentUndo,
  transfersIdentityApprove,
  transfersLink,
  transfersMark,
  transfersUnlink,
} from './transfers';

const b = '11141111111';
const t1 = '22242222222';
const t2 = '33343333333';

const leg = {
  transaction_id: t1,
  account_id: b,
  account_name: 'Itau',
  date: '2026-11-03',
  amount: -3_000_000,
  payee_name: 'Pix enviado',
  bank_label: 'Same person transfer',
  untouched: true,
  bank_text: 'Pix enviado Yuri',
  named_account_id: null,
  category_id: null,
};
const byAmount = { identity: null };

describe('transfer contracts', () => {
  test('suggestion rows carry the row, the candidates with their distance, confidence and basis', () => {
    const row = { id: t1, confidence: 'sure', basis: 'unique', identity_kind: null, leg, candidates: [{ ...leg, ...byAmount, transaction_id: t2, amount: 3_000_000, days_apart: 0 }] };
    expect(transferSuggestionsList.output!.safeParse([row]).success).toBe(true);
    expect(transferSuggestionsList.output!.safeParse([{ ...row, confidence: 'maybe' }]).success).toBe(false);
    expect(transferSuggestionsList.input.safeParse({ budget_id: b }).success).toBe(true);
  });

  test('a refused suggestion names the rule each candidate breaks; the field is optional elsewhere', () => {
    const cand = { ...leg, ...byAmount, transaction_id: t2, amount: 3_000_000, days_apart: 1 };
    const row = { id: t1, confidence: 'sure', basis: 'refused', identity_kind: null, leg, candidates: [{ ...cand, rule: 'cash_same_bank' }] };
    expect(transferSuggestionsList.output!.safeParse([row]).success).toBe(true);
    expect(transferSuggestionsList.output!.safeParse([{ ...row, candidates: [{ ...cand, rule: 'nope' }] }]).success).toBe(false);
    expect(transferSuggestionsList.output!.safeParse([{ ...row, basis: 'unique', candidates: [cand] }]).success).toBe(true);
  });

  test('an identity suggestion says per field what matched, and approving takes the shown pairs of one kind', () => {
    const evidence = {
      transaction_id: t1,
      account_id: t2,
      kind: 'weak',
      fields: { document: 'match', bank: 'match', branch: 'not_sent', account_number: 'not_sent' },
      also_fits: [{ account_id: b, account_name: 'Savings' }],
    };
    const row = {
      id: t1, confidence: 'choose', basis: 'identity', identity_kind: 'weak', leg,
      candidates: [{ ...leg, transaction_id: t2, amount: 3_000_000, days_apart: 6, identity: { kind: 'weak', evidence: [evidence] } }],
    };
    expect(transferSuggestionsList.output!.safeParse([row]).success).toBe(true);
    expect(transferSuggestionsList.output!.safeParse([{ ...row, identity_kind: 'none' }]).success).toBe(false);
    const parse = (input: object) => transfersIdentityApprove.input.safeParse({ budget_id: b, ...input }).success;
    const pairs = [{ transaction_id: t1, counterpart_id: t2 }];
    expect(parse({ kind: 'partial', pairs })).toBe(true);
    expect(parse({ kind: 'weak', pairs, choice: true })).toBe(true);
    for (const input of [{ pairs }, { kind: 'full' }, { kind: 'full', pairs: [] }, { kind: 'none', pairs }]) expect(parse(input)).toBe(false);
  });

  test('link takes pairs (or an account) and an optional remember flag; ids and modes are validated', () => {
    expect(transfersLink.input.safeParse({ budget_id: b, links: [{ transaction_id: t1, counterpart_id: t2 }], remember_payee: true }).success).toBe(true);
    expect(transfersLink.input.safeParse({ budget_id: b, links: [] }).success).toBe(false);
    expect(transfersLink.output!.safeParse({ linked: [t1, t2], rules_created: 1, warnings: [] }).success).toBe(true);
    const warning = { transaction_id: t1, counterpart_id: t2, rule: 'card_payment_other_bank' };
    expect(transfersLink.output!.safeParse({ linked: [t1, t2], rules_created: 0, warnings: [warning] }).success).toBe(true);
    expect(transfersLink.output!.safeParse({ linked: [], rules_created: 0, warnings: [{ ...warning, rule: 'nope' }] }).success).toBe(false);
    expect(transfersUnlink.input.safeParse({ budget_id: b, transaction_ids: ['nope'] }).success).toBe(false);
    expect(transfersMark.input.safeParse({ budget_id: b, transaction_ids: [t1], state: null }).success).toBe(true);
    expect(transfersMark.input.safeParse({ budget_id: b, transaction_ids: [t1], state: 'manual' }).success).toBe(false);
  });


  test('register rows may carry the transfer summary fields; stored rows without them still parse', () => {
    const base = transactionRowSchema.shape;
    expect('transfer_suggestion' in base && 'transfer_pending' in base && 'transfer_link_method' in base).toBe(true);
    const partial = transactionRowSchema.pick({ transfer_suggestion: true, transfer_pending: true, transfer_link_method: true });
    expect(partial.safeParse({}).success).toBe(true);
    expect(partial.safeParse({ transfer_suggestion: { confidence: 'choose', candidate_count: 2, counterpart_id: null }, transfer_pending: 'waiting', transfer_link_method: 'rule' }).success).toBe(true);
    expect(partial.safeParse({ transfer_pending: 'later' }).success).toBe(false);
  });

  test('assign takes rows (an optional counterpart each), the account and an optional rule; one request holds a big source', () => {
    const ok = { budget_id: b, account_id: t2, rows: [{ transaction_id: t1 }], rule: { match_type: 'is', condition: ' Pix enviado Yuri ' } };
    const parsed = transfersAssign.input.safeParse(ok);
    expect(parsed.success && parsed.data.rule?.condition).toBe('Pix enviado Yuri');
    expect(transfersAssign.input.safeParse({ ...ok, rule: null }).success).toBe(true);
    expect(transfersAssign.input.safeParse({ ...ok, rows: [] }).success).toBe(false);
    expect(transfersAssign.input.safeParse({ ...ok, rule: { match_type: 'regex', condition: 'x' } }).success).toBe(false);
    const many = Array.from({ length: TRANSFER_ASSIGN_MAX }, () => ({ transaction_id: t1 }));
    expect(transfersAssign.input.safeParse({ ...ok, rows: many }).success).toBe(true);
    expect(transfersAssign.input.safeParse({ ...ok, rows: [...many, { transaction_id: t1 }] }).success).toBe(false);
    expect(transfersAssign.output!.safeParse({ assignment_id: t1, linked: 3, matched: 1, mirrors: 2, rule_id: null, rule_created: false }).success).toBe(true);
  });

  test('assignments list and undo: an assign step and an answer step', () => {
    const assign = {
      id: t1, created_at: '2026-12-16T10:00:00.000Z', kind: 'assign', identity_kind: null, account_id: t2, account_name: 'Empresa',
      payee_id: null, payee_name: null, category_id: null, category_name: null,
      source_account_id: b, source_account_name: 'Nubank', text: 'Pix', rows: 3, still_linked: 3, amount: -3000, rule_kept: true,
    };
    const answer = {
      ...assign, kind: 'answer', account_id: null, account_name: null, payee_id: t2, payee_name: 'Padaria',
      category_id: b, category_name: 'Groceries', source_account_id: null, source_account_name: null,
    };
    expect(transfersAssignmentsList.output!.safeParse([assign, answer, { ...assign, kind: 'identity', identity_kind: 'full' }]).success).toBe(true);
    expect(transfersAssignmentsList.output!.safeParse([{ ...assign, kind: 'other' }]).success).toBe(false);
    expect(transfersAssignmentUndo.input.safeParse({ budget_id: b, assignment_id: t1 }).success).toBe(true);
    expect(transfersAssignmentUndo.output!.safeParse({ unlinked: 3, skipped: 0, rule_removed: true, pairs_left_apart: 0 }).success).toBe(true);
  });

  test('answering rows names the rows and nothing else, and says how many were linked and left', () => {
    expect(transfersAnswerRows.input.safeParse({ budget_id: b, transaction_ids: [t1, t2] }).success).toBe(true);
    expect(transfersAnswerRows.input.safeParse({ budget_id: b, transaction_ids: [] }).success).toBe(false);
    expect(transfersAnswerRows.output!.safeParse({ assignment_id: null, linked: 0, left: 2 }).success).toBe(true);
    expect(transfersAnswerRows.output!.safeParse({ assignment_id: b, linked: 2 }).success).toBe(false);
  });
});
