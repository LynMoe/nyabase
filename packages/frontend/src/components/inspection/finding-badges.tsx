import type { InspectionDisposition, InspectionFindingDto, InspectionGrade } from '@nyabase/common';
import { Badge } from '../ui/badge.js';
import { DISPOSITION_LABEL, GRADE_LABEL, GRADE_VARIANT } from '../../lib/inspection.js';

export function GradeBadge({ grade }: { grade: InspectionGrade }) {
  return <Badge variant={GRADE_VARIANT[grade]} data-grade={grade}>{GRADE_LABEL[grade]}</Badge>;
}

/** Shadow mode only records: the disposition is what the policy would do. */
export function SuggestedDisposition({ disposition }: { disposition: InspectionDisposition }) {
  return <span className="text-xs text-muted-foreground">建议：{DISPOSITION_LABEL[disposition]}</span>;
}

export function FindingMarkers({ finding }: { finding: Pick<InspectionFindingDto, 'allowed' | 'grey'> }) {
  return (
    <>
      {finding.allowed ? <Badge variant="success">允许</Badge> : null}
      {finding.grey ? <Badge variant="secondary">灰色</Badge> : null}
    </>
  );
}
