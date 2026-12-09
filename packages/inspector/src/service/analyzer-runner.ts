import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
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
  /** `timeoutMs` overrides the batch timeout (the startup version probe uses a short one). */
  run(items: readonly AnalyzerItem[], options?: { timeoutMs?: number }): Promise<AnalyzerBatchResponse>;
  /** Kills the running batch (shutdown): `run` rejects promptly. */
  abort?(): void;
  /** Removes analyzer containers a previous process left behind (startup). */
  removeLeftovers?(): Promise<void>;
}

/** Every analyzer container this service starts is named with this prefix. */
export const ANALYZER_CONTAINER_PREFIX = 'nyabase-inspector-analyzer-';
export const ABORTED_MESSAGE = 'analyzer batch aborted (shutting down)';

export interface DockerAnalyzerOptions {
  docker: string;
  image: string;
  /** Scratch space for the per-batch artifact directories (a 0700 directory). */
  scratchDir: string;
  /** Compiled YARA rule sources (`kb/yara`), or null to skip YARA. */
  yaraDir: string | null;
  timeoutMs: number;
  maxOutputBytes?: number;
  /** Puts an item's plain content at `target` (the artifact store decompresses). Default: hard link or copy of `item.file`. */
  stage?: (item: AnalyzerItem, target: string) => Promise<void>;
}

const DEFAULT_MAX_OUTPUT = 64 * 1024 * 1024;
const STDERR_TAIL = 2000;

/**
 * The KB's YARA rules where the docker daemon can mount them. `docker run -v` names a path on the
 * daemon's host, and the KB may sit inside this service's own container image; the data directory
 * is bind-mounted at the same path on the host and in the container (deploy/docker-compose.yml),
 * so a copy there works either way. Replaced on every start; null when the KB has no rules.
 */
export function stageYaraRules(kbYaraDir: string, dataDir: string): string | null {
  if (!existsSync(kbYaraDir)) return null;
  const rules = readdirSync(kbYaraDir).filter((name) => name.endsWith('.yar')).sort();
  if (rules.length === 0) return null;
  const target = join(dataDir, 'yara');
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true, mode: 0o755 });
  chmodSync(target, 0o755);
  for (const name of rules) {
    copyFileSync(join(kbYaraDir, name), join(target, name));
    chmodSync(join(target, name), 0o644);
  }
  return target;
}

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
  private readonly active = new Set<(error: Error) => void>();

  constructor(private readonly options: DockerAnalyzerOptions) {}

  abort(): void {
    for (const fail of [...this.active]) fail(new Error(ABORTED_MESSAGE));
  }

  async removeLeftovers(): Promise<void> {
    const listed = await new Promise<string>((resolve, reject) => {
      execFile(this.options.docker, ['ps', '-aq', '--filter', `name=${ANALYZER_CONTAINER_PREFIX}`], (error, stdout) => (error ? reject(error) : resolve(stdout)));
    });
    const ids = listed.split('\n').map((l) => l.trim()).filter(Boolean);
    if (ids.length === 0) return;
    await new Promise<void>((resolve, reject) => {
      execFile(this.options.docker, ['rm', '-f', ...ids], (error) => (error ? reject(error) : resolve()));
    });
  }

  async run(items: readonly AnalyzerItem[], runOptions: { timeoutMs?: number } = {}): Promise<AnalyzerBatchResponse> {
    const { options } = this;
    // The container runs as uid 65534: it gets a fresh directory (0755) of plain copies (hard links of raw files, decompressed copies of compressed ones; deleted after the batch), never the store itself.
    const batchDir = join(options.scratchDir, `batch-${randomUUID()}`);
    await mkdir(batchDir, { recursive: true, mode: 0o755 });
    try {
      for (const item of items) {
        const target = join(batchDir, item.sha256);
        if (options.stage) await options.stage(item, target);
        else await link(item.file, target).catch(() => copyFile(item.file, target));
      }
      const request: AnalyzerBatchRequest = {
        extractor: ELF_STATIC_EXTRACTOR,
        yaraDir: options.yaraDir ? '/yara' : null,
        items: items.map((i) => ({ sha256: i.sha256, path: `/artifacts/${i.sha256}` })),
      };
      const stdout = await this.exec(batchDir, JSON.stringify(request), runOptions.timeoutMs ?? options.timeoutMs);
      return zAnalyzerBatchResponse.parse(JSON.parse(stdout));
    } finally {
      await rm(batchDir, { recursive: true, force: true });
    }
  }

  private exec(batchDir: string, stdin: string, timeoutMs: number): Promise<string> {
    const { options } = this;
    const name = `${ANALYZER_CONTAINER_PREFIX}${randomUUID().slice(0, 8)}`;
    const maxOutput = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    return new Promise((resolve, reject) => {
      const child = spawn(options.docker, dockerRunArgs(name, options.image, batchDir, options.yaraDir), { stdio: ['pipe', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      let outBytes = 0;
      let stderr = '';
      let failure: Error | null = null;
      const fail = (error: Error): void => {
        failure ??= error;
        spawn(options.docker, ['rm', '-f', name], { stdio: 'ignore' }).on('error', () => undefined);
        child.kill('SIGKILL');
      };
      this.active.add(fail);
      const timer = setTimeout(() => fail(new Error(`analyzer batch timed out after ${timeoutMs} ms`)), timeoutMs);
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
        this.active.delete(fail);
        reject(new Error(`cannot run ${options.docker}: ${errorText(error)}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        this.active.delete(fail);
        if (failure) reject(failure);
        // 125-127 are docker run's own failures (daemon error, image missing, entrypoint not runnable):
        // "cannot run", so they never count against the binaries in the batch.
        else if (code !== null && code >= 125 && code <= 127) reject(new Error(`cannot run ${options.docker} (exit ${code}): ${stderr.trim()}`));
        else if (code !== 0) reject(new Error(`analyzer exited with ${code}: ${stderr.trim()}`));
        else resolve(Buffer.concat(out).toString('utf8'));
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdin);
    });
  }
}
