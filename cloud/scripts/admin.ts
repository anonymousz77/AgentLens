/**
 * Create orgs, API keys and memberships on a Skry Cloud deployment.
 *
 *   SUPABASE_URL=... SUPABASE_SECRET_KEY=... npm run admin -- create-org acme --name "Acme"
 *   SUPABASE_URL=... SUPABASE_SECRET_KEY=... npm run admin -- create-key acme --name ci
 */
import { createClient } from "@supabase/supabase-js";
import { runAdmin, USAGE } from "../src/admin.js";

const url = process.env["SUPABASE_URL"];
const secret = process.env["SUPABASE_SECRET_KEY"] ?? process.env["SUPABASE_SERVICE_ROLE_KEY"];
if (!url || !secret) {
  process.stderr.write(`${USAGE}\n`);
  process.exit(2);
}

const client = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });

runAdmin(
  process.argv.slice(2),
  async (fn, args) => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new Error(error.message);
    return data;
  },
  (line) => process.stdout.write(`${line}\n`)
).catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
