import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router';
import { RequireAccess } from '../../../components/require-access.js';
import { ACCESS } from '../../../lib/route-access.js';

export const Route = createFileRoute('/inspection/binaries/')({
  component: InspectionBinariesRoute,
});

const LazyPage = lazyRouteComponent(() => import('../../../pages/inspection-binaries-page.js'));

function InspectionBinariesRoute() {
  return (
    <RequireAccess rule={ACCESS.inspection}>
      <LazyPage />
    </RequireAccess>
  );
}
