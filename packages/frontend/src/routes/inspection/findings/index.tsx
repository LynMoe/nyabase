import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router';
import { RequireAccess } from '../../../components/require-access.js';
import { parseFindingsSearch } from '../../../lib/inspection.js';
import { ACCESS } from '../../../lib/route-access.js';

export const Route = createFileRoute('/inspection/findings/')({
  component: InspectionFindingsRoute,
  validateSearch: parseFindingsSearch,
});

const LazyPage = lazyRouteComponent(() => import('../../../pages/inspection-findings-page.js'));

function InspectionFindingsRoute() {
  return (
    <RequireAccess rule={ACCESS.inspection}>
      <LazyPage />
    </RequireAccess>
  );
}
