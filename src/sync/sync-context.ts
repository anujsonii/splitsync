import { createContext, useContext } from 'react';
import type { SyncStatus } from '@/sync/engine';

/**
 * The sync context, kept apart from the provider component.
 *
 * Separate module because a file that exports both a component and other
 * values breaks React Fast Refresh — editing the component would reload the
 * context too, remounting the tree and dropping its state.
 */

export interface SyncContextValue {
  readonly status: SyncStatus;
  /** Force a sync now, for the retry affordance in the badge. */
  readonly syncNow: () => void;
  /** False when Supabase is not configured: the app is local-only. */
  readonly isConfigured: boolean;
}

/**
 * What components see before the engine exists, and in tests that render a
 * component without a provider: a local-only app with nothing pending.
 */
export const FALLBACK_STATUS: SyncStatus = {
  phase: 'disabled',
  pending: 0,
  lastSyncedAt: null,
  error: null,
  stuck: false,
};

export const SyncContext = createContext<SyncContextValue>({
  status: FALLBACK_STATUS,
  syncNow: () => undefined,
  isConfigured: false,
});

export function useSync(): SyncContextValue {
  return useContext(SyncContext);
}
