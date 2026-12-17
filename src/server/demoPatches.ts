// Authored file changes for the synthetic demo project ("orders-service").
// Every demo session's diff is assembled from these hunks, so the dashboard,
// the scorer's regression attribution and the site's event display all read
// a realistic multi-file unified diff instead of a placeholder.

export interface DemoFileChange {
  path: string;
  /** One hunk in unified-diff form, starting with its "@@" header. */
  hunk: string;
}

export interface DemoChangeSet {
  /** Ways a developer might phrase this change; each session that uses the set takes the next one. */
  tasks: readonly string[];
  files: DemoFileChange[];
}

const SESSION_TS: DemoFileChange = {
  path: "src/auth/session.ts",
  hunk: `@@ -41,14 +41,19 @@ export async function refreshSession(token: string): Promise<Session> {
   const claims = verifyToken(token, config.jwtSecret);
-  if (claims.exp * 1000 < Date.now()) {
-    throw new SessionExpiredError(claims.sub);
-  }
-  const session = await sessions.findById(claims.sid);
+  const now = clock.now();
+  if (claims.exp * 1000 < now - REFRESH_GRACE_MS) {
+    throw new SessionExpiredError(claims.sub);
+  }
+  const session = await sessions.findActiveById(claims.sid);
+  if (session === null) {
+    throw new SessionRevokedError(claims.sid);
+  }
   return sessions.touch(session.id, {
-    lastSeenAt: new Date(),
+    lastSeenAt: new Date(now),
+    refreshCount: session.refreshCount + 1,
   });
 }
`,
};

const SESSION_TEST: DemoFileChange = {
  path: "src/auth/session.test.ts",
  hunk: `@@ -88,6 +88,24 @@ describe("refreshSession", () => {
     await expect(refreshSession(expired)).rejects.toThrow(SessionExpiredError);
   });

+  it("accepts a token inside the refresh grace window", async () => {
+    clock.set(Date.parse("2026-05-01T12:00:30Z"));
+    const token = signToken({ sid: "s_1", exp: Date.parse("2026-05-01T12:00:00Z") / 1000 });
+    const session = await refreshSession(token);
+    expect(session.refreshCount).toBe(1);
+  });
+
+  it("rejects a revoked session even with a valid token", async () => {
+    await sessions.revoke("s_2");
+    const token = signToken({ sid: "s_2", exp: futureExp() });
+    await expect(refreshSession(token)).rejects.toThrow(SessionRevokedError);
+  });
+
   it("records the last-seen time", async () => {
`,
};

const ENV_TS: DemoFileChange = {
  path: "src/config/env.ts",
  hunk: `@@ -12,7 +12,9 @@ const schema = z.object({
   DATABASE_URL: z.string().url(),
   JWT_SECRET: z.string().min(32),
+  /** Seconds an expired access token may still be refreshed. */
+  REFRESH_GRACE_SECONDS: z.coerce.number().int().min(0).max(300).default(60),
   PORT: z.coerce.number().default(8080),
-  LOG_LEVEL: z.enum(["debug", "info", "warn"]).default("info"),
+  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
 });
`,
};

const ORDERS_TS: DemoFileChange = {
  path: "src/api/orders.ts",
  hunk: `@@ -27,18 +27,27 @@ router.get("/orders", requireAuth, async (req, res) => {
-  const orders = await db.orders.findMany({
-    where: { customerId: req.user.customerId },
-    orderBy: { createdAt: "desc" },
-  });
-  res.json(orders);
+  const limit = clamp(Number(req.query.limit ?? 50), 1, 200);
+  const cursor = parseCursor(req.query.cursor);
+  const rows = await db.orders.findMany({
+    where: {
+      customerId: req.user.customerId,
+      ...(cursor && { createdAt: { lt: cursor.createdAt } }),
+    },
+    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
+    take: limit + 1,
+  });
+  const page = rows.slice(0, limit);
+  res.json({
+    orders: page,
+    nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]) : null,
+  });
 });
`,
};

const ORDERS_TEST: DemoFileChange = {
  path: "src/api/orders.test.ts",
  hunk: `@@ -15,9 +15,22 @@ describe("GET /orders", () => {
   it("lists the customer's orders newest first", async () => {
     const res = await client.get("/orders").set(authHeader(alice));
     expect(res.status).toBe(200);
-    expect(res.body.map((o: Order) => o.id)).toEqual(["o_3", "o_2", "o_1"]);
+    expect(res.body.orders.map((o: Order) => o.id)).toEqual(["o_3", "o_2", "o_1"]);
   });
+
+  it("pages with a stable cursor", async () => {
+    await seedOrders(alice, 120);
+    const first = await client.get("/orders?limit=50").set(authHeader(alice));
+    const second = await client
+      .get(\`/orders?limit=50&cursor=\${first.body.nextCursor}\`)
+      .set(authHeader(alice));
+    const ids = [...first.body.orders, ...second.body.orders].map((o: Order) => o.id);
+    expect(new Set(ids).size).toBe(100);
+  });
 });
`,
};

