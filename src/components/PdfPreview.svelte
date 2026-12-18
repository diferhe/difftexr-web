<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import {
    clearPdfScratchCanvasPool,
    createPdfPageTextExtractor,
    createPdfWorker,
    getPdfPageViewport,
    getPdfPageWithViewport,
    loadPdfDocument,
    renderPdfPageRaster,
    renderPdfPageText,
    type PDFDocumentProxy,
    type PDFPageProxy,
    type PDFWorker,
    type PageTextLease,
    type PageViewport,
    type PdfLoadHandle,
    type PdfRasterHandle,
    type PdfTextHandle,
    type PendingRasterPayload,
    type PendingTextLayerPayload,
  } from '../lib/pdf';
  import { LIVE_SHARPEN_IDLE_MS, computeGentleScrollTarget } from '../lib/live-preview';
  import { syncTexRectToViewportRect, viewportPointToSyncTexPoint } from '../lib/synctex';
  import type {
    BusyTexStage,
    PdfInverseSyncPayload,
    PdfPageTextData,
    PdfSyncHighlight,
    SyncTexRect,
  } from '../lib/types';

  interface Props {
    pdfData: Uint8Array | null;
    pdfId?: number;
    busyTexStage: BusyTexStage;
    busyTexDetail: string;
    isCompiling: boolean;
    compileError: string | null;
    isStale?: boolean;
    visible?: boolean;
    hasSyncTex?: boolean;
    livePreview?: boolean;
    liveFollowCursor?: boolean;
    isDraftPdf?: boolean;
    isTransientLiveError?: boolean;
    liveErrorLabel?: string;
    pageMediaBoxes?: Array<[number, number, number, number] | null>;
    mediaBoxesIncomplete?: boolean;
    syncHighlight?: PdfSyncHighlight | null;
    onopenDiagnostics?: () => void;
    onretryCompile?: () => void;
    ontoggleLiveFollow?: (enabled: boolean) => void;
    onpdfLoaded?: (id: number) => void;
    oninverseSync?: (payload: PdfInverseSyncPayload) => void;
  }

  let {
    pdfData,
    pdfId = 0,
    busyTexStage,
    busyTexDetail,
    isCompiling,
    compileError,
    isStale = false,
    visible = true,
    hasSyncTex = false,
    livePreview = false,
    liveFollowCursor = true,
    isDraftPdf = false,
    isTransientLiveError = false,
    liveErrorLabel = '⚠ Preview error',
    pageMediaBoxes = [],
    mediaBoxesIncomplete = false,
    syncHighlight = null,
    onopenDiagnostics,
    onretryCompile,
    ontoggleLiveFollow,
    onpdfLoaded,
    oninverseSync,
  }: Props = $props();

  const MIN_SCALE = 0.2;
  const MAX_SCALE = 3.0;
  const ZOOM_STEP = 0.15;
  const MAX_CONCURRENT_RASTERS = 2;
  const MAX_CONCURRENT_TEXTS = 2;

  let viewportEl: HTMLDivElement | undefined = $state();
  const frameEls: Record<number, HTMLDivElement | undefined> = {};
  const canvasEls: Record<number, HTMLCanvasElement | undefined> = {};
  const textLayerEls: Record<number, HTMLDivElement | undefined> = {};

  let pageCount = $state(0);
  let basePageWidth = $state(612);
  let basePageHeight = $state(792);
  let pageBaseSizes = $state<Array<{ width: number; height: number }>>([]);
  let pageBaseViewports = $state<Array<PageViewport | undefined>>([]);
  let renderedPageScales = $state<Record<number, number>>({});
  let loadedPdfId = $state(0);
  let containerWidth = $state(0);
  let zoomMode = $state<'fit' | 'manual'>('fit');
  let manualScale = $state(1.15);
  let pdfRenderError = $state<string | null>(null);
  let hasFailedPages = $state(false);
  let docVersion = $state(0);
  let observerLayoutVersion = $state(0);
  let deferredRemovedMaxPage = $state(0);
  let retainedRemovedPageSizes = $state<Record<number, { width: number; height: number }>>({});
  let retainedRemovedPageViewports = $state<Record<number, PageViewport | undefined>>({});
  let committedTextGeom = $state<Record<number, { scale: number; userUnit: number }>>({});
  let committedTextRotations = $state<Record<number, string | null>>({});
  let deferredPageFlags = $state<Record<number, boolean>>({});
  const committedTextDocVersions: Record<number, number> = {};

  interface PendingPageCommit {
    docVersion: number;
    scale: number;
    userUnit: number;
    rasterCanvas: HTMLCanvasElement | null;
    pixelWidth: number;
    pixelHeight: number;
    baseViewport: PageViewport | null;
    textReady: boolean;
    payload: PendingTextLayerPayload | null;
    textData: PdfPageTextData | null;
    textLayerFailed: boolean;
    rasterApplied: boolean;
  }

  let currentDoc: PDFDocumentProxy | null = null;
  let pdfWorker: PDFWorker | null = null;
  let activeLoadHandle: PdfLoadHandle | null = null;
  let intersectionObserver: IntersectionObserver | null = null;
  const pendingDestroyDocs = new Set<PDFDocumentProxy>();
  let pendingDestroyTimer: ReturnType<typeof setTimeout> | undefined;
  let activePages = new Map<number, PDFPageProxy>();

  const nearPages = new Set<number>();
  const renderedScaleByPage = new Map<number, number>();
  const rasteredScaleByPage = new Map<number, number>();
  const rasteredQualityByPage = new Map<number, 'draft' | 'full'>();
  const pageTextDataCache = new Map<number, PdfPageTextData>();
  const failedPages = new Set<number>();
  const measuredPageViewports = new Map<number, PageViewport>();
  const deferredReloadPages = new Set<number>();
  const inFlightRasters = new Map<
    number,
    { scale: number; docVersion: number; quality: 'draft' | 'full'; handle: PdfRasterHandle }
  >();
  const inFlightTexts = new Map<
    number,
    { scale: number; docVersion: number; handle: PdfTextHandle }
  >();
  const textExtractor = createPdfPageTextExtractor({
    maxConcurrent: MAX_CONCURRENT_TEXTS,
    cleanupPage: false,
    onSlotAvailable: () => {
      if (!unmounted && visible) {
        pumpRenderQueue();
      }
    },
  });
  let preferDraftDprDocVersion = 0;
  let sharpenPromotedForDoc = false;
  let sharpenTimer: ReturnType<typeof setTimeout> | undefined;
  let activeSyncTextLease: { docVersion: number; gentle: boolean; lease: PageTextLease } | null =
    null;
  const pendingPageCommits = new Map<number, PendingPageCommit>();
  const selectedProtectedPages = new Set<number>();
  let pointerDownInfo: { pageNum: number; x: number; y: number; moved: boolean } | null = null;

  let failedBucketKey = '';
  let loadSeq = 0;
  let jumpSeq = 0;
  let gentleFollowSeq = 0;
  let userScrollGen = 0;
  let unmounted = false;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingSyncTarget: {
    pdfId: number;
    page: number;
    rects: ReadonlyArray<SyncTexRect>;
    gentle?: boolean;
    gentleSeq?: number;
    viewportRect?: SyncTexRect;
    isCurrent?: () => boolean;
  } | null = null;
  let activeSyncAnchor: {
    pdfId: number;
    jumpSeq: number;
    page: number;
    rects: ReadonlyArray<SyncTexRect>;
    gentle?: boolean;
    gentleSeq?: number;
    viewportRect?: SyncTexRect;
    isCurrent?: () => boolean;
    expiresAt: number;
  } | null = null;
  let reloadScrollAnchor: {
    loadSeq: number;
    page: number;
    offsetRatio: number;
    scrollLeft: number;
    atOrigin?: boolean;
    userScrollGen: number;
    expiresAt: number;
  } | null = null;

  function haltSmoothScroll(): void {
    if (!viewportEl) return;
    viewportEl.scrollTo({
      top: viewportEl.scrollTop,
      left: viewportEl.scrollLeft,
      behavior: 'auto',
    });
  }

  function cancelActiveSyncTextLease(onlyGentle = false): void {
    if (!activeSyncTextLease) return;
    if (onlyGentle && !activeSyncTextLease.gentle) return;
    const prev = activeSyncTextLease;
    activeSyncTextLease = null;
    prev.lease.cancel();
  }

  /**
   * Cancel any in-flight or queued gentle cursor-follow scroll without disturbing explicit syncs.
   */
  export function cancelPendingFollow(): void {
    gentleFollowSeq += 1;
    cancelActiveSyncTextLease(true);
    if (pendingSyncTarget?.gentle) {
      pendingSyncTarget = null;
    }
    if (activeSyncAnchor?.gentle) {
      jumpSeq += 1;
      activeSyncAnchor = null;
      haltSmoothScroll();
    }
  }

  /**
   * Cancel all in-flight or queued explicit and follow SyncTeX scrolls on the preview.
   */
  export function cancelPendingSyncScroll(): void {
    const hadActiveOrPending = Boolean(pendingSyncTarget || activeSyncAnchor);
    jumpSeq += 1;
    gentleFollowSeq += 1;
    cancelActiveSyncTextLease(false);
    pendingSyncTarget = null;
    activeSyncAnchor = null;
    if (hadActiveOrPending) {
      haltSmoothScroll();
    }
  }

  let effectiveScale = $derived.by(() => {
    if (zoomMode === 'manual') {
      return manualScale;
    }
    if (containerWidth > 60 && basePageWidth > 0) {
      const available = Math.max(60, containerWidth - 36);
      const fitted = available / basePageWidth;
      return Math.max(MIN_SCALE, Math.min(2.0, Number(fitted.toFixed(3))));
    }
    return 1.1;
  });

  let zoomPercent = $derived(Math.round(effectiveScale * 100));

  function cancelInFlightText(pageNum: number): void {
    const inFlight = inFlightTexts.get(pageNum);
    if (!inFlight) return;
    inFlight.handle.cancel();
    inFlightTexts.delete(pageNum);
  }

  function cancelAllInFlightRenders(): void {
    for (const entry of inFlightRasters.values()) {
      entry.handle.cancel();
    }
    inFlightRasters.clear();
    for (const pageNum of Array.from(inFlightTexts.keys())) {
      cancelInFlightText(pageNum);
    }
  }

  function viewportsMatch(a: PageViewport | undefined, b: PageViewport): boolean {
    if (!a) return false;
    if (
      Math.abs(a.width - b.width) > 0.5 ||
      Math.abs(a.height - b.height) > 0.5 ||
      a.rotation !== b.rotation
    ) {
      return false;
    }
    const av = a.viewBox;
    const bv = b.viewBox;
    if (!av || !bv || av.length < 4 || bv.length < 4) return false;
    return (
      Math.abs(av[0] - bv[0]) <= 0.1 &&
      Math.abs(av[1] - bv[1]) <= 0.1 &&
      Math.abs(av[2] - bv[2]) <= 0.1 &&
      Math.abs(av[3] - bv[3]) <= 0.1
    );
  }

  function isPageInActiveSelection(pageNum: number): boolean {
    if (typeof window === 'undefined') return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
    const layerEl = textLayerEls[pageNum];
    if (!layerEl) return false;
    if (
      (sel.anchorNode && layerEl.contains(sel.anchorNode)) ||
      (sel.focusNode && layerEl.contains(sel.focusNode))
    ) {
      return true;
    }
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      if (typeof range.intersectsNode === 'function' && range.intersectsNode(layerEl)) {
        return true;
      }
    }
    return false;
  }

  function clearTextLayerElement(el: HTMLDivElement): void {
    el.removeAttribute('data-main-rotation');
    el.style.width = '';
    el.style.height = '';
    el.style.removeProperty('--min-font-size');
    el.replaceChildren();
  }

  function applyTextLayerPayload(
    pageNum: number,
    scale: number,
    userUnit: number,
    payload: PendingTextLayerPayload | null,
  ): void {
    const el = textLayerEls[pageNum];
    if (!el) return;
    if (payload) {
      if (payload.mainRotation !== null) {
        el.setAttribute('data-main-rotation', payload.mainRotation);
      } else {
        el.removeAttribute('data-main-rotation');
      }
      el.style.width = payload.width;
      el.style.height = payload.height;
      if (payload.minFontSize) {
        el.style.setProperty('--min-font-size', payload.minFontSize);
      } else {
        el.style.removeProperty('--min-font-size');
      }
      el.replaceChildren(...payload.nodes);
    } else {
      clearTextLayerElement(el);
    }
    committedTextGeom[pageNum] = { scale, userUnit };
    committedTextRotations[pageNum] = payload?.mainRotation ?? null;
  }

  function buildTextLayerZoomTransform(pageNum: number): string | undefined {
    const geom = committedTextGeom[pageNum];
    if (!geom || Math.abs(geom.scale - effectiveScale) <= 1e-4) {
      return undefined;
    }
    const ratio = effectiveScale / geom.scale;
    const rot = committedTextRotations[pageNum];
    if (rot === '90') return `scale(${ratio}) rotate(90deg) translateY(-100%)`;
    if (rot === '180') return `scale(${ratio}) rotate(180deg) translate(-100%, -100%)`;
    if (rot === '270') return `scale(${ratio}) rotate(270deg) translateX(-100%)`;
    return `scale(${ratio})`;
  }

  function setPendingCommit(pageNum: number, entry: PendingPageCommit): void {
    const prev = pendingPageCommits.get(pageNum);
    if (prev && prev !== entry && prev.rasterCanvas && prev.rasterCanvas !== entry.rasterCanvas) {
      prev.rasterCanvas.width = 0;
      prev.rasterCanvas.height = 0;
    }
    pendingPageCommits.set(pageNum, entry);
    deferredPageFlags[pageNum] = true;
  }

  function disposePendingCommit(pageNum: number): void {
    const existing = pendingPageCommits.get(pageNum);
    if (existing?.rasterCanvas) {
      existing.rasterCanvas.width = 0;
      existing.rasterCanvas.height = 0;
    }
    pendingPageCommits.delete(pageNum);
    delete deferredPageFlags[pageNum];
  }

  function disposeAllPendingCommits(): void {
    for (const entry of pendingPageCommits.values()) {
      if (entry.rasterCanvas) {
        entry.rasterCanvas.width = 0;
        entry.rasterCanvas.height = 0;
      }
    }
    pendingPageCommits.clear();
    deferredPageFlags = {};
  }

  function isPageDisplayGeometryDeferred(pageNum: number): boolean {
    return (
      isPageInActiveSelection(pageNum) ||
      pendingPageCommits.has(pageNum) ||
      deferredReloadPages.has(pageNum)
    );
  }

  function paintCanvasFromScratch(
    pageNum: number,
    scratch: HTMLCanvasElement,
    pixelWidth: number,
    pixelHeight: number,
    releaseScratch: boolean,
  ): void {
    const canvas = canvasEls[pageNum];
    if (canvas && scratch.width > 0 && scratch.height > 0) {
      const dstCtx = canvas.getContext('2d', { alpha: false });
      if (dstCtx) {
        if (canvas.width !== pixelWidth) {
          canvas.width = pixelWidth;
        }
        if (canvas.height !== pixelHeight) {
          canvas.height = pixelHeight;
        }
        dstCtx.drawImage(scratch, 0, 0);
      }
    }
    if (releaseScratch) {
      scratch.width = 0;
      scratch.height = 0;
    }
  }

  function applyPageViewportMetadata(pageNum: number, baseViewport: PageViewport | null): void {
    if (!baseViewport || baseViewport.width <= 0 || baseViewport.height <= 0) return;
    measuredPageViewports.set(pageNum, baseViewport);
    const prevVp = pageBaseViewports[pageNum - 1];
    if (!viewportsMatch(prevVp, baseViewport)) {
      pageBaseViewports[pageNum - 1] = baseViewport;
    }
    const prevSize = pageBaseSizes[pageNum - 1];
    if (
      !prevSize ||
      Math.abs(prevSize.width - baseViewport.width) > 0.5 ||
      Math.abs(prevSize.height - baseViewport.height) > 0.5
    ) {
      pageBaseSizes[pageNum - 1] = {
        width: baseViewport.width,
        height: baseViewport.height,
      };
    }
  }

  function releaseCanvasMemory(pageNum: number): void {
    const inFlightRaster = inFlightRasters.get(pageNum);
    if (inFlightRaster) {
      inFlightRaster.handle.cancel();
      inFlightRasters.delete(pageNum);
    }
    cancelInFlightText(pageNum);
    disposePendingCommit(pageNum);
    deferredReloadPages.delete(pageNum);
    rasteredScaleByPage.delete(pageNum);
    rasteredQualityByPage.delete(pageNum);
    renderedScaleByPage.delete(pageNum);
    delete renderedPageScales[pageNum];
    delete committedTextGeom[pageNum];
    delete committedTextRotations[pageNum];
    delete committedTextDocVersions[pageNum];
    try {
      activePages.get(pageNum)?.cleanup();
    } catch {
      // Ignore cleanup errors on already destroyed pages
    }
    activePages.delete(pageNum);
    const layerEl = textLayerEls[pageNum];
    if (layerEl) {
      clearTextLayerElement(layerEl);
    }
    const canvas = canvasEls[pageNum];
    if (canvas) {
      if (canvas.width > 0 || canvas.height > 0) {
        canvas.width = 0;
        canvas.height = 0;
      }
      canvas.style.width = '';
      canvas.style.height = '';
    }
    const measuredVp = measuredPageViewports.get(pageNum);
    if (measuredVp && pageNum <= pageCount) {
      applyPageViewportMetadata(pageNum, measuredVp);
    }
  }

  function disconnectPageObserver(): void {
    if (intersectionObserver) {
      intersectionObserver.disconnect();
      intersectionObserver = null;
    }
  }

  async function destroyDoc(doc: PDFDocumentProxy | null): Promise<void> {
    if (!doc) return;
    try {
      await doc.destroy();
    } catch {
      // Ignore cleanup errors on already destroyed PDF proxies
    } finally {
      textExtractor.releaseDestroyedDocument(doc);
    }
  }

  function ensurePdfWorker(): PDFWorker {
    if (!pdfWorker || pdfWorker.destroyed) {
      pdfWorker = createPdfWorker();
    }
    return pdfWorker;
  }

  function flushPendingDestroyDocs(): void {
    if (pendingDestroyTimer !== undefined) {
      clearTimeout(pendingDestroyTimer);
      pendingDestroyTimer = undefined;
    }
    if (pendingDestroyDocs.size === 0) return;
    const docs = Array.from(pendingDestroyDocs);
    pendingDestroyDocs.clear();
    for (const doc of docs) {
      void destroyDoc(doc);
    }
  }

  function queueDeferredDestroyDoc(doc: PDFDocumentProxy | null): void {
    if (!doc) return;
    if (unmounted) {
      void destroyDoc(doc);
      return;
    }
    pendingDestroyDocs.add(doc);
    while (pendingDestroyDocs.size > 1) {
      const oldest = pendingDestroyDocs.values().next().value;
      if (!oldest) break;
      pendingDestroyDocs.delete(oldest);
      void destroyDoc(oldest);
    }
    if (pendingDestroyTimer !== undefined) {
      clearTimeout(pendingDestroyTimer);
    }
    pendingDestroyTimer = setTimeout(() => {
      pendingDestroyTimer = undefined;
      flushPendingDestroyDocs();
    }, 500);
  }

  function clearSharpenTimer(): void {
    if (sharpenTimer !== undefined) {
      clearTimeout(sharpenTimer);
      sharpenTimer = undefined;
    }
  }

  function maybeScheduleSharpen(): void {
    if (
      unmounted ||
      preferDraftDprDocVersion !== docVersion ||
      sharpenPromotedForDoc ||
      !livePreview ||
      isCompiling ||
      isStale ||
      !visible ||
      !currentDoc ||
      pageCount === 0 ||
      nearPages.size === 0
    ) {
      return;
    }
    const targetScale = effectiveScale;
    for (const p of nearPages) {
      if (rasteredScaleByPage.get(p) !== targetScale) {
        return;
      }
    }
    if (sharpenTimer !== undefined) {
      return;
    }
    const scheduledDocVersion = docVersion;
    sharpenTimer = setTimeout(() => {
      sharpenTimer = undefined;
      if (
        unmounted ||
        docVersion !== scheduledDocVersion ||
        preferDraftDprDocVersion !== scheduledDocVersion ||
        sharpenPromotedForDoc ||
        !livePreview ||
        isCompiling ||
        isStale ||
        !visible
      ) {
        return;
      }
      sharpenPromotedForDoc = true;
      pumpRenderQueue();
    }, LIVE_SHARPEN_IDLE_MS);
  }

  function evictDistantPages(): void {
    selectedProtectedPages.clear();
    if (nearPages.size === 0 || pageCount === 0) return;
    let minNear = Infinity;
    let maxNear = -Infinity;
    for (const p of nearPages) {
      if (p < minNear) minNear = p;
      if (p > maxNear) maxNear = p;
    }
    // Keep one extra page on each side of nearPages to avoid repeated re-renders at scroll edges.
    const keepMin = minNear - 1;
    const keepMax = maxNear + 1;
    for (let p = 1; p <= pageCount; p++) {
      if (p < keepMin || p > keepMax) {
        if (isPageInActiveSelection(p)) {
          selectedProtectedPages.add(p);
          continue;
        }
        releaseCanvasMemory(p);
      }
    }
  }

  function clearStaleTextLayerForDoc(pageNum: number, renderDocVersion: number): void {
    if (
      committedTextDocVersions[pageNum] !== undefined &&
      committedTextDocVersions[pageNum] !== renderDocVersion
    ) {
      const el = textLayerEls[pageNum];
      if (el) {
        clearTextLayerElement(el);
      }
      delete committedTextGeom[pageNum];
      delete committedTextRotations[pageNum];
      delete committedTextDocVersions[pageNum];
    }
  }

  function scheduleSyncOrReloadScrollAfterRaster(pageNum: number): void {
    if (
      activeSyncAnchor &&
      Date.now() < activeSyncAnchor.expiresAt &&
      activeSyncAnchor.pdfId === loadedPdfId &&
      activeSyncAnchor.jumpSeq === jumpSeq &&
      (!activeSyncAnchor.isCurrent || activeSyncAnchor.isCurrent()) &&
      (!activeSyncAnchor.gentle ||
        (livePreview && liveFollowCursor && activeSyncAnchor.gentleSeq === gentleFollowSeq)) &&
      !isStale &&
      visible &&
      pageNum <= activeSyncAnchor.page
    ) {
      const anchor = activeSyncAnchor;
      void tick().then(() => {
        if (
          !unmounted &&
          loadedPdfId === anchor.pdfId &&
          jumpSeq === anchor.jumpSeq &&
          (!anchor.isCurrent || anchor.isCurrent()) &&
          (!anchor.gentle ||
            (livePreview && liveFollowCursor && anchor.gentleSeq === gentleFollowSeq)) &&
          !isStale &&
          visible
        ) {
          scrollFrameRectIntoView(
            anchor.page,
            anchor.rects,
            'auto',
            Boolean(anchor.gentle),
            anchor.viewportRect,
          );
        }
      });
    } else if (
      reloadScrollAnchor &&
      Date.now() < reloadScrollAnchor.expiresAt &&
      reloadScrollAnchor.loadSeq === docVersion &&
      reloadScrollAnchor.userScrollGen === userScrollGen &&
      !activeSyncAnchor &&
      visible &&
      pageNum <= reloadScrollAnchor.page
    ) {
      const anchor = reloadScrollAnchor;
      void tick().then(() => {
        if (
          !unmounted &&
          reloadScrollAnchor === anchor &&
          docVersion === anchor.loadSeq &&
          anchor.userScrollGen === userScrollGen &&
          !activeSyncAnchor &&
          visible
        ) {
          restoreScrollAnchor(anchor);
        }
      });
    }
  }

  function startRasterJob(
    doc: PDFDocumentProxy,
    pageNum: number,
    renderDocVersion: number,
    targetScale: number,
    quality: 'draft' | 'full',
  ): void {
    const renderUserUnit =
      measuredPageViewports.get(pageNum)?.userUnit ??
      pageBaseViewports[pageNum - 1]?.userUnit ??
      1;
    let myHandle: PdfRasterHandle | null = null;
    let skippedSharpenDueToSelection = false;
    let wasSharpenOnlyPass = false;
    const isCurrentRaster = () =>
      Boolean(
        myHandle &&
          !unmounted &&
          inFlightRasters.get(pageNum)?.handle === myHandle &&
          docVersion === renderDocVersion &&
          currentDoc === doc &&
          effectiveScale === targetScale,
      );

    myHandle = renderPdfPageRaster(
      doc,
      pageNum,
      targetScale,
      (raster: PendingRasterPayload) => {
        if (!isCurrentRaster()) return;
        if (raster.page && currentDoc === doc) {
          activePages.set(pageNum, raster.page);
        }
        measuredPageViewports.set(pageNum, raster.baseViewport);
        const actualUserUnit = raster.baseViewport.userUnit ?? renderUserUnit;
        const isSharpenOnlyPass =
          quality === 'full' &&
          renderedScaleByPage.get(pageNum) === targetScale &&
          committedTextDocVersions[pageNum] === renderDocVersion;
        if (isSharpenOnlyPass) {
          wasSharpenOnlyPass = true;
        }
        if (isPageInActiveSelection(pageNum)) {
          if (isSharpenOnlyPass) {
            skippedSharpenDueToSelection = true;
            return;
          }
          raster.takeOwnership();
          setPendingCommit(pageNum, {
            docVersion: renderDocVersion,
            scale: targetScale,
            userUnit: actualUserUnit,
            rasterCanvas: raster.scratch,
            pixelWidth: raster.pixelWidth,
            pixelHeight: raster.pixelHeight,
            baseViewport: raster.baseViewport,
            textReady: false,
            payload: null,
            textData: null,
            textLayerFailed: false,
            rasterApplied: false,
          });
          return;
        }
        disposePendingCommit(pageNum);
        deferredReloadPages.delete(pageNum);
        paintCanvasFromScratch(pageNum, raster.scratch, raster.pixelWidth, raster.pixelHeight, false);
        applyPageViewportMetadata(pageNum, raster.baseViewport);
        if (renderedScaleByPage.get(pageNum) !== targetScale) {
          renderedScaleByPage.delete(pageNum);
          delete renderedPageScales[pageNum];
        }
        clearStaleTextLayerForDoc(pageNum, renderDocVersion);
      },
      {
        maxDpr: quality === 'draft' ? 1 : 3,
        cleanup: false,
        useScratchPool: true,
      },
    );
    const handle = myHandle;
    inFlightRasters.set(pageNum, {
      scale: targetScale,
      docVersion: renderDocVersion,
      quality,
      handle,
    });

    void handle.promise
      .then((res) => {
        const wasActive = inFlightRasters.get(pageNum)?.handle === handle;
        if (wasActive) {
          inFlightRasters.delete(pageNum);
        }
        if (
          !wasActive ||
          unmounted ||
          currentDoc !== doc ||
          docVersion !== renderDocVersion ||
          effectiveScale !== targetScale
        ) {
          if (!unmounted && currentDoc === doc && visible) {
            pumpRenderQueue();
          }
          return;
        }
        if (!res.cancelled) {
          rasteredScaleByPage.set(pageNum, targetScale);
          if (!skippedSharpenDueToSelection) {
            rasteredQualityByPage.set(pageNum, quality);
          }
          if (res.baseViewport && res.baseViewport.width > 0 && res.baseViewport.height > 0) {
            measuredPageViewports.set(pageNum, res.baseViewport);
            if (!isPageDisplayGeometryDeferred(pageNum)) {
              applyPageViewportMetadata(pageNum, res.baseViewport);
            }
          } else if (
            res.width > 0 &&
            res.height > 0 &&
            targetScale > 0 &&
            !isPageDisplayGeometryDeferred(pageNum)
          ) {
            const unscaledW = res.width / targetScale;
            const unscaledH = res.height / targetScale;
            const prev = pageBaseSizes[pageNum - 1];
            if (
              !prev ||
              Math.abs(prev.width - unscaledW) > 0.5 ||
              Math.abs(prev.height - unscaledH) > 0.5
            ) {
              pageBaseSizes[pageNum - 1] = { width: unscaledW, height: unscaledH };
            }
          }
          if (!wasSharpenOnlyPass) {
            scheduleSyncOrReloadScrollAfterRaster(pageNum);
          }
          if (failedPages.size === 0) {
            pdfRenderError = null;
          }
          const allNearRastered =
            nearPages.size > 0 &&
            Array.from(nearPages).every((p) => rasteredScaleByPage.get(p) === targetScale);
          if (allNearRastered) {
            flushPendingDestroyDocs();
            maybeScheduleSharpen();
          }
        }
        pumpRenderQueue();
      })
      .catch((err) => {
        const wasActive = inFlightRasters.get(pageNum)?.handle === handle;
        if (wasActive) {
          inFlightRasters.delete(pageNum);
        }
        if (
          !wasActive ||
          unmounted ||
          currentDoc !== doc ||
          docVersion !== renderDocVersion ||
          effectiveScale !== targetScale
        ) {
          if (!unmounted && currentDoc === doc && visible) {
            pumpRenderQueue();
          }
          return;
        }
        failedPages.add(pageNum);
        hasFailedPages = true;
        pdfRenderError = err instanceof Error ? err.message : String(err);
        pumpRenderQueue();
      });
  }

  function startTextJob(
    doc: PDFDocumentProxy,
    pageNum: number,
    renderDocVersion: number,
    targetScale: number,
  ): void {
    const renderUserUnit =
      measuredPageViewports.get(pageNum)?.userUnit ??
      pageBaseViewports[pageNum - 1]?.userUnit ??
      1;
    const lease = textExtractor.acquire(doc, pageNum, { priority: 'normal' });
    const handle = renderPdfPageText(doc, pageNum, targetScale, true, lease);
    inFlightTexts.set(pageNum, { scale: targetScale, docVersion: renderDocVersion, handle });

    void handle.promise
      .then((res) => {
        const wasActive = inFlightTexts.get(pageNum)?.handle === handle;
        if (wasActive) {
          inFlightTexts.delete(pageNum);
        }
        if (
          !wasActive ||
          unmounted ||
          currentDoc !== doc ||
          docVersion !== renderDocVersion ||
          effectiveScale !== targetScale
        ) {
          if (!unmounted && currentDoc === doc && visible) {
            pumpRenderQueue();
          }
          return;
        }
        if (!res.cancelled) {
          if (res.baseViewport && res.baseViewport.width > 0 && res.baseViewport.height > 0) {
            measuredPageViewports.set(pageNum, res.baseViewport);
          }
          const actualUserUnit = res.baseViewport?.userUnit ?? renderUserUnit;
          const existing = pendingPageCommits.get(pageNum);
          if (isPageInActiveSelection(pageNum)) {
            if (existing && existing.docVersion === renderDocVersion && existing.scale === targetScale) {
              existing.userUnit = actualUserUnit;
              existing.baseViewport = existing.baseViewport ?? res.baseViewport;
              existing.textReady = true;
              existing.payload = res.payload;
              existing.textData = res.textData;
              existing.textLayerFailed = res.textLayerFailed;
              deferredPageFlags[pageNum] = true;
            } else {
              setPendingCommit(pageNum, {
                docVersion: renderDocVersion,
                scale: targetScale,
                userUnit: actualUserUnit,
                rasterCanvas: null,
                pixelWidth: 0,
                pixelHeight: 0,
                baseViewport: res.baseViewport,
                textReady: true,
                payload: res.payload,
                textData: res.textData,
                textLayerFailed: res.textLayerFailed,
                rasterApplied: true,
              });
            }
          } else {
            if (
              existing &&
              existing.docVersion === renderDocVersion &&
              existing.scale === targetScale &&
              !existing.rasterApplied &&
              existing.rasterCanvas
            ) {
              paintCanvasFromScratch(
                pageNum,
                existing.rasterCanvas,
                existing.pixelWidth,
                existing.pixelHeight,
                true,
              );
              existing.rasterCanvas = null;
              applyPageViewportMetadata(pageNum, existing.baseViewport ?? res.baseViewport);
            }
            disposePendingCommit(pageNum);
            deferredReloadPages.delete(pageNum);
            applyPageViewportMetadata(pageNum, res.baseViewport);
            applyTextLayerPayload(pageNum, targetScale, actualUserUnit, res.payload);
            committedTextDocVersions[pageNum] = renderDocVersion;
            if (res.textData) {
              pageTextDataCache.set(pageNum, res.textData);
            } else {
              pageTextDataCache.delete(pageNum);
            }
            renderedScaleByPage.set(pageNum, targetScale);
            renderedPageScales[pageNum] = targetScale;
          }
          if (failedPages.size === 0) {
            pdfRenderError = null;
          }
        }
        pumpRenderQueue();
      })
      .catch((err) => {
        const wasActive = inFlightTexts.get(pageNum)?.handle === handle;
        if (wasActive) {
          inFlightTexts.delete(pageNum);
        }
        if (
          !wasActive ||
          unmounted ||
          currentDoc !== doc ||
          docVersion !== renderDocVersion ||
          effectiveScale !== targetScale
        ) {
          if (!unmounted && currentDoc === doc && visible) {
            pumpRenderQueue();
          }
          return;
        }
        failedPages.add(pageNum);
        hasFailedPages = true;
        pdfRenderError = err instanceof Error ? err.message : String(err);
        pumpRenderQueue();
      });
  }

  function pumpRenderQueue(): void {
    if (unmounted || !visible || !currentDoc || pageCount === 0) {
      return;
    }

    const doc = currentDoc;
    const targetScale = effectiveScale;
    const renderDocVersion = docVersion;
    const desiredQuality: 'draft' | 'full' =
      preferDraftDprDocVersion === renderDocVersion && livePreview && !sharpenPromotedForDoc
        ? 'draft'
        : 'full';
    const bucketKey = `${renderDocVersion}:${targetScale}`;
    if (failedBucketKey !== bucketKey) {
      failedBucketKey = bucketKey;
      failedPages.clear();
      hasFailedPages = false;
      clearSharpenTimer();
    }

    // Cancel any in-flight raster or text jobs from a previous zoom scale or document
    for (const [pageNum, entry] of Array.from(inFlightRasters.entries())) {
      if (entry.scale !== targetScale || entry.docVersion !== renderDocVersion) {
        entry.handle.cancel();
        inFlightRasters.delete(pageNum);
      }
    }
    for (const [pageNum, entry] of Array.from(inFlightTexts.entries())) {
      if (entry.scale !== targetScale || entry.docVersion !== renderDocVersion) {
        cancelInFlightText(pageNum);
      }
    }

    // Discard superseded deferred commits when zoom/doc reverts or advances
    for (const [pageNum, entry] of Array.from(pendingPageCommits.entries())) {
      if (entry.docVersion !== renderDocVersion || entry.scale !== targetScale) {
        const hadAppliedRaster = entry.rasterApplied;
        disposePendingCommit(pageNum);
        const committedScale = renderedScaleByPage.get(pageNum);
        if (committedScale !== undefined) {
          rasteredScaleByPage.set(pageNum, committedScale);
          if (!hadAppliedRaster) {
            rasteredQualityByPage.delete(pageNum);
          }
        } else {
          rasteredScaleByPage.delete(pageNum);
          rasteredQualityByPage.delete(pageNum);
        }
      }
    }

    evictDistantPages();

    const orderedCandidates = Array.from(nearPages)
      .filter((p) => p >= 1 && p <= doc.numPages)
      .sort((a, b) => a - b);

    // Queue 1: Page canvas rasters (bounded independently from slow text layers)
    for (const pageNum of orderedCandidates) {
      if (inFlightRasters.size >= MAX_CONCURRENT_RASTERS) {
        break;
      }
      if (inFlightRasters.has(pageNum) || inFlightTexts.has(pageNum) || failedPages.has(pageNum)) {
        continue;
      }
      const currentQuality = rasteredQualityByPage.get(pageNum);
      const qualitySatisfied = currentQuality === 'full' || desiredQuality === 'draft';
      if (rasteredScaleByPage.get(pageNum) === targetScale && qualitySatisfied) {
        continue;
      }
      if (renderedScaleByPage.get(pageNum) === targetScale && qualitySatisfied) {
        continue;
      }
      const isSharpenOnly =
        desiredQuality === 'full' &&
        currentQuality === 'draft' &&
        renderedScaleByPage.get(pageNum) === targetScale;
      if (isSharpenOnly && isPageInActiveSelection(pageNum)) {
        continue;
      }
      const existingPending = pendingPageCommits.get(pageNum);
      if (
        existingPending &&
        existingPending.docVersion === renderDocVersion &&
        existingPending.scale === targetScale
      ) {
        continue;
      }
      if (!canvasEls[pageNum]) {
        continue;
      }
      startRasterJob(doc, pageNum, renderDocVersion, targetScale, desiredQuality);
    }

    // Queue 2: Page text extraction & TextLayer construction (runs only after raster for that page)
    for (const pageNum of orderedCandidates) {
      if (inFlightTexts.size >= MAX_CONCURRENT_TEXTS) {
        break;
      }
      if (
        inFlightTexts.has(pageNum) ||
        inFlightRasters.has(pageNum) ||
        failedPages.has(pageNum)
      ) {
        continue;
      }
      if (renderedScaleByPage.get(pageNum) === targetScale) {
        continue;
      }
      if (rasteredScaleByPage.get(pageNum) !== targetScale) {
        continue;
      }
      const existingPending = pendingPageCommits.get(pageNum);
      if (
        existingPending &&
        existingPending.docVersion === renderDocVersion &&
        existingPending.scale === targetScale &&
        existingPending.textReady
      ) {
        continue;
      }
      const alreadyCachedOrActive =
        textExtractor.hasCached(doc, pageNum) || textExtractor.isPageActive(doc, pageNum);
      if (
        !alreadyCachedOrActive &&
        (textExtractor.isPageSettling(doc, pageNum) ||
          textExtractor.getOccupiedSlots() >= MAX_CONCURRENT_TEXTS)
      ) {
        continue;
      }
      startTextJob(doc, pageNum, renderDocVersion, targetScale);
    }
  }

  async function setupPageObserver(): Promise<void> {
    disconnectPageObserver();
    if (unmounted || !visible || !currentDoc || pageCount === 0) {
      return;
    }

    await tick();
    if (unmounted || !visible || !currentDoc || pageCount === 0 || !viewportEl) {
      return;
    }

    // Seed page 1 if no near pages exist yet so initial paint starts without delay
    if (nearPages.size === 0) {
      nearPages.add(1);
    }

    if (typeof IntersectionObserver !== 'undefined') {
      intersectionObserver = new IntersectionObserver(
        (entries) => {
          if (unmounted || !visible) return;
          for (const entry of entries) {
            const rawAttr = (entry.target as HTMLElement).dataset.page;
            const pageNum = rawAttr ? Number.parseInt(rawAttr, 10) : NaN;
            if (!Number.isFinite(pageNum) || pageNum < 1) continue;
            if (entry.isIntersecting) {
              nearPages.add(pageNum);
            } else {
              nearPages.delete(pageNum);
            }
          }
          pumpRenderQueue();
        },
        {
          root: viewportEl,
          rootMargin: '400px 0px',
          threshold: 0,
        },
      );

      for (let p = 1; p <= pageCount; p++) {
        const frame = frameEls[p];
        if (frame) {
          intersectionObserver.observe(frame);
        }
      }
    } else {
      for (let p = 1; p <= Math.min(pageCount, 2); p++) {
        nearPages.add(p);
      }
    }

    pumpRenderQueue();
  }

  function computeCurrentlyVisiblePages(numPages: number): number[] {
    if (!visible || !viewportEl || pageCount <= 0 || numPages <= 0) return [1];
    const vpRect = viewportEl.getBoundingClientRect();
    if (vpRect.width <= 0 || vpRect.height <= 0) return [1];
    const limit = Math.min(pageCount, numPages);
    const visiblePages: number[] = [];
    for (let p = 1; p <= limit; p++) {
      const frame = frameEls[p];
      if (!frame) continue;
      const r = frame.getBoundingClientRect();
      if (r.width <= 0 && r.height <= 0) continue;
      if (r.bottom >= vpRect.top - 400 && r.top <= vpRect.bottom + 400) {
        visiblePages.push(p);
        if (visiblePages.length >= 8) break;
      }
    }
    return visiblePages.length > 0 ? visiblePages : [1];
  }

  function captureViewportAnchor(
    maxPage: number,
  ): { page: number; offsetRatio: number; scrollLeft: number; atOrigin: boolean } | null {
    const vp = viewportEl;
    if (!visible || !vp || pageCount <= 0 || maxPage <= 0) return null;
    const vpRect = vp.getBoundingClientRect();
    if (vpRect.width <= 0 || vpRect.height <= 0) return null;
    if (vp.scrollTop <= 1 && vp.scrollLeft <= 1) {
      return { page: 1, offsetRatio: 0, scrollLeft: 0, atOrigin: true };
    }
    const limit = Math.min(pageCount, maxPage);
    for (let p = 1; p <= limit; p++) {
      const frame = frameEls[p];
      if (!frame) continue;
      const r = frame.getBoundingClientRect();
      if (r.width <= 0 && r.height <= 0) continue;
      if (r.bottom > vpRect.top) {
        const height = r.height > 0 ? r.height : 1;
        const offsetPx = Math.max(0, Math.min(height, vpRect.top - r.top));
        return {
          page: p,
          offsetRatio: offsetPx / height,
          scrollLeft: vp.scrollLeft,
          atOrigin: false,
        };
      }
    }
    return null;
  }

  function restoreScrollAnchor(anchor: {
    page: number;
    offsetRatio: number;
    scrollLeft: number;
    atOrigin?: boolean;
  }): void {
    const vp = viewportEl;
    if (!vp) return;
    if (anchor.atOrigin) {
      if (vp.scrollTop !== 0 || vp.scrollLeft !== 0) {
        vp.scrollTo({ top: 0, left: 0, behavior: 'auto' });
      }
      return;
    }
    const frame = frameEls[anchor.page];
    if (!frame) return;
    const vpRect = vp.getBoundingClientRect();
    const frameRect = frame.getBoundingClientRect();
    const targetTop =
      vp.scrollTop + (frameRect.top - vpRect.top) + frameRect.height * anchor.offsetRatio;
    vp.scrollTo({
      top: Math.max(0, targetTop),
      left: Math.max(0, anchor.scrollLeft),
      behavior: 'auto',
    });
  }

  // Load new PDF bytes (or clear document when pdfData becomes null)
  $effect(() => {
    const bytes = pdfData;
    const targetPdfId = pdfId;
    const myLoadSeq = ++loadSeq;

    untrack(() => {
      if (activeLoadHandle) {
        void activeLoadHandle.cancel();
        activeLoadHandle = null;
      }

      loadedPdfId = 0;
      jumpSeq += 1;
      activeSyncAnchor = null;
      reloadScrollAnchor = null;
      onpdfLoaded?.(0);

      if (!bytes || bytes.byteLength === 0) {
        disconnectPageObserver();
        observerLayoutVersion += 1;
        clearSharpenTimer();
        preferDraftDprDocVersion = 0;
        sharpenPromotedForDoc = true;
        cancelAllInFlightRenders();
        cancelActiveSyncTextLease(false);
        disposeAllPendingCommits();
        nearPages.clear();
        rasteredScaleByPage.clear();
        rasteredQualityByPage.clear();
        renderedScaleByPage.clear();
        pageTextDataCache.clear();
        selectedProtectedPages.clear();
        failedPages.clear();
        measuredPageViewports.clear();
        deferredReloadPages.clear();
        failedBucketKey = '';
        hasFailedPages = false;
        pageCount = 0;
        deferredRemovedMaxPage = 0;
        retainedRemovedPageSizes = {};
        retainedRemovedPageViewports = {};
        pageBaseSizes = [];
        pageBaseViewports = [];
        renderedPageScales = {};
        committedTextGeom = {};
        committedTextRotations = {};
        for (const key of Object.keys(committedTextDocVersions)) {
          delete committedTextDocVersions[Number(key)];
        }
        pointerDownInfo = null;
        pendingSyncTarget = null;
        pdfRenderError = null;
        docVersion = 0;
        flushPendingDestroyDocs();
        activePages.clear();
        const oldDoc = currentDoc;
        currentDoc = null;
        if (oldDoc) {
          textExtractor.disposeDocument(oldDoc);
        }
        void destroyDoc(oldDoc);
        return;
      }

      const loadHandle = loadPdfDocument(bytes, ensurePdfWorker());
      activeLoadHandle = loadHandle;

      void (async () => {
        const startUserScrollGen = userScrollGen;
        let loadedDoc: PDFDocumentProxy | null = null;
        let transferredOwnership = false;
        try {
          loadedDoc = await loadHandle.promise;
          if (activeLoadHandle === loadHandle) {
            activeLoadHandle = null;
          }
          if (unmounted || myLoadSeq !== loadSeq) {
            return;
          }

          const preservedVisible = visible ? computeCurrentlyVisiblePages(loadedDoc.numPages) : [1];
          const uniquePreMeasurePages = Array.from(
            new Set([
              1,
              ...(visible
                ? preservedVisible.filter((p) => p >= 1 && p <= loadedDoc!.numPages && p !== 1)
                : []),
            ]),
          );
          const preMeasured = new Map<number, PageViewport>();
          const nextActivePages = new Map<number, PDFPageProxy>();
          let firstViewport!: PageViewport;
          await Promise.all(
            uniquePreMeasurePages.map(async (p) => {
              try {
                const { page, viewport } = await getPdfPageWithViewport(loadedDoc!, p);
                nextActivePages.set(p, page);
                if (p === 1) {
                  firstViewport = viewport;
                  preMeasured.set(1, viewport);
                } else if (viewport.width > 0 && viewport.height > 0) {
                  preMeasured.set(p, viewport);
                }
              } catch (err) {
                if (p === 1) {
                  throw err;
                }
                // Fall back to preserved or default viewport when pre-measurement fails
              }
            }),
          );
          if (unmounted || myLoadSeq !== loadSeq) {
            nextActivePages.clear();
            return;
          }

          // Snapshot active selections synchronously after all viewport awaits so selections
          // started while measuring viewports (including pages retained from earlier removals)
          // are preserved across the document swap.
          const prevSizes = pageBaseSizes;
          const prevViewports = pageBaseViewports;
          const prevRetainedSizes = { ...retainedRemovedPageSizes };
          const prevRetainedViewports = { ...retainedRemovedPageViewports };
          const getPrevPageSize = (p: number) => prevSizes[p - 1] ?? prevRetainedSizes[p];
          const getPrevPageViewport = (p: number) =>
            prevViewports[p - 1] ?? prevRetainedViewports[p];
          const prevPageCount = pageCount;
          const prevDeferredRemovedMaxPage = deferredRemovedMaxPage;
          const prevSlotCount = Math.max(prevPageCount, prevDeferredRemovedMaxPage);
          const selectedOnReload = new Set<number>();
          for (let p = 1; p <= prevSlotCount; p++) {
            if (isPageInActiveSelection(p)) {
              selectedOnReload.add(p);
            }
          }

          const anchor =
            visible && userScrollGen === startUserScrollGen
              ? captureViewportAnchor(loadedDoc.numPages)
              : null;

          let maxSelectedRemoved = 0;
          for (const p of selectedOnReload) {
            if (p > loadedDoc.numPages && isPageInActiveSelection(p) && p > maxSelectedRemoved) {
              maxSelectedRemoved = p;
            }
          }
          const nextRetainedSizes: Record<number, { width: number; height: number }> = {};
          const nextRetainedViewports: Record<number, PageViewport | undefined> = {};
          for (let p = loadedDoc.numPages + 1; p <= maxSelectedRemoved; p++) {
            nextRetainedSizes[p] = getPrevPageSize(p) ?? {
              width: basePageWidth,
              height: basePageHeight,
            };
            nextRetainedViewports[p] = getPrevPageViewport(p);
          }
          const maxKeptPage = Math.max(loadedDoc.numPages, maxSelectedRemoved);

          const canReuseObserver = Boolean(
            visible &&
              intersectionObserver &&
              prevPageCount === loadedDoc.numPages &&
              maxSelectedRemoved === 0 &&
              prevDeferredRemovedMaxPage === 0,
          );
          if (!canReuseObserver) {
            disconnectPageObserver();
            observerLayoutVersion += 1;
          }
          cancelAllInFlightRenders();
          cancelActiveSyncTextLease(false);
          disposeAllPendingCommits();
          if (!canReuseObserver) {
            nearPages.clear();
            for (const p of preservedVisible) {
              nearPages.add(p);
            }
          } else if (nearPages.size === 0) {
            for (const p of preservedVisible) {
              nearPages.add(p);
            }
          }
          clearSharpenTimer();
          rasteredScaleByPage.clear();
          rasteredQualityByPage.clear();
          renderedScaleByPage.clear();
          pageTextDataCache.clear();
          selectedProtectedPages.clear();
          pointerDownInfo = null;
          failedPages.clear();
          measuredPageViewports.clear();
          deferredReloadPages.clear();
          for (const [p, vp] of preMeasured.entries()) {
            measuredPageViewports.set(p, vp);
          }
          for (const p of selectedOnReload) {
            if (p >= 1 && p <= loadedDoc.numPages && getPrevPageSize(p)) {
              deferredReloadPages.add(p);
            }
          }
          renderedPageScales = {};
          for (const key of Object.keys(committedTextGeom)) {
            const p = Number(key);
            if (p > maxKeptPage) {
              delete committedTextGeom[p];
              delete committedTextRotations[p];
              delete committedTextDocVersions[p];
            }
          }
          failedBucketKey = '';
          hasFailedPages = false;

          const oldDoc = currentDoc;
          currentDoc = loadedDoc;
          transferredOwnership = true;
          activePages.clear();
          activePages = nextActivePages;
          if (oldDoc) {
            textExtractor.disposeDocument(oldDoc);
            queueDeferredDestroyDoc(oldDoc);
          }

          const w = firstViewport.width > 0 ? firstViewport.width : 612;
          const h = firstViewport.height > 0 ? firstViewport.height : 792;
          basePageWidth = w;
          basePageHeight = h;
          retainedRemovedPageSizes = nextRetainedSizes;
          retainedRemovedPageViewports = nextRetainedViewports;
          deferredRemovedMaxPage = maxSelectedRemoved;
          pageCount = loadedDoc.numPages;

          const nextSizes: Array<{ width: number; height: number }> = [];
          const nextViewports: Array<PageViewport | undefined> = [];
          for (let p = 1; p <= loadedDoc.numPages; p++) {
            const carriedSize = getPrevPageSize(p);
            if (selectedOnReload.has(p) && carriedSize) {
              nextSizes.push({ ...carriedSize });
              nextViewports.push(getPrevPageViewport(p) ?? firstViewport);
              continue;
            }
            const measuredVp = preMeasured.get(p);
            if (measuredVp && measuredVp.width > 0 && measuredVp.height > 0) {
              nextSizes.push({ width: measuredVp.width, height: measuredVp.height });
              nextViewports.push(measuredVp);
            } else if (carriedSize) {
              nextSizes.push({ ...carriedSize });
              nextViewports.push(getPrevPageViewport(p) ?? firstViewport);
            } else {
              nextSizes.push({ width: w, height: h });
              nextViewports.push(firstViewport);
            }
          }
          const geometryStable =
            canReuseObserver &&
            anchor !== null &&
            anchor.page <= nextSizes.length &&
            nextSizes.slice(0, anchor.page).every((sz, idx) => {
              const prev = prevSizes[idx];
              return (
                Boolean(prev) &&
                Math.abs(sz.width - prev.width) <= 0.5 &&
                Math.abs(sz.height - prev.height) <= 0.5
              );
            });
          pageBaseSizes = nextSizes;
          pageBaseViewports = nextViewports;
          pdfRenderError = null;
          const prevDocVersion = docVersion;
          if (
            prevDocVersion > 0 &&
            livePreview &&
            typeof window !== 'undefined' &&
            (window.devicePixelRatio || 1) > 1.1
          ) {
            preferDraftDprDocVersion = myLoadSeq;
            sharpenPromotedForDoc = false;
          } else {
            preferDraftDprDocVersion = 0;
            sharpenPromotedForDoc = true;
          }
          docVersion = myLoadSeq;
          loadedPdfId = targetPdfId;
          onpdfLoaded?.(targetPdfId);
          if (canReuseObserver) {
            pumpRenderQueue();
          }

          if (pendingSyncTarget && pendingSyncTarget.pdfId === targetPdfId) {
            const queued = pendingSyncTarget;
            pendingSyncTarget = null;
            if (
              (!queued.isCurrent || queued.isCurrent()) &&
              (!queued.gentle ||
                (livePreview && liveFollowCursor && queued.gentleSeq === gentleFollowSeq))
            ) {
              void scrollToSyncTarget(queued.page, queued.rects, queued.pdfId, {
                gentle: queued.gentle,
                viewportRect: queued.viewportRect,
                isCurrent: queued.isCurrent,
              });
            }
          } else if (
            !geometryStable &&
            anchor &&
            !activeSyncAnchor &&
            visible &&
            userScrollGen === startUserScrollGen
          ) {
            const storedAnchor = {
              loadSeq: myLoadSeq,
              ...anchor,
              userScrollGen: startUserScrollGen,
              expiresAt: Date.now() + 2500,
            };
            reloadScrollAnchor = storedAnchor;
            await tick();
            if (
              !unmounted &&
              myLoadSeq === loadSeq &&
              docVersion === myLoadSeq &&
              reloadScrollAnchor === storedAnchor &&
              userScrollGen === storedAnchor.userScrollGen &&
              !activeSyncAnchor &&
              visible
            ) {
              restoreScrollAnchor(storedAnchor);
            }
          }
        } catch (err) {
          if (activeLoadHandle === loadHandle) {
            activeLoadHandle = null;
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          if (
            pdfWorker?.destroyed ||
            /worker\b.*\b(?:destroyed|terminated)|\b(?:destroyed|terminated)\b.*\bworker/i.test(
              errMsg,
            )
          ) {
            if (pdfWorker && !pdfWorker.destroyed) {
              try {
                pdfWorker.destroy();
              } catch {
                // Ignore cleanup errors on failed worker
              }
            }
            pdfWorker = null;
          }
          if (!unmounted && myLoadSeq === loadSeq) {
            loadedPdfId = 0;
            pendingSyncTarget = null;
            reloadScrollAnchor = null;
            pdfRenderError = errMsg;
            onpdfLoaded?.(0);
          }
        } finally {
          if (!transferredOwnership) {
            await loadHandle.cancel();
            if (loadedDoc) {
              await destroyDoc(loadedDoc);
            }
          }
        }
      })();
    });
  });

  // Pause rendering when hidden; reconnect observer and resume rendering when visible or docVersion changes
  $effect(() => {
    if (isStale || !visible) {
      jumpSeq += 1;
      cancelActiveSyncTextLease(false);
      activeSyncAnchor = null;
      pendingSyncTarget = null;
    }
  });

  $effect(() => {
    if (!livePreview || !liveFollowCursor) {
      cancelPendingFollow();
    }
  });

  function measureViewportWidth(vp: HTMLDivElement | undefined): number {
    return vp ? Math.round(vp.clientWidth) : 0;
  }

  $effect(() => {
    const layoutVer = observerLayoutVersion;
    const isVis = visible;
    const vp = viewportEl;
    untrack(() => {
      if (!isVis) {
        disconnectPageObserver();
        cancelAllInFlightRenders();
        return;
      }
      const w = measureViewportWidth(vp);
      if (w > 40 && containerWidth !== w) {
        containerWidth = w;
      }
      if (layoutVer >= 0 && currentDoc && pageCount > 0) {
        void setupPageObserver();
      }
    });
  });

  // Promote draft-DPR Live Preview pages to full HiDPI quality once idle, or immediately if Live Preview turns off
  $effect(() => {
    const isLive = livePreview;
    const compiling = isCompiling;
    const stale = isStale;
    const isVis = visible;
    const ver = docVersion;
    untrack(() => {
      if (ver <= 0) return;
      if (!isLive && preferDraftDprDocVersion === ver && !sharpenPromotedForDoc) {
        clearSharpenTimer();
        sharpenPromotedForDoc = true;
        pumpRenderQueue();
        return;
      }
      if (compiling || stale || !isVis) {
        clearSharpenTimer();
        return;
      }
      maybeScheduleSharpen();
    });
  });

  // Re-pump virtualized render queue whenever effective zoom scale changes
  $effect(() => {
    const scale = effectiveScale;
    const isVis = visible;
    const ver = docVersion;
    untrack(() => {
      if (scale > 0 && isVis && ver > 0 && currentDoc && pageCount > 0) {
        pumpRenderQueue();
      }
    });
  });

  onMount(() => {
    ensurePdfWorker();
    const initialW = measureViewportWidth(viewportEl);
    if (initialW > 40) {
      containerWidth = initialW;
    }

    const resizeObserver = new ResizeObserver(() => {
      const width = measureViewportWidth(viewportEl);
      if (width <= 40 || width === containerWidth) return;
      if (resizeTimer !== undefined) {
        clearTimeout(resizeTimer);
      }
      resizeTimer = setTimeout(() => {
        const latestW = measureViewportWidth(viewportEl);
        if (latestW > 40 && latestW !== containerWidth) {
          containerWidth = latestW;
        }
      }, 80);
    });

    const onViewportInteract = () => {
      userScrollGen += 1;
      reloadScrollAnchor = null;
    };

    const onViewportKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'PageUp' ||
        e.key === 'PageDown' ||
        e.key === 'Home' ||
        e.key === 'End' ||
        e.key === ' '
      ) {
        userScrollGen += 1;
        reloadScrollAnchor = null;
      }
    };

    const onSelectionChange = () => {
      if (unmounted) return;
      let touchedPending = false;
      for (const [p, entry] of Array.from(pendingPageCommits.entries())) {
        if (!isPageInActiveSelection(p)) {
          pendingPageCommits.delete(p);
          delete deferredPageFlags[p];
          touchedPending = true;
          if (entry.docVersion === docVersion && entry.scale === effectiveScale && p <= pageCount) {
            if (!entry.rasterApplied && entry.rasterCanvas) {
              paintCanvasFromScratch(p, entry.rasterCanvas, entry.pixelWidth, entry.pixelHeight, true);
              entry.rasterCanvas = null;
              deferredReloadPages.delete(p);
              applyPageViewportMetadata(p, entry.baseViewport);
              if (!entry.textReady) {
                if (renderedScaleByPage.get(p) !== entry.scale) {
                  renderedScaleByPage.delete(p);
                  delete renderedPageScales[p];
                }
                clearStaleTextLayerForDoc(p, docVersion);
              }
            } else if (entry.rasterCanvas) {
              entry.rasterCanvas.width = 0;
              entry.rasterCanvas.height = 0;
              entry.rasterCanvas = null;
            }
            if (entry.textReady) {
              deferredReloadPages.delete(p);
              applyPageViewportMetadata(p, entry.baseViewport);
              applyTextLayerPayload(p, entry.scale, entry.userUnit, entry.payload);
              committedTextDocVersions[p] = docVersion;
              if (entry.textData) {
                pageTextDataCache.set(p, entry.textData);
              } else {
                pageTextDataCache.delete(p);
              }
              renderedScaleByPage.set(p, entry.scale);
              renderedPageScales[p] = entry.scale;
            } else {
              clearStaleTextLayerForDoc(p, docVersion);
            }
          } else {
            if (entry.rasterCanvas) {
              entry.rasterCanvas.width = 0;
              entry.rasterCanvas.height = 0;
              entry.rasterCanvas = null;
            }
            if (entry.docVersion === docVersion && renderedScaleByPage.get(p) === entry.scale) {
              renderedScaleByPage.delete(p);
              delete renderedPageScales[p];
            }
          }
        }
      }
      for (const p of Array.from(deferredReloadPages)) {
        if (!isPageInActiveSelection(p) && !pendingPageCommits.has(p)) {
          deferredReloadPages.delete(p);
          if (p <= pageCount) {
            const vp = measuredPageViewports.get(p);
            if (vp) {
              applyPageViewportMetadata(p, vp);
            }
          }
          touchedPending = true;
        }
      }
      let releasedRemoved = false;
      if (deferredRemovedMaxPage > pageCount) {
        let maxStillSelectedRemoved = 0;
        for (let p = pageCount + 1; p <= deferredRemovedMaxPage; p++) {
          if (isPageInActiveSelection(p)) {
            maxStillSelectedRemoved = p;
          }
        }
        const nextLimit = Math.max(pageCount, maxStillSelectedRemoved);
        if (maxStillSelectedRemoved < deferredRemovedMaxPage) {
          releasedRemoved = true;
          for (let p = nextLimit + 1; p <= deferredRemovedMaxPage; p++) {
            releaseCanvasMemory(p);
            delete retainedRemovedPageSizes[p];
            delete retainedRemovedPageViewports[p];
          }
          deferredRemovedMaxPage = maxStillSelectedRemoved;
        }
      }
      let releasedProtected = false;
      for (const p of selectedProtectedPages) {
        if (!isPageInActiveSelection(p)) {
          releasedProtected = true;
          break;
        }
      }
      let needsSharpenPump = false;
      if (preferDraftDprDocVersion === docVersion && sharpenPromotedForDoc) {
        for (const p of nearPages) {
          if (
            rasteredScaleByPage.get(p) === effectiveScale &&
            rasteredQualityByPage.get(p) === 'draft' &&
            !inFlightRasters.has(p) &&
            !isPageInActiveSelection(p)
          ) {
            needsSharpenPump = true;
            break;
          }
        }
      }
      if (touchedPending || releasedProtected || releasedRemoved || needsSharpenPump) {
        evictDistantPages();
        pumpRenderQueue();
      }
    };

    document.addEventListener('selectionchange', onSelectionChange);

    if (viewportEl) {
      resizeObserver.observe(viewportEl);
      viewportEl.addEventListener('wheel', onViewportInteract, { passive: true });
      viewportEl.addEventListener('pointerdown', onViewportInteract);
      viewportEl.addEventListener('touchstart', onViewportInteract, { passive: true });
      viewportEl.addEventListener('keydown', onViewportKeyDown);
    }

    return () => {
      unmounted = true;
      if (resizeTimer !== undefined) {
        clearTimeout(resizeTimer);
      }
      if (pendingDestroyTimer !== undefined) {
        clearTimeout(pendingDestroyTimer);
        pendingDestroyTimer = undefined;
      }
      clearSharpenTimer();
      document.removeEventListener('selectionchange', onSelectionChange);
      viewportEl?.removeEventListener('wheel', onViewportInteract);
      viewportEl?.removeEventListener('pointerdown', onViewportInteract);
      viewportEl?.removeEventListener('touchstart', onViewportInteract);
      viewportEl?.removeEventListener('keydown', onViewportKeyDown);
      resizeObserver.disconnect();
      disconnectPageObserver();
      cancelAllInFlightRenders();
      cancelActiveSyncTextLease(false);
      disposeAllPendingCommits();
      const loadCancelPromise = activeLoadHandle ? activeLoadHandle.cancel() : Promise.resolve();
      activeLoadHandle = null;
      textExtractor.disposeAll();
      activePages.clear();
      const docsToDestroy: PDFDocumentProxy[] = [...pendingDestroyDocs];
      pendingDestroyDocs.clear();
      const docToDestroy = currentDoc;
      currentDoc = null;
      if (docToDestroy) {
        docsToDestroy.push(docToDestroy);
      }
      const workerToDestroy = pdfWorker;
      pdfWorker = null;
      clearPdfScratchCanvasPool();
      void Promise.allSettled([
        ...docsToDestroy.map((doc) => destroyDoc(doc)),
        loadCancelPromise,
      ]).finally(() => {
        try {
          workerToDestroy?.destroy();
        } catch {
          // Ignore worker destroy errors on unmount
        }
      });
    };
  });

  function zoomOut(): void {
    const next = Math.max(MIN_SCALE, Number((effectiveScale - ZOOM_STEP).toFixed(2)));
    manualScale = next;
    zoomMode = 'manual';
  }

  function zoomIn(): void {
    const next = Math.min(MAX_SCALE, Number((effectiveScale + ZOOM_STEP).toFixed(2)));
    manualScale = next;
    zoomMode = 'manual';
  }

  function zoom100(): void {
    manualScale = 1.0;
    zoomMode = 'manual';
  }

  function zoomFitWidth(): void {
    zoomMode = 'fit';
  }

  function retryFailedPages(): void {
    failedPages.clear();
    hasFailedPages = false;
    pdfRenderError = null;
    pumpRenderQueue();
  }

  let hasIncompleteMediaBoxes = $derived(
    mediaBoxesIncomplete ||
      (pageCount > 0 && pageMediaBoxes.length !== pageCount) ||
      pageMediaBoxes.some((b) => b === null),
  );

  function getPageMediaBox(pageNum: number): [number, number, number, number] | null {
    if (hasIncompleteMediaBoxes || pageMediaBoxes.length !== pageCount) {
      return null;
    }
    return pageMediaBoxes[pageNum - 1] ?? null;
  }

  function transformRectForPage(rect: SyncTexRect, pageNum: number): SyncTexRect {
    const baseVp = measuredPageViewports.get(pageNum) ?? pageBaseViewports[pageNum - 1];
    if (baseVp) {
      return syncTexRectToViewportRect(
        rect,
        baseVp.clone({ scale: effectiveScale }),
        getPageMediaBox(pageNum),
      );
    }
    return {
      left: rect.left * effectiveScale,
      top: rect.top * effectiveScale,
      width: rect.width * effectiveScale,
      height: rect.height * effectiveScale,
    };
  }

  /**
   * Resolve cached or on-demand unscaled text span geometry, base viewport, and MediaBox for a page.
   */
  export async function getPageTextContext(
    pageNum: number,
    opts?: { gentle?: boolean },
  ): Promise<{
    textData: PdfPageTextData | null;
    baseViewport: PageViewport | null;
    mediaBox: [number, number, number, number] | null;
  } | null> {
    if (unmounted || !currentDoc || loadedPdfId <= 0 || pageNum < 1 || pageNum > pageCount) {
      return null;
    }
    const doc = currentDoc;
    const activeId = loadedPdfId;
    const activeDocVer = docVersion;
    let textData = pageTextDataCache.get(pageNum) ?? null;
    let baseViewport = measuredPageViewports.get(pageNum) ?? null;

    if (!textData || !baseViewport) {
      const cached = textExtractor.getCached(doc, pageNum);
      if (cached) {
        cancelActiveSyncTextLease(false);
        textData = cached.textData;
        baseViewport = cached.baseViewport;
        pageTextDataCache.set(pageNum, cached.textData);
        if (cached.baseViewport.width > 0 && cached.baseViewport.height > 0) {
          measuredPageViewports.set(pageNum, cached.baseViewport);
          if (!isPageDisplayGeometryDeferred(pageNum)) {
            applyPageViewportMetadata(pageNum, cached.baseViewport);
          }
        }
      } else {
        const prevSync = activeSyncTextLease;
        const lease = textExtractor.acquire(doc, pageNum, { priority: 'high' });
        const myEntry = {
          docVersion: activeDocVer,
          gentle: Boolean(opts?.gentle),
          lease,
        };
        activeSyncTextLease = myEntry;
        if (prevSync && prevSync !== myEntry) {
          prevSync.lease.cancel();
        }
        try {
          const fetched = await lease.promise;
          if (activeSyncTextLease === myEntry) {
            activeSyncTextLease = null;
          }
          if (unmounted || currentDoc !== doc || loadedPdfId !== activeId || !fetched) {
            return null;
          }
          textData = fetched.textData;
          baseViewport = fetched.baseViewport;
          pageTextDataCache.set(pageNum, fetched.textData);
          if (fetched.baseViewport.width > 0 && fetched.baseViewport.height > 0) {
            measuredPageViewports.set(pageNum, fetched.baseViewport);
            if (!isPageDisplayGeometryDeferred(pageNum)) {
              applyPageViewportMetadata(pageNum, fetched.baseViewport);
            }
          }
        } catch {
          if (activeSyncTextLease === myEntry) {
            activeSyncTextLease = null;
          }
          if (unmounted || currentDoc !== doc || loadedPdfId !== activeId) {
            return null;
          }
        }
      }
    } else {
      cancelActiveSyncTextLease(false);
    }

    return {
      textData,
      baseViewport,
      mediaBox: getPageMediaBox(pageNum),
    };
  }

  function convertFramePointToSyncTex(
    pageNum: number,
    offsetX: number,
    offsetY: number,
    frameWidth: number,
    frameHeight: number,
  ): { xPt: number; yPt: number; vpX: number; vpY: number } {
    const baseVp = pageBaseViewports[pageNum - 1];
    if (baseVp && frameWidth > 0 && frameHeight > 0) {
      const vpX = (offsetX / frameWidth) * baseVp.width;
      const vpY = (offsetY / frameHeight) * baseVp.height;
      const pt = viewportPointToSyncTexPoint(vpX, vpY, baseVp, getPageMediaBox(pageNum));
      return { xPt: pt.xPt, yPt: pt.yPt, vpX, vpY };
    }
    const baseSize = pageBaseSizes[pageNum - 1] ?? {
      width: basePageWidth,
      height: basePageHeight,
    };
    const scaleX = frameWidth > 0 ? frameWidth / baseSize.width : effectiveScale;
    const scaleY = frameHeight > 0 ? frameHeight / baseSize.height : effectiveScale;
    const safeScaleX = scaleX > 0 ? scaleX : effectiveScale;
    const safeScaleY = scaleY > 0 ? scaleY : effectiveScale;
    const vpX = offsetX / safeScaleX;
    const vpY = offsetY / safeScaleY;
    return {
      xPt: vpX,
      yPt: vpY,
      vpX,
      vpY,
    };
  }

  function handlePageSyncEvent(pageNum: number, event: MouseEvent): void {
    if (
      !hasSyncTex ||
      !oninverseSync ||
      loadedPdfId <= 0 ||
      loadedPdfId !== pdfId ||
      pageNum > pageCount ||
      Boolean(deferredPageFlags[pageNum]) ||
      renderedPageScales[pageNum] !== effectiveScale
    ) {
      return;
    }
    const frame = frameEls[pageNum];
    if (!frame) return;
    const bounds = frame.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;

    const { xPt, yPt, vpX, vpY } = convertFramePointToSyncTex(
      pageNum,
      event.clientX - bounds.left,
      event.clientY - bounds.top,
      bounds.width,
      bounds.height,
    );
    oninverseSync({ page: pageNum, xPt, yPt, vpX, vpY, fromKeyboard: false });
  }

  function syncPageCenterToSource(pageNum: number): void {
    if (
      !hasSyncTex ||
      !oninverseSync ||
      loadedPdfId <= 0 ||
      loadedPdfId !== pdfId ||
      pageNum > pageCount ||
      Boolean(deferredPageFlags[pageNum]) ||
      renderedPageScales[pageNum] !== effectiveScale
    ) {
      return;
    }
    const frame = frameEls[pageNum];
    if (!frame) return;
    const bounds = frame.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;

    let offsetX = bounds.width * 0.5;
    let offsetY = bounds.height * 0.35;
    if (viewportEl) {
      const vpRect = viewportEl.getBoundingClientRect();
      const visTop = Math.max(bounds.top, vpRect.top);
      const visBottom = Math.min(bounds.bottom, vpRect.bottom);
      const visLeft = Math.max(bounds.left, vpRect.left);
      const visRight = Math.min(bounds.right, vpRect.right);
      if (visBottom > visTop) {
        offsetY = (visTop + visBottom) * 0.5 - bounds.top;
      }
      if (visRight > visLeft) {
        offsetX = (visLeft + visRight) * 0.5 - bounds.left;
      }
    }

    const { xPt, yPt, vpX, vpY } = convertFramePointToSyncTex(
      pageNum,
      offsetX,
      offsetY,
      bounds.width,
      bounds.height,
    );
    oninverseSync({ page: pageNum, xPt, yPt, vpX, vpY, fromKeyboard: true });
  }

  function findBestVisiblePage(): number | null {
    if (pageCount <= 0 || !viewportEl) return null;
    const vpRect = viewportEl.getBoundingClientRect();
    let bestPage: number | null = null;
    let bestOverlap = -1;

    for (let p = 1; p <= pageCount; p++) {
      if (deferredPageFlags[p] || renderedPageScales[p] !== effectiveScale) continue;
      const frame = frameEls[p];
      if (!frame) continue;
      const r = frame.getBoundingClientRect();
      const overlap = Math.min(r.bottom, vpRect.bottom) - Math.max(r.top, vpRect.top);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestPage = p;
      }
    }
    return bestPage;
  }

  function syncVisibleViewportToSource(): void {
    const pageNum = findBestVisiblePage();
    if (pageNum !== null) {
      syncPageCenterToSource(pageNum);
    }
  }

  function scrollFrameRectIntoView(
    page: number,
    rects: ReadonlyArray<SyncTexRect>,
    behavior: ScrollBehavior,
    gentle = false,
    viewportRect?: SyncTexRect,
  ): void {
    const vp = viewportEl;
    const frame = frameEls[page];
    if (!vp || !frame) return;

    const vpRect = vp.getBoundingClientRect();
    const frameRect = frame.getBoundingClientRect();
    const targetBox = viewportRect
      ? {
          left: viewportRect.left * effectiveScale,
          top: viewportRect.top * effectiveScale,
          width: viewportRect.width * effectiveScale,
          height: viewportRect.height * effectiveScale,
        }
      : rects.length > 0
        ? transformRectForPage(rects[0], page)
        : null;

    if (gentle && vp.clientHeight > 0 && vp.clientWidth > 0) {
      const boxTopInVp =
        frameRect.top - vpRect.top + (targetBox ? targetBox.top : frameRect.height * 0.35);
      const boxHeight = targetBox ? Math.max(8, targetBox.height) : 14;
      const boxLeftInVp =
        frameRect.left - vpRect.left + (targetBox ? targetBox.left : frameRect.width * 0.5);
      const boxWidth = targetBox ? Math.max(8, targetBox.width) : 8;

      const gentleTarget = computeGentleScrollTarget({
        scrollTop: vp.scrollTop,
        scrollLeft: vp.scrollLeft,
        clientHeight: vp.clientHeight,
        clientWidth: vp.clientWidth,
        scrollWidth: vp.scrollWidth,
        boxTopInVp,
        boxHeight,
        boxLeftInVp,
        boxWidth,
      });

      if (gentleTarget.changed) {
        vp.scrollTo({
          top: gentleTarget.top,
          left: gentleTarget.left,
          behavior,
        });
      }
      return;
    }

    const targetCenterYInFrame = targetBox
      ? targetBox.top + targetBox.height / 2
      : frameRect.height * 0.35;
    const targetTop =
      vp.scrollTop + (frameRect.top - vpRect.top) + targetCenterYInFrame - vp.clientHeight * 0.35;

    let targetLeft = vp.scrollLeft;
    if (vp.scrollWidth > vp.clientWidth + 2) {
      const boxLeft =
        vp.scrollLeft + (frameRect.left - vpRect.left) + (targetBox ? targetBox.left : frameRect.width * 0.5);
      const boxWidth = targetBox ? targetBox.width : 0;
      const boxRight = boxLeft + boxWidth;
      const visLeft = vp.scrollLeft + 24;
      const visRight = vp.scrollLeft + vp.clientWidth - 24;
      if (boxLeft < visLeft || boxRight > visRight) {
        targetLeft = Math.max(0, boxLeft + boxWidth / 2 - vp.clientWidth * 0.5);
      }
    }

    vp.scrollTo({
      top: Math.max(0, targetTop),
      left: Math.max(0, targetLeft),
      behavior,
    });
  }

  export async function scrollToSyncTarget(
    page: number,
    rects: ReadonlyArray<SyncTexRect>,
    targetPdfId?: number,
    scrollOpts?: { gentle?: boolean; viewportRect?: SyncTexRect; isCurrent?: () => boolean },
  ): Promise<void> {
    if (unmounted || !visible || isStale || (scrollOpts?.isCurrent && !scrollOpts.isCurrent())) {
      return;
    }
    const gentle = Boolean(scrollOpts?.gentle);
    if (gentle && (!livePreview || !liveFollowCursor)) {
      return;
    }
    const myGentleSeq = ++gentleFollowSeq;
    reloadScrollAnchor = null;

    if (targetPdfId !== undefined && loadedPdfId !== targetPdfId) {
      pendingSyncTarget = {
        pdfId: targetPdfId,
        page,
        rects,
        gentle,
        gentleSeq: myGentleSeq,
        viewportRect: scrollOpts?.viewportRect,
        isCurrent: scrollOpts?.isCurrent,
      };
      return;
    }

    const doc = currentDoc;
    const activeLoadedPdfId = loadedPdfId;
    if (!doc || activeLoadedPdfId <= 0 || page < 1 || page > pageCount) {
      return;
    }

    const myJumpSeq = ++jumpSeq;
    const isCurrentValid = () => !scrollOpts?.isCurrent || scrollOpts.isCurrent();
    const isFollowStillValid = () =>
      (!gentle || (livePreview && liveFollowCursor && myGentleSeq === gentleFollowSeq)) &&
      isCurrentValid();

    for (let p = Math.max(1, page - 1); p <= Math.min(pageCount, page + 1); p++) {
      nearPages.add(p);
    }
    pumpRenderQueue();

    const pagesToMeasure = new Set<number>([page]);
    const measureLimit = Math.min(page, 25);
    for (let p = 1; p <= measureLimit; p++) {
      pagesToMeasure.add(p);
    }

    let measuredChanged = false;
    for (const p of pagesToMeasure) {
      if (measuredPageViewports.has(p)) continue;
      try {
        const vp = await getPdfPageViewport(doc, p);
        if (
          unmounted ||
          currentDoc !== doc ||
          loadedPdfId !== activeLoadedPdfId ||
          myJumpSeq !== jumpSeq ||
          !isFollowStillValid() ||
          isStale ||
          !visible
        ) {
          return;
        }
        if (vp.width > 0 && vp.height > 0) {
          measuredPageViewports.set(p, vp);
          if (!isPageDisplayGeometryDeferred(p)) {
            const prevVp = pageBaseViewports[p - 1];
            if (!viewportsMatch(prevVp, vp)) {
              pageBaseViewports[p - 1] = vp;
              measuredChanged = true;
            }
            const prev = pageBaseSizes[p - 1];
            if (
              !prev ||
              Math.abs(prev.width - vp.width) > 0.5 ||
              Math.abs(prev.height - vp.height) > 0.5
            ) {
              pageBaseSizes[p - 1] = { width: vp.width, height: vp.height };
              measuredChanged = true;
            }
          }
        }
      } catch {
        // Ignore single-page measurement failures
      }
    }

    if (measuredChanged || nearPages.size > 0) {
      await tick();
      if (
        unmounted ||
        currentDoc !== doc ||
        loadedPdfId !== activeLoadedPdfId ||
        myJumpSeq !== jumpSeq ||
        !isFollowStillValid() ||
        isStale ||
        !visible
      ) {
        return;
      }
    }

    if (!isFollowStillValid() || myJumpSeq !== jumpSeq) {
      return;
    }

    activeSyncAnchor = {
      pdfId: activeLoadedPdfId,
      jumpSeq: myJumpSeq,
      page,
      rects,
      gentle,
      gentleSeq: gentle ? myGentleSeq : undefined,
      viewportRect: scrollOpts?.viewportRect,
      isCurrent: scrollOpts?.isCurrent,
      expiresAt: Date.now() + 2500,
    };
    scrollFrameRectIntoView(page, rects, 'smooth', gentle, scrollOpts?.viewportRect);
  }

  let hasAnySyncReadyPage = $derived.by(() => {
    for (let p = 1; p <= pageCount; p++) {
      if (!deferredPageFlags[p] && renderedPageScales[p] === effectiveScale) {
        return true;
      }
    }
    return false;
  });
