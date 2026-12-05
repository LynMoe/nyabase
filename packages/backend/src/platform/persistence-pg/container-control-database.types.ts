import type { ColumnType } from 'kysely';
import type { GpuContainerState } from '@nyabase/common';

type ContainerTimestamp = ColumnType<Date, Date | string, Date | string>;
type ContainerGeneratedTimestamp = ColumnType<
  Date,
  Date | string | undefined,
  Date | string
>;
type ContainerBigInt = ColumnType<string, string | number | bigint, string | number | bigint>;
type ContainerJson<T> = ColumnType<T, T | string, T | string>;

export interface ContainerControlTable {
  id: string;
  server_id: string;
  owner_id: string;
  image_id: string;
  created_by: string;
  name: string;
  revision: number;
  observed_revision: number | null;
  image_alias: string;
  image_fingerprint: string;
  root_pool_id: string;
  root_size_bytes: ContainerBigInt;
  root_size_pending_bytes: ContainerBigInt | null;
  /** Largest root size Incus may still hold until a requested shrink is applied. */
  root_shrink_reserved_bytes: ColumnType<
    string | null,
    string | number | bigint | null | undefined,
    string | number | bigint | null
  >;
  root_used_bytes: ColumnType<string | null, string | number | bigint | null | undefined, string | number | bigint | null>;
  mem_bytes: ContainerBigInt;
  cpu_set: ColumnType<number[] | null, number[] | null | undefined, number[] | null>;
  gpu_state: ColumnType<
    GpuContainerState | null,
    GpuContainerState | string | null | undefined,
    GpuContainerState | string | null
  >;
  nesting: boolean;
  syscall_intercept: boolean;
  power_intent: 'running' | 'stopped';
  lifecycle_phase: 'provisioning' | 'active' | 'deleting' | 'failed';
  instance_name: string | null;
  needs_attention: boolean;
  failure_code: string | null;
  failure_reason: string | null;
  last_transition_at: ContainerGeneratedTimestamp;
  created_at: ContainerGeneratedTimestamp;
  updated_at: ContainerGeneratedTimestamp;
}

export interface ContainerGpuClaimTable {
  container_id: string;
  server_id: string;
  pci_address: string;
  created_at: ContainerGeneratedTimestamp;
}

export interface UserCpuSetTable {
  server_id: string;
  user_id: string;
  cpus: number[];
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface ContainerNetworkClaimTable {
  id: string;
  container_id: string | null;
  server_id: string;
  network_key: string;
  address: string;
  state: 'active' | 'releasing';
  reusable_at: ContainerTimestamp | null;
  created_at: ContainerGeneratedTimestamp;
  updated_at: ContainerGeneratedTimestamp;
  owner_kind: 'container' | 'runtime_cleanup';
  owner_id: string;
  cleanup_payload_json: ContainerJson<Record<string, unknown>> | null;
}

export interface OrphanSightingTable {
  server_id: string;
  kind: 'instance' | 'volume';
  pool_name: string;
  name: string;
  first_seen_at: ContainerGeneratedTimestamp;
}

export interface ContainerSshRouteTable {
  container_id: string;
  server_id: string;
  instance_name: string;
  routed_ip: string;
  instance_status: string;
  instance_started_at: ContainerTimestamp | null;
  ssh_status: 'disabled' | 'container_stopped' | 'running' | 'error' | 'unknown';
  last_error: string | null;
  observed_at: ContainerTimestamp;
}

export interface IntentTable {
  id: string;
  kind: string;
  resource_type: 'container' | 'volume' | 'image_assignment' | 'server';
  resource_id: string;
  server_id: string | null;
  requested_by: string | null;
  request_json: ContainerJson<Record<string, unknown>> | null;
  target_revision: number;
  baseline_json: ContainerJson<Record<string, unknown>> | null;
  status: 'pending' | 'succeeded' | 'failed';
  failure_code: string | null;
  failure_json: ContainerJson<Record<string, unknown>> | null;
  attempt_count: number;
  busy_attempts: ColumnType<number, number | undefined, number>;
  busy_since: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  next_attempt_at: ContainerTimestamp | null;
  created_at: ContainerGeneratedTimestamp;
  settled_at: ContainerTimestamp | null;
}

export interface ReconcileClaimTable {
  resource_type: 'container' | 'volume' | 'image_assignment' | 'server' | 'access_lapse';
  resource_id: string;
  placement_server_id: string;
  server_id: string | null;
  worker_id: string;
  lease_expires_at: ContainerTimestamp;
  claimed_at: ContainerGeneratedTimestamp;
}

export interface ContainerShareTable {
  container_id: string;
  user_id: string;
  created_by: string | null;
  created_at: ContainerGeneratedTimestamp;
}

export interface ContainerControlDatabase {
  'control.containers': ContainerControlTable;
  'control.container_shares': ContainerShareTable;
  'control.container_gpu_claims': ContainerGpuClaimTable;
  'control.user_cpu_sets': UserCpuSetTable;
  'control.container_network_claims': ContainerNetworkClaimTable;
  'control.container_ssh_routes': ContainerSshRouteTable;
  'control.orphan_sightings': OrphanSightingTable;
  'control.intents': IntentTable;
  'control.reconcile_claims': ReconcileClaimTable;
}
