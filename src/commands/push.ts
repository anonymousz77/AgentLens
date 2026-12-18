import pc from "picocolors";
import { pushSessions, type PushOptions, type PushReport } from "../cloud/push";

export interface PushCommandOptions {
  dryRun?: boolean;
  all?: boolean;
  limit?: number;
  json?: boolean;
}

/**
 * `skry push`. With --dry-run, each request body is written to stdout exactly
 * as it would be sent (one JSON document per line, pipeable to jq), and the
 * request lines go to stderr. Returns the process exit code.
 */
export async function runPush(
  cwd: string,
  opts: PushCommandOptions,
  io: { out: (s: string) => void; err: (s: string) => void } = {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  },
  inject: Pick<PushOptions, "env" | "fetch" | "sleep" | "random"> = {}
): Promise<number> {
  const report = await pushSessions(cwd, {
    ...inject,
    ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
    ...(opts.all !== undefined ? { all: opts.all } : {}),
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    onBatch: ({ index, count, batch, outcome }) => {
      if (opts.json) return;
      if (opts.dryRun) {
        io.err(
          pc.dim(
            `# batch ${index + 1}/${count}: ${batch.sessions.length} session(s), ${Buffer.byteLength(batch.body)} bytes, ` +
              `Idempotency-Key: ${batch.idempotencyKey}\n`
          )
        );
        io.out(batch.body + "\n");
        return;
      }
      if (outcome?.ok) {
        const r = outcome.result;
        io.err(
          `batch ${index + 1}/${count}: ${pc.green(`${r.accepted} accepted`)}, ${r.unchanged} unchanged` +
            (r.rejected.length ? `, ${pc.red(`${r.rejected.length} rejected`)}` : "") +
            (outcome.replayed ? pc.dim(" (replayed)") : "") +
            "\n"
        );
      } else if (outcome) {
        io.err(pc.red(`batch ${index + 1}/${count} failed after ${outcome.attempts} attempt(s): ${outcome.error}\n`));
      }
    },
  });

  for (const w of report.settings.warnings) io.err(pc.yellow(`warning: ${w}\n`));
  if (opts.json) {
    io.out(JSON.stringify(jsonReport(report), null, 2) + "\n");
  } else {
    io.err(summaryLine(report) + "\n");
    for (const r of report.rejected) io.err(pc.red(`  rejected ${r.id ?? "(no id)"}: ${r.reason}\n`));
  }
  return report.failure !== null || report.rejected.length > 0 ? 1 : 0;
}

function jsonReport(r: PushReport) {
  return {
    endpoint: r.endpoint,
    dry_run: r.dryRun,
    eligible: r.eligible,
    pending: r.pending,
    batches: r.batches.length,
    sent_batches: r.sentBatches,
    accepted: r.accepted,
    unchanged: r.unchanged,
    rejected: r.rejected,
    failure: r.failure,
    redaction: r.settings.policy,
    ...(r.dryRun ? { requests: r.batches.map((b) => ({ idempotency_key: b.idempotencyKey, body: JSON.parse(b.body) as unknown })) } : {}),
  };
}

function summaryLine(r: PushReport): string {
  const policy = Object.entries(r.settings.policy)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  if (r.dryRun) {
    return pc.dim(
      `dry run: ${r.pending} of ${r.eligible} session(s) would be sent in ${r.batches.length} request(s)` +
        ` to ${r.endpoint ?? "(no SKRY_CLOUD_URL set)"}; redaction ${policy}. Nothing was sent.`
    );
  }
  if (r.pending === 0) return `Everything is up to date (${r.eligible} session(s) already pushed to ${r.endpoint}).`;
  const head = `Pushed ${r.accepted + r.unchanged} of ${r.pending} pending session(s) to ${r.endpoint}`;
  return r.failure ? pc.red(`${head}; stopped: ${r.failure.error}`) : `${head}.`;
}
