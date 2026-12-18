import type { PdfSyncCaret, SyncTexRect } from '../types.ts';
import type {
  MathRowBand,
  PdfMathToken,
  PdfWord,
  RowLineMatchStats,
  SourceToken,
} from './types.ts';
import {
  BIG_OP_NORMS,
  RELATION_SYMBOLS,
  canonicalizeExactMathRaw,
  isCmexAliasMatch,
  isGenericMathOp,
  medianOf,
} from './tables.ts';

export function expandMathTokensForSource(
  tokens: ReadonlyArray<PdfMathToken>,
  sourceTokens: ReadonlyArray<SourceToken>,
  opts?: { forceExpandNorm?: string; forceExpandWordIdx?: number; keepWordIdx?: number },
): PdfMathToken[] {
  const sourceWholeNorms = new Set<string>();
  for (const t of sourceTokens) {
    if (t.kind !== 'macro' && t.norm.length >= 2) {
      sourceWholeNorms.add(t.norm);
    }
  }
  const expanded: PdfMathToken[] = [];
  for (const tok of tokens) {
    if (opts?.keepWordIdx !== undefined && tok.wordIndex === opts.keepWordIdx) {
      expanded.push(tok);
      continue;
    }
    const shouldExpand =
      tok.subAtoms &&
      tok.subAtoms.length > 0 &&
      (tok.wordIndex === opts?.forceExpandWordIdx ||
        !sourceWholeNorms.has(tok.norm) ||
        (opts?.forceExpandNorm !== undefined &&
          tok.subAtoms.some((a) => a.norm === opts.forceExpandNorm)));
    if (shouldExpand) {
      expanded.push(...tok.subAtoms!);
    } else {
      expanded.push(tok);
    }
  }
  return expanded;
}

function buildMathRowBandFromTokens(list: PdfMathToken[], mainHeightThresh = 9.5): MathRowBand {
  const maxH = Math.max(...list.map((t) => t.height), 0);
  const effThresh = Math.min(mainHeightThresh, 0.75 * maxH);
  const mainBs = list.filter((t) => t.height >= effThresh).map((t) => t.baselineY);
  const baselineY = medianOf(mainBs.length > 0 ? mainBs : list.map((t) => t.baselineY));
  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const t of list) {
    top = Math.min(top, t.top);
    bottom = Math.max(bottom, t.top + t.height);
  }
  const sorted = [...list].sort((a, b) => {
    const acx = a.left + a.width * 0.5;
    const bcx = b.left + b.width * 0.5;
    if (Math.abs(acx - bcx) > 0.5) return acx - bcx;
    return a.top - b.top;
  });
  return { baselineY, top, bottom, tokens: sorted };
}

