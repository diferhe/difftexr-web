import { Gunzip } from 'fflate';
import type { SyncTexForwardMatch, SyncTexInverseMatch, SyncTexRect } from './types';

export type SyncTexNodeKind =
  | 'text'
  | 'math'
  | 'leafbox'
  | 'spacer'
  | 'glue'
  | 'kern'
  | 'hbox'
  | 'vbox';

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
  approximate?: boolean;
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

interface SourceLocation {
  file: string;
  line: number;
  column: number;
}

interface BoxFrame {
  left: number;
  top: number;
  width: number;
  height: number;
  isVbox: boolean;
  cursorX: number;
  hasX: boolean;
  source: SourceLocation | null;
  lastWordSource: SourceLocation | null;
  lastIndentSource: SourceLocation | null;
}

interface FormNode {
  file: string;
  line: number;
  column: number;
  left: number;
  top: number;
  width: number;
  height: number;
  isVbox: boolean;
  kind: SyncTexNodeKind;
  approximate?: boolean;
}

interface FormDefinition {
  nodes: FormNode[];
  childPlacements: Array<{ formTag: number; offsetX: number; offsetY: number }>;
  rootHeightPt: number | null;
}

interface FormStackFrame {
  tag: number;
  savedPrevH: number;
  savedPrevV: number;
  savedBoxStack: BoxFrame[];
}

const MAX_FORM_STACK_DEPTH = 32;
const MAX_FORM_EXPANSION_DEPTH = 16;

interface FormPlacement {
  page: number;
  formTag: number;
  offsetX: number;
  offsetY: number;
}

export const MAX_SYNCTEX_DECOMPRESSED_BYTES = 25 * 1024 * 1024;
export const MAX_SYNCTEX_NODES = 250_000;

const BUSYTEX_PROJECT_ROOT = '/home/web_user/project_dir';
const SP_PER_BP = 65781.76;
const MAX_NEAREST_LINE_DELTA = 12;
const GUNZIP_INPUT_CHUNK_BYTES = 4 * 1024;
const SYNCTEX_SUPPORTED_HEADERS = new Set(['SyncTeX Version:1', 'SyncTeX Version:5']);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc32(crc: number, bytes: Uint8Array): number {
  let next = crc >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    next = CRC32_TABLE[(next ^ bytes[i]) & 0xff] ^ (next >>> 8);
  }
  return next >>> 0;
}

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

function hasSupportedSyncTexHeader(text: string): boolean {
  if (!text) return false;
  const nl = text.indexOf('\n');
  const firstLine = (nl === -1 ? text : text.slice(0, nl)).replace(/\r$/, '');
  return SYNCTEX_SUPPORTED_HEADERS.has(firstLine);
}

