/**
 * Where `skry push` gets its endpoint, key and redaction settings.
 *
 * The endpoint and API key come from the environment (`SKRY_CLOUD_URL`,
 * `SKRY_CLOUD_KEY`) or the user's own config file, never from the
 * repository: `.skry/config.json` can be committed and edited by anyone who
 * can open a pull request, and a repository that could pick the endpoint
 * could send your summaries elsewhere. The repository config may only make
 * redaction stricter.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_POLICY, parsePolicy, strictest, type RedactionPolicy } from "./redact";

export interface CloudSettings {
  url: string | null;
  key: string | null;
  policy: RedactionPolicy;
  salt: string | null;
  /** Where each setting came from, for `skry push --dry-run` and errors. */
  sources: { url: string | null; key: string | null; configFile: string };
  warnings: string[];
}

function abs(p: string | undefined): string | undefined {
  return p !== undefined && p !== "" && path.isAbsolute(p) ? p : undefined;
}

/** `%APPDATA%\skry` on Windows, `$XDG_CONFIG_HOME/skry` or `~/.config/skry` elsewhere. */
export function userConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = abs(env["HOME"]) ?? abs(env["USERPROFILE"]) ?? os.homedir();
  if (process.platform === "win32") {
    return path.join(abs(env["APPDATA"]) ?? path.join(home, "AppData", "Roaming"), "skry");
  }
  return path.join(abs(env["XDG_CONFIG_HOME"]) ?? path.join(home, ".config"), "skry");
}

export function userCloudConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(userConfigDir(env), "cloud.json");
}

function readJson(file: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

export function loadCloudSettings(repoDataDir: string, env: NodeJS.ProcessEnv = process.env): CloudSettings {
  const warnings: string[] = [];
  const configFile = userCloudConfigPath(env);
  const user = readJson(configFile) ?? {};

  const envUrl = str(env["SKRY_CLOUD_URL"]);
  const envKey = str(env["SKRY_CLOUD_KEY"]);
  const fileUrl = str(user["url"]);
  const fileKey = str(user["key"]);

  if (fileKey !== null && process.platform !== "win32") {
    try {
      const mode = fs.statSync(configFile).mode & 0o077;
      if (mode !== 0) warnings.push(`${configFile} holds an API key and is readable by other users; run chmod 600 on it`);
    } catch {
      // The file was just read; a race here only skips the warning.
    }
  }

  // The user's own choices may loosen the defaults (e.g. send scrubbed task text).
  let policy: RedactionPolicy = { ...DEFAULT_POLICY, ...parsePolicy(user["redact"]) };

  const repo = readJson(path.join(repoDataDir, "config.json"));
  const repoCloud = repo?.["cloud"];
  if (typeof repoCloud === "object" && repoCloud !== null) {
    const rc = repoCloud as Record<string, unknown>;
    if ("url" in rc || "key" in rc || "endpoint" in rc) {
      warnings.push("ignoring cloud.url / cloud.key in .skry/config.json: set SKRY_CLOUD_URL and SKRY_CLOUD_KEY or your user config");
    }
    policy = strictest(policy, parsePolicy(rc["redact"]));
  }

  return {
    url: envUrl ?? fileUrl,
    key: envKey ?? fileKey,
    policy,
    salt: str(env["SKRY_CLOUD_HASH_SALT"]) ?? str(user["hashSalt"]),
    sources: {
      url: envUrl ? "SKRY_CLOUD_URL" : fileUrl ? configFile : null,
      key: envKey ? "SKRY_CLOUD_KEY" : fileKey ? configFile : null,
      configFile,
    },
    warnings,
  };
}

/** The ingest endpoint for a base URL; only HTTPS, or HTTP to this machine. */
export function ingestUrl(base: string): URL {
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new Error(`SKRY_CLOUD_URL is not a URL: ${base}`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw new Error("Skry Cloud URLs must use https (http is allowed only for localhost)");
  }
  if (u.username || u.password) throw new Error("Put the API key in SKRY_CLOUD_KEY, not in the URL");
  const basePath = u.pathname.replace(/\/+$/, "");
  u.pathname = basePath.endsWith("/api/v1/ingest") ? basePath : `${basePath}/api/v1/ingest`;
  u.search = "";
  u.hash = "";
  return u;
}
