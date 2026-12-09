import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { InspectionKbDto } from '@nyabase/common';
import { useActionMutation } from '../../hooks/use-action-mutation.js';
import { api } from '../../lib/api.js';
import { BENIGN_CATEGORY, INSPECTION_API } from '../../lib/inspection.js';
import { queryKeys } from '../../lib/query-keys.js';
import {
  NO_FAMILY,
  type VerdictFormState,
  buildVerdictRequest,
  emptyVerdictForm,
} from '../../lib/inspection-verdict.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Textarea } from '../ui/textarea.js';
import { FormField, SelectField } from '../layout/form-field.js';

function categoryOptions(kb: InspectionKbDto | undefined): Array<[string, string]> {
  const options = (kb?.categories ?? []).map((item): [string, string] => [item.id, item.name]);
  if (!options.some(([id]) => id === BENIGN_CATEGORY)) options.push([BENIGN_CATEGORY, '良性 benign']);
  return options;
}

/** 裁决: a human verdict on one binary (admin only; the Backend enforces it too). */
export function VerdictFormDialog({
  sha256,
  kb,
  open,
  onOpenChange,
  initial,
}: {
  sha256: string;
  kb: InspectionKbDto | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial?: Partial<VerdictFormState>;
}) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState<VerdictFormState>({ ...emptyVerdictForm(), ...initial });
  const [error, setError] = useState<string | null>(null);
  const update = (patch: Partial<VerdictFormState>) => setForm((current) => ({ ...current, ...patch }));
  const benign = form.category === BENIGN_CATEGORY;
  const families = (kb?.families ?? []).filter((family) => family.category === form.category);
  const save = useActionMutation({
    mutationFn: (body: object) => api.put(`${INSPECTION_API}/binaries/${sha256}/verdict`, body),
    successTitle: '裁决已保存',
    errorTitle: '保存裁决失败',
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.inspection.all });
      onOpenChange(false);
    },
  });
  function submit() {
    const request = buildVerdictRequest(form);
    if (!request.ok) { setError(request.error); return; }
    setError(null);
    save.mutate(request.body);
  }
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!save.isPending) onOpenChange(next); }}>
      <DialogContent data-testid="inspection-verdict-dialog">
        <DialogHeader>
          <DialogTitle>裁决二进制</DialogTitle>
          <DialogDescription className="break-all font-mono text-xs">{sha256}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <SelectField
            id="verdict-category"
            label="类别"
            value={form.category}
            onChange={(category) => update({ category, family: NO_FAMILY })}
            options={categoryOptions(kb)}
            loading={kb === undefined && form.category === ''}
          />
          {!benign && form.category !== '' ? (
            <SelectField
              id="verdict-family"
              label="家族"
              value={form.family}
              onChange={(family) => update({ family })}
              options={[[NO_FAMILY, '不指定'], ...families.map((family): [string, string] => [family.id, family.name])]}
            />
          ) : null}
          <div className="space-y-1">
            <label htmlFor="verdict-explains" className="flex items-center gap-2 text-sm">
              <Checkbox
                id="verdict-explains"
                checked={form.explainsProcess}
                onCheckedChange={(value) => update({ explainsProcess: value === true })}
              />
              <span>此二进制决定进程行为</span>
            </label>
            <p className="pl-6 text-xs text-muted-foreground">
              只用于功能固定的守护进程；解释器、shell、ssh、curl 这类由参数决定行为的程序不要勾选。
            </p>
          </div>
          <FormField id="verdict-note" label="备注" hint="记录裁决依据，便于日后复核。">
            <Textarea id="verdict-note" rows={3} value={form.note} onChange={(event) => update({ note: event.target.value })} />
          </FormField>
          {error ? <p className="text-sm text-destructive" role="alert">{error}</p> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={save.isPending} onClick={() => onOpenChange(false)}>取消</Button>
          <Button disabled={save.isPending} onClick={submit}>{save.isPending ? '提交中...' : '提交裁决'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
