/**
 * Sentry for the org dashboard (DESIGN §11): errors only (no tracing, no
 * session replay) and nothing personal. Without VITE_SENTRY_DSN at
 * build time this is a no-op and the SDK is never downloaded.
 */
export async function initSentry(): Promise<void> {
  const dsn = import.meta.env.VITE_SENTRY_DSN;
  if (!dsn) return;
  // Named imports in a separate chunk keep the SDK tree-shaken.
  const { init } = await import("./sentryInit");
  init({
    dsn,
    environment: import.meta.env.VITE_SENTRY_ENVIRONMENT ?? import.meta.env.MODE,
    ...(import.meta.env.VITE_SENTRY_RELEASE ? { release: import.meta.env.VITE_SENTRY_RELEASE } : {}),
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    },
    beforeSend(event) {
      delete event.user;
      if (event.request) {
        delete event.request.headers;
        delete event.request.cookies;
        delete event.request.data;
        // Session ids and org slugs live in the path and query; keep only the route shape.
        if (event.request.url) event.request.url = event.request.url.replace(/[?#].*$/, "").replace(/\/sessions\/[^/]+/, "/sessions/:id");
      }
      return event;
    },
  });
}
