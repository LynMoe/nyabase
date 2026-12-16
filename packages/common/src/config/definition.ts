import { z } from 'zod';
import {
  DEFAULT_IMAGE_SOURCE_SERVER,
  SSH_PROXY_SNAPSHOT_STALE_MAX_MS,
  SSH_PROXY_SNAPSHOT_STALE_MIN_MS,
} from '../constants.js';
import { imageSourceServerProblem } from '../protocol/agent.js';
import { oidcIssuerProblem } from '../protocol/oidc.js';

export const DEFAULT_NYABASE_CONFIG_FILE = '/etc/nyabase/config.yaml';

export type ConfigSourceName = 'default' | 'yaml' | 'env' | 'database';
export type ConfigSourceOrder = readonly ConfigSourceName[];
export type ConfigValueKind = 'string' | 'number' | 'boolean' | 'enum';

export interface ConfigFieldDefinition<T = unknown> {
  key: string;
  yamlPath: string;
  env: string;
  defaultValue: T;
  schema: z.ZodType<T>;
  valueKind: ConfigValueKind;
  sourceOrder: ConfigSourceOrder;
  secret: boolean;
  editable: boolean;
  restartRequired: boolean;
  public: boolean;
  label: string;
  description: string;
}

const sourceOrder = ['default', 'yaml', 'env'] as const;

/** The agent pulls only from what this accepts (protocol/agent.ts), so a saved source never fails at pull time. */
function imageSourceServerIssue(value: string, context: z.RefinementCtx): void {
  const problem = imageSourceServerProblem(value);
  if (problem) context.addIssue({ code: z.ZodIssueCode.custom, message: `Expected an HTTPS simplestreams source URL: ${problem}` });
}
const nonEmptyString = z.string().trim().min(1);
const optionalString = z.string().trim();
const developmentJwtSecret = 'change-me-in-production';
const jwtSecret = z.string().trim().refine(
  (value) => value === developmentJwtSecret || value.length >= 32,
  'Expected at least 32 characters',
);
export const MIN_JWT_LIFETIME_MS = 60_000;
export const MAX_JWT_LIFETIME_MS = 24 * 60 * 60_000;
/** `auth.jwtExpiresIn` (`<n>s|m|h|d`) in milliseconds; null when malformed. */
export function jwtLifetimeMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d+)(s|m|h|d)$/.exec(value.trim());
  if (!match) return null;
  const unitMs = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 's' | 'm' | 'h' | 'd'];
  return Number.parseInt(match[1]!, 10) * unitMs;
}
const jwtLifetime = z.string().trim().regex(/^\d+(?:s|m|h|d)$/).refine((value) => {
  const milliseconds = jwtLifetimeMs(value) ?? 0;
  return milliseconds >= MIN_JWT_LIFETIME_MS && milliseconds <= MAX_JWT_LIFETIME_MS;
}, 'Expected a duration between 1 minute and 24 hours');
const adminInitialPassword = z.string().refine(
  (value) => value === '' || (value.length >= 8 && value.length <= 256),
  'Expected an empty value or an 8-256 character password',
);
const proxyToken = z.string().refine(
  (value) => value === '' || /^[A-Za-z0-9_-]{32,1024}$/.test(value),
  'Expected an empty value or a 32-1024 character ASCII token using only letters, digits, _ or -',
);
const ipv4Octet = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const ipv4Address = new RegExp(`^${ipv4Octet}(\\.${ipv4Octet}){3}(/(3[0-2]|[12]?\\d))?$`);
const ipv6Address = /^[0-9a-f:.]*:[0-9a-f:.]*(\/(12[0-8]|1[01]\d|[1-9]?\d))?$/i;
const trustedProxyPresets = new Set(['loopback', 'linklocal', 'uniquelocal']);
const trustedProxies = z.string().trim().refine(
  (value) => value === '' || value.split(',').every((entry) => {
    const candidate = entry.trim();
    return trustedProxyPresets.has(candidate) || ipv4Address.test(candidate) || ipv6Address.test(candidate);
  }),
  'Expected comma-separated IP addresses, CIDRs, or loopback/linklocal/uniquelocal',
);
const port = z.coerce.number().int().min(1).max(65_535);
/** One or more lower-case DNS labels, not an IPv4 address or a single number. */
const sshHostSuffix = z.string().trim().toLowerCase().max(200)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
  .refine((value) => !/^[0-9.]+$/.test(value), 'The suffix must not look like an address');
