export interface PdfJsViewport {
  width: number;
  height: number;
  transform?: readonly number[];
}

interface PdfTextItem {
  str: string;
  dir: string;
  width: number;
  height: number;
  transform: readonly number[];
  fontName: string;
  hasEOL?: boolean;
}

interface PdfTextStyle { fontFamily?: string; ascent?: number; descent?: number; vertical?: boolean }
export interface PdfJsTextContent {
  items: (PdfTextItem | { type: string })[];
  styles: Record<string, PdfTextStyle>;
}

interface Point { x: number; y: number }
interface WordSegments { containing(index: number): { index: number; segment: string } | undefined }
interface TextRun {
  start: number;
  end: number;
  origin: Point;
  along: Point;
  advance: number;
  height: number;
  ascent: number;
  font: string;
  rtl: boolean;
}

export interface PdfTextRange { start: number; end: number }
export interface PdfTextExcerpt { before: string; match: string; after: string }
type MeasureText = (text: string, font: string) => number;

function normalizeText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
}

/** PDF.js gives text in reading order and the same page transform used by its
 * raster. Keep original offsets for copying and normalized offsets for find. */
export class PdfTextPage {
  readonly text: string;
  private readonly runs: TextRun[] = [];
  private index?: { text: string; starts: number[]; ends: number[] };
  private words?: WordSegments;

  constructor(content: PdfJsTextContent, readonly viewport: PdfJsViewport) {
    const parts: string[] = [];
    let offset = 0;
    for (const item of content.items) {
      if (!("str" in item)) continue;
      if (item.str) {
        const run = this.textRun(item, content.styles[item.fontName], offset);
        if (run) this.runs.push(run);
        parts.push(item.str);
        offset += item.str.length;
      }
      if (item.hasEOL) { parts.push("\n"); offset++; }
    }
    this.text = parts.join("");
  }

  *find(query: string): Generator<PdfTextRange> {
    const needle = normalizeText(query).trim();
    if (!needle) return;
    const { text, starts, ends } = this.index ??= this.buildIndex();
    let from = 0;
    for (let index = text.indexOf(needle, from); index !== -1; index = text.indexOf(needle, from)) {
      const span = { start: starts[index], end: ends[index + needle.length - 1] };
      yield span;
      from = index + needle.length;
      // A compatibility character such as ﬃ may expand to several letters.
      while (from < starts.length && starts[from] < span.end) from++;
    }
  }

  excerpt({ start, end }: PdfTextRange): PdfTextExcerpt {
    const before = this.text.slice(Math.max(0, start - 36), start).replace(/\s+/g, " ");
    const after = this.text.slice(end, end + 52).replace(/\s+/g, " ");
    return {
      before: start > 36 ? `…${before}` : before.trimStart(),
      match: this.text.slice(start, end).replace(/\s+/g, " "),
      after: end + 52 < this.text.length ? `${after}…` : after.trimEnd(),
    };
  }

  wordAt(index: number): PdfTextRange {
    const Segmenter = (Intl as typeof Intl & { Segmenter?: new (locale: undefined, options: { granularity: "word" }) => {
      segment(text: string): WordSegments;
    } }).Segmenter;
    if (!this.words && Segmenter) this.words = new Segmenter(undefined, { granularity: "word" }).segment(this.text);
    const segment = this.words?.containing(index);
    if (segment) return { start: segment.index, end: segment.index + segment.segment.length };
    const left = this.text.slice(0, index).match(/[^\s]+$/)?.[0].length ?? 0;
    const right = this.text.slice(index).match(/^[^\s]+/)?.[0].length ?? 1;
    return { start: index - left, end: index + right };
  }

  polygons(range: PdfTextRange, measure: MeasureText): Point[][] {
    const polygons: Point[][] = [];
    for (const run of this.runs) {
      if (run.end <= range.start || run.start >= range.end) continue;
      const first = this.fraction(run, Math.max(run.start, range.start), measure);
      const last = this.fraction(run, Math.min(run.end, range.end), measure);
      const start = (run.rtl ? 1 - last : first) * run.advance;
      const end = (run.rtl ? 1 - first : last) * run.advance;
      const point = (along: number, up: number): Point => ({
        x: run.origin.x + run.along.x * along + run.along.y * up,
        y: run.origin.y + run.along.y * along - run.along.x * up,
      });
      polygons.push([point(start, run.ascent), point(end, run.ascent),
        point(end, run.ascent - run.height), point(start, run.ascent - run.height)]);
    }
    return polygons;
  }

  hit(point: Point, measure: MeasureText, maxDistance = Infinity): number | undefined {
    let nearest: { run: TextRun; along: number; distance: number } | undefined;
    for (const run of this.runs) {
      const dx = point.x - run.origin.x, dy = point.y - run.origin.y;
      const along = dx * run.along.x + dy * run.along.y;
      const up = dx * run.along.y - dy * run.along.x;
      const distance = Math.hypot(Math.max(0, -along, along - run.advance),
        Math.max(0, up - run.ascent, run.ascent - run.height - up));
      if (distance <= maxDistance && (!nearest || distance < nearest.distance)) nearest = { run, along, distance };
    }
    if (!nearest) return undefined;
    const { run, along } = nearest;
    const fraction = run.rtl ? 1 - along / run.advance : along / run.advance;
    let index = run.start;
    // Walk code points so touch selection can never split a surrogate pair.
    for (const letter of this.text.slice(run.start, run.end)) {
      if (this.fraction(run, index + letter.length, measure) > fraction || index + letter.length === run.end) return index;
      index += letter.length;
    }
    return run.start;
  }

  private fraction(run: TextRun, index: number, measure: MeasureText): number {
    if (index <= run.start) return 0;
    if (index >= run.end) return 1;
    const total = measure(this.text.slice(run.start, run.end), run.font);
    return total > 0
      ? Math.min(1, measure(this.text.slice(run.start, index), run.font) / total)
      : (index - run.start) / (run.end - run.start);
  }

  private textRun(item: PdfTextItem, style: PdfTextStyle | undefined, start: number): TextRun | undefined {
    const view = this.viewport.transform;
    if (!view) return undefined;
    const [a, b, c, d, x, y] = item.transform;
    const [va, vb, vc, vd, vx, vy] = view;
    const origin = { x: va * x + vc * y + vx, y: vb * x + vd * y + vy };
    const rotation = Math.atan2(vb * a + vd * b, va * a + vc * b) + (style?.vertical ? Math.PI / 2 : 0);
    const along = { x: Math.cos(rotation), y: Math.sin(rotation) };
    const height = Math.hypot(va * c + vc * d, vb * c + vd * d);
    const advance = (style?.vertical ? item.height : item.width) * Math.hypot(va, vb);
    if (!Number.isFinite(height * advance + origin.x + origin.y) || height <= 0 || advance <= 0) return undefined;
    const ascent = height * (style?.ascent ?? (style?.descent !== undefined ? 1 + style.descent : .8));
    return { start, end: start + item.str.length, origin, along, advance, height,
      ascent, font: style?.fontFamily ?? "sans-serif", rtl: item.dir === "rtl" };
  }

  private buildIndex(): NonNullable<PdfTextPage["index"]> {
    let text = "", offset = 0;
    const starts: number[] = [], ends: number[] = [];
    for (const unit of this.text.matchAll(/\s+|[^\s]\p{M}*/gu)) {
      const value = normalizeText(unit[0]);
      text += value;
      for (let index = 0; index < value.length; index++) {
        starts.push(offset);
        ends.push(offset + unit[0].length);
      }
      offset += unit[0].length;
    }
    return { text, starts, ends };
  }
}
