import { describe, expect, test } from 'bun:test';

import type { PayeeAnswerResult } from '@/budget/data/api';
import type { PayeeAdminRow } from '@/budget/data/rows';
import { activityLine, answerResultLines, mergeCandidatesFor, pageCount, renameToCommit } from './payees.logic';

const payee = (over: Partial<PayeeAdminRow> = {}): PayeeAdminRow => ({
  id: 'p1',
  name: 'Padaria',
  transfer_account_id: null,
  deleted: false,
  hidden: false,
  answer: null,
  rename_match_type: null,
  rename_condition: null,
  transaction_count: 0,
  last_used_date: null,
  inferred_category_id: null,
  inferred_category_name: null,
  ...over,
});

const result = (over: Partial<PayeeAnswerResult> = {}): PayeeAnswerResult => ({
  answer: null,
  filled: 0,
  reopened: 0,
  ambiguous: 0,
  unmatched: 0,
  skipped: [],
  remaining: 0,
  assignment_id: null,
  ...over,
});

describe('mergeCandidatesFor', () => {
  const sel = payee({ id: 'a' });
  const all = [
    sel,
    payee({ id: 'b' }),
    payee({ id: 'c', deleted: true }),
    payee({ id: 'd', transfer_account_id: 'acc1' }),
    payee({ id: 'e', hidden: true }),
  ];

  test('other live non-transfer payees; hidden ones are still targets', () => {
    expect(mergeCandidatesFor(all, sel).map((p) => p.id)).toEqual(['b', 'e']);
  });

  test('no selection, no candidates', () => {
    expect(mergeCandidatesFor(all, null)).toEqual([]);
  });
});

describe('renameToCommit', () => {
  test('untouched, blank or unchanged names commit nothing', () => {
    expect(renameToCommit(null, 'Uber')).toBeNull();
    expect(renameToCommit('   ', 'Uber')).toBeNull();
    expect(renameToCommit(' Uber ', 'Uber')).toBeNull();
  });

  test('a new name is trimmed; case changes count', () => {
    expect(renameToCommit('  Uber Eats ', 'Uber')).toBe('Uber Eats');
    expect(renameToCommit('uber', 'Uber')).toBe('uber');
  });
});

describe('activityLine', () => {
  test('pluralises and shows the last-used day only', () => {
    expect(activityLine({ transaction_count: 1, last_used_date: '2026-03-04T10:00:00Z' })).toBe('1 transaction · last used 2026-03-04');
    expect(activityLine({ transaction_count: 12, last_used_date: '2026-03-04' })).toBe('12 transactions · last used 2026-03-04');
    expect(activityLine({ transaction_count: 0, last_used_date: null })).toBe('0 transactions · never used');
  });
});

describe('pageCount', () => {
  test('at least one page; partial pages round up', () => {
    expect(pageCount(0, 50)).toBe(1);
    expect(pageCount(50, 50)).toBe(1);
    expect(pageCount(51, 50)).toBe(2);
    expect(pageCount(125, 25)).toBe(5);
  });
});

describe('answerResultLines', () => {
  test('a step that changed nothing says so instead of showing an empty card', () => {
    expect(answerResultLines(result(), null)).toEqual(['Nothing changed.']);
    expect(answerResultLines(result({ skipped: [{ reason: 'set_by_hand', count: 0 }] }), null)).toEqual(['Nothing changed.']);
    const transfer = { kind: 'transfer', account_id: null } as const;
    expect(answerResultLines(result({ answer: transfer }), transfer)).toEqual(['Nothing changed.']);
  });

  test('clearing the answer says so, and that the transfers it linked stay linked', () => {
    expect(answerResultLines(result(), { kind: 'transfer', account_id: null })).toEqual(['Answer removed.', 'Linked transfers stay linked.']);
    expect(answerResultLines(result({ reopened: 2 }), { kind: 'category', category_id: 'c1' })).toEqual([
      'Answer removed.',
      '2 transactions the old answer had filled are waiting again.',
    ]);
  });

  test('every fact of the step gets its own line, in the order the person reads them', () => {
    expect(
      answerResultLines(
        result({
          filled: 3,
          reopened: 1,
          ambiguous: 2,
          unmatched: 1,
          remaining: 12,
          skipped: [
            { reason: 'set_by_hand', count: 2 },
            { reason: 'not_a_transfer', count: 1 },
          ],
        }),
        null,
      ),
    ).toEqual([
      '3 transactions filled.',
      '1 transaction the old answer had filled is waiting again.',
      '2 transactions have more than one possible other side: pick them yourself.',
      '1 transaction has no other side in this budget yet.',
      '2 left alone: you set them by hand.',
      '1 left alone: marked as not a transfer.',
      '12 transactions are still waiting: save again to fill the next batch.',
    ]);
  });
});
