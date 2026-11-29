import { TFile, type App, type Vault, type WorkspaceLeaf } from "obsidian";
import { PdfInkView, VIEW_TYPE_PDF_INK } from "../src/pdf-view";
import { createSidecar } from "../src/pdf-sidecar";
import { serializeSidecar, type PdfSidecarStore } from "../src/pdf-store";
import { PdfTabTakeover } from "../src/pdf-takeover";
import { InkWorkerService } from "../src/worker-service";
import { readPdfPageText, type PdfSearchContext } from "../src/pdf-search";

const pageGeometry = { width: 600, height: 800, rotation: 0 };
const readingPages = ["A quiet first page.", "A second page has a copper needle and another needle."];
const vaultPages = ["A copper needle in an unopened PDF."];

function samplePdf(lines: string[]) {
  return {
    numPages: lines.length,
    destroy: async () => undefined,
    getPage: async (number: number) => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale, transform: [scale, 0, 0, -scale, 0, 800 * scale] }),
      getTextContent: async () => ({
        items: [{ str: lines[number - 1], dir: "ltr", width: 360, height: 18, transform: [18, 0, 0, 18, 100, 680], fontName: "font" }],
        styles: { font: { fontFamily: "sans-serif", ascent: .8 } },
      }),
      render: ({ canvasContext: ctx, viewport }: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }) => {
        ctx.fillStyle = "white"; ctx.fillRect(0, 0, viewport.width, viewport.height);
        ctx.scale(viewport.width / 600, viewport.height / 800);
        ctx.fillStyle = "black"; ctx.font = "18px sans-serif";
        ctx.fillText(lines[number - 1], 100, 120, 360);
        return { promise: Promise.resolve(), cancel() {} };
      },
    }),
  };
}

export function previewVaultPdfSearch(open: (file: TFile) => Promise<PdfInkView>): PdfSearchContext {
  const file = Object.assign(new TFile(), { path: "Archive.pdf", basename: "Archive", extension: "pdf" });
  const vault = { getFiles: () => [file], getAbstractFileByPath: (path: string) => path === file.path ? file : null } as unknown as Vault;
  const doc = samplePdf(vaultPages);
  return { vault, openSource: async () => ({ pageCount: doc.numPages, readPage: (index) => readPdfPageText(doc, index) }),
    reveal: (result, query) => PdfInkView.revealWorkspacePdfMatch({ vault } as App, result, query, open) };
}

/** Exercise the PDF view with a blank page or PDF.js-shaped text and raster data. */
export async function openPdfPreview(withText = false, path = "Preview.pdf"): Promise<PdfInkView> {
  const lines = path === "Preview.pdf" ? readingPages : vaultPages;
  const sidecar = createSidecar(path, { sha256: "a".repeat(64), byteLength: 2 },
    withText ? lines.map(() => pageGeometry) : [pageGeometry]);
  let raw = serializeSidecar(sidecar);
  const store = {
    readRaw: async () => raw,
    writeIfUnchanged: async (_file: TFile, expected: string, next: string) => {
      if (expected !== raw) return false;
      raw = next; return true;
    },
  } as unknown as PdfSidecarStore;
  const view = new PdfInkView({} as WorkspaceLeaf);
  const internal = view as any;
  const other = Object.assign(new TFile(), { path: "Archive.pdf", basename: "Archive", extension: "pdf" });
  view.file = Object.assign(new TFile(), { path, basename: path.slice(0, -4), extension: "pdf" });
  if (withText) {
    internal.app.vault = {
      getFiles: () => [view.file, other],
      getAbstractFileByPath: (target: string) => target === other.path ? other : null,
      readBinary: async () => new ArrayBuffer(2),
    };
    internal.app.workspace.getLeavesOfType = () => [];
    internal.pdfDoc = samplePdf(lines);
    internal.pdfjs = { getDocument: () => ({ promise: Promise.resolve(samplePdf(vaultPages)) }) };
    internal.pdfNavigationReady = true;
  }
  view.configure({ store, workers: new InkWorkerService(console.warn),
    takeover: new PdfTabTakeover(() => ({ enabled: false, enhancerActive: false, isPdfFile: () => true }), VIEW_TYPE_PDF_INK),
    openSearchFile: async (file) => {
      await view.onClose();
      for (const cleanup of internal.cleanups.splice(0)) cleanup();
      return openPdfPreview(true, file.path);
    } });
  await view.setState({ readingMode: false }, { history: false });
  await view.onOpen();
  internal.attachSidecar(sidecar, raw, Object.assign(new TFile(), { path: `${path}.pdfink.json` }));
  internal.layoutPage(); internal.renderAll(); await internal.renderPdfPage();
  return view;
}
