import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  computeAtHash,
  computePkceS256,
  generateRsaSigningKeyPair,
  parseClientBasicAuth,
  signRs256Jwt,
  verifyPkceS256,
  verifyRs256Jwt,
} from './oidc-crypto.js';

describe('OIDC cryptography primitives', () => {
  it('generates an RSA-2048 JWK, signs RS256 JWTs, and detects tampering', () => {
    const key = generateRsaSigningKeyPair();
    expect(key.alg).toBe('RS256');
    expect(key.kid).toHaveLength(16);
    expect(key.publicJwk).toMatchObject({ kty: 'RSA', use: 'sig', alg: 'RS256', kid: key.kid });

    const token = signRs256Jwt(key.privateKeyPem, key.kid, {
      iss: 'https://panel.example.org',
      sub: 'user-1',
      aud: 'client-1',
    });
    const verified = verifyRs256Jwt(key.publicJwk, token);
    expect(verified?.header).toEqual({ alg: 'RS256', typ: 'JWT', kid: key.kid });
    expect(verified?.payload).toMatchObject({ iss: 'https://panel.example.org', sub: 'user-1' });

    const [h, , sig] = token.split('.');
    const tamperedPayload = Buffer.from(JSON.stringify({ iss: 'https://evil.test', sub: 'admin' })).toString('base64url');
    expect(verifyRs256Jwt(key.publicJwk, `${h}.${tamperedPayload}.${sig}`)).toBeNull();
  });

  it('verifies RFC 7636 S256 PKCE challenges and rejects short verifiers', () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const challenge = computePkceS256(verifier);
    expect(challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    expect(verifyPkceS256(verifier, challenge)).toBe(true);
    expect(verifyPkceS256(`${verifier}x`, challenge)).toBe(false);
    expect(verifyPkceS256('too-short', computePkceS256('too-short'))).toBe(false);
  });

  it('computes RS256 at_hash as the left-most 128 bits of SHA-256', () => {
    const token = 'nyo_at_example-access-token-value';
    const expected = createHash('sha256')
      .update(token, 'ascii')
      .digest()
      .subarray(0, 16)
      .toString('base64url');
    const actual = computeAtHash(token);
    expect(actual).toBe(expected);
    expect(Buffer.from(actual, 'base64url')).toHaveLength(16);
    expect(actual).not.toContain('=');
  });

  it('decodes RFC 6749 §2.3.1 Basic Auth with form-urlencoded client credentials', () => {
    const raw = Buffer.from('my%2Bclient:sec%3Aret+with+space').toString('base64');
    expect(parseClientBasicAuth(`Basic ${raw}`)).toEqual({
      clientId: 'my+client',
      clientSecret: 'sec:ret with space',
    });
    expect(parseClientBasicAuth('Bearer abc')).toBeNull();
    expect(parseClientBasicAuth('Basic ' + Buffer.from('no-colon').toString('base64'))).toBeNull();
  });
});
