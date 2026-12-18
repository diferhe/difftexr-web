import {
  AbortException,
  GlobalWorkerOptions,
  PDFWorker,
  RenderingCancelledException,
  TextLayer,
  getDocument,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type PageViewport,
  type RenderTask,
} from 'pdfjs-dist';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PdfPageTextData } from './types';
import {
  createPageTextExtractor,
  extractPageTextData,
  readCancellableTextContent,
  resolvePdfPageFontNames,
  type CachedPageTextContent,
  type PageTextExtractor,
  type PageTextLease,
} from './pdf-text';
export { extractPdfPageMediaBoxes } from './pdf-boxes';
export {
  createPageTextExtractor,
  extractPageTextData,
  readCancellableTextContent,
  resolvePdfPageFontNames,
  type CachedPageTextContent,
  type PageTextExtractor,
  type PageTextLease,
} from './pdf-text';

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type { PDFDocumentProxy, PDFPageProxy, PDFWorker, PageViewport };

const MAX_CANVAS_PIXELS = 4_000_000;
const MAX_SCRATCH_POOL_SIZE = 2;
const scratchCanvasPool: HTMLCanvasElement[] = [];

function acquireScratchCanvas(): HTMLCanvasElement {
  return scratchCanvasPool.pop() ?? document.createElement('canvas');
}

function releaseScratchCanvas(canvas: HTMLCanvasElement): void {
  if (scratchCanvasPool.length >= MAX_SCRATCH_POOL_SIZE) {
    canvas.width = 0;
    canvas.height = 0;
    return;
  }
  scratchCanvasPool.push(canvas);
}

/**
 * Zero backing dimensions for all pooled scratch canvases and clear the pool.
 */
export function clearPdfScratchCanvasPool(): void {
  for (const canvas of scratchCanvasPool) {
    canvas.width = 0;
    canvas.height = 0;
  }
  scratchCanvasPool.length = 0;
}

/**
 * Create a persistent PDF.js worker instance for reuse across document loads.
 */
export function createPdfWorker(): PDFWorker {
  return new PDFWorker();
}

const createTextAbortReason = (): Error =>
  new AbortException('Text extraction cancelled.') as unknown as Error;

/**
 * Create a PDF.js-backed shared page text extractor using `AbortException` for stream cancellation.
 */
export function createPdfPageTextExtractor(opts?: {
  maxConcurrent?: number;
  cleanupPage?: boolean;
  onSlotAvailable?: () => void;
}): PageTextExtractor {
  return createPageTextExtractor({
    maxConcurrent: opts?.maxConcurrent,
    cleanupPage: opts?.cleanupPage,
    createAbortReason: createTextAbortReason,
    onSlotAvailable: opts?.onSlotAvailable,
  });
}

export interface PdfLoadHandle {
  promise: Promise<PDFDocumentProxy>;
  cancel: () => Promise<void>;
}

export interface PendingTextLayerPayload {
  mainRotation: string | null;
  width: string;
  height: string;
  minFontSize: string;
  nodes: Node[];
}

export interface PendingRasterPayload {
  scratch: HTMLCanvasElement;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  baseViewport: PageViewport;
  page?: PDFPageProxy;
  takeOwnership: () => void;
}

export interface PendingTextReadyPayload {
  payload: PendingTextLayerPayload | null;
  textData: PdfPageTextData | null;
  textLayerFailed: boolean;
  baseViewport: PageViewport;
}

export interface RenderedPageResult {
  width: number;
  height: number;
  cancelled: boolean;
  baseViewport: PageViewport | null;
  textData: PdfPageTextData | null;
  textLayerFailed?: boolean;
}

export interface PdfRenderHandle {
  promise: Promise<RenderedPageResult>;
  cancel: () => void;
}

export interface RenderedPageRasterResult {
  width: number;
  height: number;
  cancelled: boolean;
  baseViewport: PageViewport | null;
}

export interface PdfRasterHandle {
  promise: Promise<RenderedPageRasterResult>;
  cancel: () => void;
}

export interface RenderedPageTextResult {
  cancelled: boolean;
  payload: PendingTextLayerPayload | null;
  textData: PdfPageTextData | null;
  textContent: TextContent | null;
  textLayerFailed: boolean;
  baseViewport: PageViewport | null;
}

export interface PdfTextHandle {
  promise: Promise<RenderedPageTextResult>;
  cancel: () => void;
}

/**
 * Load a PDF document from raw bytes with an explicit cancellable handle.
 * Copies the input buffer so PDF.js worker transfer never detaches the caller's Uint8Array.
 */