function clusterMathRowBandsCore(tokens: ReadonlyArray<PdfMathToken>): MathRowBand[] {
  if (tokens.length === 0) return [];

  const mainHeightThresh = Math.max(
    7.5,
    Math.min(9.5, 0.8 * medianOf(tokens.map((t) => t.height))),
  );
  const sortedByBaseline = [...tokens].sort((a, b) => a.baselineY - b.baselineY);

  interface MicroBaseline {
    tokens: PdfMathToken[];
    baselines: number[];
    heights: number[];
    medianBaseline: number;
    medianHeight: number;
    mainHeight: number;
    mainHeightCount: number;
    hasRelation: boolean;
    allBigOps: boolean;
    minX: number;
    maxX: number;
  }

  const micros: MicroBaseline[] = [];
  for (const tok of sortedByBaseline) {
    const isRel =
      RELATION_SYMBOLS.has(tok.rawSym ?? '') || RELATION_SYMBOLS.has(tok.text);
    const isBigOp =
      BIG_OP_NORMS.has(tok.rawSym ?? '') || BIG_OP_NORMS.has(tok.norm);
    const last = micros[micros.length - 1];
    if (last && Math.abs(tok.baselineY - last.medianBaseline) <= 5.5) {
      last.tokens.push(tok);
      last.baselines.push(tok.baselineY);
      last.heights.push(tok.height);
      last.medianBaseline = medianOf(last.baselines);
      if (tok.height >= mainHeightThresh) last.mainHeightCount += 1;
      if (isRel) last.hasRelation = true;
      if (!isBigOp) last.allBigOps = false;
      last.minX = Math.min(last.minX, tok.left);
      last.maxX = Math.max(last.maxX, tok.left + tok.width);
    } else {
      micros.push({
        tokens: [tok],
        baselines: [tok.baselineY],
        heights: [tok.height],
        medianBaseline: tok.baselineY,
        medianHeight: tok.height,
        mainHeight: tok.height,
        mainHeightCount: tok.height >= mainHeightThresh ? 1 : 0,
        hasRelation: isRel,
        allBigOps: isBigOp,
        minX: tok.left,
        maxX: tok.left + tok.width,
      });
    }
  }

  for (const micro of micros) {
    micro.medianHeight = medianOf(micro.heights);
    const maxH = Math.max(...micro.heights, 0);
    const primaryHeights = micro.heights.filter((h) => h >= 0.75 * maxH);
    micro.mainHeight = medianOf(primaryHeights.length > 0 ? primaryHeights : micro.heights);
  }

  const prioritized = [...micros].sort((a, b) => {
    const scoreA = a.mainHeightCount * 2 + a.tokens.length;
    const scoreB = b.mainHeightCount * 2 + b.tokens.length;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return b.maxX - b.minX - (a.maxX - a.minX);
  });

  interface BandCenter {
    baselineY: number;
    mainHeight: number;
    minX: number;
    maxX: number;
  }

  const centers: BandCenter[] = [];
  const buckets: PdfMathToken[][] = [];

  for (const micro of prioritized) {
    let absorbedIdx = -1;
    for (let cIdx = 0; cIdx < centers.length; cIdx++) {
      const c = centers[cIdx];
      const dist = Math.abs(micro.medianBaseline - c.baselineY);
      const tightLimit = Math.min(10.5, 0.88 * Math.max(micro.mainHeight, c.mainHeight, 10));
      if (dist <= tightLimit) {
        absorbedIdx = cIdx;
        break;
      }
      if (dist <= 22) {
        const isScript = micro.medianHeight <= 0.8 * c.mainHeight;
        const isBigOpOnly = micro.allBigOps && !micro.hasRelation;
        const cWidth = Math.max(1, c.maxX - c.minX);
        const mWidth = Math.max(0, micro.maxX - micro.minX);
        const horizOverlap = micro.minX <= c.maxX + 6 && micro.maxX >= c.minX - 6;
        const isNarrowAttach = !micro.hasRelation && mWidth < 0.45 * cWidth && horizOverlap;
        if (isScript || isBigOpOnly || isNarrowAttach) {
          absorbedIdx = cIdx;
          break;
        }
      }
    }
    if (absorbedIdx !== -1) {
      const c = centers[absorbedIdx];
      c.minX = Math.min(c.minX, micro.minX);
      c.maxX = Math.max(c.maxX, micro.maxX);
      buckets[absorbedIdx].push(...micro.tokens);
    } else {
      centers.push({
        baselineY: micro.medianBaseline,
        mainHeight: micro.mainHeight,
        minX: micro.minX,
        maxX: micro.maxX,
      });
      buckets.push([...micro.tokens]);
    }
  }

  const bands = buckets
    .filter((b) => b.length > 0)
    .map((list) => buildMathRowBandFromTokens(list, mainHeightThresh));
  bands.sort((a, b) => a.baselineY - b.baselineY);
  return bands;
}

