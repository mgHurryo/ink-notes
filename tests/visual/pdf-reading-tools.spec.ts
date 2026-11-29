import { expect, test, type Page } from "@playwright/test";

async function openFixture(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ink-ready", "true");
  await page.evaluate(() => (window as any).__inkNotesPreview.openPdf(true));
}

test("Ctrl/Command+F finds the current PDF first and opens a highlighted vault PDF result", async ({ page }, testInfo) => {
  await openFixture(page);
  await page.evaluate(() => (window as any).__inkNotesPreview.view.addBlankPage(1));
  const trigger = page.getByRole("button", { name: "Find in PDF", exact: true });
  const panel = page.getByRole("search", { name: "PDF text search" });
  const scroller = page.locator(".ink-pdf-scroller");
  const before = await scroller.boundingBox();
  await page.keyboard.press("Control+f");
  const field = page.getByRole("searchbox", { name: "Find in PDF" });
  await expect(field).toBeFocused();
  expect(await scroller.boundingBox()).toEqual(before);
  expect((await panel.boundingBox())!.width).toBeLessThanOrEqual(420);
  await field.fill("needle");
  const results = page.locator(".ink-pdf-search-results button");
  await expect(results).toHaveCount(2);
  await expect(results.locator("mark")).toHaveText(["needle", "needle"]);
  await expect(results.first()).toContainText("Page 2");
  await page.screenshot({ path: testInfo.outputPath("search-pdf-desktop.png") });
  await field.press("ArrowDown");
  await expect(results.first()).toBeFocused();
  await results.first().press("Enter");
  await expect(panel).toBeHidden();
  await expect(page.locator(".ink-pdf-page-indicator")).toHaveText("3 / 3");
  const match = page.locator(".ink-pdf-text-match polygon");
  await expect(match).toHaveCount(1);
  const first = await match.getAttribute("points");
  await trigger.click();
  await expect(results).toHaveCount(2);
  await results.nth(1).click();
  await expect.poll(() => match.getAttribute("points")).not.toBe(first);

  await page.evaluate(() => {
    (window as any).omnisearch = { search: async () => [{ path: "Archive.pdf" }] };
  });
  await trigger.click();
  await page.getByLabel("Include vault PDFs").check();
  await expect(page.getByRole("heading", { name: "Current PDF", exact: true })).toBeVisible();
  const archive = page.getByRole("button", { name: /Archive\.pdf/ });
  await expect(archive).toBeVisible();
  expect(await results.last().innerText()).toContain("Archive.pdf");
  await archive.click();
  await expect(page.locator(".ink-pdf-page-indicator")).toHaveText("1 / 1");
  await expect(panel).toBeHidden();
  await expect(match).toHaveCount(1);
  await page.keyboard.press("Meta+f");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("needle");
  await trigger.click();
  await expect(panel).toBeHidden();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(match).toHaveCount(0);
});

test("iOS notebook offers vault search and can dismiss it without changing the page layout", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto("/?ios-host");
  await expect(page.locator("html")).toHaveAttribute("data-ink-ready", "true");
  await page.evaluate(() => {
    const theme = { "--background-secondary": "#242428", "--background-primary": "#161619", "--text-normal": "#f1f0f2",
      "--text-muted": "#b9b6c0", "--background-modifier-border": "#4b4854", "--interactive-accent": "#a58afa" };
    for (const [name, value] of Object.entries(theme)) document.documentElement.style.setProperty(name, value);
  });
  const trigger = page.getByRole("button", { name: "Search PDFs", exact: true });
  const before = await page.locator(".ink-page-scroller").boundingBox();
  expect(await page.locator(".ink-toolbar").evaluate((toolbar) => {
    const bounds = toolbar.getBoundingClientRect();
    return Array.from(toolbar.querySelectorAll("button")).every((button) => {
      const box = button.getBoundingClientRect();
      return box.left >= bounds.left && box.right <= bounds.right;
    });
  })).toBe(true);
  await trigger.click();
  const panel = page.getByRole("search", { name: "PDF text search" });
  const field = page.getByRole("searchbox", { name: "Search vault PDFs" });
  await field.fill("needle");
  const result = page.getByRole("button", { name: /Archive\.pdf/ });
  await expect(result).toBeVisible();
  expect(await page.locator(".ink-page-scroller").boundingBox()).toEqual(before);
  expect((await panel.boundingBox())!.width).toBeLessThan(375);
  await page.screenshot({ path: testInfo.outputPath("search-vault-tablet-narrow.png") });
  await page.locator(".ink-toolbar").click({ position: { x: 2, y: 2 } });
  await expect(panel).toBeHidden();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.click();
  await field.press("Escape");
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await result.click();
  await expect(page.locator(".ink-pdf-text-match polygon")).toHaveCount(1);
  await expect(panel).toBeHidden();
  await expect(page.getByRole("button", { name: "Find in PDF" })).toBeVisible();
});

for (const pointerType of ["mouse", "touch"]) {
  test(`reading-mode ${pointerType} hold selects text without paging and offers Copy and Search`, async ({ page }) => {
    await openFixture(page);
    await page.getByRole("button", { name: "Reading mode" }).click();
    const paper = page.locator(".ink-pdf-page-wrap");
    await expect(paper.locator("svg.ink-pdf-text-overlay")).toHaveAttribute("viewBox", "0 0 600 800");
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => {
        document.documentElement.dataset.copiedPdf = text;
      } } });
      (window as any).sendPdfTouch = (type: string, clientX: number, clientY: number) => {
        const host = document.querySelector<HTMLElement>(".ink-pdf-ink-host")!;
        host.dispatchEvent(new PointerEvent(type, { clientX, clientY, pointerType: "touch", isPrimary: true,
          pointerId: 7, bubbles: true, cancelable: true }));
        const event = new Event({ pointerdown: "touchstart", pointermove: "touchmove", pointerup: "touchend" }[type]!, { bubbles: true, cancelable: true });
        const touch = { clientX, clientY, identifier: 7, target: host };
        Object.defineProperties(event, { touches: { value: type === "pointerup" ? [] : [touch] }, changedTouches: { value: [touch] } });
        host.dispatchEvent(event);
      };
    });
    const hold = async (drag: boolean) => {
      const box = (await paper.boundingBox())!;
      const x = box.x + box.width * 170 / 600, y = box.y + box.height * 114 / 800;
      if (pointerType === "mouse") {
        await page.mouse.move(x, y);
        await page.mouse.down();
      } else await page.evaluate(([x, y]) => (window as any).sendPdfTouch("pointerdown", x, y), [x, y]);
      await expect(paper.locator(".ink-pdf-text-selected polygon")).toHaveCount(1);
      const end = drag ? x + box.width * 90 / 600 : x;
      if (pointerType === "mouse") {
        if (drag) await page.mouse.move(end, y, { steps: 4 });
        await page.mouse.up();
      } else {
        if (drag) await page.evaluate(([x, y]) => (window as any).sendPdfTouch("pointermove", x, y), [end, y]);
        await page.evaluate(([x, y]) => (window as any).sendPdfTouch("pointerup", x, y), [end, y]);
      }
    };
    await hold(true);
    const actions = page.getByRole("group", { name: "PDF text selection" });
    await actions.getByRole("button", { name: "Copy" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-copied-pdf", "quiet first");
    await expect(page.locator(".ink-pdf-page-indicator")).toHaveText("1 / 2");
    await hold(false);
    await actions.getByRole("button", { name: "Search PDF" }).click();
    await expect(page.getByRole("searchbox")).toHaveValue("quiet");
  });
}
