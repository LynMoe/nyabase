import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router';
import { RequireAccess } from '../../components/require-access.js';
import { ACCESS } from '../../lib/route-access.js';

export const Route = createFileRoute('/oidc-clients/')({
  component: OidcClientsRoute,
});

const LazyOidcClientsPage = lazyRouteComponent(() => import('../../pages/oidc-clients-page.js'));

function OidcClientsRoute() {
  return (
    <RequireAccess rule={ACCESS.oidcClients}>
      <LazyOidcClientsPage />
    </RequireAccess>
  );
}
