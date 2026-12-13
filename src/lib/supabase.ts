import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { isSupabaseConfigured, supabaseCredentials } from '@/lib/supabase-config';

/**
 * The Supabase client — optional by design.
 *
 * SplitSync must run with no backend at all: before sign-in, with no network,
 * and in a checkout where nobody has filled in `.env`. So this returns `null`
 * when it is not configured, and every caller treats that as "stay local",
 * not as an error. Nothing in the UI may depend on this being non-null.
 *
 * Both values are safe in a browser bundle: the anon key grants only what Row
 * Level Security allows. The `service_role` key must never appear here.
 *
 * Import this module *dynamically*. It pulls in `@supabase/supabase-js`, and
 * a user who never signs in should not pay for it. `isSupabaseConfigured` is
 * re-exported from `@/lib/supabase-config`, which is safe to import eagerly.
 */

export { isSupabaseConfigured };

let client: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient | null {
  if (supabaseCredentials === null) {
    return null;
  }
  client ??= createClient(supabaseCredentials.url, supabaseCredentials.anonKey, {
    auth: {
      // Cache the session so the app stays signed in offline after the first
      // login — the whole point of an offline-first app.
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      storageKey: 'splitsync.auth',
    },
    realtime: {
      // Modest rate: the sync engine also polls, so Realtime is an
      // optimisation for instant updates, not the correctness mechanism.
      params: { eventsPerSecond: 5 },
    },
  });
  return client;
}