export function loadPdfDocument(data: Uint8Array, worker?: PDFWorker): PdfLoadHandle {
  const copy = data.slice();
  const loadingTask: PDFDocumentLoadingTask = getDocument({
    data: copy,
    ...(worker && !worker.destroyed ? { worker } : {}),
  });
  let destroyed = false;

  const cancel = async (): Promise<void> => {
    if (destroyed) return;
    destroyed = true;
    try {
      await loadingTask.destroy();
    } catch {
      // Ignore errors if the loading task was already settled or destroyed
    }
  };

  return {
    promise: loadingTask.promise,
    cancel,
  };
}

/**
 * Return the unscaled (scale = 1) PDF.js viewport for a page, capturing rotation and crop box.
 */
export async function getPdfPageViewport(
  doc: PDFDocumentProxy,
  pageNum = 1,
  opts?: { cleanup?: boolean },
): Promise<PageViewport> {
  const page = await doc.getPage(pageNum);
  try {
    return page.getViewport({ scale: 1 });
  } finally {
    if (opts?.cleanup !== false) {
      page.cleanup();
    }
  }
}

/**
 * Fetch a PDF page proxy along with its unscaled (`scale = 1`) viewport without cleaning up the page.
 */
export async function getPdfPageWithViewport(
  doc: PDFDocumentProxy,
  pageNum = 1,
): Promise<{ page: PDFPageProxy; viewport: PageViewport }> {
  const page = await doc.getPage(pageNum);
  try {
    const viewport = page.getViewport({ scale: 1 });
    return { page, viewport };
  } catch (err) {
    page.cleanup();
    throw err;
  }
}

/**
 * Measure the unscaled (scale = 1) CSS dimensions of a PDF page (default page 1).
 */
export async function getPdfPageBaseSize(
  doc: PDFDocumentProxy,
  pageNum = 1,
): Promise<{ width: number; height: number }> {
  const viewport = await getPdfPageViewport(doc, pageNum);
  return { width: viewport.width, height: viewport.height };
}

/**
 * Fetch a page's unscaled viewport (`scale = 1`) and extracted text span geometry.
 */
export async function getPdfPageTextData(
  doc: PDFDocumentProxy,
  pageNum: number,
): Promise<{ baseViewport: PageViewport; textData: PdfPageTextData }> {
  const page = await doc.getPage(pageNum);
  try {
    const baseViewport = page.getViewport({ scale: 1 });
    const textContent =
      (await readCancellableTextContent(page, {
        isCancelled: () => false,
        setCancelReader: () => {},
        createAbortReason: createTextAbortReason,
      })) ?? { items: [], styles: Object.create(null), lang: null };
    const fontNames = await resolvePdfPageFontNames(page, textContent);
    const textData = extractPageTextData(pageNum, textContent, baseViewport, fontNames);
    return { baseViewport, textData };
  } finally {
    page.cleanup();
  }
}

function stagingToTextLayerPayload(staging: HTMLDivElement | null): PendingTextLayerPayload | null {
  if (!staging) return null;
  return {
    mainRotation: staging.getAttribute('data-main-rotation'),
    width: staging.style.width,
    height: staging.style.height,
    minFontSize: staging.style.getPropertyValue('--min-font-size'),
    nodes: Array.from(staging.childNodes),
  };
}

interface RasterPhaseOutput {
  baseViewport: PageViewport;
  viewport: PageViewport;
  pixelWidth: number;
  pixelHeight: number;
}

