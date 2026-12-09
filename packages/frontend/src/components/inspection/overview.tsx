import { Link } from '@tanstack/react-router';
import { Activity, Boxes, FileQuestion, Hourglass, ScanSearch, TriangleAlert } from 'lucide-react';
import type { InspectionKbDto, InspectionOverviewDto } from '@nyabase/common';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert.js';
import { Badge } from '../ui/badge.js';
import { MetricTile, SectionCard } from '../layout/section-card.js';
import { GRADES, GRADE_LABEL, GRADE_VARIANT, categoryName } from '../../lib/inspection.js';
import { relativeTime } from '../../lib/utils.js';
import { ShadowStats } from './shadow-stats.js';
import { SensorsTable } from './sensors-table.js';

export function ShadowModeBanner() {
  return (
    <Alert variant="info" data-testid="inspection-shadow-banner">
      <ScanSearch className="h-4 w-4" />
      <AlertTitle>影子模式：只记录，不处置</AlertTitle>
      <AlertDescription>
        巡查只记录发现与建议处置，不会停机、限制网络或通知用户；用于先观察误报，再决定是否启用处置。
      </AlertDescription>
    </Alert>
  );
}

/** Counts, prohibited findings by category, sensors and freshness of the inspector. */
export function InspectionOverview({ overview, kb }: { overview: InspectionOverviewDto; kb: InspectionKbDto | undefined }) {
  const { counts } = overview;
  const prohibited = Object.entries(counts.prohibitedByCategory).sort(([, left], [, right]) => right - left);
  return (
    <div className="space-y-6">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <MetricTile icon={Boxes} label="工作负载" value={String(counts.workloads)} sub="巡查范围内的容器" />
        <MetricTile icon={Activity} label="进程" value={String(counts.processes)} sub="最近一次快照" />
        <MetricTile icon={FileQuestion} label="待分诊程序" value={String(counts.undecidedBinaries)} sub="正在运行、规则判不了、尚无人工或镜像裁决的二进制（不含解释器）" />
        <MetricTile icon={FileQuestion} label="未定论脚本与无哈希进程组" value={String(counts.undecidedOtherGroups)} sub="解释器脚本与没有程序哈希的进程" />
        <MetricTile icon={Hourglass} label="待取样文件" value={String(counts.artifactsPending)} sub="等待传感器上传" />
      </div>
      <SectionCard title="活跃发现" description="最近一次快照里仍在的发现，按置信度分级" testId="inspection-active-findings">
        <div className="flex flex-wrap items-center gap-4">
          {GRADES.map((grade) => (
            <Link key={grade} to="/inspection/findings" search={{ grade }} className="flex items-center gap-2">
              <Badge variant={GRADE_VARIANT[grade]}>{GRADE_LABEL[grade]}</Badge>
              <span className="text-xl font-semibold tabular-nums">{counts.activeFindings[grade]}</span>
            </Link>
          ))}
        </div>
      </SectionCard>
      <SectionCard
        title="违规发现（按类别）"
        description="活跃的违规发现；允许与灰色类别不计入"
        testId="inspection-prohibited"
      >
        {prohibited.length === 0 ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <TriangleAlert className="h-4 w-4" />目前没有违规发现
          </p>
        ) : (
          <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {prohibited.map(([category, count]) => (
              <li key={category} className="flex items-center justify-between rounded-md border px-3 py-2 text-sm">
                <Link to="/inspection/findings" search={{ category }} className="underline-offset-4 hover:underline">
                  {categoryName(kb, category)}
                </Link>
                <span className="font-semibold tabular-nums">{count}</span>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
      <ShadowStats />
      <SectionCard
        title="传感器"
        flush
        actions={<Link to="/inspection/sensors" className="text-sm underline-offset-4 hover:underline">详情</Link>}
        testId="inspection-sensors"
      >
        <SensorsTable sensors={overview.sensors} />
      </SectionCard>
      <p className="text-xs text-muted-foreground" data-testid="inspection-freshness">
        清点数据：{overview.inventoryAt ? `${relativeTime(overview.inventoryAt)}（${new Date(overview.inventoryAt).toLocaleString('zh-CN')}）` : '尚未收到'}
        {' · '}知识库版本 <span className="font-mono">{overview.kbVersion}</span>
      </p>
    </div>
  );
}
