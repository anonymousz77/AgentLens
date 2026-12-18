/**
 * Production wiring for the handlers: the Supabase store from environment
 * variables, one JSON log line per request, and Sentry when SENTRY_DSN is set.
 */
import type { Deps, RequestLog } from "./handlers.js";
import { SupabaseStore } from "./store.js";
import { createMonitor, type Monitor } from "./sentry.js";

export interface CloudEnv {
  SUPABASE_URL: string;
  SUPABASE_SECRET_KEY: string;
  SUPABASE_PUBLISHABLE_KEY: string;
}

/** Reads the required variables; legacy key names are accepted as fallbacks. */
export function readEnv(env: NodeJS.ProcessEnv = process.env): CloudEnv {
  const pick = (...names: string[]): string => {
    for (const n of names) {
      const v = env[n];
      if (v !== undefined && v.trim() !== "") return v.trim();
    }
    throw new Error(`Missing environment variable ${names[0]}`);
  };
  return {
    SUPABASE_URL: pick("SUPABASE_URL"),
    SUPABASE_SECRET_KEY: pick("SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY"),
    SUPABASE_PUBLISHABLE_KEY: pick("SUPABASE_PUBLISHABLE_KEY", "SUPABASE_ANON_KEY"),
  };
}

let cached: { deps: Deps; monitor: Monitor } | null = null;

/** Built once per instance (Fluid compute reuses instances across requests). */
export function productionDeps(): { deps: Deps; monitor: Monitor } {
  if (cached) return cached;
  const env = readEnv();
  const monitor = createMonitor(process.env);
  const store = new SupabaseStore({
    url: env.SUPABASE_URL,
    secretKey: env.SUPABASE_SECRET_KEY,
    publishableKey: env.SUPABASE_PUBLISHABLE_KEY,
  });
  cached = {
    monitor,
    deps: {
      store,
      log: (entry: RequestLog) => console.log(JSON.stringify({ level: "info", msg: "request", ...entry })),
      captureException: (err, context) => {
        console.error(
          JSON.stringify({ level: "error", msg: "request failed", ...context, error: err instanceof Error ? err.message : String(err) })
        );
        monitor.captureException(err, context);
      },
    },
  };
  return cached;
}
