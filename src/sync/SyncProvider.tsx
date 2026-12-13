import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/db/db';
import { getWriteContext } from '@/db/session';
import { isSupabaseConfigured } from '@/lib/supabase-config';
import { SyncEngine } from '@/sync/engine';
import type { SyncTransport } from '@/sync/transport';
import { FALLBACK_STATUS, SyncContext, type SyncContextValue } from '@/sync/sync-context';

/**
 * Wires the sync engine into React.
 *
 * The engine itself is plain TypeScript with no React in it, which is what
 * lets the tests run it against two databases at once. This provider is the
 * only adapter: it builds one engine, starts it, and publishes its status.
 *
 * ## How a local write triggers a push
 *
 * Not by every repository calling the engine — one forgotten call site would
 * silently stop syncing. Instead the provider watches the outbox with
 * `useLiveQuery`. Dexie notifies on every write to it, and the outbox is
 * written in the same transaction as the row it describes, so "the outbox
 * grew" is an exact and unmissable signal that there is something to push.
 */

/**
 * Load the Supabase transport, or nothing.
 *
 * Dynamically imported so that `@supabase/supabase-js` — roughly 200 kB — is
 * fetched only by a build that has credentials, and never by someone using
 * SplitSync purely on one device.
 */
async function loadTransport(): Promise<SyncTransport | null> {
  if (!isSupabaseConfigured) {
    return null;
  }
  const [{ getSupabase }, { SupabaseTransport }] = await Promise.all([
    import('@/lib/supabase'),
    import('@/sync/supabase-transport'),
  ]);
  const client = getSupabase();
  return client === null ? null : new SupabaseTransport(client);
}

export function SyncProvider({ children }: { readonly children: ReactNode }) {
  const [engine, setEngine] = useState<SyncEngine | null>(null);

  useEffect(() => {
    let active = true;
    let started: SyncEngine | null = null;

    // The write context is read from IndexedDB — it carries the local user and
    // the persisted clock — and the transport is fetched over the network, so
    // the engine cannot exist until both resolve. The app is fully usable in
    // the meantime, which is exactly why this is not blocking.
    void Promise.all([getWriteContext(), loadTransport()]).then(([ctx, transport]) => {
      if (!active) {
        return;
      }
      started = new SyncEngine({ ctx, transport });
      started.start();
      setEngine(started);
    });

    return () => {
      active = false;
      started?.stop();
    };
  }, []);

  const pending = useLiveQuery(() => db.outbox.count(), [], 0);
  const lastPending = useRef(pending);
  useEffect(() => {
    const grew = pending > lastPending.current;
    lastPending.current = pending;
    if (grew && engine !== null) {
      engine.notifyLocalWrite();
    }
  }, [pending, engine]);

  const status = useSyncExternalStore(
    (onChange) => engine?.subscribe(onChange) ?? (() => undefined),
    () => engine?.getStatus() ?? FALLBACK_STATUS,
    () => FALLBACK_STATUS,
  );

  const value = useMemo<SyncContextValue>(
    () => ({
      // The engine's own count can lag a beat behind a write it has not been
      // told about yet; the live query is always current, so it wins.
      status: { ...status, pending },
      syncNow: () => {
        engine?.requestSync(0);
      },
      isConfigured: isSupabaseConfigured,
    }),
    [status, pending, engine],
  );

  return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>;
}