async function renderPageRasterPhase(
  page: Awaited<ReturnType<PDFDocumentProxy['getPage']>>,
  scale: number,
  scratch: HTMLCanvasElement,
  isCancelled: () => boolean,
  setActiveTask: (task: RenderTask | null) => void,
  opts?: { maxDpr?: number },
): Promise<RasterPhaseOutput | null> {
  if (isCancelled()) return null;

  const baseViewport = page.getViewport({ scale: 1 });
  const rawDpr = Math.min(window.devicePixelRatio || 1, Math.max(1, opts?.maxDpr ?? 3));
  const viewport = page.getViewport({ scale });
  const cssArea = Math.max(1, viewport.width * viewport.height);
  const maxDprForBudget = Math.sqrt(MAX_CANVAS_PIXELS / cssArea);
  const dpr = Math.min(rawDpr, maxDprForBudget);

  const pixelWidth = Math.max(1, Math.floor(viewport.width * dpr));
  const pixelHeight = Math.max(1, Math.floor(viewport.height * dpr));

  const resized = scratch.width !== pixelWidth || scratch.height !== pixelHeight;
  if (resized) {
    // Double-buffer offscreen so the visible page canvas never clears or flashes mid-compile.
    scratch.width = pixelWidth;
    scratch.height = pixelHeight;
  }

  // Check getContext('2d') before calling page.render(). pdfjs-dist v5 registers `canvas`
  // in InternalRenderTask.#canvasInUse before requesting a context, so a null context would
  // leave the canvas stuck as busy on later retries.
  const ctx = scratch.getContext('2d', { alpha: false });
  if (!ctx) {
    throw new Error('Unable to acquire 2D canvas context for PDF rendering');
  }
  if (!resized) {
    // Reused pooled canvases keep previous pixels when dimensions match; clear to white first.
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, pixelWidth, pixelHeight);
    ctx.restore();
  }

  const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;
  const task = page.render({
    canvas: scratch,
    viewport,
    transform,
  });
  setActiveTask(task);
  await task.promise;
  setActiveTask(null);

  if (isCancelled()) return null;

  return { baseViewport, viewport, pixelWidth, pixelHeight };
}

interface TextPhaseOutput {
  cancelled: boolean;
  payload: PendingTextLayerPayload | null;
  textData: PdfPageTextData | null;
  textContent: TextContent | null;
  textLayerFailed: boolean;
}

async function buildTextLayerFromContent(
  textContent: TextContent,
  viewport: PageViewport,
  isCancelled: () => boolean,
  setActiveTextLayer: (layer: TextLayer | null) => void,
): Promise<{ cancelled: boolean; payload: PendingTextLayerPayload | null; textLayerFailed: boolean }> {
  let staging: HTMLDivElement | null = null;
  let localLayer: TextLayer | null = null;

  try {
    staging = document.createElement('div');
    localLayer = new TextLayer({
      textContentSource: textContent,
      container: staging,
      viewport,
    });
    setActiveTextLayer(localLayer);
    await localLayer.render();
    localLayer = null;
    setActiveTextLayer(null);

    if (isCancelled()) {
      return { cancelled: true, payload: null, textLayerFailed: false };
    }
    return {
      cancelled: false,
      payload: stagingToTextLayerPayload(staging),
      textLayerFailed: false,
    };
  } catch (err) {
    if (localLayer) {
      try {
        localLayer.cancel();
      } catch {
        // Ignore text layer cancellation errors on mid-render failures
      }
      localLayer = null;
    }
    setActiveTextLayer(null);
    if (
      isCancelled() ||
      err instanceof RenderingCancelledException ||
      err instanceof AbortException
    ) {
      return { cancelled: true, payload: null, textLayerFailed: false };
    }
    return { cancelled: false, payload: null, textLayerFailed: true };
  }
}

async function renderPageTextPhase(
  page: Awaited<ReturnType<PDFDocumentProxy['getPage']>>,
  pageNum: number,
  baseViewport: PageViewport,
  viewport: PageViewport,
  buildTextLayer: boolean,
  isCancelled: () => boolean,
  setActiveTextLayer: (layer: TextLayer | null) => void,
  setCancelReader: (cancelFn: (() => Promise<void>) | null) => void,
): Promise<TextPhaseOutput> {
  let textContent: TextContent | null = null;
  let textData: PdfPageTextData | null = null;
  let payload: PendingTextLayerPayload | null = null;
  let textLayerFailed = false;

  try {
    textContent = await readCancellableTextContent(page, {
      isCancelled,
      setCancelReader,
      createAbortReason: createTextAbortReason,
    });
    if (!textContent || isCancelled()) {
      return {
        cancelled: true,
        payload: null,
        textData: null,
        textContent: null,
        textLayerFailed: false,
      };
    }
    const fontNames = await resolvePdfPageFontNames(page, textContent, isCancelled);
    if (isCancelled()) {
      return {
        cancelled: true,
        payload: null,
        textData: null,
        textContent: null,
        textLayerFailed: false,
      };
    }
    textData = extractPageTextData(pageNum, textContent, baseViewport, fontNames);

    if (buildTextLayer) {
      const layerRes = await buildTextLayerFromContent(
        textContent,
        viewport,
        isCancelled,
        setActiveTextLayer,
      );
      if (layerRes.cancelled) {
        return {
          cancelled: true,
          payload: null,
          textData: null,
          textContent: null,
          textLayerFailed: false,
        };
      }
      if (layerRes.textLayerFailed) {
        textData = null;
        payload = null;
        textLayerFailed = true;
      } else {
        payload = layerRes.payload;
      }
    }
  } catch (textErr) {
    setActiveTextLayer(null);
    if (
      isCancelled() ||
      textErr instanceof RenderingCancelledException ||
      textErr instanceof AbortException
    ) {
      return {
        cancelled: true,
        payload: null,
        textData: null,
        textContent: null,
        textLayerFailed: false,
      };
    }
    textContent = null;
    textData = null;
    payload = null;
    textLayerFailed = true;
  }

  return {
    cancelled: isCancelled(),
    payload,
    textData,
    textContent,
    textLayerFailed,
  };
}

