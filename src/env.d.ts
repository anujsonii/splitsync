/// <reference types="vite/client" />

/**
 * Typed environment variables. Declaring them means a typo in
 * `import.meta.env.VITE_SUPABSE_URL` is a compile error rather than a runtime
 * `undefined`. Values are read in Phase 4; see `.env.example`.
 */
interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_ANON_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
