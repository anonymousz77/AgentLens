# Deploying Skry Cloud

The runbook for standing up a Skry Cloud instance: one Supabase project (database
and auth) and one Vercel project (API and org dashboard). Allow about 30 minutes.
Everything here is done once per instance; keys are created per developer or CI job.

Commands assume a checkout of this repository with Node.js 22.13 or newer, and
are run from the repository root unless a step says `cd cloud`.

```sh
npm ci && npm ci --prefix cloud && npm ci --prefix dashboard
```

## 1. Supabase project

1. Create a project at [supabase.com/dashboard](https://supabase.com/dashboard).
   Pick the region closest to your team; the Vercel functions will run next to it
   (step 3).
2. **Enable pg_cron**: Dashboard → Integrations → Cron → enable. (Without it the
   migrations still apply, but nothing deletes old sessions; you would have to run
   `select public.skry_retention();` from another scheduler.)
3. **Apply the migrations, in order.** Either paste each file into Dashboard →
   SQL Editor and run it, or use `psql` with the connection string from
   Dashboard → Connect (direct connection or session pooler, port 5432):

   ```sh
   for f in cloud/supabase/migrations/*.sql; do
     psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f "$f" || break
   done
   ```

   The files are named by timestamp, so the glob runs them in order:
   `…0100_skry_cloud_schema.sql`, `…0200_skry_cloud_functions.sql`,
   `…0300_skry_cloud_retention_cron.sql`.
4. **Check the retention job** is scheduled:

   ```sql
   select jobname, schedule, command from cron.job where jobname = 'skry-retention';
   ```

   One row, `17 3 * * *`, `select public.skry_retention()`. If it is missing,
   pg_cron was not enabled before step 3: enable it and run the third migration
   again (it is safe to repeat).
5. **Auth URLs**: Dashboard → Authentication → URL Configuration. Set *Site URL*
   to `https://<your-deployment>/app` and add the same URL under *Redirect URLs*
   (add `http://localhost:8787/app` too if you use the local dev server against
   this project). Members sign in with an email link.
6. **Email**: the built-in email sender is rate-limited and meant for trying
   things out. For a team, set up custom SMTP under Authentication → Emails →
   SMTP Settings.
7. **Keys**: Dashboard → Project Settings → API Keys. Note the project URL, the
   publishable key (`sb_publishable_…`) and a secret key (`sb_secret_…`). The
   secret key bypasses row-level security: it goes only into the Vercel
   project's server environment and your shell when running the operator
   scripts, never into a `VITE_` variable, a file in the repository or a chat.

## 2. Vercel project

1. Import the repository at [vercel.com/new](https://vercel.com/new).
2. **Root Directory**: `cloud`. Leave "Include files outside the root directory
   in the Build Step" on: the build compiles `../dashboard`.
   `cloud/vercel.json` sets the install and build commands, the output
   directory (`public`), the `/app` rewrites and the security headers, so the
   framework preset can stay "Other".
3. **Node.js version**: 24.x (Project Settings → Build and Deployment).
4. **Environment variables** (Production, and Preview if you use previews):

   | Variable | Value | Exposure |
   |---|---|---|
   | `SUPABASE_URL` | `https://<project-ref>.supabase.co` | server |
   | `SUPABASE_SECRET_KEY` | `sb_secret_…` | server, **sensitive** |
   | `SUPABASE_PUBLISHABLE_KEY` | `sb_publishable_…` | server |
   | `VITE_SUPABASE_URL` | same as `SUPABASE_URL` | browser bundle |
   | `VITE_SUPABASE_PUBLISHABLE_KEY` | same as `SUPABASE_PUBLISHABLE_KEY` | browser bundle |
   | `VITE_SKRY_DEMO_ORG` | `demo` (optional; the default) | browser bundle |
   | `SENTRY_DSN` | API project DSN (optional) | server |
   | `SENTRY_ENVIRONMENT` | e.g. `production` (optional; defaults to `VERCEL_ENV`) | server |
   | `SENTRY_TRACES_SAMPLE_RATE` | `0` to `1` (optional; default `0.1`) | server |
   | `VITE_SENTRY_DSN` | dashboard project DSN (optional) | browser bundle |
   | `VITE_SENTRY_ENVIRONMENT` | optional | browser bundle |

   `SENTRY_RELEASE` defaults to the deployed commit (`VERCEL_GIT_COMMIT_SHA`).
   Mark `SUPABASE_SECRET_KEY` as sensitive. Every name is listed, without
   values, in `cloud/.env.example`.
5. **Function region**: Project Settings → Functions → region nearest the
   Supabase project.
6. Deploy, then check:

   ```sh
   curl -s https://<your-deployment>/api/v1/health
   # {"ok":true,"db":"ok"}
   ```

   and open `https://<your-deployment>/app`.

## 3. Orgs, keys and members

All operator commands use the secret key, from your shell:

```sh
cd cloud
export SUPABASE_URL=https://<project-ref>.supabase.co
export SUPABASE_SECRET_KEY=sb_secret_...   # type or paste it; do not save it in a file in the repo

npm run admin -- create-org acme --name "Acme" --retention-days 90
npm run admin -- create-key acme --name alice-laptop      # prints the key once
npm run admin -- add-member acme alice@acme.example --role admin
npm run admin -- revoke-key 0123456789ab                   # by the key's 12-character prefix
```

- A key is shown once; only its prefix and SHA-256 are stored. Hand it to the
  developer, who sets it as `SKRY_CLOUD_KEY` (or in their user config).
- `add-member` needs the person to have signed in at `/app` once, so their
  Supabase user exists. Roles: `member` (read), `admin` (also sees the org's key
  list), `owner`.
- Keys default to a burst of 60 requests refilling at 1 per second
  (`--rate-capacity`, `--rate-refill`). One `skry push` request carries up to
  50 sessions.

## 4. The public demo org

```sh
cd cloud
npm run admin -- create-org demo --name "Demo org (synthetic data)" --retention-days 3650 --public-demo
npm run admin -- create-key demo --name seed
SKRY_CLOUD_URL=https://<your-deployment> SKRY_CLOUD_KEY=<the demo key> npm run seed:demo
# demo org seeded at https://<your-deployment>: 36 accepted, 0 unchanged
```

The 36 sessions are the dashboard demo's synthetic sessions, every task
prefixed "Synthetic:", dated so the newest ends today, and sent through the real
ingest API. Re-run the seed whenever you want the dates fresh; `--dry-run`
prints the bodies instead. Revoke the seed key afterwards if you like
(`revoke-key`). Anyone can read a `--public-demo` org without signing in.

## 5. Load test (deployed API)

The design budget is p95 ≤ 800 ms for 50-session batches at 10 requests per
second sustained. Run it against the deployment, with a throwaway org whose key
allows that rate:

```sh
cd cloud
npm run admin -- create-org load --name "Load test" --retention-days 1
npm run admin -- create-key load --name k6 --rate-capacity 600 --rate-refill 50
cd ..
BASE_URL=https://<your-deployment> SKRY_CLOUD_KEY=<the load key> \
  RESULT=deployed-$(date +%Y-%m-%d).json LABEL="deployed API, <region>" \
  k6 run cloud/load/ingest.k6.js
```

k6 exits non-zero when a threshold fails. The JSON summary lands in
`cloud/load/results/`; commit it and quote its `ingest_ms["p(95)"]` in
`site/src/content/docs/cloud.md`. The run writes 60,000 synthetic sessions to the
`load` org; the retention job deletes them after a day, or delete them at once:

```sql
delete from public.cloud_sessions where org_id = (select id from public.orgs where slug = 'load');
```

Revoke the k6 key when done.

## 6. Developers

Each developer, once:

```sh
export SKRY_CLOUD_URL=https://<your-deployment>
export SKRY_CLOUD_KEY=skry_...
skry push --dry-run   # see exactly what would be sent
skry push
```

See the Skry Cloud docs page (`site/src/content/docs/cloud.md`) for the user
config file and redaction settings.

## Operations

- **Rotate a key**: create a new one, hand it over, revoke the old one.
- **Rotate the Supabase secret key**: create a new secret key in Supabase,
  update `SUPABASE_SECRET_KEY` in Vercel, redeploy, then delete the old key.
- **Logs**: one JSON line per request in the Vercel function logs
  (`request_id`, route, status, duration, batch size and outcome). Responses
  carry the same id in `X-Request-Id`.
- **Health**: `GET /api/v1/health` returns 503 when the database is
  unreachable; point an uptime check at it.
- **Upgrades**: new migrations are added as new timestamped files; apply the
  ones not yet run, in order, before deploying the matching code.
