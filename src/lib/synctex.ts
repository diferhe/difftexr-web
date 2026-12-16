import type { SyncTexForwardMatch, SyncTexInverseMatch, SyncTexRect } from './types';

export interface SyncTexNode {
  file: string;
  line: number;
  column: number;
  page: number;
  left: number;
  top: number;
  width: number;
  height: number;
  isVbox: boolean;
}

export interface SyncTexIndex {
  files: Set<string>;
  pages: Map<number, SyncTexNode[]>;
  byFileLine: Map<string, Map<number, SyncTexNode[]>>;
  fileLines: Map<string, number[]>;
}

interface BoxFrame {
  left: number;
  top: number;
  width: number;
  height: number;
  isVbox: boolean;
}

const BUSYTEX_PROJECT_ROOT = '/home/web_user/project_dir';
const SP_PER_BP = 65781.76;
const MAX_NEAREST_LINE_DELTA = 12;

function collapsePosixSegments(raw: string): string | null {
  const parts: string[] = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.length > 0 ? parts.join('/') : null;
}

/**
 * Normalize a SyncTeX `Input:<tag>:<path>` target into a project-relative POSIX path,
 * returning `null` for TeX Live system files or paths outside the project root.
 */
export function normalizeSyncTexInputPath(rawPath: string, mainDir = ''): string | null {
  const trimmed = rawPath.trim().replace(/\\/g, '/');
  if (!trimmed) return null;

  if (
    trimmed.startsWith('/texlive/') ||
    trimmed.startsWith('/texmf/') ||
    trimmed.startsWith('/texmf-dist/') ||
    trimmed.startsWith('/usr/') ||
    trimmed.startsWith('/etc/') ||
    trimmed.startsWith('/var/')
  ) {
    return null;
  }

  if (trimmed.startsWith(`${BUSYTEX_PROJECT_ROOT}/`)) {
    return collapsePosixSegments(trimmed.slice(BUSYTEX_PROJECT_ROOT.length + 1));
  }
  if (trimmed.startsWith('/work/')) {
    return collapsePosixSegments(trimmed.slice('/work/'.length));
  }
  if (trimmed.startsWith('/')) {
    return null;
  }

  const cleanMainDir = mainDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const combined = cleanMainDir ? `${cleanMainDir}/${trimmed}` : trimmed;
  return collapsePosixSegments(combined);
}

function parseIntStrict(token: string): number | null {
  if (!token || !/^-?\d+$/.test(token)) return null;
  const n = Number.parseInt(token, 10);
  return Number.isSafeInteger(n) ? n : null;
}

function parseCoord(token: string, prev: number): number | null {
  if (token === '=') return prev;
  return parseIntStrict(token);
}

function isOuterContainer(node: SyncTexNode): boolean {
  return node.isVbox && node.height > 80 && node.width * node.height > 25_000;
}

function preferFineNodes(nodes: ReadonlyArray<SyncTexNode>): SyncTexNode[] {
  const fine = nodes.filter((n) => !isOuterContainer(n));
  return fine.length > 0 ? fine : [...nodes];
}

function padHighlightRect(rect: SyncTexRect): SyncTexRect {
  const padX = 2.5;
  const padY = 1.5;
  const w = Math.max(12, rect.width + padX * 2);
  const h = Math.max(11, rect.height + padY * 2);
  return {
    left: Math.max(0, rect.left - padX),
    top: Math.max(0, rect.top - padY),
    width: w,
    height: h,
  };
}

/**
 * Merge nearby SyncTeX node rectangles that lie on the same visual line into
 * compact highlight rectangles.
 */
