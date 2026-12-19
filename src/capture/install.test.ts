import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database";
import { isEnrolled } from "./enrolment";
import {
  CLAUDE_EVENTS,
  applyInstall,
  applyUninstall,
  commandResolves,
  hooksStatus,
  installHooks,
  installedEntries,
  isSkryCommand,
  readGranularity,
  settingsPath,
  uninstallHooks,
} from "./install";
import { excludeLocalSettings } from "../commands/hooks";
import { withFileLock, writeAtomic } from "./settingsFile";

vi.setConfig({ testTimeout: 30_000 });

let repo: string;
let home: string;
const read = (p: string) => fs.readFileSync(p, "utf8");

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "skry-install-")));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "skry-home-"));
  execFileSync("git", ["init", "-q"], { cwd: repo, windowsHide: true });
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

const ctx = () => ({ repoRoot: repo, home, program: "skry", env: { ...process.env, CLAUDE_CONFIG_DIR: "" } });

describe("which commands Skry owns", () => {
  it.each([
    ["skry hook claude-code SessionStart --scope local", true],
    ["skry.cmd hook cursor sessionEnd --scope user", true],
    ['"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\a\\AppData\\npm\\node_modules\\skry\\dist\\cli\\index.js" hook claude-code Stop --scope user', true],
    ['"/usr/bin/node" "/opt/skry/dist/cli/index.js" hook claude-code SessionEnd --scope project', true],
    ["skry session end", false],
    ["echo hook claude-code", false],
    ["./my-hook.sh", false],
    [42, false],
  ])("%s → %s", (command, owned) => {
    expect(isSkryCommand(command)).toBe(owned);
  });
});

describe("Claude Code settings", () => {
  it("installs the five events with a 10 s timeout and is idempotent byte for byte", () => {
    const first = installHooks(ctx(), { agent: "claude-code", scope: "local" });
    const file = settingsPath("claude-code", "local", ctx());
    expect(first.file).toBe(file);
    const text = read(file);
    const doc = JSON.parse(text) as { hooks: Record<string, { hooks: { command: string; timeout: number }[] }[]> };
    expect(Object.keys(doc.hooks)).toEqual([...CLAUDE_EVENTS]);
    expect(doc.hooks["SessionEnd"]![0]!.hooks[0]).toEqual({
      type: "command",
      command: "skry hook claude-code SessionEnd --scope local",
      timeout: 10,
    });
    expect(installHooks(ctx(), { agent: "claude-code", scope: "local" }).changed).toBe(false);
    expect(read(file)).toBe(text);
  });

  it("keeps the user's own hooks, key order, indentation, CRLF line endings and BOM", () => {
    const file = settingsPath("claude-code", "project", ctx());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original =
      "\ufeff" +
      JSON.stringify(
        {
          model: "opus",
          hooks: {
            SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "./warm-cache.sh" }] }],
            PreToolUse: [],
          },
          permissions: { allow: ["Bash(npm test)"] },
        },
        null,
        "\t"
      ).replace(/\n/g, "\r\n") +
      "\r\n";
    fs.writeFileSync(file, original);
    installHooks(ctx(), { agent: "claude-code", scope: "project" });
    const after = read(file);
    expect(after.startsWith("\ufeff{\r\n\t\"model\"")).toBe(true);
    expect(after.includes("\n") && !/[^\r]\n/.test(after)).toBe(true);
    const doc = JSON.parse(after.slice(1)) as { hooks: Record<string, unknown[]> };
    expect(Object.keys(doc)).toEqual(["model", "hooks", "permissions"]);
    expect(doc.hooks["SessionStart"]).toHaveLength(2);
    uninstallHooks(ctx(), "claude-code", "project");
    expect(read(file)).toBe(original);
  });

  it("refuses invalid JSON and changes nothing", () => {
    const file = settingsPath("claude-code", "local", ctx());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ "hooks": { ');
    expect(() => installHooks(ctx(), { agent: "claude-code", scope: "local" })).toThrow(/not valid JSON/);
    expect(read(file)).toBe('{ "hooks": { ');
    expect(fs.readdirSync(path.dirname(file))).toEqual(["settings.local.json"]);
  });

  it("removes a hook it shares a matcher group with and leaves the rest of the group", () => {
    const settings: Record<string, unknown> = {
      hooks: {
        Stop: [
          {
            hooks: [
              { type: "command", command: "./notify.sh" },
              { type: "command", command: "skry hook claude-code Stop --scope user" },
            ],
          },
        ],
      },
    };
    expect(applyUninstall(settings, "claude-code")).toBe(1);
    expect(settings).toEqual({ hooks: { Stop: [{ hooks: [{ type: "command", command: "./notify.sh" }] }] } });
  });

  it("reports the older `skry session end` recipe and replaces it only when asked", () => {
    const file = settingsPath("claude-code", "local", ctx());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "skry session end" }] }] } }));
    const kept = installHooks(ctx(), { agent: "claude-code", scope: "local" });
    expect(kept).toMatchObject({ legacyFound: 1, legacyRemoved: 0 });
    expect(hooksStatus(ctx()).warnings.join("\n")).toMatch(/replace-legacy/);
    const replaced = installHooks(ctx(), { agent: "claude-code", scope: "local", replaceLegacy: true });
    expect(replaced).toMatchObject({ legacyFound: 1, legacyRemoved: 1 });
    expect(read(file)).not.toContain("session end");
  });

  it("user scope honours CLAUDE_CONFIG_DIR and enrols the repository; uninstall unenrols it", () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "skry-claude-"));
    const c = { ...ctx(), env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } };
    expect(settingsPath("claude-code", "user", c)).toBe(path.join(configDir, "settings.json"));
    expect(settingsPath("claude-code", "user", ctx())).toBe(path.join(home, ".claude", "settings.json"));
    installHooks(c, { agent: "claude-code", scope: "user" });
    expect(isEnrolled(repo)).toBe(true);
    expect(uninstallHooks(c, "claude-code", "user")).toMatchObject({ removed: 5, unenrolled: true });
    expect(isEnrolled(repo)).toBe(false);
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  it("stores the granularity in the repository config once it is initialised", () => {
    expect(installHooks(ctx(), { agent: "claude-code", scope: "local", granularity: "turn" }).granularity).toBeNull();
    openDatabase(repo).close();
    expect(installHooks(ctx(), { agent: "claude-code", scope: "local", granularity: "turn" }).granularity).toBe("turn");
    expect(readGranularity(repo)).toBe("turn");
  });
});

