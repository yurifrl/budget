import { expect, test } from 'bun:test';
import { groupDecision } from './group-decision';
import { JEV_MAX_OPTIONS } from '../jev';

const payments = ['Uber Trip', 'Uber Tips'].map((payee) => ({
  payee,
  text: payee,
  amount: -4500,
  bank: { merchant: { name: 'Uber' }, description_raw: 'x'.repeat(1800) },
}));
const choices = [
  { id: 'skip', label: 'Keep separate' },
  { id: '0', label: 'Uber' },
];
const exceeded = () =>
  Response.json(
    { error: { message: 'HTTP 400: {"detail":{"error_type":"max_tokens_exceeded"}}', code: 400 } },
    { status: 400 },
  );
const success = (id: string) =>
  Response.json({ answers: { category: { type: 'choice', probabilities: { [id]: 0.94 } } } });
function provider(reply: (criteria: string[], state: Record<string, unknown>) => Response) {
  const sizes: number[] = [];
  let beats = 0;
  const fetchImpl = (async (_url: unknown, init: RequestInit) => {
    const body = String(init.body);
    sizes.push(Buffer.byteLength(body));
    const { questions, state } = JSON.parse(body);
    return reply(Object.keys(questions.category.criteria), state);
  }) as typeof fetch;
  return {
    sizes,
    beats: () => beats,
    context: {
      key: 'fake-test-key',
      fetchImpl,
      heartbeat: () => {
        beats++;
      },
    },
  };
}

test('production 400 retries with smaller evidence while retaining every payee and the veto', async () => {
  const p = provider((ids, state) => {
    expect(ids).toContain('skip');
    if (state.payments) return exceeded();
    expect(state.payees).toEqual(['Uber Trip', 'Uber Tips']);
    return success('0');
  });
  const result = await groupDecision(p.context, payments, undefined, 'Merge?', choices);
  expect(result?.categoryId).toBe('0');
  expect(result?.confidence).toBe(0.94);
  expect(p.sizes).toHaveLength(2);
  expect(p.sizes[1]).toBeLessThan(p.sizes[0]);
  expect(p.beats()).toBe(2);
});

test('large history is bounded before sending, including for manual category suggestions', async () => {
  const p = provider((_, state) => {
    expect(state.name).toBe('Uber');
    expect(state.count).toBe(8000);
    expect(state.examples).toHaveLength(2);
    return success('transport');
  });
  const rows = Array.from({ length: 8000 }, (_, i) => payments[i % 2]);
  const answer = await groupDecision(p.context, rows, 'Uber', 'Category?', [{ id: 'transport', label: 'Transport' }]);
  expect(answer?.categoryId).toBe('transport');
  expect(p.sizes[0]).toBeLessThanOrEqual(12000);
});

test('category lists split after provider rejection and the last category can win', async () => {
  const seen = new Set<string>();
  const p = provider((ids) => {
    if (ids.length > 80) return exceeded();
    for (const id of ids) seen.add(id);
    return success(ids.at(-1)!);
  });
  const categories = Array.from({ length: JEV_MAX_OPTIONS + 2 }, (_, i) => ({
    id: 'id' + i,
    label: 'Transporte ' + i,
  }));
  const result = await groupDecision(p.context, payments, 'Uber', 'Category?', categories);
  expect(result?.categoryId).toBe(categories.at(-1)!.id);
  expect(seen.size).toBe(categories.length);
  expect(Math.max(...p.sizes)).toBeLessThanOrEqual(12000);
});

test('an irreducibly oversized merge abstains without aborting later groups', async () => {
  const p = provider(() => exceeded());
  expect(await groupDecision(p.context, payments, undefined, 'Merge?', choices)).toBeNull();
  expect(p.sizes.length).toBeLessThanOrEqual(3);
  expect(p.sizes.every((n, i) => !i || p.sizes[i - 1] > n)).toBe(true);
});

test('a key error still fails immediately', async () => {
  const p = provider(() => new Response('unauthorized', { status: 401 }));
  await expect(groupDecision(p.context, payments, undefined, 'Merge?', choices)).rejects.toMatchObject({
    kind: 'rejected_key',
  });
  expect(p.sizes).toHaveLength(1);
});
