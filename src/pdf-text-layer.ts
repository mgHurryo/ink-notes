import { Notice } from "obsidian";
import { PdfTextPage, type PdfTextRange } from "./pdf-text";

const SVG = "http://www.w3.org/2000/svg";
const HOLD_MS = 420;
const HOLD_SLOP = 8;

interface Hold {
  id: number;
  x: number;
  y: number;
  index: number;
  timer: ReturnType<typeof setTimeout>;
  anchor?: PdfTextRange;
}

interface TextInteraction {
  canSelect(): boolean;
  cancelNavigation(): void;
  search(text: string): void;
}

/** Noninteractive polygons overlay the PDF and its ink without intercepting
 * input. A stationary reading-mode hold takes over from the existing pan. */
export class PdfTextLayer {
  private readonly scope = new AbortController();
  private readonly overlay: SVGSVGElement;
  private readonly found: SVGGElement;
  private readonly selected: SVGGElement;
  private readonly actions: HTMLElement;
  private readonly measure: (text: string, font: string) => number;
  private source?: Promise<PdfTextPage | null>;
  private page: PdfTextPage | null = null;
  private match?: PdfTextRange;
  private selection?: PdfTextRange;
  private hold?: Hold;

  constructor(private readonly wrap: HTMLElement, private readonly scroller: HTMLElement,
    private readonly body: HTMLElement, private readonly interaction: TextInteraction) {
    const doc = wrap.ownerDocument;
    const measurement = doc.createElement("canvas").getContext("2d");
    this.measure = (text, font) => {
      if (!measurement) return text.length;
      const value = `16px ${font}`;
      if (measurement.font !== value) measurement.font = value;
      return measurement.measureText(text).width;
    };
    this.overlay = doc.createElementNS(SVG, "svg");
    this.overlay.classList.add("ink-pdf-text-overlay");
    this.overlay.setAttribute("aria-hidden", "true");
    wrap.append(this.overlay);
    this.found = this.overlay.appendChild(doc.createElementNS(SVG, "g"));
    this.found.classList.add("ink-pdf-text-match");
    this.selected = this.overlay.appendChild(doc.createElementNS(SVG, "g"));
    this.selected.classList.add("ink-pdf-text-selected");

    this.actions = body.createDiv({ cls: "ink-pdf-text-actions", attr: { role: "group", "aria-label": "PDF text selection", hidden: "" } });
    this.actions.createEl("button", { text: "Copy", attr: { type: "button" } }).addEventListener("click", () => this.copy());
    this.actions.createEl("button", { text: "Search PDF", attr: { type: "button" } }).addEventListener("click", () => {
      const text = this.selectedText();
      this.clearSelection();
      if (text) interaction.search(text);
    });

    const signal = this.scope.signal;
    const capture = { capture: true, signal };
    doc.addEventListener("pointerdown", this.onDown, capture);
    doc.addEventListener("pointermove", this.onMove, capture);
    doc.addEventListener("pointerup", this.onUp, capture);
    doc.addEventListener("pointercancel", this.onCancel, capture);
    doc.defaultView?.addEventListener("blur", () => this.clearSelection(), { signal });
    scroller.addEventListener("touchmove", (event) => {
      if (!this.hold?.anchor || event.touches.length !== 1) return;
      event.stopImmediatePropagation();
      if (event.cancelable) event.preventDefault();
    }, { ...capture, passive: false });
    scroller.addEventListener("contextmenu", (event) => {
      if (this.hold && this.interaction.canSelect()) event.preventDefault();
    }, capture);
    scroller.addEventListener("scroll", () => this.clearSelection(), { signal, passive: true });
    body.addEventListener("keydown", (event) => {
      if (this.actions.hidden) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "c") this.copy();
      else if (event.key === "Escape") this.clearSelection();
      else return;
      event.preventDefault(); event.stopPropagation();
    }, { signal });
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
      this.actions.addEventListener(type, (event) => event.stopPropagation(), { signal, passive: true });
    }
  }

  setPage(source: Promise<PdfTextPage | null> | undefined, match?: PdfTextRange): void {
    const oldMatch = this.match;
    this.match = match;
    if (source === this.source) {
      if (oldMatch !== match) this.paint(this.found, match);
      return;
    }
    this.clearSelection();
    this.source = source;
    this.page = null;
    this.paint(this.found);
    if (source) void source.then((page) => {
      if (this.source !== source || !page) return;
      this.page = page;
      this.overlay.setAttribute("viewBox", `0 0 ${page.viewport.width} ${page.viewport.height}`);
      this.paint(this.found, this.match);
    }).catch(() => undefined);
  }

  async revealMatch(): Promise<void> {
    const source = this.source, match = this.match;
    await source;
    if (source !== this.source || match !== this.match || !this.found.childElementCount) return;
    const area = this.scroller.getBoundingClientRect();
    const hit = this.found.getBoundingClientRect();
    if (hit.top < area.top || hit.bottom > area.bottom) this.scroller.scrollTop += hit.top - area.top - area.height / 3;
    if (hit.left < area.left || hit.right > area.right) this.scroller.scrollLeft += hit.left - area.left - area.width / 3;
  }

  clearSelection(): void {
    this.stopHold();
    if (!this.selection) return;
    this.selection = undefined;
    this.actions.hidden = true;
    this.paint(this.selected);
  }

  dispose(): void {
    this.setPage(undefined);
    this.clearSelection();
    this.scope.abort();
  }

  private paint(group: SVGGElement, range?: PdfTextRange): void {
    group.replaceChildren();
    if (!range || !this.page) return;
    const fragment = group.ownerDocument.createDocumentFragment();
    for (const points of this.page.polygons(range, this.measure)) {
      const polygon = group.ownerDocument.createElementNS(SVG, "polygon");
      polygon.setAttribute("points", points.map(({ x, y }) => `${x},${y}`).join(" "));
      fragment.append(polygon);
    }
    group.append(fragment);
  }

  private hit(x: number, y: number, slop?: number): number | undefined {
    const page = this.page, bounds = this.overlay.getBoundingClientRect();
    if (!page || !bounds.width || !bounds.height) return undefined;
    const scaleX = page.viewport.width / bounds.width, scaleY = page.viewport.height / bounds.height;
    const point = { x: (x - bounds.left) * scaleX, y: (y - bounds.top) * scaleY };
    return page.hit(point, this.measure, slop === undefined ? undefined : slop * Math.max(scaleX, scaleY));
  }

  private onDown = (event: PointerEvent): void => {
    const target = event.target as Element | null;
    if (!target || this.actions.contains(target)) return;
    this.clearSelection();
    if (!this.page || !this.wrap.contains(target) || !this.interaction.canSelect() || !event.isPrimary
      || event.button !== 0 || (event.pointerType !== "mouse" && event.pointerType !== "touch")
      || target.closest("button, a, input, textarea, [contenteditable], .ink-sticky-note")) return;
    const index = this.hit(event.clientX, event.clientY, event.pointerType === "touch" ? HOLD_SLOP : 2);
    if (index === undefined) return;
    const hold: Hold = { id: event.pointerId, x: event.clientX, y: event.clientY, index,
      timer: setTimeout(() => this.startSelection(hold), HOLD_MS) };
    this.hold = hold;
  };

  private startSelection(hold: Hold): void {
    if (this.hold !== hold || !this.page || !this.interaction.canSelect()) return;
    const word = this.page.wordAt(hold.index);
    if (!this.page.text.slice(word.start, word.end).trim()) return;
    hold.anchor = this.selection = word;
    this.interaction.cancelNavigation();
    this.paint(this.selected, word);
  }

  private onMove = (event: PointerEvent): void => {
    const hold = this.hold;
    if (!hold || hold.id !== event.pointerId) return;
    if (!hold.anchor) {
      if (Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > HOLD_SLOP) this.stopHold();
      return;
    }
    event.preventDefault(); event.stopImmediatePropagation();
    const index = this.hit(event.clientX, event.clientY);
    if (!this.page || index === undefined) return;
    const word = this.page.wordAt(index);
    this.selection = { start: Math.min(hold.anchor.start, word.start), end: Math.max(hold.anchor.end, word.end) };
    this.paint(this.selected, this.selection);
  };

  private onUp = (event: PointerEvent): void => {
    const hold = this.hold;
    if (!hold || hold.id !== event.pointerId) return;
    this.stopHold();
    if (!hold.anchor) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const body = this.body.getBoundingClientRect();
    this.actions.hidden = false;
    const left = Math.max(4, Math.min(event.clientX - body.left - this.actions.offsetWidth / 2, body.width - this.actions.offsetWidth - 4));
    const above = event.clientY - body.top - this.actions.offsetHeight - 12;
    this.actions.style.left = `${left}px`;
    this.actions.style.top = `${above >= 4 ? above : Math.max(4, Math.min(event.clientY - body.top + 12, body.height - this.actions.offsetHeight - 4))}px`;
  };

  private onCancel = (event: PointerEvent): void => {
    if (this.hold?.id === event.pointerId) this.clearSelection();
  };

  private stopHold(): void {
    if (this.hold) clearTimeout(this.hold.timer);
    this.hold = undefined;
  }

  private selectedText(): string {
    const range = this.selection;
    return range && this.page ? this.page.text.slice(range.start, range.end).trim() : "";
  }

  private copy(): void {
    const text = this.selectedText();
    if (!text) return;
    const clipboard = this.wrap.ownerDocument.defaultView?.navigator.clipboard;
    if (!clipboard) { new Notice("Clipboard is unavailable"); return; }
    void clipboard.writeText(text).then(() => { this.clearSelection(); new Notice("Copied PDF text"); })
      .catch(() => new Notice("Could not copy PDF text"));
  }
}