describe("Cursor hooks.json", () => {
  it("installs four events under version 1 and uninstalls back to the user's file", () => {
    expect(() => settingsPath("cursor", "local", ctx())).toThrow(/--scope project/);
    const file = settingsPath("cursor", "project", ctx());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: "./fmt.sh" }] } }, null, 2) + "\n";
    fs.writeFileSync(file, original);
    installHooks(ctx(), { agent: "cursor", scope: "project" });
    const doc = JSON.parse(read(file)) as { hooks: Record<string, { command: string }[]> };
    expect(Object.keys(doc.hooks)).toEqual(["afterFileEdit", "sessionStart", "sessionEnd", "postToolUse", "postToolUseFailure"]);
    expect(doc.hooks["sessionStart"]).toEqual([{ command: "skry hook cursor sessionStart --scope project" }]);
    uninstallHooks(ctx(), "cursor", "project");
    expect(read(file)).toBe(original);
  });

  it("a hooks.json Skry created alone is removed on uninstall, not left with Skry's scaffolding", () => {
    installHooks(ctx(), { agent: "cursor", scope: "user" });
    const file = settingsPath("cursor", "user", ctx());
    uninstallHooks(ctx(), "cursor", "user");
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("settings files Skry created", () => {
  it("removes a settings.local.json that install created once it is empty again", () => {
    const file = settingsPath("claude-code", "local", ctx());
    expect(fs.existsSync(file)).toBe(false);
    installHooks(ctx(), { agent: "claude-code", scope: "local" });
    expect(fs.existsSync(file)).toBe(true);
    expect(uninstallHooks(ctx(), "claude-code", "local")).toMatchObject({ removed: 5, deleted: true });
    expect(fs.existsSync(file)).toBe(false);
    // Installing again records it again.
    installHooks(ctx(), { agent: "claude-code", scope: "local" });
    uninstallHooks(ctx(), "claude-code", "local");
    expect(fs.existsSync(file)).toBe(false);
  });

  it("keeps a file Skry created when the user has added settings to it", () => {
    const file = settingsPath("claude-code", "local", ctx());
    installHooks(ctx(), { agent: "claude-code", scope: "local" });
    const doc = JSON.parse(read(file)) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...doc, model: "opus" }, null, 2));
    expect(uninstallHooks(ctx(), "claude-code", "local")).toMatchObject({ deleted: false });
    expect(JSON.parse(read(file))).toEqual({ model: "opus" });
  });

  it("never removes a file the user created, even an empty one", () => {
    const file = settingsPath("claude-code", "local", ctx());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{}\n");
    installHooks(ctx(), { agent: "claude-code", scope: "local" });
    expect(uninstallHooks(ctx(), "claude-code", "local")).toMatchObject({ deleted: false });
    expect(JSON.parse(read(file))).toEqual({});
  });
});

