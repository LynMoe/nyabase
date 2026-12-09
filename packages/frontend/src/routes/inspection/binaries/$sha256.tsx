import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router';
import { RequireAccess } from '../../../components/require-access.js';
import { ACCESS } from '../../../lib/route-access.js';

export const Route = createFileRoute('/inspection/binaries/$sha256')({
  component: InspectionBinaryRoute,
});

const LazyPage = lazyRouteComponent(() => import('../../../pages/inspection-binary-detail-page.js'));

function InspectionBinaryRoute() {
  return (
    <RequireAccess rule={ACCESS.inspection}>
      <LazyPage />
    </RequireAccess>
  );
}
