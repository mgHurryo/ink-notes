import { Notice, loadPdfJs, setIcon, type TFile, type Vault } from "obsidian";
import { newId } from "./model";
import { PdfTextPage, type PdfJsTextContent, type PdfJsViewport, type PdfTextExcerpt, type PdfTextRange } from "./pdf-text";
import { containHorizontalTouches } from "./ink-input";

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

interface PdfTextDocument {
  numPages: number;
  getPage(number: number): Promise<{
    getTextContent?(): Promise<PdfJsTextContent>;
    getViewport(options: { scale: number }): PdfJsViewport;
  }>;
  destroy(): Promise<void>;
}

interface PdfSearchLoader {
  getDocument(options: { data: ArrayBuffer }): { promise: Promise<PdfTextDocument>; destroy?(): Promise<void> };
}

export async function readPdfPageText(doc: PdfTextDocument, sourceIndex: number): Promise<PdfTextPage | null> {
  const page = await doc.getPage(sourceIndex + 1);
  const content = await page.getTextContent?.();
  return content ? new PdfTextPage(content, page.getViewport({ scale: 1 })) : null;
}

export async function openPdfSearchDocument(vault: Vault, file: TFile, signal: AbortSignal,
  loadedLibrary?: PdfSearchLoader): Promise<PdfSearchSource> {
  const bytes = await vault.readBinary(file);
  const library = loadedLibrary ?? (await loadPdfJs()) as PdfSearchLoader;
  if (signal.aborted) throw new Error("PDF search cancelled");
  const task = library.getDocument({ data: bytes });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= task.destroy?.() ?? task.promise.then((doc) => doc.destroy());
  const stop = () => { void close().catch(() => undefined); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const doc = await task.promise;
    return { pageCount: doc.numPages, readPage: (index) => readPdfPageText(doc, index), close: () => {
      signal.removeEventListener("abort", stop);
      return close();
    } };
  } catch (error) {
    signal.removeEventListener("abort", stop);
    stop();
    throw error;
  }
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

export interface PdfSearchContext {
  vault: Vault;
  current?(): { path: string; source: PdfSearchSource } | null;
  openSource(file: TFile, signal: AbortSignal): Promise<PdfSearchSource>;
  reveal(result: PdfSearchResult, query: string): Promise<void>;
  clearHighlight?(): void;
}

export class PdfSearchPanel {
  private readonly panel: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly scope?: HTMLInputElement;
  private readonly results: HTMLElement;
  private readonly status: HTMLElement;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private request: AbortController | undefined;
  private openEvents?: AbortController;
  private toolbarObserver?: ResizeObserver;

  constructor(parent: HTMLElement, private readonly toolbar: HTMLElement, private readonly trigger: HTMLElement,
    private readonly context: PdfSearchContext) {
    const id = newId("ink-pdf-search");
    this.panel = parent.createDiv({ cls: "ink-pdf-search", attr: { id, role: "search", "aria-labelledby": `${id}-name`, hidden: "" } });
    this.panel.createSpan({ text: "PDF text search", attr: { id: `${id}-name`, hidden: "" } });
    this.trigger.setAttribute("aria-controls", id);
    this.trigger.setAttribute("aria-expanded", "false");
    this.trigger.setAttribute("aria-keyshortcuts", "Control+F Meta+F");
    const fields = this.panel.createDiv({ cls: "ink-pdf-search-fields" });
    const labelText = context.current ? "Find in PDF" : "Search vault PDFs";
    const field = fields.createEl("label", { cls: "ink-pdf-search-field" });
    setIcon(field.createSpan({ attr: { "aria-hidden": "true" } }), "search");
    field.createSpan({ text: labelText, attr: { id: `${id}-label`, hidden: "" } });
    this.input = field.createEl("input", { attr: { type: "search", placeholder: labelText, "aria-labelledby": `${id}-label` } });
    const close = fields.createEl("button", { cls: "ink-icon-button", attr: { type: "button", "aria-label": "Close PDF search" } });
    setIcon(close.createSpan({ cls: "ink-button-icon", attr: { "aria-hidden": "true" } }), "x");
    close.addEventListener("click", () => this.close(true));
    const meta = this.panel.createDiv({ cls: "ink-pdf-search-meta" });
    this.status = meta.createDiv({ cls: "ink-pdf-search-status", attr: { role: "status" } });
    if (context.current) {
      const label = meta.createEl("label", { cls: "ink-pdf-search-scope" });
      this.scope = label.createEl("input", { attr: { type: "checkbox" } });
      label.createSpan({ text: "Include vault PDFs" });
    }
    this.results = this.panel.createDiv({ cls: "ink-pdf-search-results" });
    this.input.addEventListener("input", (event) => { if (!(event as InputEvent).isComposing) this.schedule(); });
    this.input.addEventListener("compositionend", () => this.schedule());
    this.scope?.addEventListener("change", () => this.schedule(0));
    this.panel.addEventListener("keydown", (event) => this.onKeyDown(event));
    containHorizontalTouches(this.panel);
  }

  toggle(): void {
    if (this.panel.hidden) this.open();
    else this.close(true);
  }

  setQuery(query: string): void {
    this.input.value = query.replace(/\s+/g, " ");
  }

  open(query?: string): void {
    const wasHidden = this.panel.hidden;
    this.panel.hidden = false;
    this.trigger.setAttribute("aria-expanded", "true");
    if (query !== undefined) this.setQuery(query);
    if (wasHidden) this.trackOpenPanel();
    this.input.focus({ preventScroll: true });
    this.input.select();
    if (wasHidden || query !== undefined) this.schedule(0, query !== undefined);
  }

  close(focus = false, keepHighlight = false): void {
    const wasOpen = !this.panel.hidden;
    this.cancel();
    this.openEvents?.abort();
    this.toolbarObserver?.disconnect();
    this.panel.hidden = true;
    this.results.replaceChildren();
    this.status.textContent = "";
    this.trigger.setAttribute("aria-expanded", "false");
    if (!keepHighlight) this.context.clearHighlight?.();
    if (focus && wasOpen) this.trigger.focus({ preventScroll: true });
  }

  private trackOpenPanel(): void {
    const position = () => this.panel.style.setProperty("--ink-search-top", `${this.toolbar.offsetTop + this.toolbar.offsetHeight + 8}px`);
    position();
    this.toolbarObserver ??= new ResizeObserver(position);
    this.toolbarObserver.observe(this.toolbar);
    const events = this.openEvents = new AbortController();
    const dismiss = (event: Event) => {
      const target = event.target as Node | null;
      if (target && !this.panel.contains(target) && !this.trigger.contains(target)) this.close(false, true);
    };
    for (const type of ["pointerdown", "touchstart", "focusin"]) {
      this.panel.ownerDocument.addEventListener(type, dismiss, { capture: true, passive: true, signal: events.signal });
    }
  }

  refresh(): void {
    if (!this.panel.hidden) this.schedule(0, false);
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
    if (clearHighlight) this.context.clearHighlight?.();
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
    const current = this.context.current?.();
    if (this.context.current && !current) { this.status.textContent = "Waiting for PDF to load"; return; }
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
        const button = list.createEl("li").createEl("button", { attr: { type: "button" } });
        button.createSpan({ cls: "ink-pdf-search-page", text: `Page ${result.sourceIndex + 1}` });
        const content = button.createSpan({ cls: "ink-pdf-search-content" });
        if (result.path !== current?.path) content.createEl("strong", { text: result.path });
        const excerpt = content.createSpan({ cls: "ink-pdf-search-excerpt" });
        excerpt.append(result.excerpt.before);
        excerpt.createEl("mark", { text: result.excerpt.match });
        excerpt.append(result.excerpt.after);
        button.addEventListener("click", () => {
          this.close(true, true);
          void this.context.reveal(result, query).catch(() => new Notice("Could not open this PDF search result"));
        });
        return count < SEARCH_LIMIT;
      };
    };
    let currentHasText = true;
    if (current) {
      this.status.textContent = "Searching current PDF…";
      const report = await scanPdfText(current.source, current.path, query, signal, group("Current PDF"));
      failedFiles += Number(report.failed);
      currentHasText = report.hasText;
    }
    if (signal.aborted) return;
    const searchVault = !current || this.scope?.checked;
    if (searchVault && count < SEARCH_LIMIT) {
      this.status.textContent = "Searching vault PDFs…";
      const files = this.context.vault.getFiles().filter((file) => file.extension.toLowerCase() === "pdf" && file.path !== current?.path);
      const ordered = await prioritizeVaultPdfs(files, query, this.panel.ownerDocument.defaultView, signal);
      const emit = group(current ? "Other PDFs" : "Vault PDFs");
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
    const summary = count === 0 ? (!searchVault && !currentHasText && !failedFiles
      ? "No searchable text on visible pages" : "No matches. Try a different word or phrase.") : `${count}${count === SEARCH_LIMIT ? "+" : ""} ${count === 1 ? "match" : "matches"}`;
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
