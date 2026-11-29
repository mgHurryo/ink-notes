import { describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { prioritizeVaultPdfs, scanPdfText } from "../src/pdf-search";
import { PdfTextPage } from "../src/pdf-text";

const viewport = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };
const measure = (text: string) => text.length;
const item = (str: string, x = 20, hasEOL = false) => ({
  str, dir: "ltr", width: str.length * 10, height: 10, transform: [10, 0, 0, 10, x, 700], fontName: "font", hasEOL,
});
const styles = { font: { ascent: .8, fontFamily: "sans-serif" } };

describe("PDF source text", () => {
  it("searches normalized text across runs and line breaks using original offsets", () => {
    const page = new PdfTextPage({ items: [item("An oﬃce", 20, true), item("报告 OFFICE")], styles }, viewport);
    expect(Array.from(page.find("OFFICE")).map((hit) => page.text.slice(hit.start, hit.end))).toEqual(["oﬃce", "OFFICE"]);
    const [hit] = page.find("office 报告");
    expect(page.text.slice(hit.start, hit.end)).toBe("oﬃce\n报告");
    expect(page.polygons(hit, measure)).toHaveLength(2);
  });

  it("locates parts of a run and maps rotated pages to their displayed coordinates", () => {
    const page = new PdfTextPage({ items: [item("a needle")], styles }, viewport);
    const [hit] = page.find("needle");
    expect(page.polygons(hit, measure)[0]).toEqual([{ x: 40, y: 92 }, { x: 100, y: 92 }, { x: 100, y: 102 }, { x: 40, y: 102 }]);
    expect(page.hit({ x: 43, y: 99 }, measure, 0)).toBe(2);
    expect(page.hit({ x: 43, y: 80 }, measure, 4)).toBeUndefined();
    expect(page.wordAt(4)).toEqual(hit);
    const rotated = new PdfTextPage({ items: [item("a needle")], styles },
      { width: 800, height: 600, transform: [0, 1, 1, 0, 0, 0] });
    expect(rotated.polygons(hit, measure)[0][0]).toEqual({ x: 708, y: 40 });
    expect(rotated.hit({ x: 704, y: 43 }, measure, 0)).toBe(2);
  });

  it("walks physical pages, retains later matches after a read error and cancels safely", async () => {
    const page = new PdfTextPage({ items: [item("needle")], styles }, viewport);
    const controller = new AbortController();
    const readPage = vi.fn(async (index: number) => {
      if (index === 0) throw new Error("unreadable page");
      return page;
    });
    const emit = vi.fn(() => { controller.abort(); return false; });
    const report = await scanPdfText({ pageCount: 8, readPage }, "Example.pdf", "needle", controller.signal, emit);
    expect(report).toEqual({ failed: true, hasText: true });
    expect(readPage.mock.calls).toEqual([[0], [1]]);
    expect(emit).toHaveBeenCalledWith({ path: "Example.pdf", sourceIndex: 1, range: { start: 0, end: 6 },
      excerpt: { before: "", match: "needle", after: "" } });
  });

  it("uses Omnisearch as an optional ranking hint and keeps unindexed PDFs", async () => {
    const files = ["A.pdf", "B.pdf", "C.pdf"].map((path) => Object.assign(new TFile(), { path }));
    const search = vi.fn(async () => [{ path: "B.pdf" }, { path: "ignored.md" }, { path: "B.pdf" }, { path: "Missing.pdf" }]);
    const host = { omnisearch: { search } } as unknown as Window;
    const signal = new AbortController().signal;
    expect(await prioritizeVaultPdfs(files, "needle", host, signal)).toEqual([files[1], files[0], files[2]]);
    expect(search).toHaveBeenCalledWith("needle");
    search.mockRejectedValueOnce(new Error("index unavailable"));
    expect(await prioritizeVaultPdfs(files, "needle", host, signal)).toEqual(files);
  });
});