const positiveInt = z.coerce.number().int().positive();
const positiveDays = z.coerce.number().int().positive();
const nonNegativeInt = z.coerce.number().int().nonnegative();
/** 0 disables the limit; otherwise at least `minimum`, so one edit cannot wipe the audit log. */
const disabledOrAtLeast = (minimum: number) => nonNegativeInt.refine(
  (value) => value === 0 || value >= minimum,
  `Expected 0 (disabled) or at least ${minimum}`,
);
const postgresUrl = z.string().trim().refine(
  (value) => /^postgres(?:ql)?:\/\/[^/\s]+\/[^?\s]+(?:\?.*)?$/.test(value),
  'Expected a PostgreSQL connection URL',
);

const booleanLike = z.union([z.boolean(), z.string(), z.number()]).transform((value, ctx) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'n', 'off'].includes(normalized)) return false;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: 'Expected a boolean value',
  });
  return z.NEVER;
});

function field<T>(definition: Omit<ConfigFieldDefinition<T>, 'sourceOrder'>): ConfigFieldDefinition<T> {
  return { ...definition, sourceOrder };
}

export const controlPlaneConfigDefinitions = [
  field({
    key: 'runtime.nodeEnv',
    yamlPath: 'runtime.nodeEnv',
    env: 'NODE_ENV',
    // Fail closed: the insecure development fallbacks (JWT secret
    // `change-me-in-production`, bootstrap password `admin123`, key encryption
    // falling back to the JWT secret) need an explicit development/test.
    defaultValue: 'production',
    schema: z.enum(['development', 'test', 'production']),
    valueKind: 'enum',
    secret: false,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'Node environment',
    description: 'Runtime environment used for production safety checks. Defaults to production; only an explicit development or test allows the insecure development defaults.',
  }),
  field({
    key: 'server.port',
    yamlPath: 'server.port',
    env: 'PORT',
    defaultValue: 3001,
    schema: port,
    valueKind: 'number',
    secret: false,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'HTTP port',
    description: 'Backend HTTP port.',
  }),
  field({
    key: 'server.listenAddress',
    yamlPath: 'server.listenAddress',
    env: 'LISTEN_ADDRESS',
    // Fail closed: the Backend speaks plain HTTP and belongs behind a TLS edge on the same host.
    defaultValue: '127.0.0.1',
    schema: optionalString,
    valueKind: 'string',
    secret: false,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'HTTP listen address',
    description: 'Address the backend binds (default 127.0.0.1, behind the TLS edge). Use 0.0.0.0 to listen on all interfaces, as the Compose container does.',
  }),
  field({
    key: 'server.corsOrigin',
    yamlPath: 'server.corsOrigin',
    env: 'CORS_ORIGIN',
    defaultValue: '',
    schema: optionalString,
    valueKind: 'string',
    secret: false,
    editable: true,
    restartRequired: true,
    public: false,
    label: 'CORS origin',
    description: 'Allowed browser origin when the frontend is hosted separately.',
  }),
  field({
    key: 'server.trustedProxies',
    yamlPath: 'server.trustedProxies',
    env: 'TRUSTED_PROXIES',
    defaultValue: '',
    schema: trustedProxies,
    valueKind: 'string',
    secret: false,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'Trusted proxies',
    description: 'Comma-separated reverse proxy addresses/CIDRs (or loopback, linklocal, uniquelocal) whose X-Forwarded-For is trusted for client IPs. Empty trusts no proxy.',
  }),
  field({
    key: 'server.logLevel',
    yamlPath: 'server.logLevel',
    env: 'LOG_LEVEL',
    defaultValue: 'log',
    schema: z.enum(['error', 'warn', 'log', 'debug', 'verbose']),
    valueKind: 'enum',
    secret: false,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'Log level',
    description: 'Most verbose backend log level emitted. Levels above it are always included.',
  }),
  field({
    key: 'branding.title',
    yamlPath: 'branding.title',
    env: 'NYABASE_BRAND_TITLE',
    defaultValue: 'nyabase',
    schema: nonEmptyString.max(80),
    valueKind: 'string',
    secret: false,
    editable: true,
    restartRequired: false,
    public: true,
    label: 'Brand title',
    description: 'Product title shown in the login page and sidebar.',
  }),
  field({
    key: 'branding.description',
    yamlPath: 'branding.description',
    env: 'NYABASE_BRAND_DESCRIPTION',
    defaultValue: '开发容器管理平台',
    schema: nonEmptyString.max(160),
    valueKind: 'string',
    secret: false,
    editable: true,
    restartRequired: false,
    public: true,
    label: 'Brand description',
    description: 'Short login-page description.',
  }),
  field({
    key: 'auth.jwtSecret',
    yamlPath: 'auth.jwtSecret',
    env: 'JWT_SECRET',
    defaultValue: developmentJwtSecret,
    schema: jwtSecret,
    valueKind: 'string',
    secret: true,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'JWT secret',
    description: 'Secret used to sign browser and API JWTs.',
  }),
  field({
    key: 'auth.jwtExpiresIn',
    yamlPath: 'auth.jwtExpiresIn',
    env: 'JWT_EXPIRES_IN',
    defaultValue: '15m',
    schema: jwtLifetime,
    valueKind: 'string',
    secret: false,
    editable: true,
    restartRequired: true,
    public: false,
    label: 'JWT lifetime',
    description: 'Access-token lifetime passed to the JWT signer.',
  }),
  field({
    key: 'auth.refreshTokenExpiresDays',
    yamlPath: 'auth.refreshTokenExpiresDays',
    env: 'REFRESH_TOKEN_EXPIRES_DAYS',
    defaultValue: 7,
    schema: positiveDays.max(365),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Refresh token days',
    description: 'Idle timeout in days: a browser session that is not refreshed within this window expires. Each refresh extends it, up to auth.sessionMaxLifetimeDays.',
  }),
  field({
    key: 'auth.sessionMaxLifetimeDays',
    yamlPath: 'auth.sessionMaxLifetimeDays',
    env: 'SESSION_MAX_LIFETIME_DAYS',
    defaultValue: 30,
    schema: positiveDays.max(365),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Session max lifetime days',
    description: 'Absolute lifetime of a browser session in days, counted from login. Refreshing never extends a session past it; the user signs in again. Applies to existing sessions on their next refresh.',
  }),
  field({
    key: 'auth.cookieSecure',
    yamlPath: 'auth.cookieSecure',
    env: 'AUTH_COOKIE_SECURE',
    defaultValue: true,
    schema: booleanLike,
    valueKind: 'boolean',
    secret: false,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'Secure refresh cookie',
    description: 'Mark the HttpOnly refresh-session cookie Secure. Disable only for plain-HTTP development on a non-localhost host.',
  }),
  field({
    key: 'auth.adminInitPassword',
    yamlPath: 'auth.adminInitPassword',
    env: 'ADMIN_INIT_PASSWORD',
    defaultValue: '',
    schema: adminInitialPassword,
    valueKind: 'string',
    secret: true,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'Initial admin password',
    description: 'Password used only when bootstrapping the first admin account.',
  }),
  field({
    key: 'incus.preflightImageAlias',
    yamlPath: 'incus.preflightImageAlias',
    env: 'INCUS_PREFLIGHT_IMAGE_ALIAS',
    defaultValue: '',
    schema: optionalString.max(256),
    valueKind: 'string',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Incus preflight image alias',
    description: 'Fixed simplestreams image alias used by server preflight probes.',
  }),
  field({
    key: 'incus.preflightImageFingerprint',
    yamlPath: 'incus.preflightImageFingerprint',
    env: 'INCUS_PREFLIGHT_IMAGE_FINGERPRINT',
    defaultValue: '',
    schema: optionalString.regex(/^(?:[0-9a-f]{64})?$/i),
    valueKind: 'string',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Incus preflight image fingerprint',
    description: 'Optional immutable image fingerprint used when an alias is not selected.',
  }),
  field({
    key: 'incus.preflightSourceServer',
    yamlPath: 'incus.preflightSourceServer',
    env: 'INCUS_PREFLIGHT_SOURCE_SERVER',
    defaultValue: DEFAULT_IMAGE_SOURCE_SERVER,
    schema: z.string().trim().max(2_048).superRefine(imageSourceServerIssue),
    valueKind: 'string',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Incus preflight image source',
    description: 'HTTPS simplestreams source used for preflight probe images (an internal mirror by IP or internal name is fine).',
  }),
  field({
    key: 'incus.imageSourceServer',
    yamlPath: 'incus.imageSourceServer',
    env: 'INCUS_IMAGE_SOURCE_URL',
    defaultValue: DEFAULT_IMAGE_SOURCE_SERVER,
    schema: optionalString.max(2_048).superRefine((value, context) => {
      if (value !== '') imageSourceServerIssue(value, context);
    }),
    valueKind: 'string',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Incus image assignment source',
    description: 'HTTPS simplestreams source used for managed image pulls (an internal mirror by IP or internal name is fine). Empty falls back to the preflight source.',
  }),
  field({
    key: 'containers.processLimit',
    yamlPath: 'containers.processLimit',
    env: 'CONTAINER_PROCESS_LIMIT',
    defaultValue: 65_536,
    schema: positiveInt.min(64).max(4_194_304),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Container process limit',
    description: 'Maximum processes and threads per container (limits.processes).',
  }),
  field({
    key: 'containers.networkIngressMbit',
    yamlPath: 'containers.networkIngressMbit',
    env: 'CONTAINER_NETWORK_INGRESS_MBIT',
    defaultValue: 1_000,
    schema: positiveInt.min(1).max(400_000),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Container ingress bandwidth',
    description: 'Per-container inbound bandwidth cap in Mbit/s (NIC limits.ingress).',
  }),
  field({
    key: 'containers.networkEgressMbit',
    yamlPath: 'containers.networkEgressMbit',
    env: 'CONTAINER_NETWORK_EGRESS_MBIT',
    defaultValue: 1_000,
    schema: positiveInt.min(1).max(400_000),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Container egress bandwidth',
    description: 'Per-container outbound bandwidth cap in Mbit/s (NIC limits.egress).',
  }),
  field({
    key: 'containers.diskReadMBps',
    yamlPath: 'containers.diskReadMBps',
    env: 'CONTAINER_DISK_READ_MBPS',
    defaultValue: 500,
    schema: positiveInt.min(1).max(100_000),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Container disk read rate',
    description: 'Read rate cap in MB/s on the root disk (limits.read). Applies per backing block device, so local volumes on the same disks share it; volume devices carry no limit of their own.',
  }),
  field({
    key: 'containers.diskWriteMBps',
    yamlPath: 'containers.diskWriteMBps',
    env: 'CONTAINER_DISK_WRITE_MBPS',
    defaultValue: 500,
    schema: positiveInt.min(1).max(100_000),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Container disk write rate',
    description: 'Write rate cap in MB/s on the root disk (limits.write). Applies per backing block device, so local volumes on the same disks share it; volume devices carry no limit of their own.',
  }),
  field({
    key: 'containerScripts.maxConcurrent',
    yamlPath: 'containerScripts.maxConcurrent',
    env: 'CONTAINER_SCRIPTS_MAX_CONCURRENT',
    defaultValue: 8,
    schema: positiveInt.min(1).max(64),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Container script runs at once',
    description: 'Container script runs in progress at once across the platform.',
  }),
  field({
    key: 'containerScripts.maxConcurrentPerServer',
    yamlPath: 'containerScripts.maxConcurrentPerServer',
    env: 'CONTAINER_SCRIPTS_MAX_CONCURRENT_PER_SERVER',
    defaultValue: 2,
    schema: positiveInt.min(1).max(16),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Container script runs at once per server',
    description: 'Container script runs in progress at once on one server.',
  }),
  field({
    key: 'incus.requestTimeoutMs',
    yamlPath: 'incus.requestTimeoutMs',
    env: 'INCUS_REQUEST_TIMEOUT_MS',
    defaultValue: 10_000,
    schema: positiveInt.min(1_000).max(120_000),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Incus request timeout',
    description: 'Bounded timeout for one Incus API request.',
  }),
  field({
    key: 'incus.operationWaitTimeoutMs',
    yamlPath: 'incus.operationWaitTimeoutMs',
    env: 'INCUS_OPERATION_WAIT_TIMEOUT_MS',
    defaultValue: 120_000,
    schema: positiveInt.min(1_000).max(600_000),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Incus operation wait timeout',
    description: 'Bounded wait for an asynchronous Incus operation.',
  }),
  field({
    key: 'database.url',
    yamlPath: 'database.url',
    env: 'DATABASE_URL',
    defaultValue: 'postgresql://nyabase:nyabase@postgres:5432/nyabase',
    schema: postgresUrl,
    valueKind: 'string',
    secret: true,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'PostgreSQL URL',
    description: 'PostgreSQL connection URL for the authoritative control-plane database.',
  }),
  field({
    key: 'database.poolMax',
    yamlPath: 'database.poolMax',
    env: 'DB_POOL_MAX',
    defaultValue: 20,
    schema: positiveInt.max(200),
    valueKind: 'number',
    secret: false,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'PostgreSQL maximum pool size',
    description: 'Maximum number of PostgreSQL connections used by this process.',
  }),
  field({
    key: 'database.idleTimeoutMs',
    yamlPath: 'database.idleTimeoutMs',
    env: 'DB_IDLE_TIMEOUT_MS',
    defaultValue: 30_000,
    schema: positiveInt.min(1_000).max(600_000),
    valueKind: 'number',
    secret: false,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'PostgreSQL idle timeout',
    description: 'Milliseconds before an idle pooled PostgreSQL connection is closed.',
  }),
  field({
    key: 'database.statementTimeoutMs',
    yamlPath: 'database.statementTimeoutMs',
    env: 'DB_STATEMENT_TIMEOUT_MS',
    defaultValue: 30_000,
    schema: positiveInt.min(1_000).max(600_000),
    valueKind: 'number',
    secret: false,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'PostgreSQL statement timeout',
    description: 'Server-side timeout applied to application SQL statements.',
  }),
  field({
    key: 'database.migrationsRun',
    yamlPath: 'database.migrationsRun',
    env: 'DB_MIGRATIONS_RUN',
    defaultValue: true,
    schema: booleanLike,
    valueKind: 'boolean',
    secret: false,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'Run PostgreSQL migrations',
    description: 'Runs pending SQL-first PostgreSQL migrations while holding the migration advisory lock.',
  }),
  field({
    key: 'audit.retentionDays',
    yamlPath: 'audit.retentionDays',
    env: 'AUDIT_RETENTION_DAYS',
    defaultValue: 180,
    schema: disabledOrAtLeast(30),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Audit retention days',
    description: 'Number of days to keep audit logs (at least 30). Set to 0 to disable age-based cleanup.',
  }),
  field({
    key: 'audit.retentionMaxEntries',
    yamlPath: 'audit.retentionMaxEntries',
    env: 'AUDIT_RETENTION_MAX_ENTRIES',
    defaultValue: 100_000,
    schema: disabledOrAtLeast(10_000),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'Audit max entries',
    description: 'Maximum number of audit logs to keep (at least 10000). Set to 0 to disable count-based cleanup.',
  }),
  field({
    key: 'metrics.victoriaMetricsUrl',
    yamlPath: 'metrics.victoriaMetricsUrl',
    env: 'VICTORIA_METRICS_URL',
    defaultValue: 'http://victoriametrics:8428',
    schema: nonEmptyString,
    valueKind: 'string',
    secret: false,
    editable: true,
    restartRequired: true,
    public: false,
    label: 'VictoriaMetrics URL',
    description: 'Base URL of VictoriaMetrics, used for metric ingestion (/api/v1/import/prometheus) and queries.',
  }),
  field({
    key: 'metrics.containerSeriesEnabled',
    yamlPath: 'metrics.containerSeriesEnabled',
    env: 'METRICS_CONTAINER_SERIES_ENABLED',
    defaultValue: true,
    schema: booleanLike,
    valueKind: 'boolean',
    secret: false,
    editable: true,
    restartRequired: true,
    public: false,
    label: 'Container performance series',
    description: 'When false, the control plane drops nyabase_container_* samples after a successful scrape and does not publish Incus disk or network series.',
  }),
  field({
    key: 'http.proxyToken',
    yamlPath: 'http.proxyToken',
    env: 'HTTP_PROXY_TOKEN',
    defaultValue: '',
    schema: proxyToken,
    valueKind: 'string',
    secret: true,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'HTTP proxy token',
    description: 'Bearer token used by the HTTP proxy process to connect to the backend.',
  }),
  field({
    key: 'ssh.keyEncryptionSecret',
    yamlPath: 'ssh.keyEncryptionSecret',
    env: 'SSH_KEY_ENCRYPTION_SECRET',
    defaultValue: '',
    schema: z.string().max(1024),
    valueKind: 'string',
    secret: true,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'SSH key encryption secret',
    description: 'Secret used to encrypt SSH proxy host keys, Incus client private keys, and HTTP-proxy TLS material stored in the database. Required in production; must not fall back to auth.jwtSecret.',
  }),
  field({
    key: 'ssh.proxyToken',
    yamlPath: 'ssh.proxyToken',
    env: 'SSH_PROXY_TOKEN',
    defaultValue: '',
    schema: proxyToken,
    valueKind: 'string',
    secret: true,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'SSH proxy token',
    description: 'Bearer token used by the SSH proxy process to connect to the backend.',
  }),
  field({
    key: 'inspector.token',
    yamlPath: 'inspector.token',
    env: 'INSPECTOR_TOKEN',
    defaultValue: '',
    schema: proxyToken,
    valueKind: 'string',
    secret: true,
    editable: false,
    restartRequired: true,
    public: false,
    label: 'Container inspector token',
    description: 'Bearer token the container inspector uses to connect to /ws/inspector. Empty leaves the inspector link and /admin/inspection/* off (503 INSPECTOR_UNAVAILABLE).',
  }),
  field({
    key: 'ssh.proxyHostSuffix',
    yamlPath: 'ssh.proxyHostSuffix',
    env: 'SSH_PROXY_HOST_SUFFIX',
    defaultValue: 'nya',
    schema: sshHostSuffix,
    valueKind: 'string',
    secret: false,
    editable: true,
    restartRequired: false,
    public: true,
    label: 'SSH container host suffix',
    description:
      'Containers are reached as <name>.<suffix> through the SSH proxy and carry host certificates for that name. Changing it breaks the ssh_config and known_hosts lines users already copied.',
  }),
  field({
    key: 'ssh.proxySnapshotStaleMs',
    yamlPath: 'ssh.proxySnapshotStaleMs',
    env: 'SSH_PROXY_SNAPSHOT_STALE_MS',
    defaultValue: 300_000,
    schema: positiveInt
      .min(SSH_PROXY_SNAPSHOT_STALE_MIN_MS)
      .max(SSH_PROXY_SNAPSHOT_STALE_MAX_MS),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'SSH proxy snapshot staleness',
    description: 'Milliseconds before an SSH proxy snapshot is considered stale (120000-300000).',
  }),
  field({
    key: 'ssh.proxyHistoryRetentionDays',
    yamlPath: 'ssh.proxyHistoryRetentionDays',
    env: 'SSH_PROXY_HISTORY_RETENTION_DAYS',
    defaultValue: 90,
    schema: positiveDays.max(3650),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'SSH connection history retention days',
    description: 'Days SSH proxy connections, channels and refused connections are kept in detail. Older detail is folded into per-day usage, which is kept.',
  }),
  field({
    key: 'oidc.issuer',
    yamlPath: 'oidc.issuer',
    env: 'OIDC_ISSUER',
    defaultValue: '',
    schema: optionalString.max(256).superRefine((value, context) => {
      const problem = oidcIssuerProblem(value);
      if (problem) context.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    }),
    valueKind: 'string',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'OIDC issuer URL',
    description: 'Public canonical origin of this Nyabase panel when acting as an OpenID Connect identity provider (e.g. https://panel.example.org, no path or trailing slash). Empty leaves OIDC IdP disabled.',
  }),
  field({
    key: 'oidc.accessTokenTtlSeconds',
    yamlPath: 'oidc.accessTokenTtlSeconds',
    env: 'OIDC_ACCESS_TOKEN_TTL_SECONDS',
    defaultValue: 3_600,
    schema: positiveInt.min(60).max(86_400),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'OIDC access & ID token lifetime (seconds)',
    description: 'Lifetime in seconds for OIDC access tokens and ID tokens issued to connected applications (60-86400).',
  }),
  field({
    key: 'oidc.refreshTokenTtlDays',
    yamlPath: 'oidc.refreshTokenTtlDays',
    env: 'OIDC_REFRESH_TOKEN_TTL_DAYS',
    defaultValue: 30,
    schema: positiveDays.max(365),
    valueKind: 'number',
    secret: false,
    editable: true,
    restartRequired: false,
    public: false,
    label: 'OIDC refresh token lifetime (days)',
    description: 'Lifetime in days for OIDC refresh tokens issued when offline_access is granted (1-365).',
  }),
] as const satisfies readonly ConfigFieldDefinition[];

export type ControlPlaneConfigDefinition = (typeof controlPlaneConfigDefinitions)[number];
export type ControlPlaneConfigKey = ControlPlaneConfigDefinition['key'];
export const controlPlaneConfigManifest = controlPlaneConfigDefinitions.map((definition) => ({
  key: definition.key,
  yamlPath: definition.yamlPath,
  env: definition.env,
  defaultValue: definition.defaultValue,
  valueKind: definition.valueKind,
  sourceOrder: [...definition.sourceOrder],
  secret: definition.secret,
  editable: definition.editable,
  restartRequired: definition.restartRequired,
  public: definition.public,
  label: definition.label,
  description: definition.description,
}));

export function getControlPlaneConfigDefinition(key: string): ControlPlaneConfigDefinition | undefined {
  return controlPlaneConfigDefinitions.find((definition) => definition.key === key);
}