const ORDER_INDEX_SQL: DemoFileChange = {
  path: "db/migrations/0012_orders_customer_created_idx.sql",
  hunk: `@@ -0,0 +1,4 @@
+-- Supports cursor pagination on GET /orders.
+create index concurrently if not exists orders_customer_created_idx
+  on orders (customer_id, created_at desc, id desc);
+
`,
};

const ORDER_TABLE_TSX: DemoFileChange = {
  path: "src/web/components/OrderTable.tsx",
  hunk: `@@ -8,11 +8,17 @@ export function OrderTable() {
-  const { data: orders, isLoading } = useOrders();
+  const { pages, fetchNextPage, hasNextPage, isFetchingNextPage, isLoading } = useOrders();
+  const orders = pages.flatMap((p) => p.orders);
   if (isLoading) return <TableSkeleton rows={8} />;
   return (
     <table className="orders">
       <OrderTableHead />
       <tbody>{orders.map((o) => <OrderRow key={o.id} order={o} />)}</tbody>
+      {hasNextPage && (
+        <LoadMoreRow onClick={() => fetchNextPage()} busy={isFetchingNextPage} />
+      )}
     </table>
   );
 }
`,
};

const USE_ORDERS_TS: DemoFileChange = {
  path: "src/web/hooks/useOrders.ts",
  hunk: `@@ -1,9 +1,14 @@
-import { useQuery } from "@tanstack/react-query";
+import { useInfiniteQuery } from "@tanstack/react-query";

 export function useOrders() {
-  return useQuery({
+  const query = useInfiniteQuery({
     queryKey: ["orders"],
-    queryFn: () => api.get<Order[]>("/orders"),
+    queryFn: ({ pageParam }) =>
+      api.get<OrdersPage>("/orders", { cursor: pageParam, limit: 50 }),
+    initialPageParam: null as string | null,
+    getNextPageParam: (last) => last.nextCursor,
   });
+  return { ...query, pages: query.data?.pages ?? [] };
 }
`,
};

const INVOICE_TS: DemoFileChange = {
  path: "src/billing/invoice.ts",
  hunk: `@@ -54,12 +54,15 @@ export function invoiceTotal(lines: InvoiceLine[], tax: TaxRule): Money {
-  const subtotal = lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0);
-  const taxAmount = subtotal * tax.rate;
-  return { amount: Math.round((subtotal + taxAmount) * 100) / 100, currency: tax.currency };
+  // Work in minor units so totals never drift by a cent.
+  const subtotalMinor = lines.reduce(
+    (sum, l) => sum + toMinor(l.unitPrice, tax.currency) * l.quantity,
+    0,
+  );
+  const taxMinor = roundHalfEven(subtotalMinor * tax.rate);
+  return fromMinor(subtotalMinor + taxMinor, tax.currency);
 }

 export function formatInvoiceNumber(seq: number, year: number): string {
`,
};

const INVOICE_TEST: DemoFileChange = {
  path: "src/billing/invoice.test.ts",
  hunk: `@@ -30,6 +30,19 @@ describe("invoiceTotal", () => {
     expect(invoiceTotal(lines, vat20)).toEqual({ amount: 36, currency: "EUR" });
   });

+  it("does not drift on many fractional lines", () => {
+    const lines = Array.from({ length: 300 }, () => ({ unitPrice: 0.1, quantity: 3 }));
+    expect(invoiceTotal(lines, noTax)).toEqual({ amount: 90, currency: "EUR" });
+  });
+
+  it("rounds tax half to even", () => {
+    const lines = [{ unitPrice: 0.25, quantity: 1 }];
+    expect(invoiceTotal(lines, { rate: 0.1, currency: "EUR" }).amount).toBe(0.28);
+  });
+
   it("rejects mixed currencies", () => {
`,
};

const RETRY_TS: DemoFileChange = {
  path: "src/lib/retry.ts",
  hunk: `@@ -9,16 +9,22 @@ export interface RetryOptions {
 export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
   let attempt = 0;
   for (;;) {
     try {
       return await fn();
     } catch (err) {
       attempt += 1;
-      if (attempt >= opts.attempts) throw err;
-      await sleep(opts.baseDelayMs * attempt);
+      if (attempt >= opts.attempts || !isRetryable(err)) throw err;
+      // Full jitter: spreads retries from many workers instead of stampeding.
+      const cap = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** attempt);
+      await sleep(Math.floor(opts.random() * cap));
     }
   }
 }
+
+function isRetryable(err: unknown): boolean {
+  return err instanceof HttpError ? err.status >= 500 || err.status === 429 : true;
+}
`,
};

