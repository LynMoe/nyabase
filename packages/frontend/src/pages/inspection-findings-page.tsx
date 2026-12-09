import { getRouteApi } from '@tanstack/react-router';
import { Page, PageHeader } from '../components/layout/page-header.js';
import { FindingsList } from '../components/inspection/findings-list.js';
import { InspectionNav } from '../components/inspection/inspection-nav.js';
import { ShadowModeBanner } from '../components/inspection/overview.js';

const routeApi = getRouteApi('/inspection/findings/');

/** 巡查 findings: what the inspector saw, filtered; 建议 is only what the policy would do. */
export default function InspectionFindingsPage() {
  const { grade, category } = routeApi.useSearch();
  return (
    <Page testId="inspection-findings">
      <PageHeader title="发现" description="按容器与对象汇总的巡查发现" />
      <InspectionNav />
      <ShadowModeBanner />
      <FindingsList key={`${grade ?? ''}:${category ?? ''}`} initialGrade={grade} initialCategory={category} />
    </Page>
  );
}
