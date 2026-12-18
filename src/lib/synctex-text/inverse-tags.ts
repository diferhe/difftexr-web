import type { PdfSyncCaret, SyncTexRect } from '../types.ts';
import type {
  AnalyzedDisplayMathBlock,
  DisplayMathBlock,
  DisplayMathLogicalRow,
  MathRowBand,
  PdfMathToken,
  PdfWord,
  RefinedInverseTarget,
  SourceToken,
  VisualLineGroup,
} from './types.ts';
import {
  DISPLAY_MATH_ENVS,
  normalizeEquationTagText,
  readBracedEnvName,
} from './tables.ts';
import {
  clusterMathRowBands,
  countTagRowTokenEvidence,
  isSameMathToken,
  scoreMathRowAgainstLine,
} from './math-matching.ts';

export function filterItemsBySplitX<T extends { left: number; width: number }>(
  items: ReadonlyArray<T>,
  targetX: number,
  splitX: number | null,
): T[] {
  if (splitX === null) return [...items];
  const targetLeft = targetX < splitX;
  return items.filter((it) => (it.left + it.width * 0.5 < splitX) === targetLeft);
}

export function collectDisplayRowTokens(
  row: DisplayMathLogicalRow,
  tokByLine: Map<number, SourceToken[]>,
): SourceToken[] {
  const combined: SourceToken[] = [];
  for (const seg of row.segments) {
    const lineToks = tokByLine.get(seg.line);
    if (!lineToks || lineToks.length === 0) continue;
    for (const tok of lineToks) {
      if (tok.startCol >= seg.startCol && tok.startCol < seg.endCol) {
        combined.push(tok);
      }
    }
  }
  return combined;
}

export function findLogicalRowForToken(
  tok: SourceToken,
  rows: ReadonlyArray<DisplayMathLogicalRow>,
): DisplayMathLogicalRow | null {
  const ln = tok.line;
  if (ln === undefined) return null;
  for (const r of rows) {
    if (
      r.segments.some(
        (seg) => seg.line === ln && tok.startCol >= seg.startCol && tok.startCol < seg.endCol,
      )
    ) {
      return r;
    }
  }
  return rows.find((r) => r.lines.includes(ln)) ?? null;
}

export function computeDisplayBandOrdinalMap(
  bands: ReadonlyArray<MathRowBand>,
  targetBand: MathRowBand,
  logicalRows: ReadonlyArray<DisplayMathLogicalRow>,
  tokByLine: Map<number, SourceToken[]>,
  pageDisplayLines?: ReadonlyArray<number>,
): {
  ordinalMap: Map<number, number> | null;
  ordinalByRowIndex: Map<number, number> | null;
  ambiguousRow: boolean;
  constrainedLines: ReadonlySet<number> | null;
  pageLines: ReadonlySet<number> | null;
} {
  const pageLineSet =
    pageDisplayLines && pageDisplayLines.length > 0 ? new Set(pageDisplayLines) : null;
  const pageFilteredRows = pageLineSet
    ? logicalRows.filter((r) => r.lines.some((ln) => pageLineSet.has(ln)))
    : [];
  const pageLines =
    pageFilteredRows.length > 0 && pageFilteredRows.length < logicalRows.length
      ? new Set(pageFilteredRows.flatMap((r) => r.lines))
      : null;
  const maxAllScore = Math.max(
    ...logicalRows.map((r) =>
      scoreMathRowAgainstLine(targetBand.tokens, collectDisplayRowTokens(r, tokByLine)),
    ),
    0,
  );
  const maxPageScore =
    pageFilteredRows.length > 0
      ? Math.max(
          ...pageFilteredRows.map((r) =>
            scoreMathRowAgainstLine(targetBand.tokens, collectDisplayRowTokens(r, tokByLine)),
          ),
          0,
        )
      : -1;
  const pageFilteredAuthoritative =
    pageFilteredRows.length > 0 && (maxPageScore >= maxAllScore - 1e-6 || maxPageScore >= 0.6);
  const candidateRows = pageFilteredAuthoritative ? pageFilteredRows : logicalRows;
  const constrainedLines =
    pageFilteredAuthoritative && pageFilteredRows.length < logicalRows.length
      ? new Set(pageFilteredRows.flatMap((r) => r.lines))
      : null;

  if (logicalRows.length < 2) {
    return {
      ordinalMap: null,
      ordinalByRowIndex: null,
      ambiguousRow: false,
      constrainedLines,
      pageLines,
    };
  }
  const targetIdx = bands.indexOf(targetBand);
  if (targetIdx === -1) {
    return {
      ordinalMap: null,
      ordinalByRowIndex: null,
      ambiguousRow: false,
      constrainedLines,
      pageLines,
    };
  }

  const bandScore = (b: MathRowBand): number => {
    let best = 0;
    for (const r of candidateRows) {
      const s = scoreMathRowAgainstLine(b.tokens, collectDisplayRowTokens(r, tokByLine));
      if (s > best) best = s;
    }
    return best;
  };

  const bandBelongsToBlock = (b: MathRowBand): boolean =>
    b === targetBand || bandScore(b) > 0.45;

  let lo = targetIdx;
  let hi = targetIdx;
  while (lo > 0) {
    const prev = bands[lo - 1];
    const curr = bands[lo];
    if (Math.abs(curr.baselineY - prev.baselineY) > 58) break;
    if (!bandBelongsToBlock(prev)) break;
    lo--;
  }
  while (hi < bands.length - 1) {
    const next = bands[hi + 1];
    const curr = bands[hi];
    if (Math.abs(next.baselineY - curr.baselineY) > 58) break;
    if (!bandBelongsToBlock(next)) break;
    hi++;
  }

  const naturalBlockLen = hi - lo + 1;
  if (naturalBlockLen === candidateRows.length) {
    const out = new Map<number, number>();
    const outByRow = new Map<number, number>();
    if (naturalBlockLen === 1) {
      outByRow.set(candidateRows[0].rowIndex, 1);
      for (const ln of candidateRows[0].lines) {
        out.set(ln, 1);
      }
    } else {
      const bandFrac = (targetIdx - lo) / (naturalBlockLen - 1);
      for (let i = 0; i < candidateRows.length; i++) {
        const lineFrac = i / (candidateRows.length - 1);
        const weight = Math.max(0, 1 - Math.abs(bandFrac - lineFrac));
        outByRow.set(candidateRows[i].rowIndex, weight);
        for (const ln of candidateRows[i].lines) {
          const prev = out.get(ln);
          out.set(ln, prev === undefined ? weight : Math.max(prev, weight));
        }
      }
    }
    return {
      ordinalMap: out,
      ordinalByRowIndex: outByRow,
      ambiguousRow: false,
      constrainedLines,
      pageLines,
    };
  }

  const rowScores = candidateRows.map((r) =>
    scoreMathRowAgainstLine(targetBand.tokens, collectDisplayRowTokens(r, tokByLine)),
  );
  const maxScore = Math.max(...rowScores, 0);
  const tiedCount =
    maxScore > 0
      ? rowScores.filter((s) => Math.abs(s - maxScore) <= 1e-6).length
      : rowScores.length;
  return {
    ordinalMap: null,
    ordinalByRowIndex: null,
    ambiguousRow: tiedCount >= 2,
    constrainedLines,
    pageLines,
  };
}

