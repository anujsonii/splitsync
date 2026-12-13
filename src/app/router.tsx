import { Suspense, lazy, type ReactNode } from 'react';
import { createBrowserRouter, type RouteObject } from 'react-router-dom';
import { AppLayout } from '@/app/AppLayout';
import { routes } from '@/app/routes';
import { NotFoundPage } from '@/app/NotFoundPage';
import { GroupsPage } from '@/features/groups/GroupsPage';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * The route tree, separate from the router instance so tests can mount it in
 * a memory router instead of driving the real browser history.
 *
 * ## What is split and what is not
 *
 * The groups list is the landing screen and is bundled eagerly: lazy-loading
 * the first thing every user sees only adds a round trip before anything
 * appears. Everything else is split, because each route pulls in a meaningful
 * amount that most sessions never touch — the group detail screen brings the
 * expense editor, the receipt scanner and the charts; the account screen
 * brings the sign-in flow.
 *
 * This is why the lazy boundaries are per route rather than per component: a
 * route is the natural unit a user navigates to, so it is the unit whose cost
 * can be honestly deferred.
 */

const GroupDetailPage = lazy(async () => ({
  default: (await import('@/features/groups/GroupDetailPage')).GroupDetailPage,
}));
const ActivityPage = lazy(async () => ({
  default: (await import('@/features/activity/ActivityPage')).ActivityPage,
}));
const AccountPage = lazy(async () => ({
  default: (await import('@/features/auth/AccountPage')).AccountPage,
}));

/**
 * The fallback shown while a route's chunk loads.
 *
 * Skeletons rather than a spinner, and the same skeletons the pages
 * themselves use while querying the database — so a slow network and a slow
 * query look identical, and the screen does not visibly change shape twice on
 * the way in.
 */
function RouteFallback() {
  return (
    <section className="flex flex-col gap-5" aria-busy="true">
      <Skeleton className="h-8 w-40 rounded-lg" />
      <div className="flex flex-col gap-3">
        {[0, 1, 2].map((index) => (
          <Skeleton key={index} className="h-20 w-full rounded-xl" />
        ))}
      </div>
    </section>
  );
}

function Lazy({ children }: { readonly children: ReactNode }) {
  return <Suspense fallback={<RouteFallback />}>{children}</Suspense>;
}

export const routeObjects: RouteObject[] = [
  {
    path: '/',
    element: <AppLayout />,
    children: [
      { index: true, element: <GroupsPage /> },
      {
        path: 'groups/:groupId',
        element: (
          <Lazy>
            <GroupDetailPage />
          </Lazy>
        ),
      },
      {
        path: 'activity',
        element: (
          <Lazy>
            <ActivityPage />
          </Lazy>
        ),
      },
      {
        path: 'account',
        element: (
          <Lazy>
            <AccountPage />
          </Lazy>
        ),
      },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
];

export const router = createBrowserRouter(routeObjects);

export { routes };
