import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { FileQuestion } from 'lucide-react';
import type { InspectionBinaryDto, InspectionBinaryTriageFilter } from '@nyabase/common';
import { useInspectionPages } from '../../hooks/use-inspection-pages.js';
import { BINARY_STATES, BINARY_TRIAGE_OPTIONS, type BinaryStateFilter } from '../../lib/inspection.js';
import { queryKeys } from '../../lib/query-keys.js';
import { Button } from '../ui/button.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import { EmptyState } from '../layout/empty-state.js';
import { SegmentedFilter } from '../layout/list-search.js';
import { FactsSummary, VerdictLine } from './binary-summary.js';
import { CopyShaButton } from './copy-text.js';
import { InspectionQueryView } from './inspection-query-view.js';
import { TriageCell } from './triage-summary.js';
import { useInspectionKb } from './use-inspection-kb.js';

const EMPTY_TEXT: Record<InspectionBinaryTriageFilter, { title: string; description?: string }> = {
  needed: { title: '没有待分诊的二进制', description: '在线主机上没有需要人工查看的程序。' },
  awaiting: { title: '没有等待分析的二进制' },
  auto: { title: '没有自动归类的二进制' },
  all: { title: '没有二进制' },
};

/** Binaries seen in the fleet; the ones that need a person first. */
export function BinariesList() {
  const [triage, setTriage] = useState<InspectionBinaryTriageFilter>('needed');
  const [state, setState] = useState<BinaryStateFilter>('all');
  const kb = useInspectionKb().data;
  // 「范围」 is about live evaluations; the verdict filter only applies to the full list.
  const params = { triage, ...(triage === 'all' && state !== 'all' ? { state } : {}) };
  const query = useInspectionPages<InspectionBinaryDto>(queryKeys.inspection.binaries(params), '/binaries', params);
  const rows = query.data?.pages.flatMap((page) => page.items) ?? [];
  const empty = EMPTY_TEXT[triage];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedFilter label="范围" value={triage} onChange={setTriage} options={BINARY_TRIAGE_OPTIONS} />
        {triage === 'all' ? <SegmentedFilter label="裁决状态" value={state} onChange={setState} options={BINARY_STATES} /> : null}
      </div>
      <InspectionQueryView
        query={query}
        resourceName="二进制"
        loadingLabel="加载二进制..."
        showEmpty={rows.length === 0}
        empty={<EmptyState icon={FileQuestion} title={empty.title} {...(empty.description ? { description: empty.description } : {})} />}
      >
        {() => (
          <div className="space-y-3">
            <div className="overflow-hidden rounded-lg border">
              <Table className="min-w-[1000px]">
                <TableHeader>
                  <TableRow>
                    <TableHead>sha256</TableHead>
                    <TableHead>路径</TableHead>
                    <TableHead className="text-right">进程 / 容器</TableHead>
                    <TableHead>归类</TableHead>
                    <TableHead>特征</TableHead>
                    <TableHead>裁决</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((binary) => (
                    <TableRow key={binary.sha256} data-testid="binary-row">
                      <TableCell className="whitespace-nowrap">
                        <span className="inline-flex items-center gap-1"><Link
                          to="/inspection/binaries/$sha256"
                          params={{ sha256: binary.sha256 }}
                          className="font-mono text-xs underline-offset-4 hover:underline"
                          title={binary.sha256}
                        >
                          {binary.sha256.slice(0, 12)}
                        </Link>
                        <CopyShaButton sha256={binary.sha256} /></span>
                      </TableCell>
                      <TableCell className="min-w-[14rem] max-w-[24rem] whitespace-normal">
                        {binary.exePaths.slice(0, 2).map((path) => (
                          <div key={path} className="break-all font-mono text-xs">{path}</div>
                        ))}
                        {binary.exePaths.length > 2 ? (
                          <div className="text-xs text-muted-foreground">另有 {binary.exePaths.length - 2} 个路径</div>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{binary.processCount} / {binary.workloadCount}</TableCell>
                      <TableCell><TriageCell triage={binary.triage} /></TableCell>
                      <TableCell><FactsSummary binary={binary} /></TableCell>
                      <TableCell>
                        {binary.verdict ? <VerdictLine verdict={binary.verdict} kb={kb} /> : <span className="text-xs text-muted-foreground">待裁决</span>}
                        {binary.suggestion ? <div className="mt-1"><VerdictLine verdict={binary.suggestion} kb={kb} suggestion /></div> : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            {query.hasNextPage ? (
              <div className="flex justify-center">
                <Button variant="outline" disabled={query.isFetchingNextPage} onClick={() => { void query.fetchNextPage(); }}>
                  {query.isFetchingNextPage ? '加载中...' : '加载更多'}
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </InspectionQueryView>
    </div>
  );
}
