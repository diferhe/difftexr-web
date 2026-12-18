import type { PdfPageTextData, PdfTextSpan } from '../types.ts';
import type {
  BuildPdfMathTokenOptions,
  ExpandedSpanChar,
  MathRunChunk,
  PdfMathToken,
} from './types.ts';
import {
  ASCII_LETTER_ONLY_SPAN_RE,
  COMBINING_MARK_RE,
  DIGIT_RE,
  GREEK_CHAR_RE,
  LETTER_RE,
  MATH_SYMBOL_CHARS,
  RELATION_SYMBOLS,
  WHITESPACE_CHAR_RE,
  foldMathChar,
  normalizeEquationTagText,
  normalizeMatchKey,
} from './tables.ts';
import {
  buildChunkSliceGeometry,
  expandSpanChars,
  filterDecorativePdfSpans,
  groupSpansIntoLines,
  toUnrotatedPageData,
} from './pdf-geometry.ts';

function appendChunkChars(
  prevChunk: {
    chars: ExpandedSpanChar[];
    charXs: number[];
    top: number;
    bottom: number;
    right: number;
    heightSum: number;
    spanCount: number;
  },
  chars: ExpandedSpanChar[],
  charXs: number[],
  span: PdfTextSpan,
): void {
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
  prevChunk.bottom = Math.max(prevChunk.bottom, span.top + Math.max(0, span.height));
  prevChunk.right = Math.max(prevChunk.right, span.left + Math.max(0, span.width));
  prevChunk.heightSum += Math.max(0, span.height);
  prevChunk.spanCount += 1;
}

function buildMergedTagGroupChunk(group: ReadonlyArray<MathRunChunk>): MathRunChunk {
  const first = group[0];
  const last = group[group.length - 1];
  const mergedChars: ExpandedSpanChar[] = [...first.chars];
  const mergedCharXs: number[] = [...first.charXs];
  let top = first.top;
  let bottom = first.bottom;
  let right = first.right;
  let heightSum = first.heightSum;
  let spanCount = first.spanCount;

  for (let i = 1; i < group.length; i++) {
    const ch = group[i];
    const prevRight = mergedCharXs[mergedCharXs.length - 1];
    const nextLeft = ch.charXs[0];
    const joinX =
      nextLeft >= prevRight
        ? 0.5 * (prevRight + nextLeft)
        : Math.max(mergedCharXs[Math.max(0, mergedCharXs.length - 2)], nextLeft);
    mergedCharXs[mergedCharXs.length - 1] = joinX;
    for (let ci = 1; ci < ch.charXs.length; ci++) {
      mergedCharXs.push(Math.max(mergedCharXs[mergedCharXs.length - 1], ch.charXs[ci]));
    }
    mergedChars.push(...ch.chars);
    top = Math.min(top, ch.top);
    bottom = Math.max(bottom, ch.bottom);
    right = Math.max(right, ch.right);
    heightSum += ch.heightSum;
    spanCount += ch.spanCount;
  }

  return {
    chars: mergedChars,
    charXs: mergedCharXs,
    top,
    bottom,
    right,
    heightSum,
    spanCount,
    gutterBefore: first.gutterBefore,
    lastSpanHeight: last.lastSpanHeight,
    lastSpanBaselineY: last.lastSpanBaselineY,
    lastSpanAsciiLettersOnly: last.lastSpanAsciiLettersOnly,
  };
}

function mergeExplicitMarginTagChunks(
  chunks: MathRunChunk[],
  explicitTagLabels: ReadonlySet<string>,
): MathRunChunk[] {
  if (chunks.length < 2 || explicitTagLabels.size === 0) return chunks;
  let curChunks = chunks;

  const isContiguous = (arr: ReadonlyArray<MathRunChunk>, lo: number, hi: number): boolean => {
    for (let k = lo + 1; k <= hi; k++) {
      const gap = arr[k].charXs[0] - arr[k - 1].right;
      if (gap > 14 || gap < -6) return false;
    }
    return true;
  };

  const joinNorm = (arr: ReadonlyArray<MathRunChunk>, lo: number, hi: number): string => {
    let raw = '';
    for (let k = lo; k <= hi; k++) {
      raw += arr[k].chars.map((c) => c.char).join('').trim();
    }
    return normalizeEquationTagText(raw);
  };

  let idx = 0;
  while (idx < curChunks.length - 1) {
    let matchedEnd = -1;
    const maxEnd = Math.min(curChunks.length - 1, idx + 5);
    for (let gEnd = maxEnd; gEnd >= idx + 1; gEnd--) {
      const leftSeparated = idx === 0 || curChunks[idx].charXs[0] - curChunks[idx - 1].right >= 32;
      if (!leftSeparated) break;
      const rightSeparated =
        gEnd === curChunks.length - 1 ||
        curChunks[gEnd + 1].charXs[0] - curChunks[gEnd].right >= 32;
      if (!rightSeparated) continue;
      if (!isContiguous(curChunks, idx, gEnd)) continue;
      if (explicitTagLabels.has(joinNorm(curChunks, idx, gEnd))) {
        matchedEnd = gEnd;
        break;
      }
    }
    if (matchedEnd !== -1) {
      curChunks = [
        ...curChunks.slice(0, idx),
        buildMergedTagGroupChunk(curChunks.slice(idx, matchedEnd + 1)),
        ...curChunks.slice(matchedEnd + 1),
      ];
    }
    idx += 1;
  }

  return curChunks;
}

/**
 * Detect a two-column split X coordinate across page lines, or `null` for single-column layout.
 */
