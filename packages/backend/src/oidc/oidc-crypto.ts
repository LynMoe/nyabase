import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type JsonWebKey,
} from 'node:crypto';

export interface GeneratedRsaSigningKey {
  kid: string;
  alg: 'RS256';
  publicJwk: Record<string, unknown>;
  privateKeyPem: string;
}

const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function generateOpaqueToken(prefix: string, byteLength = 32): string {
  return `${prefix}${randomBytes(byteLength).toString('base64url')}`;
}

export function secretPrefix(secret: string): string {
  return secret.slice(0, 12);
}

/** Generate an RSA-2048 signing keypair with an RFC 7638 JWK-thumbprint `kid`. */
export function generateRsaSigningKeyPair(): GeneratedRsaSigningKey {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const rawJwk = createPublicKey(publicKey).export({ format: 'jwk' }) as JsonWebKey;
  if (rawJwk.kty !== 'RSA' || !rawJwk.n || !rawJwk.e) {
    throw new Error('Failed to export RSA public JWK');
  }
  // RFC 7638 §3.2: lexicographically ordered required members for RSA keys.
  const thumbprintInput = JSON.stringify({ e: rawJwk.e, kty: 'RSA', n: rawJwk.n });
  const kid = createHash('sha256').update(thumbprintInput, 'utf8').digest('base64url').slice(0, 16);
  const publicJwk: Record<string, unknown> = {
    kty: 'RSA',
    n: rawJwk.n,
    e: rawJwk.e,
    kid,
    use: 'sig',
    alg: 'RS256',
  };
  return { kid, alg: 'RS256', publicJwk, privateKeyPem: privateKey };
}

function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** Sign a compact JWS JWT with RS256. */
export function signRs256Jwt(
  privateKeyPem: string,
  kid: string,
  payload: Record<string, unknown>,
): string {
  const header = encodeBase64UrlJson({ alg: 'RS256', typ: 'JWT', kid });
  const body = encodeBase64UrlJson(payload);
  const signingInput = `${header}.${body}`;
  const signature = cryptoSign('RSA-SHA256', Buffer.from(signingInput, 'ascii'), privateKeyPem)
    .toString('base64url');
  return `${signingInput}.${signature}`;
}

/** Verify a compact RS256 JWS against a public JWK (used in tests and verification). */
export function verifyRs256Jwt(
  publicJwk: Record<string, unknown>,
  jwt: string,
): { header: Record<string, unknown>; payload: Record<string, unknown> } | null {
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  const [rawHeader, rawPayload, rawSignature] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(rawHeader, 'base64url').toString('utf8')) as Record<string, unknown>;
    payload = JSON.parse(Buffer.from(rawPayload, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (header.alg !== 'RS256') return null;
  const publicKey = createPublicKey({ key: publicJwk as JsonWebKey, format: 'jwk' });
  const valid = cryptoVerify(
    'RSA-SHA256',
    Buffer.from(`${rawHeader}.${rawPayload}`, 'ascii'),
    publicKey,
    Buffer.from(rawSignature, 'base64url'),
  );
  return valid ? { header, payload } : null;
}

/** RFC 7636 S256 code challenge from verifier. */
export function computePkceS256(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!PKCE_VERIFIER_RE.test(verifier)) return false;
  return constantTimeEqual(computePkceS256(verifier), challenge);
}

/** OIDC Core §3.1.3.6 `at_hash` for RS256 (left-most 128 bits of SHA-256). */
export function computeAtHash(accessToken: string): string {
  return createHash('sha256').update(accessToken, 'ascii').digest().subarray(0, 16).toString('base64url');
}

/**
 * Parse RFC 6749 §2.3.1 `Authorization: Basic ...` client credentials.
 * Both username and password are `application/x-www-form-urlencoded` decoded.
 */
export function parseClientBasicAuth(
  header: unknown,
): { clientId: string; clientSecret: string } | null {
  if (typeof header !== 'string') return null;
  const match = /^basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (!match) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(match[1]!, 'base64').toString('utf8');
  } catch {
    return null;
  }
  const separator = decoded.indexOf(':');
  if (separator < 0) return null;
  const rawId = decoded.slice(0, separator);
  const rawSecret = decoded.slice(separator + 1);
  try {
    return {
      clientId: decodeFormComponent(rawId),
      clientSecret: decodeFormComponent(rawSecret),
    };
  } catch {
    return null;
  }
}

function decodeFormComponent(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, '%20'));
}
