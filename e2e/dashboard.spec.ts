/// <reference lib="dom" />
import { expect, test, type Page } from "@playwright/test";

// The local dashboard against the real API and a seeded database of 130 sessions
// (agents rotate claude-code, codex, cursor, aider, gemini; every fifth session regressed).

const TOTAL = 130;
const PAGE = 100;

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => errors.push(err.message));
  return errors;
}

const rows = (page: Page) => page.locator("table[aria-label='Sessions'] tbody tr");

test.describe("overview", () => {
  test("shows the totals and recent sessions without console errors", async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto("/app");
    await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
    await expect(page.getByText(`${TOTAL} sessions`).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: "Score per session" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Coverage", exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("an unknown path returns to the overview", async ({ page }) => {
    await page.goto("/nowhere");
    await expect(page).toHaveURL(/\/app\/?$/);
    await expect(page.getByRole("heading", { name: "Overview", level: 1 })).toBeVisible();
  });
});

test.describe("session list", () => {
  test("loads one page, then the rest with Load more", async ({ page }) => {
    await page.goto("/app/sessions");
    await expect(rows(page)).toHaveCount(PAGE);
    await expect(page.getByText(`Showing ${PAGE} of ${TOTAL}`)).toBeVisible();

    await page.getByRole("button", { name: `Load ${TOTAL - PAGE} more` }).click();
    await expect(rows(page)).toHaveCount(TOTAL);
    await expect(page.getByText(`Showing ${TOTAL} of ${TOTAL}`)).toBeVisible();
    await expect(page.getByRole("button", { name: /Load .* more/ })).toHaveCount(0);

    // No session appears twice across the two pages.
    const ids = await page.locator("tbody tr td:nth-child(2)").allTextContents();
    expect(new Set(ids.map((s) => s.trim())).size).toBe(TOTAL);
  });

  test("filters on the server by agent and says when nothing matches", async ({ page }) => {
    await page.goto("/app/sessions");
    const filter = page.getByRole("searchbox");
    await filter.fill("codex");
    await expect(page.getByText(`${TOTAL / 5} sessions matching “codex”`)).toBeVisible();
    await expect(rows(page)).toHaveCount(TOTAL / 5);
    for (const agent of await page.locator("tbody tr td:nth-child(3)").allTextContents()) expect(agent.trim()).toBe("codex");
    await expect(page).toHaveURL(/q=codex/);

    await filter.fill("no-such-agent");
    await expect(page.getByText("No sessions match “no-such-agent”.")).toBeVisible();
    await expect(rows(page)).toHaveCount(0);

    await filter.fill("");
    await expect(rows(page)).toHaveCount(PAGE);
  });

  test("restores the filter and sort from the URL", async ({ page }) => {
    await page.goto("/app/sessions?sort=score&dir=asc&q=aider");
    await expect(page.getByRole("searchbox")).toHaveValue("aider");
    await expect(page.locator('th[aria-sort="ascending"]')).toContainText("Score");
    await expect(rows(page)).toHaveCount(TOTAL / 5);
    const scores = (await page.locator("tbody tr td:nth-child(1)").allTextContents()).map((s) => Number(s.replace(/\D/g, "")));
    expect(scores).toEqual([...scores].sort((a, b) => a - b));
  });

  test("sorting by score toggles direction and keeps the order after Load more", async ({ page }) => {
    await page.goto("/app/sessions");
    const sortButton = page.getByRole("button", { name: /^Score/ });
    await sortButton.click();
    await expect(page.locator('th[aria-sort="descending"]')).toContainText("Score");
    await sortButton.click();
    await expect(page.locator('th[aria-sort="ascending"]')).toContainText("Score");
    await expect(page).toHaveURL(/dir=asc/);

    await page.getByRole("button", { name: /Load .* more/ }).click();
    await expect(rows(page)).toHaveCount(TOTAL);
    const scores = (await page.locator("tbody tr td:nth-child(1)").allTextContents()).map((s) => Number(s.replace(/\D/g, "")));
    expect(scores).toEqual([...scores].sort((a, b) => a - b));
  });

  test("keyboard: a row takes focus with Tab and Enter opens the session", async ({ page }) => {
    await page.goto("/app/sessions");
    await expect(rows(page).first()).toBeVisible();
    const first = rows(page).first();
    const id = (await first.locator("td:nth-child(2)").textContent())?.trim() ?? "";
    await first.focus();
    await expect(first).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/app/sessions/${id}$`));
    await expect(page.locator("main h1")).toContainText(id);
  });

  test("keyboard: the skip link jumps to the main content", async ({ page }) => {
    await page.goto("/app/sessions");
    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to content" });
    await expect(skip).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/#main$/);
  });
});

test.describe("session detail", () => {
  test("a regressed session shows its score arithmetic, regression and diff", async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto("/app/sessions?sort=score&dir=asc");
    await rows(page).first().click();
    await expect(page).toHaveURL(/\/app\/sessions\/[^/]+$/);

    await expect(page.getByRole("heading", { name: "Score breakdown" })).toBeVisible();
    await expect(page.getByText(/test regressions \(2\)|new test failures \(2\)/).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: "Regressions" })).toBeVisible();
    await expect(page.getByRole("paragraph").filter({ hasText: "2 new test failures introduced" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Checks, before and after" })).toBeVisible();

    const fileHeader = page.getByRole("button", { expanded: true }).filter({ hasText: /src\/f\d+\.ts/ });
    await expect(fileHeader).toBeVisible();
    await expect(page.getByText(/new line \d+/)).toBeVisible();
    await fileHeader.click();
    await expect(page.getByRole("button", { expanded: false }).filter({ hasText: /src\/f\d+\.ts/ })).toBeVisible();
    await expect(page.getByText(/new line \d+/)).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("a clean session reports no regressions, and Back returns to the list", async ({ page }) => {
    await page.goto("/app/sessions?sort=score&dir=desc");
    await rows(page).first().click();
    await expect(page.getByText("None detected. No check got worse in this session.")).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/app\/sessions/);
    await expect(rows(page)).toHaveCount(PAGE);
  });

  test("an unknown session says so", async ({ page }) => {
    await page.goto("/app/sessions/does-not-exist");
    await expect(page.getByRole("heading", { name: "Session not found" })).toBeVisible();
  });
});

test.describe("mobile (375px)", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  for (const path of ["/app", "/app/sessions", "/app/sessions?sort=score&dir=asc"]) {
    test(`${path} has no horizontal scroll`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator("main h1")).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const { scroll, client } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      expect(scroll).toBeLessThanOrEqual(client);
    });
  }

  test("a session page has no horizontal scroll", async ({ page }) => {
    await page.goto("/app/sessions");
    await rows(page).first().click();
    await expect(page.getByRole("heading", { name: "Score breakdown" })).toBeVisible();
    const { scroll, client } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    expect(scroll).toBeLessThanOrEqual(client);
  });
});
