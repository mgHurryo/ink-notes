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
  await expect(page.getByRole("region", { name: "Ink Notes" })).not.toHaveAttribute("aria-label");
  await page.locator(".ink-page-scroller").focus();
  await page.keyboard.press("Control+=");
  await expect.poll(() => page.locator(".ink-page-scroller").evaluate((scroller) => scroller.scrollHeight > scroller.clientHeight)).toBe(true);
});

test("large touch toolbar keeps its icon controls and groups close together", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ink-ready", "true");
  const toolbar = page.locator(".ink-toolbar");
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
      for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
        window.addEventListener(type, mark, { once: true });
        const target = element.firstElementChild!;
        const event = new Event(type, { bubbles: true, cancelable: true });
        results.push(target.dispatchEvent(event));
        window.removeEventListener(type, mark);
      }
      element.scrollTop = 0;
      return { seen, results };
    });
    expect(events).toEqual({ seen: [], results: [true, true, true, true] });
    await list.hover();
    await page.mouse.wheel(0, 450);
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  });
}