export function clusterMathRowBands(
  tokens: ReadonlyArray<PdfMathToken>,
  syncRowRects?: ReadonlyArray<SyncTexRect>,
): MathRowBand[] {
  const active = tokens.filter((t) => !t.isEquationTag);
  if (active.length === 0) return [];

  if (syncRowRects && syncRowRects.length >= 2) {
    const sortedRects = [...syncRowRects].sort(
      (a, b) => a.top + a.height * 0.5 - (b.top + b.height * 0.5),
    );
    const rowGroups: Array<{ cys: number[]; cy: number; rects: SyncTexRect[] }> = [];
    for (const r of sortedRects) {
      const cy = r.top + r.height * 0.5;
      const last = rowGroups[rowGroups.length - 1];
      if (last && Math.abs(cy - last.cy) <= 10) {
        last.cys.push(cy);
        last.cy = medianOf(last.cys);
        last.rects.push(r);
      } else {
        rowGroups.push({ cys: [cy], cy, rects: [r] });
      }
    }

    if (rowGroups.length >= 2) {
      const groupBuckets: PdfMathToken[][] = rowGroups.map(() => []);
      const unassigned: PdfMathToken[] = [];

      for (const tok of active) {
        const tokTop = tok.top;
        const tokBottom = tok.top + tok.height;
        const tokCy = tok.top + tok.height * 0.5;
        let bestGroupIdx = -1;
        let bestRank = Number.NEGATIVE_INFINITY;

        for (let gIdx = 0; gIdx < rowGroups.length; gIdx++) {
          for (const r of rowGroups[gIdx].rects) {
            const rBottom = r.top + r.height;
            const rCy = r.top + r.height * 0.5;
            const vertGap =
              tokBottom < r.top
                ? r.top - tokBottom
                : tokTop > rBottom
                  ? tokTop - rBottom
                  : 0;
            if (vertGap > 22) continue;

            const vertOverlap = Math.min(tokBottom, rBottom) - Math.max(tokTop, r.top);
            const cyDist = Math.abs(tokCy - rCy);
            const rank =
              vertOverlap > 0
                ? 1000 + Math.min(1, vertOverlap / Math.max(1, tok.height)) * 100 - cyDist
                : -vertGap * 10 - cyDist;
            if (rank > bestRank) {
              bestRank = rank;
              bestGroupIdx = gIdx;
            }
          }
        }

        if (bestGroupIdx !== -1) {
          groupBuckets[bestGroupIdx].push(tok);
        } else {
          unassigned.push(tok);
        }
      }

      const bands = groupBuckets
        .filter((b) => b.length > 0)
        .map((list) => buildMathRowBandFromTokens(list));
      if (unassigned.length > 0) {
        bands.push(...clusterMathRowBandsCore(unassigned));
      }
      bands.sort((a, b) => a.baselineY - b.baselineY);
      return bands;
    }
  }

  return clusterMathRowBandsCore(active);
}

export function isSameMathToken(a: PdfMathToken, b: PdfMathToken): boolean {
  return (
    a === b ||
    (a.wordIndex === b.wordIndex &&
      Math.abs(a.left - b.left) < 0.01 &&
      Math.abs(a.top - b.top) < 0.01 &&
      a.norm === b.norm)
  );
}

export function getSpatialMathNeighbors(
  bands: ReadonlyArray<MathRowBand>,
  targetTok: PdfMathToken,
): { left: PdfMathToken[]; right: PdfMathToken[]; band: MathRowBand | null } {
  let band: MathRowBand | null =
    bands.find((b) => b.tokens.some((t) => isSameMathToken(t, targetTok))) ?? null;
  if (!band && bands.length > 0) {
    let bestDist = Number.POSITIVE_INFINITY;
    for (const b of bands) {
      const d = Math.abs(targetTok.baselineY - b.baselineY);
      if (d <= 26 && d < bestDist) {
        bestDist = d;
        band = b;
      }
    }
  }
  if (!band) {
    return { left: [], right: [], band: null };
  }

  const targetIdx = band.tokens.findIndex((t) => isSameMathToken(t, targetTok));
  if (targetIdx === -1) {
    const targetCx = targetTok.left + targetTok.width * 0.5;
    const left = band.tokens.filter((t) => t.left + t.width * 0.5 < targetCx).reverse();
    const right = band.tokens.filter((t) => t.left + t.width * 0.5 > targetCx);
    return { left, right, band };
  }

  return {
    left: band.tokens.slice(0, targetIdx).reverse(),
    right: band.tokens.slice(targetIdx + 1),
    band,
  };
}

