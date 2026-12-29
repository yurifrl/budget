import type { RenameRuleBody, RenameRuleRow } from './api';

/** The body that puts a removed rule back as it was: one that comes from an expression is known to the server by that. */
export const restoredRule = ({
  match_type,
  condition,
  weight,
  old_condition: expression,
}: Pick<RenameRuleRow, 'match_type' | 'condition' | 'old_condition'> & { weight?: number }): RenameRuleBody =>
  expression ? { match_type: 'metadata', condition: expression, weight } : { match_type, condition, weight };
