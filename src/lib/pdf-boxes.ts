import { Unzlib } from 'fflate';

export const MAX_OBJSTM_COMPRESSED_BYTES = 4 * 1024 * 1024;
export const MAX_OBJSTM_DECOMPRESSED_BYTES = 4 * 1024 * 1024;
export const MAX_OBJSTM_TOTAL_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
export const MAX_PDF_METADATA_BYTES = 32 * 1024 * 1024;

const MAX_PDF_OBJECTS = 50_000;
const MAX_OBJSTM_COUNT = 256;
const MAX_PDF_PAGES = 2_000;
const MAX_PARSE_DEPTH = 32;
const OBJSTM_CHUNK_BYTES = 4 * 1024;

const latin1Decoder = new TextDecoder('latin1');

export interface ExtractPdfBoxesOptions {
  maxStreamDecompressedBytes?: number;
  maxTotalDecompressedBytes?: number;
}

export interface PdfMediaBoxesResult {
  boxes: Array<[number, number, number, number] | null>;
  incomplete: boolean;
}

type PdfValue =
  | { kind: 'dict'; entries: Map<string, PdfValue> }
  | { kind: 'array'; items: PdfValue[] }
  | { kind: 'name'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'ref'; id: number; gen: number }
  | { kind: 'other' };

interface ParsedObjectRecord {
  value: PdfValue;
  offset: number;
}

interface ObjStmRecord {
  header: Map<string, PdfValue>;
  streamStart: number;
  inlineLen: number | null;
  lenRef: number | null;
  fallbackEnd: number;
  fileOffset: number;
}

function isPdfWhitespaceCode(code: number): boolean {
  return (
    code === 0x00 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x20
  );
}

function isPdfDelimiterCode(code: number): boolean {
  return (
    code === 0x28 || // (
    code === 0x29 || // )
    code === 0x3c || // <
    code === 0x3e || // >
    code === 0x5b || // [
    code === 0x5d || // ]
    code === 0x7b || // {
    code === 0x7d || // }
    code === 0x2f || // /
    code === 0x25 // %
  );
}

function isPdfSeparator(text: string, idx: number): boolean {
  if (idx >= text.length) return true;
  const code = text.charCodeAt(idx);
  return isPdfWhitespaceCode(code) || isPdfDelimiterCode(code);
}

function skipWsAndComments(text: string, pos: number, end = text.length): number {
  let i = pos;
  while (i < end) {
    const code = text.charCodeAt(i);
    if (isPdfWhitespaceCode(code)) {
      i += 1;
      continue;
    }
    if (code === 0x25) {
      i += 1;
      while (i < end) {
        const c = text.charCodeAt(i);
        if (c === 0x0a || c === 0x0d) break;
        i += 1;
      }
      continue;
    }
    break;
  }
  return i;
}

function decodePdfName(raw: string): string {
  if (!raw.includes('#')) return raw;
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '#' && i + 2 < raw.length) {
      const hex = raw.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    out += raw[i];
  }
  return out;
}

function skipLiteralString(text: string, pos: number, end: number): number {
  // Assumes text[pos] === '('
  let i = pos + 1;
  let parenDepth = 1;
  while (i < end && parenDepth > 0) {
    const code = text.charCodeAt(i);
    if (code === 0x5c) {
      // '\' escapes next character
      i += 2;
      continue;
    }
    if (code === 0x28) {
      parenDepth += 1;
    } else if (code === 0x29) {
      parenDepth -= 1;
    }
    i += 1;
  }
  return Math.min(i, end);
}

function skipHexString(text: string, pos: number, end: number): number {
  // Assumes text[pos] === '<' and not '<<'
  let i = pos + 1;
  while (i < end) {
    if (text.charCodeAt(i) === 0x3e) {
      return i + 1;
    }
    i += 1;
  }
  return end;
}

