import { describe, expect, test } from 'bun:test';

import { bulkPayeeMenu, bulkPayeeOptions, type BulkPayeeSource } from './selectionPayees.logic';

const payee = (id: string, name: string, over: Partial<BulkPayeeSource> = {}): BulkPayeeSource => ({
  id,
  name,
  hidden: false,
  deleted: false,
  transfer_account_id: null,
  ...over,
});

describe('bulkPayeeOptions', () => {
  test('offers visible ordinary payees sorted by shown name', () => {
    const options = bulkPayeeOptions([
      payee('p1', 'Zebra'),
      payee('p2', 'Alpha'),
      payee('p3', 'Hidden', { hidden: true }),
      payee('p4', 'Gone', { deleted: true }),
      payee('p5', 'Transfer : Checking', { transfer_account_id: 'a1' }),
    ]);
    expect(options.map((o) => o.name)).toEqual(['Alpha', 'Zebra']);
  });
});

describe('bulkPayeeMenu', () => {
  const options = bulkPayeeOptions([
    payee('p1', 'Alpha Market'),
    payee('p2', 'Beta Shop'),
    payee('p3', 'Starting Balance'),
  ]);

  test('empty query lists every payee and offers no create row', () => {
    const menu = bulkPayeeMenu(options, '   ');
    expect(menu.items.map((o) => o.name)).toEqual(['Alpha Market', 'Beta Shop', 'Starting Balance']);
    expect(menu.createName).toBeNull();
  });

  test('filters case-insensitively on the stored name', () => {
    const menu = bulkPayeeMenu(options, 'BETA');
    expect(menu.items.map((o) => o.name)).toEqual(['Beta Shop']);
    expect(menu.createName).toBe('BETA');
  });

  test('does not offer create when the query is an existing payee, exact and trimmed', () => {
    expect(bulkPayeeMenu(options, ' beta shop ').createName).toBeNull();
    expect(bulkPayeeMenu(options, 'Alpha Market').createName).toBeNull();
  });

  test('offers create for a new name while still listing partial matches', () => {
    const menu = bulkPayeeMenu(options, ' Alpha ');
    expect(menu.items.map((o) => o.name)).toEqual(['Alpha Market']);
    expect(menu.createName).toBe('Alpha');
  });
});
