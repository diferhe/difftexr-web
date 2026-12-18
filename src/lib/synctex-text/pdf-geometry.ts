import type { PdfPageTextData, PdfSyncCaret, PdfTextSpan, SyncTexRect } from '../types.ts';
import type {
  ExpandedSpanChar,
  LineWordCandidateInfo,
  PageRotation,
  PdfWord,
  RotatedChunkContext,
  RotatedSpanInfo,
  RunChunk,
  VisualLineGroup,
} from './types.ts';
import {
  ALNUM_RE,
  C0_CONTROL_STRIP_RE,
  COMBINING_MARK_RE,
  DIGIT_RE,
  HYPHEN_CHAR_RE,
  LETTER_RE,
  LIGATURE_MAP,
  NARROW_CHARS,
  PDF_SPLIT_PUNCT,
  THIN_PUNCT_CHARS,
  WHITESPACE_CHAR_RE,
  WIDE_CHARS,
  WORD_CHAR_OR_MARK_RE,
  medianOf,
  normalizeMatchKey,
} from './tables.ts';

export function isRotatedTextSpan(span: PdfTextSpan): boolean {
  return (
    span.dirX !== undefined &&
    span.dirY !== undefined &&
    Number.isFinite(span.dirX) &&
    Number.isFinite(span.dirY) &&
    (Math.abs(span.dirY) > 0.35 || span.dirX < -0.5)
  );
}

export function getCharWeight(ch: string): number {
  if (WHITESPACE_CHAR_RE.test(ch)) return 0.4;
  if (COMBINING_MARK_RE.test(ch)) return 0;
  if (WIDE_CHARS.has(ch)) return 1.35;
  if (NARROW_CHARS.has(ch)) return 0.55;
  if (THIN_PUNCT_CHARS.has(ch)) return 0.4;
  return 1.0;
}

export function expandSpanChars(span: PdfTextSpan): {
  chars: ExpandedSpanChar[];
  charXs: number[];
  rotated?: RotatedSpanInfo;
  charOffsets?: number[];
} {
  const expanded: ExpandedSpanChar[] = [];
  for (const rawCh of span.str) {
    if (COMBINING_MARK_RE.test(rawCh) && expanded.length > 0) {
      expanded[expanded.length - 1].char += rawCh;
      continue;
    }

    const lig = LIGATURE_MAP[rawCh];
    if (lig) {
      for (const subCh of lig) {
        expanded.push({
          char: subCh,
          weight: getCharWeight(subCh),
          isTrueHyphen: false,
          fontName: span.fontName,
        });
      }
      continue;
    }

    let normCh = rawCh;
    let weight = getCharWeight(rawCh);
    let isTrueHyphen = false;

    if (rawCh === '\u2018' || rawCh === '\u2019') {
      normCh = "'";
      weight = getCharWeight("'");
    } else if (rawCh === '\u201C' || rawCh === '\u201D') {
      normCh = '"';
      weight = getCharWeight('"');
    } else if (rawCh === '\u2014') {
      normCh = '-';
      weight = 1.35;
    } else if (rawCh === '\u2013' || rawCh === '\u2212') {
      normCh = '-';
      weight = 1.0;
    } else if (HYPHEN_CHAR_RE.test(rawCh)) {
      isTrueHyphen = true;
    }

    expanded.push({ char: normCh, weight, isTrueHyphen, fontName: span.fontName });
  }

  const left = Number.isFinite(span.left) ? span.left : 0;
  const width = Number.isFinite(span.width) ? Math.max(0, span.width) : 0;
  const totalWeight = expanded.reduce((acc, item) => acc + item.weight, 0);

  const distributeLinear = (start: number, spanLen: number): number[] => {
    const out: number[] = [start];
    if (expanded.length === 0) return out;
    if (spanLen <= 0 || totalWeight <= 0) {
      for (let i = 0; i < expanded.length; i++) {
        out.push(start + (spanLen * (i + 1)) / expanded.length);
      }
      return out;
    }
    let acc = 0;
    for (let i = 0; i < expanded.length; i++) {
      acc += expanded[i].weight;
      out.push(start + spanLen * (acc / totalWeight));
    }
    out[out.length - 1] = start + spanLen;
    return out;
  };

  const charXs = distributeLinear(left, width);
  if (!isRotatedTextSpan(span)) {
    return { chars: expanded, charXs };
  }

  const rawDx = span.dirX!;
  const rawDy = span.dirY!;
  const dLen = Math.hypot(rawDx, rawDy) || 1;
  const ux = rawDx / dLen;
  const uy = rawDy / dLen;
  const spanW = Math.max(0, Number.isFinite(span.width) ? span.width : 0);
  const spanH = Math.max(0, Number.isFinite(span.height) ? span.height : 0);
  const totalAdv =
    span.advance !== undefined && Number.isFinite(span.advance) && span.advance > 0
      ? span.advance
      : Math.abs(uy) >= Math.abs(ux)
        ? spanH
        : spanW;
  const hasBx = span.baselineX !== undefined && Number.isFinite(span.baselineX);
  const originX = hasBx
    ? span.baselineX!
    : ux < -0.5
      ? left + spanW
      : ux > 0.5
        ? left
        : left + spanW * 0.5;
  const originY = hasBx
    ? span.baselineY
    : uy < -0.35
      ? (Number.isFinite(span.top) ? span.top : 0) + spanH
      : uy > 0.35
        ? (Number.isFinite(span.top) ? span.top : 0)
        : span.baselineY;

  const charOffsets = distributeLinear(0, totalAdv);
  return {
    chars: expanded,
    charXs,
    rotated: { dirX: ux, dirY: uy, originX, originY, totalAdv },
    charOffsets,
  };
}

