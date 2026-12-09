import type {
  InspectionBinaryStateFilter,
  InspectionBinaryTriageFilter,
  InspectionTriageClaimDto,
  InspectionTriageStatus,
  InspectionDisposition,
  InspectionEvidenceSource,
  InspectionGrade,
  InspectionKbDto,
  InspectionSensorDto,
  InspectionVerdictDto,
} from '@nyabase/common';
import { INSPECTOR_TIMEOUT_CODE, INSPECTOR_UNAVAILABLE_CODE } from '@nyabase/common';
import { ApiError } from './api-error.js';

/** The Backend forwards everything under this prefix to the inspector. */
export const INSPECTION_API = '/admin/inspection';

/** The verdict category that says "this binary is fine"; not part of the knowledge base. */
export const BENIGN_CATEGORY = 'benign';

export const GRADES: readonly InspectionGrade[] = ['definite', 'strong', 'weak'];

export const GRADE_LABEL: Record<InspectionGrade, string> = {
  definite: '确定',
  strong: '较强',
  weak: '较弱',
};

/** Distinct colours: definite red, strong amber, weak blue. */
export const GRADE_VARIANT: Record<InspectionGrade, 'destructive' | 'warning' | 'info'> = {
  definite: 'destructive',
  strong: 'warning',
  weak: 'info',
};

export const DISPOSITION_LABEL: Record<InspectionDisposition, string> = {
  ignore: '忽略',
  record: '仅记录',
  alert: '告警',
  notify: '通知用户',
  restrict: '限制网络',
  stop: '停机',
};

export const EVIDENCE_SOURCE_LABEL: Record<InspectionEvidenceSource, string> = {
  kb: '知识库',
  signature: '特征',
  static: '静态分析',
  traffic: '流量',
  model: '模型',
  human: '人工',
};

export const SENSOR_STATE_LABEL: Record<InspectionSensorDto['state'], string> = {
  online: '在线',
  stale: '失联',
  never: '未上报',
};

export const SENSOR_STATE_VARIANT: Record<InspectionSensorDto['state'], 'success' | 'warning' | 'secondary'> = {
  online: 'success',
  stale: 'warning',
  never: 'secondary',
};

export const FACTS_STATE_LABEL = {
  pending: '待获取',
  fetching: '获取中',
  analyzed: '已分析',
  unavailable: '无法获取',
  not_needed: '无需分析（已由镜像或人工判定）',
} as const;

export const VERDICT_BY_LABEL: Record<InspectionVerdictDto['by'], string> = {
  human: '人工',
  image: '镜像',
  model: '模型',
};

/**
 * `state` filter of the binary list. The contract names the parameter but not
 * its values; these are the ones the page sends.
 */
export const BINARY_STATES = [
  { value: 'undecided', label: '待裁决' },
  { value: 'decided', label: '已裁决' },
  { value: 'all', label: '全部' },
] as const satisfies readonly { value: InspectionBinaryStateFilter; label: string }[];
export type BinaryStateFilter = InspectionBinaryStateFilter;

/** 「范围」 of the binary list: by triage status (the API's `triage` parameter). */
export const BINARY_TRIAGE_OPTIONS = [
  { value: 'needed', label: '待分诊' },
  { value: 'awaiting', label: '等待分析' },
  { value: 'auto', label: '自动归类' },
  { value: 'all', label: '全部' },
] as const satisfies readonly { value: InspectionBinaryTriageFilter; label: string }[];

export const TRIAGE_STATUS_LABEL: Record<InspectionTriageStatus, string> = {
  needed: '待分诊',
  awaiting: '等待分析',
  auto: '自动归类',
};

export const TRIAGE_STATUS_VARIANT: Record<InspectionTriageStatus, 'destructive' | 'warning' | 'success'> = {
  needed: 'destructive',
  awaiting: 'warning',
  auto: 'success',
};

