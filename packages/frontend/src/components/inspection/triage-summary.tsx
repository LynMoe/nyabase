import type { InspectionBinaryTriageDto, InspectionKbDto, InspectionTriageStatus } from '@nyabase/common';
import { Badge } from '../ui/badge.js';
import {
  TRIAGE_CLAIM_SOURCE_LABEL,
  TRIAGE_STATUS_LABEL,
  TRIAGE_STATUS_VARIANT,
  categoryName,
  familyName,
  triageFlagLabel,
  triageProfileLabel,
} from '../../lib/inspection.js';
import { SectionCard } from '../layout/section-card.js';
import { WorkloadRef } from './workload-ref.js';

export function TriageChip({ status }: { status: InspectionTriageStatus | null }) {
  if (status === null) return <span className="text-xs text-muted-foreground">—</span>;
  return <Badge variant={TRIAGE_STATUS_VARIANT[status]} data-testid="triage-chip">{TRIAGE_STATUS_LABEL[status]}</Badge>;
}

/** Row cell of the binary list: the status, then the flags (what needs a person) or the main clue (why it is fine). */
export function TriageCell({ triage }: { triage: InspectionBinaryTriageDto }) {
  const kinds = [...new Set(triage.flags.map((flag) => flag.kind))];
  return (
    <div className="space-y-1" data-testid="triage-cell">
      <TriageChip status={triage.status} />
      {kinds.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {kinds.slice(0, 4).map((kind) => <Badge key={kind} variant="outline" className="font-normal">{triageFlagLabel(kind)}</Badge>)}
          {kinds.length > 4 ? <span className="text-xs text-muted-foreground">另 {kinds.length - 4} 类</span> : null}
        </div>
      ) : triage.clues[0] ? (
        <p className="max-w-[18rem] break-words text-xs text-muted-foreground">{triage.clues[0]}</p>
      ) : null}
      {triage.flaggedWorkloads.length > 1 ? <p className="text-xs text-muted-foreground">{triage.flaggedWorkloads.length} 个容器</p> : null}
    </div>
  );
}

function ClaimLine({ triage, kb }: { triage: InspectionBinaryTriageDto; kb: InspectionKbDto | undefined }) {
  const { claim } = triage;
  if (!claim) return <span className="text-muted-foreground">没有说法</span>;
  const family = familyName(kb, claim.family);
  return (
    <span>
      {categoryName(kb, claim.category)}{family ? ` / ${family}` : ''}
      <span className="text-muted-foreground">
        {'（'}{TRIAGE_CLAIM_SOURCE_LABEL[claim.source]}{claim.confidence !== null ? `，置信度 ${claim.confidence}` : ''}{'）'}
      </span>
    </span>
  );
}

/** 「归类依据」: claim, behaviour profile, clues, and the flags per workload (each flagged workload is a case for that user). */
export function TriageSection({ triage, kb }: { triage: InspectionBinaryTriageDto; kb: InspectionKbDto | undefined }) {
  return (
    <SectionCard
      title="归类依据"
      description="每次评估按线索重新计算，不是裁决：行为变了，下一次快照就会回到待分诊。"
      testId="binary-triage"
      actions={<TriageChip status={triage.status} />}
    >
      {triage.status === null && triage.clues.length === 0 ? (
        <p className="text-sm text-muted-foreground">这个二进制目前不是任何在线主机上的未定论程序，没有归类。</p>
      ) : (
        <div className="space-y-4">
          <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[8rem_1fr]">
            <dt className="text-muted-foreground">它自称是</dt>
            <dd data-testid="triage-claim"><ClaimLine triage={triage} kb={kb} /></dd>
            <dt className="text-muted-foreground">行为画像</dt>
            <dd data-testid="triage-profile">{triageProfileLabel(triage.profile, kb)}</dd>
          </dl>
          {triage.clues.length > 0 ? (
            <ul className="list-disc space-y-0.5 pl-5 text-sm" data-testid="triage-clues">
              {triage.clues.map((clue, index) => <li key={`${index}:${clue}`} className="break-words">{clue}</li>)}
            </ul>
          ) : null}
          {triage.flags.length > 0 ? (
            <div className="space-y-2" data-testid="triage-flags">
              <p className="text-sm font-medium">异常（{triage.flags.length}）</p>
              <ul className="space-y-2">
                {triage.flags.map((flag, index) => (
                  <li key={`${index}:${flag.kind}:${flag.detail}`} className="grid gap-2 rounded-md border p-3 sm:grid-cols-[12rem_1fr_14rem]">
                    <Badge variant="warning" className="w-fit font-normal">{triageFlagLabel(flag.kind)}</Badge>
                    <p className="break-words text-sm">{flag.detail}</p>
                    {flag.workload ? <WorkloadRef workload={flag.workload} /> : <p className="text-xs text-muted-foreground">程序本身</p>}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </SectionCard>
  );
}
