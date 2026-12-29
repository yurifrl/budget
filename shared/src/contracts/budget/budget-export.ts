import { z } from '../../zod';

import { defineOperation, EXPOSE_ALL } from '../../operation-contract';
import { budgetId } from './schemas';
import { budgetExportSchema } from './outputs';

export const budgetExport = defineOperation({
  name: 'budget_export',
  description:
    'Export the complete data of one budget as a backup payload (the same shape POST /budgets/restore accepts: groups, categories, accounts, transactions, assignments) plus extra sections restore ignores: budget, payees, category_targets, category_notes, month_notes, repeat_rules, splits. Each account carries its note and its identity: holder name, CPF or CNPJ, bank, branch and account number in full, for every account of the budget. format_version is 2: every amount (outflow, inflow, budgeted, amount) is integer MILLIUNITS (12.34 = 12340).',
  input: z.object({ budget_id: budgetId }),
  output: budgetExportSchema,
  method: 'GET',
  path: '/budgets/export',
  query: ['budget_id'],
  kind: 'read',
  expose: EXPOSE_ALL,
});