function readRegularToken(text: string, pos: number, end: number): [string, number] {
  let i = pos;
  while (i < end) {
    const code = text.charCodeAt(i);
    if (isPdfWhitespaceCode(code) || isPdfDelimiterCode(code)) break;
    i += 1;
  }
  return [text.slice(pos, i), i];
}

function parsePdfValue(
  text: string,
  pos: number,
  end = text.length,
  depth = 0,
): { value: PdfValue | null; nextPos: number } {
  const start = skipWsAndComments(text, pos, end);
  if (start >= end || depth > MAX_PARSE_DEPTH) {
    return { value: null, nextPos: start };
  }

  const code = text.charCodeAt(start);

  // Dictionary << ... >>
  if (code === 0x3c && start + 1 < end && text.charCodeAt(start + 1) === 0x3c) {
    const entries = new Map<string, PdfValue>();
    let cur = start + 2;
    while (cur < end) {
      cur = skipWsAndComments(text, cur, end);
      if (cur >= end) break;
      if (
        text.charCodeAt(cur) === 0x3e &&
        cur + 1 < end &&
        text.charCodeAt(cur + 1) === 0x3e
      ) {
        return { value: { kind: 'dict', entries }, nextPos: cur + 2 };
      }

      if (text.charCodeAt(cur) !== 0x2f) {
        const skipped = parsePdfValue(text, cur, end, depth + 1);
        if (skipped.nextPos <= cur) {
          cur += 1;
        } else {
          cur = skipped.nextPos;
        }
        continue;
      }

      const [rawKey, afterKey] = readRegularToken(text, cur + 1, end);
      const key = decodePdfName(rawKey);
      const valRes = parsePdfValue(text, afterKey, end, depth + 1);
      if (!valRes.value) {
        cur = afterKey > cur + 1 ? afterKey : cur + 1;
        continue;
      }
      entries.set(key, valRes.value);
      cur = valRes.nextPos;
    }
    return { value: { kind: 'dict', entries }, nextPos: end };
  }

  // Stray dict closer >>
  if (code === 0x3e && start + 1 < end && text.charCodeAt(start + 1) === 0x3e) {
    return { value: null, nextPos: start };
  }

  // Hex string <...>
  if (code === 0x3c) {
    return { value: { kind: 'other' }, nextPos: skipHexString(text, start, end) };
  }

  // Literal string (...)
  if (code === 0x28) {
    return { value: { kind: 'other' }, nextPos: skipLiteralString(text, start, end) };
  }

  // Array [ ... ]
  if (code === 0x5b) {
    const items: PdfValue[] = [];
    let cur = start + 1;
    while (cur < end) {
      cur = skipWsAndComments(text, cur, end);
      if (cur >= end) break;
      if (text.charCodeAt(cur) === 0x5d) {
        return { value: { kind: 'array', items }, nextPos: cur + 1 };
      }
      const elem = parsePdfValue(text, cur, end, depth + 1);
      if (!elem.value) {
        if (elem.nextPos <= cur) {
          cur += 1;
        } else {
          cur = elem.nextPos;
        }
        continue;
      }
      items.push(elem.value);
      cur = elem.nextPos;
    }
    return { value: { kind: 'array', items }, nextPos: end };
  }

  // Stray array closer ]
  if (code === 0x5d) {
    return { value: null, nextPos: start };
  }

  // Name /...
  if (code === 0x2f) {
    const [rawName, afterName] = readRegularToken(text, start + 1, end);
    return { value: { kind: 'name', value: decodePdfName(rawName) }, nextPos: afterName };
  }

  // Regular token: number, indirect ref `N G R`, or keyword (`true`, `false`, `null`, `endobj`, etc.)
  if (!isPdfDelimiterCode(code)) {
    const [token, afterToken] = readRegularToken(text, start, end);
    if (token === 'endobj') {
      return { value: null, nextPos: start };
    }
    if (/^\d+$/.test(token)) {
      const id = Number.parseInt(token, 10);
      const afterGenWs = skipWsAndComments(text, afterToken, end);
      const [genTok, afterGen] = readRegularToken(text, afterGenWs, end);
      if (/^\d+$/.test(genTok)) {
        const afterRWs = skipWsAndComments(text, afterGen, end);
        const [rTok, afterR] = readRegularToken(text, afterRWs, end);
        if (rTok === 'R' && Number.isSafeInteger(id) && id > 0) {
          return {
            value: { kind: 'ref', id, gen: Number.parseInt(genTok, 10) },
            nextPos: afterR,
          };
        }
      }
      if (Number.isFinite(id)) {
        return { value: { kind: 'number', value: id }, nextPos: afterToken };
      }
    }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) {
      const num = Number.parseFloat(token);
      if (Number.isFinite(num)) {
        return { value: { kind: 'number', value: num }, nextPos: afterToken };
      }
    }
    return { value: { kind: 'other' }, nextPos: afterToken };
  }

  return { value: { kind: 'other' }, nextPos: start + 1 };
}

