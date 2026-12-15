import {
  GlobalWorkerOptions,
  RenderingCancelledException,
  getDocument,
  type PDFDocumentProxy,
  type RenderTask,
} from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type { PDFDocumentProxy };

export interface RenderedPageResult {
  width: number;
  height: number;
  cancelled: boolean;
}

export interface PdfRenderHandle {
  promise: Promise<RenderedPageResult>;
  cancel: () => void;
}

/**
 * Load a PDF document from raw bytes.
 * Copies the input buffer so PDF.js worker transfer never detaches the caller's Uint8Array.
 */
export async function loadPdfDocument(data: Uint8Array): Promise<PDFDocumentProxy> {
  const copy = data.slice();
  const loadingTask = getDocument({ data: copy });
  return loadingTask.promise;
}

/**
 * Measure the unscaled (scale = 1) CSS dimensions of a PDF page (default page 1).
 */
export async function getPdfPageBaseSize(
  doc: PDFDocumentProxy,
  pageNum = 1,
): Promise<{ width: number; height: number }> {
  const page = await doc.getPage(pageNum);
  try {
    const viewport = page.getViewport({ scale: 1 });
    return { width: viewport.width, height: viewport.height };
  } finally {
    page.cleanup();
  }
}

/**
 * Render a single PDF page onto a canvas with HiDPI scaling and cooperative cancellation.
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
    try {
      if (cancelled) {
        return { width: 0, height: 0, cancelled: true };
      }

      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const viewport = page.getViewport({ scale });

      const pixelWidth = Math.max(1, Math.floor(viewport.width * dpr));
      const pixelHeight = Math.max(1, Math.floor(viewport.height * dpr));

      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;

      const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;
      activeTask = page.render({
        canvas,
        viewport,
        transform,
      });

      await activeTask.promise;
      activeTask = null;

      return {
        width: viewport.width,
        height: viewport.height,
        cancelled: false,
      };
    } catch (err) {
      if (cancelled || err instanceof RenderingCancelledException) {
        return { width: 0, height: 0, cancelled: true };
      }
      throw err;
    } finally {
      activeTask = null;
      page.cleanup();
    }
  })();

  return { promise, cancel };
}
