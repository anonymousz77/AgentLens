/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" in demo builds (vite --mode demo) — serve synthetic data, no backend. */
  readonly VITE_DEMO?: string;
  /** "cloud" in Skry Cloud builds (vite --mode cloud): read an org from the Cloud API. */
  readonly VITE_DATA_SOURCE?: string;
  /** Cloud API base (default /api/v1, same origin). */
  readonly VITE_SKRY_CLOUD_API?: string;
  /** Slug of the public read-only demo org (default "demo"). */
  readonly VITE_SKRY_DEMO_ORG?: string;
  /** Supabase project URL and publishable key, for member sign-in. */
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string;
  /** Sentry DSN for the org dashboard; unset means no Sentry at all. */
  readonly VITE_SENTRY_DSN?: string;
  readonly VITE_SENTRY_ENVIRONMENT?: string;
  readonly VITE_SENTRY_RELEASE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
