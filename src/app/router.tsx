import { createBrowserRouter, type RouteObject } from 'react-router-dom';
import { AppLayout } from '@/app/AppLayout';
import { routes } from '@/app/routes';
import { NotFoundPage } from '@/app/NotFoundPage';
import { GroupsPage } from '@/features/groups/GroupsPage';
import { GroupDetailPage } from '@/features/groups/GroupDetailPage';
import { ActivityPage } from '@/features/groups/ActivityPage';
import { AccountPage } from '@/features/auth/AccountPage';

/**
 * The route tree, separate from the router instance so tests can mount it in
 * a memory router instead of driving the real browser history.
 */
export const routeObjects: RouteObject[] = [
  {
    path: '/',
    element: <AppLayout />,
    children: [
      { index: true, element: <GroupsPage /> },
      { path: 'groups/:groupId', element: <GroupDetailPage /> },
      { path: 'activity', element: <ActivityPage /> },
      { path: 'account', element: <AccountPage /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
];

export const router = createBrowserRouter(routeObjects);

export { routes };