function sliceRotatedWordBounds(
  span: PdfTextSpan,
  rot: RotatedSpanInfo,
  offStart: number,
  offEnd: number,
): { left: number; top: number; width: number; height: number } {
  const spanW = Math.max(0, span.width);
  const spanH = Math.max(0, span.height);
  if (Math.abs(rot.dirY) > 0.35 && Math.abs(rot.dirX) <= 0.35) {
    const y0 = rot.originY + offStart * rot.dirY;
    const y1 = rot.originY + offEnd * rot.dirY;
    const top = Math.max(span.top, Math.min(span.top + spanH, Math.min(y0, y1)));
    const bottom = Math.max(span.top, Math.min(span.top + spanH, Math.max(y0, y1)));
    return {
      left: span.left,
      top,
      width: spanW,
      height: Math.max(2, bottom - top),
    };
  }
  if (rot.dirX < -0.5 && Math.abs(rot.dirY) <= 0.35) {
    const x0 = rot.originX + offStart * rot.dirX;
    const x1 = rot.originX + offEnd * rot.dirX;
    const left = Math.max(span.left, Math.min(span.left + spanW, Math.min(x0, x1)));
    const right = Math.max(span.left, Math.min(span.left + spanW, Math.max(x0, x1)));
    return {
      left,
      top: span.top,
      width: Math.max(2, right - left),
      height: spanH,
    };
  }
  const p0x = rot.originX + offStart * rot.dirX;
  const p0y = rot.originY + offStart * rot.dirY;
  const p1x = rot.originX + offEnd * rot.dirX;
  const p1y = rot.originY + offEnd * rot.dirY;
  const pad = Math.max(4, 0.5 * Math.min(spanW, spanH));
  const left = Math.max(span.left, Math.min(p0x, p1x) - pad);
  const right = Math.min(span.left + spanW, Math.max(p0x, p1x) + pad);
  const top = Math.max(span.top, Math.min(p0y, p1y) - pad);
  const bottom = Math.min(span.top + spanH, Math.max(p0y, p1y) + pad);
  return {
    left,
    top,
    width: Math.max(2, right - left),
    height: Math.max(2, bottom - top),
  };
}

function buildMonotonicBoundsXs(left: number, width: number, count: number): number[] {
  const xs: number[] = [left];
  for (let i = 1; i <= count; i++) {
    xs.push(left + (width * i) / Math.max(1, count));
  }
  return xs;
}

