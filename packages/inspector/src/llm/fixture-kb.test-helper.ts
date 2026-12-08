import { join } from 'node:path';
import { loadKb } from '../kb/load.js';

/** A small knowledge base (all categories, the families the tests use) loaded with the real loader. */
export const FIXTURE_KB_DIR = join(__dirname, '../__fixtures__/kb');
export const FIXTURE_LOADED = loadKb(FIXTURE_KB_DIR);
export const FIXTURE_KB = FIXTURE_LOADED.kb;
