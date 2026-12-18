import type { PdfPageTextData, PdfSyncCaret, SyncTexRect } from '../types.ts';
import type {
  AnalyzedDisplayMathBlock,
  DisplayMathBlock,
  DisplayMathLogicalRow,
  MathRowBand,
  PdfMathToken,
  PdfWord,
  RefinedInverseTarget,
  SourceToken,
} from './types.ts';
import {
  MATH_SYMBOL_CHARS,
  displayBlockCanHaveTags,
  foldMathChar,
  hasInlineMathSyntax,
  isCmexAliasMatch,
} from './tables.ts';
import { extractDeclaredLengthMacros } from './tex-macros.ts';
import { tokenizeLatexLine } from './latex-tokenize.ts';
import {
  analyzeDisplayMathBlock,
  collectAllDisplayMathBlocks,
  collectDisplayMathLogicalRows,
  findDisplayMathBlockInList,
  isNonBodyDisplayLine,
} from './display-math.ts';
import {
  buildPdfTextWords,
  filterDecorativePdfSpans,
  fromUnrotatedCaret,
  fromUnrotatedRect,
  groupSpansIntoLines,
  normalizeRotation,
  toUnrotatedPageData,
  toUnrotatedPoint,
} from './pdf-geometry.ts';
import { buildPdfMathTokens, detectPageColumnSplitX } from './pdf-math-tokens.ts';
import {
  buildWordCaret,
  clusterMathRowBands,
  expandMathTokensForSource,
  getPdfLeftNeighbors,
  getPdfRightNeighbors,
  getSpatialMathNeighbors,
  renderedCharIdxToSourceCol,
  scoreBaseTokenPair,
  scoreContextAlignment,
  scoreMathRowAgainstLine,
} from './math-matching.ts';
import {
  collectDisplayRowTokens,
  computeDisplayBandOrdinalMap,
  displayBlockHasMultiAlignmentColumns,
  filterItemsBySplitX,
  findLogicalRowForToken,
  resolveEquationTagInverseTarget,
} from './inverse-tags.ts';

function pointToRectDistance(x: number, y: number, w: PdfWord): number {
  const dx = x < w.left ? w.left - x : x > w.left + w.width ? x - (w.left + w.width) : 0;
  const dy = y < w.top ? w.top - y : y > w.top + w.height ? y - (w.top + w.height) : 0;
  return Math.hypot(dx, dy);
}

function findClickedPdfWord(words: ReadonlyArray<PdfWord>, vpX: number, vpY: number): PdfWord | null {
  let bestHit: PdfWord | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  let bestCenterDist = Number.POSITIVE_INFINITY;

  for (const w of words) {
    if (
      vpX >= w.left - 4 &&
      vpX <= w.left + w.width + 4 &&
      vpY >= w.top - 3 &&
      vpY <= w.top + w.height + 3
    ) {
      const dist = pointToRectDistance(vpX, vpY, w);
      const centerDist = Math.hypot(vpX - (w.left + w.width / 2), vpY - (w.top + w.height / 2));
      if (
        dist < bestDist - 1e-6 ||
        (Math.abs(dist - bestDist) <= 1e-6 && centerDist < bestCenterDist)
      ) {
        bestHit = w;
        bestDist = dist;
        bestCenterDist = centerDist;
      }
    }
  }
  if (bestHit) return bestHit;

  let bestSameLine: PdfWord | null = null;
  let bestDx = Number.POSITIVE_INFINITY;
  let bestDy = Number.POSITIVE_INFINITY;

  for (const w of words) {
    const centerY = w.top + w.height / 2;
    const dy = Math.abs(vpY - centerY);
    if (dy > 0.7 * w.height + 4) continue;
    const dx = vpX < w.left ? w.left - vpX : vpX > w.left + w.width ? vpX - (w.left + w.width) : 0;
    if (dx <= 16 && (dx < bestDx - 1e-6 || (Math.abs(dx - bestDx) <= 1e-6 && dy < bestDy))) {
      bestSameLine = w;
      bestDx = dx;
      bestDy = dy;
    }
  }

  return bestSameLine;
}

function getSourceNeighborNorms(
  tokens: ReadonlyArray<SourceToken>,
  idx: number,
  direction: -1 | 1,
  maxNorms: number,
  maxStep: number,
  allowedLines?: ReadonlySet<number> | null,
  fallbackLine?: number,
  logicalRows?: ReadonlyArray<DisplayMathLogicalRow>,
  originRow?: DisplayMathLogicalRow | null,
): string[] {
  const norms: string[] = [];
  for (
    let i = idx + direction, steps = 0;
    i >= 0 && i < tokens.length && steps < maxStep && norms.length < maxNorms;
    i += direction, steps++
  ) {
    if (allowedLines && !allowedLines.has(tokens[i].line ?? fallbackLine ?? 0)) {
      break;
    }
    if (
      logicalRows &&
      logicalRows.length > 0 &&
      originRow !== undefined &&
      findLogicalRowForToken(tokens[i], logicalRows) !== originRow
    ) {
      break;
    }
    if (tokens[i].kind !== 'macro' && tokens[i].norm.length > 0) {
      norms.push(tokens[i].norm);
    }
  }
  return norms;
}

function findNormIndex(
  pdfNorms: ReadonlyArray<string>,
  tok: { norm: string; rawSym?: string },
  allowCmexAlias: boolean,
): number {
  const exact = pdfNorms.indexOf(tok.norm);
  if (exact !== -1) return exact;
  if (allowCmexAlias) {
    for (let i = 0; i < pdfNorms.length; i++) {
      if (isCmexAliasMatch(tok, { norm: pdfNorms[i], rawSym: pdfNorms[i] })) {
        return i;
      }
    }
  }
  return -1;
}

function isPureMathGlyphClick(
  clickedMathTok: PdfMathToken,
  clickedProseWord: PdfWord,
  uVpX: number,
  uVpY: number,
): boolean {
  const isMathFont = Boolean(
    clickedMathTok.fontName && /(?:cmmi|cmsy|cmex|msam|msbm|math)/i.test(clickedMathTok.fontName),
  );
  if (pointToRectDistance(uVpX, uVpY, clickedMathTok) <= 4 && (clickedMathTok.isMathSym || isMathFont)) {
    return true;
  }
  const chars = Array.from(clickedProseWord.text.trim());
  return chars.length > 0 && chars.every((ch) => MATH_SYMBOL_CHARS.has(foldMathChar(ch)));
}