/**
 * Render only the bitmap raster for a PDF page onto an offscreen canvas and invoke `onRasterReady`
 * synchronously before cleanup, without waiting for text extraction or TextLayer construction.
 */
export function renderPdfPageRaster(
  doc: PDFDocumentProxy,
  pageNum: number,
  scale: number,
  onRasterReady: (raster: PendingRasterPayload) => void,
  opts?: { maxDpr?: number; cleanup?: boolean; useScratchPool?: boolean },
): PdfRasterHandle {
  let cancelled = false;
  const activeState: { task: RenderTask | null } = { task: null };

  const cancelledResult = (): RenderedPageRasterResult => ({
    width: 0,
    height: 0,
    cancelled: true,
    baseViewport: null,
  });

  const cancel = () => {
    cancelled = true;
    if (activeState.task) {
      try {
        activeState.task.cancel();
      } catch {
        // Ignore cancellation errors if render already finished
      }
      activeState.task = null;
    }
  };

  const promise = (async (): Promise<RenderedPageRasterResult> => {
    const page = await doc.getPage(pageNum);
    const scratch = opts?.useScratchPool
      ? acquireScratchCanvas()
      : document.createElement('canvas');
    let ownsScratch = true;
    let completedCleanly = false;
    const takeOwnership = () => {
      ownsScratch = false;
    };
    try {
      const raster = await renderPageRasterPhase(
        page,
        scale,
        scratch,
        () => cancelled,
        (t) => {
          activeState.task = t;
        },
        { maxDpr: opts?.maxDpr },
      );
      if (!raster) {
        return cancelledResult();
      }

      onRasterReady({
        scratch,
        width: raster.viewport.width,
        height: raster.viewport.height,
        pixelWidth: raster.pixelWidth,
        pixelHeight: raster.pixelHeight,
        baseViewport: raster.baseViewport,
        page,
        takeOwnership,
      });

      if (cancelled) {
        return cancelledResult();
      }

      completedCleanly = true;

      return {
        width: raster.viewport.width,
        height: raster.viewport.height,
        cancelled: false,
        baseViewport: raster.baseViewport,
      };
    } catch (err) {
      if (
        cancelled ||
        err instanceof RenderingCancelledException ||
        err instanceof AbortException
      ) {
        return cancelledResult();
      }
      if (activeState.task) {
        try {
          activeState.task.cancel();
        } catch {
          // Ensure PDF.js releases canvas from #canvasInUse on mid-render failures
        }
        activeState.task = null;
      }
      throw err;
    } finally {
      activeState.task = null;
      if (ownsScratch) {
        if (opts?.useScratchPool && completedCleanly && !cancelled) {
          releaseScratchCanvas(scratch);
        } else {
          scratch.width = 0;
          scratch.height = 0;
        }
      }
      if (opts?.cleanup !== false) {
        page.cleanup();
      }
    }
  })();

  return { promise, cancel };
}

function isPageTextLease(
  source: CachedPageTextContent | PageTextLease | null | undefined,
): source is PageTextLease {
  return Boolean(
    source &&
      typeof source === 'object' &&
      'promise' in source &&
      'cancel' in source &&
      typeof source.cancel === 'function',
  );
}

/**
 * Extract page text geometry and build an off-DOM PDF.js `TextLayer` payload for a single page,
 * decoupled from canvas rasterization so slow text pages cannot block rasterizing other pages.
 */
