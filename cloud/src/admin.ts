/**
 * Operator commands for a Skry Cloud deployment (cloud/scripts/admin.ts).
 * They call the service-role-only SQL functions; the plaintext API key is
 * printed once and exists nowhere else afterwards.
 */
import { parseArgs } from "node:util";

export type Rpc = (fn: string, args: Record<string, unknown>) => Promise<unknown>;

export const USAGE = `Usage: npm run admin -- <command> [options]

  create-org <slug> --name <name> [--retention-days 90] [--public-demo]
  create-key <org-slug> --name <label> [--rate-capacity 60] [--rate-refill 1]
  revoke-key <prefix>
  add-member <org-slug> <email> [--role member|admin|owner]

Needs SUPABASE_URL and SUPABASE_SECRET_KEY (server-side secret key).`;

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

function num(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number`);
  return n;
}

export async function runAdmin(argv: string[], rpc: Rpc, out: (line: string) => void): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: "string" },
      "retention-days": { type: "string" },
      "public-demo": { type: "boolean", default: false },
      "rate-capacity": { type: "string" },
      "rate-refill": { type: "string" },
      role: { type: "string" },
    },
  });
  const [command, ...args] = positionals;

  switch (command) {
    case "create-org": {
      const [slug] = args;
      if (!slug || !SLUG.test(slug)) throw new Error("create-org needs a slug of lower-case letters, digits and dashes");
      if (!values.name) throw new Error("create-org needs --name");
      const org = await rpc("admin_create_org", {
        p_slug: slug,
        p_name: values.name,
        p_retention_days: Math.round(num(values["retention-days"], "retention-days", 90)),
        p_public_demo: values["public-demo"],
      });
      out(JSON.stringify(org, null, 2));
      return;
    }
    case "create-key": {
      const [slug] = args;
      if (!slug || !SLUG.test(slug)) throw new Error("create-key needs an org slug");
      if (!values.name) throw new Error("create-key needs --name (a label such as ci or alice-laptop)");
      const created = (await rpc("create_api_key", {
        p_org_slug: slug,
        p_name: values.name,
        p_rate_capacity: Math.round(num(values["rate-capacity"], "rate-capacity", 60)),
        p_rate_refill_per_sec: num(values["rate-refill"], "rate-refill", 1),
      })) as { id: string; prefix: string; key: string };
      out(`API key for ${slug} (${values.name}), prefix ${created.prefix}:`);
      out("");
      out(`  ${created.key}`);
      out("");
      out("Shown once: only its prefix and SHA-256 are stored. Set it as SKRY_CLOUD_KEY.");
      return;
    }
    case "revoke-key": {
      const [prefix] = args;
      if (!prefix || !/^[0-9a-f]{12}$/.test(prefix)) throw new Error("revoke-key needs the 12-character key prefix");
      const revoked = await rpc("revoke_api_key", { p_prefix: prefix });
      out(revoked ? `Revoked ${prefix}.` : `No active key with prefix ${prefix}.`);
      return;
    }
    case "add-member": {
      const [slug, email] = args;
      if (!slug || !SLUG.test(slug) || !email || !email.includes("@")) throw new Error("add-member needs an org slug and an email");
      const role = values.role ?? "member";
      if (!["member", "admin", "owner"].includes(role)) throw new Error("--role must be member, admin or owner");
      const member = await rpc("admin_add_member", { p_org_slug: slug, p_email: email, p_role: role });
      out(JSON.stringify(member, null, 2));
      return;
    }
    default:
      throw new Error(USAGE);
  }
}
