import { createClient, type SupabaseClient } from '@supabase/supabase-js';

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
 */

const url = import.meta.env.VITE_SUPABASE_URL;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

function isConfigured(value: string | undefined): value is string {
  return (
    value !== undefined &&
    value !== '' &&
    !value.startsWith('your-') &&
    !value.includes('your-project-ref')
  );
}

export const isSupabaseConfigured = isConfigured(url) && isConfigured(anonKey);

let client: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient | null {
  if (!isSupabaseConfigured) {
    return null;
  }
  client ??= createClient(url as string, anonKey as string, {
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
