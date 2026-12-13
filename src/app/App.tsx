import { RouterProvider } from 'react-router-dom';
import { router } from '@/app/router';
import { SyncProvider } from '@/sync/SyncProvider';

/**
 * Application root.
 *
 * Deliberately thin: there is no data-loading provider here because the local
 * Dexie database is the only source of truth the UI reads, and `useLiveQuery`
 * subscribes to it directly. `SyncProvider` does not change that — it runs the
 * background sync and publishes its status, but no component ever awaits it,
 * and with Supabase unconfigured the app behaves exactly as it did without it.
 */
export function App() {
  return (
    <SyncProvider>
      <RouterProvider router={router} />
    </SyncProvider>
  );
}
