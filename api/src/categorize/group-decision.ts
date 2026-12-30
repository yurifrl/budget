import {
  chooseJev,
  jevCriteria,
  JEV_MAX_OPTIONS,
  JEV_MODEL,
  JevFailure,
  type JevCall,
  type JevOption,
  type JevSuggestion,
} from '../jev';

// A byte cap bounds requests before transport. It is not a tokenizer, so a
// provider rejection still needs a strictly smaller fallback.
const MAX_BYTES = 12_000;
type Evidence = { payee: string; text: string; amount: number; date?: string; memo?: string | null };
type Context = Pick<JevCall, 'key' | 'fetchImpl'> & { heartbeat: () => void };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export async function groupDecision(
  context: Context,
  payments: readonly Evidence[],
  name: string | undefined,
  instructions: string,
  options: JevOption[],
): Promise<JevSuggestion | null> {
  if (!options.length || !payments.length) return null;
  const merge = name === undefined;
  const payees = [...new Set(payments.map((row) => row.payee))];
  // Never merge on a sample that hides some of the proposed payees.
  const minimal = merge ? { payees } : { name };
  if (bytes(minimal) > MAX_BYTES / 2) return null;
  const examples = new Map<string, Evidence>();
  for (const { payee, text, amount, memo } of payments) {
    if (examples.size === 16) break;
    if (!examples.has(text)) examples.set(text, { payee, text, amount, memo });
  }
  const compact = { ...minimal, count: payments.length, examples: [...examples.values()] };
  // Keep what the bank said about each payment where it fits. Avoid serializing an
  // unbounded history (or copying it into each category comparison).
  const states: unknown[] = [];
  let remaining = MAX_BYTES;
  for (const payment of payments) {
    remaining -= bytes(payment) + 1;
    if (remaining <= 0) break;
  }
  if (remaining > 0) states.push({ payments, name });
  states.push(compact, minimal);

  const months = new Set(payments.map((p) => p.date?.slice(0, 7) ?? ''));
  async function decide(choices: JevOption[]): Promise<JevSuggestion | null> {
    if (!choices.length) return null;
    if (choices.length <= JEV_MAX_OPTIONS) {
      const criteria = jevCriteria(choices, months);
      const questions = { category: { type: 'choice', instructions, criteria } };
      let limit = MAX_BYTES + 1;
      for (const state of states) {
        const body = { model: JEV_MODEL, state, questions };
        const size = bytes(body);
        if (size >= limit) continue;
        context.heartbeat();
        try {
          const answer = await chooseJev({ ...context, options: choices }, body);
          return answer.suggestions[0] ?? null;
        } catch (error) {
          if (!(error instanceof JevFailure && error.contextExceeded)) throw error;
          limit = size;
        }
      }
    }
    // Every category remains eligible. A too-large merge or priority
    // decision must abstain instead of dropping the "keep separate" option.
    if (merge || choices.length <= 2) return null;
    const mid = Math.ceil(choices.length / 2);
    const finalists: JevOption[] = [];
    for (const part of [choices.slice(0, mid), choices.slice(mid)]) {
      const answer = await decide(part);
      const winner = part.find((o) => o.id === answer?.categoryId);
      if (!winner) return null;
      finalists.push(winner);
    }
    return decide(finalists);
  }
  return decide(options);
}