function resolveValue(
  val: PdfValue | undefined,
  objects: ReadonlyMap<number, ParsedObjectRecord>,
  maxHops = 4,
): PdfValue | undefined {
  let cur = val;
  for (let hop = 0; hop < maxHops && cur?.kind === 'ref'; hop++) {
    cur = objects.get(cur.id)?.value;
  }
  return cur;
}

function getDictName(
  dict: ReadonlyMap<string, PdfValue>,
  key: string,
  objects: ReadonlyMap<number, ParsedObjectRecord>,
): string | null {
  const v = resolveValue(dict.get(key), objects);
  return v?.kind === 'name' ? v.value : null;
}

function resolveDictRect(
  dict: ReadonlyMap<string, PdfValue>,
  key: string,
  objects: ReadonlyMap<number, ParsedObjectRecord>,
): [number, number, number, number] | null {
  const val = resolveValue(dict.get(key), objects);
  if (val?.kind !== 'array' || val.items.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const item of val.items) {
    const resolvedItem = resolveValue(item, objects);
    if (resolvedItem?.kind !== 'number' || !Number.isFinite(resolvedItem.value)) {
      return null;
    }
    nums.push(resolvedItem.value);
  }
  return [
    Math.min(nums[0], nums[2]),
    Math.min(nums[1], nums[3]),
    Math.max(nums[0], nums[2]),
    Math.max(nums[1], nums[3]),
  ];
}

function getObjStmFilterMode(
  header: ReadonlyMap<string, PdfValue>,
  objects: ReadonlyMap<number, ParsedObjectRecord>,
): 'none' | 'flate' | 'unsupported' {
  const filterVal = resolveValue(header.get('Filter'), objects);
  let mode: 'none' | 'flate' = 'none';
  if (filterVal) {
    if (filterVal.kind === 'name') {
      if (filterVal.value !== 'FlateDecode') return 'unsupported';
      mode = 'flate';
    } else if (filterVal.kind === 'array') {
      if (filterVal.items.length > 1) return 'unsupported';
      if (filterVal.items.length === 1) {
        const f0 = resolveValue(filterVal.items[0], objects);
        if (f0?.kind !== 'name' || f0.value !== 'FlateDecode') return 'unsupported';
        mode = 'flate';
      }
    } else {
      return 'unsupported';
    }
  }

  const decodeParms = resolveValue(header.get('DecodeParms'), objects);
  const checkParms = (parms: PdfValue | undefined): boolean => {
    const resolved = resolveValue(parms, objects);
    if (resolved?.kind === 'dict') {
      const predictor = resolveValue(resolved.entries.get('Predictor'), objects);
      if (predictor?.kind === 'number' && predictor.value > 1) {
        return false;
      }
    }
    return true;
  };
  if (decodeParms?.kind === 'array') {
    for (const p of decodeParms.items) {
      if (!checkParms(p)) return 'unsupported';
    }
  } else if (decodeParms && !checkParms(decodeParms)) {
    return 'unsupported';
  }

  return mode;
}

