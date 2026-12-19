import { test as base } from "@playwright/test";
import { expect, test } from "./fixtures";

// The response headers dashboard/vercel.json sets for the site, the docs and
// the demo, as serve.mjs sends them.

for (const path of ["/", "/docs/capture/", "/app/", "/app/sessions/demo-0031", "/no-such-page/"]) {
  test(`${path} is served with the security headers`, async ({ request }) => {
    const res = await request.get(path);
    const h = res.headers();
    const csp = h["content-security-policy"] ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-(inline|eval)'/);
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(h["x-frame-options"]).toBe("DENY");
  });
}

// The guard in fixtures.ts is only useful if a violation reaches it: an inline
// script must be refused and reported.
base("an inline script is refused and reported as a violation", async ({ page }) => {
  await page.goto("/");
  const violation = page.evaluate(
    () =>
      new Promise<string>((resolve) =>
        document.addEventListener("securitypolicyviolation", (e) => resolve(e.effectiveDirective), { once: true }),
      ),
  );
  await page.addScriptTag({ content: "document.documentElement.dataset.injected = 'yes'" }).catch(() => undefined);
  expect(await violation).toMatch(/^script-src/);
  await expect(page.locator("html")).not.toHaveAttribute("data-injected", "yes");
});
