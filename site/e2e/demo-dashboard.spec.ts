import { expect, test } from "@playwright/test";

// The public demo at /app/ (36 synthetic sessions, client-side data). The full
// list/Load-more flows against the real API live in the repository's e2e/.

const rows = (page: import("@playwright/test").Page) => page.locator("table[aria-label='Sessions'] tbody tr");

test.describe("demo dashboard flows", () => {
  test("the whole list fits on one page: all sessions, no Load more", async ({ page }) => {
    await page.goto("/app/sessions");
    await expect(rows(page)).toHaveCount(36);
    await expect(page.getByText("Showing 36 of 36")).toBeVisible();
    await expect(page.getByRole("button", { name: /Load .* more/ })).toHaveCount(0);
  });

  test("filter state lives in the URL and an empty result says so", async ({ page }) => {
    await page.goto("/app/sessions?q=cursor");
    await expect(page.getByRole("searchbox")).toHaveValue("cursor");
    for (const agent of await page.locator("tbody tr td:nth-child(3)").allTextContents()) expect(agent.trim()).toBe("cursor");

    await page.getByRole("searchbox").fill("zzz-nothing");
    await expect(page.getByText("No sessions match “zzz-nothing”.")).toBeVisible();
    await expect(page).toHaveURL(/q=zzz-nothing/);
  });

  test("keyboard: Enter on a focused row opens the session", async ({ page }) => {
    await page.goto("/app/sessions");
    const first = rows(page).first();
    const id = (await first.locator("td:nth-child(2)").textContent())?.trim() ?? "";
    await first.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/app/sessions/${id}$`));
  });

  test("keyboard: Tab reaches the skip link first and Enter jumps to the content", async ({ page }) => {
    await page.goto("/app/sessions");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/#main$/);
  });

  test("a session with regressions lists them and its score arithmetic", async ({ page }) => {
    await page.goto("/app/sessions?sort=regressions_count&dir=desc");
    await rows(page).first().click();
    await expect(page.getByRole("heading", { name: "Score breakdown" })).toBeVisible();
    const regressions = page.locator("section[aria-labelledby='regressions-heading']");
    await expect(regressions).toBeVisible();
    await expect(regressions.locator("li").first()).toBeVisible();
  });

  test("the diff can be collapsed and expanded", async ({ page }) => {
    await page.goto("/app/sessions");
    await rows(page).first().click();
    const toggle = page.locator("section[aria-labelledby='diff-heading'] button[aria-expanded]").first();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
  });

  test.describe("at 375px", () => {
    test.use({ viewport: { width: 375, height: 812 } });

    test("the filtered list and a session page do not scroll sideways", async ({ page }) => {
      await page.goto("/app/sessions?q=claude");
      await expect(rows(page).first()).toBeVisible();
      const width = () => page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      let w = await width();
      expect(w.scroll).toBeLessThanOrEqual(w.client);
      await rows(page).first().click();
      await expect(page.getByRole("heading", { name: "Score breakdown" })).toBeVisible();
      w = await width();
      expect(w.scroll).toBeLessThanOrEqual(w.client);
    });
  });
});
