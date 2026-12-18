/**
 * A real, multi-connection PostgreSQL server for the concurrency tests, from
 * the binaries the `embedded-postgres` platform packages ship (the same
 * zonky builds on every OS; no Docker). The server is started here rather
 * than through embedded-postgres' own wrapper so every process is spawned
 * with windowsHide, and the data directory is a throwaway temp directory.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";

interface Binaries {
  initdb: string;
  postgres: string;
}

async function binaries(): Promise<Binaries> {
  const arch = process.arch === "x64" ? "x64" : process.arch;
  const platform = process.platform === "win32" ? "windows" : process.platform;
  const pkg = `@embedded-postgres/${platform}-${arch}`;
  const exported = (await import(pkg)) as Binaries;
  const pkgRoot = path.resolve(path.dirname(exported.postgres), "..", "..");
  if (process.platform !== "win32") {
    // npm cannot ship symlinks; the package's own script recreates the ones
    // the binaries need (normally its postinstall step).
    const script = path.join(pkgRoot, "scripts", "hydrate-symlinks.js");
    const mod = (await import(pathToFileURL(script).href)) as { hydrateSymlinks?: () => Promise<void> };
    await mod.hydrateSymlinks?.();
  }
  return { initdb: exported.initdb, postgres: exported.postgres };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited ${code}: ${out}`))));
  });
}

export interface RealPostgres {
  connectionString: string;
  pool(max: number): pg.Pool;
  stop(): Promise<void>;
}

export async function startPostgres(): Promise<RealPostgres> {
  const bin = await binaries();
  const base = process.env["TMP"] ?? os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, "skry-pg-"));
  const dataDir = path.join(dir, "data");
  const pwFile = path.join(dir, "pw");
  fs.writeFileSync(pwFile, "postgres\n");
  await run(bin.initdb, ["-D", dataDir, "-U", "postgres", "--auth=password", `--pwfile=${pwFile}`, "-E", "UTF8", "--no-locale"]);

  const port = await freePort();
  const child: ChildProcess = spawn(
    bin.postgres,
    ["-D", dataDir, "-p", String(port), "-c", "listen_addresses=127.0.0.1", "-c", "max_connections=100", "-c", "fsync=off"],
    { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] }
  );
  let log = "";
  child.stderr?.on("data", (d: Buffer) => (log = (log + d.toString()).slice(-4000)));

  const connectionString = `postgres://postgres:postgres@127.0.0.1:${port}/postgres`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    const client = new pg.Client({ connectionString });
    try {
      await client.connect();
      await client.end();
      break;
    } catch {
      await client.end().catch(() => undefined);
      if (child.exitCode !== null || Date.now() > deadline) {
        child.kill();
        throw new Error(`postgres did not start: ${log}`);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  const pools: pg.Pool[] = [];
  return {
    connectionString,
    pool(max: number) {
      const p = new pg.Pool({ connectionString, max });
      // An idle client can still be open when the server shuts down at the
      // end of the file; its "terminating connection" (57P01) is expected.
      // Anything else on an idle client is a real failure.
      p.on("error", (err: Error & { code?: string }) => {
        if (err.code !== "57P01") throw err;
      });
      pools.push(p);
      return p;
    },
    async stop() {
      await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        // SIGINT is a "fast shutdown" for postgres; Windows has no signals, so kill.
        child.kill(process.platform === "win32" ? undefined : "SIGINT");
      });
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