export function displayBlockHasMultiAlignmentColumns(
  lines: ReadonlyArray<string>,
  block: DisplayMathBlock,
  analysis: AnalyzedDisplayMathBlock,
): boolean {
  for (let ln = block.startLine; ln <= block.endLine; ln++) {
    const info = analysis.byLine.get(ln);
    if (!info || info.isNonBody) continue;
    const rawLine = lines[ln - 1] ?? '';
    for (const seg of info.segments) {
      if (!seg.hasBody) continue;
      let ampersands = 0;
      let depth = 0;
      let nestedEnvDepth = 0;
      const hi = Math.min(seg.endCol, rawLine.length);
      for (let i = Math.max(0, seg.startCol); i < hi; i++) {
        const ch = rawLine[i];
        if (ch === '\\' && i + 1 < hi) {
          if (rawLine[i + 1] === 'b' && rawLine.startsWith('\\begin', i)) {
            const parsed = readBracedEnvName(rawLine, i + 6, hi);
            if (parsed) {
              if (!DISPLAY_MATH_ENVS.has(parsed.envName)) nestedEnvDepth += 1;
              i = parsed.nextPos - 1;
              continue;
            }
          } else if (rawLine[i + 1] === 'e' && rawLine.startsWith('\\end', i)) {
            const parsed = readBracedEnvName(rawLine, i + 4, hi);
            if (parsed) {
              if (!DISPLAY_MATH_ENVS.has(parsed.envName) && nestedEnvDepth > 0) nestedEnvDepth -= 1;
              i = parsed.nextPos - 1;
              continue;
            }
          }
          i += 1;
          continue;
        }
        if (ch === '{') {
          depth += 1;
        } else if (ch === '}' && depth > 0) {
          depth -= 1;
        } else if (ch === '&' && depth === 0 && nestedEnvDepth === 0) {
          ampersands += 1;
          if (ampersands >= 2) return true;
        }
      }
    }
  }
  return false;
}

export interface EquationTagResolveParams {
  clickedMathTok: PdfMathToken;
  words: ReadonlyArray<PdfWord>;
  expandedAllTokens: ReadonlyArray<PdfMathToken>;
  rowBands: ReadonlyArray<MathRowBand>;
  unrotVisualLines: ReadonlyArray<VisualLineGroup>;
  viewportWidth: number;
  pageColSplitX: number | null;
  blockHasMultiAlignmentColumns: boolean;
  displayBlock: DisplayMathBlock | null;
  displayLogicalRows: ReadonlyArray<DisplayMathLogicalRow>;
  displayPageHintLines: ReadonlySet<number> | null;
  tokensByLine: Map<number, SourceToken[]>;
  lines: ReadonlyArray<string>;
  minLine: number;
  maxLine: number;
  baseLine: number;
  baseIsPureDelimiter: boolean;
  pageDisplayLines: ReadonlyArray<number> | undefined;
  isLineNonBody: (ln: number) => boolean;
  firstNonWsFor: (ln: number) => number;
  pickBestBodyLine: (
    rowScoreByLine?: Map<number, number>,
    constrainedLines?: ReadonlySet<number> | null,
  ) => number;
  baseGeom: { clickedWordRect: SyncTexRect; clickedCaret: PdfSyncCaret };
  collapsedFallbackFor: (
    targetLine: number,
    extra?: { clickedWordRect?: SyncTexRect; clickedCaret?: PdfSyncCaret },
  ) => RefinedInverseTarget;
}

/**
 * Resolve clicking an equation margin tag (`(1)`, `(2)`, `\tag{A}`, inner-margin two-column tags)
 * to its corresponding logical equation row in source.
 */
