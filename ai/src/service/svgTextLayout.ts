/**
 * Wraps the filled-in text of an SVG template. SVG `<text>` never wraps by itself, so a value longer
 * than the template's author planned would run off the artwork. This finds the room around each
 * `<text>` that holds a `{{name}}`, breaks its value into `<tspan>` lines, and makes the type
 * smaller when the lines would run into what is above or below.
 *
 * It is pure and has no fonts to measure with: widths come from Arial's metrics plus a small margin.
 * Text that fits on its one line is left exactly as it was written.
 */

/** Text shrinks to at most half its size before it is allowed to overflow downward. */
const MIN_SCALE = 0.5;
const SCALE_STEP = 0.05;
const LINE_HEIGHT = 1.2;
const DEFAULT_FONT_SIZE = 16;
/** Slack for fonts a little wider than Arial. */
const WIDTH_MARGIN = 1.05;
const BOLD_WIDTH = 1.08;
const MONOSPACE_WIDTH = 0.6;
/** Longer values are filled without layout, so one request cannot buy unbounded work. */
const MAX_LAYOUT_GLYPHS = 5000;
/** The most space kept free beside text, as a share of the shape it sits in. */
const MAX_INSET_RATIO = 0.08;
/** Free space kept above and below wrapped text, as a share of its font size. */
const TEXT_GAP = 0.3;
/** Boxes sharing more than this much of a line's height are beside it; the rest are above or below. */
const BESIDE_OVERLAP = 0.3;

/** Arial advance widths for ASCII 32 to 126, in thousandths of the font size. */
const ARIAL_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
  556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
  611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
  667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500,
  222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

const TAG_PATTERN = /<(\/?)([a-zA-Z][\w:.-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/g;
const ATTRIBUTE_PATTERN = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z_][\w-]*)\s*\}\}/g;
const TRANSFORM_PATTERN = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
/** Their children are drawn elsewhere or not at all, so they say nothing about free space. */
const UNDRAWN_ELEMENTS = new Set(["defs", "clipPath", "mask", "marker", "pattern", "symbol"]);
const POSITION_ATTRIBUTES = ["x", "y", "dx", "dy"];

type Attributes = Map<string, string>;

interface Box {
  bottom: number;
  left: number;
  right: number;
  top: number;
}

interface TextStyle {
  anchor: string;
  baseline: string;
  fontSize: number;
  isBold: boolean;
  isMonospace: boolean;
  letterSpacing: number;
}

/** Inherited state: text style, and the translate and scale from local to root coordinates. */
interface Frame {
  /** False inside undrawn elements, and under transforms such as rotate that boxes can't follow. */
  isMeasurable: boolean;
  scale: number;
  style: TextStyle;
  translateX: number;
  translateY: number;
}

interface Glyph {
  char: string;
  /** A line break the person typed in a value. */
  isBreak: boolean;
  isSpace: boolean;
  /** CJK and emoji, which may break on either side. */
  isWide: boolean;
  run: number;
  /** Width at the template's own font size, in local units. */
  width: number;
}

/** A stretch of text with one style; `attributes` belong to its inline `<tspan>`, if it has one. */
interface Run {
  attributes?: Attributes;
  raw: string;
  style: TextStyle;
}

/** One line the template's author placed: a `<text>`, or a positioned `<tspan>` inside one. */
interface TextLine {
  /** What the line covers, in root coordinates; updated once it is laid out. */
  box: Box;
  /** Non-position attributes of the positioned `<tspan>`. */
  attributes: Attributes;
  frame: Frame;
  glyphs: Glyph[];
  isTemplated: boolean;
  runs: Run[];
  style: TextStyle;
  x: number;
  y: number;
}

interface TextElement {
  attributes: Attributes;
  end: number;
  lines: TextLine[];
  start: number;
}

interface LineLayout {
  lines: Glyph[][];
  scale: number;
  /** Baseline of the first line, in root coordinates. */
  y: number;
}

