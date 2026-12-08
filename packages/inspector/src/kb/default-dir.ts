import { resolve } from 'node:path';

/** The seed shipped with the package: `kb/` next to `src/` (and next to `dist/`). */
export function defaultKbDir(): string {
  return resolve(__dirname, '../../kb');
}