export function mergeLineRects(nodes: ReadonlyArray<SyncTexRect>): SyncTexRect[] {
  if (nodes.length === 0) return [];
  const padded = nodes.map(padHighlightRect).sort((a, b) => {
    if (Math.abs(a.top - b.top) > 6) return a.top - b.top;
    return a.left - b.left;
  });

  const merged: SyncTexRect[] = [];
  for (const r of padded) {
    const rCenterY = r.top + r.height / 2;
    let combined = false;
    for (let i = merged.length - 1; i >= 0; i--) {
      const m = merged[i];
      const mCenterY = m.top + m.height / 2;
      const sameLine = Math.abs(rCenterY - mCenterY) <= Math.max(m.height, r.height) * 0.65;
      if (!sameLine) continue;

      const mRight = m.left + m.width;
      const rRight = r.left + r.width;
      const horizontalGap = Math.max(r.left - mRight, m.left - rRight);
      if (horizontalGap <= 28) {
        const nextLeft = Math.min(m.left, r.left);
        const nextTop = Math.min(m.top, r.top);
        const nextRight = Math.max(mRight, rRight);
        const nextBottom = Math.max(m.top + m.height, r.top + r.height);
        merged[i] = {
          left: nextLeft,
          top: nextTop,
          width: nextRight - nextLeft,
          height: nextBottom - nextTop,
        };
        combined = true;
        break;
      }
    }
    if (!combined) {
      merged.push({ ...r });
    }
  }
  return merged;
}

function findEnclosingLineBand(stack: ReadonlyArray<BoxFrame>, yBaseline: number): { top: number; height: number } {
  for (let i = stack.length - 1; i >= 0; i--) {
    const frame = stack[i];
    if (!frame.isVbox && frame.height >= 4 && frame.height <= 48) {
      if (yBaseline >= frame.top - 4 && yBaseline <= frame.top + frame.height + 6) {
        return { top: frame.top, height: frame.height };
      }
    }
  }
  return { top: yBaseline - 9.5, height: 12 };
}

/**
 * Parse a decompressed (and optionally diff-rewritten) SyncTeX Version 1 payload into
 * a fast lookup index keyed by page and normalized project `(file, line)`.
 */
