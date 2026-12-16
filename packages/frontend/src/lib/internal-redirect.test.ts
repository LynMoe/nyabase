import { describe, expect, it } from 'vitest';
import { sanitizeInternalRedirect } from './auth-session.js';

describe('sanitizeInternalRedirect', () => {
  it('preserves a valid deep link with search and hash', () => {
    expect(sanitizeInternalRedirect('/users/u-1?tab=grants#image')).toBe('/users/u-1?tab=grants#image');
  });

  it('preserves OIDC authorize URLs whose query carries percent-encoded sequences like %25', () => {
    const oidc = '/oidc/authorize?client_id=nyac_1&redirect_uri=https%3A%2F%2Fapp.example%2Fcb&state=a%2520b';
    expect(sanitizeInternalRedirect(oidc)).toBe(oidc);
  });

  it.each([
    'https://evil.example/steal',
    '//evil.example/steal',
    '/\\evil.example/steal',
    '/%2f%2fevil.example/steal',
    '/.//evil.example/steal',
    '/a/..//evil.example/steal',
    '/%2e%2e//evil.example/steal',
    'javascript:alert(1)',
    '/ok\nLocation:https://evil.example',
  ])('rejects an external or ambiguous redirect: %s', (candidate) => {
    expect(sanitizeInternalRedirect(candidate)).toBe('/');
  });
});