function proseTokenSide(
  tok: SourceToken,
  displayBlock: DisplayMathBlock,
  analysis: AnalyzedDisplayMathBlock | null,
  lines: ReadonlyArray<string>,
  baseLine: number,
): 'before' | 'after' {
  const ln = tok.line ?? baseLine;
  if (ln < displayBlock.startLine) return 'before';
  if (ln > displayBlock.endLine) return 'after';
  const info = analysis?.byLine.get(ln);
  const bodySegs = info?.segments.filter((s) => s.hasBody);
  if (bodySegs && bodySegs.length > 0) {
    return tok.endCol <= bodySegs[0].startCol ? 'before' : 'after';
  }
  const lineLen = (lines[ln - 1] ?? '').length;
  const pr = info?.proseRanges.find((r) => tok.startCol >= r.startCol && tok.startCol < r.endCol);
  if (pr && pr.startCol === 0 && pr.endCol < lineLen) return 'before';
  return 'after';
}

function resolveAdjacentProseCandidate(params: {
  proseWords: ReadonlyArray<PdfWord>;
  uVpX: number;
  uVpY: number;
  clickedMathTok: PdfMathToken;
  adjacentProseTokens: ReadonlyArray<SourceToken>;
  nonDisplayProseTokens: ReadonlyArray<SourceToken>;
  displayBlock: DisplayMathBlock;
  displayBlockAnalysis: AnalyzedDisplayMathBlock | null;
  lines: ReadonlyArray<string>;
  baseLine: number;
  pageColSplitX: number | null;
  chosenBestTok: SourceToken | null;
  chosenBestScore: number;
  chosenBestBaseScore: number;
  closestCharIdxFor: (w: PdfWord) => number;
  buildClickedGeometry: (w: PdfWord, charIdx: number) => { clickedWordRect: SyncTexRect; clickedCaret: PdfSyncCaret };
  computeInverseCursorCol: (
    tok: SourceToken,
    activeWord: PdfWord,
    activeCharIdx: number,
    activeHyphen: PdfWord | null,
    partnerSource: ReadonlyArray<PdfWord>,
  ) => number;
}): RefinedInverseTarget | null {
  const {
    proseWords,
    uVpX,
    uVpY,
    clickedMathTok,
    adjacentProseTokens,
    nonDisplayProseTokens,
    displayBlock,
    displayBlockAnalysis,
    lines,
    baseLine,
    pageColSplitX,
    chosenBestTok,
    chosenBestScore,
    chosenBestBaseScore,
    closestCharIdxFor,
    buildClickedGeometry,
    computeInverseCursorCol,
  } = params;

  const clickedProseWord = findClickedPdfWord(proseWords, uVpX, uVpY);
  if (!clickedProseWord) return null;
  if (isPureMathGlyphClick(clickedMathTok, clickedProseWord, uVpX, uVpY)) {
    return null;
  }

  const scopedProseWords =
    pageColSplitX !== null
      ? filterItemsBySplitX(proseWords, clickedProseWord.left + clickedProseWord.width * 0.5, pageColSplitX)
      : proseWords;
  let scopedIdx = scopedProseWords.indexOf(clickedProseWord);
  if (scopedIdx === -1) {
    scopedIdx = scopedProseWords.findIndex((w) => w.wordIndex === clickedProseWord.wordIndex);
  }
  const proseLeftNorms =
    scopedIdx >= 0 ? getPdfLeftNeighbors(scopedProseWords, scopedIdx, 3).map((w) => w.norm) : [];
  const proseRightNorms =
    scopedIdx >= 0 ? getPdfRightNeighbors(scopedProseWords, scopedIdx, 3).map((w) => w.norm) : [];

  const proseEvalTokens = [...adjacentProseTokens, ...nonDisplayProseTokens].sort(
    (a, b) => (a.line ?? 0) - (b.line ?? 0) || a.startCol - b.startCol,
  );
  const collectSideProseNeighbors = (idx: number, direction: -1 | 1): string[] => {
    const originSide = proseTokenSide(
      proseEvalTokens[idx],
      displayBlock,
      displayBlockAnalysis,
      lines,
      baseLine,
    );
    const norms: string[] = [];
    for (
      let i = idx + direction, steps = 0;
      i >= 0 && i < proseEvalTokens.length && steps < 6 && norms.length < 5;
      i += direction, steps++
    ) {
      const cand = proseEvalTokens[i];
      if (proseTokenSide(cand, displayBlock, displayBlockAnalysis, lines, baseLine) !== originSide) {
        break;
      }
      if (cand.kind !== 'macro' && cand.norm.length > 0) {
        norms.push(cand.norm);
      }
    }
    return norms;
  };

  const activeClickedProse = clickedProseWord.splitJoinedNorm
    ? { norm: clickedProseWord.norm, splitJoinedNorm: clickedProseWord.splitJoinedNorm }
    : { norm: clickedProseWord.norm };
  let bestProseTok: SourceToken | null = null;
  let bestProseScore = -1;
  let bestProseBaseScore = 0;
  let tiedBestProseCount = 0;

  for (let idx = 0; idx < proseEvalTokens.length; idx++) {
    const tok = proseEvalTokens[idx];
    if (tok.kind === 'macro' || !tok.norm) continue;
    const base = scoreBaseTokenPair(tok, activeClickedProse, false);
    if (base === 0) continue;
    const srcLeft = collectSideProseNeighbors(idx, -1);
    const srcRight = collectSideProseNeighbors(idx, 1);
    const contextScore =
      scoreContextAlignment(proseLeftNorms, srcLeft, [35, 20, 10], false) +
      scoreContextAlignment(proseRightNorms, srcRight, [35, 20, 10], false);
    const delta = Math.abs((tok.line ?? baseLine) - baseLine);
    const lineBonus = delta === 0 ? 25 : delta === 1 ? 10 : 0;
    const total = base + contextScore + lineBonus;

    if (total > bestProseScore + 1e-6) {
      bestProseTok = tok;
      bestProseScore = total;
      bestProseBaseScore = base;
      tiedBestProseCount = 1;
    } else if (
      bestProseTok !== null &&
      Math.abs(total - bestProseScore) <= 1e-6 &&
      (tok.line !== bestProseTok.line || tok.startCol !== bestProseTok.startCol)
    ) {
      tiedBestProseCount += 1;
    }
  }

  if (bestProseTok === null || bestProseScore < 65 || bestProseBaseScore <= 0) {
    return null;
  }

  const chosenTokLine = chosenBestTok?.line ?? baseLine;
  const chosenIsDisplayFormulaTok =
    chosenBestTok !== null &&
    chosenTokLine >= displayBlock.startLine &&
    chosenTokLine <= displayBlock.endLine;
  const formulaHasStrongLexical =
    chosenIsDisplayFormulaTok &&
    chosenBestScore >= 65 &&
    chosenBestBaseScore > 0 &&
    chosenBestTok!.kind !== 'macro';

  if (formulaHasStrongLexical && bestProseScore <= chosenBestScore) {
    return null;
  }

  const proseCharIdx = closestCharIdxFor(clickedProseWord);
  const proseGeom = buildClickedGeometry(clickedProseWord, proseCharIdx);
  const proseHyphen = clickedProseWord.splitJoinedNorm ? clickedProseWord : null;
  return {
    line: bestProseTok.line ?? baseLine,
    fromCol: bestProseTok.startCol,
    toCol: bestProseTok.endCol,
    cursorCol: computeInverseCursorCol(
      bestProseTok,
      clickedProseWord,
      proseCharIdx,
      proseHyphen,
      proseWords,
    ),
    matchedWord: true,
    matchQuality: bestProseBaseScore >= 70 && tiedBestProseCount === 1 ? 'exact' : 'context',
    ...proseGeom,
  };
}

