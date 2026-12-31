/**
 * Nothing new reads the bank JSON (`connection_transactions.raw_payload`, `.last_synced_payload`, `transactions.metadata`):
 * the columns are going away (budget-wsl8), and what a row was sent as is in the typed tables (`listBankRecords`,
 * `BANK_FIELDS_SQL`, `synced_*`, `bank_text`). Each file below may mention them, this many times, for this reason.
 *
 * It reads the source as text, so it does not see: a column name put together from variables, an alias or a whole row handed on
 * from another file, `metadata` renamed on its way (`metadata: x` in an object, then `x`), nor a new use of a value an allowed
 * file already returns.
 */
import { Glob } from 'bun';
import { expect, test } from 'bun:test';

const ROOT = new URL('../../', import.meta.url).pathname;
const SCANNED = ['api/src', 'api/scripts', 'shared/src', 'client/src', 'admin/src', 'scripts'];

const EXPRESSIONS = 'old renaming expressions are judged on the JSON while it exists';
const BACKFILL = 'fills the columns from the JSON';
const WRITES = 'writes the JSON until it is dropped';
const WIRE = 'the answer keeps the name for older apps; its values are the synced_* columns';
const COPY = 'copies the JSON along with the columns until it is dropped';
const INSTALLED = 'served to installed apps until budget-wsl8 (installed-apps-json.test.ts)';
const INNER = 'inner selects of whole rows, whose JSON columns the outer select does not name';
const PARSED = 'the parsed line of the file in the request, not the stored one';

const ALLOWED: Record<string, { mentions: number; why: string }> = {
  'api/src/budget/store/transfers.ts': { mentions: 7, why: `defines ROW_METADATA_SQL and listRowMetadata: ${EXPRESSIONS}; ${INNER}` },
  'api/src/budget/store/transfer-identity.ts': { mentions: 1, why: INNER },
  'api/src/budget/store/duplicates.ts': { mentions: 1, why: INNER },
  'api/src/budget/index.ts': { mentions: 1, why: 'exports listRowMetadata' },
  'api/src/budget/store/rename-apply.ts': { mentions: 4, why: `${EXPRESSIONS}; setRowPayees ${WRITES}` },
  'api/src/budget/domain/rename-apply.ts': { mentions: 3, why: EXPRESSIONS },
  'api/src/budget/domain/rule-report.ts': { mentions: 1, why: 'shows the owner how the bank wrote a value that no column tells apart' },
  'api/src/budget/domain/rule-shadow.ts': { mentions: 4, why: 'compares the typed rules with the JSON; counts an object once' },
  'shared/src/domain/payee-rule-match.ts': { mentions: 2, why: `the evaluator: ${EXPRESSIONS}` },
  'api/src/budget/domain/rule-wire.ts': { mentions: 2, why: 'the old expression an older app looks for on its Transfers page' },
  'api/src/budget/store/rule-conversion.ts': { mentions: 2, why: 'compares the typed rules with the JSON' },
  'api/src/categorize/group-store.ts': { mentions: 3, why: `${EXPRESSIONS}; withOriginals: ${INSTALLED}` },
  'api/src/budget/domain/transfer-links.ts': { mentions: 1, why: INSTALLED },
  'api/src/connections/ledger-reads.ts': { mentions: 3, why: `getImportMetadata: ${INSTALLED}` },
  'api/src/connections/identity-backfill.ts': { mentions: 15, why: BACKFILL },
  'api/src/connections/identity-report.ts': { mentions: 4, why: 'reports what the JSON has that no column holds, before it is dropped' },
  'api/src/budget/domain/statement-backfill.ts': { mentions: 2, why: BACKFILL },
  'api/src/budget/domain/statement-row.ts': { mentions: 1, why: `${PARSED}; and for the statement backfill` },
  'api/src/budget/store/statement-rows.ts': { mentions: 6, why: BACKFILL },
  'api/src/connections/sync.ts': { mentions: 4, why: WRITES },
  'api/src/budget/routes/transactions.ts': { mentions: 6, why: `last_synced_payload: ${WIRE}; metadata: ${PARSED}` },
  'api/src/budget/store/transactions.ts': { mentions: 2, why: `the bulk import ${WRITES}` },
  'api/src/connections/provider-rows.ts': { mentions: 1, why: 'sidesFromJson: both sides of a payment, until the backfill has gone through the budget' },
  'api/scripts/import-prod/allowlist.ts': { mentions: 2, why: COPY },
  'api/scripts/import-prod/map.ts': { mentions: 8, why: `${WIRE}; ${COPY}` },
  'api/scripts/import-prod/fixture.ts': { mentions: 1, why: WIRE },
  'client/src/budget/data/mapping.ts': { mentions: 4, why: PARSED },
  'client/src/features/import/flow/fileSummary.logic.ts': { mentions: 3, why: PARSED },
  'client/src/features/import/parsers/metadata.ts': { mentions: 1, why: 'an option of the file parser' },
  'shared/src/contracts/budget/outputs.ts': { mentions: 1, why: WIRE },
  'client/src/features/accounts/transactionDetail/TransactionDetailScreen.tsx': { mentions: 1, why: WIRE },
  'client/src/features/accounts/transactionDetail/transactionDetail.logic.ts': { mentions: 1, why: WIRE },
};