const RETRY_TEST: DemoFileChange = {
  path: "src/lib/retry.test.ts",
  hunk: `@@ -22,6 +22,17 @@ describe("withRetry", () => {
     expect(fn).toHaveBeenCalledTimes(3);
   });

+  it("does not retry a 4xx response", async () => {
+    const fn = vi.fn().mockRejectedValue(new HttpError(404));
+    await expect(withRetry(fn, opts)).rejects.toThrow(HttpError);
+    expect(fn).toHaveBeenCalledTimes(1);
+  });
+
+  it("never waits longer than maxDelayMs", async () => {
+    const delays = await recordDelays(() => withRetry(alwaysFails, { ...opts, attempts: 8 }));
+    expect(Math.max(...delays)).toBeLessThanOrEqual(opts.maxDelayMs);
+  });
+
   it("returns the first successful result", async () => {
`,
};

const EMAIL_WORKER_TS: DemoFileChange = {
  path: "src/workers/email.ts",
  hunk: `@@ -18,10 +18,14 @@ export async function handleOrderShipped(job: Job<OrderShipped>) {
   const order = await db.orders.findUniqueOrThrow({ where: { id: job.data.orderId } });
-  await mailer.send({
-    to: order.customerEmail,
-    template: "order-shipped",
-    data: { orderId: order.id, tracking: job.data.trackingNumber },
-  });
+  await withRetry(
+    () =>
+      mailer.send({
+        to: order.customerEmail,
+        template: "order-shipped",
+        data: { orderId: order.id, tracking: job.data.trackingNumber },
+        idempotencyKey: \`order-shipped:\${order.id}\`,
+      }),
+    { attempts: 5, baseDelayMs: 200, maxDelayMs: 5_000, random: Math.random },
+  );
 }
`,
};

const ESLINT_CONFIG: DemoFileChange = {
  path: "eslint.config.js",
  hunk: `@@ -14,6 +14,10 @@ export default [
       "@typescript-eslint/no-floating-promises": "error",
       "@typescript-eslint/no-misused-promises": "error",
+      "@typescript-eslint/switch-exhaustiveness-check": "error",
+      "no-restricted-imports": ["error", {
+        patterns: [{ group: ["../**/internal/*"], message: "Import internal modules through their index." }],
+      }],
     },
   },
 ];
`,
};

const PACKAGE_JSON: DemoFileChange = {
  path: "package.json",
  hunk: `@@ -21,9 +21,9 @@
   "dependencies": {
-    "@tanstack/react-query": "^5.51.1",
+    "@tanstack/react-query": "^5.59.0",
     "express": "^4.21.0",
-    "zod": "^3.23.8"
+    "zod": "^3.24.1"
   },
`,
};

const API_DOCS: DemoFileChange = {
  path: "docs/api/orders.md",
  hunk: `@@ -5,8 +5,19 @@
 ## GET /orders

-Returns every order for the signed-in customer, newest first.
+Returns one page of the signed-in customer's orders, newest first.
+
+| Query param | Default | Notes |
+| --- | --- | --- |
+| \`limit\` | 50 | 1 to 200 |
+| \`cursor\` | none | \`nextCursor\` from the previous page |
+
+The response is \`{ orders, nextCursor }\`. \`nextCursor\` is \`null\` on the
+last page. Cursors are opaque; do not build them by hand.

 ## GET /orders/:id
`,
};

/**
 * Change sets by theme. A session picks one set; the first file in each set
 * is the source file regression attribution lands on, and test files carry
 * the test-regression attribution.
 */
