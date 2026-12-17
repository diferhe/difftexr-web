import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from 'pdfjs-dist';
import type { TextContent, TextItem } from 'pdfjs-dist/types/src/display/api';
import type { PdfPageTextData, PdfTextSpan } from './types';

export interface CachedPageTextContent {
  textContent: TextContent;
  baseViewport: PageViewport;
  textData: PdfPageTextData;
}

export interface CancellableTextReadController {
  isCancelled: () => boolean;
  setCancelReader: (cancelFn: (() => Promise<void>) | null) => void;
  createAbortReason?: () => Error;
  destroySignal?: AbortSignal;
}

export type TextStreamPage = Pick<PDFPageProxy, 'getTextContent'> & {
  streamTextContent?: PDFPageProxy['streamTextContent'];
};

export type TextExtractablePage = Pick<PDFPageProxy, 'getViewport' | 'getTextContent'> & {
  streamTextContent?: PDFPageProxy['streamTextContent'];
  commonObjs?: PDFPageProxy['commonObjs'];
  getOperatorList?: PDFPageProxy['getOperatorList'];
  cleanup?: PDFPageProxy['cleanup'];
};

export type TextExtractableDocument = Pick<PDFDocumentProxy, 'getPage'> | {
  getPage(pageNumber: number): Promise<TextExtractablePage>;
};

export interface PageTextLease {
  promise: Promise<CachedPageTextContent | null>;
  cancel: () => void;
}

export interface PageTextExtractorOptions {
  maxConcurrent?: number;
  createAbortReason?: () => Error;
  onSlotAvailable?: () => void;
}

export interface PageTextExtractor {
  getCached: (doc: object, pageNum: number) => CachedPageTextContent | null;
  hasCached: (doc: object, pageNum: number) => boolean;
  isPageActive: (doc: object, pageNum: number) => boolean;
  isPageSettling: (doc: object, pageNum: number) => boolean;
  getOccupiedSlots: () => number;
  acquire: (
    doc: TextExtractableDocument & object,
    pageNum: number,
    opts?: { priority?: 'high' | 'normal' },
  ) => PageTextLease;
  disposeDocument: (doc: object) => void;
  releaseDestroyedDocument: (doc: object) => void;
  disposeAll: () => void;
}

function createDefaultAbortReason(): Error {
  const err = new Error('Text extraction cancelled.');
  err.name = 'AbortException';
  return err;
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'AbortException' || name === 'RenderingCancelledException';
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onLateResolve?: (value: T) => void,
): Promise<T | null> {
  if (signal?.aborted) {
    promise.then(
      (val) => {
        onLateResolve?.(val);
      },
      () => {},
    );
    return Promise.resolve(null);
  }
  if (!signal) {
    return promise;
  }
  return new Promise<T | null>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) {
          onLateResolve?.(val);
          return;
        }
        settled = true;
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) {
          return;
        }
        settled = true;
        reject(err);
      },
    );
  });
}

/**
 * Stream text content for a PDF page with real PDF.js worker cancellation (`AbortException`
 * reason) and acknowledgement waiting before releasing the stream reader lock.
 */
