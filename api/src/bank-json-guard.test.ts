/**
 * Nothing new reads the bank JSON (`connection_transactions.raw_payload`, `.last_synced_payload`, `transactions.metadata`):
 * the columns are going away (budget-wsl8), and what a row was sent as is in the typed tables (`listBankRecords`,
 * `BANK_FIELDS_SQL`, `synced_*`, `bank_text`). Each file below may mention them, this many times, for this reason.
 */
import { Glob } from 'bun';
import { expect, test } from 'bun:test';

const ROOT = new URL('../../', import.meta.url).pathname;
const SCANNED = ['api/src', 'api/scripts', 'shared/src', 'client/src', 'admin/src', 'scripts'];

const EXPRESSIONS = 'old renaming expressions are judged on the JSON while it exists';
const BACKFILL = 'fills the columns from the JSON';
const WRITES = 'writes the JSON until it is dropped';
const WIRE = 'the answer keeps the name for older apps; its values are the synced_* columns';
const COPY = 'copies the JSON along with the columns, for the old renaming expressions, until it is dropped';
const INSTALLED = 'served to installed apps until budget-wsl8 (installed-apps-json.test.ts)';
const PARSED = 'the parsed line of the file in the request, not the stored one';

const ALLOWED: Record<string, { mentions: number; why: string }> = {
  'api/src/budget/store/transfers.ts': { mentions: 5, why: `defines ROW_METADATA_SQL and listRowMetadata: ${EXPRESSIONS}` },
  'api/src/budget/index.ts': { mentions: 1, why: 'exports listRowMetadata' },
  'api/src/budget/store/rename-apply.ts': { mentions: 4, why: `${EXPRESSIONS}; setRowPayees ${WRITES}` },
  'api/src/budget/domain/rename-apply.ts': { mentions: 2, why: EXPRESSIONS },
  'api/src/budget/domain/rule-wire.ts': { mentions: 2, why: 'the old expression an older app looks for on its Transfers page' },
  'api/src/budget/store/rule-conversion.ts': { mentions: 2, why: 'proves a converted rule holds for the rows its expression held for' },
  'api/src/categorize/group-store.ts': { mentions: 3, why: `${EXPRESSIONS}; withOriginals: ${INSTALLED}` },
  'api/src/budget/domain/transfer-links.ts': { mentions: 1, why: INSTALLED },
  'api/src/connections/ledger-reads.ts': { mentions: 3, why: `getImportMetadata: ${INSTALLED}` },
  'api/src/connections/identity-backfill.ts': { mentions: 15, why: BACKFILL },
  'api/src/connections/identity-report.ts': { mentions: 4, why: 'reports what the JSON has that no column holds, before it is dropped' },
  'api/src/budget/domain/statement-backfill.ts': { mentions: 2, why: BACKFILL },
  'api/src/budget/store/statement-rows.ts': { mentions: 4, why: BACKFILL },
  'api/src/connections/sync.ts': { mentions: 4, why: WRITES },
  'api/src/budget/routes/transactions.ts': { mentions: 5, why: `last_synced_payload: ${WIRE}; metadata: ${PARSED}` },
  'api/src/budget/store/transactions.ts': { mentions: 2, why: `the bulk import ${WRITES}` },
  'api/src/connections/provider-rows.ts': { mentions: 1, why: 'sidesFromJson: both sides of a payment, until the backfill has gone through the budget' },
  'api/scripts/import-prod/allowlist.ts': { mentions: 2, why: COPY },
  'api/scripts/import-prod/map.ts': { mentions: 8, why: `${WIRE}; ${COPY}` },
  'api/scripts/import-prod/fixture.ts': { mentions: 1, why: WIRE },
  'shared/src/contracts/budget/outputs.ts': { mentions: 1, why: WIRE },
  'client/src/features/accounts/transactionDetail/TransactionDetailScreen.tsx': { mentions: 1, why: WIRE },
  'client/src/features/accounts/transactionDetail/transactionDetail.logic.ts': { mentions: 1, why: WIRE },
};

/** The two JSON columns by name, what stands for them, and `metadata` read off a row. */
const JSON_READ = /\braw_payload\b|\blast_synced_payload\b|\bROW_METADATA_SQL\b|\blistRowMetadata\b|\b(?:t|r|x|tx|txn|transaction|transactions)\.metadata\b/g;

const withoutComments = (code: string): string => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)(\/\/|--) .*$/gm, '$1');

const mentions = (code: string): number => withoutComments(code).match(JSON_READ)?.length ?? 0;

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

test('the guard sees a new reader, and no comment', () => {
  expect(mentions("select raw_payload->>'x' from connection_transactions")).toBe(1);
  expect(mentions("`SELECT t.metadata->>'source'`")).toBe(1);
  expect(mentions('/** raw_payload */\n// raw_payload\n  -- last_synced_payload\nconst a = 1; // t.metadata')).toBe(0);
});
