import { expect, test } from 'bun:test';
import type { PayeeAdminRow } from '@/budget/data/rows';
import { createPlan, savedPayees } from './create.logic';
import { exact, payeeRows, type Queue } from './review.logic';

const food = '22220000002';
const queueOf = (names: string[], suggestions: Queue['suggestions'] = []): Queue => ({
  categories: [{ id: food, label: 'Food' }],
  run_id: null,
  status: null,
  suggestions,
  groups: names.map((name) => ({ id: null, name, count: 2 })),
});
const payee = (name: string, over: Partial<PayeeAdminRow> = {}) =>
  ({ id: name, name, deleted: false, transfer_account_id: null, answer: null, consolidated_source: 'user', ...over }) as PayeeAdminRow;
const members = ['Uber Trip', 'Uber Eats'];
const uber = { name: 'uber', members, rules: members.map(exact), category_id: null };
const none = { created: 0, invalid: 0, duplicate: [], conflict: [] };

test('a name too long for a payee is left out without stopping the others', () => {
  const plan = createPlan(payeeRows(queueOf(['x'.repeat(121), 'Market']), {}, [], 0.8), savedPayees([]));
  expect(plan.entries.map((e) => e.item.name)).toEqual(['Market']);
  expect(plan.leftOut).toEqual({ ...none, invalid: 1 });
});

test('names that differ only in case are not sent together', () => {
  const plan = createPlan(payeeRows(queueOf(['Market', 'MARKET', 'Cafe']), {}, [], 0.8), savedPayees([]));
  expect(plan.entries.map((e) => e.item.name)).toEqual(['Market', 'Cafe']);
  expect(plan.leftOut).toEqual({ ...none, duplicate: ['MARKET'] });
});

test('a proposal named after a saved payee adds to it, under the saved spelling', () => {
  const rows = payeeRows(queueOf(members, [uber]), {}, [], 0.8);
  const [entry] = createPlan(rows, savedPayees([payee('Uber')])).entries;
  expect(entry).toMatchObject({ joins: 'Uber', item: { name: 'Uber', members, unique_name: false } });
  for (const other of [
    payee('Uber', { consolidated_source: null }),
    payee('Uber', { deleted: true }),
    payee('Uber', { transfer_account_id: '33330000001' }),
  ]) {
    const [fresh] = createPlan(rows, savedPayees([other])).entries;
    expect(fresh.joins).toBeUndefined();
    expect(fresh.item).toMatchObject({ name: 'uber', unique_name: true });
  }
});

test('a different default on the payee to join needs a choice, so it stays out of a batch', () => {
  const data = queueOf([...members, 'Cafe'], [uber]);
  data.groups[0].default_category_id = food;
  const saved = savedPayees([payee('Uber', { answer: { kind: 'category', category_id: '22220000003' } })]);
  const rows = payeeRows(data, {}, [], 0.8);
  expect(createPlan(rows, saved).leftOut).toEqual({ ...none, conflict: ['uber'] });
  expect(createPlan(rows.slice(0, 1), saved).entries).toHaveLength(1);
});
