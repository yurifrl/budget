/** How the other party's name and document are read out of a statement file's cells (rows: api/src/budget/domain/statement-row.ts; rules: `./typed-expression`). */

export const BRANCH_RE = /Ag[êe]ncia:/i;
/**
 * A punctuated CPF or CNPJ. `…` is one character the source cut out (real rows
 * have `***.***.**…-44`): the punctuation around it fixes every position, and
 * with more than one cut the shape no longer fits.
 */
const DOCUMENT_RE = /(?<![\w*•])(?:[\d*•●#Xx…]{3}\.[\d*•●#Xx…]{3}\.[\d*•●#Xx…]{3}-[\d*•●#Xx…]{2}|[\d*•●#Xx…]{2}\.[\dA-Z*•●#…]{3}\.[\dA-Z*•●#…]{3}\/[\dA-Z*•●#…]{4}-[\d*•●#Xx…]{2})(?![\w*•])/;

/** The document inside `value` when it is punctuated as one, a cut character read as hidden. */
export function punctuatedDocument(value: string | null): string | null {
  return DOCUMENT_RE.exec(value ?? '')?.[0].replaceAll('…', '*') ?? null;
}

/** A name ends where a document or the bank account starts (text run together on one line). */
export function cleanName(value: string | null | undefined): string | null {
  let name = value ?? '';
  for (const re of [BRANCH_RE, DOCUMENT_RE]) {
    const at = name.search(re);
    if (at >= 0) name = name.slice(0, at);
  }
  return name.replace(/[\s…–-]+$/, '').trim() || null;
}
