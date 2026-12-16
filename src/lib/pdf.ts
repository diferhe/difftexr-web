import {
  GlobalWorkerOptions,
  RenderingCancelledException,
  getDocument,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PageViewport,
  type RenderTask,
} from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
export { extractPdfPageMediaBoxes } from './pdf-boxes';

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type { PDFDocumentProxy, PageViewport };

const MAX_CANVAS_PIXELS = 4_000_000;

export interface PdfLoadHandle {
  promise: Promise<PDFDocumentProxy>;
  cancel: () => Promise<void>;
}

export interface RenderedPageResult {
  width: number;
  height: number;
  cancelled: boolean;
  baseViewport: PageViewport | null;
}

export interface PdfRenderHandle {
  promise: Promise<RenderedPageResult>;
  cancel: () => void;
}

/**
 * Load a PDF document from raw bytes with an explicit cancellable handle.
 * Copies the input buffer so PDF.js worker transfer never detaches the caller's Uint8Array.
 */
export function loadPdfDocument(data: Uint8Array): PdfLoadHandle {
  const copy = data.slice();
  const loadingTask: PDFDocumentLoadingTask = getDocument({ data: copy });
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
): Promise<PageViewport> {
  const page = await doc.getPage(pageNum);
  try {
    return page.getViewport({ scale: 1 });
  } finally {
    page.cleanup();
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
 * Render a single PDF page onto a canvas with HiDPI scaling (clamped to <= 4M pixels)
 * and cooperative cancellation.
 */
export function renderPdfPage(
  doc: PDFDocumentProxy,
  pageNum: number,
  canvas: HTMLCanvasElement,
  scale: number,
): PdfRenderHandle {
  let cancelled = false;
  let activeTask: RenderTask | null = null;

  const cancel = () => {
    cancelled = true;
    if (activeTask) {
      try {
        activeTask.cancel();
      } catch {
        // Ignore cancellation errors if render already finished
      }
      activeTask = null;
    }
  };

  const promise = (async (): Promise<RenderedPageResult> => {
    const page = await doc.getPage(pageNum);
    const scratch = document.createElement('canvas');
    try {
      if (cancelled) {
        return { width: 0, height: 0, cancelled: true, baseViewport: null };
      }

      const baseViewport = page.getViewport({ scale: 1 });
      const rawDpr = Math.min(window.devicePixelRatio || 1, 3);
      const viewport = page.getViewport({ scale });
      const cssArea = Math.max(1, viewport.width * viewport.height);
      const maxDprForBudget = Math.sqrt(MAX_CANVAS_PIXELS / cssArea);
      const dpr = Math.min(rawDpr, maxDprForBudget);

      const pixelWidth = Math.max(1, Math.floor(viewport.width * dpr));
      const pixelHeight = Math.max(1, Math.floor(viewport.height * dpr));

      // Double-buffer offscreen so the visible page canvas never clears or flashes mid-compile.
      scratch.width = pixelWidth;
      scratch.height = pixelHeight;

      // Check getContext('2d') before calling page.render(). pdfjs-dist v5 registers `canvas`
      // in InternalRenderTask.#canvasInUse before requesting a context, so a null context would
      // leave the canvas stuck as busy on later retries.
      if (!scratch.getContext('2d', { alpha: false })) {
        throw new Error('Unable to acquire 2D canvas context for PDF rendering');
      }

      const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;
      activeTask = page.render({
        canvas: scratch,
        viewport,
        transform,
      });

      await activeTask.promise;
      activeTask = null;

      if (cancelled) {
        return { width: 0, height: 0, cancelled: true, baseViewport: null };
      }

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
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      dstCtx.drawImage(scratch, 0, 0);

      return {
        width: viewport.width,
        height: viewport.height,
        cancelled: false,
        baseViewport,
      };
    } catch (err) {
      if (cancelled || err instanceof RenderingCancelledException) {
        return { width: 0, height: 0, cancelled: true, baseViewport: null };
      }
      if (activeTask) {
        try {
          activeTask.cancel();
        } catch {
          // Ensure PDF.js releases canvas from #canvasInUse on mid-render failures
        }
        activeTask = null;
      }
      throw err;
    } finally {
      activeTask = null;
      scratch.width = 0;
      scratch.height = 0;
      page.cleanup();
    }
  })();

  return { promise, cancel };
}