/** The two JSON columns by name, what stands for them, and `metadata` as a property, taken apart, or as a column in SQL. */
const JSON_READ = new RegExp(
  [
    String.raw`\braw_payload\b|\blast_synced_payload\b|\bROW_METADATA_SQL\b|\blistRowMetadata\b`,
    // row.metadata, tr.metadata, row?.metadata; not a key in quotes ('rule.metadata') nor a call.
    String.raw`(?<!['"][\w.]*)\.metadata\b(?!\()`,
    String.raw`(?<=[\w)\]])\[['"]metadata['"]\]`,
    // { metadata } and { metadata, … }
    String.raw`(?<=[{,]\s*)metadata(?=\s*(?:,[^()]*)?\})`,
    // metadata->>'x' without an alias, and a bare column in a select list.
    String.raw`(?<![\w.'"])metadata(?=\s*(?:->|#>|@>))`,
    String.raw`(?<=\bselect\b[^\x60;]*(?<!\bas\s+)(?<![\w.'"]))metadata(?=\s*(?:,[^\x60;]*)?\s+from\b)`,
  ].join('|'),
  'gi',
);
const TABLES = String.raw`(?:public\.)?"?(?:connection_transactions|transactions)"?`;

/** Reads of a whole row of the two tables: `alias.*`, `row_to_json(alias)`, `select * from`, `returning *`. The alias is looked up in the file. */
function wholeRows(code: string): number {
  const aliases = [...code.matchAll(new RegExp(String.raw`\b(?:from|join|update|into|using)\s+${TABLES}\s+(?:as\s+)?(?!(?:on|where|set|order|group|limit|left|right|inner|cross|join|values|select|for)\b)([a-z_]\w*)`, 'gi'))].map((m) => m[1]);
  const row = String.raw`(?:connection_transactions|transactions${[...new Set(aliases)].map((alias) => `|${alias}`).join('')})`;
  const forms = [
    String.raw`(?<![\w.])${row}\.\*`,
    String.raw`\b(?:row_to_json|to_jsonb?|jsonb?_agg|jsonb?_build_array|array_agg|hstore)\(\s*${row}\s*[),]`,
    String.raw`\bselect\s+\*\s+from\s+${TABLES}(?!\w)`,
    String.raw`\b(?:update|insert\s+into|delete\s+from)\s+${TABLES}(?!\w)[^\x60;]*\breturning\s+\*`,
  ];
  return code.match(new RegExp(forms.join('|'), 'gi'))?.length ?? 0;
}

const withoutComments = (code: string): string => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)(\/\/|--) .*$/gm, '$1');
/** 'raw_' + 'payload' is raw_payload. */
const joined = (code: string): string => code.replace(/(['"`])\s*\+\s*(['"`])/g, '');

const mentions = (source: string): number => {
  const code = joined(withoutComments(source));
  return (code.match(JSON_READ)?.length ?? 0) + wholeRows(code);
};

test('the bank JSON is read only where it still has to be', async () => {
  const found: Record<string, number> = {};
  for (const dir of SCANNED) {
    for await (const file of new Glob(`${dir}/**/*.{ts,tsx,js,mjs,sh,sql}`).scan(ROOT)) {
      if (/\.test\.tsx?$|\/testing\//.test(file)) continue;
      const n = mentions(await Bun.file(ROOT + file).text());
      if (n > 0) found[file] = n;
    }
  }
  // A new mention: read the typed columns instead. One gone: lower the number here.
  expect(found).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([file, { mentions: n }]) => [file, n])));
});

test.each([
  "select raw_payload->>'x' from connection_transactions",
  "`SELECT t.metadata->>'source'`",
  '`SELECT t.* FROM transactions t`',
  '`select cs.*, 1 from public.connection_transactions AS cs`',
  '`SELECT row_to_json(cs) FROM connection_transactions cs`',
  '`SELECT to_jsonb(x) FROM accounts a JOIN transactions x ON x.account_id = a.id`',
  '`SELECT json_agg(t) FROM transactions t`',
  '`SELECT * FROM transactions WHERE id = $1`',
  '`UPDATE transactions SET memo = $1 WHERE id = $2 RETURNING *`',
  "`SELECT metadata->>'source' FROM transactions`",
  '`SELECT id, metadata FROM transactions`',
  '`SELECT metadata, id FROM transactions`',
  '`SELECT tr.metadata FROM transactions tr`',
  'const m = row.metadata;',
  'const m = rows[0]?.metadata;',
  "const m = row['metadata'];",
  'const { id, metadata } = row;',
  'const { metadata, id } = row;',
  "const column = 'raw_' + 'payload';",
])('the guard sees %s', (code) => {
  expect(mentions(code)).toBe(1);
});

test.each([
  '/** raw_payload */\n// raw_payload\n  -- last_synced_payload\nconst a = 1; // t.metadata',
  "rule.match_type === 'metadata'",
  "const label = t('rule.metadata');",
  'await new Bun.Image(input).metadata()',
  '`SELECT a.*, t.id FROM accounts a JOIN transactions t ON t.account_id = a.id`',
  '`SELECT to_jsonb(t.memo), count(*) FROM transactions t`',
  '`SELECT * FROM categories`',
  "import { parse } from '@shared/domain/metadata-match';",
])('the guard leaves %s alone', (code) => {
  expect(mentions(code)).toBe(0);
});