export function countTagRowTokenEvidence(
  rowTokens: ReadonlyArray<PdfMathToken>,
  lineTokens: ReadonlyArray<SourceToken>,
): RowLineMatchStats {
  const expandedRow = expandMathTokensForSource(rowTokens, lineTokens);
  const rowActive = expandedRow.filter((t) => !t.isEquationTag && t.norm.length > 0);
  const lineActive = lineTokens.filter((t) => t.kind !== 'macro' && t.norm.length > 0);
  const lineNonGenericLen = lineActive.reduce(
    (acc, t) => acc + (isGenericMathOp(t.norm) ? 0 : 1),
    0,
  );
  let effectiveRowNonGenericLen = rowActive.reduce(
    (acc, t) => acc + (isGenericMathOp(t.norm) ? 0 : 1),
    0,
  );
  if (rowActive.length === 0 || lineActive.length === 0) {
    return {
      score: 0,
      matchedCount: 0,
      matchedNonGenericCount: 0,
      rowActiveLen: rowActive.length,
      lineActiveLen: lineActive.length,
      rowNonGenericLen: effectiveRowNonGenericLen,
      lineNonGenericLen,
    };
  }

  const usedRow = new Uint8Array(rowActive.length);
  const usedLine = new Uint8Array(lineActive.length);
  let matchedWeight = 0;
  let matchedCount = 0;
  let matchedNonGenericCount = 0;
  let effectiveRowLen = rowActive.length;

  // Pass 1: exact raw symbol matches
  for (let li = 0; li < lineActive.length; li++) {
    const lt = lineActive[li];
    const lRaw = lt.rawSym ?? lt.text;
    for (let ri = 0; ri < rowActive.length; ri++) {
      if (usedRow[ri]) continue;
      const rt = rowActive[ri];
      const rRaw = rt.rawSym ?? rt.text;
      if (lRaw === rRaw || lt.text === rt.text) {
        usedLine[li] = 1;
        usedRow[ri] = 1;
        matchedWeight += 1.0;
        matchedCount += 1;
        if (!isGenericMathOp(lt.norm)) {
          matchedNonGenericCount += 1;
        }
        break;
      }
    }
  }

  // Pass 2: case-insensitive norm matches
  for (let li = 0; li < lineActive.length; li++) {
    if (usedLine[li]) continue;
    const lt = lineActive[li];
    for (let ri = 0; ri < rowActive.length; ri++) {
      if (usedRow[ri]) continue;
      if (lt.norm === rowActive[ri].norm) {
        usedLine[li] = 1;
        usedRow[ri] = 1;
        matchedWeight += 0.85;
        matchedCount += 1;
        if (!isGenericMathOp(lt.norm)) {
          matchedNonGenericCount += 1;
        }
        break;
      }
    }
  }

  // Pass 3: Computer Modern cmex big-operator aliases (\int <-> Z, \sum <-> P, \prod <-> Q)
  for (let li = 0; li < lineActive.length; li++) {
    if (usedLine[li]) continue;
    const lt = lineActive[li];
    for (let ri = 0; ri < rowActive.length; ri++) {
      if (usedRow[ri]) continue;
      if (isCmexAliasMatch(lt, rowActive[ri])) {
        usedLine[li] = 1;
        usedRow[ri] = 1;
        matchedWeight += 0.75;
        matchedCount += 1;
        if (!isGenericMathOp(lt.norm)) {
          matchedNonGenericCount += 1;
        }
        break;
      }
    }
  }

  // Pass 4: greedy sub-atom matching for unmatched multi-letter runs carrying subAtoms
  for (let ri = 0; ri < rowActive.length; ri++) {
    if (usedRow[ri]) continue;
    const subAtoms = rowActive[ri].subAtoms;
    if (!subAtoms || subAtoms.length === 0) continue;

    let subMatchedCount = 0;
    let subMatchedWeight = 0;
    let subNonGeneric = 0;
    for (const atom of subAtoms) {
      const aRaw = atom.rawSym ?? atom.text;
      let exactIdx = -1;
      let normIdx = -1;
      for (let li = 0; li < lineActive.length; li++) {
        if (usedLine[li]) continue;
        const lt = lineActive[li];
        if (lt.norm.length !== 1) continue;
        const lRaw = lt.rawSym ?? lt.text;
        if (lRaw === aRaw || lt.text === atom.text) {
          exactIdx = li;
          break;
        }
        if (normIdx === -1 && lt.norm === atom.norm) {
          normIdx = li;
        }
      }
      if (exactIdx !== -1) {
        usedLine[exactIdx] = 1;
        subMatchedCount += 1;
        subMatchedWeight += 0.95;
        if (!isGenericMathOp(atom.norm)) {
          subNonGeneric += 1;
        }
      } else if (normIdx !== -1) {
        usedLine[normIdx] = 1;
        subMatchedCount += 1;
        subMatchedWeight += 0.85;
        if (!isGenericMathOp(atom.norm)) {
          subNonGeneric += 1;
        }
      }
    }

    if (subMatchedCount > 0) {
      usedRow[ri] = 1;
      effectiveRowLen += subAtoms.length - 1;
      const subAtomsNonGeneric = subAtoms.reduce(
        (acc, a) => acc + (isGenericMathOp(a.norm) ? 0 : 1),
        0,
      );
      effectiveRowNonGenericLen +=
        subAtomsNonGeneric - (isGenericMathOp(rowActive[ri].norm) ? 0 : 1);
      matchedWeight += subMatchedWeight;
      matchedCount += subMatchedCount;
      matchedNonGenericCount += subNonGeneric;
    }
  }

  return {
    score: 0.5 * (matchedWeight / lineActive.length + matchedWeight / effectiveRowLen),
    matchedCount,
    matchedNonGenericCount,
    rowActiveLen: effectiveRowLen,
    lineActiveLen: lineActive.length,
    rowNonGenericLen: effectiveRowNonGenericLen,
    lineNonGenericLen,
  };
}

