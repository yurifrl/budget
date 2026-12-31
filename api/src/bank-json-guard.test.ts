/**
 * Nothing reads or writes the bank JSON (`connection_transactions.raw_payload`, `.last_synced_payload`, `transactions.metadata`),
 * also not in a test: the columns are empty from here on and are dropped next (budget-wsl8). What a row was sent as is in the
 * typed tables (`listBankRecords`, `BANK_FIELDS_SQL`, `synced_*`, `bank_text`). Each file below may write one of the names, this
 * many times, for something else.
 *
 * It reads the source as text, so it does not see: a column name put together from variables, an alias or a whole row handed on
 * from another file, nor `metadata` renamed on its way (`metadata: x` in an object, then `x`).
 */
import { Glob } from 'bun';
import { expect, test } from 'bun:test';

const ROOT = new URL('../../', import.meta.url).pathname;
const SCANNED = ['api/src', 'api/scripts', 'shared/src', 'client/src', 'admin/src', 'scripts'];
const SELF = 'api/src/bank-json-guard.test.ts';

const WIRE = 'the answer keeps the name for older apps; its values are the synced_* columns';
const INNER = 'inner selects of whole rows, whose JSON columns the outer select does not name';
const PARSED = 'the parsed line of the file in the request, not the stored one';

const SAME_ROW = 'compares whole rows of transactions before and after';

const ALLOWED: Record<string, { mentions: number; why: string }> = {
  'api/src/budget/store/transfers.ts': { mentions: 1, why: INNER },
  'api/src/budget/store/transfer-identity.ts': { mentions: 1, why: INNER },
  'api/src/budget/store/duplicates.ts': { mentions: 1, why: INNER },
  'api/src/budget/domain/statement-row.ts': { mentions: 1, why: PARSED },
  'api/src/budget/domain/statement-row.test.ts': { mentions: 1, why: PARSED },
  'api/src/budget/domain/statement-import.ts': { mentions: 2, why: PARSED },
  'api/src/budget/routes/transactions.ts': { mentions: 1, why: WIRE },
  'api/src/budget/routes/metadata-rules.test.ts': { mentions: 1, why: PARSED },
  'api/src/budget/routes/transaction-details.test.ts': { mentions: 1, why: WIRE },
  'api/src/budget/routes/transactions.transfers.test.ts': { mentions: 1, why: SAME_ROW },
  'api/src/budget/routes/transfers.test.ts': { mentions: 3, why: SAME_ROW },
  'api/src/installed-apps-json.test.ts': { mentions: 3, why: `${WIRE}; metadata is always null` },
  'api/scripts/import-prod/allowlist.ts': { mentions: 2, why: 'names the columns a copy leaves out, until they are dropped' },
  'api/scripts/import-prod/map.ts': { mentions: 5, why: WIRE },
  'api/scripts/import-prod/fixture.ts': { mentions: 1, why: WIRE },
  'api/scripts/import-prod/replica.test.ts': { mentions: 1, why: WIRE },
  'client/src/budget/data/mapping.ts': { mentions: 4, why: PARSED },
  'client/src/budget/data/connections.test.ts': { mentions: 2, why: PARSED },
  'client/src/features/import/flow/fileSummary.logic.ts': { mentions: 3, why: PARSED },
  'client/src/features/import/parsers/metadata.ts': { mentions: 1, why: 'an option of the file parser' },
  'client/src/features/import/parsers/metadata.test.ts': { mentions: 9, why: PARSED },
  'client/src/features/accounts/transactionDetail/TransactionDetailScreen.tsx': { mentions: 1, why: WIRE },
  'client/src/features/accounts/transactionDetail/transactionDetail.logic.ts': { mentions: 1, why: WIRE },
  'shared/src/contracts/budget/outputs.ts': { mentions: 1, why: WIRE },
  'shared/src/contracts/budget/transactions.test.ts': { mentions: 1, why: WIRE },
  'shared/src/contracts/budget/rename-rules.test.ts': { mentions: 3, why: PARSED },
};

/**
 * The two JSON columns by name, what stands for them, and `metadata` as a property, taken apart, or as a column in SQL.
 * `(?=metadata)` goes first: a long lookbehind tried at every character is slow.
 */
const JSON_READ = new RegExp(
  [
    String.raw`\braw_payload\b|\blast_synced_payload\b`,
    // row.metadata, tr.metadata, row?.metadata; not a key in quotes ('rule.metadata') nor a call.
    String.raw`(?<!['"][\w.]*)\.metadata\b(?!\()`,
    String.raw`(?<=[\w)\]])\[['"]metadata['"]\]`,
    // { metadata } and { metadata, … }
    String.raw`(?=metadata)(?<=[{,]\s*)metadata(?=\s*(?:,[^()]*)?\})`,
    // metadata->>'x' without an alias, and a bare column in a select list.
    String.raw`(?<![\w.'"])metadata(?=\s*(?:->|#>|@>))`,
    // A write: insert into transactions (id, metadata), set metadata = $1.
    String.raw`(?=metadata)(?<=\binsert\s+into\s+(?:public\.)?transactions\s*\([^)]*(?<![\w.'"]))metadata\b`,
    String.raw`(?=metadata)(?<=\bset\s+(?:[^\x60;]*,\s*)?)metadata(?=\s*=)`,
    String.raw`(?=metadata)(?<=\bselect\b[^\x60;]*(?<!\bas\s+)(?<![\w.'"]))metadata(?=\s*(?:,[^\x60;]*)?\s+from\b)`,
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

test('nothing uses the bank JSON', async () => {
  const found: Record<string, number> = {};
  for (const dir of SCANNED) {
    for await (const file of new Glob(`${dir}/**/*.{ts,tsx,js,mjs,sh,sql}`).scan(ROOT)) {
      if (file === SELF) continue;
      const n = mentions(await Bun.file(ROOT + file).text());
      if (n > 0) found[file] = n;
    }
  }
  // A new mention: use the typed columns instead. One gone: lower the number here.
  expect(found).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([file, { mentions: n }]) => [file, n])));
}, 30_000);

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
  '`INSERT INTO public.transactions (id, metadata, memo) VALUES ($1, $2, $3)`',
  "'update transactions set metadata = $2 where id = $1'",
  '`UPDATE transactions SET memo = $1, metadata = $2`',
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
])('the guard leaves %s alone', (code) => {
  expect(mentions(code)).toBe(0);
});
