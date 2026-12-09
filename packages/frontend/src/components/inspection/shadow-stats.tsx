import { useQuery } from '@tanstack/react-query';
import type { InspectionStatsDto } from '@nyabase/common';
import { INSPECTION_STATS_DEFAULT_DAYS } from '@nyabase/common';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import { SectionCard } from '../layout/section-card.js';
import { api } from '../../lib/api.js';
import { GRADES, GRADE_LABEL, inspectionPath } from '../../lib/inspection.js';
import { queryKeys } from '../../lib/query-keys.js';
import { InspectionQueryView } from './inspection-query-view.js';

/** Token counts: 950, 12.3K, 4.56M. */
const TOKEN_FORMAT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 });

function percent(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 1000) / 10}%`;
}

export function agreementText(agreement: InspectionStatsDto['modelAgreement']): string {
  if (agreement.compared === 0) return '暂无可对比的裁决';
  return `模型与人工一致率：类别 ${percent(agreement.exactRate)}（${agreement.compared} 个），`
    + `是否违规 ${percent(agreement.allowedRate)}（${agreement.allowedComparable} 个）`;
}

/** `prompt / cached / completion` (k = thousands, M = millions) and the number of investigations behind them. */
/** `tokens` is absent when an older inspector build answered. */
export function tokensText(tokens: InspectionStatsDto['perDay'][number]['modelTokens'] | undefined): string {
  if (!tokens) return '—';
  if (tokens.investigations === 0) return '—';
  const short = (n: number) => TOKEN_FORMAT.format(n);
  return `${short(tokens.prompt)} / ${short(tokens.cached)} / ${short(tokens.completion)}（${tokens.investigations} 次）`;
}

function StatsTable({ stats }: { stats: InspectionStatsDto }) {
  const days = [...stats.perDay].reverse();
  return (
    <div className="space-y-3">
      <p className="text-sm" data-testid="inspection-agreement">{agreementText(stats.modelAgreement)}</p>
      <div className="overflow-hidden rounded-lg border">
        <Table className="min-w-[1000px]">
          <TableHeader>
            <TableRow>
              <TableHead>日期</TableHead>
              <TableHead className="text-right">新程序</TableHead>
              <TableHead className="text-right">其中未定论</TableHead>
              <TableHead className="text-right">自动归类 / 待分诊</TableHead>
              <TableHead className="text-right">人工裁决</TableHead>
              <TableHead className="text-right">模型调查（自动 / 手动）</TableHead>
              <TableHead className="text-right">模型 token（prompt / 缓存 / 输出）</TableHead>
              <TableHead className="text-right">新发现（{GRADES.map((grade) => GRADE_LABEL[grade]).join(' / ')}）</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {days.map((day) => (
              <TableRow key={day.date} data-testid="stats-row">
                <TableCell className="whitespace-nowrap tabular-nums">{day.date}</TableCell>
                <TableCell className="text-right tabular-nums">{day.newBinaries}</TableCell>
                <TableCell className="text-right tabular-nums">{day.newBinariesUndecided}</TableCell>
                <TableCell className="text-right tabular-nums">{day.newBinariesAuto} / {day.newBinariesNeeded}</TableCell>
                <TableCell className="text-right tabular-nums">{day.humanVerdicts}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {day.investigationsDone.auto} / {day.investigationsDone.manual}
                  {day.investigationsFailed.auto + day.investigationsFailed.manual > 0 ? (
                    <span className="ml-1 text-xs text-muted-foreground">
                      （失败 {day.investigationsFailed.auto} / {day.investigationsFailed.manual}）
                    </span>
                  ) : null}
                </TableCell>
                <TableCell className="text-right tabular-nums" data-testid="stats-tokens">{tokensText(day.modelTokens)}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {GRADES.map((grade) => day.newFindings[grade]).join(' / ')}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

/** 影子期统计: per-day volumes and how well the model agrees with human verdicts. */
export function ShadowStats({ days = INSPECTION_STATS_DEFAULT_DAYS }: { days?: number }) {
  const query = useQuery({
    queryKey: queryKeys.inspection.stats(days),
    queryFn: () => api.get<InspectionStatsDto>(inspectionPath('/stats', { days })),
  });
  return (
    <SectionCard title="影子期统计" description={`最近 ${days} 天（按 Asia/Shanghai 日期）`} testId="inspection-shadow-stats">
      <InspectionQueryView query={query} resourceName="影子期统计" loadingLabel="加载统计...">
        {(stats) => <StatsTable stats={stats} />}
      </InspectionQueryView>
    </SectionCard>
  );
}