export function groupSpansIntoLines(spans: ReadonlyArray<PdfTextSpan>): VisualLineGroup[] {
  const valid = spans.filter(
    (s) =>
      typeof s.str === 'string' &&
      s.str.length > 0 &&
      Number.isFinite(s.left) &&
      Number.isFinite(s.top) &&
      Number.isFinite(s.width) &&
      Number.isFinite(s.height) &&
      Number.isFinite(s.baselineY),
  );
  if (valid.length === 0) return [];

  const sorted = [...valid].sort((a, b) => {
    if (Math.abs(a.baselineY - b.baselineY) > 0.5) return a.baselineY - b.baselineY;
    return a.left - b.left;
  });

  const lines: VisualLineGroup[] = [];

  for (const span of sorted) {
    const spanBottom = span.top + Math.max(0, span.height);
    const spanRotated = isRotatedTextSpan(span);
    let bestLine: VisualLineGroup | null = null;
    let bestDy = Number.POSITIVE_INFINITY;

    if (!spanRotated) {
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (line.hasRotatedSpan) continue;
        const maxH = Math.max(line.height, span.height, 1);
        const minH = Math.min(line.height, span.height);
        const dy = Math.abs(span.baselineY - line.baselineY);
        if (dy > Math.max(8, 0.85 * maxH) && span.baselineY - line.baselineY > 20) {
          break;
        }

        const isSubOrSuper = minH > 0 && minH <= 0.72 * maxH;
        const tol = isSubOrSuper ? Math.max(4, 0.75 * maxH) : Math.max(4, 0.55 * maxH);
        if (dy > tol) continue;

        const overlap = Math.min(spanBottom, line.bottom) - Math.max(span.top, line.top);
        const verticalCompatible =
          overlap > -2 || line.height <= 0 || span.height <= 0;
        if (!verticalCompatible) continue;

        if (dy < bestDy) {
          bestDy = dy;
          bestLine = line;
        }
      }
    }

    if (bestLine) {
      bestLine.spans.push(span);
      bestLine.top = Math.min(bestLine.top, span.top);
      bestLine.bottom = Math.max(bestLine.bottom, spanBottom);
      if (span.height > bestLine.maxHeight) {
        bestLine.maxHeight = span.height;
        bestLine.height = span.height;
        bestLine.primaryBaselines = bestLine.spans
          .filter((s) => s.height >= 0.75 * bestLine!.maxHeight)
          .map((s) => s.baselineY);
      } else if (span.height >= 0.75 * bestLine.maxHeight) {
        bestLine.primaryBaselines.push(span.baselineY);
      }
      if (bestLine.primaryBaselines.length > 0) {
        bestLine.baselineY = medianOf(bestLine.primaryBaselines);
      }
    } else {
      const maxH = Math.max(0, span.height);
      lines.push({
        spans: [span],
        baselineY: span.baselineY,
        top: span.top,
        bottom: spanBottom,
        height: maxH,
        maxHeight: maxH,
        primaryBaselines: [span.baselineY],
        hasRotatedSpan: spanRotated,
      });
    }
  }

  lines.sort((a, b) => a.baselineY - b.baselineY);
  return lines;
}

export function buildChunkSliceGeometry(
  chunk: {
    charXs: number[];
    top: number;
    bottom: number;
    rotatedSpan?: RotatedChunkContext;
  },
  start: number,
  end: number,
): {
  left: number;
  top: number;
  width: number;
  height: number;
  charXs: number[];
  dirX?: number;
  dirY?: number;
  advanceOriginX?: number;
  advanceOriginY?: number;
  charOffsets?: number[];
} {
  if (chunk.rotatedSpan) {
    const { span, rot, charOffsets } = chunk.rotatedSpan;
    const wordOffsets = charOffsets.slice(start, end + 1);
    const offStart = wordOffsets[0] ?? 0;
    const offEnd = wordOffsets[wordOffsets.length - 1] ?? offStart;
    const bounds = sliceRotatedWordBounds(span, rot, offStart, offEnd);
    return {
      left: bounds.left,
      top: bounds.top,
      width: bounds.width,
      height: bounds.height,
      charXs: buildMonotonicBoundsXs(
        bounds.left,
        bounds.width,
        Math.max(1, wordOffsets.length - 1),
      ),
      dirX: rot.dirX,
      dirY: rot.dirY,
      advanceOriginX: rot.originX,
      advanceOriginY: rot.originY,
      charOffsets: wordOffsets,
    };
  }
  const wordCharXs = chunk.charXs.slice(start, end + 1);
  const left = wordCharXs[0];
  const width = Math.max(0, wordCharXs[wordCharXs.length - 1] - left);
  return {
    left,
    top: chunk.top,
    width,
    height: Math.max(0, chunk.bottom - chunk.top),
    charXs: wordCharXs,
  };
}

export function normalizeRotation(rot?: number): PageRotation {
  if (rot === undefined || !Number.isFinite(rot)) return 0;
  const r = ((Math.round(rot) % 360) + 360) % 360;
  if (r === 90 || r === 180 || r === 270) return r;
  return 0;
}

export function unrotatedSize(
  W: number,
  H: number,
  rot: PageRotation,
): { width: number; height: number } {
  return rot === 90 || rot === 270 ? { width: H, height: W } : { width: W, height: H };
}

export function toUnrotatedPoint(
  x: number,
  y: number,
  W: number,
  H: number,
  rot: PageRotation,
): { x: number; y: number } {
  switch (rot) {
    case 90:
      return { x: y, y: W - x };
    case 180:
      return { x: W - x, y: H - y };
    case 270:
      return { x: H - y, y: x };
    default:
      return { x, y };
  }
}

export function fromUnrotatedPoint(
  ux: number,
  uy: number,
  W: number,
  H: number,
  rot: PageRotation,
): { x: number; y: number } {
  switch (rot) {
    case 90:
      return { x: W - uy, y: ux };
    case 180:
      return { x: W - ux, y: H - uy };
    case 270:
      return { x: uy, y: H - ux };
    default:
      return { x: ux, y: uy };
  }
}

