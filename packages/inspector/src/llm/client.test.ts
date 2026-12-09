import { afterEach, describe, expect, it } from 'vitest';
import { ChatClient, ChatError, extractLastJsonObject } from './client.js';
import { parseEnvText, loadGatewayEnv, envPathFromArgv } from './env.js';
import { startMockServer, textReply, type MockServer } from './mock-server.test-helper.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let server: MockServer | null = null;
afterEach(async () => { await server?.close(); server = null; });

const request = { model: 'm', messages: [{ role: 'user' as const, content: 'hi' }] };

describe('ChatClient', () => {
  it('sends auth, temperature 0 and counts usage including reasoning', async () => {
    server = await startMockServer(() => ({
      body: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 11, prompt_tokens_details: { cached_tokens: 8 }, completion_tokens: 7, completion_tokens_details: { reasoning_tokens: 4 } } },
    }));
    const client = new ChatClient({ baseUrl: server.baseUrl, apiKey: 'sekret' });
    const result = await client.chat(request);
    expect(result.message.content).toBe('ok');
    expect(result.usage).toEqual({ promptTokens: 11, cachedTokens: 8, completionTokens: 7, reasoningTokens: 4 });
    expect(server.requests[0]!.authorization).toBe('Bearer sekret');
    expect(server.requests[0]!.body.temperature).toBe(0);
  });

  it('retries 429 and 5xx with backoff, then succeeds', async () => {
    server = await startMockServer((_r, i) => (i === 0 ? { status: 429, body: 'slow down' } : i === 1 ? { status: 502, body: 'bad gateway' } : textReply('fine')));
    const client = new ChatClient({ baseUrl: server.baseUrl, apiKey: 'k', backoffMs: 5 });
    const result = await client.chat(request);
    expect(result.message.content).toBe('fine');
    expect(result.attempts).toBe(3);
  });

  it('gives up after two retries and does not leak the key in the error', async () => {
    server = await startMockServer(() => ({ status: 500, body: 'boom' }));
    const client = new ChatClient({ baseUrl: server.baseUrl, apiKey: 'sekret-key', backoffMs: 1 });
    const error = await client.chat(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChatError);
    expect((error as Error).message).not.toContain('sekret-key');
    expect(server.requests).toHaveLength(3);
  });

  it('does not retry other 4xx', async () => {
    server = await startMockServer(() => ({ status: 401, body: 'nope' }));
    const client = new ChatClient({ baseUrl: server.baseUrl, apiKey: 'k', backoffMs: 1 });
    await expect(client.chat(request)).rejects.toThrow(/401/);
    expect(server.requests).toHaveLength(1);
  });

  it('retries network errors', async () => {
    const client = new ChatClient({ baseUrl: 'http://127.0.0.1:1', apiKey: 'k', backoffMs: 1, retries: 1 });
    await expect(client.chat(request)).rejects.toThrow(/network error/);
  });

  it('falls back from json_schema when the provider rejects it, and remembers', async () => {
    server = await startMockServer((req) => (req.body.response_format
      ? { status: 400, body: { error: { message: "response_format type 'json_schema' is not supported" } } }
      : textReply('{"a":1}')));
    const client = new ChatClient({ baseUrl: server.baseUrl, apiKey: 'k', backoffMs: 1 });
    const schema = { name: 'x', schema: { type: 'object' } };
    const first = await client.chat({ ...request, jsonSchema: schema });
    expect(first.structured).toBe(false);
    expect(client.supportsJsonSchema('m')).toBe(false);
    expect(server.requests).toHaveLength(2);
    await client.chat({ ...request, jsonSchema: schema });
    expect(server.requests).toHaveLength(3); // no second probe
    expect(server.requests[2]!.body.response_format).toBeUndefined();
  });

  it('sends json_schema when supported', async () => {
    server = await startMockServer(() => textReply('{}'));
    const client = new ChatClient({ baseUrl: server.baseUrl, apiKey: 'k' });
    const result = await client.chat({ ...request, jsonSchema: { name: 'x', schema: { type: 'object' } } });
    expect(result.structured).toBe(true);
    expect((server.requests[0]!.body.response_format as { type: string }).type).toBe('json_schema');
  });
});

describe('extractLastJsonObject', () => {
  it('takes the last object, ignoring prose, fences and nested braces', () => {
    expect(extractLastJsonObject('think {"a":1} then\n```json\n{"b":{"c":"}"}}\n```')).toEqual({ b: { c: '}' } });
    expect(() => extractLastJsonObject('no json here')).toThrow();
  });
});

describe('env file', () => {
  it('parses KEY=VALUE and never echoes values in errors', () => {
    expect(parseEnvText('# c\nexport A="x y"\nB=2\n')).toEqual({ A: 'x y', B: '2' });
    const dir = mkdtempSync(join(tmpdir(), 'env-'));
    const path = join(dir, 'e.env');
    writeFileSync(path, 'LITELLM_API_KEY=topsecret\n');
    expect(() => loadGatewayEnv(path)).toThrow(/LITELLM_BASE_URL/);
    try { loadGatewayEnv(path); } catch (e) { expect((e as Error).message).not.toContain('topsecret'); }
    writeFileSync(path, 'LITELLM_BASE_URL=http://h/\nLITELLM_API_KEY=k\n');
    expect(loadGatewayEnv(path)).toEqual({ baseUrl: 'http://h', apiKey: 'k' });
    expect(envPathFromArgv(['x', '--env', path])).toBe(path);
  });
});
