/**
 * Entity ids: 11 characters of base64url (`A-Z a-z 0-9 _ -`), 64 random bits,
 * shaped like a YouTube video id (`dQw4w9WgXcQ`).
 *
 * Postgres makes them: every primary key defaults to `public.gen_short_id()`
 * and every id column checks `public.is_short_id()` (api/db/migrations/0001_baseline.sql).
 * `newId()` is the same recipe for code that needs an id before the insert
 * (a restore that wires rows together, a fixture). Both take 8 bytes from a
 * cryptographic source and base64url them without padding, so the last
 * character carries 4 of the 64 bits.
 */
import { z } from './zod';

export const ID_LENGTH = 11;
/** The id as a regex fragment, for patterns that embed one (a route, a cursor). */
export const ID_PATTERN = `[A-Za-z0-9_-]{${ID_LENGTH}}`;
export const ID_RE = new RegExp(`^${ID_PATTERN}$`);

/** Type guard so a passing check narrows `string | undefined` to `string`. */
export function isId(value: string | undefined): value is string {
  return value !== undefined && ID_RE.test(value);
}

export const idSchema = z.string().regex(ID_RE, 'must be an id');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** A fresh id: 8 cryptographically random bytes as unpadded base64url. */
export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  // 64 bits = ten whole 6-bit groups and a final 4-bit group (padded with two zero bits).
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  bits <<= 2n;
  let out = '';
  for (let i = ID_LENGTH - 1; i >= 0; i--) out += ALPHABET[Number((bits >> BigInt(i * 6)) & 63n)];
  return out;
}