export function toUnrotatedRect(
  rect: SyncTexRect,
  W: number,
  H: number,
  rot: PageRotation,
): SyncTexRect {
  if (rot === 0) return rect;
  const p1 = toUnrotatedPoint(rect.left, rect.top, W, H, rot);
  const p2 = toUnrotatedPoint(rect.left + rect.width, rect.top + rect.height, W, H, rot);
  return {
    left: Math.min(p1.x, p2.x),
    top: Math.min(p1.y, p2.y),
    width: Math.abs(p2.x - p1.x),
    height: Math.abs(p2.y - p1.y),
  };
}

export function fromUnrotatedRect(
  rect: SyncTexRect,
  W: number,
  H: number,
  rot: PageRotation,
): SyncTexRect {
  if (rot === 0) return rect;
  const p1 = fromUnrotatedPoint(rect.left, rect.top, W, H, rot);
  const p2 = fromUnrotatedPoint(rect.left + rect.width, rect.top + rect.height, W, H, rot);
  return {
    left: Math.min(p1.x, p2.x),
    top: Math.min(p1.y, p2.y),
    width: Math.abs(p2.x - p1.x),
    height: Math.abs(p2.y - p1.y),
  };
}

export function fromUnrotatedCaret(
  c: PdfSyncCaret,
  W: number,
  H: number,
  rot: PageRotation,
): PdfSyncCaret {
  if (c.width !== undefined) {
    switch (rot) {
      case 90:
        return { x: W - c.top, top: c.x, height: c.width };
      case 180:
        return { x: W - (c.x + c.width), top: H - c.top, width: c.width, height: 2 };
      case 270:
        return { x: c.top, top: H - (c.x + c.width), height: c.width };
      default:
        return c;
    }
  }
  switch (rot) {
    case 90:
      return { x: W - (c.top + c.height), top: c.x, width: c.height, height: 2 };
    case 180:
      return { x: W - c.x, top: H - (c.top + c.height), height: c.height };
    case 270:
      return { x: c.top, top: H - c.x, width: c.height, height: 2 };
    default:
      return c;
  }
}

export function toUnrotatedPageData(pageData: PdfPageTextData): PdfPageTextData {
  const rot = normalizeRotation(pageData.rotation);
  if (rot === 0) return pageData;
  const W = Number.isFinite(pageData.viewportWidth) ? pageData.viewportWidth : 0;
  const H = Number.isFinite(pageData.viewportHeight) ? pageData.viewportHeight : 0;
  const { width: uW, height: uH } = unrotatedSize(W, H, rot);
  const spans: PdfTextSpan[] = pageData.spans.map((span) => {
    const r = toUnrotatedRect(span, W, H, rot);
    const defaultBx =
      rot === 90
        ? span.left + span.width * 0.2
        : rot === 270
          ? span.left + span.width * 0.8
          : span.left;
    const hasExplicitBx =
      span.baselineX !== undefined && Number.isFinite(span.baselineX);
    const bx = hasExplicitBx ? span.baselineX! : defaultBx;
    const uBase = toUnrotatedPoint(bx, span.baselineY, W, H, rot);
    const out: PdfTextSpan = {
      str: span.str,
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      baselineY: uBase.y,
      hasEOL: span.hasEOL,
    };
    if (hasExplicitBx) out.baselineX = uBase.x;
    if (
      span.dirX !== undefined &&
      span.dirY !== undefined &&
      Number.isFinite(span.dirX) &&
      Number.isFinite(span.dirY)
    ) {
      const dx = span.dirX;
      const dy = span.dirY;
      if (rot === 90) {
        out.dirX = dy;
        out.dirY = -dx;
      } else if (rot === 180) {
        out.dirX = -dx;
        out.dirY = -dy;
      } else if (rot === 270) {
        out.dirX = -dy;
        out.dirY = dx;
      }
    }
    if (span.advance !== undefined) out.advance = span.advance;
    if (span.fontName !== undefined) out.fontName = span.fontName;
    if (span.fontFamily !== undefined) out.fontFamily = span.fontFamily;
    return out;
  });
  return {
    pageNum: pageData.pageNum,
    viewportWidth: uW,
    viewportHeight: uH,
    rotation: 0,
    spans,
  };
}

/**
 * Strip C0 control glyphs and decorative `\uwave` / `lasy` colon runs from PDF text spans.
 */
