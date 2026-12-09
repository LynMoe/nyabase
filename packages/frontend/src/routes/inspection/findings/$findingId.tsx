import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router';
import { RequireAccess } from '../../../components/require-access.js';
import { ACCESS } from '../../../lib/route-access.js';

export const Route = createFileRoute('/inspection/findings/$findingId')({
  component: InspectionFindingRoute,
});

const LazyPage = lazyRouteComponent(() => import('../../../pages/inspection-finding-detail-page.js'));

function InspectionFindingRoute() {
  return (
    <RequireAccess rule={ACCESS.inspection}>
      <LazyPage />
    </RequireAccess>
  );
}