export function detectPageColumnSplitX(
  linesSpans: ReadonlyArray<ReadonlyArray<{ left: number; right: number; text: string }>>,
  viewportWidth: number,
  explicitTagLabels?: ReadonlySet<string>,
): number | null {
  if (!Number.isFinite(viewportWidth) || viewportWidth < 200 || linesSpans.length === 0) {
    return null;
  }

  interface HorizBar {
    left: number;
    right: number;
    center: number;
    isPureTag: boolean;
    hasMathRel: boolean;
    prevGap: number;
    nextGap: number;
  }

  const isPureTagText = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (/^\(\d+(?:\.\d+)*[a-z]?\)$/i.test(trimmed)) return true;
    return Boolean(
      explicitTagLabels &&
        explicitTagLabels.size > 0 &&
        explicitTagLabels.has(normalizeEquationTagText(trimmed)),
    );
  };

  const hasRelationSymbol = (raw: string): boolean => {
    for (const ch of raw) {
      const folded = foldMathChar(ch);
      if (RELATION_SYMBOLS.has(folded) || RELATION_SYMBOLS.has(ch)) {
        return true;
      }
    }
    return false;
  };

  const allLinesBars: HorizBar[][] = [];
  for (const lineItems of linesSpans) {
    const sorted = lineItems
      .filter((it) => it.text.trim().length > 0 && Number.isFinite(it.left) && Number.isFinite(it.right))
      .sort((a, b) => a.left - b.left);
    if (sorted.length === 0) continue;

    const merged: Array<{ left: number; right: number; text: string }> = [];
    for (const it of sorted) {
      const itRight = Math.max(it.left, it.right);
      const prev = merged[merged.length - 1];
      if (prev && it.left - prev.right <= 8) {
        prev.right = Math.max(prev.right, itRight);
        prev.text += it.text.trim();
      } else {
        merged.push({ left: it.left, right: itRight, text: it.text.trim() });
      }
    }

    const bars: HorizBar[] = merged.map((m, idx) => ({
      left: m.left,
      right: m.right,
      center: (m.left + m.right) * 0.5,
      isPureTag: isPureTagText(m.text),
      hasMathRel: hasRelationSymbol(m.text),
      prevGap: idx > 0 ? m.left - merged[idx - 1].right : Number.POSITIVE_INFINITY,
      nextGap: idx + 1 < merged.length ? merged[idx + 1].left - m.right : Number.POSITIVE_INFINITY,
    }));
    allLinesBars.push(bars);
  }

  if (allLinesBars.length === 0) {
    return null;
  }

  const mid = viewportWidth * 0.5;
  const bandLo = viewportWidth * 0.36;
  const bandHi = viewportWidth * 0.64;
  const candXs: number[] = [];
  const addCandidateX = (x: number): void => {
    if (!Number.isFinite(x) || x < bandLo || x > bandHi) return;
    if (candXs.some((existing) => Math.abs(existing - x) < 0.5)) return;
    candXs.push(x);
  };
  addCandidateX(mid);

  const lineCrossesX = (bars: ReadonlyArray<HorizBar>, x: number): boolean => {
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      if (b.left < x && b.right > x) return true;
      if (i > 0 && bars[i - 1].right <= x && b.left >= x && b.left - bars[i - 1].right < 10) {
        return true;
      }
    }
    return false;
  };

  for (const bars of allLinesBars) {
    for (let i = 1; i < bars.length; i++) {
      const gStart = bars[i - 1].right;
      const gEnd = bars[i].left;
      const w = gEnd - gStart;
      if (w >= 10 && gEnd >= bandLo && gStart <= bandHi) {
        addCandidateX(
          w >= 20 ? Math.max(gStart + 10, Math.min(gEnd - 10, mid)) : (gStart + gEnd) * 0.5,
        );
      }
    }
  }

  const nonMidIntervals: Array<{ left: number; right: number }> = [];
  for (const bars of allLinesBars) {
    if (lineCrossesX(bars, mid)) continue;
    for (const b of bars) {
      nonMidIntervals.push({ left: b.left, right: b.right });
    }
  }
  nonMidIntervals.sort((a, b) => a.left - b.left);
  const mergedNonMid: Array<{ left: number; right: number }> = [];
  for (const iv of nonMidIntervals) {
    const prev = mergedNonMid[mergedNonMid.length - 1];
    if (prev && iv.left <= prev.right) {
      prev.right = Math.max(prev.right, iv.right);
    } else {
      mergedNonMid.push({ left: iv.left, right: iv.right });
    }
  }
  for (let i = 1; i < mergedNonMid.length; i++) {
    const gStart = mergedNonMid[i - 1].right;
    const gEnd = mergedNonMid[i].left;
    const w = gEnd - gStart;
    if (w >= 10 && gEnd >= bandLo && gStart <= bandHi) {
      addCandidateX(
        w >= 20 ? Math.max(gStart + 10, Math.min(gEnd - 10, mid)) : (gStart + gEnd) * 0.5,
      );
    }
  }

  const isNearInnerSplit = (b: HorizBar): boolean =>
    b.isPureTag &&
    Math.min(b.prevGap, b.nextGap) >= 12 &&
    Math.max(b.prevGap, b.nextGap) >= 20 &&
    b.left >= viewportWidth * 0.32 &&
    b.right <= viewportWidth * 0.68;

  const isCenteredNonMathHeader = (bars: ReadonlyArray<HorizBar>): boolean => {
    if (bars.length !== 1) return false;
    const b = bars[0];
    return (
      !b.hasMathRel &&
      b.right - b.left <= viewportWidth * 0.4 &&
      Math.abs(b.center - mid) <= viewportWidth * 0.08
    );
  };

  let bestWinner: {
    x: number;
    bodyCrossingLines: number;
    crossingLines: number;
    twoSidedLines: number;
    midDist: number;
    effGap: number;
  } | null = null;

  for (const candX of candXs) {
    let bodyCrossingLines = 0;
    let crossingLines = 0;
    let wideSpanningCrossings = 0;
    let crossingHasMathRel = false;
    let cleanLines = 0;
    let cleanMinLeft = Number.POSITIVE_INFINITY;
    let cleanMaxRight = Number.NEGATIVE_INFINITY;
    let minCleanGap = Number.POSITIVE_INFINITY;
    let hasLeftBody = false;
    let hasRightBody = false;
    const cleanBarsList: HorizBar[][] = [];

    for (const bars of allLinesBars) {
      if (lineCrossesX(bars, candX)) {
        crossingLines += 1;
        if (!isCenteredNonMathHeader(bars)) {
          bodyCrossingLines += 1;
        }
        for (let i = 0; i < bars.length; i++) {
          const b = bars[i];
          const spansDirectly = b.left < candX && b.right > candX;
          const bridgesTightGap =
            (i > 0 && bars[i - 1].right <= candX && b.left >= candX && b.left - bars[i - 1].right < 10) ||
            (i + 1 < bars.length &&
              b.right <= candX &&
              bars[i + 1].left >= candX &&
              bars[i + 1].left - b.right < 10);
          if (
            spansDirectly &&
            b.left < viewportWidth * 0.35 &&
            b.right > viewportWidth * 0.65 &&
            b.right - b.left > viewportWidth * 0.4
          ) {
            wideSpanningCrossings += 1;
          }
          if ((spansDirectly || bridgesTightGap) && b.hasMathRel) {
            crossingHasMathRel = true;
          }
        }
        continue;
      }

      cleanLines += 1;
      cleanBarsList.push(bars);
      for (const b of bars) {
        cleanMinLeft = Math.min(cleanMinLeft, b.left);
        cleanMaxRight = Math.max(cleanMaxRight, b.right);
        if (b.isPureTag) continue;
        if (b.center < candX && b.left < viewportWidth * 0.45) hasLeftBody = true;
        if (b.center >= candX && b.right > viewportWidth * 0.55) hasRightBody = true;
      }
      const leftBars = bars.filter((b) => b.right <= candX);
      const rightBars = bars.filter((b) => b.left >= candX);
      if (leftBars.length > 0 && rightBars.length > 0) {
        minCleanGap = Math.min(minCleanGap, rightBars[0].left - leftBars[leftBars.length - 1].right);
      }
    }

    if (cleanLines === 0 || !hasLeftBody || !hasRightBody) {
      continue;
    }
    if (
      cleanLines < 2 &&
      minCleanGap < 14 &&
      cleanMaxRight - cleanMinLeft < viewportWidth * 0.4
    ) {
      continue;
    }

    let twoSidedLines = 0;
    let hasInnerMarginTag = false;
    for (const bars of cleanBarsList) {
      const leftBars = bars.filter((b) => b.center < candX);
      const rightBars = bars.filter((b) => b.center >= candX);
      const leftHasBody = leftBars.some((b) => !b.isPureTag);
      const rightHasBody = rightBars.some((b) => !b.isPureTag);
      if (
        (leftHasBody && (rightHasBody || rightBars.some(isNearInnerSplit))) ||
        (rightHasBody && (leftHasBody || leftBars.some(isNearInnerSplit)))
      ) {
        twoSidedLines += 1;
      }
      for (let i = 0; i < bars.length; i++) {
        const b = bars[i];
        if (!b.isPureTag || Math.min(b.prevGap, b.nextGap) < 12 || Math.max(b.prevGap, b.nextGap) < 20) continue;
        const bodyBefore = bars.slice(0, i).some((o) => !o.isPureTag);
        const bodyAfter = bars.slice(i + 1).some((o) => !o.isPureTag);
        const oppositeHasBody = b.center < candX ? rightHasBody || hasRightBody : leftHasBody || hasLeftBody;
        if (
          (bodyBefore && bodyAfter) ||
          (b.left >= viewportWidth * 0.32 && b.right <= viewportWidth * 0.68 && oppositeHasBody)
        ) {
          hasInnerMarginTag = true;
        }
      }
    }

    const accepted =
      (hasInnerMarginTag && (wideSpanningCrossings === 0 || twoSidedLines >= 1)) ||
      (twoSidedLines > wideSpanningCrossings &&
        (twoSidedLines >= 2 ||
          crossingLines === 0 ||
          (wideSpanningCrossings === 0 && cleanLines > crossingLines && !crossingHasMathRel)));
    if (!accepted) {
      continue;
    }

    const midDist = Math.abs(candX - mid);
    const effGap = Number.isFinite(minCleanGap) ? minCleanGap : 0;
    const isBetter =
      bestWinner === null ||
      bodyCrossingLines < bestWinner.bodyCrossingLines ||
      (bodyCrossingLines === bestWinner.bodyCrossingLines &&
        (twoSidedLines > bestWinner.twoSidedLines ||
          (twoSidedLines === bestWinner.twoSidedLines &&
            (midDist < bestWinner.midDist - 1e-6 ||
              (Math.abs(midDist - bestWinner.midDist) <= 1e-6 &&
                (crossingLines < bestWinner.crossingLines ||
                  (crossingLines === bestWinner.crossingLines && effGap > bestWinner.effGap)))))));
    if (isBetter) {
      bestWinner = { x: candX, bodyCrossingLines, crossingLines, twoSidedLines, midDist, effGap };
    }
  }

  return bestWinner ? bestWinner.x : null;
}