export function filterDecorativePdfSpans(spans: ReadonlyArray<PdfTextSpan>): PdfTextSpan[] {
  if (!spans || spans.length === 0) return [];

  const cleaned: PdfTextSpan[] = [];
  for (const span of spans) {
    if (!span || typeof span.str !== 'string' || span.str.length === 0) continue;
    const hadNonWs = /\S/.test(span.str);
    const stripped = span.str.replace(C0_CONTROL_STRIP_RE, '');
    if (hadNonWs && stripped.length === 0) {
      continue;
    }
    cleaned.push(stripped === span.str ? span : { ...span, str: stripped });
  }

  interface FontColonStats {
    hasNonColon: boolean;
    colonEntries: Array<{ span: PdfTextSpan; index: number }>;
  }
  const fontStats = new Map<string, FontColonStats>();
  for (let i = 0; i < cleaned.length; i++) {
    const span = cleaned[i];
    if (!span.fontName) continue;
    let stats = fontStats.get(span.fontName);
    if (!stats) {
      stats = { hasNonColon: false, colonEntries: [] };
      fontStats.set(span.fontName, stats);
    }
    const trimmed = span.str.trim();
    if (!trimmed) continue;
    if (/^:+$/.test(trimmed)) {
      stats.colonEntries.push({ span, index: i });
    } else {
      stats.hasNonColon = true;
    }
  }

  const isSameTextRun = (i: number, j: number): boolean => {
    const lo = Math.min(i, j);
    const hi = Math.max(i, j);
    for (let k = lo; k < hi; k++) {
      if (cleaned[k].hasEOL) {
        return false;
      }
    }
    return true;
  };

  const hasInlineNeighbor = (span: PdfTextSpan, spanIndex: number): boolean => {
    const sLeft = span.left;
    const sRight = span.left + Math.max(0, span.width);
    for (let otherIndex = 0; otherIndex < cleaned.length; otherIndex++) {
      if (otherIndex === spanIndex) continue;
      const other = cleaned[otherIndex];
      const oTrim = other.str.trim();
      if (!oTrim || /^:+$/.test(oTrim)) continue;
      if (Math.abs(other.baselineY - span.baselineY) > 2.5) continue;
      if (!isSameTextRun(spanIndex, otherIndex)) continue;
      const oRight = other.left + Math.max(0, other.width);
      const hGap = Math.max(sLeft - oRight, other.left - sRight, 0);
      const refH = Math.max(span.height, other.height, 6);
      const maxGap = Math.min(8, Math.max(4, refH * 0.75));
      if (hGap > maxGap) continue;
      if (hGap > refH * 0.55) {
        const gapLeft = Math.min(sRight, oRight);
        const gapRight = Math.max(sLeft, other.left);
        const onRightSide = other.left >= sRight;
        const hasOtherColumnSupport = cleaned.some((p) => {
          const pTrim = p.str.trim();
          if (!pTrim || /^:+$/.test(pTrim)) return false;
          const dy = Math.abs(p.baselineY - span.baselineY);
          if (dy <= 4 || dy > 40) return false;
          const pRight = p.left + Math.max(0, p.width);
          return onRightSide ? p.left >= gapRight - 2 : pRight <= gapLeft + 2;
        });
        const hasBridgingSpan = cleaned.some((b) => {
          const bTrim = b.str.trim();
          if (!bTrim || /^:+$/.test(bTrim)) return false;
          if (Math.abs(b.baselineY - span.baselineY) > 40) return false;
          const bRight = b.left + Math.max(0, b.width);
          return b.left < gapLeft - 1 && bRight > gapRight + 1;
        });
        if (hasOtherColumnSupport && !hasBridgingSpan) {
          continue;
        }
      }
      return true;
    }
    return false;
  };

  const hasCoveringSpanAbove = (span: PdfTextSpan, maxGapBelow = 4): boolean => {
    const sLeft = span.left;
    const sRight = span.left + Math.max(0, span.width);
    return cleaned.some((other) => {
      if (other === span || /^:+$/.test(other.str.trim())) return false;
      if (span.fontName && other.fontName && span.fontName === other.fontName) {
        return false;
      }
      const oRight = other.left + Math.max(0, other.width);
      return (
        other.top < span.top - 3 &&
        other.top + Math.max(0, other.height) >= span.top - maxGapBelow &&
        other.left <= sRight + 2 &&
        oRight >= sLeft - 2
      );
    });
  };

  const isLongWaveColonRun = (span: PdfTextSpan, spanIndex: number): boolean => {
    const trimmed = span.str.trim();
    return (
      /^:{3,}$/.test(trimmed) &&
      span.height <= 8.5 &&
      !hasInlineNeighbor(span, spanIndex) &&
      hasCoveringSpanAbove(span, 8)
    );
  };

  const isHorizontallyTiledColon = (a: PdfTextSpan, b: PdfTextSpan): boolean => {
    if (a === b || a.height > 8.5 || b.height > 8.5) return false;
    if (Math.abs(a.baselineY - b.baselineY) > 1.5) return false;
    const aRight = a.left + Math.max(0, a.width);
    const bRight = b.left + Math.max(0, b.width);
    return Math.max(a.left - bRight, b.left - aRight) <= 3;
  };

  const confirmedWaveFonts = new Set<string>();
  for (const [fontName, stats] of fontStats.entries()) {
    if (/lasy/i.test(fontName)) {
      confirmedWaveFonts.add(fontName);
      continue;
    }
    if (!stats.hasNonColon && stats.colonEntries.some((e) => isLongWaveColonRun(e.span, e.index))) {
      confirmedWaveFonts.add(fontName);
      continue;
    }
    if (!stats.hasNonColon && stats.colonEntries.length >= 2) {
      let foundTiledCoveredPair = false;
      for (let i = 0; i < stats.colonEntries.length && !foundTiledCoveredPair; i++) {
        for (let j = i + 1; j < stats.colonEntries.length; j++) {
          const a = stats.colonEntries[i];
          const b = stats.colonEntries[j];
          if (
            isHorizontallyTiledColon(a.span, b.span) &&
            ((!hasInlineNeighbor(a.span, a.index) && hasCoveringSpanAbove(a.span)) ||
              (!hasInlineNeighbor(b.span, b.index) && hasCoveringSpanAbove(b.span)))
          ) {
            foundTiledCoveredPair = true;
            break;
          }
        }
      }
      if (foundTiledCoveredPair) {
        confirmedWaveFonts.add(fontName);
      }
    }
  }

  return cleaned.filter((span, spanIndex) => {
    const trimmed = span.str.trim();
    if (!/^:+$/.test(trimmed)) {
      return true;
    }
    if (span.fontName && /lasy/i.test(span.fontName)) {
      return false;
    }
    if (span.height > 8.5) {
      return true;
    }
    if (isLongWaveColonRun(span, spanIndex)) {
      return false;
    }
    if (span.fontName && confirmedWaveFonts.has(span.fontName)) {
      return false;
    }

    if (hasInlineNeighbor(span, spanIndex) || !hasCoveringSpanAbove(span)) {
      return true;
    }

    const isTiled = cleaned.some(
      (other) =>
        /^:+$/.test(other.str.trim()) &&
        isHorizontallyTiledColon(span, other) &&
        (!span.fontName || !other.fontName || span.fontName === other.fontName),
    );
    const isTwoColonWaveOnly =
      trimmed.length === 2 &&
      Boolean(span.fontName && !fontStats.get(span.fontName)?.hasNonColon);
    const isFontlessNearLongWave =
      !span.fontName &&
      cleaned.some(
        (other, otherIndex) =>
          other !== span &&
          isLongWaveColonRun(other, otherIndex) &&
          Math.abs(other.baselineY - span.baselineY) <= 10 &&
          other.left <= span.left + Math.max(0, span.width) + 4 &&
          other.left + Math.max(0, other.width) >= span.left - 4,
      );

    return !(isTiled || isTwoColonWaveOnly || isFontlessNearLongWave);
  });
}

