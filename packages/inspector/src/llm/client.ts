import { z } from 'zod';

/*
 * OpenAI-compatible Chat Completions over fetch. Temperature 0; retries on
 * 429 / 5xx / network errors; remembers per model when the provider rejects
 * `response_format: json_schema` and then relies on the prompt's own schema
 * plus extraction of the last JSON object from the text.
 */

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolDefinition {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  /** Ask for a structured answer; dropped automatically when the model rejects it. */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  maxTokens?: number;
  /** Aborts this request (in addition to the per-request timeout). */
  signal?: AbortSignal;
}

export interface ChatUsage {
  promptTokens: number;
  /** Prompt tokens the gateway served from its prefix cache (0 when it does not say). */
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
}

export interface ChatResult {
  message: ChatMessage;
  finishReason: string | null;
  usage: ChatUsage;
  /** Wall time including retries and backoff. */
  latencyMs: number;
  attempts: number;
  /** True when response_format json_schema was actually sent and accepted. */
  structured: boolean;
}

export class ChatError extends Error {
  constructor(message: string, readonly status: number | null, readonly retryable: boolean) {
    super(message);
    this.name = 'ChatError';
  }
}

export interface ChatClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  retries?: number;
  backoffMs?: number;
  fetchImpl?: typeof fetch;
}

const zResponse = z.object({
  choices: z.array(z.object({
    message: z.object({
      role: z.string().optional(),
      content: z.string().nullable().optional(),
      tool_calls: z.array(z.object({
        id: z.string().optional(),
        type: z.string().optional(),
        function: z.object({
          name: z.string(),
          arguments: z.union([z.string(), z.record(z.string(), z.unknown())]).nullable().optional(),
        }),
      })).nullable().optional(),
    }),
    finish_reason: z.string().nullable().optional(),
  })).min(1),
  usage: z.object({
    prompt_tokens: z.number().optional(),
    prompt_tokens_details: z.object({ cached_tokens: z.number().nullable().optional() }).nullable().optional(),
    completion_tokens: z.number().optional(),
    completion_tokens_details: z.object({ reasoning_tokens: z.number().nullable().optional() }).nullable().optional(),
  }).nullable().optional(),
});

const SCHEMA_REJECTION = /response_format|json_schema|structured|schema/i;

export class ChatClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly backoffMs: number;
  private readonly fetchImpl: typeof fetch;
  /** Models that rejected json_schema. */
  private readonly schemaRejected = new Set<string>();

  constructor(options: ChatClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 90_000;
    this.retries = options.retries ?? 2;
    this.backoffMs = options.backoffMs ?? 1000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  supportsJsonSchema(model: string): boolean {
    return !this.schemaRejected.has(model);
  }

  async chat(request: ChatRequest): Promise<ChatResult> {
    const started = Date.now();
    let useSchema = request.jsonSchema !== undefined && this.supportsJsonSchema(request.model);
    let attempts = 0;
    let lastError: ChatError | null = null;
    for (let retry = 0; retry <= this.retries; retry++) {
      if (retry > 0) await sleep(this.backoffMs * 2 ** (retry - 1), request.signal);
      attempts++;
      try {
        const result = await this.once(request, useSchema);
        return { ...result, latencyMs: Date.now() - started, attempts, structured: useSchema };
      } catch (error) {
        if (!(error instanceof ChatError)) throw error;
        lastError = error;
        const rejected = error.status === 400 || error.status === 422;
        if (useSchema && rejected && SCHEMA_REJECTION.test(error.message)) {
          this.schemaRejected.add(request.model);
          useSchema = false;
          retry--; // dropping the schema is not a retry
          continue;
        }
        if (!error.retryable || request.signal?.aborted) throw error;
      }
    }
    throw lastError ?? new ChatError('request failed', null, false);
  }

  private async once(request: ChatRequest, useSchema: boolean): Promise<Omit<ChatResult, 'latencyMs' | 'attempts' | 'structured'>> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages,
      temperature: 0,
    };
    if (request.tools && request.tools.length > 0) body.tools = request.tools;
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    if (useSchema && request.jsonSchema) {
      body.response_format = {
        type: 'json_schema',
        json_schema: { name: request.jsonSchema.name, strict: true, schema: request.jsonSchema.schema },
      };
    }
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
        signal,
      });
      text = await response.text();
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      throw new ChatError(`network error (${name})`, null, !request.signal?.aborted);
    }
    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      throw new ChatError(`HTTP ${response.status}: ${text.slice(0, 400)}`, response.status, retryable);
    }
    let parsed: z.infer<typeof zResponse>;
    try {
      parsed = zResponse.parse(JSON.parse(text));
    } catch {
      throw new ChatError(`unparseable response: ${text.slice(0, 200)}`, response.status, true);
    }
    const choice = parsed.choices[0]!;
    const toolCalls: ToolCall[] = (choice.message.tool_calls ?? []).map((call, index) => ({
      id: call.id ?? `call_${index}`,
      type: 'function',
      function: {
        name: call.function.name,
        arguments: typeof call.function.arguments === 'string'
          ? call.function.arguments
          : JSON.stringify(call.function.arguments ?? {}),
      },
    }));
    const usage = parsed.usage;
    return {
      message: {
        role: 'assistant',
        content: choice.message.content ?? null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      finishReason: choice.finish_reason ?? null,
      usage: {
        promptTokens: usage?.prompt_tokens ?? 0,
        cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
        completionTokens: usage?.completion_tokens ?? 0,
        reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? 0,
      },
    };
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/** Extracts the last top-level JSON object from free text (handles fences and reasoning preambles). */
export function extractLastJsonObject(text: string): unknown {
  let last: unknown;
  let found = false;
  let start = text.indexOf('{');
  while (start !== -1) {
    const end = matchingBrace(text, start);
    let next = start + 1;
    if (end !== -1) {
      try {
        last = JSON.parse(text.slice(start, end + 1));
        found = true;
        next = end + 1; // skip the objects nested in this one
      } catch {
        // not JSON at this brace; try the next one
      }
    }
    start = text.indexOf('{', next);
  }
  if (!found) throw new Error('no JSON object in text');
  return last;
}

function matchingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}
