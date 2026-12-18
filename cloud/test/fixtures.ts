import type { PGlite } from "@electric-sql/pglite";
import { createTestDb, createUser, serviceRpc } from "./db.js";
import { createFakePostgrest, PUBLISHABLE_KEY, SECRET_KEY, TEST_URL, userToken } from "./postgrest.js";
import { SupabaseStore } from "../src/store.js";
import type { Deps, RequestLog } from "../src/handlers.js";
import type { SessionSummary } from "../src/schema.js";

export function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    agent: "claude-code",
    model: "claude-sonnet-4-5",
    started_at: "2026-12-10T09:00:00.000Z",
    ended_at: "2026-12-10T09:20:00.000Z",
    score: 82,
    score_status: "scored",
    score_breakdown: [{ reason: "tests added (+4)", delta: 4 }],
    checks: [
      { kind: "test", phase: "baseline", passed: 120, failed: 0, total: 120, coverage_pct: null, runtime_ms: 4100, cached: true },
      { kind: "test", phase: "final", passed: 124, failed: 0, total: 124, coverage_pct: null, runtime_ms: 4300, cached: false },
      { kind: "coverage", phase: "final", passed: 0, failed: 0, total: 0, coverage_pct: 81.5, runtime_ms: null, cached: false },
    ],
    diff: { files_changed: 3, lines_added: 40, lines_removed: 12 },
    usage: {
      tokens: 52000,
      input_tokens: 40000,
      output_tokens: 12000,
      cache_read_tokens: null,
      cache_write_tokens: null,
      cost_usd: 0.42,
      cost_source: "priced",
      active_ms: 1_200_000,
    },
    tool_calls: [{ tool: "Edit", calls: 7, errors: 0, total_ms: 900 }],
    regressions: [],
    task: null,
    repo: `sha256:${"ab".repeat(32)}`,
    ...overrides,
  };
}

export function envelope(sessions: unknown[]): { schema_version: 1; sessions: unknown[] } {
  return { schema_version: 1, sessions };
}

export interface World {
  db: PGlite;
  store: SupabaseStore;
  deps: Deps;
  logs: RequestLog[];
  errors: unknown[];
  orgA: { id: string; slug: "org-a" };
  orgB: { id: string; slug: "org-b" };
  demo: { id: string; slug: "demo" };
  keyA: { id: string; prefix: string; key: string };
  keyB: { id: string; prefix: string; key: string };
  alice: { id: string; token: string };
  bob: { id: string; token: string };
  carol: { id: string; token: string };
}

/**
 * Two orgs and the public demo org; alice is a member of A, bob an admin of
 * B, carol belongs to nothing. Each org has an API key.
 */
export async function createWorld(): Promise<World> {
  const db = await createTestDb();
  const orgA = await serviceRpc<{ id: string }>(db, "select public.admin_create_org('org-a', 'Org A') as r");
  const orgB = await serviceRpc<{ id: string }>(db, "select public.admin_create_org('org-b', 'Org B', 30) as r");
  const demo = await serviceRpc<{ id: string }>(
    db,
    "select public.admin_create_org('demo', 'Demo org (synthetic data)', 3650, true) as r"
  );
  const keyA = await serviceRpc<World["keyA"]>(db, "select public.create_api_key('org-a', 'ci', 60, 1) as r");
  const keyB = await serviceRpc<World["keyB"]>(db, "select public.create_api_key('org-b', 'ci', 60, 1) as r");
  const users = {
    alice: await createUser(db, "alice@example.test"),
    bob: await createUser(db, "bob@example.test"),
    carol: await createUser(db, "carol@example.test"),
  };
  await serviceRpc(db, "select public.admin_add_member('org-a', 'alice@example.test', 'member') as r");
  await serviceRpc(db, "select public.admin_add_member('org-b', 'BOB@example.test', 'admin') as r");

  const fake = createFakePostgrest(db);
  const store = new SupabaseStore({ url: TEST_URL, secretKey: SECRET_KEY, publishableKey: PUBLISHABLE_KEY, fetch: fake.fetch });
  const logs: RequestLog[] = [];
  const errors: unknown[] = [];
  return {
    db,
    store,
    deps: { store, log: (e) => logs.push(e), captureException: (err) => errors.push(err) },
    logs,
    errors,
    orgA: { id: orgA.id, slug: "org-a" },
    orgB: { id: orgB.id, slug: "org-b" },
    demo: { id: demo.id, slug: "demo" },
    keyA,
    keyB,
    alice: { id: users.alice, token: userToken(users.alice) },
    bob: { id: users.bob, token: userToken(users.bob) },
    carol: { id: users.carol, token: userToken(users.carol) },
  };
}

export function ingestRequest(
  key: string | null,
  body: unknown,
  headers: Record<string, string> = {}
): Request {
  return new Request("https://cloud.test/api/v1/ingest", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

export function getRequest(path: string, token?: string): Request {
  return new Request(`https://cloud.test${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}
