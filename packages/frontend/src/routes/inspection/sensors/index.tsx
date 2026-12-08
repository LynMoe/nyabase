import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router';
import { RequireAccess } from '../../../components/require-access.js';
import { ACCESS } from '../../../lib/route-access.js';

export const Route = createFileRoute('/inspection/sensors/')({
  component: InspectionSensorsRoute,
});

const LazyPage = lazyRouteComponent(() => import('../../../pages/inspection-sensors-page.js'));

function InspectionSensorsRoute() {
  return (
    <RequireAccess rule={ACCESS.inspection}>
      <LazyPage />
    </RequireAccess>
  );
}
