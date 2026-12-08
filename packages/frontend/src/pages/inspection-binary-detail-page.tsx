import { useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import type { InspectionBinaryDetailDto } from '@nyabase/common';
import { Page, PageHeader } from '../components/layout/page-header.js';
import { BinaryActions } from '../components/inspection/binary-actions.js';
import { BinaryDetail } from '../components/inspection/binary-detail.js';
import { InspectionQueryView } from '../components/inspection/inspection-query-view.js';
import { useInspectionKb } from '../components/inspection/use-inspection-kb.js';
import { api } from '../lib/api.js';
import { INSPECTION_API, shortSha } from '../lib/inspection.js';
import { queryKeys } from '../lib/query-keys.js';

const routeApi = getRouteApi('/inspection/binaries/$sha256');

export default function InspectionBinaryDetailPage() {
  const { sha256 } = routeApi.useParams();
  const kb = useInspectionKb();
  const query = useQuery({
    queryKey: queryKeys.inspection.binary(sha256),
    queryFn: () => api.get<InspectionBinaryDetailDto>(`${INSPECTION_API}/binaries/${sha256}`),
  });
  return (
    <Page testId="inspection-binary">
      <PageHeader
        title={<span className="font-mono">{shortSha(sha256)}</span>}
        crumbs={[
          { label: '巡查', to: '/inspection' },
          { label: '二进制', to: '/inspection/binaries' },
          { label: shortSha(sha256) },
        ]}
        actions={query.data ? <BinaryActions binary={query.data} kb={kb.data} /> : undefined}
      />
      <InspectionQueryView query={query} resourceName="二进制" loadingLabel="加载二进制...">
        {(binary) => <BinaryDetail binary={binary} kb={kb.data} />}
      </InspectionQueryView>
    </Page>
  );
}
