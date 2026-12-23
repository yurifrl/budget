import type { Pool } from 'pg';
import { chooseJev, JEV_MAX_OPTIONS, JEV_MODEL, resolveJevKey, type JevOption } from '../jev';
import { assignableCategories, budgetOwnerId } from './run-store';
import { candidates, groupPreview } from './group-store';
import { groupSuggestion, type GroupDraft } from '@shared/contracts/categorize';

/** Restrict AI decisions to real payees, rule weights and live category IDs. */
export async function suggestGroups(
  db: Pool,
  budgetId: string,
  heartbeat: () => void,
  selection?: Omit<GroupDraft, 'budget_id'>,
) {
  const owner = await budgetOwnerId(db, budgetId);
  if (!owner) throw new Error('Missing budget');
  const access = await resolveJevKey(db, owner);
  if (!access.ok) throw new Error('Jev unavailable');
  const key = access.key;
  const categories = await assignableCategories(db, budgetId, 100000);
  if (selection) {
    const { rows: payments } = await groupPreview(db, { ...selection, budget_id: budgetId });
    if (!payments.length) return [];
    const category_id = await decide(
      { payments, name: selection.name },
      'Choose one budget category for this merged payee.',
      categories,
    );
    return [groupSuggestion.parse({ ...selection, category_id })];
  }
  const rows = await candidates(db, budgetId, false);
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const token = row.payee.toLowerCase().match(/[\p{L}]{3,}/u)?.[0];
    if (!token) continue;
    const bucket = groups.get(token) ?? [];
    bucket.push(row);
    groups.set(token, bucket);
  }
  async function decide(state: unknown, instructions: string, options: JevOption[]): Promise<string | null> {
    if (!options.length) return null;
    if (options.length > JEV_MAX_OPTIONS) {
      const finalists: JevOption[] = [];
      for (let i = 0; i < options.length; i += JEV_MAX_OPTIONS) {
        const part = options.slice(i, i + JEV_MAX_OPTIONS);
        const id = await decide(state, instructions, part);
        const winner = part.find((o) => o.id === id);
        if (winner) finalists.push(winner);
      }
      return decide(state, instructions, finalists);
    }
    heartbeat();
    const criteria = Object.fromEntries(options.map((o) => [o.id, o.label]));
    const result = await chooseJev(
      { key, options },
      { model: JEV_MODEL, state, questions: { category: { type: 'choice', instructions, criteria } } },
    );
    return result.suggestions[0]?.categoryId ?? null;
  }
  const suggestions = [];
  for (const payments of groups.values()) {
    const names = [...new Set(payments.map((r) => r.payee))].filter((n) => n.length <= 120);
    const aliases = [...new Set(payments.map((r) => r.text))];
    if (names.length < 2 || aliases.length > 100 || aliases.some((t) => t.length > 200)) continue;
    const decision = await decide(
      { payments },
      'If ALL payments belong to the same merchant, select its best name. Otherwise keep separate.',
      [{ id: 'skip', label: 'Keep separate' }, ...names.map((label, i) => ({ id: String(i), label }))],
    );
    if (!decision || decision === 'skip') continue;
    const name = names[Number(decision)];
    if (!name) continue;
    const category_id = await decide(
      { payments, name },
      'Choose one budget category for this merged payee.',
      categories,
    );
    const weight = await decide({ payments, name }, 'Choose rule priority: general or specialized merchant.', [
      { id: '0', label: 'General' },
      { id: '10', label: 'Specialized' },
    ]);
    suggestions.push(
      groupSuggestion.parse({
        name,
        category_id,
        rules: aliases.map((condition) => ({ condition, match_type: 'is', weight: Number(weight) })),
      }),
    );
  }
  return suggestions;
}
