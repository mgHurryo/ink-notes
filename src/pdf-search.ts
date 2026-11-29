import { Notice, TFile, type Vault } from "obsidian";
import type { PdfTextExcerpt, PdfTextPage, PdfTextRange } from "./pdf-text";

export interface PdfSearchResult {
  path: string;
  sourceIndex: number;
  range: PdfTextRange;
  excerpt: PdfTextExcerpt;
}

export interface PdfSearchSource {
  pageCount: number;
  readPage(index: number): Promise<PdfTextPage | null>;
  close?(): Promise<void>;
}

interface ScanReport { failed: boolean; hasText: boolean }
const SEARCH_LIMIT = 150;
const SEARCH_DELAY_MS = 200;

export async function scanPdfText(source: PdfSearchSource, path: string, query: string, signal: AbortSignal,
  emit: (result: PdfSearchResult) => boolean): Promise<ScanReport> {
  let hasText = false, failed = false;
  for (let sourceIndex = 0; !signal.aborted && sourceIndex < source.pageCount; sourceIndex++) {
    let page: PdfTextPage | null;
    try { page = await source.readPage(sourceIndex); }
    catch { failed = true; continue; }
    if (signal.aborted) break;
    if (!page?.text.trim()) continue;
    hasText = true;
    for (const range of page.find(query)) {
      if (!emit({ path, sourceIndex, range, excerpt: page.excerpt(range) })) return { failed, hasText };
    }
  }
  return { failed, hasText };
}

/** Omnisearch's public API yields paths and document offsets. Use its ranking
 * to order candidates, then verify and locate matches with PDF.js. */
export async function prioritizeVaultPdfs(files: TFile[], query: string, host: Window | null,
  signal: AbortSignal): Promise<TFile[]> {
  const api = (host as (Window & { omnisearch?: { search?: (query: string) => Promise<unknown> } }) | null)?.omnisearch;
  if (typeof api?.search !== "function" || signal.aborted) return files;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  try {
    const deadline = new Promise<null>((resolve) => {
      stop = () => resolve(null);
      timeout = setTimeout(stop, 700);
      signal.addEventListener("abort", stop, { once: true });
    });
    const results = await Promise.race([api.search(query), deadline]);
    if (!Array.isArray(results)) return files;
    const remaining = new Map(files.map((file) => [file.path, file]));
    const prioritized: TFile[] = [];
    for (const result of results) {
      if (typeof result?.path !== "string") continue;
      const file = remaining.get(result.path);
      if (!file) continue;
      prioritized.push(file);
      remaining.delete(file.path);
    }
    return prioritized.concat(Array.from(remaining.values()));
  } catch {
    return files;
  } finally {
    clearTimeout(timeout);
    if (stop) signal.removeEventListener("abort", stop);
  }
}

interface SearchContext {
  vault: Vault;
  current(): { path: string; source: PdfSearchSource } | null;
  openSource(file: TFile, signal: AbortSignal): Promise<PdfSearchSource>;
  reveal(result: PdfSearchResult, query: string): Promise<void>;
  clearHighlight(): void;
  onVisibility(visible: boolean): void;
  restoreFocus(): void;
}

export class PdfSearchPanel {
  private readonly panel: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly scope: HTMLInputElement;
  private readonly results: HTMLElement;
  private readonly status: HTMLElement;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private request: AbortController | undefined;

