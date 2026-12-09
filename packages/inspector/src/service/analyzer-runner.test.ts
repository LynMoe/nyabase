import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DockerAnalyzerRunner } from './analyzer-runner.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A runner whose `docker` is a script that drains stdin and exits with `code`. */
function runnerExiting(code: number): { runner: DockerAnalyzerRunner; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'analyzer-runner-'));
  dirs.push(dir);
  const docker = join(dir, 'docker');
  writeFileSync(docker, `#!/bin/sh\ncat >/dev/null\necho "fake docker failure" >&2\nexit ${code}\n`);
  chmodSync(docker, 0o755);
  const file = join(dir, 'artifact');
  writeFileSync(file, 'x');
  const runner = new DockerAnalyzerRunner({ docker, image: 'unused', scratchDir: join(dir, 'scratch'), yaraDir: null, timeoutMs: 10_000 });
  return { runner, file };
}

describe('DockerAnalyzerRunner exit codes', () => {
  it.each([125, 126, 127])('reports docker run failure %i as "cannot run" (not the binaries\' fault)', async (code) => {
    const { runner, file } = runnerExiting(code);
    await expect(runner.run([{ sha256: 'a'.repeat(64), file }])).rejects.toThrow(/^cannot run /);
  });

  it.each([1, 137])('reports analyzer exit %i as a batch failure', async (code) => {
    const { runner, file } = runnerExiting(code);
    await expect(runner.run([{ sha256: 'a'.repeat(64), file }])).rejects.toThrow(/^analyzer exited with /);
  });
});