interface Scene {
  elements: TextElement[];
  shapes: Box[];
  view: Box;
}

export interface FillTemplateTextOptions {
  svg: string;
  /** The plain, unescaped value of a text variable. */
  valueFor: (name: string) => string;
}

const escapeXml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const NAMED_ENTITIES: Record<string, string> = {amp: "&", apos: "'", gt: ">", lt: "<", quot: '"'};

const decodeXml = (value: string): string =>
  value.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(\w+));/g, (whole, hex, decimal, name) => {
    if (name) {
      return NAMED_ENTITIES[name] ?? whole;
    }
    const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(decimal, 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

const parseAttributes = (source: string): Attributes => {
  const attributes: Attributes = new Map();
  for (const [, name, double, single] of source.matchAll(ATTRIBUTE_PATTERN)) {
    attributes.set(name, decodeXml(double ?? single ?? ""));
  }
  return attributes;
};

const formatAttributes = (attributes: Attributes): string =>
  [...attributes].map(([name, value]) => ` ${name}="${escapeXml(value)}"`).join("");

const withoutPosition = (attributes: Attributes): Attributes =>
  new Map([...attributes].filter(([name]) => !POSITION_ATTRIBUTES.includes(name)));

/** Text that stretches to a length or turns each character was placed by hand, so it never wraps. */
const hasOwnGlyphLayout = (attributes: Attributes): boolean =>
  attributes.has("textLength") || attributes.has("rotate");

const formatNumber = (value: number): string => String(Number(value.toFixed(2)));

/** A single SVG length in user units, or undefined for a list or a unit we can't resolve. */
const parseLength = (
  value: string | undefined,
  {fontSize, total}: {fontSize: number; total: number}
): number | undefined => {
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(px|em|%)?\s*$/i.exec(value ?? "");
  if (!match) {
    return undefined;
  }
  const amount = Number(match[1]);
  if (match[2] === "%") {
    return (amount / 100) * total;
  }
  return match[2]?.toLowerCase() === "em" ? amount * fontSize : amount;
};

const inheritStyle = (parent: TextStyle, attributes: Attributes): TextStyle => {
  const fontSize =
    parseLength(attributes.get("font-size"), {fontSize: parent.fontSize, total: parent.fontSize}) ??
    parent.fontSize;
  const weight = attributes.get("font-weight");
  const family = attributes.get("font-family");
  return {
    anchor: attributes.get("text-anchor") ?? parent.anchor,
    baseline: attributes.get("dominant-baseline") ?? parent.baseline,
    fontSize: fontSize > 0 ? fontSize : parent.fontSize,
    isBold: weight ? /^bold/.test(weight) || Number(weight) >= 600 : parent.isBold,
    isMonospace: family ? /mono|courier|consolas|menlo/i.test(family) : parent.isMonospace,
    letterSpacing:
      parseLength(attributes.get("letter-spacing"), {fontSize, total: fontSize}) ??
      parent.letterSpacing,
  };
};

/** Follows `translate` and even `scale`; anything else makes the frame unmeasurable. */
const inheritFrame = (parent: Frame, attributes: Attributes): Frame => {
  const frame: Frame = {...parent, style: inheritStyle(parent.style, attributes)};
  const transform = attributes.get("transform");
  if (!transform) {
    return frame;
  }
  for (const [, name, list] of transform.matchAll(TRANSFORM_PATTERN)) {
    const values = list
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    const [first, second] = values;
    if (values.some((value) => !Number.isFinite(value))) {
      return {...frame, isMeasurable: false};
    }
    if (name === "translate") {
      frame.translateX += first * frame.scale;
      frame.translateY += (second ?? 0) * frame.scale;
    } else if (name === "scale" && first > 0 && (second ?? first) === first) {
      frame.scale *= first;
    } else {
      return {...frame, isMeasurable: false};
    }
  }
  return frame;
};

const isWideChar = (char: string): boolean => {
  const code = char.codePointAt(0) ?? 0;
  return (code >= 0x1100 && code <= 0x11ff) || (code >= 0x2e80 && code <= 0xffdc) || code > 0x1f000;
};

const glyphWidth = (char: string, style: TextStyle): number => {
  let em: number;
  if (isWideChar(char)) {
    em = 1;
  } else if (style.isMonospace) {
    em = MONOSPACE_WIDTH;
  } else {
    const code = char.normalize("NFD").charCodeAt(0);
    em = (ARIAL_WIDTHS[code - 32] ?? 600) / 1000;
    em *= style.isBold ? BOLD_WIDTH : 1;
  }
  return em * WIDTH_MARGIN * style.fontSize + style.letterSpacing;
};

const segmenter = new Intl.Segmenter("en", {granularity: "grapheme"});

/**
 * The characters of a line with its placeholders filled. Whitespace collapses as SVG does, except
 * line breaks inside a value, which the person typed on purpose.
 */
const readGlyphs = (runs: Run[], valueFor: (name: string) => string): Glyph[] => {
  const glyphs: Glyph[] = [];
  const add = ({text, run, isValue}: {text: string; run: number; isValue: boolean}): void => {
    for (const {segment} of segmenter.segment(text)) {
      const isSpace = /^\s+$/.test(segment) && segment !== "\u00a0";
      const isBreak = isValue && /[\r\n]/.test(segment);
      const previous = glyphs.at(-1);
      if (isSpace && !isBreak && (!previous || previous.isSpace)) {
        continue;
      }
      if (isBreak && previous?.isSpace && !previous.isBreak) {
        glyphs.pop();
      }
      const char = isSpace ? " " : segment;
      const {style} = runs[run];
      glyphs.push({
        char,
        isBreak,
        isSpace,
        isWide: isWideChar(char),
        run,
        width: isBreak ? 0 : glyphWidth(char, style),
      });
    }
  };
  runs.forEach(({raw}, run) => {
    let position = 0;
    for (const match of raw.matchAll(PLACEHOLDER_PATTERN)) {
      add({isValue: false, run, text: decodeXml(raw.slice(position, match.index))});
      add({isValue: true, run, text: valueFor(match[1])});
      position = match.index + match[0].length;
    }
    add({isValue: false, run, text: decodeXml(raw.slice(position))});
  });
  while (glyphs.at(-1)?.isSpace) {
    glyphs.pop();
  }
  while (glyphs[0]?.isSpace) {
    glyphs.shift();
  }
  return glyphs;
};

const widthOf = (glyphs: Glyph[]): number => glyphs.reduce((sum, {width}) => sum + width, 0);

/** Greedy line breaking at spaces and around wide characters; a word too long for a line is cut. */
const breakLines = (glyphs: Glyph[], maxWidth: number): {hasCutWord: boolean; lines: Glyph[][]} => {
  const lines: Glyph[][] = [];
  let hasCutWord = false;
  let line: Glyph[] = [];
  let lineWidth = 0;
  let word: Glyph[] = [];
  let space: Glyph | undefined;

  const endLine = (): void => {
    lines.push(line);
    line = [];
    lineWidth = 0;
  };
  const placeWord = (): void => {
    if (word.length === 0) {
      return;
    }
    const width = widthOf(word);
    const joined = line.length > 0 && space ? [space, ...word] : word;
    const joinedWidth = joined === word ? width : width + (space?.width ?? 0);
    if (lineWidth + joinedWidth <= maxWidth) {
      line.push(...joined);
      lineWidth += joinedWidth;
    } else {
      if (line.length > 0) {
        endLine();
      }
      for (const glyph of word) {
        if (line.length > 0 && lineWidth + glyph.width > maxWidth) {
          hasCutWord = true;
          endLine();
        }
        line.push(glyph);
        lineWidth += glyph.width;
      }
    }
    word = [];
    space = undefined;
  };

  for (const glyph of glyphs) {
    if (glyph.isBreak) {
      placeWord();
      endLine();
      space = undefined;
      continue;
    }
    if (glyph.isSpace) {
      placeWord();
      space = glyph;
      continue;
    }
    if (word.length > 0 && (glyph.isWide || word.at(-1)?.isWide)) {
      placeWord();
    }
    word.push(glyph);
  }
  placeWord();
  endLine();
  return {hasCutWord, lines};
};

/** How far a line of text reaches above and below its `y`, as shares of the font size. */
const verticalReach = (baseline: string): {above: number; below: number} => {
  if (/^(middle|central)$/.test(baseline)) {
    return {above: 0.5, below: 0.5};
  }
  if (/hanging|before-edge|text-top/.test(baseline)) {
    return {above: 0, below: 1};
  }
  return {above: 0.8, below: 0.2};
};

/** The root-coordinate box of lines set at a scale, with the first baseline at `y`. */
const boxOfLines = ({
  line,
  lines,
  scale,
  y,
}: {
  line: TextLine;
  lines: Glyph[][];
  scale: number;
  y: number;
}): Box => {
  const {frame, style} = line;
  const width = Math.max(0, ...lines.map(widthOf)) * scale * frame.scale;
  const size = style.fontSize * scale * frame.scale;
  const {above, below} = verticalReach(style.baseline);
  const x = line.x * frame.scale + frame.translateX;
  const share = style.anchor === "middle" ? 0.5 : style.anchor === "end" ? 1 : 0;
  return {
    bottom: y + (lines.length - 1) * size * LINE_HEIGHT + below * size,
    left: x - width * share,
    right: x + width * (1 - share),
    top: y - above * size,
  };
};

const rootY = ({frame, y}: TextLine): number => y * frame.scale + frame.translateY;

/**
 * Splits a `<text>` into the lines its author placed. A `<tspan>` with a position starts a new
 * line; other `<tspan>`s only style part of one. Returns undefined for anything less regular.
 */
const readTextLines = ({
  attributes,
  content,
  frame,
  valueFor,
  view,
}: {
  attributes: Attributes;
  content: string;
  frame: Frame;
  valueFor: (name: string) => string;
  view: Box;
}): TextLine[] | undefined => {
  const lengths = (source: Attributes, fontSize: number) => {
    const read = (name: string, total: number): number | undefined | null =>
      source.has(name) ? (parseLength(source.get(name), {fontSize, total}) ?? null) : undefined;
    const width = view.right - view.left;
    const height = view.bottom - view.top;
    return {
      dx: read("dx", width),
      dy: read("dy", height),
      x: read("x", width),
      y: read("y", height),
    };
  };
  const start = lengths(attributes, frame.style.fontSize);
  if (Object.values(start).includes(null) || hasOwnGlyphLayout(attributes)) {
    return undefined;
  }
  const lines: TextLine[] = [];
  const openLine = (x: number, y: number, style: TextStyle, own: Attributes): void => {
    lines.push({
      attributes: own,
      box: {bottom: 0, left: 0, right: 0, top: 0},
      frame,
      glyphs: [],
      isTemplated: false,
      runs: [],
      style,
      x,
      y,
    });
  };
  openLine(
    (start.x ?? 0) + (start.dx ?? 0),
    (start.y ?? 0) + (start.dy ?? 0),
    frame.style,
    new Map()
  );

  let position = 0;
  let open: {attributes?: Attributes; style: TextStyle} | undefined;
  const addText = (raw: string): void => {
    const line = lines[lines.length - 1];
    if (raw) {
      line.runs.push({attributes: open?.attributes, raw, style: open?.style ?? line.style});
    }
  };
  for (const tag of content.matchAll(TAG_PATTERN)) {
    const [whole, close, element, source] = tag;
    if (element !== "tspan" || source.trimEnd().endsWith("/") || Boolean(open) !== Boolean(close)) {
      return undefined;
    }
    addText(content.slice(position, tag.index));
    position = tag.index + whole.length;
    if (close) {
      open = undefined;
      continue;
    }
    const own = parseAttributes(source);
    const style = inheritStyle(frame.style, own);
    const {dx, dy, x, y} = lengths(own, style.fontSize);
    if ([dx, dy, x, y].includes(null) || hasOwnGlyphLayout(own)) {
      return undefined;
    }
    if ([dx, dy, x, y].every((value) => value === undefined)) {
      open = {attributes: own, style};
      continue;
    }
    const previous = lines[lines.length - 1];
    const isFirst = previous.runs.every(({raw}) => raw.trim() === "");
    if (!isFirst && typeof x !== "number") {
      return undefined;
    }
    if (isFirst) {
      lines.pop();
    }
    openLine(
      (x ?? previous.x) + (dx ?? 0),
      (y ?? previous.y) + (dy ?? 0),
      style,
      withoutPosition(own)
    );
    open = {style};
  }
  if (open) {
    return undefined;
  }
  addText(content.slice(position));
  for (const line of lines) {
    line.isTemplated = line.runs.some(({raw}) => raw.search(PLACEHOLDER_PATTERN) !== -1);
    line.glyphs = readGlyphs(line.runs, valueFor);
    line.box = boxOfLines({
      line,
      lines: breakLines(line.glyphs, Number.POSITIVE_INFINITY).lines,
      scale: 1,
      y: rootY(line),
    });
  }
  return lines.filter(({glyphs}) => glyphs.length > 0);
};

/** The box a shape covers in root coordinates; for circles, the square text fits in. */
const readShape = ({
  attributes,
  element,
  frame,
  view,
}: {
  attributes: Attributes;
  element: string;
  frame: Frame;
  view: Box;
}): Box | undefined => {
  const length = (name: string, isVertical = false): number =>
    parseLength(attributes.get(name), {
      fontSize: frame.style.fontSize,
      total: isVertical ? view.bottom - view.top : view.right - view.left,
    }) ?? 0;
  let box: Box;
  if (element === "rect" || element === "image") {
    const left = length("x");
    const top = length("y", true);
    box = {bottom: top + length("height", true), left, right: left + length("width"), top};
  } else if (element === "circle" || element === "ellipse") {
    const x = length("cx");
    const y = length("cy", true);
    const radiusX = (length("r") || length("rx")) * Math.SQRT1_2;
    const radiusY = (length("r") || length("ry", true)) * Math.SQRT1_2;
    box = {bottom: y + radiusY, left: x - radiusX, right: x + radiusX, top: y - radiusY};
  } else if (element === "line") {
    const xs = [length("x1"), length("x2")];
    const ys = [length("y1", true), length("y2", true)];
    box = {
      bottom: Math.max(...ys),
      left: Math.min(...xs),
      right: Math.max(...xs),
      top: Math.min(...ys),
    };
  } else {
    return undefined;
  }
  return {
    bottom: box.bottom * frame.scale + frame.translateY,
    left: box.left * frame.scale + frame.translateX,
    right: box.right * frame.scale + frame.translateX,
    top: box.top * frame.scale + frame.translateY,
  };
};

const readView = (attributes: Attributes): Box | undefined => {
  const [left, top, width, height] = (attributes.get("viewBox") ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (width > 0 && height > 0) {
    return {bottom: top + height, left, right: left + width, top};
  }
  const size = (name: string): number =>
    parseLength(attributes.get(name), {fontSize: DEFAULT_FONT_SIZE, total: 0}) ?? 0;
  const [right, bottom] = [size("width"), size("height")];
  return right > 0 && bottom > 0 ? {bottom, left: 0, right, top: 0} : undefined;
};

const ROOT_FRAME: Frame = {
  isMeasurable: true,
  scale: 1,
  style: {
    anchor: "start",
    baseline: "auto",
    fontSize: DEFAULT_FONT_SIZE,
    isBold: false,
    isMonospace: false,
    letterSpacing: 0,
  },
  translateX: 0,
  translateY: 0,
};

/** Walks the drawing once, collecting its text and the shapes that bound it. */
const readScene = ({svg, valueFor}: FillTemplateTextOptions): Scene | undefined => {
  const elements: TextElement[] = [];
  const shapes: Box[] = [];
  const stack: Frame[] = [];
  let view: Box | undefined;
  let text: {attributes: Attributes; contentStart: number; frame: Frame; start: number} | undefined;

  for (const tag of svg.matchAll(TAG_PATTERN)) {
    const [whole, close, element, source] = tag;
    const end = tag.index + whole.length;
    if (text) {
      if (close && element === "text") {
        const {attributes, contentStart, frame, start} = text;
        text = undefined;
        const lines =
          view && frame.isMeasurable
            ? readTextLines({
                attributes,
                content: svg.slice(contentStart, tag.index),
                frame,
                valueFor,
                view,
              })
            : undefined;
        if (lines) {
          elements.push({attributes, end, lines, start});
        }
      }
      continue;
    }
    if (close) {
      stack.pop();
      continue;
    }
    const attributes = parseAttributes(source);
    const frame = inheritFrame(stack.at(-1) ?? ROOT_FRAME, attributes);
    const isSelfClosing = source.trimEnd().endsWith("/");
    if (element === "svg" && !view) {
      view = readView(attributes);
      if (!view) {
        return undefined;
      }
    } else if (element === "svg" || UNDRAWN_ELEMENTS.has(element)) {
      frame.isMeasurable = false;
    }
    if (element === "text" && !isSelfClosing) {
      text = {attributes, contentStart: end, frame, start: tag.index};
      continue;
    }
    const shape =
      view && frame.isMeasurable ? readShape({attributes, element, frame, view}) : undefined;
    if (shape) {
      shapes.push(shape);
    }
    if (!isSelfClosing) {
      stack.push(frame);
    }
  }
  return view ? {elements, shapes, view} : undefined;
};

/**
 * The room a line may use: the shapes it sits on, less whatever is beside, above and below it.
 * `width` is what the text may span at its anchor.
 */
const findRoom = ({
  line,
  others,
  shapes,
  view,
}: {
  line: TextLine;
  others: TextLine[];
  shapes: Box[];
  view: Box;
}): {bottom: number; isCentered: boolean; top: number; width: number} => {
  const {frame, style} = line;
  const size = style.fontSize * frame.scale;
  const x = line.x * frame.scale + frame.translateX;
  const {above, below} = verticalReach(style.baseline);
  const y = rootY(line);
  const band = {bottom: y + below * size, top: y - above * size};
  const middle = (band.top + band.bottom) / 2;

  let area = view;
  const obstacles: Array<{anchor?: number; box: Box}> = [];
  for (const box of shapes) {
    const isAround = box.left <= x && box.right >= x && box.top <= middle && box.bottom >= middle;
    if (!isAround) {
      obstacles.push({box});
    } else if (box.right - box.left >= 3 * size && box.bottom - box.top >= size) {
      area = {
        bottom: Math.min(area.bottom, box.bottom),
        left: Math.max(area.left, box.left),
        right: Math.min(area.right, box.right),
        top: Math.max(area.top, box.top),
      };
    }
  }
  for (const other of others) {
    obstacles.push({anchor: other.x * other.frame.scale + other.frame.translateX, box: other.box});
  }

  // Keep the author's own margin on the far side, up to a small share of the shape.
  const maxInset = (area.right - area.left) * MAX_INSET_RATIO;
  const leftInset = style.anchor === "end" ? Math.min(maxInset, area.right - x) : maxInset / 2;
  const rightInset =
    style.anchor === "end" || style.anchor === "middle"
      ? maxInset / 2
      : Math.min(maxInset, x - area.left);
  let left = area.left + leftInset;
  let right = area.right - rightInset;

  const overlapWithBand = ({bottom, top}: Box): number =>
    (Math.min(bottom, band.bottom) - Math.max(top, band.top)) / (band.bottom - band.top);
  const isBeside = (box: Box): boolean =>
    overlapWithBand(box) > BESIDE_OVERLAP || (box.top >= band.top && box.bottom <= band.bottom);
  for (const {anchor, box} of obstacles) {
    if (!isBeside(box)) {
      continue;
    }
    // Two long texts on one row share the space between their anchors.
    if (anchor === undefined ? box.left > x : anchor > x) {
      const shared = anchor === undefined ? box.left : (x + anchor) / 2;
      right = Math.min(right, Math.max(box.left - size / 2, shared - size / 4));
    } else if (anchor === undefined ? box.right < x : anchor < x) {
      const shared = anchor === undefined ? box.right : (x + anchor) / 2;
      left = Math.max(left, Math.min(box.right + size / 2, shared + size / 4));
    }
  }

  const width =
    style.anchor === "middle"
      ? 2 * Math.min(x - left, right - x)
      : style.anchor === "end"
        ? x - left
        : right - x;
  const share = style.anchor === "middle" ? 0.5 : style.anchor === "end" ? 1 : 0;
  const span = {left: x - width * share, right: x + width * (1 - share)};

  let top = Math.min(band.top, area.top + size / 4);
  let bottom = Math.max(band.bottom, area.bottom - size / 4);
  let isAlone = true;
  for (const {box} of obstacles) {
    if (isBeside(box) || box.right <= span.left || box.left >= span.right) {
      continue;
    }
    const isInArea = box.bottom > area.top && box.top < area.bottom;
    isAlone = isAlone && !isInArea;
    if ((box.top + box.bottom) / 2 < middle) {
      top = Math.max(top, Math.min(band.top, box.bottom + size * TEXT_GAP));
    } else {
      bottom = Math.min(bottom, Math.max(band.bottom, box.top - size * TEXT_GAP));
    }
  }
  // A label centered in its button or badge stays centered when it wraps.
  const isInMiddle = Math.abs(middle - (area.top + area.bottom) / 2) <= size / 4;
  return {
    bottom,
    isCentered: /^(middle|central)$/.test(style.baseline) || (isAlone && isInMiddle),
    top,
    width,
  };
};

/** The largest type, down to `MIN_SCALE`, whose lines fit the room; undefined when nothing changes. */
const layOutLine = ({
  line,
  others,
  shapes,
  view,
}: {
  line: TextLine;
  others: TextLine[];
  shapes: Box[];
  view: Box;
}): LineLayout | undefined => {
  if (line.glyphs.length > MAX_LAYOUT_GLYPHS) {
    return undefined;
  }
  const {frame, style} = line;
  const room = findRoom({line, others, shapes, view});
  const maxWidth = room.width / frame.scale;
  // Too little room to hold even two characters means the geometry was misread; leave it alone.
  if (maxWidth < style.fontSize) {
    return undefined;
  }
  const {above, below} = verticalReach(style.baseline);
  const attempt = (scale: number): LineLayout & {fits: boolean; hasCutWord: boolean} => {
    const {hasCutWord, lines} = breakLines(line.glyphs, maxWidth / scale);
    const size = style.fontSize * scale * frame.scale;
    const extra = (lines.length - 1) * size * LINE_HEIGHT;
    const preferred = rootY(line) - (room.isCentered ? extra / 2 : 0);
    const lowest = room.bottom - below * size - extra;
    const highest = room.top + above * size;
    return {
      fits: highest <= lowest + 0.01,
      hasCutWord,
      lines,
      scale,
      y: Math.max(highest, Math.min(preferred, lowest)),
    };
  };
  const steps = Math.round((1 - MIN_SCALE) / SCALE_STEP);
  const attempts = Array.from({length: steps + 1}, (_unused, index) =>
    attempt(1 - index * SCALE_STEP)
  );
  const best =
    attempts.find(({fits, hasCutWord}) => fits && !hasCutWord) ??
    attempts.find(({fits}) => fits) ??
    attempts[attempts.length - 1];
  return best.lines.length === 1 && best.scale === 1 ? undefined : best;
};

/** One output line: consecutive characters of the same run share its `<tspan>`. */
const formatGlyphs = ({
  glyphs,
  runs,
  scale,
}: {
  glyphs: Glyph[];
  runs: Run[];
  scale: number;
}): string => {
  const parts: Array<{run: number; text: string}> = [];
  for (const {char, run} of glyphs) {
    const last = parts.at(-1);
    if (last?.run === run) {
      last.text += char;
    } else {
      parts.push({run, text: char});
    }
  }
  return parts
    .map(({run, text}) => {
      const {attributes, style} = runs[run];
      if (!attributes) {
        return escapeXml(text);
      }
      const own = new Map(attributes);
      if (scale !== 1 && own.has("font-size")) {
        own.set("font-size", formatNumber(style.fontSize * scale));
      }
      return `<tspan${formatAttributes(own)}>${escapeXml(text)}</tspan>`;
    })
    .join("");
};

const formatElement = (element: TextElement, layouts: Map<TextLine, LineLayout>): string => {
  const attributes = new Map(element.attributes);
  for (const name of ["dx", "dy"]) {
    attributes.delete(name);
  }
  const lines = element.lines.flatMap((line) => {
    const {frame, style} = line;
    const layout = layouts.get(line) ?? {
      lines: breakLines(line.glyphs, Number.POSITIVE_INFINITY).lines,
      scale: 1,
      y: rootY(line),
    };
    const step = style.fontSize * layout.scale * LINE_HEIGHT;
    const firstY = (layout.y - frame.translateY) / frame.scale;
    return layout.lines.map((glyphs, index) => {
      const own = new Map(line.attributes);
      own.set("x", formatNumber(line.x));
      own.set("y", formatNumber(firstY + index * step));
      if (layout.scale !== 1) {
        own.set("font-size", formatNumber(style.fontSize * layout.scale));
      }
      const text = formatGlyphs({glyphs, runs: line.runs, scale: layout.scale});
      return `<tspan${formatAttributes(own)}>${text}</tspan>`;
    });
  });
  return `<text${formatAttributes(attributes)}>${lines.join("")}</text>`;
};

/**
 * Fills every `{{name}}` in one pass, so values are never re-expanded, and wraps the ones that are
 * too long for their place. Placeholders must already be known to sit in text nodes only.
 */
export const fillTemplateText = ({svg, valueFor}: FillTemplateTextOptions): string => {
  const fill = (part: string): string =>
    part.replace(PLACEHOLDER_PATTERN, (_whole, name: string) => escapeXml(valueFor(name)));
  const scene = readScene({svg, valueFor});
  if (!scene) {
    return fill(svg);
  }
  const allLines = scene.elements.flatMap(({lines}) => lines);
  const layouts = new Map<TextLine, LineLayout>();
  for (const line of allLines) {
    if (!line.isTemplated) {
      continue;
    }
    const layout = layOutLine({
      line,
      others: allLines.filter((other) => other !== line),
      shapes: scene.shapes,
      view: scene.view,
    });
    if (layout) {
      layouts.set(line, layout);
      line.box = boxOfLines({...layout, line});
    }
  }
  let output = "";
  let position = 0;
  for (const element of scene.elements) {
    if (!element.lines.some((line) => layouts.has(line))) {
      continue;
    }
    output += fill(svg.slice(position, element.start)) + formatElement(element, layouts);
    position = element.end;
  }
  return output + fill(svg.slice(position));
};
