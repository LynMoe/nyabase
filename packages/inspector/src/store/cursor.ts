/*
 * Opaque pagination cursors: base64url of the sort key `[timestamp (ISO, ms precision), tiebreaker]`.
 * All sort timestamps are written by the service from JS dates, so ms precision round-trips exactly.
 */

export interface KeysetCursor {
  at: Date;
  key: string;
}

export function encodeCursor(cursor: KeysetCursor): string {
  return Buffer.from(JSON.stringify([cursor.at.toISOString(), cursor.key])).toString('base64url');
}

export function decodeCursor(text: string): KeysetCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(text, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') return null;
    const at = new Date(parsed[0]);
    return Number.isNaN(at.getTime()) ? null : { at, key: parsed[1] };
  } catch {
    return null;
  }
}
