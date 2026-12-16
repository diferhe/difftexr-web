import { Gunzip } from 'fflate';
import type { SyncTexForwardMatch, SyncTexInverseMatch, SyncTexRect } from './types';

export type SyncTexNodeKind = 'text' | 'math' | 'leafbox' | 'glue' | 'kern' | 'hbox' | 'vbox';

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
  kind: SyncTexNodeKind;
}

export interface SyncTexIndex {
  files: Set<string>;
  pages: Map<number, SyncTexNode[]>;
  byFileLine: Map<string, Map<number, SyncTexNode[]>>;
  fileLines: Map<string, number[]>;
}

export interface SyncTexViewportLike {
  viewBox: number[];
  convertToViewportRectangle(rect: number[]): number[];
  convertToPdfPoint(x: number, y: number): number[];
}

interface BoxFrame {
  left: number;
  top: number;
  width: number;
  height: number;
  isVbox: boolean;
  cursorX: number;
}

export const MAX_SYNCTEX_DECOMPRESSED_BYTES = 25 * 1024 * 1024;
export const MAX_SYNCTEX_NODES = 250_000;

const BUSYTEX_PROJECT_ROOT = '/home/web_user/project_dir';
const SP_PER_BP = 65781.76;
const MAX_NEAREST_LINE_DELTA = 12;
const GUNZIP_INPUT_CHUNK_BYTES = 4 * 1024;
const SYNCTEX_V1_HEADER = 'SyncTeX Version:1';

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

function hasStrictSyncTexV1Header(text: string): boolean {
  if (!text) return false;
  const nl = text.indexOf('\n');
  const firstLine = (nl === -1 ? text : text.slice(0, nl)).replace(/\r$/, '');
  return firstLine === SYNCTEX_V1_HEADER;
}

/**
 * Decode a BusyTeX `.synctex.gz` (or plain SyncTeX v1) byte buffer into UTF-8 text.
 * Uses streaming gunzip inflation so compressed bombs abort immediately if the expanded
 * output exceeds `maxBytes`. Rejects anything other than strict `SyncTeX Version:1`.
 */
export function decodeSyncTexPayload(
  raw: Uint8Array | null | undefined,
  maxBytes = MAX_SYNCTEX_DECOMPRESSED_BYTES,
): string | null {
  if (!raw || raw.byteLength === 0 || maxBytes <= 0) {
    return null;
  }

  let text = '';
  const isGzip = raw.byteLength >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;

  if (isGzip) {
    try {
      const decoder = new TextDecoder('utf-8', { fatal: false });
      const parts: string[] = [];
      let totalBytes = 0;

      const gunzip = new Gunzip((chunk, final) => {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          throw new Error('SyncTeX payload exceeds maximum decompressed size');
        }
        if (chunk.byteLength > 0) {
          parts.push(decoder.decode(chunk, { stream: !final }));
        } else if (final) {
          parts.push(decoder.decode(new Uint8Array(0), { stream: false }));
        }
      });

      for (let offset = 0; offset < raw.byteLength; offset += GUNZIP_INPUT_CHUNK_BYTES) {
        const end = Math.min(raw.byteLength, offset + GUNZIP_INPUT_CHUNK_BYTES);
        const isFinal = end >= raw.byteLength;
        gunzip.push(raw.subarray(offset, end), isFinal);
      }

      text = parts.join('');
    } catch {
      return null;
    }
  } else {
    if (raw.byteLength > maxBytes) {
      return null;
    }
    text = new TextDecoder('utf-8', { fatal: false }).decode(raw);
  }

  if (!hasStrictSyncTexV1Header(text)) {
    return null;
  }

  return text;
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