export async function readCancellableTextContent(
  page: TextStreamPage,
  controller: CancellableTextReadController,
): Promise<TextContent | null> {
  if (controller.isCancelled()) {
    return null;
  }

  if (typeof page.streamTextContent !== 'function') {
    const textContent = await page.getTextContent();
    return controller.isCancelled() ? null : textContent;
  }

  const stream = page.streamTextContent();
  const reader = stream.getReader();
  let cancelAckPromise: Promise<void> | null = null;
  let streamClosed = false;

  const cancelReader = (): Promise<void> => {
    if (!cancelAckPromise) {
      let rawCancel: Promise<unknown>;
      try {
        const reason = controller.createAbortReason?.() ?? createDefaultAbortReason();
        rawCancel = Promise.resolve(reader.cancel(reason));
      } catch (err) {
        rawCancel = Promise.reject(err);
      }
      let safetyTimer: ReturnType<typeof setTimeout> | null = null;
      const raceParticipants: Array<Promise<void>> = [
        rawCancel.then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          safetyTimer = setTimeout(resolve, 2500);
        }),
      ];
      const destroySignalRef = controller.destroySignal;
      let onDestroyAbort: (() => void) | null = null;
      if (destroySignalRef) {
        if (destroySignalRef.aborted) {
          raceParticipants.push(Promise.resolve());
        } else {
          raceParticipants.push(
            new Promise<void>((resolve) => {
              onDestroyAbort = () => resolve();
              destroySignalRef.addEventListener('abort', onDestroyAbort, { once: true });
            }),
          );
        }
      }
      cancelAckPromise = Promise.race(raceParticipants).finally(() => {
        if (safetyTimer !== null) {
          clearTimeout(safetyTimer);
          safetyTimer = null;
        }
        if (destroySignalRef && onDestroyAbort) {
          destroySignalRef.removeEventListener('abort', onDestroyAbort);
          onDestroyAbort = null;
        }
      });
    }
    return cancelAckPromise;
  };

  controller.setCancelReader(cancelReader);
  if (controller.isCancelled()) {
    try {
      await cancelReader();
    } finally {
      controller.setCancelReader(null);
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release errors when cancelled or closed
      }
    }
    return null;
  }

  const textContent: TextContent = {
    items: [],
    styles: Object.create(null),
    lang: null,
  };

  try {
    while (!controller.isCancelled()) {
      const { done, value } = await reader.read();
      if (controller.isCancelled()) {
        return null;
      }
      if (done) {
        streamClosed = true;
        break;
      }
      if (value && typeof value === 'object') {
        const chunk = value as Partial<TextContent>;
        if (textContent.lang == null && chunk.lang !== undefined) {
          textContent.lang = chunk.lang;
        }
        if (chunk.styles) {
          Object.assign(textContent.styles, chunk.styles);
        }
        if (Array.isArray(chunk.items) && chunk.items.length > 0) {
          textContent.items.push(...chunk.items);
        }
      }
    }
    return controller.isCancelled() ? null : textContent;
  } finally {
    controller.setCancelReader(null);
    if (cancelAckPromise) {
      await cancelAckPromise;
    } else if (!streamClosed && controller.isCancelled()) {
      await cancelReader();
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release errors when cancelled or closed
    }
  }
}

/**
 * Create a bounded, deduplicated, zoom-independent page text extractor shared between
 * TextLayer rendering and SyncTeX geometry queries.
 */
