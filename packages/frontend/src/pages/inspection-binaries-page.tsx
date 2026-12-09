import { Page, PageHeader } from '../components/layout/page-header.js';
import { BinariesList } from '../components/inspection/binaries-list.js';
import { InspectionNav } from '../components/inspection/inspection-nav.js';
import { ShadowModeBanner } from '../components/inspection/overview.js';

/** 巡查 binaries: executables seen in containers and what is decided about them. */
export default function InspectionBinariesPage() {
  return (
    <Page testId="inspection-binaries">
      <PageHeader title="二进制" description="容器里运行过的可执行文件；裁决由管理员作出" />
      <InspectionNav />
      <ShadowModeBanner />
      <BinariesList />
    </Page>
  );
}