/**
 * Group PDF text spans into visual lines and word tokens with per-character X bounds,
 * ligature expansion, column gutter detection, and cross-line hyphenation linking.
 */
export function buildPdfTextWords(pageData: PdfPageTextData): PdfWord[] {
  if (!pageData || !pageData.spans || pageData.spans.length === 0) {
    return [];
  }

  const unrot = toUnrotatedPageData(pageData);
  const filteredSpans = filterDecorativePdfSpans(unrot.spans);
  if (filteredSpans.length === 0) return [];

  const visualLines = groupSpansIntoLines(filteredSpans);
  if (visualLines.length === 0) return [];

  const words: PdfWord[] = [];
  const lineSegments: LineWordCandidateInfo[][] = [];

  for (let lineIdx = 0; lineIdx < visualLines.length; lineIdx++) {
    const line = visualLines[lineIdx];
    const lineSpans = [...line.spans].sort((a, b) => {
      if (Math.abs(a.left - b.left) > 0.2) return a.left - b.left;
      return a.top - b.top;
    });

    const chunks: RunChunk[] = [];
    let current: RunChunk | null = null;
    let sawWhitespaceSpan = false;

    for (const span of lineSpans) {
      if (span.str.trim().length === 0) {
        sawWhitespaceSpan = true;
        continue;
      }

      const { chars, charXs, rotated, charOffsets } = expandSpanChars(span);
      if (chars.length === 0) continue;

      const spanBottom = span.top + Math.max(0, span.height);
      const spanRight = span.left + Math.max(0, span.width);
      const rotatedSpan =
        rotated && charOffsets ? { span, rot: rotated, charOffsets } : undefined;

      if (current !== null) {
        const prevChunk: RunChunk = current;
        const curAvgH = prevChunk.spanCount > 0 ? prevChunk.heightSum / prevChunk.spanCount : 10;
        const avgH = Math.max(1, 0.5 * (curAvgH + Math.max(0, span.height)) || 10);
        const gap: number = span.left - prevChunk.right;
        const mergeLimit = Math.max(1.2, 0.22 * avgH);
        const overlapLimit = -Math.max(4, 0.5 * avgH);

        if (
          !rotatedSpan &&
          !prevChunk.rotatedSpan &&
          !sawWhitespaceSpan &&
          gap <= mergeLimit &&
          gap >= overlapLimit
        ) {
          const prevRight = prevChunk.charXs[prevChunk.charXs.length - 1];
          const nextLeft = charXs[0];
          const prevCharStart = prevChunk.charXs[Math.max(0, prevChunk.charXs.length - 2)];
          const joinX =
            nextLeft >= prevRight
              ? 0.5 * (prevRight + nextLeft)
              : Math.max(prevCharStart, nextLeft);

          prevChunk.charXs[prevChunk.charXs.length - 1] = joinX;
          for (let k = 1; k < charXs.length; k++) {
            const clamped = Math.max(prevChunk.charXs[prevChunk.charXs.length - 1], charXs[k]);
            prevChunk.charXs.push(clamped);
          }
          prevChunk.chars.push(...chars);
          prevChunk.top = Math.min(prevChunk.top, span.top);
          prevChunk.bottom = Math.max(prevChunk.bottom, spanBottom);
          prevChunk.right = Math.max(prevChunk.right, spanRight);
          prevChunk.heightSum += Math.max(0, span.height);
          prevChunk.spanCount += 1;
          sawWhitespaceSpan = false;
          continue;
        }

        const gutterThreshold = Math.max(24, 3.8 * avgH);
        const isGutter: boolean = gap > gutterThreshold;
        chunks.push(prevChunk);
        current = {
          chars,
          charXs,
          top: span.top,
          bottom: spanBottom,
          right: spanRight,
          heightSum: Math.max(0, span.height),
          spanCount: 1,
          gutterBefore: isGutter,
          rotatedSpan,
        };
        sawWhitespaceSpan = false;
      } else {
        current = {
          chars,
          charXs,
          top: span.top,
          bottom: spanBottom,
          right: spanRight,
          heightSum: Math.max(0, span.height),
          spanCount: 1,
          gutterBefore: false,
          rotatedSpan,
        };
        sawWhitespaceSpan = false;
      }
    }

    if (current !== null) {
      chunks.push(current);
    }

    const segmentsOnLine: LineWordCandidateInfo[] = [];
    let activeSeg: LineWordCandidateInfo | null = null;
    let pendingGutter = false;

    for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
      const chunk = chunks[cIdx];
      if (chunk.gutterBefore) {
        pendingGutter = true;
        if (activeSeg !== null) {
          segmentsOnLine.push(activeSeg);
          activeSeg = null;
        }
      }

      const len = chunk.chars.length;
      const chunkHeight = Math.max(0, chunk.bottom - chunk.top);
      let tokStart = -1;
      const wordRanges: Array<[number, number]> = [];

      const isPdfWordCharAt = (idx: number): boolean => {
        if (idx < 0 || idx >= len) return false;
        return WORD_CHAR_OR_MARK_RE.test(chunk.chars[idx].char);
      };

      for (let i = 0; i < len; i++) {
        const ch = chunk.chars[i].char;

        if (WORD_CHAR_OR_MARK_RE.test(ch)) {
          if (tokStart === -1) tokStart = i;
          continue;
        }

        if (ch === "'") {
          if (tokStart !== -1 && isPdfWordCharAt(i + 1)) {
            continue;
          }
          if (tokStart !== -1) {
            wordRanges.push([tokStart, i]);
            tokStart = -1;
          }
          continue;
        }

        if (ch === '.') {
          const prevDigit = tokStart !== -1 && i > 0 && DIGIT_RE.test(chunk.chars[i - 1].char);
          const nextDigit = i + 1 < len && DIGIT_RE.test(chunk.chars[i + 1].char);
          if (prevDigit && nextDigit) {
            continue;
          }
          if (tokStart !== -1) {
            wordRanges.push([tokStart, i]);
            tokStart = -1;
          }
          continue;
        }

        if (WHITESPACE_CHAR_RE.test(ch) || PDF_SPLIT_PUNCT.has(ch) || !ALNUM_RE.test(ch)) {
          if (tokStart !== -1) {
            wordRanges.push([tokStart, i]);
            tokStart = -1;
          }
        }
      }

      if (tokStart !== -1) {
        wordRanges.push([tokStart, len]);
      }

      let chunkLastWordIdx = -1;
      let chunkLastWordEnd = -1;

      for (const [start, end] of wordRanges) {
        const rawText = chunk.chars
          .slice(start, end)
          .map((c) => c.char)
          .join('');
        const norm = normalizeMatchKey(rawText);
        if (norm.length === 0) continue;

        const geom = buildChunkSliceGeometry(chunk, start, end);
        const wordIndex = words.length;

        const wordObj: PdfWord = {
          text: rawText,
          norm,
          left: geom.left,
          top: geom.top,
          width: geom.width,
          height: geom.height,
          baselineY: line.baselineY,
          lineIndex: lineIdx,
          wordIndex,
          gutterBefore: pendingGutter,
          charXs: geom.charXs,
        };
        if (geom.charOffsets) {
          wordObj.dirX = geom.dirX;
          wordObj.dirY = geom.dirY;
          wordObj.advanceOriginX = geom.advanceOriginX;
          wordObj.advanceOriginY = geom.advanceOriginY;
          wordObj.charOffsets = geom.charOffsets;
        }
        words.push(wordObj);
        pendingGutter = false;
        chunkLastWordIdx = wordIndex;
        chunkLastWordEnd = end;

        if (activeSeg === null) {
          activeSeg = {
            firstWordIdx: wordIndex,
            lastWordIdx: wordIndex,
            lastWordTrailingHyphen: false,
            segLeft: geom.left,
            segRight: geom.left + geom.width,
            baselineY: line.baselineY,
            lineHeight: Math.max(line.height, chunkHeight, 10),
          };
        } else {
          activeSeg.lastWordIdx = wordIndex;
          activeSeg.lastWordTrailingHyphen = false;
          activeSeg.segLeft = Math.min(activeSeg.segLeft, geom.left);
          activeSeg.segRight = Math.max(activeSeg.segRight, geom.left + geom.width);
        }
      }

      if (activeSeg !== null && chunkLastWordIdx !== -1 && chunkLastWordEnd < len) {
        const firstAfter = chunk.chars[chunkLastWordEnd];
        if (firstAfter.isTrueHyphen) {
          let onlyTrailingSpaces = true;
          for (let k = chunkLastWordEnd + 1; k < len; k++) {
            if (!WHITESPACE_CHAR_RE.test(chunk.chars[k].char)) {
              onlyTrailingSpaces = false;
              break;
            }
          }
          if (onlyTrailingSpaces && activeSeg.lastWordIdx === chunkLastWordIdx) {
            activeSeg.lastWordTrailingHyphen = true;
          }
        }
      }
    }

    if (activeSeg !== null) {
      segmentsOnLine.push(activeSeg);
    }
    lineSegments.push(segmentsOnLine);
  }

  for (let lineIdx = 0; lineIdx + 1 < lineSegments.length; lineIdx++) {
    const segsCur = lineSegments[lineIdx];
    const segsNext = lineSegments[lineIdx + 1];
    if (segsCur.length === 0 || segsNext.length === 0) continue;

    for (const seg of segsCur) {
      if (!seg.lastWordTrailingHyphen) continue;
      const lastWord = words[seg.lastWordIdx];
      if (!lastWord || !LETTER_RE.test(lastWord.text.replace(/\p{M}+$/u, '').slice(-1))) continue;

      let targetNextSeg: LineWordCandidateInfo | null = null;
      if (segsCur.length === 1 && segsNext.length === 1) {
        targetNextSeg = segsNext[0];
      } else {
        for (const cand of segsNext) {
          const overlaps =
            cand.segLeft <= seg.segRight + 40 && cand.segRight >= seg.segLeft - 40;
          if (overlaps) {
            targetNextSeg = cand;
            break;
          }
        }
      }
      if (!targetNextSeg) continue;

      const firstNext = words[targetNextSeg.firstWordIdx];
      if (!firstNext) continue;
      if (!/^[a-z]/.test(firstNext.text)) continue;

      const yJump = firstNext.baselineY - lastWord.baselineY;
      if (yJump <= 0 || yJump > 2.2 * seg.lineHeight) continue;

      if (segsCur.length === 1 && segsNext.length === 1 && firstNext.gutterBefore) continue;

      const joinedNorm = normalizeMatchKey(lastWord.text + firstNext.text);
      if (!joinedNorm) continue;

      const prefixLen = Math.max(0, lastWord.charXs.length - 1);
      lastWord.endsWithHyphen = true;
      lastWord.splitPartnerIndex = firstNext.wordIndex;
      lastWord.splitJoinedNorm = joinedNorm;
      lastWord.splitPrefixLen = prefixLen;

      firstNext.splitPartnerIndex = lastWord.wordIndex;
      firstNext.splitJoinedNorm = joinedNorm;
      firstNext.splitPrefixLen = prefixLen;
    }
  }

  return words;
}