/** The kinds of red flag the inspector's triage raises (`TriageFlagKind`); an unknown kind shows as itself. */
export const TRIAGE_FLAG_LABEL: Record<string, string> = {
  prohibited_evidence: '违规证据',
  model_prohibited: '模型判为违规',
  packed: '加壳 / 高熵',
  exe_location: '从临时目录或内存运行',
  deleted_with_network: '程序已删除但仍在联网',
  masquerade: '伪装成系统进程',
  exposed_listener: '监听非回环地址',
  inbound_other_user: '被其他用户的容器连接',
  inbound_external: '被外部地址连接',
  outbound_port: '出站到非常规端口',
  fan_out: '对端过多',
};

export function triageFlagLabel(kind: string): string {
  return TRIAGE_FLAG_LABEL[kind] ?? kind;
}

export const TRIAGE_CLAIM_SOURCE_LABEL: Record<InspectionTriageClaimDto['source'], string> = {
  verdict: '镜像或人工裁决',
  model: '模型建议',
  content: '二进制内容符合知识库',
  kb: '知识库线索（不单独算数）',
};

/** The behaviour profile id as a short Chinese label (`family:x` / `category:x` / `default:native`...). */
export function triageProfileLabel(profile: string | null, kb: InspectionKbDto | undefined): string {
  if (profile === null) return '—';
  const [kind, id = ''] = profile.split(':');
  if (kind === 'family') return `软件 ${familyName(kb, id) ?? id}`;
  if (kind === 'category') return `类别 ${categoryName(kb, id)}`;
  if (id === 'interpreter') return '默认：脚本';
  if (id === 'identity') return '默认：已裁决程序';
  return '默认：原生程序';
}

/** Filters a link into the findings list can preset. */
export function parseFindingsSearch(search: Record<string, unknown>): { grade?: InspectionGrade; category?: string } {
  const grade = GRADES.find((item) => item === search.grade);
  const category = typeof search.category === 'string' && search.category !== '' ? search.category : undefined;
  return { ...(grade ? { grade } : {}), ...(category ? { category } : {}) };
}

/** 503 INSPECTOR_UNAVAILABLE / 504 INSPECTOR_TIMEOUT: the Backend has no live inspector link. */
export function isInspectorUnavailable(error: unknown): boolean {
  return error instanceof ApiError
    && (error.code === INSPECTOR_UNAVAILABLE_CODE || error.code === INSPECTOR_TIMEOUT_CODE);
}

export function inspectionPath(path: string, params: Record<string, string | number | undefined> = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') query.set(key, String(value));
  }
  const text = query.toString();
  return `${INSPECTION_API}${path}${text ? `?${text}` : ''}`;
}

/** An allowed, non-grey category: the findings list hides these unless asked. */
export function isPlainlyAllowed(kb: InspectionKbDto | undefined, id: string): boolean {
  const category = kb?.categories.find((item) => item.id === id);
  return category !== undefined && category.allowed && !category.grey;
}

export function categoryName(kb: InspectionKbDto | undefined, id: string): string {
  if (id === BENIGN_CATEGORY) return '良性';
  return kb?.categories.find((category) => category.id === id)?.name ?? id;
}

export function familyName(kb: InspectionKbDto | undefined, id: string | null): string | null {
  if (id === null) return null;
  return kb?.families.find((family) => family.id === id)?.name ?? id;
}

export function shortSha(sha256: string): string {
  return sha256.slice(0, 12);
}

/** Lines of a process command line shown before it is collapsed. */
export const ARGV_COLLAPSED_LINES = 3;

export function formatListening(entries: readonly string[]): string {
  return entries.length === 0 ? '—' : entries.join('、');
}

/** Rough rendered line count of a command line, to decide whether to collapse it. */
export function estimatedLines(text: string, charsPerLine = 100): number {
  return text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / charsPerLine)), 0);
}

const UUID =/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(value: string): boolean {
  return UUID.test(value.trim());
}
