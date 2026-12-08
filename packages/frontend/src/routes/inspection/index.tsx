import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router';
import { RequireAccess } from '../../components/require-access.js';
import { ACCESS } from '../../lib/route-access.js';

export const Route = createFileRoute('/inspection/')({
  component: InspectionRoute,
});

const LazyInspectionPage = lazyRouteComponent(() => import('../../pages/inspection-page.js'));

function InspectionRoute() {
  return (
    <RequireAccess rule={ACCESS.inspection}>
      <LazyInspectionPage />
    </RequireAccess>
  );
}
