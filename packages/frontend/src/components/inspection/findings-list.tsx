import { useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { ScanSearch } from 'lucide-react';
import type { InspectionFindingDto, InspectionGrade } from '@nyabase/common';
import { useInspectionPages } from '../../hooks/use-inspection-pages.js';
import { GRADES, GRADE_LABEL, categoryName, isPlainlyAllowed, isUuid } from '../../lib/inspection.js';
import { queryKeys } from '../../lib/query-keys.js';
import { relativeTime } from '../../lib/utils.js';
import { Badge } from '../ui/badge.js';
import { Button } from '../ui/button.js';
import { Label } from '../ui/label.js';
import { Switch } from '../ui/switch.js';
import { EmptyState } from '../layout/empty-state.js';
import { SelectField } from '../layout/form-field.js';
import { ListSearch, matchesSearch } from '../layout/list-search.js';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table.js';
import { FindingMarkers, GradeBadge, SuggestedDisposition } from './finding-badges.js';
import { InspectionQueryView } from './inspection-query-view.js';
import { useInspectionKb } from './use-inspection-kb.js';
import { WorkloadRef } from './workload-ref.js';

const ALL = 'all';

function FindingRow({ finding }: { finding: InspectionFindingDto }) {
  return (
    <TableRow data-testid="finding-row">
      <TableCell><WorkloadRef workload={finding.workload} /></TableCell>
      <TableCell className="max-w-[18rem]">
        <Link
          to="/inspection/findings/$findingId"
          params={{ findingId: finding.id }}
          className="break-words text-sm underline-offset-4 hover:underline"
        >
          {finding.subject.label}
        </Link>
      </TableCell>
      <TableCell>
        <div className="text-sm">{finding.categoryName}</div>
        {finding.familyName ? <div className="text-xs text-muted-foreground">{finding.familyName}</div> : null}
      </TableCell>
      <TableCell>
        <div className="flex flex-wrap items-center gap-1">
          <GradeBadge grade={finding.grade} />
          <FindingMarkers finding={finding} />
          {!finding.active ? <Badge variant="outline">已消失</Badge> : null}
        </div>
        <div className="mt-1"><SuggestedDisposition disposition={finding.suggestedDisposition} /></div>
      </TableCell>
      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
        <div title={finding.firstSeenAt}>首次 {relativeTime(finding.firstSeenAt)}</div>
        <div title={finding.lastSeenAt}>最近 {relativeTime(finding.lastSeenAt)}</div>
      </TableCell>
    </TableRow>
  );
}

/** Findings with filters; more rows load on demand ("加载更多"). */
export function FindingsList({
  initialGrade,
  initialCategory,
}: {
  initialGrade?: InspectionGrade;
  initialCategory?: string;
}) {
  const [activeOnly, setActiveOnly] = useState(true);
  // Plainly allowed categories (sshd, systemd, editors…) outnumber everything else; hidden by default.
  const [includeAllowed, setIncludeAllowed] = useState(false);
  const [grade, setGrade] = useState<string>(initialGrade ?? ALL);
  const [category, setCategory] = useState<string>(initialCategory ?? ALL);
  const [search, setSearch] = useState('');
  const kbQuery = useInspectionKb();
  const containerId = isUuid(search) ? search.trim() : undefined;
  const pickedAllowed = category !== ALL && isPlainlyAllowed(kbQuery.data, category);
  const params = {
    active: activeOnly ? 'true' : undefined,
    allowed: includeAllowed || pickedAllowed ? undefined : 'false',
    grade: grade === ALL ? undefined : grade,
    category: category === ALL ? undefined : category,
    containerId,
  };
  const query = useInspectionPages<InspectionFindingDto>(queryKeys.inspection.findings(params), '/findings', params);
  const rows = useMemo(
    () => (query.data?.pages.flatMap((page) => page.items) ?? []).filter((finding) => containerId !== undefined
      || matchesSearch(search, [finding.workload.name, finding.workload.ownerUsername, finding.workload.workloadId])),
    [query.data, search, containerId],
  );
  const categoryOptions: Array<[string, string]> = [
    [ALL, '全部类别'],
    ...(kbQuery.data?.categories ?? []).map((item): [string, string] => [item.id, item.name]),
  ];
  if (category !== ALL && !categoryOptions.some(([id]) => id === category)) {
    categoryOptions.push([category, categoryName(kbQuery.data, category)]);
  }
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex h-9 items-center gap-2">
          <Switch id="inspection-active-only" checked={activeOnly} onCheckedChange={setActiveOnly} />
          <Label htmlFor="inspection-active-only" className="text-sm font-normal">仅活跃</Label>
        </div>
        <div className="flex h-9 items-center gap-2">
          <Switch id="inspection-include-allowed" checked={includeAllowed} onCheckedChange={setIncludeAllowed} />
          <Label htmlFor="inspection-include-allowed" className="text-sm font-normal">含允许类别</Label>
        </div>
        <div className="w-40">
          <SelectField
            id="inspection-grade"
            label="置信度"
            value={grade}
            onChange={setGrade}
            options={[[ALL, '全部'], ...GRADES.map((item): [string, string] => [item, GRADE_LABEL[item]])]}
          />
        </div>
        <div className="w-56">
          <SelectField id="inspection-category" label="类别" value={category} onChange={setCategory} options={categoryOptions} />
        </div>
        <ListSearch value={search} onChange={setSearch} placeholder="搜索容器名 / 所有者，或粘贴容器 ID" className="sm:w-80" />
      </div>
      <InspectionQueryView
        query={query}
        resourceName="发现"
        loadingLabel="加载发现..."
        showEmpty={rows.length === 0 && !query.hasNextPage}
        empty={<EmptyState icon={ScanSearch} title="没有符合条件的发现" description="放宽筛选条件，取消「仅活跃」，或打开「含允许类别」。" />}
      >
        {() => (
          <div className="space-y-3">
            <div className="overflow-hidden rounded-lg border">
              <Table className="min-w-[860px]">
                <TableHeader>
                  <TableRow>
                    <TableHead>容器</TableHead>
                    <TableHead>对象</TableHead>
                    <TableHead>类别</TableHead>
                    <TableHead>等级与建议</TableHead>
                    <TableHead>时间</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((finding) => <FindingRow key={finding.id} finding={finding} />)}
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
