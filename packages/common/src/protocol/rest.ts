import {
  ContainerPhase,
  ContainerPowerIntent,
  ContainerStatus,
  IntentKind,
  IntentResourceType,
  IntentStatus,
  PreflightStatus,
  ResourceLifecyclePhase,
  Role,
  RootPlacement,
  ServerStatus,
  UserStatus,
} from '../enums.js';
import type {
  LocalVolumeScope,
  NodeMetricsHealth,
  PreflightReport,
} from './rest-schema.js';
import type { DataDiskUsageDto } from './grants.js';
import type {
  SharedBackendExecutorDto,
  StorageDiscoverIssueDto,
  StoragePoolCapabilityDto,
} from './storage-pools.js';
import type { GpuContainerState, GpuHealthDto } from '../gpu/dto.js';
import type { ConfigSourceName, ConfigValueKind } from '../config/definition.js';
import type { SshProxyLineDto } from './ssh-proxy.js';
import type { UserTagSummaryDto } from './oidc.js';

export type {
  AddSshKeyRequest,
  RotateServerEnrollmentRequest,
  CreateContainerRequest,
  AddCatalogImageRequest,
  CreateImageRequest,
  CreateIpPoolRequest,
  CreateServerRequest,
  CreateSharedBackendRequest,
  CreateUserRequest,
  ErrorResponse,
  CreateExecSessionRequest,
  IntentListQuery,
  ListScope,
  ListSharedVolumesQuery,
  LocalVolumeScope,
  LoginRequest,
  PatchContainerLimitsRequest,
  PatchContainerRootSizeRequest,
  PatchContainerNameRequest,
  PatchImageRequest,
  PatchIpPoolRequest,
  PatchServerRequest,
  PatchSharedBackendRequest,
  PatchSharedBackendExecutorRequest,
  PatchStoragePoolRequest,
  DiscoverSharedExecutorsRequest,
  PatchSystemSettingsRequest,
  PreflightReport,
  PutImageAssignmentRequest,
  PutServerGrantRequest,
  PatchServerGrantRequest,
  GrantBundleQuotas,
  CreateGrantBundleRequest,
  PreviewGrantBundleRequest,
  PatchGrantBundleRequest,
  ServerGrantOverrides,
  PutSharedBackendGrantRequest,
  GrantDataDisk,
  StorageMountPreviewRequest,
  RetryIntentRequest,
  RotateRefreshTokenRequest,
  RunPreflightRequest,
  ServerNetworkFields,
  SharedVolumeScope,
  UpdateUserRequest,
  VolumeScope,
} from './rest-schema.js';

export interface ExecSessionResponse {
  sessionId: string;
  consoleUrl: string;
  expiresAt: string;
}

export interface CursorPaginatedResponse<T> {
  items: T[];
  nextCursor: string | null;
}

/** The refresh secret travels only in the HttpOnly `nyabase_refresh` cookie. */
export interface LoginResponse {
  accessToken: string;
  user: UserDto;
}

export interface UserDto {
  id: string;
  username: string;
  displayName: string;
  email: string | null;
  status: UserStatus;
  createdAt: string;
  role: Role;
  /** The administrators' note on the user; only in user-admin views, never in your own session. */
  note?: string | null;
  /** Tags assigned to the user; only in user-admin views. */
  tags?: UserTagSummaryDto[];
  /** The last password login, null when none is known; only in user-admin views. */
  lastLoginAt?: string | null;
  /**
   * The last use of the web panel (a login or a session refresh, so within about
   * the access token's lifetime), null when none is known; only in user-admin views.
   */
  lastActiveAt?: string | null;
  /**
   * Only in your own session (login / refresh / `GET /auth/me`): an administrator
   * created the account or reset its password, and the UI requires a new one.
   */
  mustChangePassword?: boolean;
}

export interface SshPublicKeyDto {
  id: string;
  name: string;
  keyText: string;
  createdAt: string;
}

export interface PublicSettingsDto {
  branding: {
    title: string;
    description: string;
  };
}

export interface SystemSettingFieldDto {
  key: string;
  yamlPath: string;
  env: string;
  valueKind: ConfigValueKind;
  effectiveValue: unknown;
  source: ConfigSourceName;
  yamlValue: unknown;
  envValuePresent: boolean;
  defaultValue: unknown;
  secret: boolean;
  /** Editable online: false when env-overridden. */
  editable: boolean;
  restartRequired: boolean;
  public: boolean;
  label: string;
  description: string;
}

