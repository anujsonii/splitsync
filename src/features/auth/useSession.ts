import { useEffect, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { isSupabaseConfigured } from '@/lib/supabase-config';
import { getWriteContext } from '@/db/session';
import { linkAuthAccount } from '@/db/repositories/profile';

export interface SessionState {
  readonly session: Session | null;
  readonly loading: boolean;
  /** False when no backend is configured — the app still works, locally. */
  readonly available: boolean;
}

/**
 * The current auth session.
 *
 * Supabase caches the session in localStorage, so after one successful login
 * this resolves to a signed-in state even with no network. That is what lets
 * someone open the app on a flight and still be "signed in" — the token is
 * only actually needed when syncing.
 *
 * Signing in also *links* the account to the local user row rather than
 * replacing it. The local row already exists, and every group membership
 * created offline points at its id; swapping that id for the Supabase auth id
 * would orphan all of it. See `linkAuthAccount`.
 */
export function useSession(): SessionState {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(isSupabaseConfigured);

  useEffect(() => {
    if (!isSupabaseConfigured) {
      return;
    }

    let active = true;
    let unsubscribe: (() => void) | null = null;

    /** Attach the signed-in account to this device's existing local user. */
    const link = async (next: Session | null): Promise<void> => {
      if (next === null) {
        return;
      }
      const ctx = await getWriteContext();
      await linkAuthAccount(ctx, {
        authUserId: next.user.id,
        email: next.user.email ?? null,
      });
    };

    void (async () => {
      // Dynamic import keeps `@supabase/supabase-js` out of the main bundle;
      // see `@/lib/supabase`.
      const { getSupabase } = await import('@/lib/supabase');
      const supabase = getSupabase();
      if (supabase === null || !active) {
        return;
      }

      const { data } = await supabase.auth.getSession();
      if (!active) {
        return;
      }
      setSession(data.session);
      setLoading(false);
      await link(data.session);

      const { data: listener } = supabase.auth.onAuthStateChange((_event, next) => {
        setSession(next);
        setLoading(false);
        void link(next);
      });
      unsubscribe = () => {
        listener.subscription.unsubscribe();
      };
      if (!active) {
        unsubscribe();
      }
    })();

    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  return { session, loading, available: isSupabaseConfigured };
}
