/**
 * Whether Supabase is configured — and nothing else.
 *
 * A module of its own, holding no import of `@supabase/supabase-js`, because
 * the answer is needed *eagerly* (the sync badge says "On this device" when it
 * is false) while the client itself is loaded *lazily*. If this lived beside
 * `getSupabase`, asking the question would download the entire library —
 * around 200 kB that a local-only user would never use.
 */

const url = import.meta.env.VITE_SUPABASE_URL;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

/**
 * A value counts as configured only if it was actually filled in. The
 * placeholder checks matter: a `.env` copied from `.env.example` and left
 * untouched would otherwise look configured, and the app would spend every
 * sync cycle failing to reach `https://your-project-ref.supabase.co`.
 */
function isFilledIn(value: string | undefined): value is string {
  return (
    value !== undefined &&
    value !== '' &&
    !value.startsWith('your-') &&
    !value.includes('your-project-ref')
  );
}

export const isSupabaseConfigured = isFilledIn(url) && isFilledIn(anonKey);

/** The raw values, for `getSupabase` only. */
export const supabaseCredentials = isSupabaseConfigured
  ? { url: url as string, anonKey: anonKey as string }
  : null;
