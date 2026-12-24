import { z } from '../../zod';
import { defineOperation, EXPOSE_NO_MCP } from '../../operation-contract';
import { budgetId, idSchema, nameSchema, milliunitsSchema } from '../budget/schemas';
import { groupRule } from '../budget/payees';

const scope = z.object({ budget_id: budgetId });
export const groupDraft = scope.extend({
  name: nameSchema,
  rules: z.array(groupRule).min(1).max(100),
  include_categorized: z.boolean().default(false),
});
export const groupApply = groupDraft.extend({
  category_id: idSchema,
  revision: z.string().length(64),
  category_only: z.boolean().optional(),
});
const selection = groupDraft.omit({ budget_id: true });
const mergeItem = selection.extend({
  members: z.array(z.string().trim().min(1)).min(1),
  source: z.enum(['jev', 'user']).optional(),
  resolve_default: idSchema.optional(),
  revision: z.string().length(64).optional(),
});
export type MergeItem = z.output<typeof mergeItem>;
export type GroupDraft = z.output<typeof groupDraft>;
export type GroupApply = z.output<typeof groupApply>;

const payment = z.object({
  id: idSchema,
  payee: z.string(),
  payee_id: idSchema.nullable(),
  text: z.string(),
  date: z.string(),
  account: z.string(),
  amount: milliunitsSchema,
  category_id: idSchema.nullable().optional(),
  category: z.string().nullable(),
  metadata: z.unknown().optional(),
});
export const groupSuggestion = z.object({
  name: nameSchema,
  rules: groupDraft.shape.rules,
  confidence: z.number().min(0).max(1).optional(),
  category_confidence: z.number().min(0).max(1).optional(),
  members: z.array(z.string()).optional(),
  category_id: idSchema.nullable(),
});
export type GroupSuggestion = z.output<typeof groupSuggestion>;
export type GroupSelection = z.output<typeof selection>;
export const groupQueue = defineOperation({
  name: 'categorize_groups',
  description: 'Global payees awaiting classification and the latest group job.',
  input: scope,
  output: z.object({
    groups: z.array(
      z.object({
        name: z.string(),
        count: z.number(),
        total: milliunitsSchema.optional(),
        default_category_id: idSchema.nullable().optional(),
        source: z.enum(['auto', 'jev', 'user']).optional(),
        aliases: z.array(z.string()).optional(),
        id: idSchema.nullable(),
      }),
    ),
    categories: z.array(z.object({ id: idSchema, label: z.string() })),
    run_id: idSchema.nullable(),
    status: z.string().nullable(),
    suggestions: z.array(groupSuggestion),
    category_suggestions: z.array(groupSuggestion).optional(),
  }),
  method: 'GET',
  path: '/categorize/groups',
  kind: 'read',
  expose: EXPOSE_NO_MCP,
});
export const previewGroup = defineOperation({
  name: 'categorize_group_preview',
  description: 'Preview rule winners across this budget. Amounts in integer milliunits.',
  input: groupDraft,
  output: z.object({ rows: z.array(payment), revision: z.string(), excluded: z.number(), defaults: z.array(idSchema) }),
  method: 'POST',
  path: '/categorize/groups/preview',
  kind: 'write',
  expose: EXPOSE_NO_MCP,
});
export const undoGroupStep = defineOperation({
  name: 'categorize_group_undo',
  description: 'Restore unchanged payment assignments and the previous default for this group.',
  input: scope.extend({ run_id: idSchema }),
  output: z.object({ restored: z.number() }),
  method: 'POST',
  path: '/categorize/groups/undo',
  kind: 'write',
  expose: EXPOSE_NO_MCP,
});
export const submitGroup = defineOperation({
  name: 'categorize_group_submit',
  description: 'Merge payees, apply a category, ask Jev for merges, or request categories for explicit payees.',
  input: scope
    .extend({
      action: z.enum(['apply', 'suggest', 'suggest_categories', 'merge']),
      merges: z.array(mergeItem).min(1).optional(),
      selection: selection.optional(),
      selections: z.array(selection).min(1).optional(),
      draft: groupApply.omit({ budget_id: true }).optional(),
    })
    .refine((v) => {
      if (v.action === 'suggest_categories') return !!v.selections && !v.draft && !v.merges && !v.selection;
      if (v.selections) return false;
      if (v.action === 'merge') {
        return (
          !!v.merges &&
          !v.draft &&
          !v.selection &&
          v.merges.every((m) =>
            m.revision ? v.merges?.length === 1 : !m.include_categorized && !m.resolve_default && m.members.length >= 2,
          )
        );
      }
      // Older clients request a category for just one payee with suggest + selection.
      return !v.merges && (v.action === 'apply' ? !!v.draft && !v.selection : !v.draft);
    }),
  output: z.object({ run_id: idSchema }),
  method: 'POST',
  path: '/categorize/groups/submit',
  kind: 'write',
  expose: EXPOSE_NO_MCP,
});