export function parseSyncTex(text: string, mainDir = ''): SyncTexIndex | null {
  if (!text || !text.startsWith('SyncTeX Version:')) {
    return null;
  }

  const inputByTag = new Map<number, string>();
  const files = new Set<string>();
  const pages = new Map<number, SyncTexNode[]>();
  const byFileLine = new Map<string, Map<number, SyncTexNode[]>>();

  let unit = 1;
  let magnification = 1000;
  let xOffset = 0;
  let yOffset = 0;
  let inContent = false;
  let currentPage = 0;
  let prevH = 0;
  let prevV = 0;
  const boxStack: BoxFrame[] = [];

  const recordNode = (node: SyncTexNode) => {
    let pageList = pages.get(node.page);
    if (!pageList) {
      pageList = [];
      pages.set(node.page, pageList);
    }
    pageList.push(node);

    let fileMap = byFileLine.get(node.file);
    if (!fileMap) {
      fileMap = new Map<number, SyncTexNode[]>();
      byFileLine.set(node.file, fileMap);
    }
    let lineList = fileMap.get(node.line);
    if (!lineList) {
      lineList = [];
      fileMap.set(node.line, lineList);
    }
    lineList.push(node);
  };

  const lines = text.split(/\r?\n/);
  let ptScale = 1 / SP_PER_BP;

  for (const rawLine of lines) {
    if (!rawLine) continue;

    if (!inContent) {
      if (rawLine === 'Content:') {
        inContent = true;
        ptScale = (unit / SP_PER_BP) * (magnification / 1000);
        if (!Number.isFinite(ptScale) || ptScale <= 0) {
          ptScale = 1 / SP_PER_BP;
        }
        continue;
      }
      if (rawLine.startsWith('Input:')) {
        const rest = rawLine.slice('Input:'.length);
        const colon = rest.indexOf(':');
        if (colon > 0) {
          const tag = parseIntStrict(rest.slice(0, colon));
          const norm = normalizeSyncTexInputPath(rest.slice(colon + 1), mainDir);
          if (tag !== null && norm) {
            inputByTag.set(tag, norm);
            files.add(norm);
          }
        }
      } else if (rawLine.startsWith('Magnification:')) {
        const val = parseIntStrict(rawLine.slice('Magnification:'.length));
        if (val !== null && val > 0) magnification = val;
      } else if (rawLine.startsWith('Unit:')) {
        const val = parseIntStrict(rawLine.slice('Unit:'.length));
        if (val !== null && val > 0) unit = val;
      } else if (rawLine.startsWith('X Offset:')) {
        const val = parseIntStrict(rawLine.slice('X Offset:'.length));
        if (val !== null) xOffset = val;
      } else if (rawLine.startsWith('Y Offset:')) {
        const val = parseIntStrict(rawLine.slice('Y Offset:'.length));
        if (val !== null) yOffset = val;
      }
      continue;
    }

    if (rawLine === 'Postamble:' || rawLine.startsWith('Count:')) {
      break;
    }

    const first = rawLine[0];
    if (first === '!') continue;

    if (first === '{') {
      const p = parseIntStrict(rawLine.slice(1));
      if (p !== null && p >= 1) {
        currentPage = p;
        prevH = 0;
        prevV = 0;
        boxStack.length = 0;
      }
      continue;
    }

    if (first === '}') {
      currentPage = 0;
      boxStack.length = 0;
      continue;
    }

    if (first === ')' || first === ']') {
      boxStack.pop();
      continue;
    }

    if (currentPage < 1) continue;

    if (first === 'f') {
      const c1 = rawLine.indexOf(':', 1);
      if (c1 !== -1) {
        const comma = rawLine.indexOf(',', c1 + 1);
        if (comma !== -1) {
          const hVal = parseCoord(rawLine.slice(c1 + 1, comma), prevH);
          const vVal = parseCoord(rawLine.slice(comma + 1), prevV);
          if (hVal !== null) prevH = hVal;
          if (vVal !== null) prevV = vVal;
        }
      }
      continue;
    }

    if (
      first !== '[' &&
      first !== '(' &&
      first !== 'h' &&
      first !== 'v' &&
      first !== 'r' &&
      first !== 'k' &&
      first !== 'x' &&
      first !== 'g' &&
      first !== '$'
    ) {
      continue;
    }

    const c1 = rawLine.indexOf(':', 1);
    if (c1 === -1) continue;

    const headParts = rawLine.slice(1, c1).split(',');
    if (headParts.length < 2) continue;

    const tag = parseIntStrict(headParts[0]);
    const lineNum = parseIntStrict(headParts[1]);
    const colNum = headParts.length >= 3 ? (parseIntStrict(headParts[2]) ?? 0) : 0;

    const c2 = rawLine.indexOf(':', c1 + 1);
    const coordStr = c2 === -1 ? rawLine.slice(c1 + 1) : rawLine.slice(c1 + 1, c2);
    const hvParts = coordStr.split(',');
    if (hvParts.length !== 2) continue;

    const hRaw = parseCoord(hvParts[0], prevH);
    const vRaw = parseCoord(hvParts[1], prevV);
    if (hRaw === null || vRaw === null) continue;
    prevH = hRaw;
    prevV = vRaw;

    const xPt = (hRaw + xOffset) * ptScale;
    const yBaseline = (vRaw + yOffset) * ptScale;
    const isVbox = first === '[' || first === 'v';
    const pushesBox = first === '(' || first === '[';

    let left = xPt;
    let top = yBaseline - 9.5;
    let width = 8;
    let height = 12;

    if (pushesBox || first === 'h' || first === 'v' || first === 'r') {
      const dims = (c2 === -1 ? '' : rawLine.slice(c2 + 1)).split(',');
      if (dims.length !== 3) {
        if (pushesBox) boxStack.push({ left, top, width: 0, height: 0, isVbox });
        continue;
      }
      const wRaw = parseIntStrict(dims[0]);
      const hDimRaw = parseIntStrict(dims[1]);
      const dDimRaw = parseIntStrict(dims[2]);
      if (wRaw === null || hDimRaw === null || dDimRaw === null) {
        if (pushesBox) boxStack.push({ left, top, width: 0, height: 0, isVbox });
        continue;
      }
      width = Math.max(0, wRaw * ptScale);
      const hPt = hDimRaw * ptScale;
      const dPt = dDimRaw * ptScale;
      top = yBaseline - hPt;
      height = Math.max(0, hPt + dPt);

      if (pushesBox) {
        boxStack.push({ left, top, width, height, isVbox });
      }
    } else if (first === 'k') {
      const wRaw = c2 === -1 ? null : parseIntStrict(rawLine.slice(c2 + 1));
      const wPt = wRaw !== null ? wRaw * ptScale : 0;
      left = wPt >= 0 ? xPt - wPt : xPt;
      width = Math.max(4, Math.abs(wPt));
      const band = findEnclosingLineBand(boxStack, yBaseline);
      top = band.top;
      height = band.height;
    } else {
      const band = findEnclosingLineBand(boxStack, yBaseline);
      left = Math.max(0, xPt - 2);
      top = band.top;
      width = 8;
      height = band.height;
    }

    if (tag === null || lineNum === null || lineNum < 1) continue;
    const file = inputByTag.get(tag);
    if (!file) continue;

    recordNode({
      file,
      line: lineNum,
      column: Math.max(0, colNum),
      page: currentPage,
      left,
      top,
      width,
      height,
      isVbox,
    });
  }

  if (pages.size === 0 || byFileLine.size === 0) {
    return null;
  }

  const fileLines = new Map<string, number[]>();
  for (const [file, lineMap] of byFileLine) {
    fileLines.set(
      file,
      Array.from(lineMap.keys()).sort((a, b) => a - b),
    );
  }

  return {
    files,
    pages,
    byFileLine,
    fileLines,
  };
}