function isPrimaryTextKind(kind: SyncTexNodeKind): boolean {
  return kind === 'text' || kind === 'math' || kind === 'leafbox';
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

function findEnclosingLineBand(
  stack: ReadonlyArray<BoxFrame>,
  yBaseline: number,
): { top: number; height: number } {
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
export function parseSyncTex(
  text: string,
  mainDir = '',
  maxNodes = MAX_SYNCTEX_NODES,
): SyncTexIndex | null {
  if (!hasStrictSyncTexV1Header(text) || maxNodes <= 0) {
    return null;
  }

  const lines = text.split(/\r?\n/);

  const inputByTag = new Map<number, string>();
  const files = new Set<string>();
  let unit = 1;
  let magnification = 1000;
  let xOffset = 0;
  let yOffset = 0;
  let seenContent = false;
  let inPostScriptum = false;

  // Pass 1: collect all Input declarations (including declarations interleaved between pages)
  // and header / Post scriptum coordinate transform overrides.
  for (const rawLine of lines) {
    if (!rawLine) continue;
    if (rawLine === 'Content:') {
      seenContent = true;
      continue;
    }
    if (rawLine === 'Post scriptum:') {
      inPostScriptum = true;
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
      continue;
    }

    if (!seenContent || inPostScriptum) {
      if (rawLine.startsWith('Magnification:')) {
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
    }
  }

  if (!seenContent || inputByTag.size === 0) {
    return null;
  }

  // Preamble offsets are unmagnified true SyncTeX units; node coordinates carry `magnification / 1000`.
  const unitScale = unit > 0 ? unit / SP_PER_BP : 1 / SP_PER_BP;
  const safeUnitScale = Number.isFinite(unitScale) && unitScale > 0 ? unitScale : 1 / SP_PER_BP;
  const magFactor = magnification > 0 ? magnification / 1000 : 1;
  const coordScale = safeUnitScale * magFactor;
  const xOffsetPt = xOffset * safeUnitScale;
  const yOffsetPt = yOffset * safeUnitScale;

  const pages = new Map<number, SyncTexNode[]>();
  const byFileLine = new Map<string, Map<number, SyncTexNode[]>>();
  let totalNodes = 0;

  let inContent = false;
  let currentPage = 0;
  let prevH = 0;
  let prevV = 0;
  const boxStack: BoxFrame[] = [];

  const recordNode = (node: SyncTexNode): boolean => {
    totalNodes += 1;
    if (totalNodes > maxNodes) {
      return false;
    }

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
    return true;
  };

  for (const rawLine of lines) {
    if (!rawLine) continue;

    if (!inContent) {
      if (rawLine === 'Content:') {
        inContent = true;
      }
      continue;
    }

    if (rawLine === 'Postamble:' || rawLine === 'Post scriptum:' || rawLine.startsWith('Count:')) {
      break;
    }

    const first = rawLine[0];
    if (first === '!' || rawLine.startsWith('Input:')) continue;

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
      const closed = boxStack.pop();
      if (closed && !closed.isVbox && boxStack.length > 0) {
        const parent = boxStack[boxStack.length - 1];
        if (!parent.isVbox && closed.left >= parent.left - 4) {
          parent.cursorX = Math.max(parent.cursorX, closed.left + closed.width);
        }
      }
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

    const xPt = hRaw * coordScale + xOffsetPt;
    const yBaseline = vRaw * coordScale + yOffsetPt;
    const isVbox = first === '[' || first === 'v';
    const pushesBox = first === '(' || first === '[';

    const topFrame = boxStack.length > 0 ? boxStack[boxStack.length - 1] : undefined;
    const enclosingHbox = topFrame && !topFrame.isVbox ? topFrame : undefined;

    let left = xPt;
    let top = yBaseline - 9.5;
    let width = 8;
    let height = 12;
    let kind: SyncTexNodeKind = 'text';

    if (pushesBox || first === 'h' || first === 'v' || first === 'r') {
      kind = first === '(' ? 'hbox' : isVbox ? 'vbox' : 'leafbox';
      const dims = (c2 === -1 ? '' : rawLine.slice(c2 + 1)).split(',');
      if (dims.length !== 3) {
        if (pushesBox) boxStack.push({ left, top, width: 0, height: 0, isVbox, cursorX: left });
        continue;
      }
      const wRaw = parseIntStrict(dims[0]);
      const hDimRaw = parseIntStrict(dims[1]);
      const dDimRaw = parseIntStrict(dims[2]);
      if (wRaw === null || hDimRaw === null || dDimRaw === null) {
        if (pushesBox) boxStack.push({ left, top, width: 0, height: 0, isVbox, cursorX: left });
        continue;
      }
      width = Math.max(0, wRaw * coordScale);
      const hPt = hDimRaw * coordScale;
      const dPt = dDimRaw * coordScale;
      top = yBaseline - hPt;
      height = Math.max(0, hPt + dPt);

      if (pushesBox) {
        boxStack.push({ left, top, width, height, isVbox, cursorX: left });
      } else if ((first === 'h' || first === 'r') && enclosingHbox && left >= enclosingHbox.left - 4) {
        enclosingHbox.cursorX = Math.max(enclosingHbox.cursorX, left + width);
      }
    } else if (first === 'k') {
      kind = 'kern';
      const wRaw = c2 === -1 ? null : parseIntStrict(rawLine.slice(c2 + 1));
      const wPt = wRaw !== null ? wRaw * coordScale : 0;
      left = wPt >= 0 ? xPt - wPt : xPt;
      width = Math.max(2, Math.abs(wPt));
      const band = findEnclosingLineBand(boxStack, yBaseline);
      top = band.top;
      height = band.height;
      if (enclosingHbox && xPt >= enclosingHbox.left - 2) {
        enclosingHbox.cursorX = Math.max(enclosingHbox.cursorX, xPt);
      }
    } else {
      kind = first === '$' ? 'math' : first === 'g' ? 'glue' : 'text';
      const band = findEnclosingLineBand(boxStack, yBaseline);
      top = band.top;
      height = band.height;

      if (enclosingHbox) {
        if (xPt >= enclosingHbox.cursorX - 0.5) {
          const spanLeft = Math.max(enclosingHbox.left, enclosingHbox.cursorX);
          const rawW = xPt - spanLeft;
          enclosingHbox.cursorX = Math.max(enclosingHbox.cursorX, xPt);
          if (kind === 'glue' && rawW <= 0.5) {
            continue;
          }
          left = rawW >= 4 ? spanLeft : Math.max(enclosingHbox.left, xPt - 4);
          width = Math.max(4, rawW);
        } else {
          if (kind === 'glue') continue;
          left = Math.max(0, xPt - 6);
          width = 6;
        }
      } else {
        if (kind === 'glue') continue;
        left = Math.max(0, xPt - 6);
        width = 6;
      }
    }

    if (tag === null || lineNum === null || lineNum < 1) continue;
    const file = inputByTag.get(tag);
    if (!file) continue;

    if (
      !recordNode({
        file,
        line: lineNum,
        column: Math.max(0, colNum),
        page: currentPage,
        left,
        top,
        width,
        height,
        isVbox,
        kind,
      })
    ) {
      return null;
    }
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

function selectHighlightNodes(nodes: ReadonlyArray<SyncTexNode>): SyncTexNode[] {
  const primary = nodes.filter((n) => isPrimaryTextKind(n.kind));
  if (primary.length > 0) return primary;

  const boxesAndGlue = nodes.filter(
    (n) => (n.kind === 'glue' || n.kind === 'hbox' || n.kind === 'kern') && !isOuterContainer(n),
  );
  if (boxesAndGlue.length > 0) return boxesAndGlue;

  return preferFineNodes(nodes);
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

  const candidateNodes = selectHighlightNodes(rawNodes);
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

function findSmallestContaining(
  nodes: ReadonlyArray<SyncTexNode>,
  xPt: number,
  yPt: number,
): SyncTexNode | null {
  let best: SyncTexNode | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const node of nodes) {
    const withinX = xPt >= node.left - 3 && xPt <= node.left + node.width + 3;
    const withinY = yPt >= node.top - 2.5 && yPt <= node.top + node.height + 2.5;
    if (!withinX || !withinY) continue;

    const area = Math.max(1, node.width) * Math.max(1, node.height);
    if (!best || area < bestArea) {
      best = node;
      bestArea = area;
    }
  }
  return best;
}

function findNearestSameRow(
  nodes: ReadonlyArray<SyncTexNode>,
  xPt: number,
  yPt: number,
  maxDx: number,
): SyncTexNode | null {
  let best: SyncTexNode | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const node of nodes) {
    if (yPt < node.top - 4 || yPt > node.top + node.height + 4) continue;
    const dx =
      xPt < node.left
        ? node.left - xPt
        : xPt > node.left + node.width
          ? xPt - (node.left + node.width)
          : 0;
    if (dx <= maxDx && dx < bestDist) {
      bestDist = dx;
      best = node;
    }
  }
  return best;
}

function findNearestVertical(
  nodes: ReadonlyArray<SyncTexNode>,
  xPt: number,
  yPt: number,
  maxDy: number,
): SyncTexNode | null {
  let best: SyncTexNode | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const node of nodes) {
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
    if (dy <= maxDy && score < bestScore) {
      bestScore = score;
      best = node;
    }
  }
  return best;
}

/**
 * Inverse search: map a PDF click at `(page, xPt, yPt)` in unrotated SyncTeX PDF points
 * (`72 dpi` from top-left of MediaBox) to the closest source `(file, line)` and highlight rect.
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

  const primary = filtered.filter((n) => isPrimaryTextKind(n.kind));
  const glues = filtered.filter((n) => n.kind === 'glue');
  const fineNonPrimary = preferFineNodes(
    filtered.filter((n) => n.kind === 'hbox' || n.kind === 'kern' || n.kind === 'vbox'),
  );
  const nonVboxFine = fineNonPrimary.filter((n) => !n.isVbox);
  const fineAll = preferFineNodes(filtered);

  // Prioritize visible word/math/leafbox spans -> interword glue -> same-row text margin ->
  // non-vbox/hbox/kern boxes -> vbox fallback, so trailing \parfillskip never shadows words.
  const chosen =
    findSmallestContaining(primary, xPt, yPt) ??
    findSmallestContaining(glues, xPt, yPt) ??
    findNearestSameRow(primary, xPt, yPt, 140) ??
    findSmallestContaining(nonVboxFine, xPt, yPt) ??
    findSmallestContaining(fineNonPrimary, xPt, yPt) ??
    findNearestSameRow(fineAll, xPt, yPt, 140) ??
    findNearestVertical(primary, xPt, yPt, 36) ??
    findNearestVertical(fineAll, xPt, yPt, 36);

  if (!chosen) return null;

  const lineNodes = index.byFileLine
    .get(chosen.file)
    ?.get(chosen.line)
    ?.filter((n) => n.page === page);
  const lineRects = lineNodes ? mergeLineRects(selectHighlightNodes(lineNodes)) : [];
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

/**
 * Transform an unrotated SyncTeX highlight rectangle (`top` measured down from top of MediaBox)
 * into CSS pixels relative to a PDF.js `PageViewport` (handling rotation, zoom, and crop origins).
 */
export function syncTexRectToViewportRect(
  rect: SyncTexRect,
  viewport: SyncTexViewportLike,
): SyncTexRect {
  const vbY1 = viewport.viewBox[3] ?? 0;
  const pdfXMin = rect.left;
  const pdfXMax = rect.left + rect.width;
  const pdfYMin = vbY1 - (rect.top + rect.height);
  const pdfYMax = vbY1 - rect.top;

  const [vx1, vy1, vx2, vy2] = viewport.convertToViewportRectangle([
    pdfXMin,
    pdfYMin,
    pdfXMax,
    pdfYMax,
  ]);

  const left = Math.min(vx1, vx2);
  const top = Math.min(vy1, vy2);
  const width = Math.max(0, Math.abs(vx2 - vx1));
  const height = Math.max(0, Math.abs(vy2 - vy1));

  return { left, top, width, height };
}

/**
 * Convert a click coordinate in PDF.js viewport space into unrotated SyncTeX point space
 * (`72 dpi` downward from `viewBox[3]`).
 */
export function viewportPointToSyncTexPoint(
  vpX: number,
  vpY: number,
  viewport: SyncTexViewportLike,
): { xPt: number; yPt: number } {
  const vbY1 = viewport.viewBox[3] ?? 0;
  const [pdfX, pdfY] = viewport.convertToPdfPoint(vpX, vpY);
  return {
    xPt: pdfX,
    yPt: vbY1 - pdfY,
  };
}
