import { readFileSync } from 'node:fs';
import { UsageError, stringOption, type Command } from '../cli-args.js';
import { defaultKbDir } from '../kb/default-dir.js';
import { loadKb } from '../kb/load.js';
import { importImageVerdicts } from '../service/image-verdicts.js';
import { loadConfig } from '../service/config.js';
import { createDb, createPool } from '../store/db.js';
import { runMigrations } from '../store/migrator.js';
import { VerdictStore } from '../store/verdicts.js';

/** `image-verdicts import FILE.jsonl`: loads `by: "image"` verdict lines into the service database. */
export const imageVerdictsCommand: Command = {
  summary: 'import image verdicts (JSONL, the verdict-store format) into the inspector database',
  usage: 'image-verdicts import FILE.jsonl [--config FILE | --database-url URL] [--kb DIR]',
  options: { config: 'string', 'database-url': 'string', kb: 'string' },
  async run(args, io) {
    const [action, file] = args.positional;
    if (action !== 'import' || !file) throw new UsageError('expected: import FILE.jsonl');
    const configFile = stringOption(args, 'config');
    const config = configFile ? loadConfig(configFile) : null;
    const databaseUrl = stringOption(args, 'database-url') ?? config?.databaseUrl ?? process.env.INSPECTOR_DATABASE_URL;
    if (!databaseUrl) throw new UsageError('give --config, --database-url or INSPECTOR_DATABASE_URL');
    const kb = loadKb(stringOption(args, 'kb') ?? config?.kbDir ?? defaultKbDir()).kb;
    const pool = createPool(databaseUrl);
    const db = createDb(pool);
    try {
      await runMigrations(pool);
      const result = await importImageVerdicts(new VerdictStore(db), kb, readFileSync(file, 'utf8'), file);
      io.out(`${result.lines} lines, ${result.added} new image verdicts for ${result.shas.length} binaries (hosts pick them up with their next snapshot)`);
    } finally {
      await db.destroy();
    }
    return 0;
  },
};
