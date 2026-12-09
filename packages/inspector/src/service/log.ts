/** The service logs through one function so tests can capture or silence it. */
export type Log = (message: string) => void;

export const stderrLog: Log = (message) => {
  process.stderr.write(`${new Date().toISOString()} ${message}\n`);
};

export const silentLog: Log = () => undefined;

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
