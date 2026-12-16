/**
 * Environment policy for child processes that run a project's checks
 * (ADR-0005). Checks inherit only what toolchains need; credentials in the
 * developer's shell are not handed to test code unless explicitly allowed.
 *
 * Three layers, all applied to every variable not explicitly allowed:
 *  1. the *name* must be on a closed allow-list of known-safe variables;
 *  2. the name must not look like a credential (defence in depth);
 *  3. the *value* must not look like a credential (URL userinfo, known token
 *     formats, private keys, JWTs) — e.g. `GOPROXY=https://user:pat@proxy`.
 */

/** Exact variable names that may be passed through. */
const ALLOW_EXACT = new Set(
  [
    // process basics
    "PATH", "PATHEXT", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USER", "USERNAME", "LOGNAME",
    "SHELL", "TMP", "TEMP", "TMPDIR", "LANG", "LANGUAGE", "TZ", "TERM", "CI", "COLORTERM",
    "FORCE_COLOR", "NO_COLOR",
    // Windows system
    "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
    "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)",
    "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
    // XDG
    "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
    // Node
    "NODE_ENV", "NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "NODE_NO_WARNINGS",
    "NPM_CONFIG_CACHE", "PNPM_HOME", "VOLTA_HOME", "NVM_DIR", "PLAYWRIGHT_BROWSERS_PATH",
    // Python
    "PYTHONPATH", "PYTHONHOME", "PYTHONDONTWRITEBYTECODE", "PYTHONUNBUFFERED", "PYTHONIOENCODING",
    "PYTHONHASHSEED", "PYTHONWARNINGS", "PYTHONUTF8", "VIRTUAL_ENV", "CONDA_PREFIX",
    "UV_CACHE_DIR", "PIP_CACHE_DIR", "PYTEST_ADDOPTS", "MYPYPATH",
    // Go (GOPROXY/GOFLAGS values are still screened below)
    "GOPATH", "GOROOT", "GOCACHE", "GOFLAGS", "GOBIN", "GOENV", "GOMODCACHE", "GOPROXY",
    "GOPRIVATE", "GONOSUMDB", "GOTOOLCHAIN", "GOOS", "GOARCH", "CGO_ENABLED",
    // Rust
    "CARGO_HOME", "CARGO_TARGET_DIR", "CARGO_TERM_COLOR", "CARGO_INCREMENTAL", "RUSTUP_HOME",
    "RUSTUP_TOOLCHAIN", "RUSTFLAGS", "RUST_BACKTRACE", "RUST_LOG",
    // JVM
    "JAVA_HOME",
  ].map((n) => n.toUpperCase())
);

/** Locale variables (`LC_ALL`, `LC_CTYPE`, …) are passed by prefix. */
const ALLOW_PREFIX = ["LC_"];

/** Names that look like credentials. `PATH`/`PATHEXT` must not match `PAT`. */
export const SECRET_NAME =
  /(TOKEN|SECRET|PASS(WORD|WD|PHRASE)?|(^|_)PWD($|_)|(^|_)PAT($|_)|(^|_)KEY($|_)|API_?KEY|ACCESS_?KEY|CREDENTIAL|CREDS|(^|_)PRIVATE($|_)|AUTH|BEARER|JWT|SESSION|COOKIE|DSN|CONN(ECTION)?_?STR(ING)?|WEBHOOK|SIGNATURE|SALT)/i;