export interface SystemSettingsDto {
  revision: number;
  configFile: string;
  fields: SystemSettingFieldDto[];
  editable: SystemSettingFieldDto[];
  readOnly: SystemSettingFieldDto[];
  publicSettings: PublicSettingsDto;
}

/**
 * An administrator's request acts as the user with this id: same session,
 * the target's permissions, audited as done by the administrator for them.
 */
export const ACT_AS_HEADER = 'x-nyabase-act-as';

export interface AuditResourceSnapshotDto {
  id: string | null;
  type: string | null;
  name: string | null;
  labels?: Record<string, string | number | boolean | null>;
}

export interface AuditLogDto {
  id: string;
  actorId: string | null;
  actorName: string | null;
  actorUsername: string | null;
  actorSnapshot: AuditResourceSnapshotDto | null;
  /** The administrator who acted as `actor` (`X-Nyabase-Act-As`); null otherwise. */
  impersonatorId: string | null;
  impersonatorName: string | null;
  impersonatorUsername: string | null;
  action: string;
  targetId: string | null;
  targetType: string | null;
  targetName: string | null;
  targetSnapshot: AuditResourceSnapshotDto | null;
  related: AuditResourceSnapshotDto[];
  payload: unknown;
  ts: string;
}

export type AuditListResponse = OffsetPaginatedResponse<AuditLogDto>;

export interface OffsetPaginatedResponse<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

/** The Backend's last SSH proxy snapshot build (`GET /admin/ssh-proxy/status`). */
export interface SshProxySnapshotSummaryDto {
  generation: number;
  builtAt: string | null;
  /** Encoded size against the hard cap; a build over the cap fails and the proxies keep the last one. */
  bytes: number;
  maxBytes: number;
  users: number;
  routes: number;
  /** Set when the most recent build failed; the counts above are from the last good build. */
  failedAt: string | null;
  error: string | null;
}

/** `GET /users/:id/ssh-client-config` (yourself only): reach every container as `<name>.<hostSuffix>`. */
export interface SshClientConfigDto {
  hostSuffix: string;
  /** The proxy's public addresses in the administrators' order; empty until one is added. */
  lines: SshProxyLineDto[];
  /** The proxy's host key (`ssh-ed25519 …`), the same on every line. */
  proxyHostKey: string;
  /** Your host CA (`ssh-ed25519 …`); it signs only your containers' host keys. */
  hostCertificateAuthority: string;
  /** Ready to paste into ~/.ssh/known_hosts, covering every line; null without one. */
  knownHosts: string | null;
}

export interface SshProxyHostKeySummaryDto {
  publicKey: string | null;
  fingerprint: string | null;
  generation: number | null;
  rotatedAt: string | null;
}

export interface ServerSystemPoolDto {
  id: string;
  /** Display name, else the Incus name. */
  name: string;
}

export interface ServerDto {
  id: string;
  name: string;
  slug: string;
  incusVersion: string | null;
  apiExtensions: string[];
  /** How new root disks pick among the system pools. */
  rootPlacement: RootPlacement;
  /** Random placement keeps a user's next root disk on the pool holding most of their live ones. */
  rootPlacementSticky: boolean;
  /** Pools with the system disk role, by Incus name. */
  systemPools: ServerSystemPoolDto[];
  storageOvercommitRatio: number;
  parentInterface: string;
  dnsServers: string[];
  gpuEnabled: boolean;
  gpuHealth: GpuHealthDto;
  status: ServerStatus;
  lastSeenAt: string | null;
  lastError: string | null;
  revision: number;
  preflightStatus: PreflightStatus;
  preflightCheckedAt: string | null;
  preflightReport: PreflightReport | null;
  agent: ServerAgentDto;
  metricsHealth: NodeMetricsHealthDto;
  /** Logical CPUs no container is pinned to. */
  reservedCpus: number[];
  /** Logical CPU topology from the last inventory refresh; null until the agent reported it. */
  cpuTopology: ServerCpuDto[] | null;
  createdAt: string;
  updatedAt: string;
}

export interface ServerAgentDto {
  /** True while the host agent holds its control connection. */
  connected: boolean;
  /** True once an agent exchanged an enrollment token for its credential. */
  enrolled: boolean;
  version: string | null;
  hostname: string | null;
  connectedAt: string | null;
  /** Expiry of the outstanding enrollment token, if one was issued and not yet used. */
  enrollmentExpiresAt: string | null;
  /** ipv6Guard, firewall (FirewallSyncState): live from the agent, null while disconnected; guests need both. */
  ipv6Guard: { present: boolean; error: string | null } | null;
  firewall: { state: 'synced' | 'pending' | 'failed'; error: string | null } | null;
}

