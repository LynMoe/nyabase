import { Page, PageHeader } from '../components/layout/page-header.js';
import { InspectionNav } from '../components/inspection/inspection-nav.js';
import { InspectionQueryView } from '../components/inspection/inspection-query-view.js';
import { KnowledgeBaseView } from '../components/inspection/kb-view.js';
import { useInspectionKb } from '../components/inspection/use-inspection-kb.js';

/** 知识库: the categories and families the inspector classifies by (read only). */
export default function InspectionKbPage() {
  const query = useInspectionKb();
  return (
    <Page testId="inspection-kb">
      <PageHeader title="知识库" description="巡查按类别与家族归类；允许、灰色与违规类别各有默认处置建议" />
      <InspectionNav />
      <InspectionQueryView query={query} resourceName="知识库" loadingLabel="加载知识库...">
        {(kb) => <KnowledgeBaseView kb={kb} />}
      </InspectionQueryView>
    </Page>
  );
}
