/**
 * Identifier quoting for the importer's generated SQL. Table and column names
 * reach `INSERT`/`SELECT` statements from the copy contract and from the
 * database's own catalogue, never from a value, so they are quoted rather than
 * bound — and quoting doubles an embedded `"` so a name can never end the
 * identifier early.
 */

export function quoteIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/** `"a", "b", …`, for a column list. */
export function quoteIdents(identifiers: readonly string[]): string {
  return identifiers.map(quoteIdent).join(', ');
}
