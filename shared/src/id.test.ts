import { describe, expect, test } from 'bun:test';

import { ID_RE, idSchema, isId, newId } from './id';

describe('ids', () => {
  test('a new id is 11 base64url characters', () => {
    for (let i = 0; i < 200; i++) expect(newId()).toMatch(ID_RE);
  });

  test('new ids do not repeat', () => {
    const ids = new Set(Array.from({ length: 5000 }, newId));
    expect(ids.size).toBe(5000);
  });

  test('the last character carries 4 bits, like the database recipe (base64 of 8 bytes)', () => {
    // 8 bytes base64-encoded leave the last character's two low bits zero: A, E, I, M, Q, ...
    const last = new Set(Array.from({ length: 2000 }, () => newId().at(-1)!));
    for (const c of last) expect('AEIMQUYcgkosw048').toContain(c);
  });

  test('the schema and the guard accept ids and refuse anything else', () => {
    expect(isId('dQw4w9WgXcQ')).toBe(true);
    expect(isId('-_aZ09-_aZ0')).toBe(true);
    expect(idSchema.safeParse('dQw4w9WgXcQ').success).toBe(true);
    for (const bad of ['', 'dQw4w9WgXc', 'dQw4w9WgXcQQ', 'dQw4w9WgX+Q', 'dQw4w9WgX/Q', 'dQw4w9WgX=Q', ['aaaaaaaa', '0000', '0000', '0000', '000000000001'].join('-')]) {
      expect(isId(bad)).toBe(false);
      expect(idSchema.safeParse(bad).success).toBe(false);
    }
    expect(isId(undefined)).toBe(false);
  });
});
