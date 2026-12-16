import { describe, expect, it } from 'vitest';
import {
  normalizeUserEmail,
  OidcClientType,
  oidcIssuerProblem,
  oidcRedirectUriProblem,
  OidcScope,
  userEmailProblem,
  userTagNameProblem,
  zCreateOidcClientRequest,
  zCreateUserRequest,
  zOptionalUserEmail,
  zUpdateOidcClientRequest,
  zUpdateUserRequest,
  zUserTagName,
  zUserTagNames,
} from '../index.js';

describe('user email validation', () => {
  it('normalizes whitespace and case, and clears blank values to null', () => {
    expect(normalizeUserEmail('  Alice@Example.COM ')).toBe('alice@example.com');
    expect(normalizeUserEmail('   ')).toBeNull();
    expect(zOptionalUserEmail.parse('  Bob@Lab.ORG ')).toBe('bob@lab.org');
    expect(zOptionalUserEmail.parse('')).toBeNull();
    expect(zOptionalUserEmail.parse(null)).toBeNull();
  });

  it('rejects malformed email addresses', () => {
    for (const bad of ['not-an-email', 'a@b', '@example.com', 'a@b..com', 'a b@example.com', 'a@example.com\n']) {
      expect(userEmailProblem(bad), bad).not.toBeNull();
      expect(zOptionalUserEmail.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe('user tag validation', () => {
  it('accepts unicode and technical tag names without whitespace or commas', () => {
    for (const good of ['ml-team', '视觉组', '2026_fall', 'ops/sre:1']) {
      expect(userTagNameProblem(good), good).toBeNull();
      expect(zUserTagName.parse(`  ${good} `)).toBe(good);
    }
  });

  it('rejects empty, whitespace-containing, comma-containing or overly long tags', () => {
    for (const bad of ['', 'ml team', 'a,b', 'a'.repeat(65), '\u2800']) {
      expect(userTagNameProblem(bad), bad).not.toBeNull();
      expect(zUserTagName.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe('OIDC URL and client schema validation', () => {
  it('validates canonical OIDC issuer URLs', () => {
    for (const good of ['', 'https://panel.example.org', 'https://panel.example.org:8443', 'http://localhost:3001', 'http://127.0.0.1:13001']) {
      expect(oidcIssuerProblem(good), good).toBeNull();
    }
    for (const bad of [
      'https://panel.example.org/',
      'https://panel.example.org/oidc',
      'https://panel.example.org?a=1',
      'https://user:pass@panel.example.org',
      'http://panel.example.org',
      'not-a-url',
    ]) {
      expect(oidcIssuerProblem(bad), bad).not.toBeNull();
    }
  });

  it('validates exact OIDC redirect URIs', () => {
    for (const good of [
      'https://git.example.org/user/oauth2/nyabase/callback',
      'http://localhost:8080/callback',
      'http://127.0.0.1:41234/cb?provider=nyabase',
    ]) {
      expect(oidcRedirectUriProblem(good), good).toBeNull();
    }
    for (const bad of [
      'http://git.example.org/callback',
      'https://git.example.org/callback#frag',
      'https://*.example.org/callback',
      'javascript:alert(1)',
      'https://u:p@git.example.org/cb',
    ]) {
      expect(oidcRedirectUriProblem(bad), bad).not.toBeNull();
    }
  });

  it('enforces PKCE on public clients and openid in allowedScopes', () => {
    expect(zCreateOidcClientRequest.safeParse({
      name: 'SPA App',
      clientType: OidcClientType.Public,
      redirectUris: ['https://spa.example.org/cb'],
      requirePkce: false,
    }).success).toBe(false);

    expect(zCreateOidcClientRequest.safeParse({
      name: 'No OpenID',
      redirectUris: ['https://app.example.org/cb'],
      allowedScopes: [OidcScope.Profile],
    }).success).toBe(false);

    const parsed = zCreateOidcClientRequest.parse({
      name: 'Grafana',
      redirectUris: ['https://grafana.example.org/login/generic_oauth'],
      allowedScopes: [OidcScope.OpenId, OidcScope.Profile, OidcScope.Email, OidcScope.Groups],
    });
    expect(parsed.clientType).toBe(OidcClientType.Confidential);
    expect(parsed.allowAllUsers).toBe(false);
    expect(parsed.authorizedTagIds).toBeUndefined();
    expect(parsed.authorizedTags).toBeUndefined();
    expect(parsed.authorizedUserIds).toEqual([]);

    expect(zCreateOidcClientRequest.parse({
      name: 'Open App',
      redirectUris: ['https://open.example.org/cb'],
      allowAllUsers: true,
      authorizedTags: ['博士', '硕士'],
    })).toMatchObject({ allowAllUsers: true, authorizedTags: ['博士', '硕士'] });

    expect(zUpdateOidcClientRequest.safeParse({
      expectedRevision: 1,
      allowAllUsers: true,
    }).success).toBe(true);

    expect(zCreateOidcClientRequest.safeParse({
      name: 'Both Tag Styles',
      redirectUris: ['https://app.example.org/cb'],
      authorizedTags: ['博士'],
      authorizedTagIds: ['00000000-0000-4000-8000-000000000001'],
    }).success).toBe(false);

    expect(zUserTagNames.safeParse(['ml', 'ML']).success).toBe(false);
    expect(zCreateUserRequest.safeParse({
      username: 'alice',
      password: 'password-123',
      displayName: 'Alice',
      tags: ['博士'],
      tagIds: ['00000000-0000-4000-8000-000000000001'],
    }).success).toBe(false);
    expect(zUpdateUserRequest.safeParse({ tags: ['博士', '生物'] }).success).toBe(true);
  });
});