export function createPageTextExtractor(opts?: PageTextExtractorOptions): PageTextExtractor {
  const maxConcurrent = Math.max(1, opts?.maxConcurrent ?? 2);
  const docIds = new WeakMap<object, number>();
  const caches = new Map<number, Map<number, CachedPageTextContent>>();
  const disposedDocs = new WeakSet<object>();
  let disposedAll = false;
  let nextDocId = 1;
  let nextSeq = 1;

  interface Consumer {
    cancelled: boolean;
    priority: 'high' | 'normal';
    seq: number;
    resolve: (val: CachedPageTextContent | null) => void;
    reject: (err: unknown) => void;
  }

  interface TextJob {
    key: string;
    seq: number;
    doc: TextExtractableDocument & object;
    docId: number;
    pageNum: number;
    status: 'queued' | 'active' | 'settling' | 'done';
    cancelled: boolean;
    cancelReader: (() => Promise<void>) | null;
    consumers: Set<Consumer>;
    abort: () => void;
  }

  const activeJobs = new Map<string, TextJob>();
  const queuedJobs = new Map<string, TextJob>();
  const settlingJobs = new Map<string, Set<TextJob>>();
  const retireControllers = new Map<number, AbortController>();
  const destroyControllers = new Map<number, AbortController>();
  let totalSettlingCount = 0;

  const lookupDocId = (doc: object): number | null => docIds.get(doc) ?? null;

  const ensureDocId = (doc: object): number => {
    const existing = docIds.get(doc);
    if (existing !== undefined) return existing;
    const assigned = nextDocId++;
    docIds.set(doc, assigned);
    return assigned;
  };

  const getOrCreateController = (
    map: Map<number, AbortController>,
    docId: number,
  ): AbortController => {
    let ctrl = map.get(docId);
    if (!ctrl) {
      ctrl = new AbortController();
      map.set(docId, ctrl);
    }
    return ctrl;
  };

  const hasRemainingJobsForDoc = (docId: number): boolean => {
    for (const job of queuedJobs.values()) {
      if (job.docId === docId) return true;
    }
    for (const job of activeJobs.values()) {
      if (job.docId === docId) return true;
    }
    for (const bucket of settlingJobs.values()) {
      for (const job of bucket) {
        if (job.docId === docId) return true;
      }
    }
    return false;
  };

  const cleanupControllersIfIdle = (docId: number): void => {
    if (!hasRemainingJobsForDoc(docId)) {
      retireControllers.delete(docId);
      destroyControllers.delete(docId);
    }
  };

  const getJobPriority = (job: TextJob): 'high' | 'normal' => {
    for (const consumer of job.consumers) {
      if (!consumer.cancelled && consumer.priority === 'high') {
        return 'high';
      }
    }
    return 'normal';
  };

  const getJobOrderSeq = (job: TextJob, prio: 'high' | 'normal'): number => {
    if (prio !== 'high') return job.seq;
    let minHighSeq = Number.POSITIVE_INFINITY;
    for (const consumer of job.consumers) {
      if (!consumer.cancelled && consumer.priority === 'high' && consumer.seq < minHighSeq) {
        minHighSeq = consumer.seq;
      }
    }
    return Number.isFinite(minHighSeq) ? minHighSeq : job.seq;
  };

  const getCached = (doc: object, pageNum: number): CachedPageTextContent | null => {
    if (disposedAll || disposedDocs.has(doc)) return null;
    const docId = lookupDocId(doc);
    if (docId === null) return null;
    return caches.get(docId)?.get(pageNum) ?? null;
  };

  const hasCached = (doc: object, pageNum: number): boolean => getCached(doc, pageNum) !== null;

  const isPageActive = (doc: object, pageNum: number): boolean => {
    if (disposedAll || disposedDocs.has(doc)) return false;
    const docId = lookupDocId(doc);
    if (docId === null) return false;
    return activeJobs.has(`${docId}:${pageNum}`);
  };

  const isPageSettling = (doc: object, pageNum: number): boolean => {
    const docId = lookupDocId(doc);
    if (docId === null) return false;
    return settlingJobs.has(`${docId}:${pageNum}`);
  };

  const getOccupiedSlots = (): number => activeJobs.size + totalSettlingCount;

  const moveActiveToSettling = (job: TextJob): void => {
    if (job.status !== 'active') return;
    activeJobs.delete(job.key);
    job.status = 'settling';
    let bucket = settlingJobs.get(job.key);
    if (!bucket) {
      bucket = new Set<TextJob>();
      settlingJobs.set(job.key, bucket);
    }
    if (!bucket.has(job)) {
      bucket.add(job);
      totalSettlingCount += 1;
    }
  };

  const removeSettling = (job: TextJob): void => {
    const bucket = settlingJobs.get(job.key);
    if (!bucket) return;
    if (bucket.delete(job)) {
      totalSettlingCount = Math.max(0, totalSettlingCount - 1);
    }
    if (bucket.size === 0) {
      settlingJobs.delete(job.key);
    }
  };

  const startJob = (job: TextJob): void => {
    job.status = 'active';
    activeJobs.set(job.key, job);

    void (async () => {
      let page: TextExtractablePage | null = null;
      let result: CachedPageTextContent | null = null;
      let caughtError: unknown = null;

      const retireCtrl = getOrCreateController(retireControllers, job.docId);
      const destroyCtrl = getOrCreateController(destroyControllers, job.docId);
      const isJobAborted = (): boolean =>
        job.cancelled || disposedAll || disposedDocs.has(job.doc) || retireCtrl.signal.aborted;

      try {
        if (isJobAborted()) {
          return;
        }
        page = await raceWithSignal(
          job.doc.getPage(job.pageNum),
          retireCtrl.signal,
          (latePage) => {
            if (latePage && typeof latePage.cleanup === 'function') {
              try {
                latePage.cleanup();
              } catch {
                // Ignore late cleanup errors on retired document
              }
            }
          },
        );
        if (!page || isJobAborted()) {
          return;
        }
        const baseViewport = page.getViewport({ scale: 1 });
        const textContent = await readCancellableTextContent(page, {
          isCancelled: isJobAborted,
          setCancelReader: (fn) => {
            job.cancelReader = fn;
            if (fn && job.cancelled) {
              void fn();
            }
          },
          createAbortReason: opts?.createAbortReason,
          destroySignal: destroyCtrl.signal,
        });
        if (!textContent || isJobAborted()) {
          return;
        }
        const fontNames = await resolvePdfPageFontNames(
          page,
          textContent,
          isJobAborted,
          retireCtrl.signal,
        );
        if (isJobAborted()) {
          return;
        }
        const textData = extractPageTextData(job.pageNum, textContent, baseViewport, fontNames);
        result = { textContent, baseViewport, textData };
      } catch (err) {
        caughtError = err;
      } finally {
        job.cancelReader = null;
        if (page && typeof page.cleanup === 'function') {
          try {
            page.cleanup();
          } catch {
            // Ignore cleanup errors on already destroyed pages
          }
        }
        if (activeJobs.get(job.key) === job) {
          activeJobs.delete(job.key);
        }
        removeSettling(job);
        job.status = 'done';
        if (disposedDocs.has(job.doc)) {
          cleanupControllersIfIdle(job.docId);
        }

        const wasCancelled =
          job.cancelled ||
          disposedAll ||
          disposedDocs.has(job.doc) ||
          isAbortLikeError(caughtError);
        const liveConsumers = Array.from(job.consumers);
        job.consumers.clear();

        if (!wasCancelled && result && !disposedAll && !disposedDocs.has(job.doc)) {
          let docCache = caches.get(job.docId);
          if (!docCache) {
            docCache = new Map<number, CachedPageTextContent>();
            caches.set(job.docId, docCache);
          }
          docCache.set(job.pageNum, result);
          for (const consumer of liveConsumers) {
            consumer.resolve(result);
          }
        } else if (!wasCancelled && caughtError !== null) {
          for (const consumer of liveConsumers) {
            consumer.reject(caughtError);
          }
        } else {
          for (const consumer of liveConsumers) {
            consumer.resolve(null);
          }
        }

        if (!disposedAll) {
          pump();
          opts?.onSlotAvailable?.();
        }
      }
    })();
  };

  const pump = (): void => {
    if (disposedAll) return;
    while (getOccupiedSlots() < maxConcurrent && queuedJobs.size > 0) {
      let bestJob: TextJob | null = null;
      let bestPrio: 'high' | 'normal' = 'normal';
      let bestSeq = Number.POSITIVE_INFINITY;
      for (const job of queuedJobs.values()) {
        if (disposedDocs.has(job.doc)) continue;
        if (activeJobs.has(job.key) || settlingJobs.has(job.key)) continue;
        const jobPrio = getJobPriority(job);
        const jobSeq = getJobOrderSeq(job, jobPrio);
        if (
          !bestJob ||
          (jobPrio === 'high' && bestPrio !== 'high') ||
          (jobPrio === bestPrio && jobSeq < bestSeq)
        ) {
          bestJob = job;
          bestPrio = jobPrio;
          bestSeq = jobSeq;
        }
      }
      if (!bestJob) {
        break;
      }
      queuedJobs.delete(bestJob.key);
      startJob(bestJob);
    }
  };

  const attachLease = (job: TextJob, priority: 'high' | 'normal'): PageTextLease => {
    let consumerRef: Consumer | null = null;
    const consumerSeq = nextSeq++;
    const promise = new Promise<CachedPageTextContent | null>((resolve, reject) => {
      consumerRef = { cancelled: false, priority, seq: consumerSeq, resolve, reject };
      job.consumers.add(consumerRef);
    });

    const cancel = () => {
      const consumer = consumerRef;
      if (!consumer || consumer.cancelled) return;
      consumer.cancelled = true;
      job.consumers.delete(consumer);
      consumer.resolve(null);
      if (job.consumers.size === 0) {
        if (job.status === 'queued') {
          if (queuedJobs.get(job.key) === job) {
            queuedJobs.delete(job.key);
          }
          job.status = 'done';
        } else if (job.status === 'active') {
          moveActiveToSettling(job);
          job.abort();
          pump();
        }
      }
    };

    return { promise, cancel };
  };

  const acquire = (
    doc: TextExtractableDocument & object,
    pageNum: number,
    acquireOpts?: { priority?: 'high' | 'normal' },
  ): PageTextLease => {
    if (disposedAll || disposedDocs.has(doc)) {
      return { promise: Promise.resolve(null), cancel: () => {} };
    }
    const cached = getCached(doc, pageNum);
    if (cached) {
      return { promise: Promise.resolve(cached), cancel: () => {} };
    }

    const docId = ensureDocId(doc);
    const key = `${docId}:${pageNum}`;
    const priority = acquireOpts?.priority === 'high' ? 'high' : 'normal';

    const existingActive = activeJobs.get(key);
    if (existingActive) {
      return attachLease(existingActive, priority);
    }

    const existingQueued = queuedJobs.get(key);
    if (existingQueued) {
      const lease = attachLease(existingQueued, priority);
      pump();
      return lease;
    }

    const job: TextJob = {
      key,
      seq: nextSeq++,
      doc,
      docId,
      pageNum,
      status: 'queued',
      cancelled: false,
      cancelReader: null,
      consumers: new Set<Consumer>(),
      abort: () => {
        job.cancelled = true;
        if (job.cancelReader) {
          void job.cancelReader();
        }
      },
    };
    queuedJobs.set(key, job);
    const lease = attachLease(job, priority);
    pump();
    return lease;
  };

  const disposeDocument = (doc: object): void => {
    disposedDocs.add(doc);
    const docId = lookupDocId(doc);
    if (docId !== null) {
      caches.delete(docId);
    }
    for (const [key, job] of Array.from(queuedJobs.entries())) {
      if (job.doc !== doc) continue;
      queuedJobs.delete(key);
      job.status = 'done';
      job.cancelled = true;
      for (const consumer of job.consumers) {
        consumer.cancelled = true;
        consumer.resolve(null);
      }
      job.consumers.clear();
    }
    for (const job of Array.from(activeJobs.values())) {
      if (job.doc !== doc) continue;
      moveActiveToSettling(job);
      for (const consumer of job.consumers) {
        consumer.cancelled = true;
        consumer.resolve(null);
      }
      job.consumers.clear();
      job.abort();
    }
    if (docId !== null) {
      retireControllers.get(docId)?.abort();
      cleanupControllersIfIdle(docId);
    }
  };

  const releaseDestroyedDocument = (doc: object): void => {
    disposeDocument(doc);
    const docId = lookupDocId(doc);
    if (docId !== null) {
      destroyControllers.get(docId)?.abort();
      cleanupControllersIfIdle(docId);
    }
  };

  const disposeAll = (): void => {
    disposedAll = true;
    caches.clear();
    for (const job of Array.from(queuedJobs.values())) {
      disposedDocs.add(job.doc);
      job.status = 'done';
      job.cancelled = true;
      for (const consumer of job.consumers) {
        consumer.cancelled = true;
        consumer.resolve(null);
      }
      job.consumers.clear();
    }
    queuedJobs.clear();
    for (const job of Array.from(activeJobs.values())) {
      disposedDocs.add(job.doc);
      moveActiveToSettling(job);
      for (const consumer of job.consumers) {
        consumer.cancelled = true;
        consumer.resolve(null);
      }
      job.consumers.clear();
      job.abort();
    }
    for (const ctrl of retireControllers.values()) {
      ctrl.abort();
    }
    for (const ctrl of destroyControllers.values()) {
      ctrl.abort();
    }
    retireControllers.clear();
    destroyControllers.clear();
  };

  return {
    getCached,
    hasCached,
    isPageActive,
    isPageSettling,
    getOccupiedSlots,
    acquire,
    disposeDocument,
    releaseDestroyedDocument,
    disposeAll,
  };
}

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
  page: {
    commonObjs?: PDFPageProxy['commonObjs'];
    getOperatorList?: PDFPageProxy['getOperatorList'];
  },
  textContent: TextContent,
  isCancelled?: () => boolean,
  abortSignal?: AbortSignal,
): Promise<Record<string, string>> {
  const fontNames: Record<string, string> = Object.create(null);
  const fontIds = new Set<string>();
  for (const item of textContent.items) {
    if ('fontName' in item && typeof item.fontName === 'string' && item.fontName.length > 0) {
      fontIds.add(item.fontName);
    }
  }
  if (fontIds.size === 0 || isCancelled?.() || abortSignal?.aborted) {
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
    if (abortSignal?.aborted) {
      return fontNames;
    }
    try {
      await raceWithSignal(page.getOperatorList(), abortSignal);
    } catch {
      // Ignore operator list errors (e.g. page cleaned/destroyed); return whatever is available
    }
    if (isCancelled?.() || abortSignal?.aborted) {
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
