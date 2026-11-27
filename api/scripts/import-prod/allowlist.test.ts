/**
 * Tests for the copy allowlist: the table that decides what a replica import
 * reads from production. These are pure invariants — the schema itself is
 * checked against a real migrated database in ./replica.test.ts.
 */
import { describe, expect, test } from 'bun:test';

import {
  COPIED,
  COPIED_BY_TABLE,
  SCOPE_WHERE,
  SKIPPED,
  USERS_TABLE,
  assertSchemaClassified,
} from './allowlist';

/** Every scope variant, so a new one cannot be added without its `where`. */
const SCOPES = ['budget', 'budget-id', 'budget-connections', 'budget-accounts'] as const;

/**
 * Foreign keys that make the copy order matter: the parent row must be written
 * before the child row, or the insert fails inside the transaction.
 */
const PARENT_BEFORE_CHILD: ReadonlyArray<readonly [string, string]> = [
  ['budgets', 'budget_members'],
  ['budgets', 'accounts'],
  ['budgets', 'categories'],
  ['budgets', 'payees'],
  ['budgets', 'transactions'],
  ['connections', 'accounts'],
  ['accounts', 'categories'],
  ['accounts', 'connection_account_backfill'],
  ['accounts', 'transfer_hints'],
  ['category_groups', 'category_bundles'],
  ['category_groups', 'categories'],
  ['category_bundles', 'categories'],
  ['categories', 'category_targets'],
  ['categories', 'assignments'],
  ['categories', 'category_notes'],
  ['payees', 'payee_renaming_rules'],
  ['payees', 'payee_locations'],
  ['payees', 'transfer_payee_former_names'],
  ['txn_repeat_rules', 'transactions'],
  ['transactions', 'subtransactions'],
  ['transactions', 'connection_transactions'],
  ['transactions', 'transfer_links'],
  ['transactions', 'transfer_marks'],
  ['transactions', 'transfer_hints'],
  ['transactions', 'categorize_attempts'],
  ['transactions', 'categorize_decisions'],
  ['transactions', 'category_suggestions'],
  ['scheduled_transactions', 'scheduled_subtransactions'],
];

const order = (table: string): number => COPIED.findIndex((t) => t.table === table);

describe('copy allowlist', () => {
  test('every copied table declares a scope, and every scope has its where', () => {
    for (const scope of SCOPES) expect(SCOPE_WHERE[scope]).toStartWith('');
    for (const table of COPIED) {
      expect(SCOPES).toContain(table.scope);
      expect(SCOPE_WHERE[table.scope]).not.toBe('');
    }
  });

  test('no table is classified twice, and users are read apart', () => {
    const names = [...COPIED.map((t) => t.table), ...SKIPPED.map((t) => t.table), USERS_TABLE];
    expect(names.length).toBe(new Set(names).size);
    expect(COPIED.map((t) => t.table)).not.toContain(USERS_TABLE);
  });

  test('a skipped table always says why', () => {
    for (const skipped of SKIPPED) {
      expect(skipped.reason.trim().length).toBeGreaterThan(20);
    }
  });

  test('an omitted column is never a key or a user reference', () => {
    for (const table of COPIED) {
      for (const column of table.omit ?? []) {
        expect(column).not.toBe('id');
        expect(column).not.toBe('budget_id');
        expect(table.userRefs ?? []).not.toContain(column);
      }
    }
  });

  test('parents are copied before the rows that reference them', () => {
    for (const [parent, child] of PARENT_BEFORE_CHILD) {
      expect(order(parent)).toBeGreaterThanOrEqual(0);
      expect(order(child)).toBeGreaterThan(order(parent));
    }
  });

  test('the lookup agrees with the ordered list', () => {
    expect(Object.keys(COPIED_BY_TABLE).sort()).toEqual(COPIED.map((t) => t.table).sort());
  });

  test('a schema the allowlist fully classifies passes', () => {
    const tables = [USERS_TABLE, ...COPIED.map((t) => t.table), ...SKIPPED.map((t) => t.table)];
    expect(() => assertSchemaClassified(tables)).not.toThrow();
  });

  test('a local table outside the allowlist fails, naming it', () => {
    const tables = [USERS_TABLE, ...COPIED.map((t) => t.table), ...SKIPPED.map((t) => t.table), 'brand_new'];
    expect(() => assertSchemaClassified(tables)).toThrow(/brand_new/);
  });

  test('an allowlist entry the local schema lost fails, naming it', () => {
    const tables = [USERS_TABLE, ...COPIED.map((t) => t.table), ...SKIPPED.map((t) => t.table)].filter(
      (t) => t !== 'transfer_hints',
    );
    expect(() => assertSchemaClassified(tables)).toThrow(/transfer_hints/);
  });

  test('a schema without users fails', () => {
    expect(() => assertSchemaClassified(COPIED.map((t) => t.table))).toThrow(/users/);
  });
});
