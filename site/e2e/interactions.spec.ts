import { expect, test } from "@playwright/test";

test.describe("landing page", () => {
  test("hero switches sessions and links tracks to the display", async ({ page }) => {
    await page.goto("/");
    const tabs = page.locator("[data-event-index]");
    await expect(tabs).toHaveCount(4);
    await expect(tabs.nth(0)).toHaveAttribute("aria-pressed", "true");

    const readout = page.locator("[data-readout]");
    const before = await readout.textContent();
    await tabs.nth(1).click();
    await expect(tabs.nth(1)).toHaveAttribute("aria-pressed", "true");
    await expect(tabs.nth(0)).toHaveAttribute("aria-pressed", "false");
    await expect(readout).not.toHaveText(before ?? "");

    const track = page.locator("[data-tracks] .track").first();
    const focus = page.locator("[data-focus-readout]");
    const hint = page.locator("[data-hero-hint]");
    await expect(focus).toBeHidden();
    await track.hover();
    await expect(track).toHaveAttribute("data-active", "true");
    await track.click();
    await expect(track).toHaveAttribute("aria-pressed", "true");
    // The picked file's readout replaces the hint under the display.
    const path = await track.locator(".track__path").textContent();
    await page.mouse.move(1, 1);
    await expect(focus).toBeVisible();
    await expect(focus.locator("[data-focus-path]")).toHaveText(path ?? "");
    await expect(hint).toBeHidden();
    await track.click();
    await expect(track).toHaveAttribute("aria-pressed", "false");
    await page.mouse.move(1, 1);
    await expect(focus).toBeHidden();
    await expect(hint).toBeVisible();
  });

  test("below 1200px the layer callouts become a numbered legend", async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto("/");
    const callouts = page.locator("[data-callout]");
    await expect(callouts).toHaveCount(5);
    for (let i = 0; i < 5; i++) {
      await expect(callouts.nth(i)).toBeVisible();
      await expect(callouts.nth(i).locator(".callout__num")).toHaveText(String(i + 1));
    }
    // Numbered pins drawn on the rings.
    await expect(page.locator("[data-callout-lines] text")).toHaveCount(5);
  });

  test("the 3D display loads on first interaction and replaces the picture", async ({ page }) => {
    await page.goto("/");
    const frame = page.locator("[data-hero-display]");
    await expect(frame).not.toHaveAttribute("data-gl-ready", "true");
    await page.mouse.move(400, 400);
    await expect(frame).toHaveAttribute("data-gl-ready", "true", { timeout: 15_000 });
    await expect(frame.locator("[data-hero-gl] canvas")).toHaveCount(1);
  });

  test("score calculator runs the scoring engine", async ({ page }) => {
    await page.goto("/#scoring");
    const score = page.locator("[data-calc-score]");
    await page.locator('[data-preset="clean"]').click();
    await expect(page.locator('[data-preset="clean"]')).toHaveAttribute("aria-pressed", "true");
    const clean = Number(await score.textContent());

    await page.locator('[data-preset="regress"]').click();
    await expect(page.locator('[data-preset="regress"]')).toHaveAttribute("aria-pressed", "true");
    const regress = Number(await score.textContent());
    expect(regress).toBeLessThan(clean);

    await page.locator('[data-preset="break"]').click();
    const broken = Number(await score.textContent());
    expect(broken).toBeLessThan(clean);
    await expect(page.locator("[data-calc-breakdown]")).toContainText(/build break/i);
    for (const value of [clean, regress, broken]) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(100);
    }
    await expect(page.locator("[data-calc-breakdown] tr").first()).toBeVisible();
  });

  test.describe("with reduced motion", () => {
    test.use({ reducedMotion: "reduce" });

    test("bisect replay finds the chosen culprit in O(log n) probes", async ({ page }) => {
      await page.goto("/#bisect");
      const slider = page.locator("[data-bisect-culprit]");
      await slider.fill("250");
      await expect(page.locator("[data-bisect-culprit-out]")).toHaveText("#250");
      await page.locator("[data-bisect-run]").click();
      const result = page.locator("[data-bisect-result]");
      await expect(result).toContainText("#250");
      const probes = await page.locator("[data-bisect-log] li").count();
      // 1,000 candidates: a binary search needs at most ceil(log2(1000)) = 10 probes.
      expect(probes).toBeGreaterThan(0);
      expect(probes).toBeLessThanOrEqual(10);
    });
  });
});

test.describe("navigation", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("mobile menu opens, closes on Escape and on a link", async ({ page }) => {
    await page.goto("/");
    const toggle = page.getByRole("button", { name: "Menu" });
    const nav = page.locator("#site-nav");
    // One icon at a time: the menu glyph when closed, the cross when open.
    await expect(toggle.locator(".menu-toggle__open")).toBeVisible();
    await expect(toggle.locator(".menu-toggle__close")).toBeHidden();
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle.locator(".menu-toggle__close")).toBeVisible();
    await expect(toggle.locator(".menu-toggle__open")).toBeHidden();
    await expect(nav.getByRole("link", { name: "Docs" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toBeFocused();

    await toggle.click();
    await nav.getByRole("link", { name: "Docs" }).click();
    await expect(page).toHaveURL(/\/docs\/$/);
  });

  test("docs pager walks to the next page", async ({ page }) => {
    await page.goto("/docs/");
    await page.getByRole("link", { name: /Quickstart/ }).last().click();
    await expect(page).toHaveURL(/\/docs\/quickstart\/$/);
    await expect(page.locator("main h1")).toHaveText("Quickstart");
  });
});

test.describe("demo dashboard", () => {
  test("old root links land on the dashboard", async ({ page }) => {
    await page.goto("/app");
    await expect(page).toHaveURL(/\/app\/?$/);
    await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  });

  test("overview → sessions → session with the event display", async ({ page }) => {
    await page.goto("/app/");
    await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
    await page.getByRole("link", { name: "All sessions" }).click();
    await expect(page).toHaveURL(/\/app\/sessions$/);

    const filter = page.getByRole("searchbox");
    await filter.fill("cursor");
    await expect(page.locator("tbody tr").first()).toContainText("cursor");

    await page.locator("tbody tr").first().click();
    await expect(page).toHaveURL(/\/app\/sessions\/demo-\d{4}$/);
    await expect(page.getByRole("heading", { name: "Event display" })).toBeVisible();
    await expect(page.getByText("Drag to rotate · point at a track")).toBeVisible({ timeout: 15_000 });

    const firstTrack = page.locator('section[aria-labelledby="event-heading"] li button').first();
    await firstTrack.click();
    await expect(firstTrack).toHaveAttribute("aria-pressed", "true");

    await page.getByRole("link", { name: "All sessions" }).click();
    await expect(page).toHaveURL(/\/app\/sessions$/);
  });

  test("sorting is reflected in the URL and the table", async ({ page }) => {
    await page.goto("/app/sessions");
    await page.getByRole("button", { name: /^Score/ }).click();
    await expect(page).toHaveURL(/sort=score/);
    await expect(page.locator('th[aria-sort="descending"]')).toContainText("Score");
  });

  test("an unknown session says so", async ({ page }) => {
    await page.goto("/app/sessions/does-not-exist");
    await expect(page.getByRole("heading", { name: "Session not found" })).toBeVisible();
  });
});
