import { describe, expect, it } from 'vitest';
import { json, stripNul } from './db.js';

describe('json / stripNul', () => {
  it('removes NUL from strings and keys at any depth, and leaves everything else alone', () => {
    const value = { 'a\u0000b': ['x\u0000', { n: 1, s: 'ok', t: null }], plain: 'fine' };
    expect(stripNul(value)).toEqual({ ab: ['x', { n: 1, s: 'ok', t: null }], plain: 'fine' });
    expect(json(value)).not.toContain('\\u0000');
    expect(JSON.parse(json(value))).toEqual({ ab: ['x', { n: 1, s: 'ok', t: null }], plain: 'fine' });
    // An escaped backslash followed by "u0000" is text, not a NUL.
    expect(JSON.parse(json({ s: '\\u0000' }))).toEqual({ s: '\\u0000' });
  });
});
