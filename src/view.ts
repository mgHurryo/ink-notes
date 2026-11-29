import { Notice, Platform, Scope, TFile, WorkspaceLeaf, setIcon } from "obsidian";
import { intervalStats } from "./diagnostics";
import {
  InkNotebook,
  InkPage,
  InkStroke,
  PageFlag,
  PaperStyle,
  createNotebook,
  createPage,
  mergeNotebooks,
  newId,
  normalizeNotebook,
  normalizeNotebookInSlices,
} from "./model";
import { parseStoredJson, parseStoredJsonProgressively } from "./storage-codec";
import { NotebookStore } from "./storage";
import { reconcileNotebook } from "./notebook-reconciliation";
import { exportNotebookPdf, exportPathFor, notebookHasInk } from "./pdf-export";
import { paintPageImages } from "./image-library";
import { containHorizontalTouches, registerDocumentPointerEndEvents } from "./ink-input";
import { InkWritingView, InkPointerSample, QUEUED_PAGE_SWIPE_DURATION_MS, SPARSE_SAMPLE_INTERVAL_MS } from "./ink-writing";
import { cloneStroke } from "./ink-geometry";
import type { EditCommand } from "./ink-writing";
import type { SharedToolState } from "./tool-state";
export { BrushSettings, BrushTool, INK_COLORS, isBrushTool } from "./brush-popover";
export type { ToolState, InkPointerSample } from "./ink-writing";
export type { EraserMode } from "./ink-geometry";
export { clampLiftPressure, penSampleTimeMillis, packStrokePoints } from "./ink-writing";
export {
  strokeIntersectsEraser,
  eraseStrokeSegments,
  cloneStroke,
  clonePoints,
  translatePoints,
  selectionBounds,
  boundsForPointSets,
  pointInPolygon,
  constrainDelta,
  distance,
} from "./ink-geometry";
import { canvasResolution, drawInkStroke, scaledStroke, STROKE_WIDTH_REFERENCE } from "./rendering";
import { applyStoredRailWidth, mountRailResizer } from "./rail-resizer";
import { PdfSearchPanel, type PdfSearchContext } from "./pdf-search";
import {
  RailTagFilters,
  openTagPopover,
  paintThumbBadges,
  pageMatchesRailFilters,
  railFiltersActive,
} from "./page-tags";
import { cloneSticky } from "./sticky-model";
import { BrushPopoverController, BrushSettings } from "./brush-popover";
import { TileRenderer, cellKeys } from "./tiles";
import { ThumbnailWorkQueue } from "./thumbnail-work-queue";
import type { NotebookOperation } from "./worker-protocol";
import { InkWorkerRequestError, InkWorkerService, InkWorkerSession } from "./worker-service";

export const VIEW_TYPE_INK = "ink-notes-view";

const SAVE_CONFLICT_RETRIES = 3;
// Above this raw size, synchronous parse and schema validation can occupy
// more than one input frame on supported low-power devices.
const PROGRESSIVE_NOTEBOOK_OPEN_BYTES = 256 * 1024;

const OVERLAY_RESIZE_BUDGET = 4_000_000;
const MIN_PAGE_ZOOM = 1;
/** Swipe previews must match live tile density (dpr x zoom): the 4M overlay
 *  budget downsamples Retina iPad pages (980px x dpr2 = ~5.4M pixels), so the
 *  incoming page reads blurry for the whole flip and only sharpens when the
 *  real tiles replace it. 16M is the WebKit-safe ceiling canvasResolution
 *  defaults to. */
const SWIPE_PREVIEW_RESIZE_BUDGET = 16_000_000;

/** Rail width persistence. localStorage (not the plugin data file) is enough
 *  here: the width is per-device window chrome, not notebook content. */
/** Keep in sync with the 280ms expand/collapse transition on .ink-page-rail. */
const RAIL_TRANSITION_MS = 280;
/** Fallback for the CSS aspect-ratio(.73) thumb box when clientHeight is 0. */
const THUMB_ASPECT = 0.73;
const SWIPE_PREVIEW_IDLE_DELAY_MS = 120;
const SWIPE_PREVIEW_RETRY_MS = 50;

class SaveConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SaveConflictError";
  }
}

export class InkView extends InkWritingView {
  private readonly store: NotebookStore;
  private notebook: InkNotebook = createNotebook();
  private pageIndex = 0;
  private root!: HTMLElement;
  private vaultPdfSearchContext?: PdfSearchContext;
  private vaultPdfSearch?: PdfSearchPanel;
  private pageBaseWidth = 1;
  private pageRuleWidth = 1;
  private pageBaseHeight = 1;
  private pageElement!: HTMLElement;
  private pageExtent!: HTMLElement;
  private pageScroller!: HTMLElement;
  private syncing = false;
  private saveRequested = false;
  private activeSave: Promise<void> | null = null;
  private dirtyRevision = 0;
  private savedRevision = 0;
  private pendingMergedNotebook: InkNotebook | null = null;
  private pendingMergedNotebookIsFinal = false;
  private externalRefreshPending = false;
  private zoomRenderTimer: number | undefined;
  /** Debounces desktop wheel/keyboard zoom before committing a new tile raster. */
  private desktopZoomTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  /** Freeze the page's raster/layout scale while a pinch composites the whole sheet. */
  private pinchRenderZoom: number | undefined;
  private pageNavigationGeneration = 0;
  private devPanel: HTMLElement | null = null;
  private devPanelRefreshTimer: number | undefined;
  /** Deferred thumbnail redraw while the rail's expand transition runs. */
  private railRevealTimer: number | undefined;
  private thumbnailRefreshFrame: number | null = null;
  private thumbnailPaintTokens = new WeakMap<HTMLCanvasElement, number>();
  private thumbnailPaintCompletions = new WeakMap<HTMLCanvasElement, () => void>();
  private thumbnailWork = new ThumbnailWorkQueue<HTMLCanvasElement>();
  private thumbObserver: IntersectionObserver | null = null;
  private pendingThumbs = new WeakMap<HTMLCanvasElement, InkPage>();
  private pageManagement = false;
  private selectedPageIds = new Set<string>();
  /** Rail filter toggles (with ink / tagged); both stack. */
  private railFilters: RailTagFilters = { ink: false, tagged: false };
  /** Close for the shared tagging popover while it is open. */
  private tagPopoverClose: (() => void) | null = null;
  private notebookLoadGeneration = 0;
  private loadFeedback!: HTMLElement;
  private loadFeedbackMessage!: HTMLElement;
  private loadFeedbackRetry!: HTMLButtonElement;

  constructor(leaf: WorkspaceLeaf, store: NotebookStore, workers?: InkWorkerService, toolState?: SharedToolState) {
    super(leaf);
    this.store = store;
    this.workers = workers;
    if (toolState) this.useSharedToolState(toolState);
    this.scope = new Scope(this.app.scope);
    this.scope.register(["Mod"], "f", () => {
      if (!this.vaultPdfSearch || this.nativeMenuOpen()) return;
      this.openPdfSearch();
      return false;
    });
  }

  configureVaultPdfSearch(context: PdfSearchContext): void { this.vaultPdfSearchContext = context; }

  openPdfSearch(): void { this.vaultPdfSearch?.open(); }

  getViewType(): string { return VIEW_TYPE_INK; }
  getDisplayText(): string { return this.file?.basename ?? this.notebook.title; }
  getIcon(): string { return "pen-line"; }

  revealPage(pageId: string): void {
    this.explicitNavigateToPage(pageId);
  }
  protected revealStickyPage(pageId: string): Promise<void> { return this.explicitNavigateToPage(pageId); }

  async onOpen(): Promise<void> {
    this.root = this.containerEl.children[1] as HTMLElement;
    this.root.empty();
    this.root.addClass("ink-notes-view");
    this.root.addClass("ink-rail-hidden");
    // The view header and the named toolbar already identify the editor.
    this.root.removeAttribute("aria-label");
    this.root.createDiv({ cls: "ink-toolbar", attr: { role: "toolbar", "aria-label": "Ink tools" } });
    this.root.createSpan({ cls: "ink-page-status", attr: { "aria-live": "polite" } });
    this.renderToolbar();
    this.renderCanvas();
    this.registerDesktopInput();
    this.buildZoomHud(this.root.querySelector<HTMLElement>(".ink-workspace")!);
    this.buildPageHud(this.root.querySelector<HTMLElement>(".ink-workspace")!);
    this.register(() => this.closeEraserPopover());
    this.viewReady = true;
    this.renderAll();
  }

  async onClose(): Promise<void> {
    this.vaultPdfSearch?.close();
    this.vaultPdfSearch = undefined;
    this.notebookLoadGeneration += 1;
    this.hideNotebookLoadFeedback();
    this.disposeZoomHud();
    this.closePageOptionsMenu();
    this.closeTagPopover();
    this.pageNavigationGeneration += 1;
    this.closeDevPanel();
    this.clearFastPagingRail();
    this.clearRenderQuality();
    if (this.railRevealTimer !== undefined) window.clearTimeout(this.railRevealTimer);
    this.railRevealTimer = undefined;
    if (this.thumbnailRefreshFrame !== null) window.cancelAnimationFrame(this.thumbnailRefreshFrame);
    this.thumbnailRefreshFrame = null;
    this.thumbnailWork.dispose();
    this.thumbObserver?.disconnect();
    this.thumbObserver = null;
    if (this.renderFrame !== null) window.cancelAnimationFrame(this.renderFrame);
    this.renderFrame = null;
    if (this.zoomRenderTimer !== undefined) window.clearTimeout(this.zoomRenderTimer);
    if (this.desktopZoomTimer !== undefined) globalThis.clearTimeout(this.desktopZoomTimer);
    this.finishPointerInput(false);
    this.clearSelection();
    this.closeLassoSettings();
    this.cancelPendingInkCommitTimer();
    this.clearSaveTimers();
    this.destroySwipeStage();
    if (this.file && (this.dirtyRevision > this.savedRevision || this.activeSave)) await this.save(this.file);
    this.tiles?.setBackend?.(null);
    this.workerSession?.dispose();
    this.workerSession = null;
    this.tiles?.dispose();
    this.viewReady = false;
  }

  async onLoadFile(file: TFile): Promise<void> {
    const loadGeneration = ++this.notebookLoadGeneration;
    const previousNotebook = this.notebook;
    const previousPageIndex = this.pageIndex;
    // Drop timers left armed by a failed open (Retry) or a prior edit burst:
    // firing mid-load would save the transient partial model to disk.
    this.clearSaveTimers();
    this.showNotebookLoadFeedback(file.basename);
    this.pageNavigationGeneration += 1;
    this.destroySwipeStage();
    this.tiles?.setBackend?.(null);
    this.workerSession?.dispose();
    this.workerSession = null;
    this.workerRevision = 0;

    let notebook: InkNotebook | undefined;
    let finishWorkerLoad: (() => void) | undefined;
    let workerBytes: ArrayBuffer | undefined;
    let progressivePreviewInstalled = false;
    // Track every progressive model swap, not just installed previews: tiles
    // may never paint (parse failure, off-screen page), yet the partial model
    // still replaced this.notebook and must be rolled back on load failure.
    let previewModelSwapped = false;
    if (this.workers) {
      const session = this.workers.createSession(() => ({ notebook: this.notebook, revision: this.workerRevision }));
      this.workerSession = session;
      let raw: string | undefined;
      try {
        if (typeof Worker !== "undefined" && typeof this.store.readRawSnapshot === "function") {
          const snapshot = await this.store.readRawSnapshot(file);
          raw = snapshot.raw;
          workerBytes = snapshot.workerBytes;
        } else raw = await this.store.readRaw(file);
      } catch {
        // A store may support parsed reads but not raw reads; preserve its
        // existing fallback and surface errors from that authoritative path.
        session.dispose();
        if (loadGeneration !== this.notebookLoadGeneration) return;
        if (this.workerSession === session) this.workerSession = null;
        try {
          notebook = await this.store.read(file);
        } catch (loadError) {
          if (loadGeneration === this.notebookLoadGeneration) this.showNotebookLoadError(file.basename, loadError);
          throw loadError;
        }
      }
      if (loadGeneration !== this.notebookLoadGeneration) { session.dispose(); return; }
      if (raw !== undefined) {
        let modelReady = false;
        let workerReady = false;
        let workerFailed = false;
        let workerLoadStarted = false;
        let workerError: unknown;
        const connectWorker = (): void => {
          if (!modelReady || loadGeneration !== this.notebookLoadGeneration || this.workerSession !== session) return;
          if (workerFailed) { this.disableWorkerSession(workerError); return; }
          if (!workerReady || !session.canRenderTiles()) return;
          this.tiles?.setBackend(session, (error) => {
            if (this.workerSession === session) this.disableWorkerSession(error);
          });
          this.tiles?.update(this.viewport, (window.devicePixelRatio || 1) * this.zoom, true);
        };
        finishWorkerLoad = () => {
          if (workerLoadStarted) return;
          workerLoadStarted = true;
          modelReady = true;
          if (typeof Worker === "undefined") {
            session.dispose();
            if (this.workerSession === session) this.workerSession = null;
            return;
          }
          window.requestAnimationFrame(() => {
            if (loadGeneration !== this.notebookLoadGeneration || this.workerSession !== session) {
              session.dispose();
              return;
            }
            void session.initializeRaw(workerBytes ?? raw, 0).then(() => {
              workerReady = true;
              connectWorker();
            }).catch((error) => {
              workerFailed = true;
              workerError = error;
              connectWorker();
            });
          });
        };

        try {
          if (raw.length >= PROGRESSIVE_NOTEBOOK_OPEN_BYTES) {
            // Parsing yields to the browser every few milliseconds, so it can
            // paint the opening state without adding a full frame of startup
            // latency before the first visible ink.
            if (loadGeneration !== this.notebookLoadGeneration) { session.dispose(); return; }
            const parsed = await parseStoredJsonProgressively(raw, (partialNotebook) => {
              if (loadGeneration !== this.notebookLoadGeneration) return true;
              const partial = normalizeNotebook(partialNotebook, { reuseCanonicalPoints: true });
              if (partial.pages[0]?.strokes.length === 0) return false;
              this.notebook = partial;
              this.pageIndex = 0;
              previewModelSwapped = true;
              // The page rail is disabled during progressive opening and its
              // thumbnails can repaint every page; only render the visible
              // page until the complete model is ready.
              this.renderPage();
              const layer = this.pageElement?.querySelector<HTMLElement>(".ink-tile-layer");
              if (!layer?.childElementCount) return false;
              progressivePreviewInstalled = true;
              this.root?.classList.add("is-progressive-opening");
              this.loadFeedback.classList.add("is-progressive");
              finishWorkerLoad?.();
              return true;
            }, () => loadGeneration !== this.notebookLoadGeneration);
            if (loadGeneration !== this.notebookLoadGeneration) { session.dispose(); return; }
            notebook = await normalizeNotebookInSlices(parsed, { reuseCanonicalPoints: true },
              () => loadGeneration !== this.notebookLoadGeneration);
          } else notebook = normalizeNotebook(parseStoredJson(raw), { reuseCanonicalPoints: true });
        } catch (loadError) {
          // A connected preview may already have mounted the worker backend;
          // once workerSession is cleared below, the onError guard can never
          // route failures to disableWorkerSession, so drop the backend here
          // like every other teardown path.
          this.tiles?.setBackend?.(null);
          session.dispose();
          if (this.workerSession === session) this.workerSession = null;
          if (loadGeneration !== this.notebookLoadGeneration) return;
          if (progressivePreviewInstalled || previewModelSwapped) {
            this.notebook = previousNotebook;
            this.pageIndex = previousPageIndex;
            this.renderAll();
          }
          this.showNotebookLoadError(file.basename, loadError);
          throw loadError;
        }
      }
    }
    if (!notebook) {
      try {
        notebook = await this.store.read(file);
      } catch (error) {
        if (loadGeneration === this.notebookLoadGeneration) this.showNotebookLoadError(file.basename, error);
        throw error;
      }
    }
    if (loadGeneration !== this.notebookLoadGeneration) return;
    this.notebook = notebook;
    this.pageIndex = 0;
    this.undoStack = [];
    this.redoStack = [];
    this.resetInteraction();
    this.dirtyRevision = 0;
    this.savedRevision = 0;
    this.workerRevision = 0;
    this.renderAll();
    this.hideNotebookLoadFeedback();
    finishWorkerLoad?.();
  }