/**
 * Refine an inverse SyncTeX jump to exact `[fromCol, toCol]` word bounds and `cursorCol`
 * inside the source file using PDF text geometry and surrounding token context.
 */
export function refineInverseSyncTarget(
  pageTextData: PdfPageTextData | null | undefined,
  vpX: number,
  vpY: number,
  sourceFileText: string,
  syncTexLine: number,
  opts?: {
    fromKeyboard?: boolean;
    pageDisplayLines?: ReadonlyArray<number>;
    declaredLengthMacros?: ReadonlySet<string>;
    declaredGlueMacros?: ReadonlySet<string>;
    isFleqn?: boolean;
    syncTexLineRects?: ReadonlyArray<SyncTexRect>;
    syncTexLinePages?: ReadonlyArray<number>;
    getSyncTexLinePages?: (line: number) => ReadonlyArray<number>;
  },
): RefinedInverseTarget {
  const lines = sourceFileText.split(/\r\n|\r|\n/);
  const lineCount = Math.max(1, lines.length);
  const baseLine = Math.max(
    1,
    Math.min(Number.isFinite(syncTexLine) ? Math.round(syncTexLine) : 1, lineCount),
  );
  const firstNonWsFor = (ln: number): number => {
    const idx = (lines[ln - 1] ?? '').search(/\S/);
    return idx === -1 ? 0 : idx;
  };

  const collapsedFallbackFor = (
    targetLine: number,
    extra?: { clickedWordRect?: SyncTexRect; clickedCaret?: PdfSyncCaret },
  ): RefinedInverseTarget => {
    const col = firstNonWsFor(targetLine);
    return {
      line: targetLine,
      fromCol: col,
      toCol: col,
      cursorCol: col,
      matchedWord: false,
      matchQuality: 'fallback',
      ...extra,
    };
  };

  void opts;
  const pageLineSet =
    opts?.pageDisplayLines && opts.pageDisplayLines.length > 0
      ? new Set(opts.pageDisplayLines)
      : null;

  const allDisplayBlocks = collectAllDisplayMathBlocks(lines);
  const displayBlock = findDisplayMathBlockInList(allDisplayBlocks, baseLine);
  let minLine = Math.max(1, baseLine - 2);
  let maxLine = Math.min(lineCount, baseLine + 2);
  if (displayBlock) {
    minLine = Math.min(minLine, displayBlock.startLine);
    maxLine = Math.max(maxLine, displayBlock.endLine);
  }
  const lengthMaxLine = displayBlock ? displayBlock.endLine : Math.min(lineCount, baseLine + 2);
  const effectiveDeclaredLengths =
    opts?.declaredLengthMacros ?? extractDeclaredLengthMacros(lines, lengthMaxLine);

  const displayBlockAnalysis = displayBlock
    ? analyzeDisplayMathBlock(lines, displayBlock.startLine, displayBlock.endLine, {
        envName: displayBlock.envName,
        declaredLengthMacros: effectiveDeclaredLengths,
      })
    : null;
  const blockHasMultiAlignmentColumns =
    displayBlock && displayBlockAnalysis
      ? displayBlockHasMultiAlignmentColumns(lines, displayBlock, displayBlockAnalysis)
      : false;
  const isLineNonBody = (ln: number): boolean =>
    displayBlockAnalysis?.byLine.get(ln)?.isNonBody ?? isNonBodyDisplayLine(lines[ln - 1] ?? '');
  const displayLogicalRows = displayBlock
    ? collectDisplayMathLogicalRows(
        lines,
        displayBlock.startLine,
        displayBlock.endLine,
        displayBlockAnalysis ?? undefined,
      )
    : [];

  let displayPageHintLines: ReadonlySet<number> | null = null;
  if (displayBlock && pageLineSet) {
    const hinted: number[] = [];
    let totalBody = 0;
    for (let ln = displayBlock.startLine; ln <= displayBlock.endLine; ln++) {
      if (isLineNonBody(ln)) continue;
      totalBody += 1;
      if (pageLineSet.has(ln)) {
        hinted.push(ln);
      }
    }
    if (hinted.length > 0 && hinted.length < totalBody) {
      displayPageHintLines = new Set(hinted);
    }
  }

  const pickBestBodyLine = (
    rowScoreByLine?: Map<number, number>,
    constrainedLines?: ReadonlySet<number> | null,
  ): number => {
    if (!displayBlock) return baseLine;
    const scanRange = (limitSet: ReadonlySet<number> | null): number => {
      let bestLn = -1;
      let bestScore = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let ln = displayBlock.startLine; ln <= displayBlock.endLine; ln++) {
        if (limitSet && !limitSet.has(ln)) continue;
        if (isLineNonBody(ln)) continue;
        const s = rowScoreByLine?.get(ln) ?? 0;
        const dist = Math.abs(ln - baseLine);
        if (bestLn === -1 || s > bestScore + 1e-6 || (Math.abs(s - bestScore) <= 1e-6 && dist < bestDist)) {
          bestLn = ln;
          bestScore = s;
          bestDist = dist;
        }
      }
      return bestLn;
    };
    const effectiveSet = constrainedLines ?? displayPageHintLines;
    if (effectiveSet && effectiveSet.size > 0) {
      const constrained = scanRange(effectiveSet);
      if (constrained !== -1) return constrained;
    }
    const unrestricted = scanRange(null);
    return unrestricted !== -1 ? unrestricted : baseLine;
  };

  const baseIsPureDelimiter = Boolean(displayBlock && isLineNonBody(baseLine));

  if (
    !pageTextData ||
    !pageTextData.spans ||
    pageTextData.spans.length === 0 ||
    !Number.isFinite(vpX) ||
    !Number.isFinite(vpY)
  ) {
    return collapsedFallbackFor(
      baseIsPureDelimiter ? pickBestBodyLine(undefined, displayPageHintLines) : baseLine,
    );
  }

  const rot = normalizeRotation(pageTextData.rotation);
  const W = Number.isFinite(pageTextData.viewportWidth) ? pageTextData.viewportWidth : 0;
  const H = Number.isFinite(pageTextData.viewportHeight) ? pageTextData.viewportHeight : 0;
  const hasRotation = rot !== 0 && W > 0 && H > 0;
  const uPt = hasRotation ? toUnrotatedPoint(vpX, vpY, W, H, rot) : { x: vpX, y: vpY };
  const uVpX = uPt.x;
  const uVpY = uPt.y;
  const unrotPageData = hasRotation ? toUnrotatedPageData(pageTextData) : pageTextData;
  const unrotVisualLines = groupSpansIntoLines(filterDecorativePdfSpans(unrotPageData.spans));
  const pageColSplitX = detectPageColumnSplitX(
    unrotVisualLines.map((vl) =>
      vl.spans.map((s) => ({
        left: s.left,
        right: s.left + Math.max(0, s.width),
        text: s.str,
      })),
    ),
    unrotPageData.viewportWidth,
    displayBlockAnalysis?.explicitTagLabels,
  );

  let hasMathInWindow = displayBlock !== null;
  if (!hasMathInWindow) {
    for (let ln = minLine; ln <= maxLine; ln++) {
      if (hasInlineMathSyntax(lines[ln - 1] ?? '')) {
        hasMathInWindow = true;
        break;
      }
    }
  }

  let scopedLiteralParenTags: ReadonlySet<string> | undefined;
  if (displayBlock && displayBlockAnalysis) {
    if (baseIsPureDelimiter) {
      scopedLiteralParenTags = displayBlockAnalysis.standaloneLiteralParenTags;
    } else {
      const rowStandalone = new Set<string>();
      for (const baseLogicalRow of displayLogicalRows) {
        if (!baseLogicalRow.lines.includes(baseLine)) continue;
        for (const ln of baseLogicalRow.lines) {
          const lineTags = displayBlockAnalysis.byLine.get(ln)?.standaloneLiteralParenTags;
          if (lineTags) {
            for (const tag of lineTags) {
              rowStandalone.add(tag);
            }
          }
        }
      }
      scopedLiteralParenTags = rowStandalone;
    }
  }

  const words: PdfWord[] = hasMathInWindow
    ? buildPdfMathTokens(unrotPageData, displayBlock !== null, {
        allowEquationTags: displayBlock
          ? displayBlockCanHaveTags(
              displayBlock.envName,
              Boolean(displayBlockAnalysis?.hasExplicitTag),
            )
          : true,
        literalParenTags: scopedLiteralParenTags,
        multiChunkLiteralParenTags:
          displayBlockAnalysis && displayBlockAnalysis.literalParenTags.size > 0
            ? displayBlockAnalysis.literalParenTags
            : undefined,
        explicitTagLabels:
          displayBlockAnalysis && displayBlockAnalysis.explicitTagLabels.size > 0
            ? displayBlockAnalysis.explicitTagLabels
            : undefined,
      })
    : buildPdfTextWords(unrotPageData);

  if (words.length === 0) {
    return collapsedFallbackFor(
      baseIsPureDelimiter ? pickBestBodyLine(undefined, displayPageHintLines) : baseLine,
    );
  }

  let clickedWord = findClickedPdfWord(words, uVpX, uVpY);
  let proseWordsCache: PdfWord[] | null = hasMathInWindow ? null : words;
  if (!clickedWord && hasMathInWindow) {
    proseWordsCache = buildPdfTextWords(unrotPageData);
    clickedWord = findClickedPdfWord(proseWordsCache, uVpX, uVpY);
  }

  if (!clickedWord) {
    return collapsedFallbackFor(
      baseIsPureDelimiter ? pickBestBodyLine(undefined, displayPageHintLines) : baseLine,
    );
  }

  const closestCharIdxFor = (w: PdfWord): number => {
    if (
      w.charOffsets &&
      w.dirX !== undefined &&
      w.dirY !== undefined &&
      w.advanceOriginX !== undefined &&
      w.advanceOriginY !== undefined
    ) {
      const proj = (uVpX - w.advanceOriginX) * w.dirX + (uVpY - w.advanceOriginY) * w.dirY;
      let bestIdx = 0;
      let minD = Number.POSITIVE_INFINITY;
      for (let c = 0; c < w.charOffsets.length; c++) {
        const d = Math.abs(proj - w.charOffsets[c]);
        if (d < minD) {
          minD = d;
          bestIdx = c;
        }
      }
      return bestIdx;
    }
    let bestIdx = 0;
    let minDx = Number.POSITIVE_INFINITY;
    for (let c = 0; c < w.charXs.length; c++) {
      const dx = Math.abs(uVpX - w.charXs[c]);
      if (dx < minDx) {
        minDx = dx;
        bestIdx = c;
      }
    }
    return bestIdx;
  };

  const buildClickedGeometry = (
    w: PdfWord,
    charIdx: number,
  ): { clickedWordRect: SyncTexRect; clickedCaret: PdfSyncCaret } => {
    const rawRect: SyncTexRect = {
      left: w.left - 1.5,
      top: w.top - 1,
      width: w.width + 3,
      height: w.height + 2,
    };
    const rawCaret = buildWordCaret(w, charIdx);
    if (!hasRotation) {
      return { clickedWordRect: rawRect, clickedCaret: rawCaret };
    }
    return {
      clickedWordRect: fromUnrotatedRect(rawRect, W, H, rot),
      clickedCaret: fromUnrotatedCaret(rawCaret, W, H, rot),
    };
  };

  const clickedCharIdx = closestCharIdxFor(clickedWord);
  const baseGeom = buildClickedGeometry(clickedWord, clickedCharIdx);

  const tokensByLine = new Map<number, SourceToken[]>();
  const windowTokens: SourceToken[] = [];
  const adjacentProseTokens: SourceToken[] = [];
  const nonDisplayProseTokens: SourceToken[] = [];

  for (let ln = minLine; ln <= maxLine; ln++) {
    const lineText = lines[ln - 1] ?? '';
    const lineInDisplayMath = Boolean(
      displayBlock && ln >= displayBlock.startLine && ln <= displayBlock.endLine,
    );
    if (lineInDisplayMath) {
      const proseRanges = displayBlockAnalysis?.byLine.get(ln)?.proseRanges;
      if (proseRanges && proseRanges.length > 0) {
        const proseChars = Array.from({ length: lineText.length }, () => ' ');
        for (const pr of proseRanges) {
          const hi = Math.min(lineText.length, pr.endCol);
          for (let c = Math.max(0, pr.startCol); c < hi; c++) {
            proseChars[c] = lineText[c];
          }
        }
        const adjToks = tokenizeLatexLine(proseChars.join(''), ln, {
          includeMathSymbols: true,
          mathMode: false,
          initialInMath: false,
          declaredLengthMacros: effectiveDeclaredLengths,
        });
        adjacentProseTokens.push(...adjToks);
      }
    }
    if (lineInDisplayMath && isLineNonBody(ln)) {
      tokensByLine.set(ln, []);
      continue;
    }
    const tokenText = lineInDisplayMath
      ? (displayBlockAnalysis?.byLine.get(ln)?.maskedText ?? lineText)
      : lineText;
    let lineTokens = tokenizeLatexLine(
      tokenText,
      ln,
      hasMathInWindow
        ? {
            includeMathSymbols: true,
            mathMode: lineInDisplayMath,
            initialInMath: Boolean(lineInDisplayMath && displayBlock && ln > displayBlock.startLine),
            declaredLengthMacros: effectiveDeclaredLengths,
          }
        : effectiveDeclaredLengths.size > 0
          ? { declaredLengthMacros: effectiveDeclaredLengths }
          : undefined,
    );
    if (lineInDisplayMath) {
      const bodySegs = displayBlockAnalysis?.byLine.get(ln)?.segments.filter((s) => s.hasBody);
      if (bodySegs && bodySegs.length > 0) {
        lineTokens = lineTokens.filter((tok) =>
          bodySegs.some((s) => tok.startCol >= s.startCol && tok.startCol < s.endCol),
        );
      }
    } else {
      nonDisplayProseTokens.push(...lineTokens);
    }
    tokensByLine.set(ln, lineTokens);
    windowTokens.push(...lineTokens);
  }

  const clickedMathTok = clickedWord as PdfMathToken;
  const expandedAllTokens = hasMathInWindow
    ? expandMathTokensForSource(words as PdfMathToken[], windowTokens, {
        keepWordIdx: clickedWord.wordIndex,
      })
    : null;
  const clickedTokCenter = clickedWord.left + clickedWord.width * 0.5;
  const scopeMathToClickedCol =
    !clickedMathTok.isEquationTag &&
    pageColSplitX !== null &&
    displayBlock !== null &&
    !blockHasMultiAlignmentColumns;
  const rowBands = expandedAllTokens
    ? clusterMathRowBands(
        scopeMathToClickedCol
          ? filterItemsBySplitX(expandedAllTokens, clickedTokCenter, pageColSplitX)
          : expandedAllTokens,
      )
    : null;

  if (hasMathInWindow && clickedMathTok.isEquationTag && expandedAllTokens && rowBands) {
    return resolveEquationTagInverseTarget({
      clickedMathTok,
      words,
      expandedAllTokens,
      rowBands,
      unrotVisualLines,
      viewportWidth: unrotPageData.viewportWidth,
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
      pageDisplayLines: opts?.pageDisplayLines,
      isLineNonBody,
      firstNonWsFor,
      pickBestBodyLine,
      baseGeom,
      collapsedFallbackFor,
    });
  }

  let hyphenProseWord: PdfWord | null = clickedWord.splitJoinedNorm ? clickedWord : null;
  if (
    hasMathInWindow &&
    !hyphenProseWord &&
    !clickedMathTok.isMathSym &&
    clickedWord.norm.length >= 3
  ) {
    if (!proseWordsCache) {
      proseWordsCache = buildPdfTextWords(unrotPageData);
    }
    const foundProse = findClickedPdfWord(proseWordsCache, uVpX, uVpY);
    if (foundProse?.splitJoinedNorm && foundProse.norm === clickedWord.norm) {
      hyphenProseWord = foundProse;
    }
  }

  interface InverseCandidateEval {
    word: PdfWord;
    charIdx: number;
    rowScoreByLine: Map<number, number>;
    constrainedLines: ReadonlySet<number> | null;
    pageLines: ReadonlySet<number> | null;
    ambiguousDisplayRow: boolean;
    matchedOutsideConstraint: boolean;
    bestTok: SourceToken | null;
    bestScore: number;
    bestBaseScore: number;
    bestContextScore: number;
    bestTokLine: number;
    bestPair: {
      iL: number;
      iR: number;
      leftIdx: number;
      rightIdx: number;
      score: number;
    } | null;
  }

  const evaluateCandidate = (
    candWord: PdfWord,
    candRowBands: MathRowBand[] | null,
    candHyphenProse: PdfWord | null,
  ): InverseCandidateEval => {
    const candMath = candWord as PdfMathToken;
    let leftPdfNorms: string[];
    let rightPdfNorms: string[];
    let clickedBand: MathRowBand | null = null;
    if (candRowBands) {
      const spatial = getSpatialMathNeighbors(candRowBands, candMath);
      leftPdfNorms = spatial.left.slice(0, 4).map((w) => w.norm);
      rightPdfNorms = spatial.right.slice(0, 4).map((w) => w.norm);
      clickedBand = spatial.band;
    } else {
      leftPdfNorms = getPdfLeftNeighbors(words, candWord.wordIndex, 3).map((w) => w.norm);
      rightPdfNorms = getPdfRightNeighbors(words, candWord.wordIndex, 3).map((w) => w.norm);
    }

    const rowScoreByLine = new Map<number, number>();
    const rowScoreByRowIndex = new Map<number, number>();
    let constrainedLines: ReadonlySet<number> | null = null;
    let pageLines: ReadonlySet<number> | null = null;
    let ordinalMap: Map<number, number> | null = null;
    let ambiguousDisplayRow = false;
    if (displayBlock && clickedBand) {
      const ordinalResult = candRowBands
        ? computeDisplayBandOrdinalMap(
            candRowBands,
            clickedBand,
            displayLogicalRows,
            tokensByLine,
            opts?.pageDisplayLines,
          )
        : null;
      ordinalMap = ordinalResult?.ordinalMap ?? null;
      const ordinalByRowIndex = ordinalResult?.ordinalByRowIndex ?? null;
      constrainedLines = ordinalResult?.constrainedLines ?? null;
      pageLines = ordinalResult?.pageLines ?? null;
      ambiguousDisplayRow = Boolean(ordinalResult?.ambiguousRow);
      const activeConstrained = constrainedLines;
      for (const row of displayLogicalRows) {
        const combinedScore =
          scoreMathRowAgainstLine(
            clickedBand.tokens,
            collectDisplayRowTokens(row, tokensByLine),
          ) * 75;
        const rowInConstrained = Boolean(
          activeConstrained && row.lines.some((ln) => activeConstrained.has(ln)),
        );
        const rowOrdWeight = ordinalByRowIndex?.get(row.rowIndex) ?? 0;
        const rowTotalScore =
          combinedScore + (rowInConstrained ? 30 : 0) + rowOrdWeight * 32;
        rowScoreByRowIndex.set(row.rowIndex, rowTotalScore);
        for (const ln of row.lines) {
          const prev = rowScoreByLine.get(ln);
          rowScoreByLine.set(
            ln,
            prev === undefined ? rowTotalScore : Math.max(prev, rowTotalScore),
          );
        }
      }
    }

    const expandDisplayHintLines = (lineSet: ReadonlySet<number> | null): Set<number> | null => {
      if (!lineSet || lineSet.size === 0) return null;
      const expanded = new Set(lineSet);
      if (pageLineSet && displayBlock) {
        for (const ln of pageLineSet) {
          if (ln < displayBlock.startLine || ln > displayBlock.endLine) {
            expanded.add(ln);
          }
        }
      }
      return expanded;
    };

    const allowedCandidateLines = expandDisplayHintLines(constrainedLines);
    const hintedCandidateLines = expandDisplayHintLines(pageLines);
    const activePageLines = constrainedLines ?? pageLines;
    const disableLineProximityBonus =
      baseIsPureDelimiter || Boolean(activePageLines && !activePageLines.has(baseLine));

    const looksShortOrNumeric =
      /^\d+$/.test(candWord.text) || candWord.text.length <= 4;

    const runCandidateSearch = (allowedLines: ReadonlySet<number> | null) => {
      let bestTok: SourceToken | null = null;
      let bestScore = -1;
      let bestBaseScore = 0;
      let bestContextScore = 0;
      let bestTokLine = baseLine;
      const bestRowTieSet = new Set<string>();

      const recordScore = (
        score: number,
        base: number,
        tok: SourceToken,
        contextScore: number,
        tokLine: number,
        rowKey: string,
      ): void => {
        if (score > bestScore + 1e-6) {
          bestScore = score;
          bestBaseScore = base;
          bestTok = tok;
          bestContextScore = contextScore;
          bestTokLine = tokLine;
          bestRowTieSet.clear();
          bestRowTieSet.add(rowKey);
        } else if (score > bestScore) {
          bestScore = score;
          bestBaseScore = base;
          bestTok = tok;
          bestContextScore = contextScore;
          bestTokLine = tokLine;
          bestRowTieSet.add(rowKey);
        } else if (bestTok !== null && Math.abs(score - bestScore) <= 1e-6) {
          bestRowTieSet.add(rowKey);
        }
      };

      for (let idx = 0; idx < windowTokens.length; idx++) {
        const tok = windowTokens[idx];
        const tokLine = tok.line ?? baseLine;
        if (allowedLines && !allowedLines.has(tokLine)) continue;
        const delta = Math.abs(tokLine - baseLine);
        const lineBonus = disableLineProximityBonus ? 0 : delta === 0 ? 25 : delta === 1 ? 10 : 0;
        const tokRow =
          displayLogicalRows.length > 0 ? findLogicalRowForToken(tok, displayLogicalRows) : null;
        const rowKey = tokRow ? `r:${tokRow.rowIndex}` : `l:${tokLine}`;
        const rowScore = tokRow
          ? (rowScoreByRowIndex.get(tokRow.rowIndex) ?? 0)
          : (rowScoreByLine.get(tokLine) ?? 0);

        if (tok.kind === 'macro') {
          if (!looksShortOrNumeric) continue;
          const srcLeft = getSourceNeighborNorms(
            windowTokens,
            idx,
            -1,
            2,
            3,
            allowedLines,
            baseLine,
            displayLogicalRows,
            tokRow,
          );
          const srcRight = getSourceNeighborNorms(
            windowTokens,
            idx,
            1,
            2,
            3,
            allowedLines,
            baseLine,
            displayLogicalRows,
            tokRow,
          );
          const leftMatch =
            srcLeft.length > 0 &&
            (leftPdfNorms[0] === srcLeft[0] ||
              (leftPdfNorms.length > 1 && leftPdfNorms[1] === srcLeft[0]));
          const rightMatch =
            srcRight.length > 0 &&
            (rightPdfNorms[0] === srcRight[0] ||
              (rightPdfNorms.length > 1 && rightPdfNorms[1] === srcRight[0]));

          if (!leftMatch && !rightMatch) continue;
          const contextScore = leftMatch && rightMatch ? 110 : 70;
          const score = contextScore + lineBonus + rowScore;
          recordScore(score, 0, tok, contextScore, tokLine, rowKey);
          continue;
        }

        const activeClickedPdf = candHyphenProse
          ? {
              norm: candWord.norm,
              rawSym: candMath.rawSym,
              isSubAtom: candMath.isSubAtom,
              fontName: candMath.fontName,
              splitJoinedNorm: candHyphenProse.splitJoinedNorm,
            }
          : candMath;
        const base = scoreBaseTokenPair(tok, activeClickedPdf, hasMathInWindow);
        if (base === 0) continue;

        const srcLeft = getSourceNeighborNorms(
          windowTokens,
          idx,
          -1,
          5,
          6,
          allowedLines,
          baseLine,
          displayLogicalRows,
          tokRow,
        );
        const srcRight = getSourceNeighborNorms(
          windowTokens,
          idx,
          1,
          5,
          6,
          allowedLines,
          baseLine,
          displayLogicalRows,
          tokRow,
        );
        const contextScore =
          scoreContextAlignment(leftPdfNorms, srcLeft, [35, 20, 10], hasMathInWindow) +
          scoreContextAlignment(rightPdfNorms, srcRight, [35, 20, 10], hasMathInWindow);

        const score = base + contextScore + lineBonus + rowScore;
        recordScore(score, base, tok, contextScore, tokLine, rowKey);
      }

      let bestPair: InverseCandidateEval['bestPair'] = null;
      if (leftPdfNorms.length > 0 && rightPdfNorms.length > 0) {
        for (let iL = 0; iL < windowTokens.length; iL++) {
          const tokL = windowTokens[iL];
          const tokLLine = tokL.line ?? baseLine;
          if (allowedLines && !allowedLines.has(tokLLine)) continue;
          if (tokL.kind === 'macro' || !tokL.norm) continue;
          const leftIdx = findNormIndex(leftPdfNorms, tokL, hasMathInWindow);
          if (leftIdx === -1) continue;
          const tokLRow =
            displayLogicalRows.length > 0
              ? findLogicalRowForToken(tokL, displayLogicalRows)
              : null;

          const maxR = Math.min(windowTokens.length - 1, iL + 6);
          for (let iR = iL + 1; iR <= maxR; iR++) {
            const tokR = windowTokens[iR];
            const tokRLine = tokR.line ?? baseLine;
            if (allowedLines && !allowedLines.has(tokRLine)) continue;
            if (tokR.kind === 'macro' || !tokR.norm) continue;
            if (
              displayLogicalRows.length > 0 &&
              findLogicalRowForToken(tokR, displayLogicalRows) !== tokLRow
            ) {
              continue;
            }
            const rightIdx = findNormIndex(rightPdfNorms, tokR, hasMathInWindow);
            if (rightIdx === -1) continue;

            const gap = iR - iL;
            const lineDist = Math.abs(tokLLine - baseLine);
            const linePenalty = disableLineProximityBonus ? 0 : lineDist * 5;
            const rowScore = tokLRow
              ? (rowScoreByRowIndex.get(tokLRow.rowIndex) ?? 0)
              : (rowScoreByLine.get(tokLLine) ?? 0);
            const pairScore =
              100 - leftIdx * 20 - rightIdx * 20 - gap * 4 - linePenalty + rowScore;
            if (!bestPair || pairScore > bestPair.score) {
              bestPair = { iL, iR, leftIdx, rightIdx, score: pairScore };
            }
          }
        }
      }

      return {
        bestTok,
        bestScore,
        bestBaseScore,
        bestContextScore,
        bestTokLine,
        bestPair,
        tiedBestLineCount: bestRowTieSet.size,
      };
    };

    let searchRes: ReturnType<typeof runCandidateSearch>;
    let matchedOutsideConstraint = false;
    if (allowedCandidateLines) {
      searchRes = runCandidateSearch(allowedCandidateLines);
      if (
        !(searchRes.bestTok !== null && searchRes.bestScore >= 65) &&
        searchRes.bestPair === null
      ) {
        searchRes = runCandidateSearch(null);
        if (searchRes.bestTok !== null && !allowedCandidateLines.has(searchRes.bestTokLine)) {
          matchedOutsideConstraint = true;
        }
      }
    } else if (hintedCandidateLines) {
      const hintedRes = runCandidateSearch(hintedCandidateLines);
      if (hintedRes.bestTok !== null && hintedRes.bestScore >= 65) {
        searchRes = hintedRes;
        if (!ordinalMap && hintedRes.tiedBestLineCount >= 2) {
          ambiguousDisplayRow = true;
        }
      } else {
        const fallbackRes = runCandidateSearch(null);
        if (
          hintedRes.bestPair &&
          !(fallbackRes.bestTok !== null && fallbackRes.bestScore >= 65)
        ) {
          searchRes = hintedRes;
        } else {
          searchRes = fallbackRes;
          if (
            fallbackRes.bestTok !== null &&
            !hintedCandidateLines.has(fallbackRes.bestTokLine)
          ) {
            matchedOutsideConstraint = true;
          }
        }
      }
    } else {
      searchRes = runCandidateSearch(null);
    }

    return {
      word: candWord,
      charIdx: closestCharIdxFor(candWord),
      rowScoreByLine,
      constrainedLines,
      pageLines,
      ambiguousDisplayRow,
      matchedOutsideConstraint,
      bestTok: searchRes.bestTok,
      bestScore: searchRes.bestScore,
      bestBaseScore: searchRes.bestBaseScore,
      bestContextScore: searchRes.bestContextScore,
      bestTokLine: searchRes.bestTokLine,
      bestPair: searchRes.bestPair,
    };
  };

  const wholeEval = evaluateCandidate(clickedWord, rowBands, hyphenProseWord);
  let chosenEval = wholeEval;

  if (
    hasMathInWindow &&
    clickedMathTok.subAtoms &&
    clickedMathTok.subAtoms.length >= 2 &&
    windowTokens.length > 0
  ) {
    let clickedSubAtom = clickedMathTok.subAtoms[0];
    let bestAtomDist = Number.POSITIVE_INFINITY;
    const hasAdvanceAxis =
      clickedMathTok.dirX !== undefined &&
      clickedMathTok.dirY !== undefined &&
      clickedMathTok.advanceOriginX !== undefined &&
      clickedMathTok.advanceOriginY !== undefined;
    const clickProj = hasAdvanceAxis
      ? (uVpX - clickedMathTok.advanceOriginX!) * clickedMathTok.dirX! +
        (uVpY - clickedMathTok.advanceOriginY!) * clickedMathTok.dirY!
      : 0;
    for (const atom of clickedMathTok.subAtoms) {
      let d: number;
      if (hasAdvanceAxis && atom.charOffsets && atom.charOffsets.length >= 2) {
        const lo = Math.min(atom.charOffsets[0], atom.charOffsets[atom.charOffsets.length - 1]);
        const hi = Math.max(atom.charOffsets[0], atom.charOffsets[atom.charOffsets.length - 1]);
        const outside = clickProj < lo ? lo - clickProj : clickProj > hi ? clickProj - hi : 0;
        const centerDist = Math.abs(clickProj - (lo + hi) * 0.5);
        d = outside * 1000 + centerDist;
      } else {
        const dist = pointToRectDistance(uVpX, uVpY, atom);
        const centerDist = Math.hypot(
          uVpX - (atom.left + atom.width * 0.5),
          uVpY - (atom.top + atom.height * 0.5),
        );
        d = dist * 1000 + centerDist;
      }
      if (d < bestAtomDist) {
        bestAtomDist = d;
        clickedSubAtom = atom;
      }
    }
    const atomExpandedTokens = expandMathTokensForSource(words as PdfMathToken[], windowTokens, {
      forceExpandWordIdx: clickedMathTok.wordIndex,
    });
    const atomRowBands = clusterMathRowBands(
      scopeMathToClickedCol
        ? filterItemsBySplitX(atomExpandedTokens, clickedTokCenter, pageColSplitX)
        : atomExpandedTokens,
    );
    const atomEval = evaluateCandidate(clickedSubAtom, atomRowBands, null);

    const wholeOk = wholeEval.bestTok !== null && wholeEval.bestScore >= 65;
    const atomOk = atomEval.bestTok !== null && atomEval.bestScore >= 65;
    if (wholeOk && atomOk) {
      if (wholeEval.matchedOutsideConstraint !== atomEval.matchedOutsideConstraint) {
        chosenEval = atomEval.matchedOutsideConstraint ? wholeEval : atomEval;
      } else {
        const wholeIsOffLineZeroContext =
          !baseIsPureDelimiter &&
          wholeEval.bestTokLine !== baseLine &&
          wholeEval.bestContextScore === 0;
        const atomHasAnchor =
          atomEval.bestTokLine === baseLine || atomEval.bestContextScore > 0;
        if (wholeIsOffLineZeroContext && atomHasAnchor) {
          chosenEval = atomEval;
        } else if (wholeEval.bestTok!.norm === wholeEval.word.norm) {
          const sumInternalWeights = (count: number): number => {
            const weights = [35, 20, 10];
            let sum = 0;
            for (let wi = 0; wi < count && wi < weights.length; wi++) sum += weights[wi];
            return sum;
          };
          const subIdx = Math.max(0, clickedMathTok.subAtoms.indexOf(clickedSubAtom));
          const internalAtomBonus =
            sumInternalWeights(subIdx) +
            sumInternalWeights(Math.max(0, clickedMathTok.subAtoms.length - 1 - subIdx));
          if (atomEval.bestScore - internalAtomBonus > wholeEval.bestScore + 10) {
            chosenEval = atomEval;
          }
        } else if (atomEval.bestScore > wholeEval.bestScore) {
          chosenEval = atomEval;
        }
      }
    } else if (atomOk) {
      chosenEval = atomEval;
    } else if (!wholeOk && atomEval.bestPair) {
      if (!wholeEval.bestPair || atomEval.bestPair.score > wholeEval.bestPair.score) {
        chosenEval = atomEval;
      }
    }
  }

  const chosenGeom =
    chosenEval.word === clickedWord
      ? baseGeom
      : buildClickedGeometry(chosenEval.word, chosenEval.charIdx);

  const computeInverseCursorCol = (
    tok: SourceToken,
    activeWord: PdfWord,
    activeCharIdx: number,
    activeHyphen: PdfWord | null,
    partnerSource: ReadonlyArray<PdfWord>,
  ): number => {
    const wordGraphemeLen = (w: PdfWord): number => Math.max(1, w.charXs.length - 1);
    let col: number;
    if (tok.kind === 'macro') {
      col = tok.startCol;
    } else if (
      activeHyphen?.splitJoinedNorm &&
      tok.norm === activeHyphen.splitJoinedNorm &&
      tok.norm !== activeHyphen.norm &&
      activeHyphen.splitPartnerIndex !== undefined &&
      activeHyphen.splitPrefixLen !== undefined
    ) {
      const partner = partnerSource[activeHyphen.splitPartnerIndex];
      const activeLen = wordGraphemeLen(activeHyphen);
      const partnerLen = partner ? wordGraphemeLen(partner) : 0;
      const totalJoinedLen = partner
        ? activeHyphen.endsWithHyphen
          ? activeLen + partnerLen
          : partnerLen + activeLen
        : Math.max(1, activeHyphen.splitPrefixLen + activeLen);
      const joinedRenderedIdx = activeHyphen.endsWithHyphen
        ? activeCharIdx
        : activeHyphen.splitPrefixLen + activeCharIdx;
      const snapEnd = Boolean(activeHyphen.endsWithHyphen && activeCharIdx >= activeLen);
      col = renderedCharIdxToSourceCol(tok, joinedRenderedIdx, totalJoinedLen, snapEnd);
    } else {
      col = renderedCharIdxToSourceCol(tok, activeCharIdx, wordGraphemeLen(activeWord));
    }
    return Math.max(tok.startCol, Math.min(tok.endCol, col));
  };

  if (adjacentProseTokens.length > 0 && !clickedMathTok.isEquationTag && displayBlock) {
    if (!proseWordsCache) {
      proseWordsCache = buildPdfTextWords(unrotPageData);
    }
    const adjMatch = resolveAdjacentProseCandidate({
      proseWords: proseWordsCache,
      uVpX,
      uVpY,
      clickedMathTok,
      adjacentProseTokens,
      nonDisplayProseTokens,
      displayBlock,
      displayBlockAnalysis,
      lines,
      baseLine,
      pageColSplitX,
      chosenBestTok: chosenEval.bestTok,
      chosenBestScore: chosenEval.bestScore,
      chosenBestBaseScore: chosenEval.bestBaseScore,
      closestCharIdxFor,
      buildClickedGeometry,
      computeInverseCursorCol,
    });
    if (adjMatch) {
      return adjMatch;
    }
  }

  if (windowTokens.length === 0) {
    return collapsedFallbackFor(
      baseIsPureDelimiter
        ? pickBestBodyLine(
            chosenEval.rowScoreByLine,
            chosenEval.constrainedLines ?? chosenEval.pageLines ?? displayPageHintLines,
          )
        : baseLine,
      chosenGeom,
    );
  }

  const buildPairResult = (
    pair: NonNullable<InverseCandidateEval['bestPair']>,
  ): RefinedInverseTarget => {
    const tokL = windowTokens[pair.iL];
    const tokR = windowTokens[pair.iR];
    const between = windowTokens.slice(pair.iL + 1, pair.iR);

    if (between.length > 0) {
      const rep = between.find((t) => t.kind !== 'macro' && t.norm.length > 0) ?? between[0];
      return {
        line: rep.line ?? baseLine,
        fromCol: rep.startCol,
        toCol: rep.endCol,
        cursorCol: rep.startCol,
        matchedWord: true,
        matchQuality: 'context',
        ...chosenGeom,
      };
    }

    const useRightLine = tokL.line !== tokR.line && tokR.line === baseLine;
    const gapLine = useRightLine ? (tokR.line ?? baseLine) : (tokL.line ?? baseLine);
    const gapCol = useRightLine ? tokR.startCol : tokL.endCol;
    return {
      line: gapLine,
      fromCol: gapCol,
      toCol: gapCol,
      cursorCol: gapCol,
      matchedWord: false,
      matchQuality: 'context',
      ...chosenGeom,
    };
  };

  if (chosenEval.bestTok !== null && chosenEval.bestScore >= 65) {
    const isOffLineWeakContext =
      !baseIsPureDelimiter &&
      chosenEval.bestTokLine !== baseLine &&
      chosenEval.bestContextScore < 34;
    const immediateBaseGapPair =
      isOffLineWeakContext &&
      chosenEval.bestPair &&
      (windowTokens[chosenEval.bestPair.iL].line ?? baseLine) === baseLine &&
      (windowTokens[chosenEval.bestPair.iR].line ?? baseLine) === baseLine &&
      chosenEval.bestPair.leftIdx === 0 &&
      chosenEval.bestPair.rightIdx === 0 &&
      chosenEval.bestPair.iR - chosenEval.bestPair.iL <= 2
        ? chosenEval.bestPair
        : null;
    if (immediateBaseGapPair) {
      return buildPairResult(immediateBaseGapPair);
    }

    const bestTok = chosenEval.bestTok;
    const activeWord = chosenEval.word;
    const activeCharIdx = chosenEval.charIdx;
    const activeHyphen = activeWord === clickedWord ? hyphenProseWord : null;
    const cursorCol = computeInverseCursorCol(
      bestTok,
      activeWord,
      activeCharIdx,
      activeHyphen,
      proseWordsCache ?? words,
    );

    const isExactLexical =
      bestTok.kind !== 'macro' &&
      chosenEval.bestBaseScore >= 70 &&
      !chosenEval.ambiguousDisplayRow &&
      !chosenEval.matchedOutsideConstraint;
    return {
      line: bestTok.line ?? baseLine,
      fromCol: bestTok.startCol,
      toCol: bestTok.endCol,
      cursorCol,
      matchedWord: true,
      matchQuality: isExactLexical ? 'exact' : 'context',
      ...chosenGeom,
    };
  }

  if (chosenEval.bestPair) {
    return buildPairResult(chosenEval.bestPair);
  }

  return collapsedFallbackFor(
    baseIsPureDelimiter
      ? pickBestBodyLine(
          chosenEval.rowScoreByLine,
          chosenEval.constrainedLines ?? chosenEval.pageLines ?? displayPageHintLines,
        )
      : baseLine,
    chosenGeom,
  );
}
