import { Page, PageHeader } from '../components/layout/page-header.js';
import { InspectionNav } from '../components/inspection/inspection-nav.js';
import { SensorsSection } from '../components/inspection/sensors-section.js';

/** 传感器: the per-server agents that feed the inspector. */
export default function InspectionSensorsPage() {
  return (
    <Page testId="inspection-sensors-page">
      <PageHeader title="传感器" description="接入、查看与撤销巡查传感器" />
      <InspectionNav />
      <SensorsSection />
    </Page>
  );
}
