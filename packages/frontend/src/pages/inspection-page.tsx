import { useQuery } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import type { InspectionOverviewDto } from '@nyabase/common';
import { Button } from '../components/ui/button.js';
import { Page, PageHeader } from '../components/layout/page-header.js';
import { InspectionNav } from '../components/inspection/inspection-nav.js';
import { InspectionQueryView } from '../components/inspection/inspection-query-view.js';
import { InspectionOverview, ShadowModeBanner } from '../components/inspection/overview.js';
import { useInspectionKb } from '../components/inspection/use-inspection-kb.js';
import { api } from '../lib/api.js';
import { INSPECTION_API } from '../lib/inspection.js';
import { queryKeys } from '../lib/query-keys.js';

/** 巡查 overview: shadow-mode banner, counts, sensors and freshness. */
export default function InspectionPage() {
  const kb = useInspectionKb();
  const query = useQuery({
    queryKey: queryKeys.inspection.overview,
    queryFn: () => api.get<InspectionOverviewDto>(`${INSPECTION_API}/overview`),
    refetchInterval: 30_000,
  });
  return (
    <Page testId="inspection">
      <PageHeader
        title="巡查"
        description="容器内进程与二进制的巡查结果"
        actions={(
          <Button variant="outline" size="icon" aria-label="刷新巡查概览" onClick={() => { void query.refetch(); }}>
            <RefreshCw className={`h-4 w-4 ${query.isFetching ? 'animate-spin' : ''}`} />
          </Button>
        )}
      />
      <InspectionNav />
      <ShadowModeBanner />
      <InspectionQueryView query={query} resourceName="巡查概览" loadingLabel="加载巡查概览...">
        {(overview) => <InspectionOverview overview={overview} kb={kb.data} />}
      </InspectionQueryView>
    </Page>
  );
}
