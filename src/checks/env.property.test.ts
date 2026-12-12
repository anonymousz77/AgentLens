import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { SECRET_NAME, buildCheckEnv, looksLikeSecretValue } from "./env";

const strip = (env: NodeJS.ProcessEnv) => {
  const out = { ...env };
  delete out["NoDefaultCurrentDirectoryInExePath"];
  return out;
};

const alnum = fc.stringMatching(/^[A-Za-z0-9]{1,24}$/);
const hostname = fc.stringMatching(/^[a-z][a-z0-9-]{0,20}\.[a-z]{2,6}$/);

/** Values that embed credentials in forms seen in real environments. */
const secretValue = fc.oneof(
  fc.tuple(fc.constantFrom("https", "http", "git", "postgres"), alnum, alnum, hostname).map(
    ([scheme, user, pass, host]) => `${scheme}://${user}:${pass}@${host}/path`
  ),
  fc.tuple(alnum, hostname).map(([token, host]) => `https://${token}@${host}`),
  fc.stringMatching(/^[A-Za-z0-9]{36}$/).map((s) => `ghp_${s}`),
  fc.stringMatching(/^[A-Za-z0-9_]{40}$/).map((s) => `github_pat_${s}`),
  fc.stringMatching(/^[A-Za-z0-9_-]{40}$/).map((s) => `sk-ant-${s}`),
  fc.stringMatching(/^[0-9A-Z]{16}$/).map((s) => `AKIA${s}`),
  fc.stringMatching(/^[A-Za-z0-9]{36}$/).map((s) => `npm_${s}`),
  fc.constant("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----"),
  fc
    .tuple(
      fc.stringMatching(/^[A-Za-z0-9_-]{10,30}$/),
      fc.stringMatching(/^[A-Za-z0-9_-]{10,30}$/),
      fc.stringMatching(/^[A-Za-z0-9_-]{10,30}$/)
    )
    .map(([a, b, c]) => `eyJ${a}.${b}.${c}`)
);

/** Allow-listed names whose values could plausibly carry a credential. */
const allowListedName = fc.constantFrom("GOPROXY", "GOFLAGS", "NODE_OPTIONS", "PYTEST_ADDOPTS", "RUSTFLAGS", "LC_ALL", "PATH");

const secretishName = fc
  .tuple(
    fc.stringMatching(/^[A-Z]{0,8}$/),
    fc.constantFrom("TOKEN", "SECRET", "PASSWORD", "PASSWD", "PASS", "PAT", "KEY", "API_KEY", "CREDENTIALS", "AUTH", "SESSION", "COOKIE", "DSN"),
    fc.stringMatching(/^[A-Z]{0,8}$/)
  )
  .map(([pre, word, post]) => [pre, word, post].filter(Boolean).join("_"));

describe("buildCheckEnv properties", () => {
  it("only ever removes variables — never invents or alters one", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,20}$/), fc.string()), (parent) => {
        const { env, stripped } = buildCheckEnv(parent);
        const out = strip(env);
        for (const [k, v] of Object.entries(out)) expect(parent[k]).toBe(v);
        expect(Object.keys(out).length + stripped.length).toBe(Object.keys(parent).length);
      })
    );
  });

  it("never passes a credential-shaped value, even under an allow-listed name", () => {
    fc.assert(
      fc.property(allowListedName, secretValue, fc.string({ maxLength: 10 }), (name, secret, prefix) => {
        const { env } = buildCheckEnv({ [name]: `${prefix}${secret}` });
        expect(strip(env)[name]).toBeUndefined();
      })
    );
  });

  it("never passes a credential-shaped name unless the user allows it by name", () => {
    fc.assert(
      fc.property(secretishName, alnum, (name, value) => {
        expect(SECRET_NAME.test(name)).toBe(true);
        expect(strip(buildCheckEnv({ [name]: value }).env)[name]).toBeUndefined();
        expect(buildCheckEnv({ [name]: value }, [name]).env[name]).toBe(value);
      })
    );
  });

  it("is idempotent", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.stringMatching(/^[A-Z_]{1,16}$/), fc.oneof(alnum, secretValue)), (parent) => {
        const once = strip(buildCheckEnv(parent).env);
        expect(strip(buildCheckEnv(once).env)).toEqual(once);
      })
    );
  });
});

describe("credential screening — fixed cases", () => {
  it.each([
    ["GOPROXY", "https://alice:s3cr3t@goproxy.corp.example/"],
    ["GOPROXY", "https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@proxy.example"],
    ["NODE_OPTIONS", "--require ./x.js --token=ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    // Credential-shaped fixtures are assembled at runtime so no literal key is committed.
    ["NODE_OPTIONS", "--key=" + ["sk", "live", "0".repeat(24)].join("_")],
    ["PYTEST_ADDOPTS", "--db=Server=x;Database=y;User Id=u;Password=hunter2;"],
    ["GOFLAGS", "DefaultEndpointsProtocol=https;AccountName=a;AccountKey=abc==;"],
    ["GOPROXY", "https://proxy.example/?user=a&password=b"],
    ["NODE_OPTIONS", "--api=" + ["sk", "proj", "x".repeat(30)].join("-")],
  ])("strips %s=%s", (name, value) => {
    expect(strip(buildCheckEnv({ [name]: value }).env)[name]).toBeUndefined();
  });

  it.each(["PATH", "PATHEXT", "GOPRIVATE", "NODE_EXTRA_CA_CERTS", "PYTHONPATH", "LC_ALL"])(
    "does not mistake %s for a credential name",
    (name) => {
      expect(SECRET_NAME.test(name)).toBe(false);
    }
  );

  it.each([
    ["PATH", "/opt/task-runner-tools_v2/bin:/usr/bin"],
    ["PATH", "C:/Tools/disk-cleanup-utility-x64/bin"],
    ["GOPROXY", "https://proxy.golang.org,direct"],
    ["NODE_OPTIONS", "--max-old-space-size=4096"],
    ["PATH", "/usr/local/bin:/usr/bin"],
  ])("keeps ordinary %s values", (name, value) => {
    expect(looksLikeSecretValue(value)).toBe(false);
    expect(buildCheckEnv({ [name]: value }).env[name]).toBe(value);
  });

  it("drops toolchain variables that are no longer allow-listed by prefix", () => {
    const { env } = buildCheckEnv({ NODE_AUTH_TOKEN: "x", NODE_CUSTOM_THING: "y", PYTHON_KEYRING_BACKEND: "z", RUSTC_WRAPPER: "sccache" });
    expect(strip(env)).toEqual({});
  });
});
