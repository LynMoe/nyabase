import { requiredOption, type Command } from '../cli-args.js';
import { InspectorApp } from '../service/app.js';
import { loadConfig, loadSecrets } from '../service/config.js';
import { stderrLog } from '../service/log.js';

/** `serve`: the online service (sensor API, processing, analyzer, Backend control link). Runs until SIGINT / SIGTERM. */
export const serveCommand: Command = {
  summary: 'run the online inspector service (shadow mode: decisions are recorded, nothing is enforced)',
  usage: 'serve --config FILE   (env: INSPECTOR_TOKEN; overrides INSPECTOR_DATABASE_URL, INSPECTOR_BACKEND_URL, INSPECTOR_PORT, ...)',
  options: { config: 'string' },
  async run(args, io) {
    const config = loadConfig(requiredOption(args, 'config'));
    const app = new InspectorApp(config, loadSecrets(), stderrLog);
    await app.start();
    io.err('inspector serving; SIGINT / SIGTERM stops it');
    await new Promise<void>((resolve) => {
      let stopping = false;
      const stop = (signal: string): void => {
        if (stopping) return;
        stopping = true;
        stderrLog(`${signal}: shutting down`);
        void app.stop().then(resolve, (error: unknown) => {
          stderrLog(`shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
          resolve();
        });
      };
      process.once('SIGINT', () => stop('SIGINT'));
      process.once('SIGTERM', () => stop('SIGTERM'));
    });
    return 0;
  },
};
