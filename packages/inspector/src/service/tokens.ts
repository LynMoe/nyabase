import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

/*
 * Credentials: `nyie.<id>.<secret>` (one-time enrollment token) and `nyis.<id>.<secret>` (sensor
 * credential). Only sha256(secret) is stored. The secret is 32 random bytes, base64url (43 chars).
 */

export type TokenKind = 'nyie' | 'nyis';

export interface IssuedToken {
  id: string;
  token: string;
  secretSha256: string;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function issueToken(kind: TokenKind, id: string = randomUUID()): IssuedToken {
  const secret = randomBytes(32).toString('base64url');
  return { id, token: `${kind}.${id}.${secret}`, secretSha256: sha256Hex(secret) };
}

const TOKEN = /^(nyie|nyis)\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{20,128})$/;

export function parseToken(text: string, kind: TokenKind): { id: string; secret: string } | null {
  const match = TOKEN.exec(text);
  if (!match || match[1] !== kind) return null;
  return { id: match[2] as string, secret: match[3] as string };
}

/** Constant-time comparison of a presented secret against the stored sha256. */
export function secretMatches(secret: string, storedSha256: string): boolean {
  const a = Buffer.from(sha256Hex(secret), 'hex');
  const b = Buffer.from(storedSha256.trim(), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