function inflateBoundedFlate(
  slice: Uint8Array,
  maxStreamBytes: number,
  remainingTotalBytes: number,
): { bytes: Uint8Array | null; emittedBytes: number; hitTotalCap: boolean } {
  const chunks: Uint8Array[] = [];
  let totalStreamBytes = 0;
  let sawFinal = false;
  let hitTotalCap = false;

  try {
    const inflator = new Unzlib((chunk, final) => {
      if (chunk.byteLength > 0) {
        totalStreamBytes += chunk.byteLength;
        if (totalStreamBytes > remainingTotalBytes) {
          hitTotalCap = true;
          throw new Error('ObjStm cumulative decompressed limit exceeded');
        }
        if (totalStreamBytes > maxStreamBytes) {
          throw new Error('ObjStm stream decompressed limit exceeded');
        }
        chunks.push(chunk);
      }
      if (final) {
        sawFinal = true;
      }
    });

    for (let off = 0; off < slice.byteLength; off += OBJSTM_CHUNK_BYTES) {
      const end = Math.min(slice.byteLength, off + OBJSTM_CHUNK_BYTES);
      inflator.push(slice.subarray(off, end), end >= slice.byteLength);
    }

    if (!sawFinal) {
      return { bytes: null, emittedBytes: totalStreamBytes, hitTotalCap };
    }

    const out = new Uint8Array(totalStreamBytes);
    let cursor = 0;
    for (const chunk of chunks) {
      out.set(chunk, cursor);
      cursor += chunk.byteLength;
    }
    return { bytes: out, emittedBytes: totalStreamBytes, hitTotalCap: false };
  } catch {
    return { bytes: null, emittedBytes: totalStreamBytes, hitTotalCap };
  }
}

/**
 * Extract the uncropped inherited `/MediaBox` (`[x0, y0, x1, y1]`) for every PDF page in
 * document order together with completeness metadata. If truncation/caps leave the tree
 * partial, `incomplete` is `true` and positional boxes are cleared rather than shifted.
 */
