import { useEffect, useState } from 'react';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import { isSupabaseConfigured } from '@/lib/supabase-config';
import { db } from '@/db/db';
import { getWriteContext, resetWriteContext } from '@/db/session';
import { linkAuthAccount } from '@/db/repositories/profile';
import { reconcileIdentity } from '@/db/repositories/adopt';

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
 *
 * Unless this is a second device. Then the account already owns a profile and
 * `users.auth_user_id` is unique, so there is nothing to link to — the local
 * profile has to step aside. See `reconcileIdentity`.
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
    const link = async (supabase: SupabaseClient, next: Session | null): Promise<void> => {
      if (next === null) {
        return;
      }
      const ctx = await getWriteContext();

      const adoption = await reconcileIdentity(db, ctx.userId, next.user.id, async () => {
        // `rpc` is typed from a generated `Database` type this project does
        // not have, so it widens to `any`. Narrowing it here keeps that `any`
        // from leaking any further than this line.
        const response = (await supabase.rpc('current_app_user_id')) as {
          readonly data: unknown;
          readonly error: { readonly message: string } | null;
        };
        if (response.error !== null) {
          throw new Error(response.error.message);
        }
        return typeof response.data === 'string' ? response.data : null;
      });

      if (adoption.adopted) {
        // The engine and every component that called `useWriteContext` are
        // holding the id that has just been retired. Clearing the memo is not
        // enough to reach them, and this happens exactly once per device —
        // right after the sign-in redirect — so a reload is both correct and
        // unnoticeable.
        resetWriteContext();
        window.location.reload();
        return;
      }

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
      await link(supabase, data.session);

      const { data: listener } = supabase.auth.onAuthStateChange((_event, next) => {
        setSession(next);
        setLoading(false);
        void link(supabase, next);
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