export function renderPdfPageText(
  doc: PDFDocumentProxy,
  pageNum: number,
  scale: number,
  buildTextLayer = true,
  source?: CachedPageTextContent | PageTextLease | null,
): PdfTextHandle {
  let cancelled = false;
  const sourceLease = isPageTextLease(source) ? source : null;
  const activeState: {
    textLayer: TextLayer | null;
    cancelReader: (() => Promise<void>) | null;
  } = {
    textLayer: null,
    cancelReader: null,
  };

  const cancelledResult = (): RenderedPageTextResult => ({
    cancelled: true,
    payload: null,
    textData: null,
    textContent: null,
    textLayerFailed: false,
    baseViewport: null,
  });

  const cancel = () => {
    cancelled = true;
    if (sourceLease) {
      sourceLease.cancel();
    }
    if (activeState.cancelReader) {
      const fn = activeState.cancelReader;
      activeState.cancelReader = null;
      void fn();
    }
    if (activeState.textLayer) {
      try {
        activeState.textLayer.cancel();
      } catch {
        // Ignore cancellation errors if text layer render already finished
      }
      activeState.textLayer = null;
    }
  };

  const promise = (async (): Promise<RenderedPageTextResult> => {
    if (source) {
      try {
        const extracted = sourceLease ? await sourceLease.promise : (source as CachedPageTextContent);
        if (cancelled || !extracted) {
          return cancelledResult();
        }
        const viewport = extracted.baseViewport.clone({ scale });
        let payload: PendingTextLayerPayload | null = null;
        let textLayerFailed = false;
        let textData: PdfPageTextData | null = extracted.textData;
        if (buildTextLayer) {
          const layerRes = await buildTextLayerFromContent(
            extracted.textContent,
            viewport,
            () => cancelled,
            (layer) => {
              activeState.textLayer = layer;
            },
          );
          if (layerRes.cancelled) {
            return cancelledResult();
          }
          payload = layerRes.payload;
          textLayerFailed = layerRes.textLayerFailed;
          if (textLayerFailed) {
            textData = null;
          }
        }
        return {
          cancelled: false,
          payload,
          textData,
          textContent: extracted.textContent,
          textLayerFailed,
          baseViewport: extracted.baseViewport,
        };
      } catch (err) {
        if (
          cancelled ||
          err instanceof RenderingCancelledException ||
          err instanceof AbortException
        ) {
          return cancelledResult();
        }
        throw err;
      } finally {
        activeState.textLayer = null;
      }
    }

    const page = await doc.getPage(pageNum);
    try {
      if (cancelled) {
        return cancelledResult();
      }

      const baseViewport = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale });
      const textPhase = await renderPageTextPhase(
        page,
        pageNum,
        baseViewport,
        viewport,
        buildTextLayer,
        () => cancelled,
        (layer) => {
          activeState.textLayer = layer;
        },
        (fn) => {
          activeState.cancelReader = fn;
          if (fn && cancelled) {
            void fn();
          }
        },
      );
      if (textPhase.cancelled) {
        return cancelledResult();
      }

      return {
        cancelled: false,
        payload: textPhase.payload,
        textData: textPhase.textData,
        textContent: textPhase.textContent,
        textLayerFailed: textPhase.textLayerFailed,
        baseViewport,
      };
    } catch (err) {
      if (
        cancelled ||
        err instanceof RenderingCancelledException ||
        err instanceof AbortException
      ) {
        return cancelledResult();
      }
      throw err;
    } finally {
      activeState.cancelReader = null;
      activeState.textLayer = null;
      page.cleanup();
    }
  })();

  return { promise, cancel };
}

/**
 * Render a single PDF page onto a canvas with HiDPI scaling (clamped to <= 4M pixels),
 * optionally build and populate a selectable PDF.js `TextLayer`, and support cooperative cancellation.
 */
