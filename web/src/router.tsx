import { createRootRoute, createRoute, createRouter, Outlet } from '@tanstack/react-router';
import type { Nav } from '@/components/Workspace';
import Home from '@/routes/Home';
import LoggedIn from '@/routes/LoggedIn';
import Logout from '@/routes/Logout';
import Privacy from '@/routes/Privacy';
import Support from '@/routes/Support';

const VIEWS = ['all', 'notebook', 'tag', 'shared', 'trash', 'search', 'import'] as const;

const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);

/** The URL is the navigation state: view, selected id, note, search query and filters. */
export function validateSearch(raw: Record<string, unknown>): Nav {
  const v = VIEWS.find((x) => x === raw.v);
  return {
    v,
    id: str(raw.id),
    note: str(raw.note),
    q: str(raw.q),
    nb: str(raw.nb),
    tag: str(raw.tag),
  };
}

const rootRoute = createRootRoute({ component: () => <Outlet /> });

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  validateSearch,
  component: Home,
});

const loggedInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/loggedin',
  component: LoggedIn,
});

const logoutRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/logout',
  component: Logout,
});

// Public pages: no auth guard, they render without signing in.
const privacyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/privacy',
  component: Privacy,
});

const supportRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/support',
  component: Support,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  loggedInRoute,
  logoutRoute,
  privacyRoute,
  supportRoute,
]);

export const router = createRouter({ routeTree });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
