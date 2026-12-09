import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, RefreshCw } from 'lucide-react';
import type { InspectionSensorDto } from '@nyabase/common';
import { useActionMutation } from '../../hooks/use-action-mutation.js';
import { api } from '../../lib/api.js';
import { INSPECTION_API } from '../../lib/inspection.js';
import { queryKeys } from '../../lib/query-keys.js';
import { ACCESS } from '../../lib/route-access.js';
import { useHasRole } from '../../lib/use-role.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog } from '../layout/confirm-dialog.js';
import { SectionCard } from '../layout/section-card.js';
import { InspectionQueryView } from './inspection-query-view.js';
import { SensorEnrollmentDialog } from './sensor-enrollment-dialog.js';
import { SensorsTable } from './sensors-table.js';

/** 传感器 page body: the list for user admins, add / revoke for admins. */
export function SensorsSection() {
  const canManage = useHasRole(ACCESS.inspectionManage);
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [revoking, setRevoking] = useState<InspectionSensorDto | null>(null);
  const query = useQuery({
    queryKey: queryKeys.inspection.sensors,
    queryFn: () => api.get<InspectionSensorDto[]>(`${INSPECTION_API}/sensors`),
    refetchInterval: 30_000,
  });
  const refresh = () => { void queryClient.invalidateQueries({ queryKey: queryKeys.inspection.all }); };
  const revoke = useActionMutation({
    mutationFn: (sensor: InspectionSensorDto) => api.delete(`${INSPECTION_API}/sensors/${sensor.id}`),
    successTitle: '传感器已撤销',
    errorTitle: '撤销传感器失败',
    onSuccess: () => { setRevoking(null); refresh(); },
  });
  return (
    <>
      <SectionCard
        title="传感器"
        description="每台服务器一个，定期上报容器内的进程与文件清点。"
        flush
        actions={(
          <>
            <Button variant="outline" size="icon" aria-label="刷新传感器" onClick={() => { void query.refetch(); }}>
              <RefreshCw className={`h-4 w-4 ${query.isFetching ? 'animate-spin' : ''}`} />
            </Button>
            {canManage ? <Button onClick={() => setAdding(true)}><Plus className="h-4 w-4" />添加传感器</Button> : null}
          </>
        )}
        testId="inspection-sensors-list"
      >
        <InspectionQueryView query={query} resourceName="传感器" loadingLabel="加载传感器...">
          {(sensors) => <SensorsTable sensors={sensors} full onRevoke={canManage ? setRevoking : undefined} />}
        </InspectionQueryView>
      </SectionCard>
      {canManage ? (
        <>
          <SensorEnrollmentDialog open={adding} onOpenChange={setAdding} onEnrolled={refresh} />
          <ConfirmDialog
            open={revoking !== null}
            onOpenChange={(open) => { if (!open) setRevoking(null); }}
            title="撤销传感器？"
            description={`撤销后 ${revoking?.hostname ?? ''} 上的传感器凭据立即失效，停止上报；需要时重新添加。`}
            confirmLabel="撤销传感器"
            pendingLabel="撤销中..."
            pending={revoke.isPending}
            onConfirm={() => { if (revoking) revoke.mutate(revoking); }}
          />
        </>
      ) : null}
    </>
  );
}
