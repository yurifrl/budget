/**
 * Budget store: payee standing answer facts. SQL only; every function takes a
 * Queryable. Kept apart from store/payees.ts so payee administration and the
 * answer read/count queries stay independent.
 */
import type { Queryable } from '../../core/db';

/**
 * The payee's other live rows, counted by why the answer left them alone: a
 * category (or, for a transfer answer, a link) the person set by hand (never
 * overwritten), or the answer already carried out before this step. A null
 * `categoryId` means a transfer answer.
 */
export async function countAnswerSkips(
  db: Queryable,
  budgetId: string,
  payeeId: string,
  categoryId: string | null,
  appliedIds: readonly string[],
): Promise<{ set_by_hand: number; already_answered: number }> {
  const { rows } = await db.query<{ set_by_hand: number; already_answered: number }>(
    `select
       count(*) filter (where (t.category_id is not null and t.category_id is distinct from $3::text)
                           or ($3::text is null and t.transfer_transaction_id is not null and not held.yes))::int as set_by_hand,
       count(*) filter (where ($3::text is not null and t.category_id = $3::text)
                           or ($3::text is null and t.transfer_transaction_id is not null and held.yes))::int as already_answered
       from public.transactions t
       -- A link a live transfer answer of this payee made and still holds (same counterpart); any other link is the person's.
       cross join lateral (
         select exists (
           select 1 from public.transfer_assignment_rows x
             join public.transfer_assignments a on a.id = x.assignment_id
            where x.transaction_id = t.id and a.budget_id = $1 and a.payee_id = $2 and a.category_id is null
              and a.undone_at is null and x.counterpart_id = t.transfer_transaction_id) as yes) held
      where t.budget_id = $1 and t.payee_id = $2 and t.deleted = false and t.upcoming = false
        and not (t.id = any($4::text[]))`,
    [budgetId, payeeId, categoryId, appliedIds],
  );
  return {
    set_by_hand: rows[0]?.set_by_hand ?? 0,
    already_answered: rows[0]?.already_answered ?? 0,
  };
}
