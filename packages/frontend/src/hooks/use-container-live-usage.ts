import { useQueries, useQuery, type Query } from '@tanstack/react-query';
import {
  Role,
  type ListScope,
  type PerformanceAdminUsageResponse,
  type PerformanceSelfResponse,
  type PerformanceUsageResponse,
} from '@nyabase/common';
import { api } from '../lib/api.js';
import type { ContainerLiveUsage } from '../lib/container-usage.js';
import { queryKeys } from '../lib/query-keys.js';
import { queryPollInterval } from '../lib/query-lifecycle.js';
import { scopedPath } from '../lib/scoped-paths.js';
import { useHasRole } from '../lib/use-role.js';

export type ContainerLiveUsageIndex = {
  byContainer: ReadonlyMap<string, ContainerLiveUsage>;
  /** Servers whose latest samples are older than the freshness window. */
  staleServers: ReadonlySet<string>;
  /** Cards each server reported in its latest sample; absent while unknown. */
  gpuCardsByServer: ReadonlyMap<string, number>;
};

const EMPTY: ContainerLiveUsageIndex = { byContainer: new Map(), staleServers: new Set(), gpuCardsByServer: new Map() };

/**
 * Live per-container samples for a container list. The user list reads its
 * own rows from `/performance/usage`; the admin list reads every container
 * from `?scope=all`, which needs the user admin role.
 */
export function useContainerLiveUsage(scope: ListScope): ContainerLiveUsageIndex {
  const canViewAll = useHasRole(Role.UserAdmin);
  const query = useQuery({
    queryKey: queryKeys.performance.servers(scope),
    queryFn: () => api.get<PerformanceUsageResponse | PerformanceAdminUsageResponse>(scopedPath('/performance/usage', scope)),
    enabled: scope === 'mine' || canViewAll,
    refetchInterval: (state) => queryPollInterval(state.state, { activeIntervalMs: 15_000 }),
    select: indexUsage,
  });
  return query.data ?? EMPTY;
}

/**
 * Live samples for containers others shared with the user: their servers need
 * not be among the user's own, so each is read on its own (`?containerId=`,
 * the query the container's overview uses, so they share the cache).
 */
export function useSharedContainerLiveUsage(containerIds: readonly string[], enabled: boolean): ContainerLiveUsageIndex {
  return useQueries({
    queries: (enabled ? containerIds : []).map((containerId) => ({
      queryKey: queryKeys.performance.self('mine', containerId),
      queryFn: () => api.get<PerformanceSelfResponse>(scopedPath('/performance/usage', 'mine', { containerId })),
      refetchInterval: (query: Query<PerformanceSelfResponse>) =>
        queryPollInterval(query.state, { activeIntervalMs: 15_000 }),
    })),
    combine: (results) => {
      const byContainer = new Map<string, ContainerLiveUsage>();
      const staleServers = new Set<string>();
      for (const { data } of results) {
        if (!data) continue;
        byContainer.set(data.container.containerId, data.container);
        if (data.stale) staleServers.add(data.serverId);
      }
      return { byContainer, staleServers, gpuCardsByServer: new Map<string, number>() };
    },
  });
}

function indexUsage(response: PerformanceUsageResponse | PerformanceAdminUsageResponse): ContainerLiveUsageIndex {
  const byContainer = new Map<string, ContainerLiveUsage>();
  const staleServers = new Set<string>();
  const gpuCardsByServer = new Map<string, number>();
  for (const server of response.servers) {
    if (server.stale) staleServers.add(server.serverId);
    if (server.host.gpus.length > 0) gpuCardsByServer.set(server.serverId, server.host.gpus.length);
    if ('containers' in server) {
      for (const row of server.containers) byContainer.set(row.containerId, row);
    }
  }
  if ('ownContainers' in response) {
    for (const row of response.ownContainers ?? []) byContainer.set(row.containerId, row);
  }
  return { byContainer, staleServers, gpuCardsByServer };
}
