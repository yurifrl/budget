import { pool } from '../../core/db';
import { implement } from '../../core/operation';
import { HttpError } from '../../core/validate';
import { payeeSuggestionGet } from '@shared/contracts/budget';
import { answerCategoryForPayee } from '../domain/categorization';
import { budgetRouter } from '../router';
import { getPayeeAnswer } from '../store/payees';

export const operations = [
  /**
   * GET /:id?budget_id=… — what the payee's next transaction would be
   * categorized as: its standing answer, when that answer is a category still
   * live.
   */
  implement(payeeSuggestionGet, async (_c, { id, budget_id }) => {
    if ((await getPayeeAnswer(pool, id, budget_id)) === undefined) throw new HttpError(404, 'payee not found');
    return { payee_id: id, category_id: await answerCategoryForPayee(pool, budget_id, id) };
  }),
];

export default budgetRouter('/payee-suggestions', operations);