export function resolveEquationTagInverseTarget(
  params: EquationTagResolveParams,
): RefinedInverseTarget {
  const {
    clickedMathTok,
    words,
    expandedAllTokens,
    rowBands,
    unrotVisualLines,
    viewportWidth,
    pageColSplitX,
    blockHasMultiAlignmentColumns,
    displayBlock,
    displayLogicalRows,
    displayPageHintLines,
    tokensByLine,
    lines,
    minLine,
    maxLine,
    baseLine,
    baseIsPureDelimiter,
    pageDisplayLines,
    isLineNonBody,
    firstNonWsFor,
    pickBestBodyLine,
    baseGeom,
    collapsedFallbackFor,
  } = params;

  const clickedTokCenter = clickedMathTok.left + clickedMathTok.width * 0.5;

  const isTagGeometricallyLinkedToBand = (tag: PdfMathToken, b: MathRowBand): boolean => {
    const tagTop = tag.top;
    const tagBottom = tag.top + tag.height;
    const tagCy = tag.top + tag.height * 0.5;
    const tagH = Math.max(tag.height, 8);
    const bandTop = b.top;
    const bandBottom = b.bottom;
    const bandCy = (bandTop + bandBottom) * 0.5;
    const bandH = Math.max(bandBottom - bandTop, 0);
    const dyBase = Math.abs(b.baselineY - tag.baselineY);
    const dyCy = Math.abs(bandCy - tagCy);
    const vertOverlap = Math.min(tagBottom, bandBottom) - Math.max(tagTop, bandTop);
    const minH = Math.max(1, Math.min(tagH, bandH > 0 ? bandH : tagH));
    const sameBaseline = dyBase <= 6 && tagTop <= bandBottom + 2 && tagBottom >= bandTop - 2;
    const centeredInTallBand =
      bandH > tagH * 1.35 &&
      tagCy >= bandTop &&
      tagCy <= bandBottom &&
      vertOverlap >= minH * 0.5 &&
      dyBase <= Math.min(18, bandH * 0.55) &&
      dyCy <= Math.min(14, bandH * 0.45);
    return sameBaseline || centeredInTallBand;
  };

  const tagBandDist = (tag: PdfMathToken, b: MathRowBand): number =>
    Math.abs(b.baselineY - tag.baselineY) +
    Math.abs((b.top + b.bottom) * 0.5 - (tag.top + tag.height * 0.5)) * 0.5;

  const filterTagBandToFormulaSide = (
    bandTokens: ReadonlyArray<PdfMathToken>,
    tagTok: PdfMathToken,
    activeSplitX: number | null,
  ): PdfMathToken[] => {
    const tagCenter = tagTok.left + tagTok.width * 0.5;
    const leftSide = bandTokens.filter((t) => t.left + t.width * 0.5 < tagCenter);
    const rightSide = bandTokens.filter((t) => t.left + t.width * 0.5 >= tagCenter);
    if (leftSide.length === 0 || rightSide.length === 0) {
      return [...bandTokens];
    }
    const splitRef =
      activeSplitX ??
      pageColSplitX ??
      (Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth * 0.5 : Number.NaN);
    if (Number.isFinite(splitRef)) {
      return tagCenter < splitRef ? leftSide : rightSide;
    }
    return [...bandTokens];
  };

  const candStart = displayBlock ? displayBlock.startLine : minLine;
  const candEnd = displayBlock ? displayBlock.endLine : maxLine;
  const tagCandidateRows: DisplayMathLogicalRow[] = displayBlock
    ? displayLogicalRows.filter((r) => r.lines.some((ln) => !isLineNonBody(ln)))
    : (() => {
        const singleRows: DisplayMathLogicalRow[] = [];
        for (let ln = candStart; ln <= candEnd; ln++) {
          if (isLineNonBody(ln)) continue;
          singleRows.push({
            rowIndex: singleRows.length,
            lines: [ln],
            segments: [{ line: ln, startCol: 0, endCol: (lines[ln - 1] ?? '').length }],
            representativeLine: ln,
          });
        }
        return singleRows;
      })();
  const clickedTagNorm = normalizeEquationTagText(clickedMathTok.text);

  const solveForTagBands = (
    activeBands: ReadonlyArray<MathRowBand>,
    activeOtherTags: ReadonlyArray<PdfMathToken>,
    activeSplitX: number | null,
  ) => {
    let tagBand: MathRowBand | null = null;
    let bestTagDist = Number.POSITIVE_INFINITY;
    for (const b of activeBands) {
      if (!isTagGeometricallyLinkedToBand(clickedMathTok, b)) continue;
      const dist = tagBandDist(clickedMathTok, b);
      const claimedCloserByOther = activeOtherTags.some(
        (other) =>
          isTagGeometricallyLinkedToBand(other, b) &&
          tagBandDist(other, b) + 1.5 < dist,
      );
      if (claimedCloserByOther) continue;
      if (dist < bestTagDist) {
        bestTagDist = dist;
        tagBand = b;
      }
    }

    const rowTokens: PdfMathToken[] = tagBand
      ? filterTagBandToFormulaSide(tagBand.tokens, clickedMathTok, activeSplitX)
      : [];

    const ordinalResult = tagBand
      ? computeDisplayBandOrdinalMap(
          activeBands,
          tagBand,
          displayLogicalRows,
          tokensByLine,
          pageDisplayLines,
        )
      : null;
    const ordinalMap = ordinalResult?.ordinalMap ?? null;
    const constrainedLines = ordinalResult?.constrainedLines ?? null;
    const effectiveTagLines =
      constrainedLines ?? ordinalResult?.pageLines ?? displayPageHintLines;

    const scanTagRange = (
      limitSet: ReadonlySet<number> | null,
    ): {
      row: DisplayMathLogicalRow | null;
      rawRowScore: number;
      maxRawRowScore: number;
      tiedCount: number;
      pickedHasExplicitTagMatch: boolean;
      explicitTagMatchCount: number;
    } => {
      let picked: DisplayMathLogicalRow | null = null;
      let pickedRawRowScore = 0;
      let maxRawRowScore = 0;
      let bestRowScore = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      let tiedCount = 0;
      let pickedHasExplicitTagMatch = false;
      let explicitTagMatchCount = 0;
      for (const row of tagCandidateRows) {
        if (limitSet && !row.lines.some((ln) => limitSet.has(ln))) continue;
        const rowToks = collectDisplayRowTokens(row, tokensByLine);
        const rawRowScore = scoreMathRowAgainstLine(rowTokens, rowToks);
        if (rawRowScore > maxRawRowScore) {
          maxRawRowScore = rawRowScore;
        }
        const inEffective = Boolean(
          effectiveTagLines && row.lines.some((ln) => effectiveTagLines.has(ln)),
        );
        const ordWeight =
          ordinalResult?.ordinalByRowIndex?.get(row.rowIndex) ??
          (ordinalMap ? Math.max(...row.lines.map((ln) => ordinalMap.get(ln) ?? 0)) : 0);
        const hasExplicitTagMatch = Boolean(
          clickedTagNorm && row.explicitTagLabels?.has(clickedTagNorm),
        );
        if (hasExplicitTagMatch) {
          explicitTagMatchCount += 1;
        }
        const rowScore =
          rawRowScore +
          (inEffective ? 0.3 : 0) +
          ordWeight * 0.15 +
          (hasExplicitTagMatch ? 0.5 : 0);
        const dist = Math.min(...row.lines.map((ln) => Math.abs(ln - baseLine)));
        if (picked === null || rowScore > bestRowScore + 1e-6) {
          picked = row;
          pickedRawRowScore = rawRowScore;
          bestRowScore = rowScore;
          bestDist = dist;
          tiedCount = 1;
          pickedHasExplicitTagMatch = hasExplicitTagMatch;
        } else if (Math.abs(rowScore - bestRowScore) <= 1e-6) {
          tiedCount += 1;
          if (dist < bestDist) {
            picked = row;
            pickedRawRowScore = rawRowScore;
            bestDist = dist;
            pickedHasExplicitTagMatch = hasExplicitTagMatch;
          }
        }
      }
      return {
        row: picked,
        rawRowScore: pickedRawRowScore,
        maxRawRowScore,
        tiedCount,
        pickedHasExplicitTagMatch,
        explicitTagMatchCount,
      };
    };

    let tagScan =
      effectiveTagLines && effectiveTagLines.size > 0
        ? scanTagRange(effectiveTagLines)
        : {
            row: null,
            rawRowScore: 0,
            maxRawRowScore: 0,
            tiedCount: 0,
            pickedHasExplicitTagMatch: false,
            explicitTagMatchCount: 0,
          };
    let usedOutsideConstraint = false;
    if (tagScan.row === null) {
      tagScan = scanTagRange(null);
      if (
        tagScan.row !== null &&
        effectiveTagLines &&
        effectiveTagLines.size > 0 &&
        !tagScan.row.lines.some((ln) => effectiveTagLines.has(ln))
      ) {
        usedOutsideConstraint = true;
      }
    }

    const uniqueExplicitTagMatch =
      tagScan.pickedHasExplicitTagMatch && tagScan.explicitTagMatchCount === 1;
    const tagRowAmbiguous = uniqueExplicitTagMatch
      ? tagScan.tiedCount >= 2 || tagScan.rawRowScore < tagScan.maxRawRowScore - 1e-6
      : Boolean(ordinalResult?.ambiguousRow) ||
        tagScan.tiedCount >= 2 ||
        tagScan.rawRowScore < tagScan.maxRawRowScore - 1e-6;

    return {
      tagBand,
      rowTokens,
      effectiveTagLines,
      tagScan,
      usedOutsideConstraint,
      tagRowAmbiguous,
      hasFullOrdinalStack: Boolean(ordinalResult?.ordinalByRowIndex),
    };
  };

  const allOtherTags = (words as PdfMathToken[]).filter(
    (t) => t.isEquationTag && !isSameMathToken(t, clickedMathTok),
  );

  const resolveInnerMarginTagColumn = (): {
    solution: ReturnType<typeof solveForTagBands>;
    contested: boolean;
  } | null => {
    const vw = viewportWidth;
    if (!Number.isFinite(vw) || vw < 200) return null;
    const tagLeft = clickedMathTok.left;
    const tagRight = clickedMathTok.left + clickedMathTok.width;
    if (tagLeft < vw * 0.32 || tagRight > vw * 0.68) return null;

    let rawTagBand: MathRowBand | null = null;
    let bestRawDist = Number.POSITIVE_INFINITY;
    for (const b of rowBands) {
      if (!isTagGeometricallyLinkedToBand(clickedMathTok, b)) continue;
      const dist = tagBandDist(clickedMathTok, b);
      if (dist < bestRawDist) {
        bestRawDist = dist;
        rawTagBand = b;
      }
    }
    if (!rawTagBand) return null;

    const bandTokens = [...rawTagBand.tokens].sort((a, b) => a.left - b.left);
    const tokensBefore = bandTokens.filter((t) => t.left + t.width * 0.5 < tagLeft);
    const tokensAfter = bandTokens.filter((t) => t.left + t.width * 0.5 > tagRight);
    if (tokensBefore.length === 0 || tokensAfter.length === 0) return null;

    const leftMinLeft = Math.min(...tokensBefore.map((t) => t.left));
    const leftMaxRight = Math.max(...tokensBefore.map((t) => t.left + t.width));
    const rightMinLeft = Math.min(...tokensAfter.map((t) => t.left));
    const rightMaxRight = Math.max(...tokensAfter.map((t) => t.left + t.width));
    const leftGap = tagLeft - leftMaxRight;
    const rightGap = rightMinLeft - tagRight;
    if (Math.min(leftGap, rightGap) < 12 || Math.max(leftGap, rightGap) < 20) return null;

    const sameLineOtherTags = allOtherTags.filter(
      (ot) =>
        Math.abs(ot.baselineY - clickedMathTok.baselineY) <= 6 ||
        isTagGeometricallyLinkedToBand(ot, rawTagBand!),
    );

    let geoOwner: 'left' | 'right' | null = null;
    const hasTagLeftOfLeftSide = sameLineOtherTags.some((ot) => ot.left + ot.width <= leftMinLeft);
    const hasTagRightOfRightSide = sameLineOtherTags.some((ot) => ot.left >= rightMaxRight);
    if (hasTagLeftOfLeftSide && !hasTagRightOfRightSide) {
      geoOwner = 'right';
    } else if (hasTagRightOfRightSide && !hasTagLeftOfLeftSide) {
      geoOwner = 'left';
    }

    let vertTagHint: 'left' | 'right' | null = null;
    if (geoOwner === null) {
      const vertAlignedVotes = new Set<'left' | 'right'>();
      let sawMixedVert = false;
      for (const ot of allOtherTags) {
        if (Math.abs(ot.baselineY - clickedMathTok.baselineY) <= 6) continue;
        if (
          Math.abs(ot.left - tagLeft) > 10 &&
          Math.abs(ot.left + ot.width - tagRight) > 10
        ) {
          continue;
        }
        let otBand: MathRowBand | null = null;
        let bestOtDist = Number.POSITIVE_INFINITY;
        for (const b of rowBands) {
          if (!isTagGeometricallyLinkedToBand(ot, b)) continue;
          const d = tagBandDist(ot, b);
          if (d < bestOtDist) {
            bestOtDist = d;
            otBand = b;
          }
        }
        if (!otBand) continue;
        const otRight = ot.left + ot.width;
        const hasBefore = otBand.tokens.some((t) => t.left + t.width * 0.5 < ot.left);
        const hasAfter = otBand.tokens.some((t) => t.left + t.width * 0.5 > otRight);
        if (hasBefore && !hasAfter) vertAlignedVotes.add('left');
        else if (hasAfter && !hasBefore) vertAlignedVotes.add('right');
        else if (hasBefore && hasAfter) sawMixedVert = true;
      }
      if (!sawMixedVert && vertAlignedVotes.size === 1) {
        vertTagHint = vertAlignedVotes.values().next().value!;
      }
    }

    let bodyOverlapHint: 'left' | 'right' | null = null;
    if (geoOwner === null) {
      const allTags = words as PdfMathToken[];
      const bodySegsOtherLines: Array<{ minLeft: number; maxRight: number }> = [];
      for (const vl of unrotVisualLines) {
        if (Math.abs(vl.baselineY - clickedMathTok.baselineY) <= 6) continue;
        const nonTagSpans = [...vl.spans]
          .filter((sp) => {
            if (!sp.str.trim()) return false;
            const sLeft = sp.left;
            const sRight = sp.left + Math.max(0, sp.width);
            const sMid = (sLeft + sRight) * 0.5;
            return !allTags.some(
              (tg) =>
                tg.isEquationTag &&
                Math.abs(tg.baselineY - vl.baselineY) <= 6 &&
                sMid >= tg.left - 2 &&
                sMid <= tg.left + tg.width + 2,
            );
          })
          .sort((a, b) => a.left - b.left);
        let curMin = Number.POSITIVE_INFINITY;
        let curMax = Number.NEGATIVE_INFINITY;
        for (const sp of nonTagSpans) {
          const sLeft = sp.left;
          const sRight = sp.left + Math.max(0, sp.width);
          if (Number.isFinite(curMax) && sLeft - curMax > 24) {
            if (curMax - curMin <= vw * 0.65) {
              bodySegsOtherLines.push({ minLeft: curMin, maxRight: curMax });
            }
            curMin = sLeft;
            curMax = sRight;
          } else {
            curMin = Math.min(curMin, sLeft);
            curMax = Math.max(curMax, sRight);
          }
        }
        if (Number.isFinite(curMax) && curMax - curMin <= vw * 0.65) {
          bodySegsOtherLines.push({ minLeft: curMin, maxRight: curMax });
        }
      }
      const overlapsTagBand = (s: { minLeft: number; maxRight: number }): boolean =>
        s.maxRight >= tagLeft - 6 && s.minLeft <= tagRight + 6;
      const leftOriginOverlaps = bodySegsOtherLines.some(
        (s) => s.minLeft < vw * 0.25 && overlapsTagBand(s),
      );
      const rightEndOverlaps = bodySegsOtherLines.some(
        (s) => s.maxRight > vw * 0.75 && overlapsTagBand(s),
      );
      if (leftOriginOverlaps && !rightEndOverlaps) bodyOverlapHint = 'left';
      else if (rightEndOverlaps && !leftOriginOverlaps) bodyOverlapHint = 'right';
    }

    const splitLeft = tagRight + 0.5;
    const splitRight = tagLeft - 0.5;

    const evalInnerSide = (side: 'left' | 'right') => {
      const splitX = side === 'left' ? splitLeft : splitRight;
      const sideBands = clusterMathRowBands(
        filterItemsBySplitX(expandedAllTokens, clickedTokCenter, splitX),
      );
      const sideOtherTags = filterItemsBySplitX(allOtherTags, clickedTokCenter, splitX);
      const sol = solveForTagBands(sideBands, sideOtherTags, splitX);
      const solRow = sol.tagScan.row;
      const solRowToks = solRow ? collectDisplayRowTokens(solRow, tokensByLine) : [];
      const ev = solRow ? countTagRowTokenEvidence(sol.rowTokens, solRowToks) : null;
      const f1 =
        ev && ev.rowActiveLen + ev.lineActiveLen > 0
          ? (2 * ev.matchedCount) / (ev.rowActiveLen + ev.lineActiveLen)
          : 0;
      const lexicalOk = Boolean(
        ev &&
          sol.rowTokens.length > 0 &&
          sol.tagScan.rawRowScore >= 0.45 &&
          f1 >= 0.45 &&
          ev.matchedNonGenericCount >= 1 &&
          (Math.max(ev.rowActiveLen, ev.lineActiveLen) < 2 || ev.matchedCount >= 2),
      );
      const nearSideBands = sideBands
        .filter((b) => Math.abs(b.baselineY - clickedMathTok.baselineY) <= 120)
        .sort((a, b) => a.baselineY - b.baselineY);
      const scopedStackRows =
        sol.effectiveTagLines && sol.effectiveTagLines.size > 0
          ? tagCandidateRows.filter((r) =>
              r.lines.some((ln) => sol.effectiveTagLines!.has(ln)),
            )
          : tagCandidateRows;
      const effectiveStackRows =
        scopedStackRows.length > 0 ? scopedStackRows : tagCandidateRows;
      const rowToksList = effectiveStackRows.map((row) =>
        collectDisplayRowTokens(row, tokensByLine),
      );
      const bandMatchesRow = (
        bToks: ReadonlyArray<PdfMathToken>,
        rToks: ReadonlyArray<SourceToken>,
      ): boolean => {
        if (bToks.length === 0) return false;
        const bEv = countTagRowTokenEvidence(bToks, rToks);
        const bF1 =
          bEv.rowActiveLen + bEv.lineActiveLen > 0
            ? (2 * bEv.matchedCount) / (bEv.rowActiveLen + bEv.lineActiveLen)
            : 0;
        const bNgF1 =
          bEv.rowNonGenericLen + bEv.lineNonGenericLen > 0
            ? (2 * bEv.matchedNonGenericCount) /
              (bEv.rowNonGenericLen + bEv.lineNonGenericLen)
            : 0;
        return (
          bEv.score > 0.45 &&
          bF1 >= 0.45 &&
          bEv.matchedNonGenericCount >= 1 &&
          bNgF1 > 0.55 &&
          (Math.max(bEv.rowActiveLen, bEv.lineActiveLen) < 2 || bEv.matchedCount >= 2)
        );
      };
      const countOrderedMatches = (
        bStart: number,
        bEnd: number,
        rStart: number,
        rEnd: number,
      ): number => {
        const bn = Math.max(0, bEnd - bStart);
        const rn = Math.max(0, rEnd - rStart);
        if (bn === 0 || rn === 0) return 0;
        const dp: number[][] = Array.from({ length: bn + 1 }, () =>
          new Array<number>(rn + 1).fill(0),
        );
        for (let bi = 0; bi < bn; bi++) {
          const bToks = nearSideBands[bStart + bi].tokens;
          for (let ri = 0; ri < rn; ri++) {
            let best = Math.max(dp[bi][ri + 1], dp[bi + 1][ri]);
            if (bandMatchesRow(bToks, rowToksList[rStart + ri])) {
              best = Math.max(best, dp[bi][ri] + 1);
            }
            dp[bi + 1][ri + 1] = best;
          }
        }
        return dp[bn][rn];
      };
      const bandCount = nearSideBands.length;
      const rowCount = rowToksList.length;
      const tagBandIdx = sol.tagBand ? nearSideBands.indexOf(sol.tagBand) : -1;
      const pickedRowIdx = sol.tagScan.row ? effectiveStackRows.indexOf(sol.tagScan.row) : -1;
      let matchedBlockRows = 0;
      if (tagBandIdx !== -1 && pickedRowIdx !== -1) {
        const anchorOk = bandMatchesRow(
          nearSideBands[tagBandIdx].tokens,
          rowToksList[pickedRowIdx],
        );
        matchedBlockRows =
          (anchorOk ? 1 : 0) +
          countOrderedMatches(0, tagBandIdx, 0, pickedRowIdx) +
          countOrderedMatches(tagBandIdx + 1, bandCount, pickedRowIdx + 1, rowCount);
      } else if (sol.tagScan.row === null) {
        matchedBlockRows = countOrderedMatches(0, bandCount, 0, rowCount);
      }
      const exactExplicit =
        sol.tagScan.pickedHasExplicitTagMatch && lexicalOk && !sol.tagRowAmbiguous ? 1 : 0;
      const explicitAndStack =
        sol.tagScan.pickedHasExplicitTagMatch && sol.hasFullOrdinalStack ? 1 : 0;
      const hasExplicit = sol.tagScan.pickedHasExplicitTagMatch ? 1 : 0;
      const expectedFullRows = effectiveStackRows.length;
      const fullStack =
        sol.hasFullOrdinalStack &&
        expectedFullRows >= 2 &&
        matchedBlockRows >= expectedFullRows
          ? 1
          : 0;
      const hasLexical = lexicalOk && !sol.tagRowAmbiguous ? 1 : 0;
      return {
        sol,
        exactExplicit,
        explicitAndStack,
        hasExplicit,
        fullStack,
        matchedBlockRows,
        hasLexical,
        tuple: [
          exactExplicit,
          explicitAndStack,
          hasExplicit,
          fullStack,
          matchedBlockRows,
          hasLexical,
        ] as const,
      };
    };

    if (geoOwner !== null) {
      return { solution: evalInnerSide(geoOwner).sol, contested: false };
    }

    const leftRes = evalInnerSide('left');
    const rightRes = evalInnerSide('right');
    let cmp = 0;
    for (let ti = 0; ti < leftRes.tuple.length; ti++) {
      if (leftRes.tuple[ti] !== rightRes.tuple[ti]) {
        cmp = leftRes.tuple[ti] > rightRes.tuple[ti] ? 1 : -1;
        break;
      }
    }
    const pageMidSide: 'left' | 'right' = clickedTokCenter < vw * 0.5 ? 'left' : 'right';
    const splitMidSide: 'left' | 'right' =
      clickedTokCenter < (pageColSplitX ?? vw * 0.5) ? 'left' : 'right';

    if (cmp !== 0) {
      const winnerSide: 'left' | 'right' = cmp > 0 ? 'left' : 'right';
      const winnerRes = winnerSide === 'left' ? leftRes : rightRes;
      const otherBaselineConflicts =
        (vertTagHint !== null && vertTagHint !== winnerSide) ||
        (bodyOverlapHint !== null && bodyOverlapHint !== winnerSide);
      const weakCrossMidpoint =
        (winnerSide !== pageMidSide || winnerSide !== splitMidSide) &&
        winnerRes.exactExplicit === 0 &&
        winnerRes.fullStack === 0;
      const contested = otherBaselineConflicts || weakCrossMidpoint;
      return { solution: winnerRes.sol, contested };
    }

    const hintsConflict =
      vertTagHint !== null && bodyOverlapHint !== null && vertTagHint !== bodyOverlapHint;
    const supportingHint: 'left' | 'right' | null = hintsConflict
      ? null
      : (vertTagHint ?? bodyOverlapHint);
    const tieSide: 'left' | 'right' = supportingHint ?? splitMidSide;
    const chosenRes = tieSide === 'left' ? leftRes : rightRes;
    const contested =
      (leftRes.sol.tagScan.row !== rightRes.sol.tagScan.row &&
        (leftRes.hasLexical === 1 || rightRes.hasLexical === 1)) ||
      hintsConflict ||
      (supportingHint !== null &&
        (supportingHint !== pageMidSide || supportingHint !== splitMidSide));
    return { solution: chosenRes.sol, contested };
  };

  const inferTagLocalColumnSplit = (): {
    localSplitX: number | null;
    definiteTwoCol: boolean;
  } => {
    const vw = viewportWidth;
    if (pageColSplitX !== null || !Number.isFinite(vw) || vw < 200) {
      return { localSplitX: null, definiteTwoCol: false };
    }
    let rawTagBand: MathRowBand | null = null;
    let bestRawTagDist = Number.POSITIVE_INFINITY;
    for (const b of rowBands) {
      if (!isTagGeometricallyLinkedToBand(clickedMathTok, b)) continue;
      const dist = tagBandDist(clickedMathTok, b);
      if (dist < bestRawTagDist) {
        bestRawTagDist = dist;
        rawTagBand = b;
      }
    }
    const sameLineOtherTags = allOtherTags.filter(
      (ot) =>
        Math.abs(ot.baselineY - clickedMathTok.baselineY) <= 6 ||
        (rawTagBand !== null && isTagGeometricallyLinkedToBand(ot, rawTagBand)),
    );
    const bandTokens = rawTagBand
      ? [...rawTagBand.tokens].sort((a, b) => a.left - b.left)
      : [];
    const mid = vw * 0.5;
    const bandLo = vw * 0.32;
    const bandHi = vw * 0.68;

    const allTagsOnLine = [clickedMathTok, ...sameLineOtherTags];
    const clusters: Array<{ left: number; right: number }> = [];
    for (const tok of bandTokens) {
      const tLeft = tok.left;
      const tRight = tok.left + Math.max(0, tok.width);
      const cur = clusters[clusters.length - 1];
      const tagBetween =
        cur !== undefined &&
        allTagsOnLine.some((tg) => {
          const tc = tg.left + tg.width * 0.5;
          return tc >= cur.right - 1 && tc <= tLeft + 1;
        });
      if (cur && !tagBetween && tLeft - cur.right < 16) {
        cur.right = Math.max(cur.right, tRight);
      } else {
        clusters.push({ left: tLeft, right: tRight });
      }
    }

    const tagLeft = clickedMathTok.left;
    const tagRight = clickedMathTok.left + clickedMathTok.width;
    const tagCenter = clickedTokCenter;

    if (tagLeft >= bandLo && tagRight <= bandHi && bandTokens.length > 0) {
      const tokensBefore = bandTokens.filter((t) => t.left + t.width * 0.5 < tagLeft);
      const tokensAfter = bandTokens.filter((t) => t.left + t.width * 0.5 > tagRight);
      const maxBeforeRight =
        tokensBefore.length > 0
          ? Math.max(...tokensBefore.map((t) => t.left + t.width))
          : null;
      const minAfterLeft =
        tokensAfter.length > 0 ? Math.min(...tokensAfter.map((t) => t.left)) : null;
      const leftGap =
        maxBeforeRight !== null ? tagLeft - maxBeforeRight : Number.POSITIVE_INFINITY;
      const rightGap =
        minAfterLeft !== null ? minAfterLeft - tagRight : Number.POSITIVE_INFINITY;

      if (
        tokensBefore.length > 0 &&
        tokensAfter.length > 0 &&
        Math.min(leftGap, rightGap) >= 12 &&
        Math.max(leftGap, rightGap) >= 20
      ) {
        const splitOnRight =
          rightGap <= leftGap ||
          (maxBeforeRight! < mid && minAfterLeft! >= mid && tagCenter < mid);
        const localSplitX = splitOnRight
          ? Math.min(minAfterLeft! - 0.5, Math.max(tagRight + 0.5, mid))
          : Math.max(maxBeforeRight! + 0.5, Math.min(tagLeft - 0.5, mid));
        return { localSplitX, definiteTwoCol: true };
      }
      if (tokensBefore.length > 0 && tokensAfter.length === 0 && leftGap >= 12 && tagCenter >= mid) {
        const localSplitX = Math.max(maxBeforeRight! + 0.5, Math.min(tagLeft - 0.5, mid));
        return { localSplitX, definiteTwoCol: true };
      }
      if (tokensAfter.length > 0 && tokensBefore.length === 0 && rightGap >= 12 && tagCenter < mid) {
        const localSplitX = Math.min(minAfterLeft! - 0.5, Math.max(tagRight + 0.5, mid));
        return { localSplitX, definiteTwoCol: true };
      }
    }

    for (const ot of sameLineOtherTags) {
      const otLeft = ot.left;
      const otRight = ot.left + ot.width;
      const otCenter = otLeft + ot.width * 0.5;
      if (otLeft < bandLo || otRight > bandHi) continue;
      if (otCenter < mid && tagCenter > otRight) {
        const afterOt = bandTokens.filter((t) => t.left + t.width * 0.5 > otRight);
        const minAfterOt =
          afterOt.length > 0 ? Math.min(...afterOt.map((t) => t.left)) : tagLeft;
        return {
          localSplitX: Math.min(minAfterOt - 0.5, Math.max(otRight + 0.5, mid)),
          definiteTwoCol: true,
        };
      }
      if (otCenter >= mid && tagCenter < otLeft) {
        const beforeOt = bandTokens.filter((t) => t.left + t.width * 0.5 < otLeft);
        const maxBeforeOt =
          beforeOt.length > 0
            ? Math.max(...beforeOt.map((t) => t.left + t.width))
            : tagRight;
        return {
          localSplitX: Math.max(maxBeforeOt + 0.5, Math.min(otLeft - 0.5, mid)),
          definiteTwoCol: true,
        };
      }
    }

    if (clusters.length >= 2) {
      let bestGapChoice: {
        splitX: number;
        hasOppTag: boolean;
        midDist: number;
        gapW: number;
      } | null = null;
      for (let i = 1; i < clusters.length; i++) {
        const gStart = clusters[i - 1].right;
        const gEnd = clusters[i].left;
        const gapW = gEnd - gStart;
        if (gEnd < bandLo || gStart > bandHi) continue;
        const candSplit = Math.max(gStart + 0.5, Math.min(gEnd - 0.5, mid));
        const hasOppTag = sameLineOtherTags.some(
          (ot) => (ot.left + ot.width * 0.5 < candSplit) !== (tagCenter < candSplit),
        );
        const qualifies =
          (hasOppTag && gapW >= 14) ||
          (!hasOppTag && gapW >= 32 && gStart <= vw * 0.55 && gEnd >= vw * 0.45);
        if (!qualifies) continue;
        const midDist = Math.abs(candSplit - mid);
        if (
          !bestGapChoice ||
          Number(hasOppTag) > Number(bestGapChoice.hasOppTag) ||
          (hasOppTag === bestGapChoice.hasOppTag &&
            (midDist < bestGapChoice.midDist - 1e-6 ||
              (Math.abs(midDist - bestGapChoice.midDist) <= 1e-6 &&
                gapW > bestGapChoice.gapW)))
        ) {
          bestGapChoice = { splitX: candSplit, hasOppTag, midDist, gapW };
        }
      }
      if (bestGapChoice) {
        return {
          localSplitX: bestGapChoice.splitX,
          definiteTwoCol: bestGapChoice.hasOppTag,
        };
      }
    }

    if (
      sameLineOtherTags.some(
        (ot) => (ot.left + ot.width * 0.5 < mid) !== (tagCenter < mid),
      ) &&
      clusters.every((c) => c.right <= mid + 2 || c.left >= mid - 2)
    ) {
      return { localSplitX: mid, definiteTwoCol: true };
    }

    return { localSplitX: null, definiteTwoCol: false };
  };

  let dependedOnOppositeColumn = false;
  let chosenTagSolution: ReturnType<typeof solveForTagBands>;

  const innerMarginResolution = resolveInnerMarginTagColumn();
  if (innerMarginResolution !== null) {
    chosenTagSolution = innerMarginResolution.solution;
    dependedOnOppositeColumn = innerMarginResolution.contested;
  } else if (pageColSplitX !== null) {
    chosenTagSolution = solveForTagBands(
      clusterMathRowBands(filterItemsBySplitX(expandedAllTokens, clickedTokCenter, pageColSplitX)),
      filterItemsBySplitX(allOtherTags, clickedTokCenter, pageColSplitX),
      pageColSplitX,
    );
    if (
      blockHasMultiAlignmentColumns &&
      viewportWidth > 0 &&
      Math.abs(clickedTokCenter - pageColSplitX) >= viewportWidth * 0.22 &&
      !allOtherTags.some(
        (ot) =>
          Math.abs(ot.baselineY - clickedMathTok.baselineY) <= 6 &&
          (ot.left + ot.width * 0.5 < pageColSplitX) !== (clickedTokCenter < pageColSplitX),
      )
    ) {
      const fullSolution = solveForTagBands(rowBands, allOtherTags, pageColSplitX);
      if (fullSolution.tagBand && fullSolution.tagScan.row !== null) {
        const oppSideTokens = fullSolution.tagBand.tokens.filter(
          (t) =>
            (t.left + t.width * 0.5 < pageColSplitX) !==
            (clickedTokCenter < pageColSplitX),
        );
        const oppRowScore =
          oppSideTokens.length > 0
            ? scoreMathRowAgainstLine(
                oppSideTokens,
                collectDisplayRowTokens(fullSolution.tagScan.row, tokensByLine),
              )
            : 0;
        if (
          oppRowScore > 0.25 &&
          fullSolution.tagScan.rawRowScore > chosenTagSolution.tagScan.rawRowScore + 0.05 &&
          (chosenTagSolution.tagScan.row === null ||
            fullSolution.tagScan.row === chosenTagSolution.tagScan.row ||
            (chosenTagSolution.tagRowAmbiguous && !fullSolution.tagRowAmbiguous))
        ) {
          chosenTagSolution = fullSolution;
        }
      }
    }
  } else {
    const { localSplitX, definiteTwoCol } = inferTagLocalColumnSplit();
    if (localSplitX !== null && definiteTwoCol) {
      chosenTagSolution = solveForTagBands(
        clusterMathRowBands(filterItemsBySplitX(expandedAllTokens, clickedTokCenter, localSplitX)),
        filterItemsBySplitX(allOtherTags, clickedTokCenter, localSplitX),
        localSplitX,
      );
    } else if (localSplitX !== null) {
      const localSolution = solveForTagBands(
        clusterMathRowBands(filterItemsBySplitX(expandedAllTokens, clickedTokCenter, localSplitX)),
        filterItemsBySplitX(allOtherTags, clickedTokCenter, localSplitX),
        localSplitX,
      );
      const fullSolution = solveForTagBands(rowBands, allOtherTags, null);
      const fullRow = fullSolution.tagScan.row;
      const sameSideRowTokens = filterItemsBySplitX(
        fullSolution.rowTokens,
        clickedTokCenter,
        localSplitX,
      );
      const fullRowToks = fullRow ? collectDisplayRowTokens(fullRow, tokensByLine) : [];
      const sameSideScore =
        fullRow && sameSideRowTokens.length > 0
          ? scoreMathRowAgainstLine(sameSideRowTokens, fullRowToks)
          : 0;
      const sameSideEvidence =
        fullRow && sameSideRowTokens.length > 0
          ? countTagRowTokenEvidence(sameSideRowTokens, fullRowToks)
          : {
              score: 0,
              matchedCount: 0,
              matchedNonGenericCount: 0,
              rowActiveLen: 0,
              lineActiveLen: 0,
              rowNonGenericLen: 0,
              lineNonGenericLen: 0,
            };
      const sameSideF1 =
        sameSideEvidence.rowActiveLen + sameSideEvidence.lineActiveLen > 0
          ? (2 * sameSideEvidence.matchedCount) /
            (sameSideEvidence.rowActiveLen + sameSideEvidence.lineActiveLen)
          : 0;
      const sameSideHasAnyLexical =
        sameSideRowTokens.length > 0 &&
        sameSideEvidence.matchedNonGenericCount >= 1 &&
        sameSideScore >= 0.2;
      const sameSideMeetsExact =
        sameSideRowTokens.length > 0 &&
        sameSideScore >= 0.45 &&
        sameSideF1 >= 0.45 &&
        sameSideEvidence.matchedNonGenericCount >= 1 &&
        (Math.max(sameSideEvidence.rowActiveLen, sameSideEvidence.lineActiveLen) < 2 ||
          sameSideEvidence.matchedCount >= 2);

      if (
        localSolution.tagScan.row !== null &&
        (blockHasMultiAlignmentColumns
          ? fullRow === null
          : !sameSideHasAnyLexical ||
            (localSolution.tagScan.pickedHasExplicitTagMatch &&
              !fullSolution.tagScan.pickedHasExplicitTagMatch) ||
            (localSolution.tagScan.rawRowScore >= 0.45 &&
              (localSolution.tagScan.row !== fullRow ||
                (!localSolution.tagRowAmbiguous && fullSolution.tagRowAmbiguous) ||
                localSolution.tagScan.rawRowScore > fullSolution.tagScan.rawRowScore + 0.05)))
      ) {
        chosenTagSolution = localSolution;
      } else {
        chosenTagSolution = fullSolution;
        dependedOnOppositeColumn =
          !blockHasMultiAlignmentColumns &&
          (!sameSideMeetsExact || fullSolution.tagScan.rawRowScore > sameSideScore + 0.15);
      }
    } else {
      chosenTagSolution = solveForTagBands(rowBands, allOtherTags, null);
    }
  }

  const { tagScan, rowTokens, effectiveTagLines, usedOutsideConstraint, tagRowAmbiguous } =
    chosenTagSolution;

  if (tagScan.row !== null) {
    const bestRow = tagScan.row;
    const combinedRowToks = collectDisplayRowTokens(bestRow, tokensByLine);
    const nonMacroToks = combinedRowToks.filter(
      (t) => t.kind !== 'macro' && t.norm.length > 0,
    );
    const firstTok = nonMacroToks[0];
    const bestLn = firstTok?.line ?? bestRow.representativeLine;
    const seg = bestRow.segments.find((s) => s.line === bestLn);
    let fallbackCol = firstNonWsFor(bestLn);
    if (seg) {
      const relNonWs = (lines[bestLn - 1] ?? '').slice(seg.startCol, seg.endCol).search(/\S/);
      fallbackCol = relNonWs === -1 ? seg.startCol : seg.startCol + relNonWs;
    }
    const evidence = countTagRowTokenEvidence(rowTokens, combinedRowToks);
    const f1Score =
      evidence.rowActiveLen + evidence.lineActiveLen > 0
        ? (2 * evidence.matchedCount) / (evidence.rowActiveLen + evidence.lineActiveLen)
        : 0;
    const lexicalRowEvidence =
      rowTokens.length > 0 &&
      tagScan.rawRowScore >= 0.45 &&
      f1Score >= 0.45 &&
      evidence.matchedNonGenericCount >= 1 &&
      (Math.max(evidence.rowActiveLen, evidence.lineActiveLen) < 2 ||
        evidence.matchedCount >= 2);
    const tagExact =
      lexicalRowEvidence &&
      !tagRowAmbiguous &&
      !usedOutsideConstraint &&
      !dependedOnOppositeColumn;
    return {
      line: bestLn,
      fromCol: firstTok ? firstTok.startCol : fallbackCol,
      toCol: firstTok ? firstTok.endCol : fallbackCol,
      cursorCol: firstTok ? firstTok.startCol : fallbackCol,
      matchedWord: true,
      matchQuality: tagExact ? 'exact' : 'context',
      ...baseGeom,
    };
  }

  return collapsedFallbackFor(
    baseIsPureDelimiter ? pickBestBodyLine(undefined, effectiveTagLines) : baseLine,
    baseGeom,
  );
}
