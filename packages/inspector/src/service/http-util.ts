import { createWriteStream } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  res.end(text);
}

export function sendNoContent(res: ServerResponse): void {
  res.writeHead(204, { 'cache-control': 'no-store' });
  res.end();
}

export function sendError(res: ServerResponse, error: HttpError): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  // The request body may be unread: do not keep the connection.
  res.setHeader('connection', 'close');
  sendJson(res, error.status, { code: error.code, message: error.message });
}

export function bearerOf(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer (\S+)$/.exec(header) : null;
  return match ? (match[1] as string) : null;
}

/** The request body as a byte stream with `Content-Encoding` undone; identity and gzip only. */
function decodedBody(req: IncomingMessage): NodeJS.ReadableStream {
  const encoding = (req.headers['content-encoding'] ?? 'identity').toString().toLowerCase();
  if (encoding === 'identity') return req;
  if (encoding !== 'gzip') throw new HttpError(415, 'UNSUPPORTED_ENCODING', `Content-Encoding ${encoding} is not supported`);
  const gunzip = createGunzip();
  req.on('error', (error) => gunzip.destroy(error));
  req.pipe(gunzip);
  return gunzip;
}

/** Counts bytes of the wire body (before decompression) and aborts when it exceeds the cap. */
function capWire(req: IncomingMessage, maxBytes: number): void {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `body exceeds ${maxBytes} bytes`);
  let seen = 0;
  req.on('data', (chunk: Buffer) => {
    seen += chunk.length;
    if (seen > maxBytes) req.destroy(new HttpError(413, 'PAYLOAD_TOO_LARGE', `body exceeds ${maxBytes} bytes`));
  });
}

function asHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  return new HttpError(400, 'BAD_BODY', `cannot read the request body: ${error instanceof Error ? error.message : String(error)}`);
}

/** Reads a JSON body; `maxBytes` bounds both the wire size and the decompressed size, the latter while streaming. */
export async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  try {
    capWire(req, maxBytes);
    const stream = decodedBody(req);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      if (size > maxBytes) {
        req.destroy();
        throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `body exceeds ${maxBytes} bytes after decompression`);
      }
      chunks.push(buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    } catch {
      throw new HttpError(400, 'BAD_JSON', 'the body is not valid JSON');
    }
  } catch (error) {
    throw asHttpError(error);
  }
}

/** Streams a body to `file`, at most `maxBytes` (decompressed). Removes the file on failure. */
export async function saveBody(req: IncomingMessage, file: string, maxBytes: number): Promise<number> {
  let size = 0;
  try {
    capWire(req, maxBytes);
    const sink = createWriteStream(file, { mode: 0o600 });
    await pipeline(decodedBody(req) as NodeJS.ReadableStream & AsyncIterable<Buffer>, async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > maxBytes) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `body exceeds ${maxBytes} bytes after decompression`);
        yield chunk;
      }
    }, sink);
    return size;
  } catch (error) {
    await rm(file, { force: true });
    throw asHttpError(error);
  }
}
