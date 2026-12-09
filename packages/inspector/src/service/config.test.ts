import { describe, expect, it } from 'vitest';
import { parseConfig, requirePublicUrl } from './config.js';

const BASE = 'databaseUrl: postgres://x/y\nbackend:\n  url: wss://backend.example/ws/inspector\ndataDir: /var/lib/inspector\n';

describe('config', () => {
  it('applies the documented defaults', () => {
    const c = parseConfig(BASE, {});
    expect(c.listen).toEqual({ address: '127.0.0.1', port: 8480 });
    expect(c.sensor).toEqual({ intervalSeconds: 60, pendingIntervalSeconds: 10 });
    expect(c.artifacts.maxBytes).toBe(20 * 1024 ** 3);
    expect(c.analyzer.concurrency).toBe(1);
    expect(c.model.enabled).toBe(false);
    expect(c.model.autoInvestigate).toBe(false);
    expect(parseConfig(`${BASE}model:\n  enabled: true\n  autoInvestigate: true\n`, {}).model.autoInvestigate).toBe(true);
  });
  it('lets the environment override the file', () => {
    const c = parseConfig(BASE, { INSPECTOR_DATABASE_URL: 'postgres://env/db', INSPECTOR_PORT: '9000', INSPECTOR_BACKEND_URL: 'wss://other/ws/inspector' });
    expect(c.databaseUrl).toBe('postgres://env/db');
    expect(c.listen.port).toBe(9000);
    expect(c.backend.url).toBe('wss://other/ws/inspector');
  });
  it('rejects unknown keys and missing required values', () => {
    expect(() => parseConfig('databaseUrl: x\ndataDir: /d\nbackend:\n  url: u\nsurprise: 1\n', {})).toThrow(/invalid inspector configuration/);
    expect(() => parseConfig('dataDir: /d\n', {})).toThrow(/databaseUrl/);
  });
  it('requires a real public URL for serve instead of a placeholder', () => {
    expect(parseConfig(BASE, {}).publicUrl).toBe('');
    expect(() => requirePublicUrl(parseConfig(BASE, {}))).toThrow(/publicUrl is not set/);
    expect(() => requirePublicUrl(parseConfig(`${BASE}publicUrl: inspector.example\n`, {}))).toThrow(/publicUrl/);
    expect(requirePublicUrl(parseConfig(BASE, { INSPECTOR_PUBLIC_URL: 'https://inspector.example/' }))).toBe('https://inspector.example');
  });
});
