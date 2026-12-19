import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import path from "node:path";

// Every public page at the three widths the design targets: no horizontal
// overflow, a main landmark with one h1, and no console errors. Set
// SKRY_SHOTS_DIR to also save a full-page screenshot of each.

const PAGES = [
  { name: "landing", path: "/" },
  { name: "docs", path: "/docs/" },
  { name: "docs-quickstart", path: "/docs/quickstart/" },
  { name: "docs-cli", path: "/docs/cli/" },
  { name: "not-found", path: "/no-such-page/" },
  { name: "app-overview", path: "/app/" },
  { name: "app-sessions", path: "/app/sessions" },
  { name: "app-session", path: "/app/sessions/demo-0031" },
];

const WIDTHS = [
  { width: 375, height: 812 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
];

/** Renders sections that `content-visibility: auto` skips, so they count. */
async function renderEverything(page: Page): Promise<void> {
  await page.addStyleTag({ content: ".section { content-visibility: visible !important; }" });
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => errors.push(err.message));
  return errors;
}

for (const size of WIDTHS) {
  test.describe(`${size.width}px`, () => {
    test.use({ viewport: size });

    for (const p of PAGES) {
      test(`${p.name} fits and renders cleanly`, async ({ page }) => {
        const errors = collectErrors(page);
        const response = await page.goto(p.path);
        expect(response?.status()).toBe(p.name === "not-found" ? 404 : 200);
        await expect(page.locator("main h1")).toHaveCount(1);
        await expect(page.locator("main h1")).toBeVisible();
        if (p.path.startsWith("/app/sessions/")) {
          await expect(page.getByRole("heading", { name: "Event display" })).toBeVisible();
        }
        await renderEverything(page);
        await page.evaluate(() => document.fonts.ready);

        const overflow = await page.evaluate(() => ({
          scroll: document.documentElement.scrollWidth,
          client: document.documentElement.clientWidth,
        }));
        expect(overflow.scroll, `horizontal overflow on ${p.path}`).toBeLessThanOrEqual(overflow.client);

        const dir = process.env.SKRY_SHOTS_DIR;
        if (dir) {
          // Chromium repeats tiles in full-page captures past ~8192 px, so tall
          // pages are saved in parts.
          const height = await page.evaluate(() => document.scrollingElement!.scrollHeight);
          const step = 4000;
          for (let y = 0, part = 0; y < height; y += step, part++) {
            const name = height <= step ? `${p.name}-${size.width}.png` : `${p.name}-${size.width}-part${part + 1}.png`;
            await page.screenshot({
              path: path.join(dir, name),
              fullPage: true,
              clip: { x: 0, y, width: size.width, height: Math.min(step, height - y) },
            });
          }
        }
        // The 404 page is served with a 404 status, which the browser logs.
        const unexpected = p.name === "not-found" ? errors.filter((e) => !/status of 404/.test(e)) : errors;
        expect(unexpected, `console errors on ${p.path}`).toEqual([]);
      });
    }
  });
}
