/**
 * Potential duplicates (budget-slqx): a reconciliation transfer created at a
 * person's request and a real imported row in the same account that looks like
 * the same money. Rules live in domain/duplicates.ts, SQL in store/duplicates.ts.
 */
import { pool } from '../../core/db';
import { implement } from '../../core/operation';
import { duplicatesList } from '@shared/contracts/budget';
import { listDuplicates } from '../domain/duplicates';
import { budgetRouter } from '../router';

export const operations = [
  implement(duplicatesList, async (_c, { budget_id }) => listDuplicates(pool, budget_id)),
];

export default budgetRouter('/duplicates', operations);
