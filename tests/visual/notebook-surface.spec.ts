import { expect, test } from "@playwright/test";

test.use({ hasTouch: true });

test("100% fits a portrait notebook in a wide short pane", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ink-ready", "true");
  await expect.poll(() => page.locator(".ink-page-scroller").evaluate((scroller) => {
    const paper = scroller.querySelector(".ink-page")!.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    return paper.height > paper.width && paper.top >= view.top && paper.bottom <= view.bottom + 1
      && scroller.scrollHeight <= scroller.clientHeight + 1;
  })).toBe(true);
  await expect(page.getByText("Ink Notes", { exact: true })).toHaveCount(0);
  await page.locator(".ink-page-scroller").focus();
  await page.keyboard.press("Control+=");
  await expect.poll(() => page.locator(".ink-page-scroller").evaluate((scroller) => scroller.scrollHeight > scroller.clientHeight)).toBe(true);
});

test("large touch toolbar keeps its icon controls and groups close together", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto("/?ios-host");
  await expect(page.locator("html")).toHaveAttribute("data-ink-ready", "true");
  const toolbar = page.locator(".ink-toolbar");
  await expect(toolbar).toHaveClass(/ink-ios-toolbar/);
  const metrics = await toolbar.evaluate((element) => {
    const [start, draw, document] = Array.from(element.children, (child) => child.getBoundingClientRect());
    const widths = Array.from(element.querySelectorAll("[data-tool]"), (button) => button.getBoundingClientRect().width);
    return { groupGaps: [draw.left - start.right, document.left - draw.right], widths };
  });
  expect(metrics.groupGaps.every((gap) => gap >= 0 && gap <= 18)).toBe(true);
  expect(metrics.widths).toEqual(Array(6).fill(44));
});

for (const pdf of [false, true]) {
  test(`${pdf ? "PDF" : "notebook"} Pages rail contains horizontal touches and retains native vertical scrolling`, async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-ink-ready", "true");
    await page.evaluate(async (pdf) => {
      const preview = (window as any).__inkNotesPreview;
      if (pdf) await preview.openPdf();
      for (let index = 1; index < 16; index++) {
        if (pdf) preview.view.addBlankPage(index);
        else preview.view.duplicateCurrentPage();
      }
    }, pdf);
    await page.getByRole("button", { name: "Pages", exact: true }).click();
    const list = page.locator(".ink-rail-thumbs");
    await expect(list.locator(".ink-page-thumb")).toHaveCount(16);
    const events = await list.evaluate((element) => {
      const seen: string[] = [];
      const results: boolean[] = [];
      const mark = (event: Event) => seen.push(event.type);
      const target = element.firstElementChild!;
      for (const [type, dx] of [["touchstart", 0], ["touchmove", 36], ["touchend", 36]] as const) {
        window.addEventListener(type, mark);
        const event = new Event(type, { bubbles: true, cancelable: true });
        const touch = { identifier: 1, clientX: 10 + dx, clientY: 10 };
        Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [touch] });
        results.push(target.dispatchEvent(event));
        window.removeEventListener(type, mark);
      }
      element.scrollTop = 0;
      return { seen, results };
    });
    expect(events).toEqual({ seen: ["touchstart"], results: [true, false, true] });
    await list.hover();
    await page.mouse.wheel(0, 450);
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  });

  test(`${pdf ? "PDF" : "notebook"} native taps can delete all selected pages and undo in one step`, async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 750 });
    await page.goto("/?ios-host");
    await expect(page.locator("html")).toHaveAttribute("data-ink-ready", "true");
    if (pdf) await page.evaluate(() => (window as any).__inkNotesPreview.openPdf(true));
    await page.getByRole("button", { name: "Pages", exact: true }).tap();
    const thumbnails = page.locator(".ink-page-thumb");
    const pageCount = page.locator(".ink-rail-count");
    if (!pdf) {
      await page.getByRole("button", { name: "Duplicate current page" }).tap();
      await expect(thumbnails).toHaveCount(2);
      await page.getByRole("button", { name: "Move current page up" }).tap();
      await expect(pageCount).toHaveText("1 / 2");
    }
    const second = thumbnails.nth(1);
    const bounds = (await second.boundingBox())!;
    await second.tap({ position: { x: bounds.width - 6, y: bounds.height / 2 } });
    await expect(pageCount).toHaveText("2 / 2");
    await page.getByRole("button", { name: "Manage pages" }).tap();
    const remove = page.getByRole("button", { name: "Delete selected pages" });
    await expect(remove).toBeDisabled();
    await thumbnails.first().tap();
    await thumbnails.nth(1).tap();
    await expect(pageCount).toHaveText("2 selected");
    await expect(remove).toBeEnabled();
    await remove.tap();
    await expect(thumbnails).toHaveCount(1);
    await expect(pageCount).toHaveText("1 / 1");
    await page.getByRole("button", { name: "Undo", exact: true }).tap();
    await expect(thumbnails).toHaveCount(2);
    await page.getByRole("button", { name: "Redo", exact: true }).tap();
    await expect(thumbnails).toHaveCount(1);
  });
}