/**
 * Decode a BusyTeX `.synctex.gz` (or plain SyncTeX v1/v5) byte buffer into UTF-8 text.
 * Uses bounded 4 KiB streaming gunzip inflation, validates completion and every gzip
 * member's 8-byte CRC32/ISIZE trailer, and enforces strict `SyncTeX Version:1` / `Version:5`.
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
    if (raw.byteLength < 18) {
      return null;
    }
    try {
      const decoder = new TextDecoder('utf-8', { fatal: false });
      const parts: string[] = [];
      let totalBytes = 0;
      let sawFinal = false;
      let memberStartOffset = 0;
      let memberCrc = 0xffffffff;
      let memberBytes = 0;

      const validateMemberTrailer = (memberEndOffset: number): void => {
        if (memberEndOffset - memberStartOffset < 18 || memberEndOffset > raw.byteLength) {
          throw new Error('Truncated gzip member');
        }
        const dv = new DataView(raw.buffer, raw.byteOffset + memberEndOffset - 8, 8);
        const trailerCrc = dv.getUint32(0, true);
        const trailerSize = dv.getUint32(4, true);
        const actualCrc = (memberCrc ^ 0xffffffff) >>> 0;
        if (trailerCrc !== actualCrc || trailerSize !== memberBytes) {
          throw new Error('Gzip member trailer CRC32 or ISIZE mismatch');
        }
      };

      const gunzip = new Gunzip((chunk, final) => {
        if (chunk.byteLength > 0) {
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            throw new Error('SyncTeX payload exceeds maximum decompressed size');
          }
          memberCrc = updateCrc32(memberCrc, chunk);
          memberBytes = (memberBytes + chunk.byteLength) >>> 0;
          parts.push(decoder.decode(chunk, { stream: !final }));
        } else if (final) {
          parts.push(decoder.decode(new Uint8Array(0), { stream: false }));
        }
        if (final) {
          sawFinal = true;
        }
      });

      gunzip.onmember = (nextMemberOffset) => {
        validateMemberTrailer(nextMemberOffset);
        memberStartOffset = nextMemberOffset;
        memberCrc = 0xffffffff;
        memberBytes = 0;
      };

      for (let offset = 0; offset < raw.byteLength; offset += GUNZIP_INPUT_CHUNK_BYTES) {
        const end = Math.min(raw.byteLength, offset + GUNZIP_INPUT_CHUNK_BYTES);
        const isFinal = end >= raw.byteLength;
        gunzip.push(raw.subarray(offset, end), isFinal);
      }

      if (!sawFinal) {
        return null;
      }

      validateMemberTrailer(raw.byteLength);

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

  if (!hasSupportedSyncTexHeader(text)) {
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

function parsePostScriptumDimenPt(token: string): number | null {
  const m = token.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+))\s*([a-z]{0,2})$/i);
  if (!m) return null;
  const num = Number.parseFloat(m[1]);
  if (!Number.isFinite(num)) return null;
  const unit = m[2].toLowerCase();
  switch (unit) {
    case '':
    case 'sp':
      return num / SP_PER_BP;
    case 'bp':
      return num;
    case 'in':
      return num * 72;
    case 'pt':
      return num * (72 / 72.27);
    case 'pc':
      return num * ((12 * 72) / 72.27);
    case 'cm':
      return num * (72 / 2.54);
    case 'mm':
      return num * (72 / 25.4);
    case 'dd':
      return num * ((1238 / 1157) * (72 / 72.27));
    case 'cc':
      return num * ((12 * 1238) / 1157) * (72 / 72.27);
    default:
      return null;
  }
}

function parseCoord(token: string, prev: number): number | null {
  if (token === '=') return prev;
  return parseIntStrict(token);
}

function isOuterContainer(node: SyncTexNode): boolean {
  return node.isVbox && node.height > 80 && node.width * node.height > 25_000;
}

function preferFineNodes(nodes: ReadonlyArray<SyncTexNode>): SyncTexNode[] {
  const fine = nodes.filter((n) => !isOuterContainer(n) && n.kind !== 'spacer');
  if (fine.length > 0) return fine;
  const nonOuter = nodes.filter((n) => !isOuterContainer(n));
  return nonOuter.length > 0 ? nonOuter : [...nodes];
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
 * Parse a decompressed (and optionally diff-rewritten) SyncTeX Version 1 or 5 payload into
 * a fast lookup index keyed by page and normalized project `(file, line)`.
 */
