import type { InspectionWorkloadRefDto } from '@nyabase/common';

/** A workload as the inventory knows it: container name and owner, or the raw id when unknown. */
export function WorkloadRef({ workload }: { workload: InspectionWorkloadRefDto }) {
  return (
    <div className="min-w-0">
      <p className="truncate text-sm font-medium" title={workload.workloadId}>
        {workload.name ?? workload.workloadId}
      </p>
      <p className="truncate text-xs text-muted-foreground">
        {workload.ownerUsername ?? '未知所有者'}
        {workload.serverName ? ` · ${workload.serverName}` : ''}
      </p>
    </div>
  );
}