  async onUnloadFile(file: TFile): Promise<void> {
    this.notebookLoadGeneration += 1;
    this.hideNotebookLoadFeedback();
    this.disposeStickyNotes();
    this.pageNavigationGeneration += 1;
    this.destroySwipeStage();
    this.finishPointerInput(false);
    this.clearSelection();
    this.closeLassoSettings();
    this.cancelPendingInkCommitTimer();
    this.clearSaveTimers();
    if (this.dirtyRevision > this.savedRevision || this.activeSave) await this.save(file);
    this.tiles?.setBackend?.(null);
    this.workerSession?.dispose();
    this.workerSession = null;
  }

  async reloadFromDisk(): Promise<void> {
    if (this.syncing || this.activePointerId !== null || this.pendingInkStrokes.length > 0) { this.externalRefreshPending = true; return; }
    if (!this.file) return;
    const file = this.file;
    if (this.workerSession) {
      const latest = await this.workerSession.mergeExternal(await this.store.readRaw(file));
      if (this.file !== file) return;
      if (!latest) return;
      this.receiveMergedNotebook(latest, true);
      return;
    }
    const latest = await this.store.read(file);
    if (this.file !== file) return;
    if (notebooksEqual(latest, this.notebook)) return;
    this.receiveMergedNotebook(latest);
  }

  private renderToolbar(): void {
    const toolbar = this.root.querySelector<HTMLElement>(".ink-toolbar")!;
    toolbar.empty();
    toolbar.toggleClass("ink-ios-toolbar", Platform.isIosApp);
    const start = toolbar.createDiv({ cls: "ink-toolbar-start" });
    const navigation = this.addToolbarSection(start, "Pages");
    const toggle = this.addIconButton(navigation, "panel-left", "Pages", () => {
      const hidden = !this.root.hasClass("ink-rail-hidden");
      this.root.toggleClass("ink-rail-hidden", hidden);
      if (hidden) this.thumbnailWork.cancelAll();
      // An explicit toggle reclaims the rail, so a pending fast-paging burst
      // must not hand it back to the state the user just overrode.
      this.fastPagingRailBorrowed = false;
      toggle.setAttribute("aria-pressed", String(!hidden));
      // Keep the button feedback synchronous; resize once after the rail's
      // width animation instead of rerasterizing on every intermediate size.
      this.scheduleRailTransitionSettle();
    });
    toggle.setAttribute("aria-pressed", String(!this.root.hasClass("ink-rail-hidden")));
    this.buildWritingSections(toolbar, start);
    const document_ = this.addToolbarSection(toolbar, "Document");
    this.buildReadingModeButton(document_);
    if (this.vaultPdfSearchContext) {
      toolbar.addClass("ink-toolbar-has-search");
      const search = this.addIconButton(document_, "search", "Search PDFs", () => this.vaultPdfSearch?.toggle());
      this.vaultPdfSearch = new PdfSearchPanel(this.root, toolbar, search, this.vaultPdfSearchContext);
    }
    this.addIconButton(document_, "plus", "Add page", (event) => this.openPageInsertMenu(event,
      this.pageIndex, this.notebook.pages.length, (index) => this.addPage(index))).classList.add("ink-edit-only");
    this.addIconButton(document_, "download", "Export as PDF", () => void this.exportNotebookCopy());
    this.addIconButton(document_, "more-horizontal", "Page options", (event) => this.openPageMenu(event)).classList.add("ink-edit-only");
    this.updateToolButtons();
  }