</script>

<div class="pdf-preview" data-testid="pdf-preview">
  <div class="pdf-toolbar">
    <div class="pdf-toolbar-left">
      {#if pageCount > 0}
        <span class="pill" data-testid="pdf-page-count">
          {pageCount} {pageCount === 1 ? 'page' : 'pages'}
        </span>
      {:else}
        <span class="pill">No PDF yet</span>
      {/if}

      {#if hasSyncTex && loadedPdfId > 0 && loadedPdfId === pdfId && pageCount > 0}
        <span
          class={`pill ${hasIncompleteMediaBoxes ? 'warn' : 'ok'}`}
          data-testid="synctex-pill"
          title={hasIncompleteMediaBoxes
            ? 'SyncTeX ready, though uncropped PDF page boxes could not be extracted — sync geometry may be approximate on cropped pages'
            : 'SyncTeX ready — Ctrl/Cmd-click, press Enter, or use Sync → Source to jump to source'}
        >
          {hasIncompleteMediaBoxes ? 'SyncTeX (approx)' : 'SyncTeX'}
        </span>
        <button
          type="button"
          class="ctrl-btn compact"
          data-testid="pdf-sync-source-btn"
          disabled={!hasAnySyncReadyPage}
          title="Jump from the visible PDF center back to LaTeX source"
          onclick={syncVisibleViewportToSource}
        >
          Sync → Source
        </button>
      {/if}

      {#if livePreview}
        <button
          type="button"
          class="ctrl-btn compact"
          class:active={liveFollowCursor}
          aria-pressed={liveFollowCursor}
          data-testid="live-follow-toggle"
          title="Follow cursor in New .tex via SyncTeX during Live Preview"
          onclick={() => ontoggleLiveFollow?.(!liveFollowCursor)}
        >
          Follow
        </button>
      {/if}

      {#if isTransientLiveError && compileError && pageCount > 0}
        <button
          type="button"
          class="pill err live-err-pill"
          data-testid="pdf-live-error-pill"
          title={isDraftPdf
            ? `Showing single-pass draft PDF (final build failed): ${compileError}`
            : `Live compile error (showing last valid PDF): ${compileError}`}
          onclick={onopenDiagnostics}
        >
          {liveErrorLabel}
        </button>
        {#if onretryCompile && !isCompiling}
          <button
            type="button"
            class="ctrl-btn compact"
            data-testid="pdf-live-retry-btn"
            title="Retry full PDF compilation"
            onclick={onretryCompile}
          >
            Retry
          </button>
        {/if}
      {/if}
      <span class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="pdf-live-error-status">
        {isTransientLiveError && compileError && pageCount > 0 ? `${liveErrorLabel}: ${compileError}` : ''}
      </span>

      {#if isStale && pageCount > 0}
        <span
          class="pill warn"
          data-testid="pdf-stale-pill"
          title="Source or options changed since this PDF was compiled"
        >
          Stale preview
        </span>
      {/if}

      {#if isCompiling || busyTexStage === 'compiling'}
        <span class="pill info" data-testid="pdf-compiling-pill">
          <span class="pulse-dot"></span>
          Compiling PDF…
        </span>
      {:else if busyTexStage === 'loading'}
        <span class="pill info" data-testid="pdf-loading-pill">
          <span class="pulse-dot"></span>
          {busyTexDetail || 'Loading TeX engine…'}
        </span>
      {/if}
    </div>

    <div class="pdf-zoom-controls">
      <button
        type="button"
        class="ctrl-btn compact"
        title="Zoom out"
        aria-label="Zoom out"
        disabled={pageCount === 0 || effectiveScale <= MIN_SCALE}
        onclick={zoomOut}
      >
        −
      </button>
      <button
        type="button"
        class="ctrl-btn compact mono"
        class:active={zoomMode === 'manual' && zoomPercent === 100}
        aria-pressed={zoomMode === 'manual' && zoomPercent === 100}
        title="Reset zoom to 100%"
        disabled={pageCount === 0}
        onclick={zoom100}
      >
        {zoomPercent}%
      </button>
      <button
        type="button"
        class="ctrl-btn compact"
        title="Zoom in"
        aria-label="Zoom in"
        disabled={pageCount === 0 || effectiveScale >= MAX_SCALE}
        onclick={zoomIn}
      >
        +
      </button>
      <button
        type="button"
        class="ctrl-btn compact"
        class:active={zoomMode === 'fit'}
        aria-pressed={zoomMode === 'fit'}
        title="Fit page to panel width"
        disabled={pageCount === 0}
        onclick={zoomFitWidth}
      >
        Fit Width
      </button>
    </div>
  </div>

  {#if !isTransientLiveError && compileError && pageCount > 0}
    <div class="non-destructive-error" role="alert" data-testid="pdf-compile-error-banner">
      <div class="err-summary">
        <strong>Compile failed</strong> ({isDraftPdf ? 'showing previous draft PDF' : 'showing previous PDF'}): {compileError}
      </div>
      <div class="status-actions">
        {#if onretryCompile && !isCompiling}
          <button type="button" class="ctrl-btn compact" onclick={onretryCompile}>
            Retry
          </button>
        {/if}
        {#if onopenDiagnostics}
          <button type="button" class="ctrl-btn compact" onclick={onopenDiagnostics}>
            View Diagnostics
          </button>
        {/if}
      </div>
    </div>
  {/if}

  {#if pdfRenderError}
    <div class="non-destructive-error" role="alert">
      <div class="err-summary">
        <strong>PDF render error:</strong> {pdfRenderError}
      </div>
      {#if hasFailedPages}
        <button type="button" class="ctrl-btn compact" onclick={retryFailedPages}>
          Retry
        </button>
      {/if}
    </div>
  {/if}

  <div class="pdf-viewport" bind:this={viewportEl}>
    {#if pageCount > 0 || deferredRemovedMaxPage > 0}
      <div class="pages-stack" class:recompiling={isCompiling && !livePreview}>
        {#each Array.from({ length: Math.max(pageCount, deferredRemovedMaxPage) }, (_, idx) => idx + 1) as pageNum (pageNum)}
          {@const isRemovedRetained = pageNum > pageCount}
          {@const baseSize = !isRemovedRetained
            ? (pageBaseSizes[pageNum - 1] ?? {
                width: basePageWidth,
                height: basePageHeight,
              })
            : (retainedRemovedPageSizes[pageNum] ?? {
                width: basePageWidth,
                height: basePageHeight,
              })}
          {@const frameW = Math.max(1, Math.round(baseSize.width * effectiveScale))}
          {@const frameH = Math.max(1, Math.round(baseSize.height * effectiveScale))}
          {@const pageUserUnit =
            (!isRemovedRetained
              ? pageBaseViewports[pageNum - 1]?.userUnit
              : retainedRemovedPageViewports[pageNum]?.userUnit) ?? 1}
          {@const committedGeom = committedTextGeom[pageNum]}
          {@const textScaleFactor = committedGeom?.scale ?? effectiveScale}
          {@const textUserUnit = committedGeom?.userUnit ?? pageUserUnit}
          {@const textZoomTransform = buildTextLayerZoomTransform(pageNum)}
          {@const isPageSyncReady =
            !isRemovedRetained &&
            Boolean(
              hasSyncTex &&
                loadedPdfId > 0 &&
                loadedPdfId === pdfId &&
                !deferredPageFlags[pageNum] &&
                renderedPageScales[pageNum] === effectiveScale,
            )}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex -->
          <div
            bind:this={frameEls[pageNum]}
            class="pdf-page-frame"
            class:synctex-ready={isPageSyncReady}
            data-page={pageNum}
            role="region"
            tabindex={isPageSyncReady ? 0 : -1}
            aria-label={isPageSyncReady
              ? `PDF page ${pageNum}. Ctrl/Cmd-click or press Enter to jump to LaTeX source`
              : `PDF page ${pageNum}`}
            style:width={`${frameW}px`}
            style:height={`${frameH}px`}
            style:--scale-factor={effectiveScale}
            style:--user-unit={pageUserUnit}
            style:--total-scale-factor={effectiveScale * pageUserUnit}
            style:--scale-round-x="1px"
            style:--scale-round-y="1px"
            title={isPageSyncReady
              ? 'Ctrl/Cmd-click or press Enter to jump to LaTeX source'
              : undefined}
            onpointerdown={(e) => {
              pointerDownInfo = { pageNum, x: e.clientX, y: e.clientY, moved: false };
            }}
            onpointermove={(e) => {
              if (
                pointerDownInfo &&
                pointerDownInfo.pageNum === pageNum &&
                !pointerDownInfo.moved &&
                Math.hypot(e.clientX - pointerDownInfo.x, e.clientY - pointerDownInfo.y) > 4
              ) {
                pointerDownInfo.moved = true;
              }
            }}
            onpointercancel={() => {
              if (pointerDownInfo?.pageNum === pageNum) {
                pointerDownInfo = null;
              }
            }}
            onclick={(e) => {
              if ((e.ctrlKey || e.metaKey) && isPageSyncReady && oninverseSync) {
                const sel = window.getSelection();
                if (
                  (pointerDownInfo?.pageNum === pageNum && pointerDownInfo.moved) ||
                  (sel && !sel.isCollapsed)
                ) {
                  return;
                }
                e.preventDefault();
                window.getSelection()?.removeAllRanges();
                handlePageSyncEvent(pageNum, e);
              }
            }}
            onkeydown={(e) => {
              if (!isPageSyncReady || !oninverseSync) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                syncPageCenterToSource(pageNum);
              } else if (e.key === ' ' && !window.getSelection()?.toString()) {
                e.preventDefault();
                syncPageCenterToSource(pageNum);
              }
            }}
          >
            <canvas bind:this={canvasEls[pageNum]} class="pdf-canvas"></canvas>
            <div
              bind:this={textLayerEls[pageNum]}
              class="pdf-text-layer textLayer"
              data-testid="pdf-text-layer"
              style:--scale-factor={textScaleFactor}
              style:--user-unit={textUserUnit}
              style:--total-scale-factor={textScaleFactor * textUserUnit}
              style:transform={textZoomTransform}
              style:transform-origin={textZoomTransform ? '0 0' : undefined}
            ></div>
            {#if !isRemovedRetained && hasSyncTex && loadedPdfId > 0 && loadedPdfId === pdfId && syncHighlight && syncHighlight.page === pageNum}
              {@const hlBox = syncHighlight.viewportRect
                ? {
                    left: syncHighlight.viewportRect.left * effectiveScale,
                    top: syncHighlight.viewportRect.top * effectiveScale,
                    width: syncHighlight.viewportRect.width * effectiveScale,
                    height: syncHighlight.viewportRect.height * effectiveScale,
                  }
                : syncHighlight.rects.length > 0
                  ? transformRectForPage(syncHighlight.rects[0], pageNum)
                  : null}
              {#if hlBox || syncHighlight.caret}
                {#key syncHighlight.id}
                  <div class="synctex-overlay" aria-hidden="true">
                    {#if hlBox}
                      <div
                        class="synctex-highlight-box"
                        class:subtle={Boolean(syncHighlight.subtle)}
                        data-testid="synctex-highlight"
                        style:left={`${hlBox.left}px`}
                        style:top={`${hlBox.top}px`}
                        style:width={`${hlBox.width}px`}
                        style:height={`${hlBox.height}px`}
                      ></div>
                    {/if}
                    {#if syncHighlight.caret}
                      <div
                        class="synctex-caret"
                        class:horizontal={syncHighlight.caret.width !== undefined}
                        class:subtle={Boolean(syncHighlight.subtle)}
                        data-testid="synctex-caret"
                        style:left={`${syncHighlight.caret.x * effectiveScale}px`}
                        style:top={`${syncHighlight.caret.top * effectiveScale}px`}
                        style:width={syncHighlight.caret.width !== undefined
                          ? `${Math.max(10, syncHighlight.caret.width * effectiveScale)}px`
                          : '2px'}
                        style:height={syncHighlight.caret.width !== undefined
                          ? '2px'
                          : `${Math.max(10, syncHighlight.caret.height * effectiveScale)}px`}
                      ></div>
                    {/if}
                  </div>
                {/key}
              {/if}
            {/if}
          </div>
        {/each}
      </div>
    {:else}
      <div class="empty-state" data-testid="busytex-startup-banner">
        {#if busyTexStage === 'error' || compileError}
          <div class="status-card error-card" role="alert">
            <h3>LaTeX Compilation Failed</h3>
            <p class="mono">{compileError || busyTexDetail || 'TeX engine encountered an error.'}</p>
            <div class="status-actions">
              {#if onopenDiagnostics}
                <button type="button" class="ctrl-btn" onclick={onopenDiagnostics}>
                  Inspect TeX Log
                </button>
              {/if}
              {#if onretryCompile}
                <button type="button" class="ctrl-btn primary" onclick={onretryCompile}>
                  Retry Compile
                </button>
              {/if}
            </div>
          </div>
        {:else}
          <div class="status-card">
            <div class="loader-bar" aria-hidden="true">
              <div class="loader-bar-fill"></div>
            </div>
            <h3>
              {#if busyTexStage === 'loading' || busyTexStage === 'idle'}
                Starting TeX Live in WebAssembly
              {:else}
                Typesetting Marked-Up Diff…
              {/if}
            </h3>
            <p class="status-detail mono">
              {busyTexDetail || 'Preparing BusyTeX worker and TeX Live packages…'}
            </p>
            <p class="status-hint">
              <code>difftexr</code> has already computed the LaTeX diff in WebAssembly. You can
              inspect the <strong>Diff Source</strong> tab while BusyTeX finishes loading.
            </p>
          </div>
        {/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .pdf-preview {
    position: relative;
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    min-height: 0;
    background: var(--canvas-bg);
  }

  .pdf-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: nowrap;
    height: 34px;
    overflow: hidden;
    padding: 4px 10px;
    background: var(--bg);
    border-bottom: 1px solid var(--rule);
    flex-shrink: 0;
  }

  .pdf-toolbar-left,
  .pdf-zoom-controls {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: nowrap;
  }

  .pdf-toolbar-left {
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }

  .pdf-toolbar-left::-webkit-scrollbar {
    display: none;
  }

  .pdf-zoom-controls {
    flex-shrink: 0;
  }

  .pdf-toolbar .pill,
  .pdf-toolbar .ctrl-btn {
    white-space: nowrap;
    flex-shrink: 0;
  }

  .ctrl-btn.compact {
    height: 23px;
    padding: 0 7px;
    font-size: 11.5px;
  }

  .live-err-pill {
    border: 1px solid currentColor;
    cursor: pointer;
    font: inherit;
    font-size: 11px;
    font-weight: 600;
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }

  .live-err-pill:hover {
    filter: brightness(0.95);
  }

  .pulse-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    animation: pulse 1.1s ease-in-out infinite;
  }

  @keyframes pulse {
    0%,
    100% {
      opacity: 0.35;
    }
    50% {
      opacity: 1;
    }
  }

  .non-destructive-error {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 7px 12px;
    background: var(--slower-soft);
    border-bottom: 1px solid var(--rule);
    color: var(--slower);
    font-size: 12.5px;
    flex-shrink: 0;
  }

  .non-destructive-error .status-actions {
    margin-top: 0;
    flex-shrink: 0;
  }

  .err-summary {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .pdf-viewport {
    flex: 1;
    min-height: 0;
    overflow: auto;
    scrollbar-gutter: stable;
    padding: 16px;
    display: flex;
    flex-direction: column;
  }

  .pages-stack {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
    width: max-content;
    margin: 0 auto;
    transition: opacity 0.15s ease;
  }

  .pages-stack.recompiling {
    opacity: 0.92;
  }

  .pdf-page-frame {
    position: relative;
    flex-shrink: 0;
    background: #ffffff;
    box-shadow: var(--shadow-page);
    border-radius: 2px;
    line-height: 0;
    overflow: hidden;
  }

  .pdf-canvas {
    display: block;
    width: 100%;
    height: 100%;
    max-width: none;
  }

  .pdf-page-frame.synctex-ready {
    cursor: text;
  }

  .pdf-page-frame:focus-visible {
    outline: 2px solid var(--bar);
    outline-offset: 2px;
  }

  .pdf-text-layer {
    --csstools-color-scheme--light: initial;
    color-scheme: only light;
    position: absolute;
    text-align: initial;
    inset: 0;
    overflow: clip;
    opacity: 1;
    line-height: 1;
    -webkit-text-size-adjust: none;
    -moz-text-size-adjust: none;
    text-size-adjust: none;
    forced-color-adjust: none;
    transform-origin: 0 0;
    caret-color: CanvasText;
    z-index: 2;
    --min-font-size: 1;
    --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
    --min-font-size-inv: calc(1 / var(--min-font-size));
  }

  .pdf-text-layer:global([data-main-rotation='90']) {
    transform: rotate(90deg) translateY(-100%);
  }

  .pdf-text-layer:global([data-main-rotation='180']) {
    transform: rotate(180deg) translate(-100%, -100%);
  }

  .pdf-text-layer:global([data-main-rotation='270']) {
    transform: rotate(270deg) translateX(-100%);
  }

  .pdf-text-layer :global(span),
  .pdf-text-layer :global(br) {
    color: transparent;
    position: absolute;
    white-space: pre;
    cursor: text;
    transform-origin: 0% 0%;
  }

  .pdf-text-layer > :global(:not(.markedContent)),
  .pdf-text-layer :global(.markedContent span:not(.markedContent)) {
    z-index: 1;
    --font-height: 0;
    font-size: calc(var(--text-scale-factor) * var(--font-height));
    --scale-x: 1;
    --rotate: 0deg;
    transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
  }

  .pdf-text-layer :global(.markedContent) {
    display: contents;
  }

  .pdf-text-layer :global(span[role='img']) {
    -webkit-user-select: none;
    -moz-user-select: none;
    user-select: none;
    cursor: default;
  }

  .pdf-text-layer :global(::-moz-selection) {
    background: rgba(42, 120, 214, 0.28);
  }

  .pdf-text-layer :global(::selection) {
    background: rgba(42, 120, 214, 0.28);
  }

  .pdf-text-layer :global(br::-moz-selection) {
    background: transparent;
  }

  .pdf-text-layer :global(br::selection) {
    background: transparent;
  }

  .synctex-overlay {
    position: absolute;
    inset: 0;
    z-index: 3;
    pointer-events: none;
  }

  .synctex-highlight-box {
    position: absolute;
    border-radius: 3px;
    background: rgba(217, 107, 31, 0.24);
    box-shadow: 0 0 0 1.5px rgba(217, 107, 31, 0.85);
    animation: synctex-pulse 2.6s ease-out forwards;
  }

  .synctex-highlight-box.subtle {
    background: rgba(42, 120, 214, 0.14);
    box-shadow: 0 0 0 1px rgba(42, 120, 214, 0.45);
    animation: synctex-subtle-fade 2.6s ease-out forwards;
  }

  .synctex-caret {
    position: absolute;
    width: 2px;
    margin-left: -1px;
    border-radius: 1px;
    background: #d96b1f;
    box-shadow: 0 0 6px rgba(217, 107, 31, 0.72);
    animation: synctex-caret-pulse 2.6s ease-out forwards;
  }

  .synctex-caret::before {
    content: '';
    position: absolute;
    top: -2.5px;
    left: 50%;
    width: 5px;
    height: 5px;
    transform: translateX(-50%);
    border-radius: 50%;
    background: inherit;
    box-shadow: 0 0 4px rgba(217, 107, 31, 0.65);
  }

  .synctex-caret.horizontal {
    margin-left: 0;
    margin-top: -1px;
  }

  .synctex-caret.horizontal::before {
    top: 50%;
    left: -2.5px;
    transform: translateY(-50%);
  }

  .synctex-caret.subtle {
    background: #2a78d6;
    box-shadow: 0 0 5px rgba(42, 120, 214, 0.55);
    animation: synctex-caret-subtle-fade 2.6s ease-out forwards;
  }

  .synctex-caret.subtle::before {
    box-shadow: 0 0 4px rgba(42, 120, 214, 0.5);
  }

  @keyframes synctex-caret-pulse {
    0% {
      opacity: 0;
      transform: scaleY(0.88);
      background: #2a78d6;
      box-shadow: 0 0 7px rgba(42, 120, 214, 0.85);
    }
    12% {
      opacity: 1;
      transform: scaleY(1);
      background: #d96b1f;
      box-shadow: 0 0 6px rgba(217, 107, 31, 0.75);
    }
    28% {
      opacity: 0.45;
    }
    42% {
      opacity: 1;
    }
    58% {
      opacity: 0.55;
    }
    74% {
      opacity: 1;
    }
    100% {
      opacity: 0;
    }
  }

  @keyframes synctex-caret-subtle-fade {
    0% {
      opacity: 0.95;
    }
    35% {
      opacity: 0.55;
    }
    55% {
      opacity: 0.9;
    }
    75% {
      opacity: 0.75;
    }
    100% {
      opacity: 0;
    }
  }

  @keyframes synctex-subtle-fade {
    0% {
      opacity: 0.9;
    }
    70% {
      opacity: 0.75;
    }
    100% {
      opacity: 0;
    }
  }

  @keyframes synctex-pulse {
    0% {
      opacity: 0;
      transform: scale(0.985);
      background: rgba(42, 120, 214, 0.34);
      box-shadow: 0 0 0 2px rgba(42, 120, 214, 0.95);
    }
    15% {
      opacity: 1;
      transform: scale(1);
      background: rgba(217, 107, 31, 0.28);
      box-shadow: 0 0 0 1.5px rgba(217, 107, 31, 0.9);
    }
    75% {
      opacity: 1;
    }
    100% {
      opacity: 0;
    }
  }

  .empty-state {
    margin: auto;
    width: 100%;
    max-width: 440px;
    padding: 12px;
  }

  .status-card {
    background: var(--surface);
    border: 1px solid var(--rule);
    border-radius: 10px;
    padding: 20px;
    display: grid;
    gap: 10px;
    box-shadow: var(--shadow-sm);
  }

  .status-card h3 {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
    color: var(--fg);
  }

  .status-card p {
    margin: 0;
  }

  .status-detail {
    font-size: 12px;
    color: var(--bar);
    word-break: break-word;
  }

  .status-hint {
    font-size: 12.5px;
    color: var(--muted);
    line-height: 1.45;
  }

  .error-card {
    border-color: var(--slower);
  }

  .error-card h3,
  .error-card p {
    color: var(--slower);
    font-size: 12.5px;
    word-break: break-word;
  }

  .status-actions {
    display: flex;
    gap: 8px;
    margin-top: 4px;
  }

  .loader-bar {
    height: 4px;
    width: 100%;
    border-radius: 999px;
    background: var(--surface-2);
    overflow: hidden;
  }

  .loader-bar-fill {
    height: 100%;
    width: 38%;
    border-radius: 999px;
    background: var(--bar);
    animation: slide 1.35s ease-in-out infinite;
  }

  @keyframes slide {
    0% {
      transform: translateX(-100%);
    }
    100% {
      transform: translateX(300%);
    }
  }
</style>
