import { randomBytes } from 'node:crypto';

/**
 * A 256-bit random opaque secret, base64url: for anything that must not be
 * guessed (OAuth codes and refresh tokens, sign-in state, one-time codes).
 * Entity ids are not secrets and use `newId()` from `@shared/id` instead.
 */
export const randomToken = (): string => randomBytes(32).toString('base64url');