describe("status", () => {
  it("warns about several scopes and a command that no longer resolves", () => {
    openDatabase(repo).close();
    installHooks(ctx(), { agent: "claude-code", scope: "local" });
    installHooks({ ...ctx(), program: '"/nowhere/node" "/nowhere/skry/dist/cli/index.js"' }, { agent: "claude-code", scope: "project" });
    const status = hooksStatus(ctx());
    expect(status.initialised).toBe(true);
    expect(status.scopes.find((s) => s.scope === "project" && s.agent === "claude-code")?.commandResolves).toBe(false);
    expect(status.warnings.join("\n")).toMatch(/local and project scope/);
    expect(status.warnings.join("\n")).toMatch(/no longer resolves/);
    expect(commandResolves(`"${process.execPath}" "${process.execPath}" hook claude-code Stop --scope user`)).toBe(true);
  });
});

describe("local settings stay out of session snapshots", () => {
  it("adds the file to the repository's info/exclude once", () => {
    expect(excludeLocalSettings(repo)).toBe(true);
    expect(excludeLocalSettings(repo)).toBe(false);
    expect(read(path.join(repo, ".git", "info", "exclude"))).toContain("/.claude/settings.local.json");
  });
});

describe("settings file lock", () => {
  it("waits for a held lock and clears a stale one", () => {
    const file = path.join(repo, "s.json");
    const lock = `${file}.skry-lock`;
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    expect(withFileLock(file, () => fs.existsSync(lock))).toBe(true);
    expect(fs.existsSync(lock)).toBe(false);
  });
});

// Symlinks need a privilege on Windows that test machines often lack.
const canSymlink = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skry-ln-"));
  try {
    fs.writeFileSync(path.join(dir, "t"), "");
    fs.symlinkSync(path.join(dir, "t"), path.join(dir, "l"));
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

describe("atomic settings writes", () => {
  it.runIf(canSymlink)("replace a symlinked file's target and keep the link", () => {
    const real = path.join(repo, "dotfiles-settings.json");
    const link = path.join(repo, "settings.json");
    fs.writeFileSync(real, "{}\n");
    fs.symlinkSync(real, link);
    writeAtomic(link, '{ "a": 1 }\n');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(read(real)).toBe('{ "a": 1 }\n');
    expect(fs.readdirSync(repo).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("keep an existing file's permission bits", () => {
    const file = path.join(repo, "settings.json");
    fs.writeFileSync(file, "{}\n");
    fs.chmodSync(file, 0o600);
    writeAtomic(file, '{ "env": { "TOKEN": "x" } }\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it.runIf(canSymlink)("install keeps a symlinked settings file a symlink", () => {
    const file = settingsPath("claude-code", "local", ctx());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const real = path.join(home, "dotfiles-settings.json");
    fs.writeFileSync(real, '{\n  "model": "x"\n}\n');
    fs.symlinkSync(real, file);
    installHooks(ctx(), { agent: "claude-code", scope: "local" });
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(read(real))).toMatchObject({ model: "x", hooks: { SessionStart: expect.any(Array) } });
  });
});

// A user's settings: any JSON outside `hooks`, and hook entries Skry does not own.
const userCommand = fc.stringMatching(/^[a-z./-]{1,12}( [a-z-]{1,8}){0,2}$/).filter((c) => !isSkryCommand(c));
const claudeEvent = fc.constantFrom("SessionStart", "Stop", "PreToolUse", "PostToolUse", "UserPromptSubmit", "Notification");
const userSettings = fc.record(
  {
    model: fc.string(),
    permissions: fc.dictionary(fc.string({ minLength: 1, maxLength: 5 }), fc.array(fc.string(), { maxLength: 3 })),
    hooks: fc.dictionary(
      claudeEvent,
      fc.array(
        fc.record(
          {
            matcher: fc.string({ maxLength: 6 }),
            hooks: fc.array(fc.record({ type: fc.constant("command"), command: userCommand }), { minLength: 1, maxLength: 3 }),
          },
          { requiredKeys: ["hooks"] }
        ),
        { minLength: 1, maxLength: 3 }
      ),
      { minKeys: 1 }
    ),
  },
  { requiredKeys: [] }
);

describe("install then uninstall restores the user's settings (property)", () => {
  it("for any settings without empty hook containers", () => {
    fc.assert(
      fc.property(userSettings, fc.constantFrom("local", "project", "user") as fc.Arbitrary<"local" | "project" | "user">, (settings, scope) => {
        const before = structuredClone(settings) as Record<string, unknown>;
        const edited = structuredClone(settings) as Record<string, unknown>;
        applyInstall(edited, "claude-code", scope, "skry", "settings.json");
        applyInstall(edited, "claude-code", scope, "skry", "settings.json"); // twice: idempotent
        expect(installedEntries(edited)).toHaveLength(CLAUDE_EVENTS.length);
        applyUninstall(edited, "claude-code");
        expect(edited).toEqual(before);
      }),
      { numRuns: 300 }
    );
  });
});
