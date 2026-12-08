import { type PutInspectionVerdictRequest, zPutInspectionVerdictRequest } from '@nyabase/common';
import { BENIGN_CATEGORY } from './inspection.js';

/** Select value for "no family"; Radix selects cannot hold an empty value. */
export const NO_FAMILY = '-';

export interface VerdictFormState {
  category: string;
  family: string;
  explainsProcess: boolean;
  note: string;
}

export function emptyVerdictForm(): VerdictFormState {
  return { category: '', family: NO_FAMILY, explainsProcess: false, note: '' };
}

/**
 * The request for the form: a benign verdict has no family, "no family" is
 * `null`, and the shared schema has the last word on lengths.
 */
export function buildVerdictRequest(
  form: VerdictFormState,
): { ok: true; body: PutInspectionVerdictRequest } | { ok: false; error: string } {
  if (!form.category) return { ok: false, error: '请选择类别' };
  const family = form.category === BENIGN_CATEGORY || form.family === NO_FAMILY || form.family === '' ? null : form.family;
  const parsed = zPutInspectionVerdictRequest.safeParse({
    category: form.category,
    family,
    explainsProcess: form.explainsProcess,
    note: form.note.trim(),
  });
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? '裁决内容无效' };
  return { ok: true, body: parsed.data };
}
