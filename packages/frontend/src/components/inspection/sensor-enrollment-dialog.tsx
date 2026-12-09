import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Copy, TriangleAlert } from 'lucide-react';
import type { CreateSensorEnrollmentRequest, InspectionSensorEnrollmentDto, ServerDto } from '@nyabase/common';
import { useActionMutation } from '../../hooks/use-action-mutation.js';
import { api } from '../../lib/api.js';
import { INSPECTION_API } from '../../lib/inspection.js';
import { queryKeys } from '../../lib/query-keys.js';
import { Alert, AlertDescription } from '../ui/alert.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { SelectField } from '../layout/form-field.js';
import { copyWithToast } from './copy-text.js';

/** The one-time token and install command; they are not stored anywhere readable again. */
export function SensorEnrollmentSecret({ enrollment }: { enrollment: InspectionSensorEnrollmentDto }) {
  return (
    <div className="space-y-3" data-testid="sensor-enrollment">
      <Alert variant="warning">
        <TriangleAlert className="h-4 w-4" />
        <AlertDescription>
          只显示一次，{new Date(enrollment.expiresAt).toLocaleString('zh-CN')} 前有效；关闭后无法再查看。
        </AlertDescription>
      </Alert>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">接入令牌</p>
          <Button size="sm" variant="outline" onClick={() => { void copyWithToast(enrollment.token, '接入令牌'); }}>
            <Copy className="h-3.5 w-3.5" />复制令牌
          </Button>
        </div>
        <p className="break-all rounded-md border bg-muted/30 p-2 font-mono text-sm" data-testid="sensor-enrollment-token">
          {enrollment.token}
        </p>
      </div>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">在服务器上的传感器安装包目录里以 root 执行（巡查地址是自签证书时加 --ca &lt;CA 文件&gt;）</p>
          <Button size="sm" variant="outline" onClick={() => { void copyWithToast(enrollment.command, '安装命令'); }}>
            <Copy className="h-3.5 w-3.5" />复制命令
          </Button>
        </div>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md border bg-muted/30 p-2 font-mono text-xs" data-testid="sensor-enrollment-command">
          {enrollment.command}
        </pre>
      </div>
    </div>
  );
}

/** 添加传感器: pick a server, get the enrollment secret once. */
export function SensorEnrollmentDialog({
  open,
  onOpenChange,
  onEnrolled,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onEnrolled?: () => void;
}) {
  const [serverId, setServerId] = useState('');
  const [enrollment, setEnrollment] = useState<InspectionSensorEnrollmentDto | null>(null);
  const serversQuery = useQuery({
    queryKey: queryKeys.servers.admin,
    queryFn: () => api.get<ServerDto[]>('/servers?scope=all'),
    enabled: open,
  });
  const create = useActionMutation({
    mutationFn: (body: CreateSensorEnrollmentRequest) =>
      api.post<InspectionSensorEnrollmentDto>(`${INSPECTION_API}/sensor-enrollments`, body),
    errorTitle: '生成接入令牌失败',
    onSuccess: (result) => { setEnrollment(result); onEnrolled?.(); },
  });
  function close(next: boolean) {
    if (next || create.isPending) return;
    // The secret is dropped with the dialog: it cannot be shown again.
    setEnrollment(null);
    setServerId('');
    onOpenChange(false);
  }
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent data-testid="sensor-enrollment-dialog">
        <DialogHeader>
          <DialogTitle>添加传感器</DialogTitle>
          <DialogDescription>为一台服务器生成传感器接入令牌。传感器只读取清点信息，不修改容器。</DialogDescription>
        </DialogHeader>
        {enrollment ? <SensorEnrollmentSecret enrollment={enrollment} /> : (
          <SelectField
            id="sensor-server"
            label="服务器"
            value={serverId}
            onChange={setServerId}
            loading={serversQuery.isPending}
            emptyText="没有服务器"
            options={(serversQuery.data ?? []).map((server): [string, string] => [server.id, server.name])}
          />
        )}
        <DialogFooter>
          {enrollment ? (
            <Button onClick={() => close(false)}>我已保存，关闭</Button>
          ) : (
            <>
              <Button variant="outline" onClick={() => close(false)} disabled={create.isPending}>取消</Button>
              <Button disabled={!serverId || create.isPending} onClick={() => create.mutate({ serverId })}>
                {create.isPending ? '生成中...' : '生成令牌'}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
