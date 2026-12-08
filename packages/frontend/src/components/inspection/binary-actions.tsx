import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Gavel, Microscope, Undo2 } from 'lucide-react';
import type { InspectionBinaryDto, InspectionKbDto } from '@nyabase/common';
import { useActionMutation } from '../../hooks/use-action-mutation.js';
import { api } from '../../lib/api.js';
import { INSPECTION_API } from '../../lib/inspection.js';
import { queryKeys } from '../../lib/query-keys.js';
import { ACCESS } from '../../lib/route-access.js';
import { useHasRole } from '../../lib/use-role.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog } from '../layout/confirm-dialog.js';
import { VerdictFormDialog } from './verdict-form-dialog.js';

/**
 * 裁决 / 撤销人工裁决 / 请求模型调查: admin only (a user admin reads the page
 * but sees no actions). Only a human verdict can be withdrawn.
 */
export function BinaryActions({ binary, kb }: { binary: InspectionBinaryDto; kb: InspectionKbDto | undefined }) {
  const canManage = useHasRole(ACCESS.inspectionManage);
  const queryClient = useQueryClient();
  const [judging, setJudging] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const base = `${INSPECTION_API}/binaries/${binary.sha256}`;
  const refresh = () => { void queryClient.invalidateQueries({ queryKey: queryKeys.inspection.all }); };
  const revoke = useActionMutation({
    mutationFn: () => api.delete(`${base}/verdict`),
    successTitle: '人工裁决已撤销',
    errorTitle: '撤销裁决失败',
    onSuccess: () => { setRevoking(false); refresh(); },
  });
  const investigate = useActionMutation({
    mutationFn: () => api.post(`${base}/investigate`),
    successTitle: '已排队',
    errorTitle: '请求模型调查失败',
  });
  if (!canManage) return null;
  const human = binary.verdict?.by === 'human';
  const existing = human && binary.verdict
    ? {
      category: binary.verdict.category,
      family: binary.verdict.family ?? '-',
      explainsProcess: binary.verdict.explainsProcess,
      note: binary.verdict.note,
    }
    : undefined;
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="binary-actions">
      <Button onClick={() => setJudging(true)}><Gavel className="h-4 w-4" />裁决</Button>
      {human ? (
        <Button variant="outline-destructive" onClick={() => setRevoking(true)}><Undo2 className="h-4 w-4" />撤销人工裁决</Button>
      ) : null}
      <Button variant="outline" disabled={investigate.isPending} onClick={() => investigate.mutate()}>
        <Microscope className="h-4 w-4" />请求模型调查
      </Button>
      {judging ? (
        <VerdictFormDialog sha256={binary.sha256} kb={kb} open onOpenChange={setJudging} initial={existing} />
      ) : null}
      <ConfirmDialog
        open={revoking}
        onOpenChange={setRevoking}
        title="撤销人工裁决？"
        description="撤销后该二进制回到镜像 / 模型给出的结论，没有时回到待裁决。"
        confirmLabel="撤销裁决"
        pendingLabel="撤销中..."
        pending={revoke.isPending}
        onConfirm={() => revoke.mutate()}
      />
    </div>
  );
}