export function scoreMathRowAgainstLine(
  rowTokens: ReadonlyArray<PdfMathToken>,
  lineTokens: ReadonlyArray<SourceToken>,
): number {
  return countTagRowTokenEvidence(rowTokens, lineTokens).score;
}

export function getPdfLeftNeighbors(
  words: ReadonlyArray<PdfWord>,
  wordIdx: number,
  count: number,
): PdfWord[] {
  const result: PdfWord[] = [];
  if (wordIdx < 0 || wordIdx >= words.length) return result;
  if (words[wordIdx].gutterBefore) return result;

  for (let i = wordIdx - 1; i >= 0 && result.length < count; i--) {
    result.push(words[i]);
    if (words[i].gutterBefore) break;
  }
  return result;
}

export function getPdfRightNeighbors(
  words: ReadonlyArray<PdfWord>,
  wordIdx: number,
  count: number,
): PdfWord[] {
  const result: PdfWord[] = [];
  for (let i = wordIdx + 1; i < words.length && result.length < count; i++) {
    if (words[i].gutterBefore) break;
    result.push(words[i]);
  }
  return result;
}

export function normSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1.0;
  if (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a))) return 0.6;
  return 0;
}

export function normMathSimilarity(a: string, b: string): number {
  const s = normSimilarity(a, b);
  if (s > 0) return s;
  if (isCmexAliasMatch({ norm: a, rawSym: a }, { norm: b, rawSym: b })) return 0.75;
  return 0;
}

export function scoreContextAlignment(
  expectedNorms: ReadonlyArray<string>,
  actualNorms: ReadonlyArray<string>,
  weights: ReadonlyArray<number>,
  allowCmexAlias = false,
): number {
  let score = 0;
  let actualCursor = 0;
  const maxActual = actualNorms.length;

  for (let k = 0; k < expectedNorms.length && k < weights.length; k++) {
    const exp = expectedNorms[k];
    if (!exp) continue;

    let bestMatchIdx = -1;
    let bestSim = 0;
    const lookLimit = Math.min(maxActual, actualCursor + 3);
    for (let j = actualCursor; j < lookLimit; j++) {
      const sim = allowCmexAlias
        ? normMathSimilarity(exp, actualNorms[j])
        : normSimilarity(exp, actualNorms[j]);
      if (sim > bestSim) {
        bestSim = sim;
        bestMatchIdx = j;
        if (sim === 1.0) break;
      }
    }

    if (bestMatchIdx !== -1 && bestSim > 0) {
      const skipPenalty = bestMatchIdx === actualCursor ? 1.0 : 0.85;
      score += weights[k] * bestSim * skipPenalty;
      actualCursor = bestMatchIdx + 1;
    }
  }
  return score;
}

