import type { PdfPageTextData, SyncTexRect } from '../types.ts';
import type {
  ForwardRefineOptions,
  PdfMathToken,
  PdfWord,
  RefinedForwardTarget,
  SourceToken,
} from './types.ts';
import { hasInlineMathSyntax, rectsOverlapWithPadding } from './tables.ts';
import { analyzeDisplayMathBlock } from './display-math.ts';
import { tokenizeLatexLine } from './latex-tokenize.ts';
import {
  buildPdfTextWords,
  fromUnrotatedCaret,
  fromUnrotatedRect,
  normalizeRotation,
  toUnrotatedPageData,
  toUnrotatedRect,
} from './pdf-geometry.ts';
import { buildPdfMathTokens } from './pdf-math-tokens.ts';
import {
  buildWordCaret,
  clusterMathRowBands,
  expandMathTokensForSource,
  getPdfLeftNeighbors,
  getPdfRightNeighbors,
  getSpatialMathNeighbors,
  scoreBaseTokenPair,
  scoreContextAlignment,
  scoreMathRowAgainstLine,
} from './math-matching.ts';

function pickActiveSourceToken(
  tokens: ReadonlyArray<SourceToken>,
  cursorCol: number,
): SourceToken | null {
  if (tokens.length === 0) return null;

  let insideMatch: SourceToken | null = null;
  for (const tok of tokens) {
    if (cursorCol >= tok.startCol && cursorCol <= tok.endCol) {
      if (
        !insideMatch ||
        (cursorCol < tok.endCol && insideMatch.endCol === cursorCol)
      ) {
        insideMatch = tok;
      }
    }
  }
  if (insideMatch) return insideMatch;

  let closest: SourceToken = tokens[0];
  let bestDist = Number.POSITIVE_INFINITY;
  for (const tok of tokens) {
    const dist =
      cursorCol < tok.startCol
        ? tok.startCol - cursorCol
        : cursorCol - tok.endCol;
    const isPreceding = tok.endCol <= cursorCol;
    const adjustedDist = isPreceding ? dist - 0.1 : dist;
    if (adjustedDist < bestDist) {
      bestDist = adjustedDist;
      closest = tok;
    }
  }
  return closest;
}

function buildSingleBoxFallback(
  vpSyncRects: ReadonlyArray<SyncTexRect>,
  sourceLineText: string,
  cursorCol: number,
  opts?: ForwardRefineOptions,
): RefinedForwardTarget {
  const sorted = [...vpSyncRects].sort((a, b) => {
    if (Math.abs(a.top - b.top) > 4) return a.top - b.top;
    return a.left - b.left;
  });

  let rowRects = sorted;
  if (opts?.mathMode && opts.blockLineCount && opts.blockLineCount > 1 && sorted.length > 1) {
    const rows: SyncTexRect[][] = [];
    for (const r of sorted) {
      const rCy = r.top + r.height * 0.5;
      const lastRow = rows[rows.length - 1];
      if (lastRow) {
        const ref = lastRow[0];
        const refCy = ref.top + ref.height * 0.5;
        if (Math.abs(rCy - refCy) <= Math.max(8, Math.max(r.height, ref.height) * 0.6)) {
          lastRow.push(r);
          continue;
        }
      }
      rows.push([r]);
    }
    if (rows.length > 1) {
      const lineIdx = Math.max(0, opts.blockLineIndex ?? 0);
      const frac = lineIdx / Math.max(1, opts.blockLineCount - 1);
      const chosenRowIdx = Math.max(
        0,
        Math.min(rows.length - 1, Math.round(frac * (rows.length - 1))),
      );
      rowRects = rows[chosenRowIdx];
    }
  }

  const widths = rowRects.map((r) => Math.max(6, r.width));
  const totalWidth = widths.reduce((sum, w) => sum + w, 0);
  const lineFraction = Math.max(0, Math.min(1, cursorCol / Math.max(1, sourceLineText.length)));
  const targetDist = lineFraction * totalWidth;

  let acc = 0;
  let chosenIdx = rowRects.length - 1;
  let localFrac = 1;

  for (let i = 0; i < rowRects.length; i++) {
    const w = widths[i];
    if (acc + w >= targetDist || i === rowRects.length - 1) {
      chosenIdx = i;
      localFrac = w > 0 ? Math.max(0, Math.min(1, (targetDist - acc) / w)) : 0;
      break;
    }
    acc += w;
  }

  const chosen = rowRects[chosenIdx];
  const rectWidth = Math.max(6, chosen.width);
  const rectHeight = Math.max(10, chosen.height);
  const caretX = chosen.left + localFrac * rectWidth;

  return {
    viewportRect: {
      left: chosen.left,
      top: chosen.top,
      width: rectWidth,
      height: rectHeight,
    },
    caret: {
      x: caretX,
      top: chosen.top,
      height: rectHeight,
    },
    matchedWord: false,
  };
}