  constructor(parent: HTMLElement, private readonly context: SearchContext) {
    this.panel = parent.createDiv({ cls: "ink-pdf-search", attr: { role: "search", "aria-label": "PDF text search", hidden: "" } });
    const fields = this.panel.createDiv({ cls: "ink-pdf-search-fields" });
    this.input = fields.createEl("input", { attr: { type: "search", placeholder: "Find in PDF", "aria-label": "Find in PDF" } });
    const label = fields.createEl("label");
    this.scope = label.createEl("input", { attr: { type: "checkbox" } });
    label.createSpan({ text: "Include vault PDFs" });
    fields.createEl("button", { text: "Close", attr: { type: "button", "aria-label": "Close PDF search" } })
      .addEventListener("click", () => this.close(true));
    this.status = this.panel.createDiv({ cls: "ink-pdf-search-status", attr: { role: "status" } });
    this.results = this.panel.createDiv({ cls: "ink-pdf-search-results" });
    this.input.addEventListener("input", (event) => { if (!(event as InputEvent).isComposing) this.schedule(); });
    this.input.addEventListener("compositionend", () => this.schedule());
    this.scope.addEventListener("change", () => this.schedule(0));
    this.panel.addEventListener("keydown", (event) => this.onKeyDown(event));
    // Results are scrollable on touch devices and live inside app chrome.
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
      this.panel.addEventListener(type, (event) => event.stopPropagation(), { passive: true });
    }
  }

  open(query?: string, fromOtherFile = false): void {
    const wasHidden = this.panel.hidden;
    this.panel.hidden = false;
    this.context.onVisibility(true);
    if (query !== undefined) this.input.value = query.replace(/\s+/g, " ");
    if (fromOtherFile) this.scope.checked = false;
    this.input.focus();
    this.input.select();
    if (wasHidden || query !== undefined) this.schedule(0, !fromOtherFile);
  }

  close(focus = false): void {
    const wasOpen = !this.panel.hidden;
    this.cancel();
    this.panel.hidden = true;
    this.results.replaceChildren();
    this.status.textContent = "";
    this.context.onVisibility(false);
    this.context.clearHighlight();
    if (focus && wasOpen) this.context.restoreFocus();
  }

  refresh(): void {
    if (!this.panel.hidden) this.schedule(0);
  }

  private cancel(): void {
    clearTimeout(this.timer);
    this.request?.abort();
    this.request = undefined;
  }

  private schedule(delay = SEARCH_DELAY_MS, clearHighlight = true): void {
    this.cancel();
    this.results.replaceChildren();
    this.status.textContent = "";
    if (clearHighlight) this.context.clearHighlight();
    const query = this.input.value.trim();
    if (!query) return;
    const request = this.request = new AbortController();
    this.timer = setTimeout(() => {
      void this.search(query, request.signal).catch(() => {
        if (!request.signal.aborted) this.status.textContent = "Could not search PDFs";
      });
    }, delay);
  }

  private async search(query: string, signal: AbortSignal): Promise<void> {
    const current = this.context.current();
    if (!current) { this.status.textContent = "Waiting for PDF to load"; return; }
    let count = 0, failedFiles = 0;
    const group = (label: string) => {
      let list: HTMLElement | undefined;
      return (result: PdfSearchResult) => {
        if (signal.aborted || count >= SEARCH_LIMIT) return false;
        if (!list) {
          const section = this.results.createEl("section");
          section.createEl("h3", { text: label });
          list = section.createEl("ul");
        }
        count++;
        const title = result.path === current.path ? `Page ${result.sourceIndex + 1}` : `${result.path} · Page ${result.sourceIndex + 1}`;
        const button = list.createEl("li").createEl("button", { attr: { type: "button" } });
        button.createEl("strong", { text: title });
        const excerpt = button.createSpan();
        excerpt.append(result.excerpt.before);
        excerpt.createEl("mark", { text: result.excerpt.match });
        excerpt.append(result.excerpt.after);
        button.addEventListener("click", () => {
          void this.context.reveal(result, query).catch(() => new Notice("Could not open this PDF search result"));
        });
        return count < SEARCH_LIMIT;
      };
    };
    this.status.textContent = "Searching current PDF…";
    const report = await scanPdfText(current.source, current.path, query, signal, group("Current PDF"));
    failedFiles += Number(report.failed);
    if (signal.aborted) return;
    if (this.scope.checked && count < SEARCH_LIMIT) {
      this.status.textContent = "Searching vault PDFs…";
      const files = this.context.vault.getFiles().filter((file) => file.extension.toLowerCase() === "pdf" && file.path !== current.path);
      const ordered = await prioritizeVaultPdfs(files, query, this.panel.ownerDocument.defaultView, signal);
      const emit = group("Other PDFs");
      for (const file of ordered) {
        if (signal.aborted || count >= SEARCH_LIMIT) break;
        let source: PdfSearchSource | undefined;
        try {
          source = await this.context.openSource(file, signal);
          const result = await scanPdfText(source, file.path, query, signal, emit);
          failedFiles += Number(result.failed);
        } catch {
          failedFiles++;
        } finally {
          if (source?.close) await source.close().catch(() => undefined);
        }
      }
    }
    if (signal.aborted) return;
    const summary = count === 0 ? (!this.scope.checked && !report.hasText && !report.failed
      ? "This PDF has no searchable text" : "No matches") : `${count}${count === SEARCH_LIMIT ? "+" : ""} ${count === 1 ? "match" : "matches"}`;
    this.status.textContent = failedFiles ? `${summary}. Some PDF pages could not be read.` : summary;
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); this.close(true); return;
    }
    if (event.isComposing) return;
    const buttons = Array.from(this.results.querySelectorAll("button"));
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (event.target === this.input && event.key === "Enter" && buttons[0]) {
      event.preventDefault(); buttons[0].click();
    } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && (event.target === this.input || index >= 0)) {
      const next = index + (event.key === "ArrowDown" ? 1 : -1);
      if (buttons[next]) { event.preventDefault(); buttons[next].focus(); }
      else if (index === 0 && next < 0) { event.preventDefault(); this.input.focus(); }
    }
  }
}
