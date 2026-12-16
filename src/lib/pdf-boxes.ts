import { unzlibSync } from 'fflate';

const MAX_OBJSTM_COMPRESSED_BYTES = 4 * 1024 * 1024;
const latin1Decoder = new TextDecoder('latin1');

function parsePdfRectText(arrayBody: string): [number, number, number, number] | null {
  const nums = arrayBody
    .trim()
    .split(/\s+/)
    .map((t) => Number.parseFloat(t));
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
    return null;
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

function resolveDictRect(
  dictText: string,
  key: string,
  objects: ReadonlyMap<number, string>,
): [number, number, number, number] | null {
  const direct = dictText.match(new RegExp(`\\/${key}\\s*\\[([^\\]]+)\\]`));
  if (direct) {
    return parsePdfRectText(direct[1]);
  }
  const indirect = dictText.match(new RegExp(`\\/${key}\\s+(\\d+)\\s+\\d+\\s+R\\b`));
  if (indirect) {
    const target = objects.get(Number.parseInt(indirect[1], 10));
    const arr = target?.match(/\[([^\]]+)\]/);
    if (arr) {
      return parsePdfRectText(arr[1]);
    }
  }
  return null;
}

function extractKidObjectIds(
  dictText: string,
  objects: ReadonlyMap<number, string>,
): number[] {
  let arrayContent: string | null = null;
  const direct = dictText.match(/\/Kids\s*\[([\s\S]*?)\]/);
  if (direct) {
    arrayContent = direct[1];
  } else {
    const indirect = dictText.match(/\/Kids\s+(\d+)\s+\d+\s+R\b/);
    if (indirect) {
      const target = objects.get(Number.parseInt(indirect[1], 10));
      const arr = target?.match(/\[([\s\S]*?)\]/);
      if (arr) {
        arrayContent = arr[1];
      }
    }
  }
  if (!arrayContent) return [];

  const refs: number[] = [];
  for (const m of arrayContent.matchAll(/(\d+)\s+\d+\s+R\b/g)) {
    const id = Number.parseInt(m[1], 10);
    if (Number.isSafeInteger(id) && id > 0) {
      refs.push(id);
    }
  }
  return refs;
}

/**
 * Extract the uncropped inherited `/MediaBox` (`[x0, y0, x1, y1]`) for every PDF page in
 * document order directly from the PDF bytes, supporting compressed `/ObjStm` streams.
 */
