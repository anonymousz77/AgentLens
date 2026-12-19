import { expect, test as base } from "@playwright/test";

// Every e2e test runs under the deployment's Content-Security-Policy (serve.mjs
// sends the headers from dashboard/vercel.json). This fixture fails a test on
// any violation: a `securitypolicyviolation` event in any document the page
// loads, or the console error Chromium logs when it refuses something.

declare global {
  interface Window {
    __skryCspViolation?: (report: string) => void;
  }
}

export const test = base.extend<{ cspGuard: void }>({
  cspGuard: [
    async ({ page }, use) => {
      const violations: string[] = [];
      await page.exposeFunction("__skryCspViolation", (report: string) => violations.push(report));
      await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (e) => {
          window.__skryCspViolation?.(`${e.effectiveDirective} blocked ${e.blockedURI || "inline"} on ${e.documentURI}`);
        });
      });
      page.on("console", (msg) => {
        if (msg.type() === "error" && /Content Security Policy/i.test(msg.text())) violations.push(msg.text());
      });
      await use();
      expect(violations, "Content-Security-Policy violations").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
