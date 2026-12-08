import { useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import type { InspectionFindingDetailDto } from '@nyabase/common';
import { Page, PageHeader } from '../components/layout/page-header.js';
import { FindingDetail } from '../components/inspection/finding-detail.js';
import { InspectionQueryView } from '../components/inspection/inspection-query-view.js';
import { useInspectionKb } from '../components/inspection/use-inspection-kb.js';
import { api } from '../lib/api.js';
import { INSPECTION_API } from '../lib/inspection.js';
import { queryKeys } from '../lib/query-keys.js';

const routeApi = getRouteApi('/inspection/findings/$findingId');

export default function InspectionFindingDetailPage() {
  const { findingId } = routeApi.useParams();
  const kb = useInspectionKb();
  const query = useQuery({
    queryKey: queryKeys.inspection.finding(findingId),
    queryFn: () => api.get<InspectionFindingDetailDto>(`${INSPECTION_API}/findings/${findingId}`),
  });
  const finding = query.data;
  return (
    <Page testId="inspection-finding">
      <PageHeader
        title={finding ? `${finding.categoryName}：${finding.subject.label}` : '发现'}
        crumbs={[
          { label: '巡查', to: '/inspection' },
          { label: '发现', to: '/inspection/findings' },
          { label: finding?.subject.label ?? '详情' },
        ]}
      />
      <InspectionQueryView query={query} resourceName="发现" loadingLabel="加载发现...">
        {(loaded) => <FindingDetail finding={loaded} kb={kb.data} />}
      </InspectionQueryView>
    </Page>
  );
}
