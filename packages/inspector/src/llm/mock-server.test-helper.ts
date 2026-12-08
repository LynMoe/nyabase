import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockReply { status?: number; body: unknown }
export interface MockRequest { body: Record<string, unknown>; authorization: string | undefined }

export interface MockServer {
  baseUrl: string;
  requests: MockRequest[];
  close(): Promise<void>;
}

/** A fake OpenAI-compatible endpoint: `handler(request, index)` decides every reply. */
export async function startMockServer(handler: (request: MockRequest, index: number) => MockReply): Promise<MockServer> {
  const requests: MockRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const request: MockRequest = { body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>, authorization: req.headers.authorization };
      requests.push(request);
      const reply = handler(request, requests.length - 1);
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, requests, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

export function textReply(content: string, usage = { prompt_tokens: 10, completion_tokens: 5 }): MockReply {
  return { body: { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage } };
}

export function toolReply(calls: Array<{ name: string; args: unknown }>): MockReply {
  return {
    body: {
      choices: [{
        message: {
          role: 'assistant', content: null,
          tool_calls: calls.map((c, i) => ({ id: `c${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })),
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 20, completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 3 } },
    },
  };
}

export const VERDICT_JSON = JSON.stringify({
  category: 'tunnel', family: 'frp', confidence: 0.9, rationale: 'Go buildinfo path is frpc.', basis: ['goPath github.com/fatedier/frp/cmd/frpc'], nextProbes: [],
});
