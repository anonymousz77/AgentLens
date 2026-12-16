import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveStaticPath } from "./static";
import { isAllowedHost } from "../commands/dashboard";

const root = path.resolve("/srv/dashboard");

describe("resolveStaticPath", () => {
  it("serves index.html for /", () => {
    expect(resolveStaticPath(root, "/")).toBe(path.join(root, "index.html"));
  });

  it("serves files under the root and ignores the query string", () => {
    expect(resolveStaticPath(root, "/assets/app.js?v=3")).toBe(path.join(root, "assets", "app.js"));
  });

  it.each([
    "/../secret.txt",
    "/%2e%2e/secret.txt",
    "/%2e%2e%2fsecret.txt",
    "/assets/../../secret.txt",
    "/..%5csecret.txt",
    "/%2e%2e%5c%2e%2e%5cwindows%5cwin.ini",
  ])("rejects traversal: %s", (url) => {
    expect(resolveStaticPath(root, url)).toBeNull();
  });

  it("rejects a sibling directory that shares the root's name prefix", () => {
    expect(resolveStaticPath(root, "/../dashboard-evil/x.js")).toBeNull();
  });

  it("rejects NUL bytes and malformed escapes", () => {
    expect(resolveStaticPath(root, "/index.html%00.png")).toBeNull();
    expect(resolveStaticPath(root, "/%E0%A4%A")).toBeNull();
  });

  it("allows a file whose name merely starts with two dots", () => {
    expect(resolveStaticPath(root, "/..hidden.js")).toBe(path.join(root, "..hidden.js"));
  });
});

describe("isAllowedHost (DNS-rebinding guard)", () => {
  it.each(["localhost:4319", "127.0.0.1:4319", "[::1]:4319", "LOCALHOST:4319"])("allows %s", (host) => {
    expect(isAllowedHost(host, 4319)).toBe(true);
  });

  it.each([undefined, "evil.example:4319", "localhost:80", "127.0.0.1", "localhost.evil.example:4319"])(
    "rejects %s",
    (host) => {
      expect(isAllowedHost(host, 4319)).toBe(false);
    }
  );
});