/** Values that look like credentials, whatever the variable is called. */
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@/i, // URL userinfo (user:pass@ or token@)
  /(^|[;?&\s])(password|passwd|pwd)=[^;&\s]+/i, // connection strings, URL query passwords
  /(AccountKey|SharedAccessKey|SharedAccessSignature)=/i, // Azure connection strings
  // Distinctive vendor prefixes match even when glued to other text.
  /gh[pousr]_[A-Za-z0-9]{20,}/, // GitHub tokens
  /github_pat_[A-Za-z0-9_]{20,}/,
  /glpat-[A-Za-z0-9_-]{20,}/, // GitLab
  /sk-ant-[A-Za-z0-9_-]{20,}/, // Anthropic
  /(sk|rk)_(live|test)_[0-9A-Za-z]{16,}/, // Stripe
  /xox[abprs]-[A-Za-z0-9-]{10,}/, // Slack
  /(AKIA|ASIA)[0-9A-Z]{16}/, // AWS access key ids
  /npm_[A-Za-z0-9]{36}/,
  /AIza[0-9A-Za-z_-]{35}/, // Google API keys
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
  // Generic "sk-" prefix: only at the start of a value or after a separator,
  // so a path segment such as "/opt/task-runner-tools" is not mistaken for a key.
  /(^|[\s=:"',])sk-(proj-)?[A-Za-z0-9_-]{20,}/, // OpenAI-style
];

/**
 * Names repository config may add (on top of the toolchain allow-list). A pull
 * request can edit `.skry/config.json`, so it is limited to configuration that
 * steers tests rather than authenticates them; anything else needs the trusted
 * SKRY_CHECKS_ENV_ALLOW. Values are still screened.
 */
const REPO_ALLOWABLE_EXACT = new Set([
  "DEBUG", "LOG_LEVEL", "ENV", "ENVIRONMENT", "APP_ENV", "NODE_ENV", "RAILS_ENV", "RACK_ENV",
  "FLASK_ENV", "DJANGO_SETTINGS_MODULE", "PYTHONASYNCIODEBUG", "TZ", "PORT", "HOST", "BASE_URL",
]);
const REPO_ALLOWABLE_PREFIX = ["TEST_", "E2E_", "FEATURE_", "FF_"];

export function isRepoAllowableName(name: string): boolean {
  const upper = name.toUpperCase();
  if (SECRET_NAME.test(upper)) return false;
  return REPO_ALLOWABLE_EXACT.has(upper) || REPO_ALLOWABLE_PREFIX.some((p) => upper.startsWith(p));
}

export function looksLikeSecretValue(value: string): boolean {
  return SECRET_VALUE_PATTERNS.some((re) => re.test(value));
}

export interface CheckEnvResult {
  env: NodeJS.ProcessEnv;
  /** Names removed from the parent environment (values are never recorded). */
  stripped: string[];
}

/**
 * Who asked for a variable to be passed through decides how much it is trusted:
 *  - `trusted` names come from outside the repository (the `SKRY_CHECKS_ENV_ALLOW`
 *    environment variable or a CLI flag) and bypass every layer;
 *  - `repo` names come from repository-controlled config (`.skry/config.json`),
 *    which a pull request can edit, so they only extend the name allow-list:
 *    credential-looking names are refused and values are still screened.
 */
export interface EnvAllow {
  trusted?: readonly string[];
  repo?: readonly string[];
}

/** Parses `SKRY_CHECKS_ENV_ALLOW` (comma/space separated variable names). */
export function trustedAllowFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env["SKRY_CHECKS_ENV_ALLOW"] ?? "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s));
}

/** Builds the environment for a check process. */
export function buildCheckEnv(parent: NodeJS.ProcessEnv, allow: EnvAllow | readonly string[] = {}): CheckEnvResult {
  // A bare array is the trusted list (used by tests and programmatic callers).
  const spec: EnvAllow = Array.isArray(allow) ? { trusted: allow as readonly string[] } : (allow as EnvAllow);
  const trusted = new Set((spec.trusted ?? []).map((a) => a.toUpperCase()));
  const fromRepo = new Set(
    (spec.repo ?? []).map((a) => a.toUpperCase()).filter(isRepoAllowableName)
  );
  const env: NodeJS.ProcessEnv = {};
  const stripped: string[] = [];
  for (const [name, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    const passes =
      trusted.has(upper) ||
      ((ALLOW_EXACT.has(upper) || ALLOW_PREFIX.some((p) => upper.startsWith(p)) || fromRepo.has(upper)) &&
        !SECRET_NAME.test(upper) &&
        !looksLikeSecretValue(value));
    if (passes) env[name] = value;
    else stripped.push(name);
  }
  stripped.sort();
  // Windows: never let cmd.exe resolve executables from the current directory.
  if (process.platform === "win32") env["NoDefaultCurrentDirectoryInExePath"] = "1";
  return { env, stripped };
}