export const DEMO_CHANGE_SETS: readonly DemoChangeSet[] = [
  {
    tasks: [
      "Add a refresh grace window to session tokens",
      "Stop logging users out mid-request when a token expires",
      "Allow a short clock skew on session refresh",
      "Fix flaky logouts around token expiry",
      "Make the session refresh window configurable",
      "Refresh tokens a little before they expire",
    ],
    files: [SESSION_TS, SESSION_TEST, ENV_TS],
  },
  {
    tasks: [
      "Paginate GET /orders with an opaque cursor",
      "Stop GET /orders returning every order at once",
      "Add cursor pagination to the orders API",
      "Cap the orders endpoint page size at 200",
      "Index orders by customer for paged reads",
      "Document the paged orders response",
    ],
    files: [ORDERS_TS, ORDERS_TEST, ORDER_INDEX_SQL, API_DOCS],
  },
  {
    tasks: [
      "Infinite scroll for the orders table",
      "Load more orders as the table scrolls",
      "Switch useOrders to an infinite query",
      "Add a load-more row to the orders table",
      "Page the orders table on the client",
      "Keep the orders table fast for big accounts",
    ],
    files: [USE_ORDERS_TS, ORDER_TABLE_TSX],
  },
  {
    tasks: [
      "Compute invoice totals in minor units",
      "Fix rounding drift in invoice totals",
      "Store invoice amounts as integer cents",
      "Stop float errors in invoice tax",
      "Round invoice line items once, at the end",
      "Make invoice totals match the payment provider",
    ],
    files: [INVOICE_TS, INVOICE_TEST],
  },
  {
    tasks: [
      "Full-jitter backoff for retried calls",
      "Spread out retries after an outage",
      "Cap retry delays at thirty seconds",
      "Add jitter to the shared retry helper",
      "Stop retry storms against the mail provider",
      "Make retry timing testable",
      "Retry only on transient errors",
      "Give up retrying after five attempts",
    ],
    files: [RETRY_TS, RETRY_TEST],
  },
  {
    tasks: [
      "Retry shipped-order emails idempotently",
      "Stop duplicate shipped-order emails",
      "Make the email worker safe to retry",
      "Send each shipping email exactly once",
      "Key shipped-order emails by order id",
      "Retry failed shipping emails with backoff",
    ],
    files: [EMAIL_WORKER_TS, RETRY_TS, RETRY_TEST],
  },
  {
    tasks: [
      "Tighten lint rules for internal imports",
      "Ban deep imports across packages",
      "Enforce import boundaries in lint",
      "Turn import-order warnings into errors",
      "Lint for unused exports",
      "Add a lint script for CI",
    ],
    files: [ESLINT_CONFIG, PACKAGE_JSON],
  },
  {
    tasks: [
      "Cursor pagination end to end",
      "Page orders from the API to the table",
      "Ship paged orders across API and UI",
      "Replace offset paging with cursors everywhere",
      "Orders pagination: backend, hook and table",
      "Finish the orders pagination rollout",
    ],
    files: [ORDERS_TS, USE_ORDERS_TS, ORDER_TABLE_TSX, ORDERS_TEST, ORDER_INDEX_SQL, API_DOCS],
  },
  {
    tasks: [
      "Harden session refresh and email retries",
      "Fix token refresh and duplicate emails together",
      "Reliability pass on auth and the email worker",
      "Clean up retry handling in auth and mail",
      "Tidy session expiry and email retry edge cases",
      "Make refresh and email retries configurable",
    ],
    files: [SESSION_TS, EMAIL_WORKER_TS, RETRY_TS, SESSION_TEST, ENV_TS],
  },
];

/**
 * Rewrites a hunk's "@@ -a,b +c,d @@" header so the line counts match its
 * body; authored hunks only need the right start lines.
 */
export function normalizeHunk(hunk: string): string {
  const lines = hunk.replace(/\n$/, "").split("\n");
  const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(lines[0] ?? "");
  if (!header) throw new Error(`demo hunk has no header: ${lines[0] ?? ""}`);
  let oldCount = 0;
  let newCount = 0;
  for (const line of lines.slice(1)) {
    if (line.startsWith("-")) oldCount += 1;
    else if (line.startsWith("+")) newCount += 1;
    else {
      oldCount += 1;
      newCount += 1;
    }
  }
  const oldStart = oldCount === 0 ? 0 : Number(header[1]);
  const fixed = `@@ -${oldStart},${oldCount} +${header[2]},${newCount} @@${header[3]}`;
  return [fixed, ...lines.slice(1)].join("\n") + "\n";
}

/** Builds a git-style unified diff from file changes. */
export function buildPatch(files: readonly DemoFileChange[]): string {
  return files
    .map((f) => {
      const created = f.hunk.startsWith("@@ -0,0 ");
      const header = [
        `diff --git a/${f.path} b/${f.path}`,
        ...(created ? ["new file mode 100644"] : []),
        created ? "--- /dev/null" : `--- a/${f.path}`,
        `+++ b/${f.path}`,
      ];
      return `${header.join("\n")}\n${normalizeHunk(f.hunk)}`;
    })
    .join("");
}

/** Counts added and removed lines in a unified diff (header lines excluded). */
export function countPatchLines(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    // Count only hunk lines: a removed "-- comment" line reads "--- comment".
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    if (!inHunk || line.startsWith("@@")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return { added, removed };
}