export function renderPdfPage(
  doc: PDFDocumentProxy,
  pageNum: number,
  canvas: HTMLCanvasElement,
  scale: number,
  textLayerEl?: HTMLDivElement | null,
  opts?: {
    onRasterReady?: (raster: PendingRasterPayload) => void;
    onTextReady?: (text: PendingTextReadyPayload) => void;
    onCommitTextLayer?: (payload: PendingTextLayerPayload | null) => void;
  },
): PdfRenderHandle {
  let cancelled = false;
  const activeState: {
    task: RenderTask | null;
    textLayer: TextLayer | null;
    cancelReader: (() => Promise<void>) | null;
  } = {
    task: null,
    textLayer: null,
    cancelReader: null,
  };

  const cancelledResult = (): RenderedPageResult => ({
    width: 0,
    height: 0,
    cancelled: true,
    baseViewport: null,
    textData: null,
    textLayerFailed: false,
  });

  const cancel = () => {
    cancelled = true;
    if (activeState.task) {
      try {
        activeState.task.cancel();
      } catch {
        // Ignore cancellation errors if render already finished
      }
      activeState.task = null;
    }
    if (activeState.cancelReader) {
      const fn = activeState.cancelReader;
      activeState.cancelReader = null;
      void fn();
    }
    if (activeState.textLayer) {
      try {
        activeState.textLayer.cancel();
      } catch {
        // Ignore cancellation errors if text layer render already finished
      }
      activeState.textLayer = null;
    }
  };

  const promise = (async (): Promise<RenderedPageResult> => {
    const page = await doc.getPage(pageNum);
    const scratch = document.createElement('canvas');
    let ownsScratch = true;
    const takeOwnership = () => {
      ownsScratch = false;
    };
    try {
      const raster = await renderPageRasterPhase(
        page,
        scale,
        scratch,
        () => cancelled,
        (t) => {
          activeState.task = t;
        },
      );
      if (!raster) {
        return cancelledResult();
      }

      const { baseViewport, viewport, pixelWidth, pixelHeight } = raster;

      // Phase 1: publish raster bitmap immediately before potentially slow text extraction / TextLayer build.
      if (opts?.onRasterReady) {
        opts.onRasterReady({
          scratch,
          width: viewport.width,
          height: viewport.height,
          pixelWidth,
          pixelHeight,
          baseViewport,
          takeOwnership,
        });
      } else {
        const dstCtx = canvas.getContext('2d', { alpha: false });
        if (!dstCtx) {
          throw new Error('Unable to acquire target 2D canvas context for PDF display');
        }
        if (canvas.width !== pixelWidth) {
          canvas.width = pixelWidth;
        }
        if (canvas.height !== pixelHeight) {
          canvas.height = pixelHeight;
        }
        dstCtx.drawImage(scratch, 0, 0);
      }

      if (cancelled) {
        return cancelledResult();
      }

      // Phase 2: extract selectable text geometry and build TextLayer nodes independently.
      const buildTextLayer = Boolean(textLayerEl || opts?.onTextReady || opts?.onCommitTextLayer);
      const textPhase = await renderPageTextPhase(
        page,
        pageNum,
        baseViewport,
        viewport,
        buildTextLayer,
        () => cancelled,
        (layer) => {
          activeState.textLayer = layer;
        },
        (fn) => {
          activeState.cancelReader = fn;
          if (fn && cancelled) {
            void fn();
          }
        },
      );
      if (textPhase.cancelled) {
        return cancelledResult();
      }

      const { payload, textData, textLayerFailed } = textPhase;

      if (opts?.onTextReady) {
        opts.onTextReady({
          payload,
          textData,
          textLayerFailed,
          baseViewport,
        });
      } else if (opts?.onCommitTextLayer) {
        opts.onCommitTextLayer(payload);
      } else if (textLayerEl) {
        if (payload) {
          if (payload.mainRotation !== null) {
            textLayerEl.setAttribute('data-main-rotation', payload.mainRotation);
          } else {
            textLayerEl.removeAttribute('data-main-rotation');
          }
          textLayerEl.style.width = payload.width;
          textLayerEl.style.height = payload.height;
          if (payload.minFontSize) {
            textLayerEl.style.setProperty('--min-font-size', payload.minFontSize);
          } else {
            textLayerEl.style.removeProperty('--min-font-size');
          }
          textLayerEl.replaceChildren(...payload.nodes);
        } else {
          textLayerEl.removeAttribute('data-main-rotation');
          textLayerEl.style.width = '';
          textLayerEl.style.height = '';
          textLayerEl.style.removeProperty('--min-font-size');
          textLayerEl.replaceChildren();
        }
      }

      return {
        width: viewport.width,
        height: viewport.height,
        cancelled: false,
        baseViewport,
        textData,
        textLayerFailed,
      };
    } catch (err) {
      if (
        cancelled ||
        err instanceof RenderingCancelledException ||
        err instanceof AbortException
      ) {
        return cancelledResult();
      }
      if (activeState.task) {
        try {
          activeState.task.cancel();
        } catch {
          // Ensure PDF.js releases canvas from #canvasInUse on mid-render failures
        }
        activeState.task = null;
      }
      throw err;
    } finally {
      activeState.task = null;
      activeState.cancelReader = null;
      activeState.textLayer = null;
      if (ownsScratch) {
        scratch.width = 0;
        scratch.height = 0;
      }
      page.cleanup();
    }
  })();

  return { promise, cancel };
}