/**
 * Tokenize PDF text spans for mathematical formulas, preserving atomic variables,
 * Greek letters, math operators/relations, and right/left equation tags without
 * merging bases with sub/superscripts.
 */
export function buildPdfMathTokens(
  pageData: PdfPageTextData,
  displayMathContext = false,
  opts?: BuildPdfMathTokenOptions,
): PdfMathToken[] {
  if (!pageData || !pageData.spans || pageData.spans.length === 0) {
    return [];
  }

  const unrot = toUnrotatedPageData(pageData);
  const filteredSpans = filterDecorativePdfSpans(unrot.spans);
  if (filteredSpans.length === 0) return [];

  const visualLines = groupSpansIntoLines(filteredSpans);
  if (visualLines.length === 0) return [];

  const allowTags = opts?.allowEquationTags ?? true;
  const allowIsolatedTags =
    (opts?.allowIsolatedMarginTags ?? allowTags) && allowTags && displayMathContext;
  const literalParenTags = opts?.literalParenTags;
  const multiChunkLiteralParenTags = opts?.multiChunkLiteralParenTags;
  const explicitTagLabels = opts?.explicitTagLabels;
  const tokens: PdfMathToken[] = [];
  interface TagCandidateInfo {
    trimStart: number;
    trimEnd: number;
    rawTrimmed: string;
    isCustomTag: boolean;
    chunkLeft: number;
    chunkRight: number;
    multiChunkSeparated: boolean;
  }
  interface ColumnSliceState {
    colId: 0 | 1;
    chunks: MathRunChunk[];
    tagInfos: Array<TagCandidateInfo | null>;
    tagIndices: Set<number>;
  }
  const confirmedTagMarginsByCol: [
    Array<{ left: number; right: number }>,
    Array<{ left: number; right: number }>,
  ] = [[], []];
  interface LineBodyBound {
    colId: 0 | 1;
    baselineY: number;
    minLeft: number;
    maxRight: number;
    isWideProse: boolean;
  }
  const bodySegmentsByLine: LineBodyBound[][] = [];

  const getTagCandidateInfo = (
    chunk: MathRunChunk,
    chunks: ReadonlyArray<MathRunChunk>,
    cIdx: number,
    sliceBoundaryOpts?: { colId: 0 | 1; prevOuterRight?: number; nextOuterLeft?: number },
  ): TagCandidateInfo | null => {
    const len = chunk.chars.length;
    let trimStart = 0;
    while (trimStart < len && WHITESPACE_CHAR_RE.test(chunk.chars[trimStart].char)) trimStart++;
    let trimEnd = len;
    while (trimEnd > trimStart && WHITESPACE_CHAR_RE.test(chunk.chars[trimEnd - 1].char)) trimEnd--;
    const rawTrimmed = chunk.chars
      .slice(trimStart, trimEnd)
      .map((c) => c.char)
      .join('');
    const isNumericTag = /^\(\d+(?:\.\d+)*[a-z]?\)$/i.test(rawTrimmed);
    const isCustomTag =
      !isNumericTag &&
      Boolean(
        explicitTagLabels &&
          explicitTagLabels.size > 0 &&
          explicitTagLabels.has(normalizeEquationTagText(rawTrimmed)),
      );
    if (!isNumericTag && !isCustomTag) {
      return null;
    }
    const chunkLeft = chunk.charXs[trimStart] ?? chunk.charXs[0];
    const chunkRight = chunk.charXs[trimEnd] ?? chunk.right;
    const leftGap = cIdx > 0 ? chunkLeft - chunks[cIdx - 1].right : Number.POSITIVE_INFINITY;
    const rightGap =
      cIdx + 1 < chunks.length ? chunks[cIdx + 1].charXs[0] - chunkRight : Number.POSITIVE_INFINITY;
    const isInnerMarginTagPos =
      Number.isFinite(unrot.viewportWidth) &&
      unrot.viewportWidth >= 200 &&
      chunkLeft >= unrot.viewportWidth * 0.32 &&
      chunkRight <= unrot.viewportWidth * 0.68;
    const crossColRightOuter =
      sliceBoundaryOpts?.colId === 0 &&
      cIdx === chunks.length - 1 &&
      sliceBoundaryOpts.nextOuterLeft !== undefined &&
      isInnerMarginTagPos &&
      leftGap >= 12 &&
      sliceBoundaryOpts.nextOuterLeft - chunkRight >= 32;
    const crossColLeftOuter =
      sliceBoundaryOpts?.colId === 1 &&
      cIdx === 0 &&
      sliceBoundaryOpts.prevOuterRight !== undefined &&
      isInnerMarginTagPos &&
      rightGap >= 12 &&
      chunkLeft - sliceBoundaryOpts.prevOuterRight >= 32;
    const multiChunkSeparated =
      chunks.length >= 2 &&
      ((cIdx === chunks.length - 1 && leftGap >= 32) ||
        (cIdx === 0 && rightGap >= 32) ||
        (leftGap >= 32 && rightGap >= 32) ||
        (cIdx > 0 &&
          cIdx < chunks.length - 1 &&
          isInnerMarginTagPos &&
          Math.max(leftGap, rightGap) >= 32 &&
          Math.min(leftGap, rightGap) >= 12) ||
        crossColRightOuter ||
        crossColLeftOuter);
    return {
      trimStart,
      trimEnd,
      rawTrimmed,
      isCustomTag,
      chunkLeft,
      chunkRight,
      multiChunkSeparated,
    };
  };

  const rawChunksByLine: MathRunChunk[][] = [];
  for (let lineIdx = 0; lineIdx < visualLines.length; lineIdx++) {
    const line = visualLines[lineIdx];
    const lineSpans = [...line.spans].sort((a, b) => {
      if (Math.abs(a.left - b.left) > 0.2) return a.left - b.left;
      return a.top - b.top;
    });

    const rawChunks: MathRunChunk[] = [];
    let current: MathRunChunk | null = null;
    let sawWhitespaceSpan = false;

    for (const span of lineSpans) {
      const spanTrimmed = span.str.trim();
      if (spanTrimmed.length === 0) {
        sawWhitespaceSpan = true;
        continue;
      }

      const { chars, charXs, rotated, charOffsets } = expandSpanChars(span);
      if (chars.length === 0) continue;

      const spanHeight = Math.max(0, span.height);
      const spanBottom = span.top + spanHeight;
      const spanRight = span.left + Math.max(0, span.width);
      const curAsciiOnly = ASCII_LETTER_ONLY_SPAN_RE.test(span.str);
      const curStartsUpper = /^[A-Z]/.test(span.str);
      const rotatedSpan =
        rotated && charOffsets ? { span, rot: rotated, charOffsets } : undefined;

      if (current !== null) {
        const prevChunk: MathRunChunk = current;
        const curAvgH = prevChunk.spanCount > 0 ? prevChunk.heightSum / prevChunk.spanCount : 10;
        const avgH = Math.max(1, 0.5 * (curAvgH + spanHeight) || 10);
        const gap = span.left - prevChunk.right;
        const mergeLimit = Math.max(0.9, 0.18 * avgH);
        const overlapLimit = -Math.max(4, 0.5 * avgH);
        const sameHeightBand =
          prevChunk.lastSpanHeight > 0 &&
          spanHeight > 0 &&
          Math.min(prevChunk.lastSpanHeight, spanHeight) >
            0.78 * Math.max(prevChunk.lastSpanHeight, spanHeight);
        const sameBaseline = Math.abs(span.baselineY - prevChunk.lastSpanBaselineY) <= 1.8;

        if (
          !rotatedSpan &&
          !prevChunk.rotatedSpan &&
          !sawWhitespaceSpan &&
          gap <= mergeLimit &&
          gap >= overlapLimit &&
          sameHeightBand &&
          sameBaseline &&
          prevChunk.lastSpanAsciiLettersOnly &&
          curAsciiOnly &&
          !curStartsUpper
        ) {
          appendChunkChars(prevChunk, chars, charXs, span);
          prevChunk.lastSpanHeight = spanHeight;
          prevChunk.lastSpanBaselineY = span.baselineY;
          prevChunk.lastSpanAsciiLettersOnly = curAsciiOnly;
          sawWhitespaceSpan = false;
          continue;
        }

        const gutterThreshold = Math.max(24, 3.8 * avgH);
        rawChunks.push(prevChunk);
        current = {
          chars,
          charXs,
          top: span.top,
          bottom: spanBottom,
          right: spanRight,
          heightSum: spanHeight,
          spanCount: 1,
          gutterBefore: gap > gutterThreshold,
          lastSpanHeight: spanHeight,
          lastSpanBaselineY: span.baselineY,
          lastSpanAsciiLettersOnly: curAsciiOnly,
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
          heightSum: spanHeight,
          spanCount: 1,
          gutterBefore: false,
          lastSpanHeight: spanHeight,
          lastSpanBaselineY: span.baselineY,
          lastSpanAsciiLettersOnly: curAsciiOnly,
          rotatedSpan,
        };
        sawWhitespaceSpan = false;
      }
    }

    if (current !== null) {
      rawChunks.push(current);
    }
    rawChunksByLine.push(rawChunks);
  }

  const colSplitX = detectPageColumnSplitX(
    rawChunksByLine.map((lineChunks) =>
      lineChunks.map((ch) => ({
        left: ch.charXs[0] ?? ch.right,
        right: ch.right,
        text: ch.chars.map((c) => c.char).join(''),
      })),
    ),
    unrot.viewportWidth,
    explicitTagLabels,
  );

  const preSlicesByLine: Array<
    Array<{
      colId: 0 | 1;
      chunks: MathRunChunk[];
      tagInfos: Array<TagCandidateInfo | null>;
      sliceBoundary?: { colId: 0 | 1; prevOuterRight?: number; nextOuterLeft?: number };
    }>
  > = [];
  const bodyEdgesByCol: [
    Array<{ lineIdx: number; left: number }>,
    Array<{ lineIdx: number; left: number }>,
  ] = [[], []];

  for (let lineIdx = 0; lineIdx < rawChunksByLine.length; lineIdx++) {
    const rawChunks = rawChunksByLine[lineIdx];
    const lineSlices: Array<{
      colId: 0 | 1;
      chunks: MathRunChunk[];
      tagInfos: Array<TagCandidateInfo | null>;
      sliceBoundary?: { colId: 0 | 1; prevOuterRight?: number; nextOuterLeft?: number };
    }> = [];

    const pushSlice = (
      colId: 0 | 1,
      rawSlice: MathRunChunk[],
      sliceBoundaryOpts?: { colId: 0 | 1; prevOuterRight?: number; nextOuterLeft?: number },
    ): void => {
      if (rawSlice.length === 0) return;
      const chunks =
        allowTags && explicitTagLabels && explicitTagLabels.size > 0 && rawSlice.length >= 2
          ? mergeExplicitMarginTagChunks(rawSlice, explicitTagLabels)
          : rawSlice;
      const tagInfos = chunks.map((ch, cIdx) =>
        getTagCandidateInfo(ch, chunks, cIdx, sliceBoundaryOpts),
      );
      lineSlices.push({ colId, chunks, tagInfos, sliceBoundary: sliceBoundaryOpts });
      for (let m = 0; m < chunks.length; m++) {
        const isPotentialSeparatedTag =
          chunks.length === 1 ? tagInfos[0] !== null : Boolean(tagInfos[m]?.multiChunkSeparated);
        if (!isPotentialSeparatedTag) {
          bodyEdgesByCol[colId].push({
            lineIdx,
            left: chunks[m].charXs[0] ?? chunks[m].right,
          });
        }
      }
    };

    if (colSplitX !== null) {
      const leftChunks: MathRunChunk[] = [];
      const rightChunks: MathRunChunk[] = [];
      for (const ch of rawChunks) {
        const chLeft = ch.charXs[0] ?? ch.right;
        const chCenter = (chLeft + ch.right) * 0.5;
        if (chCenter < colSplitX) leftChunks.push(ch);
        else rightChunks.push(ch);
      }
      const nextOuterLeft =
        rightChunks.length > 0 ? (rightChunks[0].charXs[0] ?? rightChunks[0].right) : undefined;
      const prevOuterRight =
        leftChunks.length > 0 ? leftChunks[leftChunks.length - 1].right : undefined;
      pushSlice(0, leftChunks, { colId: 0, nextOuterLeft });
      pushSlice(1, rightChunks, { colId: 1, prevOuterRight });
    } else {
      pushSlice(0, rawChunks);
    }

    preSlicesByLine.push(lineSlices);
  }

  const colSlicesByLine: ColumnSliceState[][] = [];
  for (let lineIdx = 0; lineIdx < visualLines.length; lineIdx++) {
    const line = visualLines[lineIdx];
    const lineStates: ColumnSliceState[] = [];
    const colBounds: LineBodyBound[] = [];

    for (const slice of preSlicesByLine[lineIdx]) {
      const { colId, chunks, tagInfos, sliceBoundary } = slice;
      const tagIndices = new Set<number>();

      const hasRightTagInSameColumn = (leftIdx: number): boolean => {
        const leftTag = tagInfos[leftIdx];
        if (!leftTag) return false;
        const leftSharesBodyEdge = bodyEdgesByCol[colId].some(
          (b) => b.lineIdx !== lineIdx && Math.abs(b.left - leftTag.chunkLeft) <= 16,
        );

        for (let k = leftIdx + 1; k < chunks.length; k++) {
          const rightTag = tagInfos[k];
          if (!rightTag?.multiChunkSeparated) continue;
          let sameCol = true;
          let prevBodyRight: number | null = null;
          let bodyMinLeft = Number.POSITIVE_INFINITY;
          let bodyMaxRight = Number.NEGATIVE_INFINITY;
          for (let m = leftIdx + 1; m < k; m++) {
            if (tagInfos[m]?.multiChunkSeparated) continue;
            const mLeft = chunks[m].charXs[0] ?? chunks[m].right;
            if (prevBodyRight !== null && mLeft - prevBodyRight > 36) {
              sameCol = false;
              break;
            }
            bodyMinLeft = Math.min(bodyMinLeft, mLeft);
            bodyMaxRight = Math.max(bodyMaxRight, chunks[m].right);
            prevBodyRight = chunks[m].right;
          }
          if (!sameCol || prevBodyRight === null) continue;

          if (Number.isFinite(unrot.viewportWidth) && unrot.viewportWidth > 0) {
            const W = unrot.viewportWidth;
            const leftLower = leftTag.rawTrimmed.toLowerCase();
            const leftIsLiteral = Boolean(
              literalParenTags?.has(leftLower) || multiChunkLiteralParenTags?.has(leftLower),
            );
            if (colSplitX === null) {
              const leftGap = bodyMinLeft - leftTag.chunkRight;
              const rightGap = rightTag.chunkLeft - bodyMaxRight;
              const rightColLeqno =
                rightTag.chunkLeft > W * 0.5 && rightTag.chunkRight < W * 0.65;
              const innerLeftVsRightBody =
                leftTag.chunkLeft >= W * 0.32 &&
                leftTag.chunkRight <= W * 0.52 &&
                bodyMinLeft > W * 0.52;
              const leftColVsIsolatedRightTag =
                bodyMaxRight < W * 0.48 &&
                rightTag.chunkLeft > W * 0.55 &&
                rightGap > W * 0.35 &&
                rightGap >= 2.0 * Math.max(leftGap, 1) &&
                !leftIsLiteral &&
                !leftSharesBodyEdge;
              const isolatedLeftTagVsRightCol =
                leftTag.chunkRight < W * 0.45 &&
                bodyMinLeft > W * 0.52 &&
                leftGap > W * 0.35 &&
                leftGap >= 2.0 * Math.max(rightGap, 1) &&
                !leftIsLiteral &&
                !leftSharesBodyEdge;
              if (
                rightColLeqno ||
                innerLeftVsRightBody ||
                leftColVsIsolatedRightTag ||
                isolatedLeftTagVsRightCol
              ) {
                continue;
              }
            } else {
              const innerMarginForPrevCol =
                colId === 1 &&
                leftIdx === 0 &&
                sliceBoundary?.prevOuterRight !== undefined &&
                leftTag.chunkLeft >= W * 0.32 &&
                leftTag.chunkRight <= W * 0.68 &&
                rightTag.chunkLeft > W * 0.68 &&
                !leftIsLiteral &&
                !leftSharesBodyEdge;
              const outerLeftVsInnerMarginForNextCol =
                colId === 0 &&
                leftIdx === 0 &&
                sliceBoundary?.nextOuterLeft !== undefined &&
                leftTag.chunkRight < W * 0.32 &&
                rightTag.chunkLeft >= W * 0.32 &&
                rightTag.chunkRight <= W * 0.68 &&
                !leftIsLiteral &&
                !leftSharesBodyEdge;
              if (innerMarginForPrevCol || outerLeftVsInnerMarginForNextCol) {
                continue;
              }
            }
          }

          return true;
        }
        return false;
      };

      if (allowTags && chunks.length >= 2) {
        for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
          const ti = tagInfos[cIdx];
          if (!ti || !ti.multiChunkSeparated) continue;
          const atColumnLeftEdge =
            cIdx === 0 || (chunks[cIdx].charXs[0] ?? chunks[cIdx].right) - chunks[cIdx - 1].right > 36;
          const tiLower = ti.rawTrimmed.toLowerCase();
          if (
            atColumnLeftEdge &&
            hasRightTagInSameColumn(cIdx) &&
            (ti.isCustomTag ||
              literalParenTags?.has(tiLower) ||
              multiChunkLiteralParenTags?.has(tiLower))
          ) {
            continue;
          }
          tagIndices.add(cIdx);
          confirmedTagMarginsByCol[colId].push({ left: ti.chunkLeft, right: ti.chunkRight });
        }
      }

      lineStates.push({ colId, chunks, tagInfos, tagIndices });

      let segMinLeft = Number.POSITIVE_INFINITY;
      let segMaxRight = Number.NEGATIVE_INFINITY;
      let segLongWordCount = 0;
      let segHasRel = false;
      let segHasBodyChunk = false;
      let prevSegRight: number | null = null;

      const flushColBound = (): void => {
        if (segHasBodyChunk && Number.isFinite(segMinLeft) && Number.isFinite(segMaxRight)) {
          const segW = segMaxRight - segMinLeft;
          const isWideProse =
            Number.isFinite(unrot.viewportWidth) &&
            unrot.viewportWidth > 0 &&
            segW > unrot.viewportWidth * 0.3 &&
            segLongWordCount >= 4 &&
            !segHasRel;
          colBounds.push({
            colId,
            baselineY: line.baselineY,
            minLeft: segMinLeft,
            maxRight: segMaxRight,
            isWideProse,
          });
        }
        segMinLeft = Number.POSITIVE_INFINITY;
        segMaxRight = Number.NEGATIVE_INFINITY;
        segLongWordCount = 0;
        segHasRel = false;
        segHasBodyChunk = false;
      };

      for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
        if (tagIndices.has(cIdx)) continue;
        if (chunks.length === 1 && tagInfos[0] !== null) continue;
        const ch = chunks[cIdx];
        const chLeft = ch.charXs[0] ?? ch.right;
        if (prevSegRight !== null && chLeft - prevSegRight > 36) {
          flushColBound();
        }
        segHasBodyChunk = true;
        segMinLeft = Math.min(segMinLeft, chLeft);
        segMaxRight = Math.max(segMaxRight, ch.right);
        prevSegRight = ch.right;
        const rawStr = ch.chars.map((c) => foldMathChar(c.char)).join('');
        for (const rel of RELATION_SYMBOLS) {
          if (rawStr.includes(rel)) {
            segHasRel = true;
            break;
          }
        }
        const wordsInChunk = rawStr.match(/[A-Za-z]{3,}/g);
        if (wordsInChunk) {
          segLongWordCount += wordsInChunk.length;
        }
      }
      flushColBound();
    }

    colSlicesByLine.push(lineStates);
    bodySegmentsByLine.push(colBounds);
  }

  for (let lineIdx = 0; lineIdx < visualLines.length; lineIdx++) {
    const line = visualLines[lineIdx];
    let pendingGutter = false;

    for (const slice of colSlicesByLine[lineIdx]) {
      const { colId, chunks, tagInfos, tagIndices } = slice;
      const confirmedMargins = confirmedTagMarginsByCol[colId];
      const hasViewportW = Number.isFinite(unrot.viewportWidth) && unrot.viewportWidth > 0;
      const colStart = colSplitX !== null && colId === 1 ? colSplitX : 0;
      const colEnd =
        colSplitX !== null
          ? colId === 0
            ? colSplitX
            : hasViewportW
              ? unrot.viewportWidth
              : colSplitX
          : hasViewportW
            ? unrot.viewportWidth
            : 0;
      const colSpan = Math.max(0, colEnd - colStart);

      for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
        const chunk = chunks[cIdx];
        if (chunk.gutterBefore) {
          pendingGutter = true;
        }

        const len = chunk.chars.length;
        const chunkHeight = Math.max(0, chunk.bottom - chunk.top);

        const tagInfo = tagInfos[cIdx];
        if (tagInfo && allowTags) {
          let separatedOnLine = false;
          if (chunks.length >= 2) {
            separatedOnLine = tagIndices.has(cIdx);
          } else if (allowIsolatedTags) {
            const rawLower = tagInfo.rawTrimmed.toLowerCase();
            const isLiteralInSource = Boolean(literalParenTags?.has(rawLower));
            const inRightMargin =
              colSpan > 0 && tagInfo.chunkLeft > colStart + colSpan * 0.65;
            const inLeftMargin =
              colSpan > 0 && tagInfo.chunkRight < colStart + colSpan * 0.35;
            const matchesConfirmedMargin = confirmedMargins.some(
              (m) =>
                Math.abs(tagInfo.chunkLeft - m.left) <= 12 ||
                Math.abs(tagInfo.chunkRight - m.right) <= 12,
            );
            const nearbyFormulaBounds: LineBodyBound[] = [];
            for (let otherIdx = 0; otherIdx < bodySegmentsByLine.length; otherIdx++) {
              if (otherIdx === lineIdx) continue;
              for (const b of bodySegmentsByLine[otherIdx]) {
                if (colSplitX !== null && b.colId !== colId) continue;
                if (!b.isWideProse && Math.abs(b.baselineY - line.baselineY) <= 80) {
                  nearbyFormulaBounds.push(b);
                }
              }
            }
            const overlapsNearbyFormula = nearbyFormulaBounds.some(
              (b) => b.minLeft < tagInfo.chunkRight + 24 && b.maxRight > tagInfo.chunkLeft - 24,
            );
            const inLocalRightMargin =
              !overlapsNearbyFormula &&
              nearbyFormulaBounds.some(
                (b) =>
                  tagInfo.chunkLeft - b.maxRight >= 32 &&
                  tagInfo.chunkLeft - b.minLeft <= 320,
              );
            const inLocalLeftMargin =
              !overlapsNearbyFormula &&
              nearbyFormulaBounds.some(
                (b) =>
                  b.minLeft - tagInfo.chunkRight >= 32 &&
                  b.maxRight - tagInfo.chunkRight <= 320,
              );
            const sharesLeftFormulaEdge =
              !matchesConfirmedMargin &&
              nearbyFormulaBounds.some(
                (b) =>
                  b.minLeft <= tagInfo.chunkRight + 16 &&
                  b.maxRight >= tagInfo.chunkLeft - 24,
              );
            separatedOnLine =
              matchesConfirmedMargin ||
              (!isLiteralInSource &&
                (inRightMargin ||
                  inLocalRightMargin ||
                  ((inLeftMargin || inLocalLeftMargin) && !sharesLeftFormulaEdge)));
          }

          if (separatedOnLine) {
            const tagCharXs = chunk.chars.length > 0
              ? chunk.charXs.slice(tagInfo.trimStart, tagInfo.trimEnd + 1)
              : [];
            const left = tagCharXs[0];
            const width = Math.max(0, tagCharXs[tagCharXs.length - 1] - left);
            tokens.push({
              text: tagInfo.rawTrimmed,
              norm: tagInfo.isCustomTag
                ? normalizeEquationTagText(tagInfo.rawTrimmed)
                : tagInfo.rawTrimmed.replace(/[()]/g, '').toLowerCase(),
              rawSym: tagInfo.rawTrimmed,
              isEquationTag: true,
              left,
              top: chunk.top,
              width,
              height: chunkHeight,
              baselineY: line.baselineY,
              lineIndex: lineIdx,
              wordIndex: tokens.length,
              gutterBefore: pendingGutter,
              charXs: tagCharXs,
            });
            pendingGutter = false;
            continue;
          }
        }

        const emitChunkSlice = (
          start: number,
          end: number,
          text: string,
          norm: string,
          rawSym: string,
          isMathSym: boolean,
          subAtoms?: PdfMathToken[],
        ): void => {
          if (!norm) return;
          const geom = buildChunkSliceGeometry(chunk, start, end);
          let uniformFont: string | undefined;
          for (let ci = start; ci < end; ci++) {
            const f = chunk.chars[ci]?.fontName;
            if (!f) {
              uniformFont = undefined;
              break;
            }
            if (uniformFont === undefined) {
              uniformFont = f;
            } else if (uniformFont !== f) {
              uniformFont = undefined;
              break;
            }
          }
          const tok: PdfMathToken = {
            text,
            norm,
            rawSym,
            isMathSym,
            left: geom.left,
            top: geom.top,
            width: geom.width,
            height: geom.height,
            baselineY: line.baselineY,
            lineIndex: lineIdx,
            wordIndex: tokens.length,
            gutterBefore: pendingGutter,
            charXs: geom.charXs,
          };
          if (uniformFont) {
            tok.fontName = uniformFont;
          }
          if (geom.charOffsets) {
            tok.dirX = geom.dirX;
            tok.dirY = geom.dirY;
            tok.advanceOriginX = geom.advanceOriginX;
            tok.advanceOriginY = geom.advanceOriginY;
            tok.charOffsets = geom.charOffsets;
          }
          if (subAtoms && subAtoms.length > 0) {
            tok.subAtoms = subAtoms;
          }
          tokens.push(tok);
          pendingGutter = false;
        };

        const isMathRunLetterAt = (idx: number): boolean => {
          if (idx < 0 || idx >= len) return false;
          const raw = chunk.chars[idx].char;
          if (DIGIT_RE.test(raw) || WHITESPACE_CHAR_RE.test(raw)) return false;
          const folded = foldMathChar(raw);
          if (GREEK_CHAR_RE.test(folded) || MATH_SYMBOL_CHARS.has(folded)) return false;
          return LETTER_RE.test(folded) || COMBINING_MARK_RE.test(raw);
        };

        let i = 0;
        while (i < len) {
          const rawCh = chunk.chars[i].char;
          if (WHITESPACE_CHAR_RE.test(rawCh)) {
            i++;
            continue;
          }

          if (DIGIT_RE.test(rawCh)) {
            const start = i;
            i++;
            while (i < len) {
              const c = chunk.chars[i].char;
              if (DIGIT_RE.test(c)) {
                i++;
                continue;
              }
              if (c === '.' && i + 1 < len && DIGIT_RE.test(chunk.chars[i + 1].char)) {
                i++;
                continue;
              }
              break;
            }
            const rawText = chunk.chars.slice(start, i).map((c) => c.char).join('');
            const norm = normalizeMatchKey(rawText);
            emitChunkSlice(start, i, rawText, norm, rawText, false);
            continue;
          }

          const folded = foldMathChar(rawCh);
          if (GREEK_CHAR_RE.test(folded) || MATH_SYMBOL_CHARS.has(folded)) {
            emitChunkSlice(i, i + 1, rawCh, folded.toLowerCase(), folded, true);
            i++;
            continue;
          }

          if (LETTER_RE.test(folded) || COMBINING_MARK_RE.test(rawCh)) {
            const start = i;
            i++;
            while (i < len) {
              if (isMathRunLetterAt(i)) {
                i++;
                continue;
              }
              if (!displayMathContext && chunk.chars[i].char === "'" && isMathRunLetterAt(i + 1)) {
                i++;
                continue;
              }
              break;
            }

            const runText = chunk.chars.slice(start, i).map((c) => c.char).join('');
            const isAsciiRun = ASCII_LETTER_ONLY_SPAN_RE.test(runText);
            const norm = normalizeMatchKey(runText);
            let subAtoms: PdfMathToken[] | undefined;
            if (isAsciiRun && runText.length >= 2 && runText.length <= 32) {
              const parentWordIdx = tokens.length;
              subAtoms = [];
              for (let k = start; k < i; k++) {
                const ch = chunk.chars[k].char;
                const geom = buildChunkSliceGeometry(chunk, k, k + 1);
                const atom: PdfMathToken = {
                  text: ch,
                  norm: ch.toLowerCase(),
                  rawSym: ch,
                  isMathSym: false,
                  isSubAtom: true,
                  left: geom.left,
                  top: geom.top,
                  width: geom.width,
                  height: geom.height,
                  baselineY: line.baselineY,
                  lineIndex: lineIdx,
                  wordIndex: parentWordIdx,
                  gutterBefore: k === start ? pendingGutter : false,
                  charXs: geom.charXs,
                };
                if (chunk.chars[k]?.fontName) {
                  atom.fontName = chunk.chars[k].fontName;
                }
                if (geom.charOffsets) {
                  atom.dirX = geom.dirX;
                  atom.dirY = geom.dirY;
                  atom.advanceOriginX = geom.advanceOriginX;
                  atom.advanceOriginY = geom.advanceOriginY;
                  atom.charOffsets = geom.charOffsets;
                }
                subAtoms.push(atom);
              }
            }
            emitChunkSlice(start, i, runText, norm, runText, false, subAtoms);
            continue;
          }

          i++;
        }
      }
    }
  }

  return tokens;
}