export function extractPdfPageMediaBoxesDetailed(
  pdfBytes: Uint8Array,
  options?: ExtractPdfBoxesOptions,
): PdfMediaBoxesResult {
  if (!pdfBytes || pdfBytes.byteLength === 0) {
    return { boxes: [], incomplete: false };
  }
  if (pdfBytes.byteLength > MAX_PDF_METADATA_BYTES) {
    return { boxes: [], incomplete: true };
  }

  const maxStreamBytes = Math.max(
    1,
    options?.maxStreamDecompressedBytes ?? MAX_OBJSTM_DECOMPRESSED_BYTES,
  );
  const maxTotalBytes = Math.max(
    1,
    options?.maxTotalDecompressedBytes ?? MAX_OBJSTM_TOTAL_DECOMPRESSED_BYTES,
  );

  const pdfText = latin1Decoder.decode(pdfBytes);
  const objects = new Map<number, ParsedObjectRecord>();
  const objStms: ObjStmRecord[] = [];
  const rootCandidates: Array<{ offset: number; rootId: number }> = [];
  let incomplete = false;

  const setObject = (id: number, value: PdfValue, offset: number): void => {
    const existing = objects.get(id);
    if (!existing || offset >= existing.offset) {
      objects.set(id, { value, offset });
    }
  };

  let pos = 0;
  let scannedObjects = 0;
  while (pos < pdfText.length && scannedObjects < MAX_PDF_OBJECTS) {
    pos = skipWsAndComments(pdfText, pos);
    if (pos >= pdfText.length) break;

    const code = pdfText.charCodeAt(pos);

    // Candidate indirect object definition: `N G obj`
    if (code >= 0x30 && code <= 0x39) {
      const slice = pdfText.slice(pos, Math.min(pdfText.length, pos + 48));
      const m = slice.match(/^(\d+)\s+\d+\s+obj(?=(?:[\x00\t\n\f\r %()<>[\]{}/]|$))/);
      if (m) {
        scannedObjects += 1;
        const objNum = Number.parseInt(m[1], 10);
        const afterHeader = pos + m[0].length;
        const parsed = parsePdfValue(pdfText, afterHeader);
        const afterValue = skipWsAndComments(pdfText, parsed.nextPos);

        if (
          parsed.value?.kind === 'dict' &&
          pdfText.startsWith('stream', afterValue) &&
          (pdfText.charCodeAt(afterValue + 6) === 0x0a ||
            pdfText.charCodeAt(afterValue + 6) === 0x0d)
        ) {
          let streamStart = afterValue + 6;
          if (pdfText.startsWith('\r\n', streamStart)) {
            streamStart += 2;
          } else {
            streamStart += 1;
          }

          const header = parsed.value.entries;
          const lenEntry = header.get('Length');
          const inlineLen =
            lenEntry?.kind === 'number' && Number.isSafeInteger(lenEntry.value) && lenEntry.value >= 0
              ? lenEntry.value
              : null;
          const lenRef = lenEntry?.kind === 'ref' ? lenEntry.id : null;

          let searchEndFrom = streamStart;
          if (inlineLen !== null && streamStart + inlineLen <= pdfBytes.byteLength) {
            searchEndFrom = streamStart + inlineLen;
          }
          const endStreamIdx = pdfText.indexOf('endstream', searchEndFrom);
          const fallbackEnd =
            endStreamIdx !== -1
              ? endStreamIdx
              : pdfText.indexOf('endobj', streamStart) !== -1
                ? pdfText.indexOf('endobj', streamStart)
                : pdfText.length;

          const endObjIdx =
            endStreamIdx !== -1
              ? pdfText.indexOf('endobj', endStreamIdx + 9)
              : pdfText.indexOf('endobj', streamStart);
          const nextPos = endObjIdx !== -1 ? endObjIdx + 6 : fallbackEnd;

          const typeVal = header.get('Type');
          if (typeVal?.kind === 'name') {
            if (typeVal.value === 'ObjStm') {
              if (objStms.length < MAX_OBJSTM_COUNT) {
                objStms.push({
                  header,
                  streamStart,
                  inlineLen,
                  lenRef,
                  fallbackEnd,
                  fileOffset: pos,
                });
              } else {
                incomplete = true;
              }
            } else if (typeVal.value === 'XRef') {
              const rootVal = header.get('Root');
              if (rootVal?.kind === 'ref') {
                rootCandidates.push({ offset: pos, rootId: rootVal.id });
              }
            }
          }

          if (Number.isSafeInteger(objNum) && objNum > 0) {
            setObject(objNum, parsed.value, pos);
          }
          pos = nextPos;
          continue;
        }

        if (parsed.value && Number.isSafeInteger(objNum) && objNum > 0) {
          setObject(objNum, parsed.value, pos);
        }
        const endObjIdx = pdfText.indexOf('endobj', afterValue);
        pos = endObjIdx !== -1 ? endObjIdx + 6 : Math.max(afterValue, pos + 1);
        continue;
      }
    }

    // Top-level trailer dict: `trailer << ... >>`
    if (pdfText.startsWith('trailer', pos) && isPdfSeparator(pdfText, pos + 7)) {
      const afterTrailer = parsePdfValue(pdfText, pos + 7);
      if (afterTrailer.value?.kind === 'dict') {
        const rootVal = afterTrailer.value.entries.get('Root');
        if (rootVal?.kind === 'ref') {
          rootCandidates.push({ offset: pos, rootId: rootVal.id });
        }
      }
      pos = Math.max(afterTrailer.nextPos, pos + 7);
      continue;
    }

    // Advance over other top-level tokens safely
    if (code === 0x28) {
      pos = skipLiteralString(pdfText, pos, pdfText.length);
    } else if (code === 0x3c && pdfText.charCodeAt(pos + 1) !== 0x3c) {
      pos = skipHexString(pdfText, pos, pdfText.length);
    } else {
      const [, afterTok] = readRegularToken(pdfText, pos, pdfText.length);
      pos = afterTok > pos ? afterTok : pos + 1;
    }
  }

  if (scannedObjects >= MAX_PDF_OBJECTS) {
    incomplete = true;
  }

  let cumulativeDecompressedBytes = 0;
  for (const stm of objStms) {
    if (cumulativeDecompressedBytes >= maxTotalBytes) {
      incomplete = true;
      break;
    }

    let rawLen = stm.inlineLen;
    if (rawLen === null && stm.lenRef !== null) {
      const lenObj = objects.get(stm.lenRef)?.value;
      if (lenObj?.kind === 'number' && Number.isSafeInteger(lenObj.value) && lenObj.value >= 0) {
        rawLen = lenObj.value;
      }
    }
    if (rawLen === null) {
      rawLen = Math.max(0, stm.fallbackEnd - stm.streamStart);
    }
    if (
      rawLen <= 0 ||
      rawLen > MAX_OBJSTM_COMPRESSED_BYTES ||
      stm.streamStart + rawLen > pdfBytes.byteLength
    ) {
      incomplete = true;
      continue;
    }

    const nVal = resolveValue(stm.header.get('N'), objects);
    const firstVal = resolveValue(stm.header.get('First'), objects);
    if (nVal?.kind !== 'number' || firstVal?.kind !== 'number') {
      incomplete = true;
      continue;
    }

    const objCount = nVal.value;
    const firstOffset = firstVal.value;
    if (
      !Number.isSafeInteger(objCount) ||
      objCount <= 0 ||
      objCount > MAX_PDF_OBJECTS ||
      !Number.isSafeInteger(firstOffset) ||
      firstOffset < 0
    ) {
      incomplete = true;
      continue;
    }

    const filterMode = getObjStmFilterMode(stm.header, objects);
    if (filterMode === 'unsupported') {
      incomplete = true;
      continue;
    }

    const slice = pdfBytes.subarray(stm.streamStart, stm.streamStart + rawLen);
    let plainBytes: Uint8Array | null = null;
    if (filterMode === 'none') {
      if (slice.byteLength > maxTotalBytes - cumulativeDecompressedBytes) {
        cumulativeDecompressedBytes = maxTotalBytes;
        incomplete = true;
        break;
      }
      if (slice.byteLength > maxStreamBytes) {
        cumulativeDecompressedBytes += slice.byteLength;
        incomplete = true;
        continue;
      }
      plainBytes = slice;
      cumulativeDecompressedBytes += slice.byteLength;
    } else {
      const inflated = inflateBoundedFlate(
        slice,
        maxStreamBytes,
        maxTotalBytes - cumulativeDecompressedBytes,
      );
      cumulativeDecompressedBytes += inflated.emittedBytes;
      if (inflated.hitTotalCap) {
        incomplete = true;
        break;
      }
      if (!inflated.bytes) {
        incomplete = true;
        continue;
      }
      plainBytes = inflated.bytes;
    }

    if (!plainBytes || firstOffset > plainBytes.byteLength) {
      incomplete = true;
      continue;
    }

    const stmText = latin1Decoder.decode(plainBytes);
    const headerNums = stmText
      .slice(0, firstOffset)
      .trim()
      .split(/\s+/)
      .map((t) => Number.parseInt(t, 10));

    const entries: Array<{ id: number; offset: number }> = [];
    for (let i = 0; i + 1 < headerNums.length && entries.length < objCount; i += 2) {
      const id = headerNums[i];
      const offset = headerNums[i + 1];
      if (Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(offset) && offset >= 0) {
        entries.push({ id, offset });
      }
    }

    for (let i = 0; i < entries.length; i++) {
      if (scannedObjects >= MAX_PDF_OBJECTS) {
        incomplete = true;
        break;
      }
      const start = firstOffset + entries[i].offset;
      const end =
        i + 1 < entries.length
          ? Math.min(stmText.length, firstOffset + entries[i + 1].offset)
          : stmText.length;
      if (start < end) {
        const parsed = parsePdfValue(stmText, start, end);
        if (parsed.value) {
          setObject(entries[i].id, parsed.value, stm.fileOffset);
          scannedObjects += 1;
        }
      }
    }
  }

  let rootId: number | null = null;
  if (rootCandidates.length > 0) {
    rootCandidates.sort((a, b) => a.offset - b.offset);
    rootId = rootCandidates[rootCandidates.length - 1].rootId;
  } else {
    for (const [id, rec] of objects) {
      if (rec.value.kind === 'dict' && getDictName(rec.value.entries, 'Type', objects) === 'Catalog') {
        rootId = id;
        break;
      }
    }
  }
  if (rootId === null) return { boxes: [], incomplete: true };

  const catalogObj = objects.get(rootId)?.value;
  if (catalogObj?.kind !== 'dict') return { boxes: [], incomplete: true };
  const pagesVal = catalogObj.entries.get('Pages');
  if (pagesVal?.kind !== 'ref') return { boxes: [], incomplete: true };
  const pagesRootId = pagesVal.id;

  const result: Array<[number, number, number, number] | null> = [];
  const visited = new Set<number>();

  const visit = (
    nodeId: number,
    inheritedMediaBox: [number, number, number, number] | null,
    depth: number,
  ): number => {
    if (visited.has(nodeId) || depth > 64 || result.length >= MAX_PDF_PAGES) {
      incomplete = true;
      return 0;
    }
    visited.add(nodeId);

    const obj = objects.get(nodeId)?.value;
    if (obj?.kind !== 'dict') {
      incomplete = true;
      return 0;
    }

    const dict = obj.entries;
    let mediaBox = inheritedMediaBox;
    if (dict.has('MediaBox')) {
      const ownMediaBox = resolveDictRect(dict, 'MediaBox', objects);
      if (ownMediaBox === null) {
        incomplete = true;
      } else {
        mediaBox = ownMediaBox;
      }
    }

    const nodeType = getDictName(dict, 'Type', objects);
    if (dict.has('Kids') || nodeType === 'Pages') {
      const kidsVal = resolveValue(dict.get('Kids'), objects);
      if (kidsVal?.kind !== 'array') {
        incomplete = true;
        return 0;
      }
      const kids: number[] = [];
      for (const item of kidsVal.items) {
        if (item.kind !== 'ref' || !Number.isSafeInteger(item.id) || item.id <= 0) {
          incomplete = true;
          return 0;
        }
        kids.push(item.id);
      }

      let subCount = 0;
      for (const kidId of kids) {
        subCount += visit(kidId, mediaBox, depth + 1);
      }

      const countVal = resolveValue(dict.get('Count'), objects);
      if (
        countVal?.kind === 'number' &&
        Number.isSafeInteger(countVal.value) &&
        subCount !== countVal.value
      ) {
        incomplete = true;
      }
      return subCount;
    }

    if (nodeType === 'Page' || mediaBox !== null) {
      if (mediaBox === null) {
        incomplete = true;
      }
      result.push(mediaBox);
      return 1;
    }

    incomplete = true;
    return 0;
  };

  visit(pagesRootId, null, 0);
  if (incomplete || result.length === 0) {
    return { boxes: [], incomplete: true };
  }
  return { boxes: result, incomplete: false };
}

/**
 * Extract the uncropped inherited `/MediaBox` (`[x0, y0, x1, y1]`) for every PDF page in
 * document order directly from the PDF bytes, returning `[]` if extraction was incomplete.
 */
export function extractPdfPageMediaBoxes(
  pdfBytes: Uint8Array,
  options?: ExtractPdfBoxesOptions,
): Array<[number, number, number, number] | null> {
  return extractPdfPageMediaBoxesDetailed(pdfBytes, options).boxes;
}
