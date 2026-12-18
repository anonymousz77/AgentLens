/**
 * Sentry for the API (DESIGN §11): errors and a sampled trace per request,
 * tagged with the release. A no-op when SENTRY_DSN is unset: the SDK is not
 * even loaded. Nothing personal is sent: no user, IP, headers, cookies,
 * bodies, query strings or local variables (the session data and API keys
 * never reach an event).
 */
import { waitUntil } from "@vercel/functions";
import type { NodeOptions } from "@sentry/node";

export interface Monitor {
  readonly enabled: boolean;
  captureException(err: unknown, context: Record<string, string>): void;
  trace<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

type SentryModule = typeof import("@sentry/node");

const NOOP: Monitor = {
  enabled: false,
  captureException: () => undefined,
  trace: (_name, fn) => fn(),
};

/** Removes everything that could identify a person or carry request data. */
export function scrubEvent<E extends { request?: unknown; user?: unknown; extra?: unknown; breadcrumbs?: unknown }>(
  event: E
): E {
  delete event.request;
  delete event.user;
  delete event.breadcrumbs;
  return event;
}

export function sentryOptions(env: NodeJS.ProcessEnv): NodeOptions {
  const dsn = env["SENTRY_DSN"];
  const rate = Number(env["SENTRY_TRACES_SAMPLE_RATE"] ?? "0.1");
  return {
    ...(dsn ? { dsn } : {}),
    environment: env["SENTRY_ENVIRONMENT"] ?? env["VERCEL_ENV"] ?? "development",
    release: env["SENTRY_RELEASE"] ?? env["VERCEL_GIT_COMMIT_SHA"],
    tracesSampleRate: Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : 0.1,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      stackFrameVariables: false,
    },
    beforeSend: scrubEvent,
  };
}

export function createMonitor(env: NodeJS.ProcessEnv): Monitor {
  const dsn = env["SENTRY_DSN"];
  if (dsn === undefined || dsn.trim() === "") return NOOP;

  const ready: Promise<SentryModule | null> = import("@sentry/node")
    .then((Sentry) => {
      Sentry.init(sentryOptions(env));
      return Sentry;
    })
    .catch((err: unknown) => {
      console.error(JSON.stringify({ level: "error", msg: "sentry init failed", error: String(err) }));
      return null;
    });

  // Functions can be frozen right after the response: send queued events first.
  const flushLater = (Sentry: SentryModule) => {
    const flushing = Sentry.flush(2000).then(() => undefined);
    try {
      waitUntil(flushing);
    } catch {
      // Outside Vercel (local server) the promise simply runs on.
    }
  };

  return {
    enabled: true,
    captureException(err, context) {
      void ready.then((Sentry) => {
        if (!Sentry) return;
        Sentry.withScope((scope) => {
          for (const [k, v] of Object.entries(context)) scope.setTag(k, v);
          Sentry.captureException(err);
        });
        flushLater(Sentry);
      });
    },
    async trace(name, fn) {
      const Sentry = await ready;
      if (!Sentry) return fn();
      try {
        return await Sentry.startSpan({ name, op: "http.server" }, fn);
      } finally {
        flushLater(Sentry);
      }
    },
  };
}
