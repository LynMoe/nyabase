import { Link } from '@tanstack/react-router';
import { Activity, Boxes, Bot, FileQuestion, Hourglass, ListChecks, ScanSearch, TriangleAlert } from 'lucide-react';
import { formatBytes, type InspectionKbDto, type InspectionOverviewDto } from '@nyabase/common';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert.js';
import { Badge } from '../ui/badge.js';
import { MetricTile, SectionCard } from '../layout/section-card.js';
import { GRADES, GRADE_LABEL, GRADE_VARIANT, categoryName } from '../../lib/inspection.js';
import { relativeTime } from '../../lib/utils.js';
import { ShadowStats } from './shadow-stats.js';
import { SensorsTable } from './sensors-table.js';

const RATIO_FORMAT = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });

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
        <MetricTile icon={FileQuestion} label="待分诊" value={String(counts.triage.needed)} sub="需要人看的程序：行为异常，或联网却没有任何说法且模型不会再看（不含解释器）" />
        <MetricTile icon={Hourglass} label="等待分析" value={String(counts.triage.awaiting)} sub="联网但还没有说法，模型分析已排队或即将进行" />
        <MetricTile icon={ListChecks} label="自动归类" value={String(counts.triage.auto)} sub="无对外网络，或有允许类别的说法且行为符合" />
        <MetricTile icon={Bot} label="待分诊脚本与无哈希进程组" value={String(counts.triage.neededScripts)} sub={`解释器脚本与没有程序哈希的进程；另有 ${counts.triage.autoScripts} 组自动归类`} />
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
      {/* An older inspector build sends no storage figures. */}
      {overview.storage ? <RetentionCard storage={overview.storage} /> : null}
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

/** What the inspector keeps on disk: the compressed scan archive and the stored executables (compressed vs as uploaded). */
function RetentionCard({ storage }: { storage: InspectionOverviewDto['storage'] }) {
  const ratio = storage.artifactsBytes > 0 ? storage.artifactsOriginalBytes / storage.artifactsBytes : null;
  return (
    <SectionCard title="留存" description="扫描记录与取样文件在磁盘上的占用（均为压缩后）" testId="inspection-retention">
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-muted-foreground">扫描存档</dt>
          <dd className="text-xl font-semibold tabular-nums" data-testid="inspection-archive-bytes">{formatBytes(storage.archiveBytes)}</dd>
          <dd className="text-xs text-muted-foreground">{storage.archiveOldestDay ? `最早 ${storage.archiveOldestDay}（UTC）` : '暂无记录'}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">取样文件</dt>
          <dd className="text-xl font-semibold tabular-nums" data-testid="inspection-artifacts-bytes">{formatBytes(storage.artifactsBytes)}</dd>
          <dd className="text-xs text-muted-foreground">
            原始大小 {formatBytes(storage.artifactsOriginalBytes)}{ratio !== null && ratio > 1 ? `，压缩 ${RATIO_FORMAT.format(ratio)} 倍` : ''}
          </dd>
        </div>
      </dl>
    </SectionCard>
  );
}