export interface ServerCpuDto {
  id: number;
  core: number;
  socket: number;
  numa: number;
}

/** A one-time agent enrollment token; shown once, only its digest is stored. */
export interface ServerEnrollmentDto {
  enrollmentToken: string;
  expiresAt: string;
}

export interface CreatedServerDto extends ServerDto {
  enrollment: ServerEnrollmentDto;
}

export interface UserServerDto {
  id: string;
  name: string;
  slug: string;
  status: ServerStatus;
  lastSeenAt: string | null;
  preflightStatus: PreflightStatus;
  gpuEnabled: boolean;
}

export interface NodeMetricsHealthDto extends NodeMetricsHealth {}

export interface SharedBackendExecutorDiscoverResult {
  executors: SharedBackendExecutorDto[];
  identityConflicts: StorageDiscoverIssueDto[];
}

export interface SharedBackendDto {
  id: string;
  name: string;
  displayName: string | null;
  /** Infrastructure details: empty (`''` / `[]` for serverIds) outside the admin view. */
  identityKey: string;
  cephFsid: string;
  totalBytes: number | null;
  usedBytes: number | null;
  overcommitRatio: number;
  /** Shown to users next to their volume on the backend; null = none. */
  note: string | null;
  /** Where every user's volume on the backend mounts; null = not enabled. */
  mountPath: string | null;
  /** A backend under maintenance is left out of every container. */
  maintenance: boolean;
  serverIds: string[];
  /** True when any registered shareable cephfs pool's server is online. */
  hasOnlineExecutor: boolean;
  /** Admin GET list/get only; omit the key on user GET. */
  executors?: SharedBackendExecutorDto[];
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface IpPoolDto {
  id: string;
  name: string;
  /** LAN CIDR used for guest prefix and claim network_key. */
  cidr: string;
  /** Subnet inside cidr from which container addresses are allocated. */
  allocationCidr: string;
  gateway: string;
  reservedIps: string[];
  serverIds: string[];
  allocatedCount: number;
  usableCount: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * `blocked`: the mount path already holds files in the container, so the
 * volume is not mounted over them; it mounts on a later pass once the path is
 * empty or gone.
 */
export type VolumeBindState = 'attaching' | 'attached' | 'detaching' | 'blocked';

export interface VolumeDto {
  id: string;
  ownerId: string;
  poolId: string;
  /** displayName or Incus pool name; UI must not fall back to the pool UUID. */
  poolName: string;
  serverId: string;
  name: string;
  incusName: string;
  sizeBytes: number;
  usedBytes: number | null;
  scope: LocalVolumeScope;
  /** The disk's mount path in containers; null once the disk is no longer enabled. */
  mountPath: string | null;
  /** Pool capability descriptor; UI must not hardcode driver tables. */
  capability: StoragePoolCapabilityDto;
  lifecyclePhase: ResourceLifecyclePhase;
  revision: number;
  observedRevision: number | null;
  needsAttention: boolean;
  failureCode: string | null;
  createdAt: string;
  updatedAt: string;
  /** Current mounts; populated in list/get without per-row queries. */
  attachments: VolumeAttachmentSummaryDto[];
}

export interface SharedVolumeDto {
  id: string;
  ownerId: string;
  sharedBackendId: string;
  sharedBackendName: string;
  /** The backend's mount path in containers; null once it is no longer enabled. */
  mountPath: string | null;
  name: string;
  incusName: string;
  sizeBytes: number;
  usedBytes: number | null;
  capability: StoragePoolCapabilityDto;
  lifecyclePhase: ResourceLifecyclePhase;
  revision: number;
  observedRevision: number | null;
  needsAttention: boolean;
  failureCode: string | null;
  dirEnsured: boolean;
  createdAt: string;
  updatedAt: string;
  attachments: VolumeAttachmentSummaryDto[];
}

export type SharedVolumeCatalogOccupancy =
  | 'in_use'
  | 'cache'
  | 'ensuring'
  | 'dangling_incus'
  | 'dangling_pg'
  | 'unreachable';

export interface SharedVolumeCatalogInspectItemDto {
  serverId: string;
  serverName: string;
  serverStatus: ServerStatus;
  poolId: string | null;
  poolName: string | null;
  pgCatalogState: 'ensuring' | 'present' | 'absent';
  incusPresent: boolean | null;
  occupancy: SharedVolumeCatalogOccupancy;
}

export interface SharedVolumeCatalogInspectDto {
  volumeId: string;
  incusName: string;
  sharedBackendId: string;
  items: SharedVolumeCatalogInspectItemDto[];
}

export interface SharedBackendCatalogInspectItemDto {
  serverId: string;
  serverName: string;
  poolId: string;
  poolName: string;
  incusName: string;
  volumeId: string | null;
  occupancy: 'in_use' | 'cache' | 'dangling_incus';
}

export interface SharedBackendCatalogInspectDto {
  sharedBackendId: string;
  items: SharedBackendCatalogInspectItemDto[];
}

/** Compact mount row on VolumeDto; containerName is joined in one batch query. */
export interface VolumeAttachmentSummaryDto {
  attachmentId: string;
  containerId: string;
  containerName: string;
  containerPath: string;
  bindState: VolumeBindState;
}

export interface VolumeAttachmentDto {
  id: string;
  containerId: string;
  volumeId: string;
  volumeName: string;
  deviceName: string;
  containerPath: string;
  readOnly: boolean;
  bindState: VolumeBindState;
  kind: 'local' | 'shared';
  /** The disk is under maintenance: left out of the container for now. */
  maintenance: boolean;
  /** The volume's size and data (null while unknown), so a mount reads on its own. */
  sizeBytes: number;
  usedBytes: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface ImageDto {
  id: string;
  alias: string;
  fingerprint: string | null;
  description: string | null;
  /** The catalog version of the current fingerprint; null when it did not come from the catalog. */
  version: string | null;
  loginUser: string;
  minRootSizeBytes: number | null;
  networkManagedExternally: boolean;
  isActive: boolean;
  deleting: boolean;
  cleanupGeneration: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ImageAssignmentDto {
  id: string;
  imageId: string;
  serverId: string;
  revision: number;
  observedFingerprint: string | null;
  managedFingerprint: string | null;
  lifecyclePhase: ResourceLifecyclePhase;
  needsAttention: boolean;
  failureCode: string | null;
  failureReason: string | null;
  lastObservedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminImageDto extends ImageDto {
  assignments: ImageAssignmentDto[];
}

export interface CatalogImageDto {
  alias: string;
  aliases: string[];
  fingerprint: string;
  os: string;
  release: string;
  variant: string;
  version: string;
  sizeBytes: number | null;
  description: string;
  added: boolean;
}

export type GrantExpiryPhase = 'live' | 'grace' | 'lost';

/** Current coverage of a server: the user's grant there, with overrides applied. */
export interface LiveServerAccessDto {
  accessPhase: 'live';
  serverId: string;
  /** Pinned logical CPUs; null = all of the server's `serverCpuCores` (null until its topology is reported). */
  cpuCores: number | null;
  serverCpuCores: number | null;
  memBytes: number | null;
  /** System disks (committed size) and data disks (their data) together. */
  diskBytes: number;
  /** Ceiling of the system disks alone; null = only `diskBytes`. */
  rootDiskBytes: number | null;
  /** Committed size of the user's system disks on the server, as admission counts it. */
  rootDiskCommittedBytes: number;
  /** What a new or grown system disk may still take (`systemDiskRoom`). */
  rootDiskAvailableBytes: number;
  /** GPUs the grant asks for; null = every card. */
  gpuCount: number | null;
  /** The cards picked for the user from the server's observed GPUs; empty means no GPU access. */
  gpuPciAddresses: string[];
  /** The data disks the grant covers, with the data on the user's volume there. */
  dataDisks: DataDiskUsageDto[];
  expiresAt: string | null;
  allowedImageIds: string[];
}

/** Coverage lapsed; the user's resources are kept until `purgeAt`. No quotas apply. */
export interface GraceServerAccessDto {
  accessPhase: 'grace';
  serverId: string;
  /** When coverage lapsed (the grace started). */
  expiresAt: string;
  purgeAt: string;
}

export type EffectiveServerAccessDto = LiveServerAccessDto | GraceServerAccessDto;

export interface EffectiveSharedBackendAccessDto {
  sharedBackendId: string;
  limitBytes: number;
  /** Observed data on the user's volume (0 when none or unknown). */
  usedBytes: number;
  expiresAt: string | null;
}

export interface EffectiveAccessDto {
  servers: EffectiveServerAccessDto[];
  /** Live shared-backend grants only; grace backends are omitted. */
  sharedBackends: EffectiveSharedBackendAccessDto[];
}

export type ContainerAction = 'start' | 'stop' | 'restart' | 'delete' | 'stats' | 'console';

export type ActionBlockedReason =
  | 'phase_not_active'
  | 'intent_pending'
  | 'server_unreachable'
  | 'instance_missing'
  | 'permission_denied'
  | 'storage_capacity'
  | 'image_not_available';

export interface ActionAvailability {
  enabled: boolean;
  reason?: ActionBlockedReason;
  message?: string;
}

export interface ContainerActualDto {
  instanceName: string | null;
  status: ContainerStatus;
  routedIp: string | null;
  observedAt: string | null;
}

export interface ContainerSshDto {
  enabled: boolean;
  status: 'disabled' | 'container_stopped' | 'running' | 'error' | 'unknown' | 'key_applied_sshd_missing';
  ready: boolean;
  loginUser: string;
  /**
   * What the viewer types to reach the container through the SSH proxy:
   * `<name>.<suffix>` for the owner (resolved among their own containers),
   * `<name>.<owner>.<suffix>` for a user it is shared with.
   */
  hostName: string;
  observedAt: string | null;
  lastError: string | null;
}

/**
 * The owner's coverage of the container's server. `none`: no grant and no grace
 * running, e.g. an administrator's own container.
 */
export type ContainerAccessDto =
  | { phase: 'live'; expiresAt: string | null }
  | { phase: 'grace'; purgeAt: string }
  | { phase: 'none' };

/**
 * How the caller sees the container: `owner`; `shared`, a user the owner
 * shared it with (console, SSH login and SSH repair; everything else read
 * only); `admin`, the user admin override (`scope=all`).
 */
export type ContainerViewer = 'owner' | 'shared' | 'admin';

export interface ContainerDto {
  id: string;
  serverId: string;
  serverName: string;
  ownerId: string;
  /** The owner's username. */
  ownerName?: string;
  ownerDisplayName?: string;
  name: string;
  instanceName: string | null;
  imageId: string;
  imageName?: string;
  imageFingerprint: string;
  /** The catalog version this container was created from; null when it did not come from the catalog. */
  imageVersion: string | null;
  rootPoolId: string;
  /** displayName or Incus pool name for the container root disk pool. */
  rootPoolName: string;
  rootSizeBytes: number;
  rootSizePendingBytes: number | null;
  rootUsedBytes: number | null;
  rootCapability: StoragePoolCapabilityDto;
  /** Logical CPUs the instance is pinned to as last applied; null until reconciled. */
  cpuSet: number[] | null;
  memBytes: number;
  /** NVIDIA runtime and assigned cards; null when GPU was never configured. */
  gpu: GpuContainerState | null;
  powerIntent: ContainerPowerIntent;
  lifecyclePhase: ContainerPhase;
  routedIp: string | null;
  actual: ContainerActualDto;
  ssh: ContainerSshDto;
  volumes: VolumeAttachmentDto[];
  sharedVolumes: VolumeAttachmentDto[];
  access: ContainerAccessDto;
  viewer: ContainerViewer;
  needsAttention: boolean;
  failureCode: string | null;
  failureReason: string | null;
  revision: number;
  observedRevision: number | null;
  actions: Record<ContainerAction, ActionAvailability>;
  createdAt: string;
  updatedAt: string;
}

/** A user the container is shared with. */
export interface ContainerShareDto {
  userId: string;
  username: string;
  displayName: string;
  /** Who shared it: the owner, or a user admin (null only if that row was ever removed). */
  createdBy: string | null;
  createdAt: string;
}

/** An active user, as the user directory lists them for sharing. */
export interface UserDirectoryEntryDto {
  id: string;
  username: string;
  displayName: string;
}

export interface IntentFailureDto {
  code: string;
  message: string;
  details: Record<string, unknown>;
}

export interface IntentAcceptedDto {
  intentId: string;
  resourceType: IntentResourceType;
  resourceId: string;
  serverId: string | null;
  targetRevision: number;
  status: IntentStatus.Pending;
  createdAt: string;
}

export interface IntentDto {
  id: string;
  kind: IntentKind;
  resourceType: IntentResourceType;
  resourceId: string;
  serverId: string | null;
  requestedBy: string | null;
  requestSummary: Record<string, unknown>;
  targetRevision: number;
  baseline: Record<string, unknown> | null;
  status: IntentStatus;
  failureCode: string | null;
  failure: IntentFailureDto | null;
  attemptCount: number;
  nextAttemptAt: string | null;
  createdAt: string;
  settledAt: string | null;
}

export interface ServerPreflightDto {
  status: PreflightStatus;
  report: PreflightReport | null;
  checkedAt: string | null;
}
