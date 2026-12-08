import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { copyFile, link, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ELF_STATIC_EXTRACTOR, zAnalyzerBatchResponse, type AnalyzerBatchRequest, type AnalyzerBatchResponse } from '../analyzers/contract.js';
import { errorText } from './log.js';

/*
 * The sandboxed static extractor (`nyabase-analyzer`, tools/analyzer): batch JSON on stdin, one result
 * per item on stdout. `AnalyzerRunner` is the seam; the docker implementation runs the production
 * flags from tools/analyzer/README.md, tests use a fake.
 */

export interface AnalyzerItem {
  sha256: string;
  /** The artifact on the host. */
  file: string;
}

export interface AnalyzerRunner {
  run(items: readonly AnalyzerItem[]): Promise<AnalyzerBatchResponse>;
}

export interface DockerAnalyzerOptions {
  docker: string;
  image: string;
  /** Scratch space for the per-batch artifact directories (a 0700 directory). */
  scratchDir: string;
  /** Compiled YARA rule sources (`kb/yara`), or null to skip YARA. */
  yaraDir: string | null;
  timeoutMs: number;
  maxOutputBytes?: number;
}

const DEFAULT_MAX_OUTPUT = 64 * 1024 * 1024;
const STDERR_TAIL = 2000;

/** The exact flags of tools/analyzer/README.md (`Run`), minus the volumes which depend on the batch. */
export function dockerRunArgs(name: string, image: string, artifactsDir: string, yaraDir: string | null): string[] {
  return [
    'run', '--rm', '-i', '--name', name,
    '--network', 'none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--tmpfs', '/tmp:size=512m', '--memory=2g', '--cpus=2',
    '-v', `${artifactsDir}:/artifacts:ro`,
    ...(yaraDir ? ['-v', `${yaraDir}:/yara:ro`] : []),
    image,
  ];
}

export class DockerAnalyzerRunner implements AnalyzerRunner {
  constructor(private readonly options: DockerAnalyzerOptions) {}

  async run(items: readonly AnalyzerItem[]): Promise<AnalyzerBatchResponse> {
    const { options } = this;
    // The container runs as uid 65534: it gets a fresh directory (0755) of hard links to the 0644 artifacts, never the store itself.
    const batchDir = join(options.scratchDir, `batch-${randomUUID()}`);
    await mkdir(batchDir, { recursive: true, mode: 0o755 });
    try {
      for (const item of items) {
        const target = join(batchDir, item.sha256);
        await link(item.file, target).catch(() => copyFile(item.file, target));
      }
      const request: AnalyzerBatchRequest = {
        extractor: ELF_STATIC_EXTRACTOR,
        yaraDir: options.yaraDir ? '/yara' : null,
        items: items.map((i) => ({ sha256: i.sha256, path: `/artifacts/${i.sha256}` })),
      };
      const stdout = await this.exec(batchDir, JSON.stringify(request));
      return zAnalyzerBatchResponse.parse(JSON.parse(stdout));
    } finally {
      await rm(batchDir, { recursive: true, force: true });
    }
  }

  private exec(batchDir: string, stdin: string): Promise<string> {
    const { options } = this;
    const name = `nyabase-inspector-analyzer-${randomUUID().slice(0, 8)}`;
    const maxOutput = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    return new Promise((resolve, reject) => {
      const child = spawn(options.docker, dockerRunArgs(name, options.image, batchDir, options.yaraDir), { stdio: ['pipe', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      let outBytes = 0;
      let stderr = '';
      let failure: Error | null = null;
      const fail = (error: Error): void => {
        failure ??= error;
        spawn(options.docker, ['kill', name], { stdio: 'ignore' }).on('error', () => undefined);
        child.kill('SIGKILL');
      };
      const timer = setTimeout(() => fail(new Error(`analyzer batch timed out after ${options.timeoutMs} ms`)), options.timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes > maxOutput) fail(new Error('analyzer output is too large'));
        else out.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL);
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(new Error(`cannot run ${options.docker}: ${errorText(error)}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (failure) reject(failure);
        else if (code !== 0) reject(new Error(`analyzer exited with ${code}: ${stderr.trim()}`));
        else resolve(Buffer.concat(out).toString('utf8'));
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdin);
    });
  }
}