function resolveIndexFile(index: SyncTexIndex, rawPath: string): string | null {
  const norm = collapsePosixSegments(rawPath.replace(/\\/g, '/').replace(/^\.\//, ''));
  if (!norm) return null;
  if (index.byFileLine.has(norm)) return norm;

  const lower = norm.toLowerCase();
  let matched: string | null = null;
  for (const key of index.byFileLine.keys()) {
    if (key.toLowerCase() === lower) {
      if (matched !== null) return null;
      matched = key;
    }
  }
  return matched;
}

/**
 * Forward search: map `(filePath, line)` to the best PDF page and merged highlight
 * rectangles. Falls back up to ±12 source lines if the exact line has no records.
 */
export function forwardSync(
  index: SyncTexIndex,
  filePath: string,
  line: number,
): SyncTexForwardMatch | null {
  if (!Number.isFinite(line) || line < 1) return null;
  const resolvedFile = resolveIndexFile(index, filePath);
  if (!resolvedFile) return null;

  const lineMap = index.byFileLine.get(resolvedFile);
  if (!lineMap || lineMap.size === 0) return null;

  const targetLine = Math.floor(line);
  let matchedLine: number | null = lineMap.has(targetLine) ? targetLine : null;

  if (matchedLine === null) {
    for (let delta = 1; delta <= MAX_NEAREST_LINE_DELTA; delta++) {
      if (lineMap.has(targetLine + delta)) {
        matchedLine = targetLine + delta;
        break;
      }
      if (targetLine - delta >= 1 && lineMap.has(targetLine - delta)) {
        matchedLine = targetLine - delta;
        break;
      }
    }
  }

  if (matchedLine === null) {
    const available = index.fileLines.get(resolvedFile);
    if (!available || available.length === 0) return null;
    let bestLine = available[0];
    let bestDist = Math.abs(bestLine - targetLine);
    for (const candidate of available) {
      const d = Math.abs(candidate - targetLine);
      if (d < bestDist) {
        bestDist = d;
        bestLine = candidate;
      }
    }
    if (bestDist > MAX_NEAREST_LINE_DELTA * 2) return null;
    matchedLine = bestLine;
  }

  const rawNodes = lineMap.get(matchedLine);
  if (!rawNodes || rawNodes.length === 0) return null;

  const candidateNodes = preferFineNodes(rawNodes);
  const byPage = new Map<number, SyncTexNode[]>();
  for (const node of candidateNodes) {
    let list = byPage.get(node.page);
    if (!list) {
      list = [];
      byPage.set(node.page, list);
    }
    list.push(node);
  }

  let bestPage = -1;
  let bestList: SyncTexNode[] = [];
  for (const [page, list] of byPage) {
    if (
      list.length > bestList.length ||
      (list.length === bestList.length && (bestPage === -1 || page < bestPage))
    ) {
      bestPage = page;
      bestList = list;
    }
  }

  if (bestPage < 1 || bestList.length === 0) return null;

  return {
    page: bestPage,
    rects: mergeLineRects(bestList),
    matchedLine,
    exact: matchedLine === targetLine,
  };
}

/**
 * Inverse search: map a PDF click at `(page, xPt, yPt)` in unscaled PDF points (`72 dpi`)
 * to the closest source `(file, line)` and merged line highlight rectangle.
 */
export function inverseSync(
  index: SyncTexIndex,
  page: number,
  xPt: number,
  yPt: number,
  allowedFiles?: ReadonlySet<string>,
): SyncTexInverseMatch | null {
  const pageNodes = index.pages.get(page);
  if (!pageNodes || pageNodes.length === 0) return null;

  const filtered = allowedFiles
    ? pageNodes.filter((n) => allowedFiles.has(n.file))
    : pageNodes;
  if (filtered.length === 0) return null;

  const candidates = preferFineNodes(filtered);

  // Tier 1: Exact hit inside box (preferring non-vbox, then smallest bounding box area)
  let bestContained: SyncTexNode | null = null;
  let bestContainedArea = Number.POSITIVE_INFINITY;
  for (const node of candidates) {
    const withinX = xPt >= node.left - 4 && xPt <= node.left + node.width + 4;
    const withinY = yPt >= node.top - 2.5 && yPt <= node.top + node.height + 2.5;
    if (!withinX || !withinY) continue;

    const area = Math.max(1, node.width) * Math.max(1, node.height);
    if (!bestContained) {
      bestContained = node;
      bestContainedArea = area;
      continue;
    }
    if (bestContained.isVbox !== node.isVbox) {
      if (!node.isVbox) {
        bestContained = node;
        bestContainedArea = area;
      }
      continue;
    }
    if (area < bestContainedArea) {
      bestContained = node;
      bestContainedArea = area;
    }
  }

  let chosen: SyncTexNode | null = bestContained;

  // Tier 2: Same visual row / margin click near text baseline
  if (!chosen) {
    let bestRowDist = Number.POSITIVE_INFINITY;
    for (const node of candidates) {
      if (yPt < node.top - 4 || yPt > node.top + node.height + 4) continue;
      const dx =
        xPt < node.left
          ? node.left - xPt
          : xPt > node.left + node.width
            ? xPt - (node.left + node.width)
            : 0;
      if (dx <= 140 && dx < bestRowDist) {
        bestRowDist = dx;
        chosen = node;
      }
    }
  }

  // Tier 3: Nearest record weighted strongly on vertical distance
  if (!chosen) {
    let bestScore = Number.POSITIVE_INFINITY;
    for (const node of candidates) {
      const dx =
        xPt < node.left
          ? node.left - xPt
          : xPt > node.left + node.width
            ? xPt - (node.left + node.width)
            : 0;
      const dy =
        yPt < node.top
          ? node.top - yPt
          : yPt > node.top + node.height
            ? yPt - (node.top + node.height)
            : 0;
      const score = dy * 2.5 + dx;
      if (dy <= 36 && score < bestScore) {
        bestScore = score;
        chosen = node;
      }
    }
  }

  if (!chosen) return null;

  // Expand highlight rect to merged boxes for (chosen.file, chosen.line) on `page`
  const lineNodes = index.byFileLine
    .get(chosen.file)
    ?.get(chosen.line)
    ?.filter((n) => n.page === page);
  const lineRects = lineNodes ? mergeLineRects(preferFineNodes(lineNodes)) : [];
  let highlightRect: SyncTexRect | null = lineRects[0] ?? padHighlightRect(chosen);
  if (lineRects.length > 1) {
    let minDx = Number.POSITIVE_INFINITY;
    for (const r of lineRects) {
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const dist = Math.hypot(cx - xPt, cy - yPt);
      if (dist < minDx) {
        minDx = dist;
        highlightRect = r;
      }
    }
  }

  return {
    file: chosen.file,
    line: chosen.line,
    column: chosen.column,
    page,
    rect: highlightRect,
  };
}