export function parseSyncTex(
  text: string,
  mainDir = '',
  maxNodes = MAX_SYNCTEX_NODES,
): SyncTexIndex | null {
  if (!hasSupportedSyncTexHeader(text) || maxNodes <= 0) {
    return null;
  }

  const lines = text.split(/\r?\n/);

  const inputByTag = new Map<number, string>();
  const files = new Set<string>();
  let unit = 1;
  let magnification = 1000;
  let xOffset = 0;
  let yOffset = 0;
  let postMag = 1;
  let postXOffsetPt = 0;
  let postYOffsetPt = 0;
  let hasPostXOffset = false;
  let hasPostYOffset = false;
  let seenContent = false;
  let inPostScriptum = false;

  // Pass 1: collect all Input declarations (including declarations interleaved between pages)
  // and separate Preamble (integer sp) vs Post scriptum (float/dimensioned) transform parameters.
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

    if (!seenContent) {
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
      continue;
    }

    if (inPostScriptum) {
      if (rawLine.startsWith('Magnification:')) {
        const val = Number.parseFloat(rawLine.slice('Magnification:'.length).trim());
        if (Number.isFinite(val) && val > 0) postMag = val;
      } else if (rawLine.startsWith('X Offset:')) {
        const pt = parsePostScriptumDimenPt(rawLine.slice('X Offset:'.length));
        if (pt !== null) {
          postXOffsetPt = pt;
          hasPostXOffset = true;
        }
      } else if (rawLine.startsWith('Y Offset:')) {
        const pt = parsePostScriptumDimenPt(rawLine.slice('Y Offset:'.length));
        if (pt !== null) {
          postYOffsetPt = pt;
          hasPostYOffset = true;
        }
      }
    }
  }

  if (!seenContent || inputByTag.size === 0) {
    return null;
  }

  // Preamble offsets are unmagnified true SyncTeX units; node coordinates carry `magnification / 1000`.
  // Post scriptum offsets replace preamble offsets when specified.
  const unitScale = unit > 0 ? unit / SP_PER_BP : 1 / SP_PER_BP;
  const safeUnitScale = Number.isFinite(unitScale) && unitScale > 0 ? unitScale : 1 / SP_PER_BP;
  const magFactor = magnification > 0 ? magnification / 1000 : 1;
  const coordScale = safeUnitScale * magFactor * postMag;
  const xOffsetPt = hasPostXOffset ? postXOffsetPt : xOffset * safeUnitScale;
  const yOffsetPt = hasPostYOffset ? postYOffsetPt : yOffset * safeUnitScale;

  const pages = new Map<number, SyncTexNode[]>();
  const byFileLine = new Map<string, Map<number, SyncTexNode[]>>();
  const forms = new Map<number, FormDefinition>();
  const formPlacements: FormPlacement[] = [];
  let totalNodes = 0;
  let totalFormRefs = 0;

  let inContent = false;
  let currentPage = 0;
  const formStack: FormStackFrame[] = [];
  let prevH = 0;
  let prevV = 0;
  let boxStack: BoxFrame[] = [];

  const getCurrentFormTag = (): number | null =>
    formStack.length > 0 ? formStack[formStack.length - 1].tag : null;

  const ensureFormEntry = (tag: number): FormDefinition => {
    let entry = forms.get(tag);
    if (!entry) {
      entry = { nodes: [], childPlacements: [], rootHeightPt: null };
      forms.set(tag, entry);
    }
    return entry;
  };

  const pushPageNode = (node: SyncTexNode): boolean => {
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

  const recordScopedNode = (
    loc: SourceLocation,
    left: number,
    top: number,
    width: number,
    height: number,
    isVbox: boolean,
    kind: SyncTexNodeKind,
    approximate = false,
  ): boolean => {
    const activeFormTag = getCurrentFormTag();
    if (activeFormTag !== null) {
      totalNodes += 1;
      if (totalNodes > maxNodes) {
        return false;
      }
      const formEntry = ensureFormEntry(activeFormTag);
      formEntry.nodes.push({
        file: loc.file,
        line: loc.line,
        column: loc.column,
        left,
        top,
        width,
        height,
        isVbox,
        kind,
        approximate,
      });
      return true;
    }

    if (currentPage < 1) return true;
    return pushPageNode({
      file: loc.file,
      line: loc.line,
      column: loc.column,
      page: currentPage,
      left,
      top,
      width,
      height,
      isVbox,
      kind,
      approximate,
    });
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
        formStack.length = 0;
        prevH = 0;
        prevV = 0;
        boxStack = [];
      }
      continue;
    }

    if (first === '}') {
      currentPage = 0;
      formStack.length = 0;
      boxStack = [];
      continue;
    }

    if (first === '<') {
      const formTag = parseIntStrict(rawLine.slice(1));
      if (formTag !== null && formTag >= 0) {
        if (formStack.length >= MAX_FORM_STACK_DEPTH) {
          return null;
        }
        formStack.push({
          tag: formTag,
          savedPrevH: prevH,
          savedPrevV: prevV,
          savedBoxStack: boxStack,
        });
        ensureFormEntry(formTag);
        prevH = 0;
        prevV = 0;
        boxStack = [];
      }
      continue;
    }

    if (first === '>') {
      const popped = formStack.pop();
      if (popped) {
        prevH = popped.savedPrevH;
        prevV = popped.savedPrevV;
        boxStack = popped.savedBoxStack;
      } else {
        boxStack = [];
      }
      continue;
    }

    if (first === ')' || first === ']') {
      const closed = boxStack.pop();
      if (closed) {
        // Recover final word in XeLaTeX justified hboxes without trailing parfillskip kern
        // only when the hbox actually emitted inner word/indent records (`lastWordSource`/`lastIndentSource`).
        const fallbackSrc = closed.lastWordSource ?? closed.lastIndentSource;
        if (
          !closed.isVbox &&
          !closed.hasX &&
          fallbackSrc &&
          closed.height > 1 &&
          closed.height <= 48 &&
          closed.left + closed.width > closed.cursorX + 1.5
        ) {
          const isApprox =
            !closed.source ||
            closed.source.file !== fallbackSrc.file ||
            closed.source.line !== fallbackSrc.line;
          const band = findEnclosingLineBand([closed], closed.top + closed.height * 0.78);
          if (
            !recordScopedNode(
              fallbackSrc,
              closed.cursorX,
              band.top,
              closed.left + closed.width - closed.cursorX,
              band.height,
              false,
              'text',
              isApprox,
            )
          ) {
            return null;
          }
        }

        if (boxStack.length > 0 && !closed.isVbox) {
          const parent = boxStack[boxStack.length - 1];
          if (!parent.isVbox && closed.left >= parent.left - 4) {
            parent.cursorX = Math.max(parent.cursorX, closed.left + closed.width);
          }
        }
      }
      continue;
    }

    const activeFormTag = getCurrentFormTag();
    if (currentPage < 1 && activeFormTag === null) continue;

    if (first === 'f') {
      const c1 = rawLine.indexOf(':', 1);
      if (c1 !== -1) {
        const formTag = parseIntStrict(rawLine.slice(1, c1));
        const comma = rawLine.indexOf(',', c1 + 1);
        if (comma !== -1) {
          const hVal = parseCoord(rawLine.slice(c1 + 1, comma), prevH);
          const vVal = parseCoord(rawLine.slice(comma + 1), prevV);
          if (hVal !== null) prevH = hVal;
          if (vVal !== null) prevV = vVal;
          if (formTag !== null && hVal !== null && vVal !== null) {
            if (activeFormTag !== null) {
              totalFormRefs += 1;
              if (totalFormRefs > maxNodes) {
                return null;
              }
              ensureFormEntry(activeFormTag).childPlacements.push({
                formTag,
                offsetX: hVal * coordScale,
                offsetY: vVal * coordScale,
              });
            } else if (currentPage >= 1) {
              totalFormRefs += 1;
              if (totalFormRefs > maxNodes) {
                return null;
              }
              formPlacements.push({
                page: currentPage,
                formTag,
                offsetX: hVal * coordScale + xOffsetPt,
                offsetY: vVal * coordScale + yOffsetPt,
              });
            }
          }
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

    // Default BusyTeX `-synctex=1` emits `\pdfxform` leaf records outside any open box
    // at page end without `<tag` ... `>` delimiters; skip top-level orphan leaf records.
    if (
      activeFormTag === null &&
      currentPage >= 1 &&
      boxStack.length === 0 &&
      first !== '(' &&
      first !== '['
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

    const localOffsetX = activeFormTag !== null ? 0 : xOffsetPt;
    const localOffsetY = activeFormTag !== null ? 0 : yOffsetPt;
    const xPt = hRaw * coordScale + localOffsetX;
    const yBaseline = vRaw * coordScale + localOffsetY;
    const isVbox = first === '[' || first === 'v';
    const pushesBox = first === '(' || first === '[';

    const file = tag !== null ? inputByTag.get(tag) : undefined;
    const nodeSource: SourceLocation | null =
      file && lineNum !== null && lineNum >= 1
        ? { file, line: lineNum, column: Math.max(0, colNum) }
        : null;

    const topFrame = boxStack.length > 0 ? boxStack[boxStack.length - 1] : undefined;
    const enclosingHbox = topFrame && !topFrame.isVbox ? topFrame : undefined;

    let left = xPt;
    let top = yBaseline - 9.5;
    let width = 8;
    let height = 12;
    let kind: SyncTexNodeKind = 'text';

    if (pushesBox || first === 'h' || first === 'v' || first === 'r') {
      const dims = (c2 === -1 ? '' : rawLine.slice(c2 + 1)).split(',');
      if (dims.length !== 3) {
        if (pushesBox) {
          boxStack.push({
            left,
            top,
            width: 0,
            height: 0,
            isVbox,
            cursorX: left,
            hasX: false,
            source: nodeSource,
            lastWordSource: null,
            lastIndentSource: null,
          });
        }
        continue;
      }
      const wRaw = parseIntStrict(dims[0]);
      const hDimRaw = parseIntStrict(dims[1]);
      const dDimRaw = parseIntStrict(dims[2]);
      if (wRaw === null || hDimRaw === null || dDimRaw === null) {
        if (pushesBox) {
          boxStack.push({
            left,
            top,
            width: 0,
            height: 0,
            isVbox,
            cursorX: left,
            hasX: false,
            source: nodeSource,
            lastWordSource: null,
            lastIndentSource: null,
          });
        }
        continue;
      }
      width = Math.max(0, wRaw * coordScale);
      const hPt = hDimRaw * coordScale;
      const dPt = dDimRaw * coordScale;
      top = yBaseline - hPt;
      height = Math.max(0, hPt + dPt);

      if (pushesBox) {
        if (activeFormTag !== null && boxStack.length === 0) {
          const formEntry = forms.get(activeFormTag);
          if (formEntry && formEntry.rootHeightPt === null) {
            formEntry.rootHeightPt = hPt;
          }
        }
        kind = isVbox ? 'vbox' : 'hbox';
        boxStack.push({
          left,
          top,
          width,
          height,
          isVbox,
          cursorX: left,
          hasX: false,
          source: nodeSource,
          lastWordSource: null,
          lastIndentSource: null,
        });
      } else {
        const isZeroSpacer = !isVbox && (height <= 0.1 || width <= 0.1);
        kind = isVbox ? 'vbox' : isZeroSpacer ? 'spacer' : 'leafbox';
        if ((first === 'h' || first === 'r') && enclosingHbox && left >= enclosingHbox.left - 4) {
          enclosingHbox.cursorX = Math.max(enclosingHbox.cursorX, left + width);
          if (isZeroSpacer && nodeSource) {
            enclosingHbox.lastIndentSource = nodeSource;
          } else if (kind === 'leafbox' && nodeSource) {
            enclosingHbox.lastWordSource = nodeSource;
          }
        }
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

      // Recover final word in XeLaTeX paragraphs between the last interword `g` and trailing `\parfillskip` kern `k`.
      if (
        enclosingHbox &&
        !enclosingHbox.hasX &&
        wPt > 0 &&
        enclosingHbox.height > 1 &&
        enclosingHbox.height <= 48 &&
        left > enclosingHbox.cursorX + 1.5
      ) {
        const wordSource =
          enclosingHbox.lastWordSource ??
          enclosingHbox.lastIndentSource ??
          (enclosingHbox.cursorX > enclosingHbox.left + 1 || enclosingHbox.width <= 180
            ? enclosingHbox.source
            : null);
        if (wordSource) {
          const isApprox =
            !nodeSource ||
            nodeSource.file !== wordSource.file ||
            nodeSource.line !== wordSource.line;
          if (
            !recordScopedNode(
              wordSource,
              enclosingHbox.cursorX,
              band.top,
              left - enclosingHbox.cursorX,
              band.height,
              false,
              'text',
              isApprox,
            )
          ) {
            return null;
          }
        }
      }

      if (enclosingHbox && xPt >= enclosingHbox.left - 2) {
        enclosingHbox.cursorX = Math.max(enclosingHbox.cursorX, xPt);
      }
    } else {
      const band = findEnclosingLineBand(boxStack, yBaseline);
      top = band.top;
      height = band.height;

      if (first === 'x' && enclosingHbox) {
        enclosingHbox.hasX = true;
      }

      if (first === '$') {
        kind = 'math';
      } else if (first === 'g') {
        // Without `x` glyph-run markers (XeLaTeX native fonts), `g` spans cover word + space.
        kind = enclosingHbox && !enclosingHbox.hasX ? 'text' : 'glue';
      } else {
        kind = 'text';
      }

      if (enclosingHbox) {
        if (xPt >= enclosingHbox.cursorX - 0.5) {
          const spanLeft = Math.max(enclosingHbox.left, enclosingHbox.cursorX);
          const rawW = xPt - spanLeft;
          enclosingHbox.cursorX = Math.max(enclosingHbox.cursorX, xPt);
          if (first === 'g' && (rawW <= 0.5 || (!enclosingHbox.hasX && rawW <= 2))) {
            continue;
          }
          left = rawW >= 4 ? spanLeft : Math.max(enclosingHbox.left, xPt - 4);
          width = Math.max(4, rawW);
        } else {
          if (first === 'g') continue;
          left = Math.max(0, xPt - 6);
          width = 6;
        }
        if (nodeSource && (first === 'x' || first === 'g' || first === '$')) {
          enclosingHbox.lastWordSource = nodeSource;
        }
      } else {
        if (first === 'g') continue;
        left = Math.max(0, xPt - 6);
        width = 6;
      }
    }

    if (!nodeSource) continue;
    if (!recordScopedNode(nodeSource, left, top, width, height, isVbox, kind)) {
      return null;
    }
  }

  const expandFormPlacement = (
    page: number,
    formTag: number,
    originX: number,
    originY: number,
    activeChain: Set<number>,
    depth: number,
  ): boolean => {
    totalNodes += 1;
    if (totalNodes > maxNodes) {
      return false;
    }
    if (depth > MAX_FORM_EXPANSION_DEPTH || activeChain.has(formTag)) {
      return true;
    }
    const template = forms.get(formTag);
    if (!template) {
      return true;
    }

    const baseX = originX;
    const baseY = originY - (template.rootHeightPt ?? 0);

    activeChain.add(formTag);
    try {
      for (const item of template.nodes) {
        if (
          !pushPageNode({
            ...item,
            page,
            left: item.left + baseX,
            top: item.top + baseY,
          })
        ) {
          return false;
        }
      }
      for (const child of template.childPlacements) {
        if (
          !expandFormPlacement(
            page,
            child.formTag,
            baseX + child.offsetX,
            baseY + child.offsetY,
            activeChain,
            depth + 1,
          )
        ) {
          return false;
        }
      }
    } finally {
      activeChain.delete(formTag);
    }
    return true;
  };

  for (const placement of formPlacements) {
    if (
      !expandFormPlacement(
        placement.page,
        placement.formTag,
        placement.offsetX,
        placement.offsetY,
        new Set<number>(),
        0,
      )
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

function groupNodesByPage(nodes: ReadonlyArray<SyncTexNode>): Map<number, SyncTexNode[]> {
  const byPage = new Map<number, SyncTexNode[]>();
  for (const node of nodes) {
    if (node.page < 1) continue;
    let list = byPage.get(node.page);
    if (!list) {
      list = [];
      byPage.set(node.page, list);
    }
    list.push(node);
  }
  return byPage;
}

function buildForwardMatchFromNodes(
  rawNodes: ReadonlyArray<SyncTexNode>,
  matchedLine: number,
  exact: boolean,
): SyncTexForwardMatch | null {
  if (rawNodes.length === 0) return null;

  const byPage = groupNodesByPage(selectHighlightNodes(rawNodes));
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
    exact,
  };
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

  return buildForwardMatchFromNodes(rawNodes, matchedLine, matchedLine === targetLine);
}

/**
 * Return merged coarse SyncTeX highlight rectangles on a specific page for an
 * exact `(filePath, line)` without ±line fallback.
 */
export function getSyncTexLineRectsOnPage(
  index: SyncTexIndex,
  filePath: string,
  line: number,
  page: number,
): SyncTexRect[] {
  if (!Number.isFinite(line) || line < 1 || !Number.isFinite(page) || page < 1) {
    return [];
  }
  const resolvedFile = resolveIndexFile(index, filePath);
  if (!resolvedFile) return [];
  const rawNodes = index.byFileLine.get(resolvedFile)?.get(Math.floor(line));
  if (!rawNodes || rawNodes.length === 0) return [];
  const pageNodes = rawNodes.filter((n) => n.page === page);
  if (pageNodes.length === 0) return [];
  const selected = selectHighlightNodes(pageNodes);
  if (selected.length === 0) return [];
  return mergeLineRects(selected);
}

/**
 * Return sorted unique 1-based page numbers on which an exact `(filePath, line)` has
 * SyncTeX records, without ±line fallback.
 */
export function getSyncTexLinePages(
  index: SyncTexIndex | null | undefined,
  filePath: string,
  line: number,
): number[] {
  if (!index || !filePath || !Number.isFinite(line) || line < 1) {
    return [];
  }
  const resolvedFile = resolveIndexFile(index, filePath);
  if (!resolvedFile) return [];
  const rawNodes = index.byFileLine.get(resolvedFile)?.get(Math.floor(line));
  if (!rawNodes || rawNodes.length === 0) return [];
  const pages = new Set<number>();
  for (const node of rawNodes) {
    if (node.page >= 1) {
      pages.add(node.page);
    }
  }
  return Array.from(pages).sort((a, b) => a - b);
}

export interface ForwardRangeOptions {
  skipStartLine?: boolean;
}

function collectNodesInLineRange(
  lineMap: Map<number, SyncTexNode[]>,
  fromLine: number,
  toLine: number,
): SyncTexNode[] {
  const collected: SyncTexNode[] = [];
  if (toLine - fromLine <= lineMap.size * 2) {
    for (let ln = fromLine; ln <= toLine; ln++) {
      const nodes = lineMap.get(ln);
      if (nodes && nodes.length > 0) {
        collected.push(...nodes);
      }
    }
  } else {
    for (const [ln, nodes] of lineMap) {
      if (ln >= fromLine && ln <= toLine && nodes.length > 0) {
        collected.push(...nodes);
      }
    }
  }
  return collected;
}

function isBetterRangePageCandidate(
  page: number,
  targetCount: number,
  minDist: number,
  totalCount: number,
  bestPage: number,
  bestTargetCount: number,
  bestMinDist: number,
  bestTotalCount: number,
): boolean {
  if (bestPage === -1) return true;
  if (targetCount !== bestTargetCount) return targetCount > bestTargetCount;
  if (minDist !== bestMinDist) return minDist < bestMinDist;
  if (totalCount !== bestTotalCount) return totalCount > bestTotalCount;
  return page < bestPage;
}

/**
 * Forward search across an inclusive display-math line range `[startLine, endLine]`,
 * gathering all body + closing delimiter SyncTeX nodes while avoiding preceding-paragraph
 * nodes that TeX stamps onto multi-line `\begin{...}` opening lines.
 */
export function forwardSyncLineRange(
  index: SyncTexIndex,
  filePath: string,
  targetLine: number,
  startLine: number,
  endLine: number,
  opts?: ForwardRangeOptions,
): SyncTexForwardMatch | null {
  if (!Number.isFinite(targetLine) || targetLine < 1) return null;
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) return null;

  const resolvedFile = resolveIndexFile(index, filePath);
  if (!resolvedFile) return null;

  const lineMap = index.byFileLine.get(resolvedFile);
  if (!lineMap || lineMap.size === 0) return null;

  const lo = Math.max(1, Math.floor(Math.min(startLine, endLine)));
  const hi = Math.max(lo, Math.floor(Math.max(startLine, endLine)));
  const clampedTarget = Math.max(1, Math.floor(targetLine));
  const skipStart = opts?.skipStartLine ?? (hi > lo);

  let collected: SyncTexNode[];
  if (skipStart && hi > lo) {
    collected = collectNodesInLineRange(lineMap, lo + 1, hi);
    if (collected.length === 0) {
      collected = collectNodesInLineRange(lineMap, lo, lo);
    }
  } else {
    collected = collectNodesInLineRange(lineMap, lo, hi);
  }

  if (collected.length === 0) return null;

  // Run selectHighlightNodes per (line, page) bucket so fine text on one line/page
  // never discards surviving boxes on another line/page (e.g. split-page display math).
  const byLinePage = new Map<number, Map<number, SyncTexNode[]>>();
  for (const node of collected) {
    if (node.page < 1) continue;
    let pageMap = byLinePage.get(node.line);
    if (!pageMap) {
      pageMap = new Map<number, SyncTexNode[]>();
      byLinePage.set(node.line, pageMap);
    }
    let bucket = pageMap.get(node.page);
    if (!bucket) {
      bucket = [];
      pageMap.set(node.page, bucket);
    }
    bucket.push(node);
  }

  const survivingByPage = new Map<number, SyncTexNode[]>();
  for (const pageMap of byLinePage.values()) {
    for (const [page, bucket] of pageMap) {
      const selected = selectHighlightNodes(bucket);
      if (selected.length === 0) continue;
      let pageList = survivingByPage.get(page);
      if (!pageList) {
        pageList = [];
        survivingByPage.set(page, pageList);
      }
      pageList.push(...selected);
    }
  }

  let bestPage = -1;
  let bestList: SyncTexNode[] = [];
  let bestTargetCount = -1;
  let bestMinDist = Number.POSITIVE_INFINITY;
  let bestTotalCount = -1;

  for (const [page, list] of survivingByPage) {
    let targetCount = 0;
    let minDist = Number.POSITIVE_INFINITY;
    for (const node of list) {
      if (node.line === clampedTarget) {
        targetCount += 1;
      }
      const dist = Math.abs(node.line - clampedTarget);
      if (dist < minDist) {
        minDist = dist;
      }
    }
    const totalCount = list.length;
    if (
      isBetterRangePageCandidate(
        page,
        targetCount,
        minDist,
        totalCount,
        bestPage,
        bestTargetCount,
        bestMinDist,
        bestTotalCount,
      )
    ) {
      bestPage = page;
      bestList = list;
      bestTargetCount = targetCount;
      bestMinDist = minDist;
      bestTotalCount = totalCount;
    }
  }

  if (bestPage < 1 || bestList.length === 0) return null;

  const hasTargetOnPage = bestList.some((n) => n.line === clampedTarget);
  const exact = hasTargetOnPage;
  let matchedLine = clampedTarget;
  if (!hasTargetOnPage) {
    let bestDist = Number.POSITIVE_INFINITY;
    let bestLn = Number.POSITIVE_INFINITY;
    for (const node of bestList) {
      const dist = Math.abs(node.line - clampedTarget);
      if (dist < bestDist || (dist === bestDist && node.line < bestLn)) {
        bestDist = dist;
        bestLn = node.line;
      }
    }
    matchedLine = bestLn;
  }

  return {
    page: bestPage,
    rects: mergeLineRects(bestList),
    matchedLine,
    exact,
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
 * (`72 dpi` relative to uncropped MediaBox top-left) to the closest source `(file, line)` and rect.
 */
export function inverseSync(
  index: SyncTexIndex,
  page: number,
  xPt: number,
  yPt: number,
  allowedFiles?: ReadonlySet<string>,
  options?: { fallbackAnyOnPage?: boolean },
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

  let directHit = false;
  let chosen = findSmallestContaining(primary, xPt, yPt);
  if (chosen) {
    directHit = true;
  } else {
    const glueHit = findSmallestContaining(glues, xPt, yPt);
    if (glueHit) {
      chosen = glueHit;
      directHit = true;
    } else {
      chosen = findNearestSameRow(primary, xPt, yPt, 140);
    }
  }

  if (!chosen) {
    const fineHit =
      findSmallestContaining(nonVboxFine, xPt, yPt) ??
      findSmallestContaining(fineNonPrimary, xPt, yPt);
    if (fineHit) {
      chosen = fineHit;
      directHit = true;
    }
  }

  if (!chosen) {
    chosen =
      findNearestSameRow(fineAll, xPt, yPt, 140) ??
      findNearestVertical(primary, xPt, yPt, 36) ??
      findNearestVertical(fineAll, xPt, yPt, 36);
  }

  if (!chosen && options?.fallbackAnyOnPage) {
    chosen =
      findNearestVertical(primary, xPt, yPt, Number.POSITIVE_INFINITY) ??
      findNearestVertical(fineAll, xPt, yPt, Number.POSITIVE_INFINITY);
  }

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
    exact: Boolean(directHit && !chosen.approximate),
  };
}

/**
 * Return sorted unique 1-based source line numbers belonging to `filePath` that appear
 * on `page` in `index`, optionally constrained to `[minLine, maxLine]`.
 */
export function getFileLinesOnPage(
  index: SyncTexIndex | null | undefined,
  filePath: string,
  page: number,
  minLine?: number,
  maxLine?: number,
): number[] {
  if (!index || !filePath) return [];
  const pageNodes = index.pages.get(page);
  if (!pageNodes || pageNodes.length === 0) return [];
  const lineSet = new Set<number>();
  for (const node of pageNodes) {
    if (node.file !== filePath) continue;
    if (minLine !== undefined && node.line < minLine) continue;
    if (maxLine !== undefined && node.line > maxLine) continue;
    lineSet.add(node.line);
  }
  return Array.from(lineSet).sort((a, b) => a - b);
}

/**
 * Transform an unrotated SyncTeX highlight rectangle (`left`/`top` measured from uncropped
 * `MediaBox` top-left when `mediaBox` is provided) into CSS pixels relative to `viewport`.
 */
export function syncTexRectToViewportRect(
  rect: SyncTexRect,
  viewport: SyncTexViewportLike,
  mediaBox?: ReadonlyArray<number> | null,
): SyncTexRect {
  const refBox = mediaBox && mediaBox.length >= 4 ? mediaBox : viewport.viewBox;
  const originX = refBox[0] ?? 0;
  const topY = refBox[3] ?? 0;

  const pdfXMin = originX + rect.left;
  const pdfXMax = originX + rect.left + rect.width;
  const pdfYMin = topY - (rect.top + rect.height);
  const pdfYMax = topY - rect.top;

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
 * (`72 dpi` relative to uncropped `mediaBox` top-left when `mediaBox` is provided).
 */
export function viewportPointToSyncTexPoint(
  vpX: number,
  vpY: number,
  viewport: SyncTexViewportLike,
  mediaBox?: ReadonlyArray<number> | null,
): { xPt: number; yPt: number } {
  const refBox = mediaBox && mediaBox.length >= 4 ? mediaBox : viewport.viewBox;
  const originX = refBox[0] ?? 0;
  const topY = refBox[3] ?? 0;
  const [pdfX, pdfY] = viewport.convertToPdfPoint(vpX, vpY);
  return {
    xPt: pdfX - originX,
    yPt: topY - pdfY,
  };
}
