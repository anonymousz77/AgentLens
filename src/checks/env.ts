/**
 * Environment policy for child processes that run a project's checks
 * (ADR-0005). Checks inherit only what toolchains need; credentials in the
 * developer's shell are not handed to test code unless explicitly allowed.
 */

/** Exact variable names that are always passed through. */
const ALLOW_EXACT = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "TMP",
  "TEMP",
  "TMPDIR",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "CI",
  "COLORTERM",
  "FORCE_COLOR",
  "NO_COLOR",
  "SYSTEMROOT",
  "SystemRoot",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "ComSpec",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "COMMONPROGRAMFILES",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "GOPATH",
  "GOROOT",
  "GOCACHE",
  "GOFLAGS",
  "GOBIN",
  "GOENV",
  "GOMODCACHE",
  "GOPROXY",
  "GOPRIVATE",
  "GOTOOLCHAIN",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "JAVA_HOME",
  "PNPM_HOME",
  "VOLTA_HOME",
  "NVM_DIR",
  "UV_CACHE_DIR",
  "PIP_CACHE_DIR",
  "npm_config_cache",
  "PLAYWRIGHT_BROWSERS_PATH",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
]);

/** Variable-name prefixes that toolchains use for configuration. */
const ALLOW_PREFIX = ["LC_", "NODE_", "PYTHON", "PYTEST_", "MYPY", "RUFF_", "VITEST", "JEST_", "TS_NODE_", "RUST", "CARGO_"];

/** Names that look like credentials are dropped even if a prefix matches. */
const SECRET_PATTERN =
  /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|SESSION|AUTH|COOKIE|DSN|WEBHOOK)/i;

export interface CheckEnvResult {
  env: NodeJS.ProcessEnv;
  /** Names removed from the parent environment (values are never recorded). */
  stripped: string[];
}

/**
 * Builds the environment for a check process.
 * @param allow extra variable names the user listed in `checks.env.allow`
 */
export function buildCheckEnv(parent: NodeJS.ProcessEnv, allow: readonly string[] = []): CheckEnvResult {
  const extra = new Set(allow.map((a) => a.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};
  const stripped: string[] = [];
  for (const [name, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    const explicitlyAllowed = extra.has(upper);
    const toolchain =
      ALLOW_EXACT.has(name) || ALLOW_EXACT.has(upper) || ALLOW_PREFIX.some((p) => upper.startsWith(p));
    if (explicitlyAllowed || (toolchain && !SECRET_PATTERN.test(upper))) {
      env[name] = value;
    } else {
      stripped.push(name);
    }
  }
  stripped.sort();
  return { env, stripped };
}