export function scoreBaseTokenPair(
  srcTok: { norm: string; rawSym?: string; inMath?: boolean },
  pdfTok: { norm: string; rawSym?: string; splitJoinedNorm?: string; isSubAtom?: boolean; fontName?: string },
  isMath: boolean,
): number {
  if (isMath) {
    if (
      srcTok.rawSym &&
      pdfTok.rawSym &&
      (srcTok.rawSym === pdfTok.rawSym ||
        canonicalizeExactMathRaw(srcTok.rawSym) ===
          canonicalizeExactMathRaw(pdfTok.rawSym))
    ) {
      return 105;
    }
    if (pdfTok.norm === srcTok.norm) {
      if (srcTok.inMath && srcTok.rawSym && pdfTok.rawSym) {
        return 65;
      }
      return 95;
    }
    if (pdfTok.splitJoinedNorm && pdfTok.splitJoinedNorm === srcTok.norm) {
      return 95;
    }
    if (
      srcTok.rawSym &&
      pdfTok.rawSym &&
      srcTok.rawSym.normalize('NFKD') === pdfTok.rawSym.normalize('NFKD')
    ) {
      return 65;
    }
    if (isCmexAliasMatch(srcTok, pdfTok)) {
      return pdfTok.fontName && /cmex/i.test(pdfTok.fontName) ? 80 : 68;
    }
  } else {
    if (pdfTok.norm === srcTok.norm) {
      return 100;
    }
    if (pdfTok.splitJoinedNorm && pdfTok.splitJoinedNorm === srcTok.norm) {
      return 95;
    }
  }

  if (pdfTok.norm.length >= 3 && srcTok.norm.length >= 3) {
    if (pdfTok.norm.startsWith(srcTok.norm) || srcTok.norm.startsWith(pdfTok.norm)) {
      return 55;
    }
    if (
      pdfTok.norm.length >= 4 &&
      srcTok.norm.length >= 4 &&
      (pdfTok.norm.includes(srcTok.norm) || srcTok.norm.includes(pdfTok.norm))
    ) {
      return 40;
    }
  }

  return 0;
}

export function renderedCharIdxToSourceCol(
  tok: SourceToken,
  renderedIdx: number,
  renderedLen: number,
  snapEnd = false,
): number {
  const starts = tok.charStarts;
  const ends = tok.charEnds;
  const safeLen = Math.max(1, renderedLen);
  if (!starts || !ends || starts.length === 0 || starts.length !== ends.length) {
    return renderedIdx >= safeLen ? tok.endCol : tok.startCol;
  }
  const n = starts.length;
  if (renderedIdx <= 0) return starts[0];
  if (renderedIdx >= safeLen) return ends[n - 1];

  const i = Math.round((renderedIdx / safeLen) * n);
  if (i <= 0) return starts[0];
  if (i >= n) return ends[n - 1];

  if (ends[i - 1] < starts[i]) {
    return snapEnd ? ends[i - 1] : starts[i];
  }
  return starts[i];
}

export function buildWordCaret(w: PdfWord, charIdx: number): PdfSyncCaret {
  if (
    w.charOffsets &&
    w.dirX !== undefined &&
    w.dirY !== undefined &&
    w.advanceOriginX !== undefined &&
    w.advanceOriginY !== undefined
  ) {
    const off = w.charOffsets[charIdx] ?? 0;
    if (Math.abs(w.dirY) > Math.abs(w.dirX)) {
      const caretY = Math.max(
        w.top - 1,
        Math.min(w.top + w.height + 1, w.advanceOriginY + off * w.dirY),
      );
      return {
        x: w.left - 1,
        top: caretY,
        height: 2,
        width: w.width + 2,
      };
    }
    const caretX = Math.max(
      w.left - 1,
      Math.min(w.left + w.width + 1, w.advanceOriginX + off * w.dirX),
    );
    return {
      x: caretX,
      top: w.top - 1,
      height: w.height + 2,
    };
  }
  return {
    x: w.charXs[charIdx] ?? w.left,
    top: w.top - 1,
    height: w.height + 2,
  };
}
