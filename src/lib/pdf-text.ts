import type { PDFPageProxy, PageViewport } from 'pdfjs-dist';
import type { TextContent, TextItem } from 'pdfjs-dist/types/src/display/api';
import type { PdfPageTextData, PdfTextSpan } from './types';

function multiplyTransform(m1: ReadonlyArray<number>, m2: ReadonlyArray<number>): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

/**
 * Resolve PDF `/BaseFont` names from `page.commonObjs` for generated PDF.js font IDs present
 * in `textContent`, fetching the page's operator list if any referenced font is not yet loaded.
 */
export async function resolvePdfPageFontNames(
  page: Pick<PDFPageProxy, 'commonObjs' | 'getOperatorList'>,
  textContent: TextContent,
  isCancelled?: () => boolean,
): Promise<Record<string, string>> {
  const fontNames: Record<string, string> = Object.create(null);
  const fontIds = new Set<string>();
  for (const item of textContent.items) {
    if ('fontName' in item && typeof item.fontName === 'string' && item.fontName.length > 0) {
      fontIds.add(item.fontName);
    }
  }
  if (fontIds.size === 0 || isCancelled?.()) {
    return fontNames;
  }

  const commonObjs = page.commonObjs;
  if (!commonObjs || typeof commonObjs.has !== 'function' || typeof commonObjs.get !== 'function') {
    return fontNames;
  }

  let missingAny = false;
  for (const id of fontIds) {
    if (!commonObjs.has(id)) {
      missingAny = true;
      break;
    }
  }

  if (missingAny && typeof page.getOperatorList === 'function') {
    try {
      await page.getOperatorList();
    } catch {
      // Ignore operator list errors (e.g. page cleaned/destroyed); return whatever is available
    }
    if (isCancelled?.()) {
      return fontNames;
    }
  }

  for (const id of fontIds) {
    if (!commonObjs.has(id)) continue;
    try {
      const fontObj = commonObjs.get(id) as { name?: unknown } | null | undefined;
      if (fontObj && typeof fontObj.name === 'string' && fontObj.name.length > 0) {
        fontNames[id] = fontObj.name;
      }
    } catch {
      // Ignore unresolved commonObjs font entries
    }
  }

  return fontNames;
}

/**
 * Extract normalized span bounding boxes (in unscaled `scale = 1` top-left CSS px)
 * from PDF.js `TextContent` using `baseViewport.transform`.
 */
export function extractPageTextData(
  pageNum: number,
  textContent: TextContent,
  baseViewport: PageViewport,
  fontNames?: Readonly<Record<string, string>>,
): PdfPageTextData {
  const spans: PdfTextSpan[] = [];
  const userUnit = baseViewport.userUnit ?? 1;

  for (const item of textContent.items) {
    if (!('str' in item) || typeof item.str !== 'string' || item.str.length === 0) {
      continue;
    }
    const textItem: TextItem = item;
    if (!Array.isArray(textItem.transform) || textItem.transform.length < 6) {
      continue;
    }

    const t = multiplyTransform(baseViewport.transform, textItem.transform);
    const normX = Math.hypot(t[0], t[1]);
    const ux = normX > 1e-6 ? t[0] / normX : 1;
    const uy = normX > 1e-6 ? t[1] / normX : 0;

    const normY = Math.hypot(t[2], t[3]);
    const vx = normY > 1e-6 ? t[2] / normY : 0;
    const vy = normY > 1e-6 ? t[3] / normY : -1;

    const fontH = normY > 0.5 ? normY : textItem.height > 0 ? textItem.height : 10;
    const adv = Math.max(0, textItem.width) * userUnit;

    // In Y-down viewport space, +Y_pdf maps to (vx, vy) pointing visually upward.
    const asc = 0.85 * fontH;
    const desc = 0.2 * fontH;
    const bx = t[4];
    const by = t[5];

    const x0 = bx + vx * asc;
    const y0 = by + vy * asc;
    const x1 = bx + ux * adv + vx * asc;
    const y1 = by + uy * adv + vy * asc;
    const x2 = bx - vx * desc;
    const y2 = by - vy * desc;
    const x3 = bx + ux * adv - vx * desc;
    const y3 = by + uy * adv - vy * desc;

    const minX = Math.min(x0, x1, x2, x3);
    const maxX = Math.max(x0, x1, x2, x3);
    const minY = Math.min(y0, y1, y2, y3);
    const maxY = Math.max(y0, y1, y2, y3);

    const rawFontId = textItem.fontName || undefined;
    const resolvedName = rawFontId ? fontNames?.[rawFontId] : undefined;
    const fontName =
      rawFontId && resolvedName && resolvedName !== rawFontId
        ? `${rawFontId}:${resolvedName}`
        : (rawFontId ?? resolvedName);
    const fontFamily =
      (rawFontId ? textContent.styles?.[rawFontId]?.fontFamily : undefined) || undefined;

    spans.push({
      str: textItem.str,
      left: minX,
      top: minY,
      width: maxX - minX,
      height: maxY - minY,
      baselineX: bx,
      baselineY: by,
      dirX: ux,
      dirY: uy,
      advance: adv,
      fontName,
      fontFamily,
      hasEOL: Boolean(textItem.hasEOL),
    });
  }

  const rawRotation = Number.isFinite(baseViewport.rotation) ? baseViewport.rotation : 0;
  const rotation = ((((rawRotation % 360) + 360) % 360) as 0 | 90 | 180 | 270);

  return {
    pageNum,
    viewportWidth: baseViewport.width,
    viewportHeight: baseViewport.height,
    rotation,
    spans,
  };
}
