/**
 * Seeds the public demo org through the real ingest API, exactly as
 * `skry push` would: same summaries, batching, idempotency keys and retries.
 *
 *   SKRY_CLOUD_URL=https://<deployment> SKRY_CLOUD_KEY=<demo org key> npm run seed:demo
 *
 * Add --dry-run to print the request bodies instead of sending them.
 */
import { ingestUrl } from "../../src/cloud/config";
import { planBatches, sendBatch } from "../../src/cloud/client";
import { demoSummaries } from "./demo-data";

async function main(): Promise<number> {
  const dryRun = process.argv.includes("--dry-run");
  const batches = planBatches(demoSummaries());
  if (dryRun) {
    for (const b of batches) process.stdout.write(b.body + "\n");
    process.stderr.write(`${batches.length} request(s), ${batches.reduce((n, b) => n + b.sessions.length, 0)} sessions; nothing sent\n`);
    return 0;
  }
  const base = process.env["SKRY_CLOUD_URL"];
  const key = process.env["SKRY_CLOUD_KEY"];
  if (!base || !key) {
    process.stderr.write("Set SKRY_CLOUD_URL and SKRY_CLOUD_KEY (an API key of the demo org)\n");
    return 2;
  }
  const url = ingestUrl(base);
  let accepted = 0;
  let unchanged = 0;
  for (const [i, batch] of batches.entries()) {
    const result = await sendBatch(batch, { url, key, userAgent: "skry-seed-demo" });
    if (!result.ok) {
      process.stderr.write(`batch ${i + 1}/${batches.length} failed: ${result.error}\n`);
      return 1;
    }
    if (result.result.rejected.length > 0) {
      process.stderr.write(`batch ${i + 1}: rejected ${JSON.stringify(result.result.rejected)}\n`);
      return 1;
    }
    accepted += result.result.accepted;
    unchanged += result.result.unchanged;
  }
  process.stdout.write(`demo org seeded at ${url.origin}: ${accepted} accepted, ${unchanged} unchanged\n`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
);
