/**
 * SQL order of a budget's groups (`g` is the table's alias), for every read that lists them. Groups can share a
 * `sort_order` (a new budget's first group and the card payments group are both 0): then the card payments group comes
 * after the person's own, because installed apps create a category from a picker in the first group they are given.
 */
export const groupOrderSql = (g: string) => `${g}.sort_order, ${g}.is_credit_card_payments, ${g}.name, ${g}.id`;
