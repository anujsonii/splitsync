import { useEffect, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { getSupabase, isSupabaseConfigured } from '@/lib/supabase';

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
 */
export function useSession(): SessionState {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(isSupabaseConfigured);

  useEffect(() => {
    const supabase = getSupabase();
    if (supabase === null) {
      return;
    }

    let active = true;
    void supabase.auth.getSession().then(({ data }) => {
      if (active) {
        setSession(data.session);
        setLoading(false);
      }
    });

    const { data: subscription } = supabase.auth.onAuthStateChange((_event, next) => {
      setSession(next);
      setLoading(false);
    });

    return () => {
      active = false;
      subscription.subscription.unsubscribe();
    };
  }, []);

  return { session, loading, available: isSupabaseConfigured };
}
