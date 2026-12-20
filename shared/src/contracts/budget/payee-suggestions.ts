import { z } from '../../zod';

import { defineOperation, EXPOSE_ALL } from '../../operation-contract';
import { budgetId, idSchema } from './schemas';
import { payeeSuggestionSchema } from './outputs';

export const payeeSuggestionGet = defineOperation({
  name: 'budget_payee_suggestions_get',
  description: "What category the payee's next transaction would be auto-categorized as.",
  input: z.object({ id: idSchema, budget_id: budgetId }),
  output: payeeSuggestionSchema,
  method: 'GET',
  path: '/payee-suggestions/:id',
  kind: 'read',
  expose: EXPOSE_ALL,
});