  /** Vector-exports the whole notebook as a PDF next to the notebook file. */
  private async exportNotebookCopy(): Promise<void> {
    if (!this.file) return;
    if (!notebookHasInk(this.notebook)) {
      new Notice("This notebook has no handwriting to export yet");
      return;
    }
    try {
      const output = await exportNotebookPdf(this.notebook, this.file.basename, this.canvasLogicalWidth, this.imageLibrary?.bytes, { app: this.app, source: this.file.path });
      const target = exportPathFor(this.file.path, (candidate) => this.app.vault.getAbstractFileByPath(candidate) !== null);
      await this.app.vault.createBinary(target, output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength) as ArrayBuffer);
      new Notice(`Exported ${target}`);
    } catch (error) {
      new Notice(`Export failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private activeToolButton(): HTMLButtonElement | null {
    return this.root.querySelector<HTMLButtonElement>(`.ink-toolbar [data-tool="${this.state.tool}"]`);
  }



  private renderCanvas(): void {
    const workspace = this.root.createDiv({ cls: "ink-workspace" });
    const rail = workspace.createDiv({ cls: "ink-page-rail", attr: { "aria-label": "Notebook pages" } });
    containHorizontalTouches(rail);
    rail.addEventListener("click", (event) => this.claimFastPagingRailFromSelection(event), true);
    rail.addEventListener("keydown", (event) => this.claimFastPagingRailFromSelection(event), true);
    applyStoredRailWidth(rail);
    this.pageScroller = workspace.createDiv({ cls: "ink-page-scroller" });
    this.loadFeedback = workspace.createDiv({ cls: "ink-notebook-load-feedback", attr: { role: "status", "aria-live": "polite", hidden: "" } });
    const loadCard = this.loadFeedback.createDiv({ cls: "ink-notebook-load-card" });
    loadCard.createDiv({ cls: "ink-notebook-load-spinner", attr: { "aria-hidden": "true" } });
    this.loadFeedbackMessage = loadCard.createDiv({ cls: "ink-notebook-load-message" });
    this.loadFeedbackRetry = loadCard.createEl("button", { text: "Retry", attr: { type: "button" } });
    this.loadFeedbackRetry.hidden = true;
    this.loadFeedbackRetry.addEventListener("click", () => {
      if (this.file) void this.onLoadFile(this.file).catch(() => undefined);
    });
    this.pageExtent = this.pageScroller.createDiv({ cls: "ink-page-extent" });
    this.pageElement = this.pageExtent.createDiv({ cls: "ink-page" });
    this.eraserCursor = this.pageElement.createDiv({ cls: "ink-eraser-cursor", attr: { "aria-hidden": "true" } });
    this.eraserCursor.createSpan({ cls: "ink-eraser-reference-point" });
    const tileHost = this.pageElement.createDiv({ cls: "ink-tile-layer" });
    this.tiles = new TileRenderer(tileHost);
    this.canvas = this.pageElement.createEl("canvas", { cls: "ink-canvas ink-selection-canvas" });
    this.ctx = this.canvas.getContext("2d")!;
    this.canvas.setAttribute("aria-label", "Handwriting canvas");
    this.lassoCanvas = this.pageElement.createEl("canvas", { cls: "ink-canvas ink-lasso-preview-canvas" });
    this.lassoCanvas.setCssStyles({ display: "none" });
    this.lassoCtx = this.lassoCanvas.getContext("2d")!;
    this.confirmedPreviewCanvas = this.pageElement.createEl("canvas", { cls: "ink-canvas ink-confirmed-preview-canvas" });
    this.confirmedPreviewCtx = this.confirmedPreviewCanvas.getContext("2d")!;
    this.previewCanvas = this.pageElement.createEl("canvas", { cls: "ink-canvas ink-preview-canvas" });
    this.previewCtx = this.previewCanvas.getContext("2d")!;
    this.registerDomEvent(this.pageElement, "pointerenter", (event) => this.onPointerEnter(event));
    this.registerDomEvent(this.pageElement, "pointerdown", (event) => this.onPointerDown(event));
    this.registerDomEvent(this.pageElement, "pointermove", (event) => this.onPointerMove(event));
    // Chromium hosts (Obsidian desktop) stream every hardware pen sample as it
    // arrives instead of batching it into the next frame's pointermove. WebKit
    // (iPad) never exposes the event, so the gate keeps iPad behavior unchanged.
    if ("onpointerrawupdate" in window) {
      this.registerDomEvent(this.pageElement, "pointerrawupdate" as keyof HTMLElementEventMap, (event) => this.onPointerRawUpdate(event as InkPointerSample));
    }
    this.registerDomEvent(this.pageElement, "pointerleave", () => {
      this.eraserPointerInside = false;
      this.refreshEraserCursor();
    });
    this.registerDomEvent(this.pageElement, "pointerup", (event) => this.onPointerUp(event));
    this.registerDomEvent(this.pageElement, "pointercancel", (event) => this.onPointerCancel(event));
    this.registerDomEvent(this.pageElement, "lostpointercapture", (event) => this.onLostPointerCapture(event));
    registerDocumentPointerEndEvents(this.pageElement, (cleanup) => this.register(cleanup), (event) => this.onDocumentPointerEnd(event));
    this.registerDomEvent(this.pageScroller, "scroll", () => this.onViewportMotion(), { passive: true });
    this.registerDomEvent(this.pageScroller, "touchstart", (event) => this.onTouchStart(event), { passive: false });
    this.registerDomEvent(this.pageScroller, "touchmove", (event) => this.onTouchMove(event), { passive: false });
    this.registerDomEvent(this.pageScroller, "touchend", (event) => this.onTouchStart(event), { passive: false });
    this.registerDomEvent(this.pageScroller, "touchcancel", (event) => {
      this.finishPinchRender();
      this.onTouchCancel(event);
    }, { passive: false });
    const observer = new ResizeObserver(() => {
      this.positionToolPopovers();
      // The page rail animates its width for 280ms. Resizing the backing
      // canvas on every intermediate width makes the rest of the editor miss
      // frames; the transition settle callback performs one final resize.
      if (this.railRevealTimer !== undefined || this.root.querySelector(".ink-page-rail.is-resizing")) return;
      this.resizeCanvas();
      this.revealInlineEditor();
    });
    observer.observe(this.pageScroller);
    this.register(() => observer.disconnect());
  }

  // The open window swaps models (progressive preview or final replace), so
  // every model-mutating input path is blocked until loading finishes.
  protected openingNotebook(): boolean {
    return this.root?.hasClass("is-notebook-opening") ?? false;
  }

  private showNotebookLoadFeedback(title: string): void {
    this.root?.setAttribute("aria-busy", "true");
    this.root?.classList.add("is-notebook-opening");
    this.loadFeedback.hidden = false;
    this.loadFeedback.classList.remove("is-progressive", "is-error");
    this.loadFeedback.setAttribute("role", "status");
    this.loadFeedback.setAttribute("aria-live", "polite");
    this.loadFeedback.classList.remove("is-error");
    this.loadFeedbackMessage.setText(`Opening ${title}…`);
    this.loadFeedbackRetry.hidden = true;
  }

  private showNotebookLoadError(title: string, error: unknown): void {
    this.root?.setAttribute("aria-busy", "false");
    this.root?.classList.remove("is-notebook-opening", "is-progressive-opening");
    this.loadFeedback.hidden = false;
    this.loadFeedback.classList.remove("is-progressive");
    this.loadFeedback.setAttribute("role", "alert");
    this.loadFeedback.setAttribute("aria-live", "assertive");
    this.loadFeedback.classList.add("is-error");
    const reason = error instanceof Error ? error.message : String(error);
    this.loadFeedbackMessage.setText(`Could not open ${title}: ${reason}`);
    this.loadFeedbackRetry.hidden = false;
  }

  private hideNotebookLoadFeedback(): void {
    if (!this.loadFeedback) return;
    this.loadFeedback.hidden = true;
    this.loadFeedback.classList.remove("is-progressive");
    this.root?.classList.remove("is-notebook-opening", "is-progressive-opening");
    this.root?.setAttribute("aria-busy", "false");
  }

  private renderPageRail(): void {
    let rail = this.root.querySelector<HTMLElement>(".ink-page-rail");
    if (!rail) return;
    const pageIds = new Set(this.notebook.pages.map((page) => page.id));
    this.selectedPageIds.forEach((pageId) => { if (!pageIds.has(pageId)) this.selectedPageIds.delete(pageId); });
    rail.empty();
    const header = rail.createDiv({ cls: "ink-rail-header" });
    header.createDiv({ cls: "ink-rail-heading", text: "Pages" });
    const visiblePages = this.visibleRailPages();
    header.createSpan({ cls: "ink-rail-count", text: this.pageManagement
      ? `${this.selectedPageIds.size} selected` : railFiltersActive(this.railFilters)
        ? `${visiblePages.length} of ${this.notebook.pages.length}`
        : `${this.pageIndex + 1} / ${this.notebook.pages.length}` });
    const filters = rail.createDiv({ cls: "ink-rail-filters", attr: { role: "group", "aria-label": "Page filters" } });
    const inkToggle = this.addIconButton(filters, "pen-line", "Pages with ink only", () => this.setRailFilter("ink", !this.railFilters.ink));
    inkToggle.setAttribute("aria-pressed", String(this.railFilters.ink));
    const taggedToggle = this.addIconButton(filters, "tag", "Tagged pages only", () => this.setRailFilter("tagged", !this.railFilters.tagged));
    taggedToggle.setAttribute("aria-pressed", String(this.railFilters.tagged));
    const actions = rail.createDiv({ cls: "ink-rail-actions", attr: { role: "group", "aria-label": "Current page actions" } });
    if (this.pageManagement) {
      this.addIconButton(actions, "trash-2", "Delete selected pages", () => this.deleteSelectedPages(),
        this.selectedPageIds.size === 0);
      this.addIconButton(actions, "x", "Done managing pages", () => this.setPageManagement(false));
    } else {
      this.addIconButton(actions, "chevron-up", "Move current page up", () => this.moveCurrentPage(-1), this.readingMode || this.pageIndex === 0);
      this.addIconButton(actions, "chevron-down", "Move current page down", () => this.moveCurrentPage(1), this.readingMode || this.pageIndex === this.notebook.pages.length - 1);
      this.addIconButton(actions, "copy", "Duplicate current page", () => this.duplicateCurrentPage(), this.readingMode);
      this.addIconButton(actions, "trash-2", "Delete current page", () => this.deleteCurrentPage(), this.readingMode || this.notebook.pages.length <= 1);
      this.addIconButton(actions, "list-checks", "Manage pages", () => this.setPageManagement(true), this.readingMode);
    }
    const thumbs = rail.createDiv({ cls: "ink-rail-thumbs" });
    visiblePages.forEach((page) => {
      const index = this.notebook.pages.indexOf(page);
      const button = thumbs.createEl("button", { cls: "ink-page-thumb", attr: { type: "button", title: page.title } });
      button.dataset.pageId = page.id;
      if (index === this.pageIndex) button.addClass("is-active");
      if (this.pageManagement && this.selectedPageIds.has(page.id)) button.addClass("is-selected");
      button.setAttribute("aria-label", String(index + 1) + ": " + page.title);
      button.setAttribute("aria-current", String(index === this.pageIndex));
      button.setAttribute("aria-pressed", String(this.pageManagement && this.selectedPageIds.has(page.id)));
      if (this.pageManagement) button.setAttribute("aria-selected", String(this.selectedPageIds.has(page.id)));
      // Paper class stays on the background layer; the canvas above it carries
      // a vector snapshot of the page's ink (transparent where unwritten).
      button.createDiv({ cls: `ink-page-thumb-paper ink-paper-${page.paper}` });
      const canvas = button.createEl("canvas", { cls: "ink-page-thumb-canvas", attr: { "aria-hidden": "true" } });
      button.createSpan({ text: String(index + 1), cls: "ink-page-thumb-number" });
      button.createSpan({ text: page.title, cls: "ink-page-thumb-title" });
      paintThumbBadges(button, page);
      // A plain element with role=button, NOT a nested <button>: buttons
      // cannot nest, and iPad WebKit paints UA form-control sizing onto the
      // inner one, stretching the 20x20 square into a rectangle (the
      // beta.44 geometry pin did not survive real-device WebKit).
      const tagButton = button.createSpan({
        cls: "ink-thumb-tag-button",
        attr: { role: "button", tabindex: "0", "aria-label": `Tag page ${index + 1}`, title: "Tag", "aria-haspopup": "dialog" },
      });
      setIcon(tagButton, "tag");
      // Opening the dialog stays enabled; only its editing controls lock.
      tagButton.addEventListener("click", (event) => {
        event.stopPropagation();
        this.openThumbTagPopover(button);
      });
      tagButton.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.stopPropagation();
        this.openThumbTagPopover(button);
      });
      button.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        this.openThumbTagPopover(button.querySelector<HTMLElement>(":scope > .ink-thumb-tag-button") ?? button);
      });
      button.addEventListener("click", () => this.pageManagement
        ? this.togglePageSelection(page.id, button) : this.explicitNavigateToPage(page.id));
      this.scheduleThumbnail(canvas, page);
    });
    mountRailResizer(rail, { onDragEnd: () => {
      // Keep the current rasters intact while the grip moves; rebuilding the
      // page at each intermediate width clears/re-indexes visible handwriting.
      this.resizeCanvas();
      this.revealInlineEditor();
      this.redrawPageThumbnails();
    } });
    this.scheduleSwipePreviewPaint();
    // Fast paging keeps the current page under the user's eye: center the
    // active thumb instead of the usual nearest-visibility nudge.
    if (this.isFastPagingRailOpen()) this.followWheelPageThumb();
    else {
      const active = rail.querySelector<HTMLElement>(".ink-page-thumb.is-active");
      if (active) this.scrollRailThumb(rail, active);
    }
  }

  /** Notebook pages surviving the active rail filters, in notebook order. */
  private visibleRailPages(): InkPage[] {
    return this.notebook.pages.filter((page) => pageMatchesRailFilters(page, this.railFilters));
  }

  private setRailFilter(key: keyof RailTagFilters, value: boolean): void {
    this.railFilters[key] = value;
    this.renderPageRail();
  }

  /** Resolves a thumb's canvas through its stable page id — positional
   *  indexes break once the filters hide pages from the rail. */
  private railCanvasForPage(pageId: string): HTMLCanvasElement | null {
    let match: HTMLCanvasElement | null = null;
    this.root?.querySelectorAll<HTMLElement>(".ink-page-thumb").forEach((thumb) => {
      if (match || thumb.dataset.pageId !== pageId) return;
      match = thumb.querySelector<HTMLCanvasElement>("canvas");
    });
    return match;
  }

  protected override fastPagingPageLabel(): string | null {
    const count = this.notebook?.pages.length ?? 0;
    if (count <= 0) return null;
    const index = this.fastPagingDestinationIndex() ?? this.pageIndex;
    return `${Math.min(index + 1, count)} / ${count}`;
  }

  /** Opens the tag popover for the page the anchor belongs to. The anchor is
   *  whatever the user actually tapped (the tag control, or the thumbnail
   *  itself on right-click); the page id always resolves from the owning
   *  thumbnail, so both anchors behave identically. */
  private openThumbTagPopover(anchor: HTMLElement): void {
    this.closeTagPopover();
    const thumb = anchor.closest<HTMLElement>(".ink-page-thumb") ?? anchor;
    const pageId = thumb.dataset.pageId;
    if (!pageId) return;
    this.tagPopoverClose = openTagPopover(this.root, anchor, {
      getPage: () => this.pageById(pageId) ?? null,
      isLocked: () => this.readingMode,
      lockReason: () => this.readingMode ? "Reading mode is on" : null,
      onTagsChange: (page, tags) => this.applyRailTags(page, tags),
      onFlagChange: (page, flag) => this.applyRailFlag(page, flag),
    });
  }

  private closeTagPopover(): void {
    this.tagPopoverClose?.();
    this.tagPopoverClose = null;
  }

  /** Applies a popover tag edit: mutate, sync the Worker, record undo. */
  private applyRailTags(page: InkPage, tags: string[]): void {
    if (this.readingMode) return;
    const before = page.tags;
    page.tags = [...tags];
    this.markChanged(page);
    this.queueWorkerOperation({ type: "set-page", pageId: page.id, tags: [...tags],
      pageUpdatedAt: page.updatedAt, notebookUpdatedAt: this.notebook.updatedAt });
    this.pushCommand({
      undo: () => this.setPageTags(page.id, before),
      redo: () => this.setPageTags(page.id, tags),
      rebuild: true,
    });
    this.renderPageRail();
    this.scheduleSave();
  }

  private applyRailFlag(page: InkPage, flag: PageFlag | null): void {
    if (this.readingMode) return;
    const before = page.flag;
    page.flag = flag ?? undefined;
    this.markChanged(page);
    this.queueWorkerOperation({ type: "set-page", pageId: page.id, flag: flag,
      pageUpdatedAt: page.updatedAt, notebookUpdatedAt: this.notebook.updatedAt });
    this.pushCommand({
      undo: () => this.setPageFlag(page.id, before),
      redo: () => this.setPageFlag(page.id, flag ?? undefined),
      rebuild: true,
    });
    this.renderPageRail();
    this.scheduleSave();
  }

  private setPageTags(pageId: string, tags: string[] | undefined): void {
    const page = this.pageById(pageId);
    if (!page) return;
    if (tags?.length) page.tags = [...tags];
    else delete page.tags;
    this.markChanged(page);
    this.queueWorkerOperation({ type: "set-page", pageId, tags: tags ?? [],
      pageUpdatedAt: page.updatedAt, notebookUpdatedAt: this.notebook.updatedAt });
  }

  private setPageFlag(pageId: string, flag: PageFlag | undefined): void {
    const page = this.pageById(pageId);
    if (!page) return;
    page.flag = flag;
    this.markChanged(page);
    this.queueWorkerOperation({ type: "set-page", pageId, flag: flag ?? null,
      pageUpdatedAt: page.updatedAt, notebookUpdatedAt: this.notebook.updatedAt });
  }

  private scheduleSwipePreviewPaint(): void {
    const rail = this.root.querySelector<HTMLElement>(".ink-page-rail");
    if (!rail) return;
    const paint = () => {
      if (!this.viewReady || !rail.isConnected) return;
      if (this.flipSettling) {
        window.setTimeout(paint, SWIPE_PREVIEW_RETRY_MS);
        return;
      }
      for (const index of [this.pageIndex - 1, this.pageIndex + 1]) {
        const page = this.notebook.pages[index];
        // Resolve through the page id: filters can hide a neighbour from the
        // rail, so thumb order no longer matches notebook order.
        const canvas = page ? this.railCanvasForPage(page.id) : null;
        if (!page || !canvas?.isConnected || canvas.dataset.previewReady === "true") continue;
        this.drawPageThumbnail(canvas, page, 120);
      }
    };
    window.setTimeout(paint, SWIPE_PREVIEW_IDLE_DELAY_MS);
  }

  /** Defer thumbnail painting until the browser reports visibility. Avoid a
   *  geometry read per inserted page: it forces layout during rail building. */
  private scheduleThumbnail(canvas: HTMLCanvasElement, page: InkPage): void {
    if (typeof IntersectionObserver !== "function") {
      const isActive = canvas.closest(".ink-page-thumb")?.classList.contains("is-active") ?? false;
      this.drawPageThumbnail(canvas, page, undefined, undefined, isActive);
      return;
    }
    this.pendingThumbs.set(canvas, page);
    this.thumbObserver ??= new IntersectionObserver((entries) => {
      const visible: Array<{ canvas: HTMLCanvasElement; page: InkPage; width: number; height: number }> = [];
      for (const entry of entries) {
        if (!entry.isIntersecting || entry.intersectionRect.width <= 0 || entry.intersectionRect.height <= 0) continue;
        this.thumbObserver?.unobserve(entry.target);
        const thumb = entry.target as HTMLCanvasElement;
        const deferred = this.pendingThumbs.get(thumb);
        if (deferred) {
          this.pendingThumbs.delete(thumb);
          visible.push({ canvas: thumb, page: deferred, width: entry.boundingClientRect.width,
            height: entry.boundingClientRect.height });
        }
      }
      // Read all visible geometry before setting canvas dimensions or paper
      // styles, so a rail with many thumbnails does not alternate layout reads
      // and writes for each page. Only the selected page gets an immediate
      // ink slice; the other visible previews join the shared frame queue.
      const first = visible.find((item) => item.canvas.closest(".ink-page-thumb")?.classList.contains("is-active"))
        ?? visible[0];
      for (const item of visible) this.drawPageThumbnail(item.canvas, item.page, item.width, item.height, item === first);
    });
    this.thumbObserver.observe(canvas);
  }

  /**
   * Paints one page's strokes into its rail thumbnail as a small vector
   * snapshot. Guarded end to end: a failed thumbnail render must never break
   * the rail build or touch the main canvas, so the thumb just stays on its
   * paper background. Skipped while the rail has no width (collapsed): the
   * redraw scheduled by the expand toggle repaints at the real size.
   */
  private drawPageThumbnail(canvas: HTMLCanvasElement, page: InkPage, widthHint?: number, heightHint?: number,
    immediateFirstSlice = true): void {
    try {
      const width = widthHint ?? canvas.clientWidth;
      if (width <= 0) return;
      this.cancelQueuedThumbnailWork(canvas);
      const previousCompletion = this.thumbnailPaintCompletions.get(canvas);
      this.thumbnailPaintCompletions.delete(canvas);
      previousCompletion?.();
      const token = (this.thumbnailPaintTokens.get(canvas) ?? 0) + 1;
      this.thumbnailPaintTokens.set(canvas, token);
      const height = heightHint || canvas.clientHeight || Math.round(width / THUMB_ASPECT);
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
      // Draw as a true miniature of the page: strokes (already normalized to
      // the page box) keep their size relative to the paper, so a 4 px nib is
      // 4/980ths of the thumbnail width, not 4 hair-unfriendly pixels.
      const scale = width / this.pageRuleWidth;
      // The paper ruling lives in the same document space; scale the
      // background cells so the thumbnail shows the page's real line count
      // instead of a sparse re-flow.
      const paper = canvas.closest(".ink-page-thumb")?.querySelector<HTMLElement>(".ink-page-thumb-paper");
      if (paper) paper.style.setProperty("--ink-page-scale", String(scale));
      let paintPass = 0;
      canvas.dataset.previewReady = page.strokes.length === 0 ? "true" : "false";
      paintPageImages(this.imageLibrary, canvas, page, (context) => context.clearRect(0, 0, canvas.width, canvas.height), (context) => {
        this.cancelQueuedThumbnailWork(canvas);
        const previousCompletion = this.thumbnailPaintCompletions.get(canvas);
        this.thumbnailPaintCompletions.delete(canvas);
        previousCompletion?.();
        const activePass = ++paintPass;
        if (page.strokes.length === 0) return;
        return new Promise<void>((resolve) => {
          let strokeIndex = 0;
          let settled = false;
          let completion!: () => void;
          const finish = (complete: boolean) => {
            if (settled) return;
            settled = true;
            if (this.thumbnailPaintCompletions.get(canvas) === completion) this.thumbnailPaintCompletions.delete(canvas);
            this.cancelQueuedThumbnailWork(canvas);
            if (complete && this.thumbnailPaintTokens.get(canvas) === token && paintPass === activePass) {
              canvas.dataset.previewReady = "true";
            }
            resolve();
          };
          const drawUntil = (deadline: number): boolean => {
            if (this.thumbnailPaintTokens.get(canvas) !== token || paintPass !== activePass
              || !canvas.isConnected || width <= 0) {
              finish(false);
              return true;
            }
            if (performance.now() >= deadline) return false;
            context.save();
            try {
              context.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
              while (strokeIndex < page.strokes.length && performance.now() < deadline) {
                drawInkStroke(context, scaledStroke(page.strokes[strokeIndex++], scale), width, height);
              }
            } catch (error) {
              console.warn("Ink Notes could not render a page thumbnail", error);
              finish(true);
              return true;
            } finally {
              context.restore();
            }
            if (strokeIndex < page.strokes.length) return false;
            finish(true);
            return true;
          };
          completion = () => finish(false);
          this.thumbnailPaintCompletions.set(canvas, completion);
          // Paint a small first slice immediately so a visible rail never
          // waits for a later animation frame to show its first handwriting.
          // Remaining work shares the frame budget across all thumbnails.
          if (!immediateFirstSlice || !drawUntil(performance.now() + 1)) this.queueThumbnailWork(canvas, drawUntil);
        });
      });
    } catch (error) {
      console.warn("Ink Notes could not render a page thumbnail", error);
    }
  }

  private cancelQueuedThumbnailWork(canvas: HTMLCanvasElement): void {
    this.thumbnailWork.cancel(canvas);
  }

  private queueThumbnailWork(canvas: HTMLCanvasElement, drawUntil: (deadline: number) => boolean): void {
    this.thumbnailWork.enqueue(canvas, drawUntil, () => this.thumbnailPaintCompletions.get(canvas)?.());
  }

  /** Repaints every thumbnail from the live model (expand settle, drag end).
   *  Thumbs resolve by page id: with filters on, rail order ≠ notebook order. */
  private redrawPageThumbnails(): void {
    const rail = this.root?.querySelector<HTMLElement>(".ink-page-rail");
    if (!rail) return;
    rail.querySelectorAll<HTMLElement>(".ink-page-thumb").forEach((thumb) => {
      const pageId = thumb.dataset.pageId;
      const page = pageId ? this.pageById(pageId) : undefined;
      const canvas = thumb.querySelector<HTMLCanvasElement>("canvas");
      if (page && canvas) this.scheduleThumbnail(canvas, page);
    });
  }

  /** Repaints only the current page's thumbnail after its content changed
   *  (stroke added/removed, undo/redo, external merge) — never per frame.
   *  Pointerup and the tile ink commit both land here a few frames apart;
   *  coalescing them onto one animation frame halves full-page thumbnail
   *  repaints while writing, which redraws every stroke of the page. */
  private refreshCurrentPageThumbnail(): void {
    if (this.thumbnailRefreshFrame !== null) return;
    this.thumbnailRefreshFrame = window.requestAnimationFrame(() => {
      this.thumbnailRefreshFrame = null;
      const canvas = this.railCanvasForPage(this.currentPage().id);
      if (canvas) this.drawPageThumbnail(canvas, this.currentPage());
    });
  }

  /** Resize once after the rail animation; repaint visible thumbnails if it opened. */
  private scheduleRailTransitionSettle(): void {
    if (this.railRevealTimer !== undefined) window.clearTimeout(this.railRevealTimer);
    this.railRevealTimer = window.setTimeout(() => {
      this.railRevealTimer = undefined;
      if (!this.viewReady) return;
      this.resizeCanvas();
      this.revealInlineEditor();
      if (!this.root.hasClass("ink-rail-hidden")) this.redrawPageThumbnails();
    }, RAIL_TRANSITION_MS + 30);
  }

  /** Fast paging borrows a collapsed rail: expand with the same side effects
   *  as the toolbar toggle, remembering to hand it back afterwards. A rail
   *  the user already expanded stays open after the burst. */
  protected onFastPagingRailExpanded(): void {
    if (!this.viewReady || !this.root.hasClass("ink-rail-hidden")) return;
    this.fastPagingRailBorrowed = true;
    this.root.removeClass("ink-rail-hidden");
    this.scheduleRailTransitionSettle();
  }

  protected onFastPagingRailCollapsed(): void {
    if (!this.fastPagingRailBorrowed) return;
    this.fastPagingRailBorrowed = false;
    this.root.addClass("ink-rail-hidden");
    this.thumbnailWork.cancelAll();
    this.scheduleRailTransitionSettle();
  }

  private renderPage(): void {
    if (!this.viewReady || this.notebook.pages.length === 0) return;
    const page = this.currentPage();
    if (this.pendingInkPageId && this.pendingInkPageId !== page.id) this.discardPendingInkPreview();
    this.updatePageStatus();
    this.pageElement.className = `ink-page ink-paper-${page.paper}`;
    this.pageElement.style.aspectRatio = `${this.notebook.pageWidth} / ${this.notebook.pageHeight}`;
    this.resizeCanvas();
    this.root.querySelectorAll<HTMLElement>(".ink-tool-button").forEach((el) => {
      const active = el.getAttribute("data-tool") === this.state.tool;
      el.toggleClass("is-active", active);
      el.setAttribute("aria-pressed", String(active));
    });
  }

  private updatePageStatus(): void {
    const status = this.root?.querySelector<HTMLElement>(".ink-page-status");
    if (status) status.textContent = (this.pageIndex + 1) + " / " + this.notebook.pages.length;
  }

  private resizeCanvas(): void {
    if (!this.canvas || !this.pageElement) return;
    if (this.pinchRenderZoom !== undefined) return;
    this.layoutPage();
    const rect = this.pageElement.getBoundingClientRect();
    this.canvasLogicalWidth = Math.max(1, Math.round(this.pageBaseWidth * 64) / 64);
    this.canvasLogicalHeight = Math.max(1, Math.round(this.pageBaseHeight * 64) / 64);
    this.refreshEraserCursor();
    this.tiles!.setDisplayScale(this.zoom);
    this.tiles!.setPage(this.currentPage(), this.canvasLogicalWidth, this.canvasLogicalHeight, this.tileExclusion());
    this.updateViewport(true);
  }

  private updateViewport(refine: boolean): void {
    const page = this.pageElement.getBoundingClientRect();
    const screen = this.pageScroller.getBoundingClientRect();
    const x = Math.max(0, (screen.left - page.left) / this.zoom);
    const y = Math.max(0, (screen.top - page.top) / this.zoom);
    this.viewport = { x, y,
      width: Math.max(1, Math.min(this.canvasLogicalWidth - x, (screen.right - page.left) / this.zoom - x)),
      height: Math.max(1, Math.min(this.canvasLogicalHeight - y, (screen.bottom - page.top) / this.zoom - y)) };
    this.tiles!.update(this.viewport, this.renderDensityTarget(this.pinchRenderZoom ?? this.zoom), refine);
    if (this.pinchRenderZoom === undefined && (refine || this.hasInkPreview()
      || this.selectedStrokeIds.size > 0 || this.lassoPath.length > 0)) {
      this.resizeOverlay(this.canvas, this.ctx);
      this.ctx.clearRect(this.viewport.x, this.viewport.y, this.viewport.width, this.viewport.height);
      this.drawSelection(this.canvasLogicalWidth, this.canvasLogicalHeight);
      if (this.hasInkPreview()) { this.resizePreview(); this.drawPreview(); }
    }
    if (refine) this.tiles!.prewarm(this.notebook.pages.filter((_, index) => Math.abs(index - this.pageIndex) === 1));
  }




  private onViewportMotion(): void {
    this.noteRenderActivity();
    this.updateViewport(false);
    if (this.pinchRenderZoom !== undefined) return;
    if (this.zoomRenderTimer !== undefined) window.clearTimeout(this.zoomRenderTimer);
    this.zoomRenderTimer = window.setTimeout(() => {
      this.zoomRenderTimer = undefined;
      this.updateViewport(true);
    }, 100);
  }

  protected onRenderResize(): void {
    this.resizeCanvas();
  }


  protected resizeOverlay(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, maxPixels = OVERLAY_RESIZE_BUDGET): boolean {
    const { x, y, width, height } = this.viewport;
    const resolution = canvasResolution(width, height, window.devicePixelRatio || 1, this.zoom, maxPixels);
    const left = x * this.zoom + "px", top = y * this.zoom + "px";
    const displayWidth = width * this.zoom + "px", displayHeight = height * this.zoom + "px";
    const changed = canvas.width !== resolution.width || canvas.height !== resolution.height
      || canvas.style.left !== left || canvas.style.top !== top
      || canvas.style.width !== displayWidth || canvas.style.height !== displayHeight;
    if (canvas.width !== resolution.width) canvas.width = resolution.width;
    if (canvas.height !== resolution.height) canvas.height = resolution.height;
    canvas.style.left = left; canvas.style.top = top;
    canvas.style.width = displayWidth; canvas.style.height = displayHeight;
    canvas.setCssStyles({ right: "auto", bottom: "auto" });
    ctx.setTransform(resolution.width / width, 0, 0, resolution.height / height, -x * (resolution.width / width), -y * (resolution.height / height));
    return changed;
  }






  // ------------------------------------------------------ writing-layer seams

  protected currentNotebook(): InkNotebook { return this.notebook; }
  protected currentPage(): InkPage { return this.notebook.pages[this.pageIndex]; }
  protected inputRect(): DOMRect { return this.pageElement.getBoundingClientRect(); }
  protected inputHost(): HTMLElement { return this.pageElement; }
  protected inputLocked(): boolean { return this.readingMode || this.flipSettling; }
  protected onReadingModeChanged(): void {
    this.destroySwipeStage();
    this.touchGesture = null;
    if (this.readingMode) {
      this.pageManagement = false;
      this.selectedPageIds.clear();
      if (this.root) this.renderPageRail();
    }
  }
  protected pagePixelSize(): { width: number; height: number } {
    return { width: this.notebook.pageWidth, height: this.notebook.pageHeight };
  }
  protected onModelMutated(): void {
    this.dirtyRevision += 1;
  }
  protected onInputStarting(): void {
    this.finishPinchRender();
    this.pageNavigationGeneration += 1;
  }
  protected afterInputFullySettled(): void {
    // Runs at pointerup and again after the tile ink commit, so the current
    // page's thumbnail tracks both the raw and the finalized stroke.
    this.refreshCurrentPageThumbnail();
    if (this.externalRefreshPending && this.pendingInkStrokes.length === 0) {
      this.externalRefreshPending = false;
      void this.reloadFromDisk().catch((error) => new Notice(`Ink Notes could not reload: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
  protected onRenderSettledFullQuality(): void {
    // A page-flip animation uses the shared swipe presentation and a paused
    // pinch keeps its raster density latched; refining either mid-gesture
    // would fight the frozen presentation. Retry on a short local timer that
    // does not count as fresh user activity.
    if (this.flipSettling || this.pinchRenderZoom !== undefined) {
      globalThis.setTimeout(() => { if (this.viewReady) this.onRenderSettledFullQuality(); }, 200);
      return;
    }
    // Only cells without an exact-density raster get jobs, so a stationary
    // pass after motion re-renders just the cheap-tier tiles it produced.
    this.updateViewport(true);
  }
  protected afterCommand(command: EditCommand): void {
    super.afterCommand(command);
    // Rebuild commands already re-rendered the rail through renderAll();
    // the cheap stroke-level undo/redo path only redraws the canvas.
    if (!command.rebuild) this.refreshCurrentPageThumbnail();
  }
  protected diagnosticsCaptureRawPoints(): boolean { return this.devPanel !== null; }
  protected performScheduledSave(): void { void this.save(); }
  protected toolbarRoot(): HTMLElement { return this.root; }
  protected inputScroller(): HTMLElement { return this.pageScroller; }
  protected onZoomLockChanged(): void { this.finishPinchRender(); this.updateZoomControls(); }

  protected desktopNavigate(destination: "previous" | "next" | "first" | "last"): void {
    if (destination === "previous" || destination === "next") {
      if (this.queuePageSwipeDelta(destination === "next" ? 1 : -1)) return;
    }
    const index = destination === "first" ? 0 : destination === "last" ? this.notebook.pages.length - 1
      : this.pageIndex + (destination === "next" ? 1 : -1);
    if (this.queuePageSwipeTarget(index)) return;
    const page = this.notebook.pages[index];
    if (page) void this.navigateToPage(page.id);
  }
  protected desktopZoom(factor: number, target?: { x: number; y: number }): void {
    if (this.zoomLocked) return;
    this.noteRenderActivity();
    if (this.pinchRenderZoom === undefined) {
      this.pinchRenderZoom = this.zoom;
      if (this.zoomRenderTimer !== undefined) window.clearTimeout(this.zoomRenderTimer);
      this.zoomRenderTimer = undefined;
      this.tiles?.beginInput?.();
    }
    this.setZoom(this.zoom * factor, target);
    if (this.desktopZoomTimer !== undefined) globalThis.clearTimeout(this.desktopZoomTimer);
    this.desktopZoomTimer = globalThis.setTimeout(() => {
      this.desktopZoomTimer = undefined;
      this.finishPinchRender();
    }, 180);
  }
  protected desktopResetZoom(): void {
    if (this.zoomLocked) return;
    this.desktopZoom(1 / this.zoom);
  }
  protected onTouchStart(event: TouchEvent): void {
    // Commit before the base handler captures the next gesture's page anchor.
    this.finishPinchRender();
    super.onTouchStart(event);
  }

  private finishPinchRender(): void {
    if (this.desktopZoomTimer !== undefined) globalThis.clearTimeout(this.desktopZoomTimer);
    this.desktopZoomTimer = undefined;
    if (this.pinchRenderZoom === undefined) return;
    this.pinchRenderZoom = undefined;
    this.resizeCanvas();
    // The burst's start edge latched the tiles with beginInput(), but unlike a
    // pen gesture nothing resumes them here, so the latch would hold until the
    // next pen-up and pace every undo/redo or deferred ink commit one tile per
    // frame. Resume after the resize so dropped-refine work rebuilds against
    // the final density and viewport.
    this.tiles?.resumeInkCommit?.();
  }

  protected applyGestureZoom(value: number, focus: { x: number; y: number }, anchor: { x: number; y: number }): void {
    if (this.zoomLocked) return;
    if (Number.isFinite(value) && value !== this.zoom && this.pinchRenderZoom === undefined) {
      this.pinchRenderZoom = this.zoom;
      if (this.zoomRenderTimer !== undefined) window.clearTimeout(this.zoomRenderTimer);
      this.zoomRenderTimer = undefined;
      this.tiles?.beginInput?.();
    }
    this.setZoom(value, focus, anchor);
  }

  private swipeStage: HTMLElement | null = null;
  private swipeLayer: HTMLElement | null = null;

  protected swipeDrag(offset: number): void {
    const extent = this.pageExtent;
    if (!extent || this.flipSettling) return;
    this.ensureSwipeStage(offset);
    this.updatePageInsertPreview(this.swipeStage, offset);
    const pitch = this.swipePitch();
    offset = this.swipeStage ? Math.max(-pitch, Math.min(pitch, offset)) : offset / (1 + Math.abs(offset) / 80);
    this.swipeDragOffset = offset;
    extent.setCssStyles({ transition: "none" });
    extent.style.transform = `translateX(${offset}px)`;
    if (this.swipeStage) {
      this.swipeStage.setCssStyles({ transition: "none" });
      this.swipeStage.style.transform = `translateX(${offset}px)`;
    }
  }

  /** Slides a cheap vector snapshot of the neighbouring page in beside the
   *  current one while dragging (tiles stay on the live page). */
  private ensureSwipeStage(offset: number): void {
    const extent = this.pageExtent;
    if (!extent) return;
    const side = offset > 0 ? -1 : 1;
    const neighborIndex = this.pageIndex + side;
    const page = this.pageElement;
    if (this.swipeStage) {
      if (Number(this.swipeStage.dataset.neighbor) === neighborIndex) return;
      this.destroySwipeStage();
    }
    this.clipSwipePageToViewport(page, this.pageScroller);
    const insert = neighborIndex < 0 || neighborIndex >= this.notebook.pages.length;
    if (insert && this.readingMode) return;
    const neighbor = insert ? null : this.notebook.pages[neighborIndex];
    const pitch = this.swipePitch();
    // Clip previews separately: offscreen pages must not enlarge scrollWidth.
    this.swipeLayer = this.pageScroller.createDiv({ cls: "ink-swipe-layer" });
    this.swipeLayer.setCssStyles({ left: `${this.pageScroller.scrollLeft}px`, top: `${this.pageScroller.scrollTop}px`,
      width: `${this.pageScroller.clientWidth}px`, height: `${this.pageScroller.clientHeight}px`, right: "auto", bottom: "auto" });
    const stage = this.swipeLayer.createDiv({ cls: `ink-page ink-paper-${neighbor?.paper ?? "blank"} ink-swipe-stage` });
    const previewZoom = this.zoomLocked ? this.zoom : 1;
    const targetLeft = extent.offsetLeft + page.offsetLeft;
    const targetTop = extent.offsetTop + page.offsetTop;
    const width = this.pageBaseWidth * previewZoom;
    const height = this.pageBaseHeight * previewZoom;
    stage.dataset.neighbor = String(neighborIndex);
    stage.setCssStyles({
      position: "absolute", margin: "0", overflow: "hidden",
      left: `${targetLeft + side * pitch}px`,
      top: `${targetTop}px`,
      width: `${width}px`,
      height: `${height}px`,
      transform: "translateX(0px)",
    });
    this.clipSwipeStageToDestination(stage, targetLeft, targetTop, width, height,
      this.pageScroller.clientWidth, this.pageScroller.clientHeight);
    stage.style.setProperty("--ink-page-scale", String(width / this.pageRuleWidth));
    this.swipeStage = stage;
    if (insert) { this.showPageInsertPreview(stage, side); return; }
    const canvas = stage.createEl("canvas", { cls: "ink-swipe-canvas" });
    // The swipe preview follows the adaptive tier: paging at speed only
    // needs the 1:1 legibility floor for the neighboring page raster.
    const resolution = canvasResolution(this.canvasLogicalWidth, this.canvasLogicalHeight, this.renderDensityTarget(previewZoom), 1, SWIPE_PREVIEW_RESIZE_BUDGET);
    canvas.width = resolution.width;
    canvas.height = resolution.height;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.setTransform(canvas.width / this.canvasLogicalWidth, 0, 0, canvas.height / this.canvasLogicalHeight, 0, 0);
      const width = this.canvasLogicalWidth, height = this.canvasLogicalHeight;
      const preview = { page: neighbor!, width, height, viewport: this.viewport,
        density: (window.devicePixelRatio || 1) * previewZoom };
      const paint = (drawInk: boolean) => paintPageImages(this.imageLibrary, canvas,
        neighbor!, (context) => context.clearRect(0, 0, canvas.width, canvas.height), (context) => {
          context.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
          if (drawInk) this.tiles?.drawCachedPreview(preview, context);
          context.setTransform(1, 0, 0, 1, 0, 0);
        });
      if (this.tiles?.hasCachedPreview(preview)) paint(true);
      else {
        // Keep images and stickies visible while tiles finish off-thread; a
        // cold neighbor must never rasterize every stroke inside the gesture.
        paint(false);
        const paintWhenReady = () => {
          if (!stage.isConnected || !this.tiles) return;
          if (this.tiles.hasCachedPreview(preview)) paint(true);
          else requestAnimationFrame(paintWhenReady);
        };
        requestAnimationFrame(paintWhenReady);
      }
    }
    this.swipeStage = stage;
  }

  /** Last drag offset; settle animations continue from it. */
  private swipeDragOffset = 0;

  private swipePitch(): number {
    const currentLeft = this.pageExtent.offsetLeft + this.pageElement.offsetLeft;
    return Math.max(16, this.pageScroller.clientWidth + 16 - currentLeft);
  }

  private animateQueuedPageSwipe(direction: number): Promise<void> {
    const extent = this.pageExtent;
    if (!extent) return Promise.resolve();
    this.ensureSwipeStage(-direction * 24);
    const stage = this.swipeStage;
    return new Promise((resolve) => this.animatePageSwipe(stage ? [extent, stage] : [extent], 0,
      -direction * this.swipePitch(), () => {
        this.cancelPageSwipeAnimations();
        extent.setCssStyles({ transform: "", visibility: stage ? "hidden" : "" });
        resolve();
      }, QUEUED_PAGE_SWIPE_DURATION_MS));
  }

  private revealQueuedPage(): void {
    this.swipeLayer?.remove();
    this.swipeStage?.remove();
    this.swipeLayer = this.swipeStage = null;
    if (this.pageElement?.style) this.pageElement.style.clipPath = "";
    this.pageExtent?.setCssStyles({ transform: "", visibility: "" });
    this.swipeDragOffset = 0;
  }

  protected swipeSettle(delta: number, travel = 0, scrollEdge?: "top" | "bottom"): void {
    // Guard every settle path, including cancellation and a second touchend.
    if (this.flipSettling) return;
    const extent = this.pageExtent;
    if (!extent) { this.destroySwipeStage(); return; }
    const stage = this.swipeStage;
    const side = stage ? Number(stage.dataset.neighbor) - this.pageIndex : 0;
    const insert = !!stage?.dataset.insert;
    const create = insert && !this.readingMode && Math.sign(travel) === -side && Math.abs(travel) >= this.pageInsertThreshold();
    const flip = create || (!insert && delta !== 0 && side === delta);
    const from = this.swipeDragOffset;
    const to = flip ? -side * this.swipePitch() : 0;
    const isCurrent = this.beginPageSwipe(this.pageIndex + (flip ? delta : 0), this.notebook.pages.length, scrollEdge);
    this.flipSettling = true;
    this.animatePageSwipe(stage ? [extent, stage] : [extent], from, to, () => {
      if (!isCurrent()) return;
      // Reset geometry before rendering, while the incoming snapshot covers it.
      this.cancelPageSwipeAnimations();
      extent.setCssStyles({ transform: "" });
      if (create) {
        this.addPage(side < 0 ? 0 : this.notebook.pages.length);
        this.destroySwipeStage();
        this.resumePageSwipeDrag();
        return;
      }
      if (flip && stage) extent.setCssStyles({ visibility: "hidden" });
      void this.navigatePageSwipe((index) => {
        const page = this.notebook.pages[index];
        return page ? this.navigateToPage(page.id) : Promise.resolve();
      }, () => this.pageIndex, isCurrent, (direction) => this.animateQueuedPageSwipe(direction),
      () => this.revealQueuedPage(), flip).finally(() => {
        if (isCurrent()) {
          this.destroySwipeStage();
          this.resumePageSwipeDrag();
        }
      });
    });
  }

  protected discardSwipePresentation(): void { this.destroySwipeStage(); }

  private destroySwipeStage(): void {
    this.clearPageSwipeTarget();
    this.cancelPageSwipeAnimations();
    this.swipeLayer?.remove();
    this.swipeStage?.remove();
    this.swipeLayer = this.swipeStage = null;
    if (this.pageElement?.style) this.pageElement.style.clipPath = "";
    if (this.pageExtent) {
      this.pageExtent.setCssStyles({ transform: "", visibility: "" });
    }
    this.swipeDragOffset = 0;
    this.flipSettling = false;
  }
  protected settingsOpen(): boolean {
    if (this.state.tool === "pointer" || this.state.tool === "shape") return false;
    if (this.state.tool === "lasso") return this.lassoSettingsPopover !== null;
    return this.state.tool === "eraser" ? this.eraserPopover !== null : this.brushPopover?.isOpen ?? false;
  }
  protected toggleToolSettings(anchor: HTMLElement): void {
    if (this.state.tool === "shape") { this.showShapeMenu(anchor); return; }
    if (this.state.tool === "lasso") { this.toggleLassoSettings(anchor); return; }
    if (this.state.tool === "eraser") { this.toggleEraserPopover(anchor); return; }
    this.ensureBrushSettingsPopover();
    if (!this.brushPopover) return;
    if (this.brushPopover?.isOpen) this.brushPopover.close();
    else this.brushPopover?.open();
  }
  protected reopenToolSettings(): void {
    if (this.state.tool === "lasso") { if (!this.lassoSettingsPopover) this.toggleLassoSettings(this.activeSettingsAnchor()); return; }
    if (this.state.tool === "eraser") {
      if (!this.eraserPopover) this.toggleEraserPopover(this.activeToolButton());
      return;
    }
    this.ensureBrushSettingsPopover();
    this.brushPopover?.open();
    this.brushPopover?.position();
  }

  private receiveMergedNotebook(notebook: InkNotebook, alreadyMerged = false): void {
    this.pendingMergedNotebook = this.pendingMergedNotebook
      ? mergeNotebooks(this.pendingMergedNotebook, notebook)
      : notebook;
    this.pendingMergedNotebookIsFinal ||= alreadyMerged;
    // Reads and saves can finish after the next pointerdown. Apply only between strokes.
    if (this.activePointerId === null && this.pendingInkStrokes.length === 0) this.applyPendingMergedNotebook();
  }

  protected applyPendingMergedNotebook(): void {
    if (!this.pendingMergedNotebook || this.activePointerId !== null || this.pendingInkStrokes.length > 0) return;
    const pageId = this.currentPage().id;
    const previousPageIndex = this.pageIndex;
    const merged = this.pendingMergedNotebookIsFinal
      ? this.pendingMergedNotebook
      : mergeNotebooks(this.pendingMergedNotebook, this.notebook);
    this.pendingMergedNotebook = null;
    this.pendingMergedNotebookIsFinal = false;
    const changes = reconcileNotebook(this.notebook, merged, pageId, previousPageIndex);
    for (const { stroke, previousUpdatedAt } of changes.metadataOnlyChanges) this.tiles?.acknowledgeStrokeMetadata(stroke, previousUpdatedAt);
    this.pageIndex = changes.pageIndex;

    // A save result usually differs only in merge metadata. Keep the current
    // page and TileRenderer state alive instead of rebuilding the whole view.
    if (changes.pageRailChanged) this.renderPageRail();
    if (changes.currentPageChanged || changes.currentPaperChanged || changes.dimensionsChanged) {
      this.renderPage();
    } else {
      if (changes.pageRailChanged) this.updatePageStatus();
      if (changes.currentInkChanged) {
        this.drawStrokes(this.currentPage().strokes);
        this.refreshCurrentPageThumbnail();
      }
    }
  }

  // ------------------------------------------------------------ dev panel

  /** Developer diagnostics overlay: live capture telemetry plus per-stroke
   *  records, exportable as JSON. Read-only; never mutates ink state. */
  toggleDevPanel(): void {
    if (this.devPanel) { this.closeDevPanel(); return; }
    const panel = this.root.createDiv({ cls: "ink-dev-panel" });
    const actions = panel.createDiv({ cls: "ink-dev-panel-actions" });
    const exportButton = actions.createEl("button", { text: "Export JSON", attr: { type: "button" } });
    exportButton.addEventListener("click", () => this.exportDiagnosticsJson(false));
    const copyButton = actions.createEl("button", { text: "Copy JSON", attr: { type: "button" } });
    copyButton.addEventListener("click", () => this.exportDiagnosticsJson(true));
    panel.createDiv({ cls: "ink-dev-panel-output" });
    this.devPanel = panel;
    this.devPanelRefreshTimer = window.setInterval(() => this.refreshDevPanel(), 250);
    this.refreshDevPanel();
  }

  private closeDevPanel(): void {
    if (this.devPanelRefreshTimer !== undefined) {
      window.clearInterval(this.devPanelRefreshTimer);
      this.devPanelRefreshTimer = undefined;
    }
    this.devPanel?.remove();
    this.devPanel = null;
  }

  private devVersion(): string {
    const plugins = (this.app as unknown as { plugins?: { getPlugin?(id: string): { manifest?: { version?: string } } } }).plugins;
    return plugins?.getPlugin?.("ink-notes")?.manifest?.version ?? "unknown";
  }

  private hasPointerApi(name: string): boolean {
    return typeof PointerEvent !== "undefined" && typeof (PointerEvent.prototype as unknown as Record<string, unknown>)[name] === "function";
  }

  private refreshDevPanel(): void {
    const output = this.devPanel?.querySelector<HTMLElement>(".ink-dev-panel-output");
    if (!output) return;
    const rate = intervalStats(this.penSampleIntervals);
    const lines: string[] = [];
    lines.push(`Ink Notes dev — build ${this.devVersion()}`);
    lines.push(`ENV pointer=${this.devLastPointerType ?? "-"} coalesced=${this.hasPointerApi("getCoalescedEvents") ? "yes" : "no"} rawupdate=${"onpointerrawupdate" in window ? "yes" : "no"} predicted=${this.hasPointerApi("getPredictedEvents") ? "yes" : "no"} touch=${navigator.maxTouchPoints ?? 0} dpr=${(window.devicePixelRatio || 1).toFixed(2)} zoom=${this.zoom.toFixed(2)} pinch=${this.pinchRenderZoom?.toFixed(2) ?? "-"} tier=${this.currentRenderTier()} tileDensity=${this.tiles?.currentDensity?.toFixed(2) ?? "-"} tileScale=${this.tiles?.currentDisplayScale?.toFixed(2) ?? "-"}`);
    lines.push(`INPUT events=${this.devPointerEvents} rawupdates=${this.devRawUpdates} coalescedPts=${this.devCoalescedSamples} samplesFed=${this.devSamplesFed} predicted=${this.devPredictedSamples}`);
    lines.push(`RATE n=${rate.count}${rate.min !== null ? ` min=${rate.min.toFixed(1)}ms median=${rate.median?.toFixed(1)}ms mean=${rate.mean?.toFixed(1)}ms max=${rate.max?.toFixed(1)}ms` : ""}${rate.mean !== null && rate.mean > 0 ? ` (~${(1000 / rate.mean).toFixed(0)} Hz)` : ""}`);
    lines.push(`SPARSE threshold=${SPARSE_SAMPLE_INTERVAL_MS}ms flagged=${this.penInputSparse() ? "YES" : "no"}`);
    lines.push(`MODE tool=${this.state.tool} smooth=${this.state.pen.smooth ?? 0} (${(this.state.pen.smooth ?? 0) === 0 ? "Direct" : "modeler strength"})`);
    const current = this.currentStrokeRecord;
    if (current) {
      lines.push(`ACTIVE #${current.index} engaged=${current.engaged ? current.reason : "no"} raw=${current.rawSamples} stored=${this.activeStroke?.points.length ?? 0} fallback=${current.fallback ? "YES" : "no"}`);
    }
    if (this.strokeRecords.length > 0) lines.push("STROKES (most recent last):");
    for (const record of this.strokeRecords) {
      const intervals = record.intervals.median !== null ? ` median=${record.intervals.median.toFixed(1)}ms` : "";
      const lift = record.liftDistancePx !== null ? ` liftΔ=${record.liftDistancePx.toFixed(2)}px` : "";
      lines.push(`#${record.index} ${record.engaged ? record.reason : "direct"} raw=${record.rawSamples} stored=${record.pointsStored} ${record.durationMs ?? "-"}ms fallback=${record.fallback ? "YES" : "no"}${intervals}${lift}${record.smooth > 0 ? ` smooth=${record.smooth}` : ""}`);
    }
    output.setText(lines.join("\n"));
  }

  exportDiagnosticsJson(toClipboard: boolean): void {
    const environment = {
      version: this.devVersion(),
      lastPointerType: this.devLastPointerType,
      coalescedApi: this.hasPointerApi("getCoalescedEvents"),
      rawUpdateApi: "onpointerrawupdate" in window,
      predictedApi: this.hasPointerApi("getPredictedEvents"),
      maxTouchPoints: navigator.maxTouchPoints ?? 0,
      devicePixelRatio: window.devicePixelRatio || 1,
      zoom: this.zoom,
      pinchRenderZoom: this.pinchRenderZoom ?? null,
      tileDensity: this.tiles?.currentDensity ?? null,
      tileDisplayScale: this.tiles?.currentDisplayScale ?? null,
    };
    const report = {
      format: "ink-notes-diagnostics",
      version: environment.version,
      generatedAt: new Date().toISOString(),
      environment,
      counters: {
        pointerEvents: this.devPointerEvents,
        rawUpdates: this.devRawUpdates,
        coalescedSamples: this.devCoalescedSamples,
        samplesFed: this.devSamplesFed,
      },
      sampleIntervals: intervalStats(this.penSampleIntervals),
      sampleIntervalsRaw: [...this.penSampleIntervals],
      sparse: { thresholdMs: SPARSE_SAMPLE_INTERVAL_MS, flagged: this.penInputSparse() },
      mode: { tool: this.state.tool, smooth: this.state.pen.smooth ?? 0 },
      strokes: this.strokeRecords,
    };
    const text = JSON.stringify(report, null, 2);
    if (toClipboard) {
      void navigator.clipboard.writeText(text)
        .then(() => new Notice("Ink diagnostics copied to the clipboard."))
        .catch((error) => new Notice(`Ink Notes could not copy diagnostics: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const blob = new Blob([text], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `ink-diagnostics-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    new Notice(`Exported ${report.strokes.length} stroke records.`);
  }

  // ------------------------------------------------------------ page tools

  private addPage(index = this.notebook.pages.length): void {
    if (this.readingMode) return;
    this.destroySwipeStage();
    this.pageNavigationGeneration += 1;
    this.finishPointerInput(false);
    const beforePageId = this.currentPage().id;
    const now = Date.now();
    index = Math.max(0, Math.min(index, this.notebook.pages.length));
    const page: InkPage = { id: newId("page"), title: `Page ${this.notebook.pages.length + 1}`, paper: "blank", strokes: [], deletedStrokeIds: [], createdAt: now, updatedAt: now };
    this.notebook.pages.splice(index, 0, page);
    this.pageIndex = index;
    this.resetPageView();
    this.finishPageOrderChange(now, { type: "page-operation", action: "add", page: clonePage(page),
      pageOrder: this.notebook.pages.map((candidate) => candidate.id), pageOrderUpdatedAt: now, notebookUpdatedAt: now });
    this.pushCommand(this.pageAdditionCommand(page, index, beforePageId));
    this.renderPageRail();
    this.renderPage();
    this.scheduleSave();
  }

  /** An explicit jump (thumbnail click, reveal) must override wheel targets
   *  queued but not yet started: without the discard the settle drain walks
   *  the jump back through every stale queued page, landing the user on a
   *  page they did not choose. Same precedence a direct-manipulation swipe
   *  already gets. queuePageSwipeTarget clamps the index; outside the
   *  settle window both hooks no-op, so this is a plain navigateToPage. */
  private explicitNavigateToPage(pageId: string): Promise<void> {
    if (this.flipSettling) {
      this.discardQueuedPageSwipeSteps();
      const index = this.notebook.pages.findIndex((page) => page.id === pageId);
      if (index >= 0) this.queuePageSwipeTarget(index);
    }
    return this.navigateToPage(pageId);
  }

  private navigateToPage(pageId: string): Promise<void> {
    if (this.currentPage().id === pageId || !this.pageById(pageId)) return Promise.resolve();
    this.finishPointerInput(false);
    this.clearSaveTimers();
    const navigationGeneration = ++this.pageNavigationGeneration;
    const file = this.file;
    const showDestination = (): void => {
      if (navigationGeneration !== this.pageNavigationGeneration || !this.viewReady || file !== this.file) return;
      const index = this.notebook.pages.findIndex((page) => page.id === pageId);
      if (index < 0) return;
      this.pageIndex = index;
      this.resetPageView();
      this.renderPageRail();
      this.renderPage();
      // TileRenderer requests are ordered behind the session's operation tail,
      // so direct navigation can show the destination while the Worker catches up.
      if (this.flipSettling) this.tiles?.previewInteractiveCells(
        cellKeys(this.viewport, this.canvasLogicalWidth, this.canvasLogicalHeight), this.viewport, (window.devicePixelRatio || 1) * this.zoom);
    };

    if (file && (this.dirtyRevision > this.savedRevision || this.activeSave)) {
      // The live model already contains the finalized page. Storage latency
      // must not hold the page-turn handoff; worker tile requests remain
      // ordered behind pending operations by the session itself.
      void this.save(file);
    }
    // A page switch reads the authoritative UI model immediately. TileWorker
    // requests await the operation queue before rendering, so a separate
    // barrier here only delays the visible handoff.
    showDestination();
    return Promise.resolve();
  }

  private openPageMenu(event: MouseEvent): void {
    if (this.readingMode) return;
    const menu = this.beginPageOptionsMenu(event);
    if (!menu) return;
    for (const paper of ["blank", "ruled", "grid", "dot"] as PaperStyle[]) menu.addItem((item) => item.setTitle(`Paper: ${paper}`).setChecked(this.currentPage().paper === paper).onClick(() => {
      const page = this.currentPage();
      const before = page.paper;
      page.paper = paper;
      this.markChanged(page);
      this.queueWorkerOperation({ type: "set-page", pageId: page.id, paper,
        pageUpdatedAt: page.updatedAt, notebookUpdatedAt: this.notebook.updatedAt });
      this.pushCommand({
        undo: () => this.setPagePaper(page.id, before),
        redo: () => this.setPagePaper(page.id, paper),
        rebuild: true,
      });
      this.renderPageRail(); this.renderPage(); this.scheduleSave();
    }));
    menu.addSeparator();
    menu.addItem((item) => item.setTitle("Rename page").onClick(() => this.renamePage()));
    menu.addItem((item) => item.setTitle("Duplicate page").onClick(() => this.duplicateCurrentPage()));
    menu.addItem((item) => item.setTitle("Move page up").setDisabled(this.pageIndex === 0).onClick(() => this.moveCurrentPage(-1)));
    menu.addItem((item) => item.setTitle("Move page down").setDisabled(this.pageIndex === this.notebook.pages.length - 1).onClick(() => this.moveCurrentPage(1)));
    menu.addItem((item) => item.setTitle("Delete page").setDisabled(this.notebook.pages.length <= 1).onClick(() => this.deleteCurrentPage()));
    menu.addSeparator();
    menu.addItem((item) => item.setTitle("Copy page embed syntax").onClick(() => void this.copyCurrentPageEmbed()));
    menu.addItem((item) => item.setTitle("Zoom out").setDisabled(this.zoomLocked || this.zoom <= MIN_PAGE_ZOOM).onClick(() => this.setZoom(this.zoom - 0.1)));
    menu.addItem((item) => item.setTitle("Reset zoom").setDisabled(this.zoomLocked || this.zoom === 1).onClick(() => this.setZoom(1)));
    menu.addItem((item) => item.setTitle("Zoom in").setDisabled(this.zoomLocked || this.zoom >= 3).onClick(() => this.setZoom(this.zoom + 0.1)));
    menu.showAtMouseEvent(event);
  }

  private renamePage(): void {
    if (this.readingMode) return;
    const title = window.prompt("Page title", this.currentPage().title)?.trim();
    if (!title) return;
    const page = this.currentPage();
    const before = page.title;
    page.title = title;
    this.markChanged(page);
    this.queueWorkerOperation({ type: "set-page", pageId: page.id, title,
      pageUpdatedAt: page.updatedAt, notebookUpdatedAt: this.notebook.updatedAt });
    this.pushCommand({
      undo: () => this.setPageTitle(page.id, before),
      redo: () => this.setPageTitle(page.id, title),
      rebuild: true,
    });
    this.renderPageRail();
    this.renderPage();
    this.scheduleSave();
  }

  private duplicateCurrentPage(): void {
    if (this.readingMode) return;
    this.finishPointerInput(false);
    const beforePageId = this.currentPage().id;
    const source = clonePage(this.currentPage());
    const insertionIndex = this.pageIndex + 1;
    const now = Date.now();
    const page = clonePageAsNew(source, `${source.title} copy`, now);
    this.notebook.pages.splice(insertionIndex, 0, page);
    this.pageIndex += 1;
    this.resetPageView();
    this.finishPageOrderChange(now, { type: "page-operation", action: "duplicate", page: clonePage(page),
      pageOrder: this.notebook.pages.map((candidate) => candidate.id), pageOrderUpdatedAt: now, notebookUpdatedAt: now });
    // Incremental history: the command splices the already-built copy instead
    // of snapshot-restoring the whole notebook, whose full clone and Worker
    // notebook restore re-rasterized every tile on each undo/redo step.
    this.pushCommand(this.pageAdditionCommand(page, insertionIndex, beforePageId));
    this.renderAll();
    this.scheduleSave();
  }

  private deleteCurrentPage(): void {
    if (this.readingMode) return;
    if (this.notebook.pages.length <= 1) return;
    this.finishPointerInput(false);
    const beforePageId = this.currentPage().id;
    const deletedIndex = this.pageIndex;
    const [deleted] = this.notebook.pages.splice(this.pageIndex, 1);
    const now = Date.now();
    this.notebook.deletedPages[deleted.id] = now;
    this.pageIndex = Math.min(this.pageIndex, this.notebook.pages.length - 1);
    this.resetPageView();
    this.finishPageOrderChange(now, { type: "page-operation", action: "delete", pageId: deleted.id, deletedAt: now,
      pageOrder: this.notebook.pages.map((candidate) => candidate.id), pageOrderUpdatedAt: now, notebookUpdatedAt: now });
    // Incremental history: keep the removed page object and splice it back on
    // undo instead of snapshot-restoring the whole notebook (full clone plus
    // full tile invalidation on every step).
    this.pushCommand(this.pageDeletionCommand([{ page: deleted, index: deletedIndex }], beforePageId, this.currentPage().id));
    this.clearSelection();
    this.renderAll();
    this.scheduleSave();
  }

  private setPageManagement(enabled: boolean): void {
    this.pageManagement = enabled && !this.readingMode;
    this.selectedPageIds.clear();
    this.renderPageRail();
  }

  private togglePageSelection(pageId: string, button: HTMLElement): void {
    if (!this.pageManagement || this.readingMode) return;
    if (this.selectedPageIds.has(pageId)) this.selectedPageIds.delete(pageId);
    else this.selectedPageIds.add(pageId);
    const selected = this.selectedPageIds.has(pageId);
    button.toggleClass("is-selected", selected);
    button.setAttribute("aria-pressed", String(selected));
    button.setAttribute("aria-selected", String(selected));
    const count = this.root.querySelector(".ink-rail-count");
    if (count) count.textContent = `${this.selectedPageIds.size} selected`;
    const remove = this.root.querySelector<HTMLButtonElement>('.ink-rail-actions [aria-label="Delete selected pages"]');
    if (remove) remove.disabled = this.selectedPageIds.size === 0;
  }

  private deleteSelectedPages(): void {
    if (this.readingMode || !this.pageManagement) return;
    const selected = new Set(this.selectedPageIds);
    if (selected.size === 0) return;
    this.finishPointerInput(false);
    const beforePageId = this.currentPage().id;
    const removedBeforeCurrent = this.notebook.pages
      .slice(0, this.pageIndex).filter((page) => selected.has(page.id)).length;
    const now = Date.now();
    const deleted: Array<{ page: InkPage; index: number }> = [];
    this.notebook.pages.forEach((page, index) => {
      if (!selected.has(page.id)) return;
      this.notebook.deletedPages[page.id] = now;
      deleted.push({ page, index });
    });
    this.notebook.pages = this.notebook.pages.filter((page) => !selected.has(page.id));
    const replacement = this.notebook.pages.length === 0 ? createPage("Page 1", "ruled", now) : undefined;
    if (replacement) this.notebook.pages.push(replacement);
    this.pageIndex = this.notebook.pages.some((page) => page.id === beforePageId)
      ? this.notebook.pages.findIndex((page) => page.id === beforePageId)
      : Math.max(0, Math.min(this.pageIndex - removedBeforeCurrent, this.notebook.pages.length - 1));
    this.notebook.pageOrder = this.notebook.pages.map((page) => page.id);
    this.notebook.pageOrderUpdatedAt = now;
    this.notebook.updatedAt = now;
    this.dirtyRevision += 1;
    // Incremental history: the creation path queues the same page-operation
    // deletes the command's redo replays, and the undo restores the kept page
    // objects — no whole-notebook snapshot round trip per history step.
    const afterPageId = this.currentPage().id;
    if (replacement) this.queueWorkerOperation({ type: "page-operation", action: "add", page: clonePage(replacement),
      pageOrder: [...this.notebook.pageOrder], pageOrderUpdatedAt: now, notebookUpdatedAt: now });
    for (const { page } of deleted) {
      this.queueWorkerOperation({ type: "page-operation", action: "delete", pageId: page.id, deletedAt: now,
        pageOrder: [...this.notebook.pageOrder], pageOrderUpdatedAt: now, notebookUpdatedAt: now });
    }
    this.pushCommand(this.pageDeletionCommand(deleted, beforePageId, afterPageId, replacement));
    this.selectedPageIds.clear();
    this.pageManagement = false;
    this.resetPageView();
    this.clearSelection();
    this.renderAll();
    this.scheduleSave();
  }

  private moveCurrentPage(delta: number): void {
    if (this.readingMode) return;
    const target = this.pageIndex + delta;
    if (target < 0 || target >= this.notebook.pages.length) return;
    this.finishPointerInput(false);
    const pageId = this.currentPage().id;
    const source = this.pageIndex;
    const [page] = this.notebook.pages.splice(this.pageIndex, 1);
    this.notebook.pages.splice(target, 0, page);
    this.pageIndex = target;
    const now = Date.now();
    this.finishPageOrderChange(now, { type: "page-operation", action: "reorder",
      pageOrder: this.notebook.pages.map((candidate) => candidate.id), pageOrderUpdatedAt: now, notebookUpdatedAt: now });
    // Incremental history: splice the same page object back and forth; the
    // snapshot restore it replaces re-cloned every page and dropped the whole
    // tile cache on each undo/redo step.
    this.pushCommand(this.pageMoveCommand(pageId, source, target));
    this.renderAll();
    this.scheduleSave();
  }

  private finishPageOrderChange(now: number, operation?: NotebookOperation): void {
    this.notebook.pageOrder = this.notebook.pages.map((page) => page.id);
    this.notebook.pageOrderUpdatedAt = now;
    this.notebook.updatedAt = now;
    this.dirtyRevision += 1;
    this.queueWorkerOperation(operation ?? { type: "page-operation", action: "reorder",
      pageOrder: [...this.notebook.pageOrder], pageOrderUpdatedAt: now, notebookUpdatedAt: now });
  }

  private pageAdditionCommand(page: InkPage, insertionIndex: number, previousPageId: string): EditCommand {
    let currentPage = page;
    return {
      undo: () => {
        this.destroySwipeStage();
        this.pageNavigationGeneration += 1;
        const index = this.notebook.pages.findIndex((candidate) => candidate.id === currentPage.id);
        if (index < 0 || this.notebook.pages.length <= 1) return;
        const [removed] = this.notebook.pages.splice(index, 1);
        const now = Date.now();
        this.notebook.deletedPages[removed.id] = Math.max(this.notebook.deletedPages[removed.id] ?? 0, now);
        const selectedIndex = this.notebook.pages.findIndex((candidate) => candidate.id === previousPageId);
        this.pageIndex = selectedIndex >= 0 ? selectedIndex : Math.max(0, Math.min(index, this.notebook.pages.length - 1));
        this.resetPageView();
        this.finishPageOrderChange(now, { type: "page-operation", action: "delete", pageId: removed.id,
          deletedAt: now, pageOrder: this.notebook.pages.map((candidate) => candidate.id),
          pageOrderUpdatedAt: now, notebookUpdatedAt: now });
      },
      redo: () => {
        this.destroySwipeStage();
        this.pageNavigationGeneration += 1;
        const now = Date.now();
        if (currentPage.id in this.notebook.deletedPages) currentPage = clonePageAsNew(currentPage, currentPage.title, now);
        const index = Math.max(0, Math.min(insertionIndex, this.notebook.pages.length));
        this.notebook.pages.splice(index, 0, currentPage);
        this.pageIndex = index;
        this.resetPageView();
        this.finishPageOrderChange(now, { type: "page-operation", action: "add", page: clonePage(currentPage),
          pageOrder: this.notebook.pages.map((candidate) => candidate.id), pageOrderUpdatedAt: now,
          notebookUpdatedAt: now });
      },
      rebuild: true,
    };
  }

  /** Undoable page deletion that splices the removed page objects back into
   *  their original positions instead of snapshot-restoring the whole
   *  notebook. Like the notebook restore it replaces, a page whose id was
   *  tombstoned again in the meantime (complementary deletions, external
   *  merges) revives under a fresh id, because a tombstoned page id must
   *  never be revived. */
  private pageDeletionCommand(deleted: Array<{ page: InkPage; index: number }>, beforePageId: string, afterPageId: string,
    replacement?: InkPage): EditCommand {
    const current = new Map(deleted.map(({ page }) => [page.id, page]));
    const currentId = (pageId: string): string => current.get(pageId)?.id ?? pageId;
    return {
      undo: () => {
        this.destroySwipeStage();
        this.pageNavigationGeneration += 1;
        const now = Date.now();
        const previousPageId = this.currentPage().id;
        for (const { page, index } of deleted) {
          let restored = current.get(page.id)!;
          if (restored.id in this.notebook.deletedPages) {
            restored = clonePageAsNew(restored, restored.title, now);
            current.set(page.id, restored);
          }
          this.notebook.pages.splice(Math.max(0, Math.min(index, this.notebook.pages.length)), 0, restored);
        }
        if (replacement) {
          const replacementId = replacement.id;
          this.notebook.pages = this.notebook.pages.filter((page) => page.id !== replacementId);
          this.notebook.deletedPages[replacementId] = now;
        }
        this.pageIndex = Math.max(0, this.notebook.pages.findIndex((candidate) => candidate.id === currentId(beforePageId)));
        if (this.currentPage().id !== previousPageId) this.resetPageView();
        const pageOrder = this.notebook.pages.map((candidate) => candidate.id);
        this.notebook.pageOrder = pageOrder;
        this.notebook.pageOrderUpdatedAt = now;
        this.notebook.updatedAt = now;
        this.dirtyRevision += 1;
        for (const { page } of deleted) {
          this.queueWorkerOperation({ type: "page-operation", action: "restore", page: clonePage(current.get(page.id)!),
            pageOrder, pageOrderUpdatedAt: now, notebookUpdatedAt: now });
        }
        if (replacement) this.queueWorkerOperation({ type: "page-operation", action: "delete", pageId: replacement.id,
          deletedAt: now, pageOrder, pageOrderUpdatedAt: now, notebookUpdatedAt: now });
      },
      redo: () => {
        this.destroySwipeStage();
        this.pageNavigationGeneration += 1;
        const now = Date.now();
        const previousPageId = this.currentPage().id;
        if (replacement) {
          replacement = clonePageAsNew(replacement, replacement.title, now);
          this.notebook.pages.push(replacement);
        }
        for (const { page } of deleted) {
          const id = currentId(page.id);
          this.notebook.pages = this.notebook.pages.filter((candidate) => candidate.id !== id);
          this.notebook.deletedPages[id] = Math.max(this.notebook.deletedPages[id] ?? 0, now);
        }
        this.pageIndex = Math.max(0, this.notebook.pages.findIndex((candidate) => candidate.id === (replacement?.id ?? currentId(afterPageId))));
        if (this.currentPage().id !== previousPageId) this.resetPageView();
        const pageOrder = this.notebook.pages.map((candidate) => candidate.id);
        this.notebook.pageOrder = pageOrder;
        this.notebook.pageOrderUpdatedAt = now;
        this.notebook.updatedAt = now;
        this.dirtyRevision += 1;
        if (replacement) this.queueWorkerOperation({ type: "page-operation", action: "add", page: clonePage(replacement),
          pageOrder, pageOrderUpdatedAt: now, notebookUpdatedAt: now });
        for (const { page } of deleted) {
          this.queueWorkerOperation({ type: "page-operation", action: "delete", pageId: currentId(page.id),
            deletedAt: now, pageOrder, pageOrderUpdatedAt: now, notebookUpdatedAt: now });
        }
      },
      rebuild: true,
    };
  }

  /** Undoable page reorder that splices the same page object between its two
   *  positions; the page keeps its object identity, so the TileRenderer keeps
   *  its rasters instead of dropping and re-rendering every tile. */
  private pageMoveCommand(pageId: string, from: number, to: number): EditCommand {
    return {
      undo: () => {
        this.destroySwipeStage();
        this.pageNavigationGeneration += 1;
        const index = this.notebook.pages.findIndex((candidate) => candidate.id === pageId);
        if (index < 0) return;
        const [page] = this.notebook.pages.splice(index, 1);
        this.notebook.pages.splice(Math.max(0, Math.min(from, this.notebook.pages.length)), 0, page);
        const previousPageId = this.currentPage().id;
        this.pageIndex = Math.max(0, this.notebook.pages.findIndex((candidate) => candidate.id === pageId));
        if (this.currentPage().id !== previousPageId) this.resetPageView();
        const now = Date.now();
        this.finishPageOrderChange(now, { type: "page-operation", action: "reorder",
          pageOrder: this.notebook.pages.map((candidate) => candidate.id),
          pageOrderUpdatedAt: now, notebookUpdatedAt: now });
      },
      redo: () => {
        this.destroySwipeStage();
        this.pageNavigationGeneration += 1;
        const index = this.notebook.pages.findIndex((candidate) => candidate.id === pageId);
        if (index < 0) return;
        const [page] = this.notebook.pages.splice(index, 1);
        this.notebook.pages.splice(Math.max(0, Math.min(to, this.notebook.pages.length)), 0, page);
        const previousPageId = this.currentPage().id;
        this.pageIndex = Math.max(0, this.notebook.pages.findIndex((candidate) => candidate.id === pageId));
        if (this.currentPage().id !== previousPageId) this.resetPageView();
        const now = Date.now();
        this.finishPageOrderChange(now, { type: "page-operation", action: "reorder",
          pageOrder: this.notebook.pages.map((candidate) => candidate.id),
          pageOrderUpdatedAt: now, notebookUpdatedAt: now });
      },
      rebuild: true,
    };
  }

  private setPagePaper(pageId: string, paper: PaperStyle): void {
    const page = this.pageById(pageId);
    if (!page) return;
    page.paper = paper;
    this.markChanged(page);
    this.queueWorkerOperation({
      type: "set-page", pageId, paper,
      pageUpdatedAt: page.updatedAt, notebookUpdatedAt: this.notebook.updatedAt,
    });
  }

  private setPageTitle(pageId: string, title: string): void {
    const page = this.pageById(pageId);
    if (!page) return;
    page.title = title;
    this.markChanged(page);
    this.queueWorkerOperation({
      type: "set-page", pageId, title,
      pageUpdatedAt: page.updatedAt, notebookUpdatedAt: this.notebook.updatedAt,
    });
  }

  private async copyCurrentPageEmbed(): Promise<void> {
    if (!this.file) return;
    const syntax = `\`\`\`ink\n${this.file.path}\npage: ${this.currentPage().id}\n\`\`\``;
    try {
      await navigator.clipboard.writeText(syntax);
      new Notice("Copied Ink page embed syntax");
    } catch (error) {
      new Notice(`Could not copy embed syntax: ${error instanceof Error ? error.message : String(error)}`);
    }
  }



  /**
   * 2D multi-point pressure mapping editor: drag points (endpoints move
   * vertically), click empty space to add one, select a point and use
   * Remove point to delete it. The curve maps raw pen pressure to the response input and is
   * captured per stroke; the sample preview re-renders on every change.
   */

  /** Renders the pressure mapping editor: grid, identity guide, curve and
   *  control points. Skipped while the popover has no layout (it is built
   *  display:none and drawn when opened). */

  private layoutPage(): void {
    const style = getComputedStyle(this.pageScroller);
    const paddingLeft = parseFloat(style.paddingLeft) || 0;
    const paddingRight = parseFloat(style.paddingRight) || 0;
    const availableWidth = Math.max(1, this.pageScroller.clientWidth - paddingLeft - paddingRight);
    const availableHeight = this.pageScroller.clientHeight - (parseFloat(style.paddingTop) || 0)
      - (parseFloat(style.paddingBottom) || 0);
    const aspect = this.notebook.pageHeight / this.notebook.pageWidth;
    const ruleWidth = Math.min(STROKE_WIDTH_REFERENCE, availableWidth);
    const input = this.pageScroller.ownerDocument?.activeElement;
    const inlineEditing = input?.matches(".ink-sticky-inline-input") && this.pageScroller.contains(input);
    // The software keyboard should scroll the page into view without shrinking it.
    const width = inlineEditing && ruleWidth === this.pageRuleWidth && this.pageBaseWidth > 1
      ? this.pageBaseWidth
      : Math.min(ruleWidth, availableHeight > 0 ? availableHeight / aspect : ruleWidth);
    this.pageRuleWidth = ruleWidth;
    const horizontalGutter = Math.max(0, (availableWidth - width) / 2);
    const height = width * aspect;
    this.pageBaseWidth = width;
    this.pageBaseHeight = height;
    const displayWidth = width * this.zoom;
    const displayHeight = height * this.zoom;
    const renderZoom = this.pinchRenderZoom ?? this.zoom;
    // Keep settled writing in explicit layout units for WebKit hit testing;
    // only the navigation gesture uses a temporary whole-page transform.
    // During a frozen zoom burst, the page's base layout stays fixed; avoid
    // rewriting identical child-inherited styles on every wheel sample.
    const left = horizontalGutter + "px";
    const pageWidth = width * renderZoom + "px";
    const pageHeight = height * renderZoom + "px";
    if (this.pageElement.style.left !== left) this.pageElement.style.left = left;
    if (this.pageElement.style.width !== pageWidth) this.pageElement.style.width = pageWidth;
    if (this.pageElement.style.height !== pageHeight) this.pageElement.style.height = pageHeight;
    if (typeof this.pageElement.style.setProperty === "function") {
      // The ruling is part of the page, not of the screen: the cell size is
      // exactly 32 page px scaled by zoom, so zooming reads like zooming an
      // image - every line, dot and grid cell grows with the paper and the
      // line count never changes. (An earlier fix snapped the scale to whole
      // device pixels to still the lines while zooming; that kept the cells
      // near-constant on screen while the page box grew, so zooming visibly
      // re-flowed the ruling to a different line count.)
      const pageScale = String(width * renderZoom / ruleWidth);
      if (typeof this.pageElement.style.getPropertyValue !== "function"
        || this.pageElement.style.getPropertyValue("--ink-page-scale") !== pageScale) {
        this.pageElement.style.setProperty("--ink-page-scale", pageScale);
      }
    }
    if (typeof this.pageElement.style.getPropertyValue === "function") {
      if (this.pageElement.style.getPropertyValue("zoom")) this.pageElement.style.removeProperty("zoom");
    } else {
      this.pageElement.setCssStyles({ zoom: "" });
    }
    // Scale ink and ruling as one image during the gesture. Repainting each
    // fractional line spacing and replacing tile densities causes shimmer.
    this.pageElement.style.transform = this.pinchRenderZoom === undefined ? "none" : `scale(${this.zoom / renderZoom})`;
    this.pageElement.style.willChange = this.pinchRenderZoom === undefined ? "" : "transform";
    // Keep the initial centering space inside the scrollable track. Without
    // these gutters, a capped wide-screen page loses its auto margins as soon
    // as it grows and edge pinch anchors are clamped toward the center.
    this.pageExtent.style.width = displayWidth + horizontalGutter * 2 + "px";
    this.pageExtent.style.height = displayHeight + "px";
  }

  private updateZoomControls(): void {
    this.updateZoomHud();
    const readout = this.root?.querySelector<HTMLElement>(".ink-zoom-value");
    if (readout) readout.textContent = Math.round(this.zoom * 100) + "%";
    const zoomOut = this.root?.querySelector<HTMLButtonElement>("[aria-label='Zoom out']");
    const zoomIn = this.root?.querySelector<HTMLButtonElement>("[aria-label='Zoom in']");
    if (zoomOut) zoomOut.disabled = this.zoomLocked || this.zoom <= MIN_PAGE_ZOOM;
    if (zoomIn) zoomIn.disabled = this.zoomLocked || this.zoom >= 3;
  }

  private resetPageView(): void {
    this.clearSelection();
    this.closeLassoSettings();
    if (this.desktopZoomTimer !== undefined) globalThis.clearTimeout(this.desktopZoomTimer);
    this.desktopZoomTimer = undefined;
    this.pinchRenderZoom = undefined;
    if (!this.zoomLocked) this.zoom = 1;
    if (this.pageScroller) {
      this.pageScroller.scrollLeft = 0;
      this.pageScroller.scrollTop = 0;
    }
    this.updateZoomControls();
  }

  private setZoom(value: number, target?: { x: number; y: number }, anchor?: { x: number; y: number }): void {
    if (this.zoomLocked || !Number.isFinite(value)) return;
    const viewport = this.pageScroller.getBoundingClientRect();
    target ??= { x: viewport.left + this.pageScroller.clientWidth / 2, y: viewport.top + this.pageScroller.clientHeight / 2 };
    const before = this.pageElement.getBoundingClientRect();
    anchor ??= { x: (target.x - before.left) / before.width, y: (target.y - before.top) / before.height };
    const nextZoom = Math.max(MIN_PAGE_ZOOM, Math.min(3, value));
    if (nextZoom !== this.zoom) {
      this.zoom = nextZoom;
      this.layoutPage();
      if (this.pinchRenderZoom === undefined) this.tiles!.setDisplayScale(this.zoom);
    }
    const after = this.pageElement.getBoundingClientRect();
    this.pageScroller.scrollLeft += after.left + anchor.x * after.width - target.x;
    this.pageScroller.scrollTop += after.top + anchor.y * after.height - target.y;
    this.updateZoomControls();
    this.onViewportMotion();
  }




  // ------------------------------------------------------- notebook saving

  private async save(file = this.file): Promise<void> {
    if (!file) return;
    this.maxSaveDue = false;
    this.clearSaveTimers();
    if (this.activeSave) {
      this.saveRequested = true;
      try {
        await this.activeSave;
      } catch (error) {
        this.reportSaveFailure(file, error);
      }
      return;
    }
    const saving = this.performSave(file);
    this.activeSave = saving;
    try {
      await saving;
    } catch (error) {
      this.reportSaveFailure(file, error);
    }
    if (this.activeSave === saving) this.activeSave = null;
  }

  private reportSaveFailure(file: TFile, error: unknown): void {
    // Keep lifecycle and autosave callers settled even if a future store
    // implementation throws outside the normal handled save path.
    new Notice(`Ink Notes could not save ${file.path || "notebook"}: ${error instanceof Error ? error.message : String(error)}`);
  }

  private async performSave(file: TFile): Promise<void> {
    this.syncing = true;
    try {
      do {
        this.saveRequested = false;
        const revision = this.dirtyRevision;
        try {
          const result = await this.saveRevision(file, revision);
          this.savedRevision = Math.max(this.savedRevision, result.revision);
          if (result.merged && this.file === file) this.receiveMergedNotebook(result.merged);
        } catch (error) {
          new Notice(`Ink Notes could not save ${file.path || "notebook"}: ${error instanceof Error ? error.message : String(error)}`);
          break;
        }
      } while (this.saveRequested || this.dirtyRevision > this.savedRevision);
    } finally {
      this.syncing = false;
      if (this.externalRefreshPending && this.activePointerId === null) {
        this.externalRefreshPending = false;
        void this.reloadFromDisk().catch((error) => new Notice(`Ink Notes could not reload: ${error instanceof Error ? error.message : String(error)}`));
      }
      if (this.dirtyRevision > this.savedRevision && this.saveRequested) this.scheduleSave();
    }
  }

  private async saveRevision(file: TFile, minimumRevision: number): Promise<{ revision: number; merged?: InkNotebook }> {
    const session = this.workerSession;
    if (session) {
      try {
        return await this.saveRevisionWithWorker(file, session, minimumRevision);
      } catch (error) {
        if (error instanceof InkWorkerRequestError && error.code === "invalid-format") throw error;
        if (error instanceof SaveConflictError) throw error;
        if (this.workerSession === session) this.disableWorkerSession(error);
      }
    }
    const snapshot = cloneNotebook(this.notebook);
    return { revision: minimumRevision, merged: await this.store.save(file, snapshot) };
  }

  private async saveRevisionWithWorker(file: TFile, session: InkWorkerSession,
    minimumRevision: number): Promise<{ revision: number; merged?: InkNotebook }> {
    await session.barrier(this.workerRevision);
    let raw = await this.store.readRaw(file);
    for (let attempt = 0; attempt < SAVE_CONFLICT_RETRIES; attempt++) {
      const prepared = await session.prepareSave(raw, minimumRevision);
      if (await this.store.writeIfUnchanged(file, raw, prepared.content)) {
        try {
          // commitSave's merged result carries disk content the worker absorbed
          // during prepareSave; dropping it desyncs the in-memory model from the
          // file until an unrelated external change or reload happens.
          return await session.commitSave(prepared.token);
        } catch (error) {
          if (this.workerSession === session) this.disableWorkerSession(error);
          return { revision: minimumRevision, merged: await this.store.read(file) };
        }
      }
      await session.abortSave(prepared.token);
      raw = await this.store.readRaw(file);
    }
    throw new SaveConflictError(`Cannot save ${file.path || "notebook"}: the file kept changing`);
  }



  private resetInteraction(): void {
    this.cancelPendingInkCommitTimer();
    this.committingInkStrokes = null;
    this.pendingInkStrokes = [];
    this.pendingInkPageId = null;
    this.tiles?.cancelInkCommit();
    if (this.previewCanvas) this.previewCanvas.width = this.previewCanvas.height = 1;
    if (this.confirmedPreviewCanvas) this.confirmedPreviewCanvas.width = this.confirmedPreviewCanvas.height = 1;
    this.touchGesture = null;
    this.pendingMergedNotebook = null;
    this.pendingMergedNotebookIsFinal = false;
    this.externalRefreshPending = false;
    this.maxSaveDue = false;
    this.eraserHoverPoint = null;
    this.eraserPointerInside = false;
    this.activeStroke = null;
    this.activePointerId = null;
    this.lastPoint = null;
    this.erasedStrokeIds.clear();
    this.erasedCandidateIds.clear();
    this.erasedStrokes = [];
    this.eraserReplacementIds.clear();
    this.eraserReplacements = [];
    this.confirmedStrokeOutlines.clear();
    this.clearSelection();
  }

  protected renderAll(): void {
    if (!this.viewReady) return;
    this.renderPageRail();
    this.renderPage();
    this.updateHistoryButtons();
  }
}

function cloneNotebook(notebook: InkNotebook): InkNotebook {
  return {
    ...notebook,
    pageOrder: [...notebook.pageOrder],
    deletedPages: { ...notebook.deletedPages },
    pages: notebook.pages.map((page) => ({
      ...page,
      strokes: page.strokes.map(cloneStroke),
      images: page.images?.map((image) => ({ ...image })),
      stickyNotes: page.stickyNotes?.map(cloneSticky), deletedStickyNotes: { ...page.deletedStickyNotes },
      deletedImageIds: [...(page.deletedImageIds ?? [])],
      deletedStrokeIds: [...page.deletedStrokeIds],
    })),
  };
}

function clonePage(page: InkPage): InkPage {
  return { ...page, stickyNotes: page.stickyNotes?.map(cloneSticky), deletedStickyNotes: { ...page.deletedStickyNotes }, images: page.images?.map((image) => ({ ...image })), deletedImageIds: [...(page.deletedImageIds ?? [])], strokes: page.strokes.map(cloneStroke), deletedStrokeIds: [...page.deletedStrokeIds] };
}

function clonePageAsNew(page: InkPage, title: string, now = Date.now()): InkPage {
  const pageId = newId("page");
  return {
    ...clonePage(page),
    id: pageId,
    title,
    images: page.images?.map((image) => ({ ...image, id: newId("placed-image"), pageId, createdAt: now, updatedAt: now })),
    deletedImageIds: [],
    stickyNotes: page.stickyNotes?.map((note) => {
      const copy = cloneSticky(note), id = newId("sticky");
      return { ...copy, id, pageId, createdAt: now, updatedAt: now,
        strokes: copy.strokes.map((stroke) => ({ ...stroke, id: newId("sticky-ink"), pageId: id })) };
    }),
    deletedStickyNotes: {},
    strokes: page.strokes.map((stroke) => ({ ...cloneStroke(stroke), id: newId("stroke"), pageId, createdAt: now, updatedAt: now })),
    deletedStrokeIds: [],
    createdAt: now,
    updatedAt: now,
  };
}

function notebooksEqual(left: InkNotebook, right: InkNotebook): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