export function extractPdfPageMediaBoxes(
  pdfBytes: Uint8Array,
): Array<[number, number, number, number] | null> {
  if (!pdfBytes || pdfBytes.byteLength === 0) {
    return [];
  }

  const pdfText = latin1Decoder.decode(pdfBytes);
  const objects = new Map<number, string>();
  const objStms: Array<{
    headerText: string;
    streamStart: number;
    inlineLen: number | null;
    lenRef: number | null;
    fallbackEnd: number;
  }> = [];

  const objHeaderRe = /(?:^|[\r\n\s])(\d+)\s+\d+\s+obj\b/g;
  let pos = 0;
  while (pos < pdfText.length) {
    objHeaderRe.lastIndex = pos;
    const m = objHeaderRe.exec(pdfText);
    if (!m) break;

    const objNum = Number.parseInt(m[1], 10);
    const afterObj = m.index + m[0].length;
    const endObjCandidate = pdfText.indexOf('endobj', afterObj);
    if (endObjCandidate === -1) break;

    const headSlice = pdfText.slice(afterObj, Math.min(pdfText.length, afterObj + 4096));
    const streamRel = headSlice.match(/^([\s\S]*?)>>\s*stream(?:\r\n|\n|\r)/);

    if (!streamRel || afterObj + streamRel.index! + streamRel[0].length > endObjCandidate) {
      objects.set(objNum, pdfText.slice(afterObj, endObjCandidate).trim());
      pos = endObjCandidate + 6;
      continue;
    }

    const headerText = `${streamRel[1]}>>`;
    const streamStart = afterObj + streamRel.index! + streamRel[0].length;
    const inlineLenMatch = headerText.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)\b/);
    const indirectLenMatch = !inlineLenMatch
      ? headerText.match(/\/Length\s+(\d+)\s+\d+\s+R\b/)
      : null;

    let streamEnd = -1;
    if (inlineLenMatch) {
      const len = Number.parseInt(inlineLenMatch[1], 10);
      if (Number.isSafeInteger(len) && len >= 0 && streamStart + len <= pdfBytes.byteLength) {
        streamEnd = streamStart + len;
      }
    }

    const endStreamSearchStart = streamEnd !== -1 ? streamEnd : streamStart;
    const endStreamIdx = pdfText.indexOf('endstream', endStreamSearchStart);
    const nextEndObj =
      endStreamIdx !== -1 ? pdfText.indexOf('endobj', endStreamIdx + 9) : endObjCandidate;
    const resolvedEndObj = nextEndObj !== -1 ? nextEndObj : endObjCandidate;

    if (/\/Type\s*\/ObjStm\b/.test(headerText)) {
      objStms.push({
        headerText,
        streamStart,
        inlineLen: inlineLenMatch ? Number.parseInt(inlineLenMatch[1], 10) : null,
        lenRef: indirectLenMatch ? Number.parseInt(indirectLenMatch[1], 10) : null,
        fallbackEnd: endStreamIdx !== -1 ? endStreamIdx : resolvedEndObj,
      });
    }

    pos = resolvedEndObj + 6;
  }

  for (const stm of objStms) {
    let rawLen = stm.inlineLen;
    if (rawLen === null && stm.lenRef !== null) {
      const lenBody = objects.get(stm.lenRef);
      const parsed = lenBody ? Number.parseInt(lenBody.trim(), 10) : NaN;
      if (Number.isSafeInteger(parsed) && parsed >= 0) {
        rawLen = parsed;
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
      continue;
    }

    const nMatch = stm.headerText.match(/\/N\s+(\d+)/);
    const firstMatch = stm.headerText.match(/\/First\s+(\d+)/);
    if (!nMatch || !firstMatch) continue;
    const objCount = Number.parseInt(nMatch[1], 10);
    const firstOffset = Number.parseInt(firstMatch[1], 10);
    if (!Number.isSafeInteger(objCount) || objCount <= 0 || !Number.isSafeInteger(firstOffset)) {
      continue;
    }

    try {
      const hasFlate = /\/FlateDecode\b/.test(stm.headerText);
      const hasFilter = /\/Filter\b/.test(stm.headerText);
      const slice = pdfBytes.subarray(stm.streamStart, stm.streamStart + rawLen);
      const plainBytes = hasFlate ? unzlibSync(slice) : !hasFilter ? slice : null;
      if (!plainBytes || firstOffset > plainBytes.byteLength) continue;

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
        if (Number.isSafeInteger(id) && Number.isSafeInteger(offset) && offset >= 0) {
          entries.push({ id, offset });
        }
      }

      for (let i = 0; i < entries.length; i++) {
        const start = firstOffset + entries[i].offset;
        const end =
          i + 1 < entries.length
            ? Math.min(stmText.length, firstOffset + entries[i + 1].offset)
            : stmText.length;
        if (start <= end && !objects.has(entries[i].id)) {
          objects.set(entries[i].id, stmText.slice(start, end).trim());
        }
      }
    } catch {
      // Ignore malformed/unsupported object streams gracefully
    }
  }

  let rootId: number | null = null;
  for (const m of pdfText.matchAll(/\/Root\s+(\d+)\s+\d+\s+R\b/g)) {
    rootId = Number.parseInt(m[1], 10);
  }
  if (rootId === null) {
    for (const [id, body] of objects) {
      if (/\/Type\s*\/Catalog\b/.test(body)) {
        rootId = id;
        break;
      }
    }
  }
  if (rootId === null) return [];

  const catalogBody = objects.get(rootId);
  const pagesMatch = catalogBody?.match(/\/Pages\s+(\d+)\s+\d+\s+R\b/);
  if (!pagesMatch) return [];
  const pagesRootId = Number.parseInt(pagesMatch[1], 10);

  const result: Array<[number, number, number, number] | null> = [];
  const visited = new Set<number>();

  const visit = (
    nodeId: number,
    inheritedMediaBox: [number, number, number, number] | null,
    depth: number,
  ): void => {
    if (visited.has(nodeId) || depth > 64) return;
    visited.add(nodeId);

    const body = objects.get(nodeId);
    if (!body) return;

    const mediaBox = resolveDictRect(body, 'MediaBox', objects) ?? inheritedMediaBox;
    const kids = extractKidObjectIds(body, objects);
    if (kids.length > 0 || /\/Type\s*\/Pages\b/.test(body)) {
      for (const kidId of kids) {
        visit(kidId, mediaBox, depth + 1);
      }
    } else if (/\/Type\s*\/Page\b/.test(body) || mediaBox !== null) {
      result.push(mediaBox);
    }
  };

  visit(pagesRootId, null, 0);
  return result;
}