function sourceColToRenderedRatio(tok: SourceToken, cursorCol: number): number {
  const starts = tok.charStarts;
  const ends = tok.charEnds;
  if (!starts || !ends || starts.length === 0 || starts.length !== ends.length) {
    if (cursorCol <= tok.startCol) return 0;
    if (cursorCol >= tok.endCol) return 1;
    return 0.5;
  }
  const n = starts.length;
  if (cursorCol <= starts[0]) return 0;
  if (cursorCol >= ends[n - 1]) return 1;

  for (let k = 0; k < n; k++) {
    const s = starts[k];
    const e = ends[k];
    if (cursorCol >= s && cursorCol <= e) {
      let kEnd = k;
      while (kEnd + 1 < n && starts[kEnd + 1] === s && ends[kEnd + 1] === e) {
        kEnd++;
      }
      if (e - s === 1 && kEnd === k) {
        return (k + (cursorCol - s)) / n;
      }
      if (cursorCol === s) {
        return k / n;
      }
      if (cursorCol === e) {
        return (kEnd + 1) / n;
      }
      return (k + (kEnd - k + 1) * 0.5) / n;
    }
    if (k + 1 < n && cursorCol > e && cursorCol < starts[k + 1]) {
      return (k + 1) / n;
    }
  }

  return 0.5;
}

/**
 * Refine a forward SyncTeX highlight to a single PDF word/symbol and sub-character caret,
 * falling back cleanly to a single proportionally-placed SyncTeX rectangle.
 */
