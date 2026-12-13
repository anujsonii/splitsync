import { RouterProvider } from 'react-router-dom';
import { router } from '@/app/router';

/**
 * Application root.
 *
 * Deliberately thin: there is no data-loading provider here because the local
 * Dexie database is the only source of truth the UI reads (Phase 2), and
 * `useLiveQuery` subscribes to it directly. Network sync is a background
 * process, never something a component awaits.
 */
export function App() {
  return <RouterProvider router={router} />;
}
