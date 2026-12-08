import type { InspectionFindingDetailDto, InspectionKbDto } from '@nyabase/common';
import { Badge } from '../ui/badge.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import { Field, FieldGrid } from '../layout/form-field.js';
import { SectionCard } from '../layout/section-card.js';
import { EVIDENCE_SOURCE_LABEL } from '../../lib/inspection.js';
import { relativeTime } from '../../lib/utils.js';
import { BinaryLink } from './binary-detail.js';
import { FactsSummary, VerdictLine } from './binary-summary.js';
import { FindingMarkers, GradeBadge, SuggestedDisposition } from './finding-badges.js';
import { ProcessList } from './process-list.js';
import { WorkloadRef } from './workload-ref.js';

/** One finding: what was seen, the evidence behind its grade, the processes and the binary. */
export function FindingDetail({ finding, kb }: { finding: InspectionFindingDetailDto; kb: InspectionKbDto | undefined }) {
  return (
    <div className="space-y-6">
      <SectionCard title="概况">
        <FieldGrid min="14rem">
          <Field label="容器" value={<WorkloadRef workload={finding.workload} />} />
          <Field label="对象" value={finding.subject.label} />
          <Field label="类别" value={finding.categoryName} />
          <Field label="家族" value={finding.familyName} />
          <Field
            label="等级"
            value={(
              <span className="flex flex-wrap items-center gap-1">
                <GradeBadge grade={finding.grade} />
                <FindingMarkers finding={finding} />
                {!finding.active ? <Badge variant="outline">已消失</Badge> : null}
              </span>
            )}
          />
          <Field label="处置" value={<SuggestedDisposition disposition={finding.suggestedDisposition} />} />
          <Field label="首次发现" value={new Date(finding.firstSeenAt).toLocaleString('zh-CN')} />
          <Field label="最近发现" value={`${new Date(finding.lastSeenAt).toLocaleString('zh-CN')}（${relativeTime(finding.lastSeenAt)}）`} />
        </FieldGrid>
      </SectionCard>
      <SectionCard title={`证据（${finding.evidence.length}）`} flush testId="finding-evidence">
        <Table className="min-w-[720px]">
          <TableHeader>
            <TableRow>
              <TableHead>等级</TableHead>
              <TableHead>来源</TableHead>
              <TableHead>产出者</TableHead>
              <TableHead>说明</TableHead>
              <TableHead>时间</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {finding.evidence.map((evidence) => (
              <TableRow key={evidence.id}>
                <TableCell><GradeBadge grade={evidence.grade} /></TableCell>
                <TableCell>{EVIDENCE_SOURCE_LABEL[evidence.source]}</TableCell>
                <TableCell className="font-mono text-xs">{evidence.producer} {evidence.producerVersion}</TableCell>
                <TableCell className="whitespace-pre-wrap break-words text-sm">{evidence.detail}</TableCell>
                <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{relativeTime(evidence.observedAt)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </SectionCard>
      <SectionCard title={`进程（${finding.processes.length}）`}>
        <ProcessList processes={finding.processes} />
      </SectionCard>
      {finding.binary ? (
        <SectionCard title="关联二进制">
          <div className="space-y-2">
            <BinaryLink sha256={finding.binary.sha256} />
            <FactsSummary binary={finding.binary} />
            {finding.binary.verdict ? <VerdictLine verdict={finding.binary.verdict} kb={kb} /> : <p className="text-sm text-muted-foreground">待裁决</p>}
          </div>
        </SectionCard>
      ) : null}
    </div>
  );
}