export function refineForwardSyncTarget(
  vpSyncRects: ReadonlyArray<SyncTexRect>,
  pageTextData: PdfPageTextData | null | undefined,
  sourceLineText: string,
  cursorCol: number,
  opts?: ForwardRefineOptions,
): RefinedForwardTarget | null {
  if (!vpSyncRects || vpSyncRects.length === 0) {
    return null;
  }

  const safeCol = Number.isFinite(cursorCol)
    ? Math.max(0, Math.min(Math.round(cursorCol), sourceLineText.length))
    : 0;

  const rot = normalizeRotation(pageTextData?.rotation);
  const W =
    pageTextData && Number.isFinite(pageTextData.viewportWidth)
      ? pageTextData.viewportWidth
      : 0;
  const H =
    pageTextData && Number.isFinite(pageTextData.viewportHeight)
      ? pageTextData.viewportHeight
      : 0;
  const hasRotation = rot !== 0 && W > 0 && H > 0;
  const unrotSyncRects = hasRotation
    ? vpSyncRects.map((r) => toUnrotatedRect(r, W, H, rot))
    : vpSyncRects;
  const unrotPageData =
    pageTextData && hasRotation ? toUnrotatedPageData(pageTextData) : pageTextData;

  const finalizeForwardTarget = (res: RefinedForwardTarget): RefinedForwardTarget => {
    if (!hasRotation) return res;
    return {
      ...res,
      viewportRect: fromUnrotatedRect(res.viewportRect, W, H, rot),
      caret: fromUnrotatedCaret(res.caret, W, H, rot),
    };
  };

  if (!unrotPageData || !unrotPageData.spans || unrotPageData.spans.length === 0) {
    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  const wantMath = Boolean(
    opts?.mathMode || opts?.initialInMath || hasInlineMathSyntax(sourceLineText),
  );
  let tokens = tokenizeLatexLine(
    sourceLineText,
    undefined,
    wantMath
      ? {
          includeMathSymbols: true,
          mathMode: Boolean(opts?.mathMode || opts?.initialInMath),
          initialInMath: opts?.initialInMath,
          declaredLengthMacros: opts?.declaredLengthMacros,
        }
      : opts?.declaredLengthMacros
        ? { declaredLengthMacros: opts.declaredLengthMacros }
        : undefined,
  );
  let activeToken = pickActiveSourceToken(tokens, safeCol);
  if (!activeToken) {
    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  // If the cursor is on a prose word of a mixed prose + inline-math line, preserve exact prose matching.
  let useMath = wantMath;
  if (wantMath && !opts?.mathMode && !activeToken.inMath) {
    useMath = false;
    tokens = tokenizeLatexLine(
      sourceLineText,
      undefined,
      opts?.declaredLengthMacros ? { declaredLengthMacros: opts.declaredLengthMacros } : undefined,
    );
    activeToken = pickActiveSourceToken(tokens, safeCol);
    if (!activeToken) {
      return finalizeForwardTarget(
        buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
      );
    }
  }

  const lineBlockAnalysis = useMath
    ? analyzeDisplayMathBlock(
        [sourceLineText],
        1,
        1,
        opts?.declaredLengthMacros ? { declaredLengthMacros: opts.declaredLengthMacros } : undefined,
      )
    : null;
  const forwardLiteralTags = lineBlockAnalysis?.standaloneLiteralParenTags;
  let forwardExplicitTags: ReadonlySet<string> | undefined = opts?.explicitTagLabels;
  if (lineBlockAnalysis && lineBlockAnalysis.explicitTagLabels.size > 0) {
    const merged = new Set<string>(opts?.explicitTagLabels);
    for (const label of lineBlockAnalysis.explicitTagLabels) {
      merged.add(label);
    }
    forwardExplicitTags = merged;
  }
  const mathAllTokens = useMath
    ? buildPdfMathTokens(unrotPageData, Boolean(opts?.mathMode), {
        allowEquationTags: opts?.allowEquationTags,
        literalParenTags: forwardLiteralTags,
        multiChunkLiteralParenTags:
          lineBlockAnalysis && lineBlockAnalysis.literalParenTags.size > 0
            ? lineBlockAnalysis.literalParenTags
            : undefined,
        explicitTagLabels:
          forwardExplicitTags && forwardExplicitTags.size > 0 ? forwardExplicitTags : undefined,
      })
    : null;
  const basePdfTokens = mathAllTokens
    ? mathAllTokens.filter((t) => !t.isEquationTag)
    : null;
  const expandOpts =
    useMath && activeToken.inMath && activeToken.norm.length === 1
      ? { forceExpandNorm: activeToken.norm }
      : undefined;
  const words: PdfWord[] = basePdfTokens
    ? expandMathTokensForSource(basePdfTokens, tokens, expandOpts)
    : buildPdfTextWords(unrotPageData);

  if (words.length === 0) {
    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  const padTightX = useMath ? 14 : 12;
  const padTightY = useMath ? 10 : 6;
  const padWideX = useMath ? 26 : 24;
  const padWideY = useMath ? 18 : 14;

  let candidateIndices: number[] = [];
  for (let i = 0; i < words.length; i++) {
    if (unrotSyncRects.some((r) => rectsOverlapWithPadding(words[i], r, padTightX, padTightY))) {
      candidateIndices.push(i);
    }
  }
  if (candidateIndices.length === 0) {
    for (let i = 0; i < words.length; i++) {
      if (unrotSyncRects.some((r) => rectsOverlapWithPadding(words[i], r, padWideX, padWideY))) {
        candidateIndices.push(i);
      }
    }
  }

  if (candidateIndices.length === 0) {
    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  const rowBands = useMath ? clusterMathRowBands(words as PdfMathToken[]) : null;
  const rowBonusByWord = new Map<PdfMathToken, number>();
  const bandFracByWord = new Map<PdfMathToken, number>();
  if (useMath && opts?.mathMode && candidateIndices.length > 0) {
    const candBands = clusterMathRowBands(
      candidateIndices.map((i) => words[i] as PdfMathToken),
      unrotSyncRects,
    );
    if (candBands.length > 1) {
      for (let bIdx = 0; bIdx < candBands.length; bIdx++) {
        const band = candBands[bIdx];
        const overlap = scoreMathRowAgainstLine(band.tokens, tokens) * 120;
        let posTie = 0;
        if (opts.blockLineCount && opts.blockLineCount > 1 && opts.blockLineIndex !== undefined) {
          const srcFrac = Math.max(0, Math.min(1, opts.blockLineIndex / (opts.blockLineCount - 1)));
          const bandFrac = bIdx / (candBands.length - 1);
          posTie = 16 * (1 - Math.abs(srcFrac - bandFrac));
        }
        const bonus = overlap + posTie;
        for (let tIdx = 0; tIdx < band.tokens.length; tIdx++) {
          const tok = band.tokens[tIdx];
          rowBonusByWord.set(tok, bonus);
          bandFracByWord.set(
            tok,
            band.tokens.length > 1 ? tIdx / (band.tokens.length - 1) : 0.5,
          );
        }
      }
    }
  }

  const getNeighborsForIdx = (idx: number, count: number): { left: string[]; right: string[] } => {
    if (rowBands) {
      const sp = getSpatialMathNeighbors(rowBands, words[idx] as PdfMathToken);
      return {
        left: sp.left.slice(0, count).map((n) => n.norm),
        right: sp.right.slice(0, count).map((n) => n.norm),
      };
    }
    return {
      left: getPdfLeftNeighbors(words, idx, count).map((n) => n.norm),
      right: getPdfRightNeighbors(words, idx, count).map((n) => n.norm),
    };
  };

  const charRatio = sourceColToRenderedRatio(activeToken, safeCol);
  const activeTokIdx = tokens.indexOf(activeToken);

  if (activeToken.kind === 'macro') {
    let prevWordTok: SourceToken | null = null;
    for (let i = activeTokIdx - 1; i >= 0; i--) {
      if (tokens[i].kind !== 'macro' && tokens[i].norm.length > 0) {
        prevWordTok = tokens[i];
        break;
      }
    }
    let nextWordTok: SourceToken | null = null;
    for (let i = activeTokIdx + 1; i < tokens.length; i++) {
      if (tokens[i].kind !== 'macro' && tokens[i].norm.length > 0) {
        nextWordTok = tokens[i];
        break;
      }
    }

    let bestIdx = -1;
    let bestScore = -1;
    for (const idx of candidateIndices) {
      const w = words[idx];
      let score = 0;
      const { left: leftN, right: rightN } = getNeighborsForIdx(idx, 2);

      if (prevWordTok) {
        if (leftN[0] === prevWordTok.norm) score += 50;
        else if (leftN[1] === prevWordTok.norm) score += 30;
      }
      if (nextWordTok) {
        if (rightN[0] === nextWordTok.norm) score += 50;
        else if (rightN[1] === nextWordTok.norm) score += 30;
      }
      if (score === 0) continue;

      if (/^\d+[a-z]?$/i.test(w.text) || w.text.length <= 4) {
        score += 20;
      }
      if (unrotSyncRects.some((r) => rectsOverlapWithPadding(w, r, 2, 2))) {
        score += 10;
      }
      score += rowBonusByWord.get(w as PdfMathToken) ?? 0;

      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    }

    if (bestIdx !== -1 && bestScore >= 45) {
      const matched = words[bestIdx];
      const matchedLen = Math.max(1, matched.charXs.length - 1);
      const caretIdx = Math.max(
        0,
        Math.min(matchedLen, Math.round(charRatio * matchedLen)),
      );
      return finalizeForwardTarget({
        viewportRect: {
          left: matched.left - 1.5,
          top: matched.top - 1,
          width: matched.width + 3,
          height: matched.height + 2,
        },
        caret: buildWordCaret(matched, caretIdx),
        matchedWord: true,
        matchedText: matched.text,
      });
    }

    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  if (!activeToken.norm) {
    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  const leftSrcNorms: string[] = [];
  for (let i = activeTokIdx - 1; i >= 0 && leftSrcNorms.length < 3; i--) {
    if (tokens[i].kind !== 'macro' && tokens[i].norm.length > 0) {
      leftSrcNorms.push(tokens[i].norm);
    }
  }
  const rightSrcNorms: string[] = [];
  for (let i = activeTokIdx + 1; i < tokens.length && rightSrcNorms.length < 3; i++) {
    if (tokens[i].kind !== 'macro' && tokens[i].norm.length > 0) {
      rightSrcNorms.push(tokens[i].norm);
    }
  }

  const wordTokens = tokens.filter((t) => t.norm.length > 0);
  const posInWordTokens = wordTokens.indexOf(activeToken);
  const srcFrac = wordTokens.length > 1 && posInWordTokens >= 0
    ? posInWordTokens / (wordTokens.length - 1)
    : 0.5;

  let bestCandPos = -1;
  let bestScore = -1;
  let bestHasContext = false;
  let bestBaseScore = 0;

  for (let candPos = 0; candPos < candidateIndices.length; candPos++) {
    const idx = candidateIndices[candPos];
    const w = words[idx];

    const baseScore = scoreBaseTokenPair(activeToken, w as PdfMathToken, useMath);
    const { left: leftNeighbors, right: rightNeighbors } = getNeighborsForIdx(idx, 5);
    const contextScore =
      scoreContextAlignment(leftSrcNorms, leftNeighbors, [35, 22, 12], useMath) +
      scoreContextAlignment(rightSrcNorms, rightNeighbors, [35, 22, 12], useMath);

    if (baseScore === 0 && contextScore < 50) {
      continue;
    }

    const candFrac =
      bandFracByWord.get(w as PdfMathToken) ??
      (candidateIndices.length > 1 ? candPos / (candidateIndices.length - 1) : 0.5);
    const posBonus = 10 * (1 - Math.abs(srcFrac - candFrac));
    const rowBonus = rowBonusByWord.get(w as PdfMathToken) ?? 0;
    const totalScore = baseScore + contextScore + posBonus + rowBonus;

    if (totalScore > bestScore) {
      bestScore = totalScore;
      bestCandPos = candPos;
      bestHasContext = contextScore > 0;
      bestBaseScore = baseScore;
    }
  }

  const meetsThreshold =
    bestCandPos !== -1 &&
    (bestScore >= 50 || (bestHasContext && bestScore >= 35 && bestBaseScore > 0));

  if (!meetsThreshold) {
    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  let targetWord = words[candidateIndices[bestCandPos]];
  const targetGraphemeLen = Math.max(1, targetWord.charXs.length - 1);
  let caretIdx = Math.max(
    0,
    Math.min(targetGraphemeLen, Math.round(charRatio * targetGraphemeLen)),
  );

  // Split cross-line hyphenated match: select exact half containing charRatio
  if (
    targetWord.splitJoinedNorm &&
    targetWord.splitJoinedNorm === activeToken.norm &&
    targetWord.norm !== activeToken.norm &&
    targetWord.splitPartnerIndex !== undefined &&
    targetWord.splitPrefixLen !== undefined
  ) {
    const partner = words[targetWord.splitPartnerIndex];
    if (partner) {
      const firstHalf = targetWord.endsWithHyphen ? targetWord : partner;
      const secondHalf = targetWord.endsWithHyphen ? partner : targetWord;
      const firstLen = Math.max(1, firstHalf.charXs.length - 1);
      const secondLen = Math.max(1, secondHalf.charXs.length - 1);
      const totalJoinedLen = Math.max(1, firstLen + secondLen);
      const splitFrac = firstLen / totalJoinedLen;
      const splitIdx = firstLen;
      const hasSoftHyphenGap =
        activeToken.charStarts &&
        activeToken.charEnds &&
        splitIdx > 0 &&
        splitIdx < activeToken.charStarts.length &&
        activeToken.charEnds[splitIdx - 1] < activeToken.charStarts[splitIdx];

      const chooseSecondHalf =
        hasSoftHyphenGap
          ? safeCol >= activeToken.charStarts![splitIdx]
          : charRatio > splitFrac;

      if (!chooseSecondHalf) {
        targetWord = firstHalf;
        const localRatio = splitFrac > 0 ? charRatio / splitFrac : 0;
        caretIdx = Math.max(
          0,
          Math.min(firstLen, Math.round(localRatio * firstLen)),
        );
      } else {
        targetWord = secondHalf;
        const remFrac = 1 - splitFrac;
        const localRatio = remFrac > 0 ? Math.max(0, (charRatio - splitFrac) / remFrac) : 0;
        caretIdx = Math.max(
          0,
          Math.min(secondLen, Math.round(localRatio * secondLen)),
        );
      }
    }
  }

  return finalizeForwardTarget({
    viewportRect: {
      left: targetWord.left - 1.5,
      top: targetWord.top - 1,
      width: targetWord.width + 3,
      height: targetWord.height + 2,
    },
    caret: buildWordCaret(targetWord, caretIdx),
    matchedWord: true,
    matchedText: targetWord.text,
  });
}
