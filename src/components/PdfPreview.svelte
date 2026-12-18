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
    type PageTextLease,
    type PageViewport,
  } from '../lib/pdf';
  import type { PageSize } from '../lib/pdf-selection-guard';
  import {
    PDF_MAX_SCALE,
    PDF_MIN_SCALE,
    PDF_ZOOM_STEP,
    PdfRenderCoordinator,
    computeFitWidthScale,
    computeScrollFrameRectTarget,
    computeSyncCenterOffset,
    convertFramePointToSyncTex,
    findBestVisiblePage,
    isSyncTargetCurrent,
    restoreScrollAnchor,
    type ActiveSyncAnchor,
    type PdfDocReadyEvent,
    type PdfRenderMutableState,
    type PendingSyncTarget,
    type ReloadScrollAnchor,
  } from '../lib/pdf-viewport';
  import type {
    BusyTexStage,
    PdfInverseSyncPayload,
    PdfPageTextData,
    PdfSyncHighlight,
    SyncTexRect,
  } from '../lib/types';
  import PdfPageFrame from './PdfPageFrame.svelte';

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

  let viewportEl: HTMLDivElement | undefined = $state();
  const frameEls: Record<number, HTMLDivElement | undefined> = {};
  const pageFrameRefs: Record<number, ReturnType<typeof PdfPageFrame> | undefined> = {};

  let pageCount = $state(0);
  let basePageWidth = $state(612);
  let basePageHeight = $state(792);
  let pageBaseSizes = $state<PageSize[]>([]);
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
  let retainedRemovedPageSizes = $state<Record<number, PageSize>>({});
  let retainedRemovedPageViewports = $state<Record<number, PageViewport | undefined>>({});
  let committedTextGeom = $state<Record<number, { scale: number; userUnit: number }>>({});
  let committedTextRotations = $state<Record<number, string | null>>({});
  let deferredPageFlags = $state<Record<number, boolean>>({});

  let intersectionObserver: IntersectionObserver | null = null;
  let unmounted = false;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let jumpSeq = 0;
  let gentleFollowSeq = 0;
  let userScrollGen = 0;
  let activeSyncTextLease: { docVersion: number; gentle: boolean; lease: PageTextLease } | null =
    null;
  let pendingSyncTarget: PendingSyncTarget | null = null;
  let activeSyncAnchor: ActiveSyncAnchor | null = null;
  let reloadScrollAnchor: ReloadScrollAnchor | null = null;

  let effectiveScale = $derived.by(() =>
    zoomMode === 'manual'
      ? manualScale
      : computeFitWidthScale(containerWidth, basePageWidth, PDF_MIN_SCALE),
  );
  let zoomPercent = $derived(Math.round(effectiveScale * 100));
  let hasIncompleteMediaBoxes = $derived(
    mediaBoxesIncomplete ||
      (pageCount > 0 && pageMediaBoxes.length !== pageCount) ||
      pageMediaBoxes.some((b) => b === null),
  );
  let hasAnySyncReadyPage = $derived.by(() => {
    for (let p = 1; p <= pageCount; p++) {
      if (!deferredPageFlags[p] && renderedPageScales[p] === effectiveScale) return true;
    }
    return false;
  });

  function getPageMediaBox(pageNum: number): [number, number, number, number] | null {
    if (hasIncompleteMediaBoxes || pageMediaBoxes.length !== pageCount) return null;
    return pageMediaBoxes[pageNum - 1] ?? null;
  }

  function disconnectPageObserver(): void {
    if (intersectionObserver) {
      intersectionObserver.disconnect();
      intersectionObserver = null;
    }
  }

  function haltSmoothScroll(): void {
    if (!viewportEl) return;
    viewportEl.scrollTo({ top: viewportEl.scrollTop, left: viewportEl.scrollLeft, behavior: 'auto' });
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
    if (pendingSyncTarget?.gentle) pendingSyncTarget = null;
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
    if (hadActiveOrPending) haltSmoothScroll();
  }

  function scheduleSyncOrReloadScrollAfterRaster(pageNum: number): void {
    const syncState = { livePreview, liveFollowCursor, gentleFollowSeq };
    if (
      activeSyncAnchor &&
      Date.now() < activeSyncAnchor.expiresAt &&
      activeSyncAnchor.pdfId === loadedPdfId &&
      activeSyncAnchor.jumpSeq === jumpSeq &&
      isSyncTargetCurrent(activeSyncAnchor, syncState) &&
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
          isSyncTargetCurrent(anchor, { livePreview, liveFollowCursor, gentleFollowSeq }) &&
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
          restoreScrollAnchor(viewportEl, frameEls, anchor);
        }
      });
    }
  }

  function applyStatePatch(patch: Partial<PdfRenderMutableState>): void {
    if (patch.pageCount !== undefined) pageCount = patch.pageCount;
    if (patch.basePageWidth !== undefined) basePageWidth = patch.basePageWidth;
    if (patch.basePageHeight !== undefined) basePageHeight = patch.basePageHeight;
    if (patch.pageBaseSizes !== undefined) pageBaseSizes = patch.pageBaseSizes;
    if (patch.pageBaseViewports !== undefined) pageBaseViewports = patch.pageBaseViewports;
    if (patch.renderedPageScales !== undefined) renderedPageScales = patch.renderedPageScales;
    if (patch.loadedPdfId !== undefined) loadedPdfId = patch.loadedPdfId;
    if (patch.docVersion !== undefined) docVersion = patch.docVersion;
    if (patch.pdfRenderError !== undefined) pdfRenderError = patch.pdfRenderError;
    if (patch.hasFailedPages !== undefined) hasFailedPages = patch.hasFailedPages;
    if (patch.deferredPageFlags !== undefined) deferredPageFlags = patch.deferredPageFlags;
    if (patch.deferredRemovedMaxPage !== undefined) {
      deferredRemovedMaxPage = patch.deferredRemovedMaxPage;
    }
    if (patch.retainedRemovedPageSizes !== undefined) {
      retainedRemovedPageSizes = patch.retainedRemovedPageSizes;
    }
    if (patch.retainedRemovedPageViewports !== undefined) {
      retainedRemovedPageViewports = patch.retainedRemovedPageViewports;
    }
  }

  const coordinator = new PdfRenderCoordinator({
    getState: () => ({
      pageCount,
      basePageWidth,
      basePageHeight,
      pageBaseSizes,
      pageBaseViewports,
      renderedPageScales,
      loadedPdfId,
      docVersion,
      pdfRenderError,
      hasFailedPages,
      deferredPageFlags,
      deferredRemovedMaxPage,
      retainedRemovedPageSizes,
      retainedRemovedPageViewports,
      effectiveScale,
      visible,
      isStale,
      isCompiling,
      livePreview,
    }),
    patchState: applyStatePatch,
    getViewportEl: () => viewportEl,
    getFrameEls: () => frameEls,
    getPageFrame: (pageNum) => pageFrameRefs[pageNum],
    getUserScrollGen: () => userScrollGen,
    getDevicePixelRatio: () => (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1),
    hasObserver: () => Boolean(intersectionObserver),
    disconnectObserver: disconnectPageObserver,
    bumpObserverLayoutVersion: () => {
      observerLayoutVersion += 1;
    },
    setCommittedTextMeta: (pageNum, geom, rotation) => {
      committedTextGeom[pageNum] = geom;
      committedTextRotations[pageNum] = rotation;
    },
    deleteCommittedTextMeta: (pageNum) => {
      delete committedTextGeom[pageNum];
      delete committedTextRotations[pageNum];
    },
    onPdfLoaded: (id) => {
      onpdfLoaded?.(id);
    },
    onLoadStarted: () => {
      jumpSeq += 1;
      activeSyncAnchor = null;
      reloadScrollAnchor = null;
    },
    onClearedEmpty: () => {
      cancelActiveSyncTextLease(false);
      pendingSyncTarget = null;
    },
    cancelActiveSyncTextLease: () => cancelActiveSyncTextLease(false),
    onDocumentReady: async (ev: PdfDocReadyEvent) => {
      if (pendingSyncTarget && pendingSyncTarget.pdfId === ev.targetPdfId) {
        const queued = pendingSyncTarget;
        pendingSyncTarget = null;
        if (isSyncTargetCurrent(queued, { livePreview, liveFollowCursor, gentleFollowSeq })) {
          void scrollToSyncTarget(queued.page, queued.rects, queued.pdfId, {
            gentle: queued.gentle,
            viewportRect: queued.viewportRect,
            isCurrent: queued.isCurrent,
          });
        }
      } else if (
        !ev.geometryStable &&
        ev.anchor &&
        !activeSyncAnchor &&
        visible &&
        userScrollGen === ev.startUserScrollGen
      ) {
        const storedAnchor: ReloadScrollAnchor = {
          loadSeq: ev.myLoadSeq,
          ...ev.anchor,
          userScrollGen: ev.startUserScrollGen,
          expiresAt: Date.now() + 2500,
        };
        reloadScrollAnchor = storedAnchor;
        await tick();
        if (
          ev.isCurrentLoad() &&
          docVersion === ev.myLoadSeq &&
          reloadScrollAnchor === storedAnchor &&
          userScrollGen === storedAnchor.userScrollGen &&
          !activeSyncAnchor &&
          visible
        ) {
          restoreScrollAnchor(viewportEl, frameEls, storedAnchor);
        }
      }
    },
    onLoadError: () => {
      pendingSyncTarget = null;
      reloadScrollAnchor = null;
    },
    onRasterPageComplete: scheduleSyncOrReloadScrollAfterRaster,
    onDispose: () => cancelActiveSyncTextLease(false),
    createWorker: createPdfWorker,
    loadDocument: loadPdfDocument,
    getPageWithViewport: getPdfPageWithViewport,
    renderPageRaster: renderPdfPageRaster,
    renderPageText: renderPdfPageText,
    createTextExtractor: createPdfPageTextExtractor,
    clearScratchPool: clearPdfScratchCanvasPool,
  });

  async function setupPageObserver(): Promise<void> {
    disconnectPageObserver();
    if (unmounted || !visible || !coordinator.getCurrentDoc() || pageCount === 0) return;

    await tick();
    if (unmounted || !visible || !coordinator.getCurrentDoc() || pageCount === 0 || !viewportEl) {
      return;
    }

    if (coordinator.nearPages.size === 0) coordinator.nearPages.add(1);

    if (typeof IntersectionObserver !== 'undefined') {
      intersectionObserver = new IntersectionObserver(
        (entries) => {
          if (unmounted || !visible) return;
          for (const entry of entries) {
            const rawAttr = (entry.target as HTMLElement).dataset.page;
            const pageNum = rawAttr ? Number.parseInt(rawAttr, 10) : NaN;
            if (!Number.isFinite(pageNum) || pageNum < 1) continue;
            if (entry.isIntersecting) coordinator.nearPages.add(pageNum);
            else coordinator.nearPages.delete(pageNum);
          }
          coordinator.pumpRenderQueue();
        },
        { root: viewportEl, rootMargin: '400px 0px', threshold: 0 },
      );

      for (let p = 1; p <= pageCount; p++) {
        const frame = frameEls[p];
        if (frame) intersectionObserver.observe(frame);
      }
    } else {
      for (let p = 1; p <= Math.min(pageCount, 2); p++) coordinator.nearPages.add(p);
    }

    coordinator.pumpRenderQueue();
  }

  function registerFrameEl(pageNum: number, el: HTMLDivElement | undefined): void {
    if (el) frameEls[pageNum] = el;
    else delete frameEls[pageNum];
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
    const doc = coordinator.getCurrentDoc();
    if (unmounted || !doc || loadedPdfId <= 0 || pageNum < 1 || pageNum > pageCount) return null;
    const activeId = loadedPdfId;
    const activeDocVer = docVersion;
    let textData = coordinator.getCachedTextData(pageNum);
    let baseViewport = coordinator.getMeasuredViewport(pageNum) ?? null;

    if (!textData || !baseViewport) {
      const cached = coordinator.getCachedExtractedText(doc, pageNum);
      if (cached) {
        cancelActiveSyncTextLease(false);
        textData = cached.textData;
        baseViewport = cached.baseViewport;
        coordinator.setCachedTextData(pageNum, cached.textData);
        if (cached.baseViewport.width > 0 && cached.baseViewport.height > 0) {
          coordinator.setMeasuredViewport(pageNum, cached.baseViewport);
          if (!coordinator.selectionGuard.isPageDisplayGeometryDeferred(pageNum)) {
            coordinator.applyPageViewportMetadata(pageNum, cached.baseViewport);
          }
        }
      } else {
        const prevSync = activeSyncTextLease;
        const lease = coordinator.acquireHighPriorityTextLease(doc, pageNum);
        const myEntry = { docVersion: activeDocVer, gentle: Boolean(opts?.gentle), lease };
        activeSyncTextLease = myEntry;
        if (prevSync && prevSync !== myEntry) prevSync.lease.cancel();
        try {
          const fetched = await lease.promise;
          if (activeSyncTextLease === myEntry) activeSyncTextLease = null;
          if (unmounted || coordinator.getCurrentDoc() !== doc || loadedPdfId !== activeId || !fetched) {
            return null;
          }
          textData = fetched.textData;
          baseViewport = fetched.baseViewport;
          coordinator.setCachedTextData(pageNum, fetched.textData);
          if (fetched.baseViewport.width > 0 && fetched.baseViewport.height > 0) {
            coordinator.setMeasuredViewport(pageNum, fetched.baseViewport);
            if (!coordinator.selectionGuard.isPageDisplayGeometryDeferred(pageNum)) {
              coordinator.applyPageViewportMetadata(pageNum, fetched.baseViewport);
            }
          }
        } catch {
          if (activeSyncTextLease === myEntry) activeSyncTextLease = null;
          if (unmounted || coordinator.getCurrentDoc() !== doc || loadedPdfId !== activeId) {
            return null;
          }
        }
      }
    } else {
      cancelActiveSyncTextLease(false);
    }

    return { textData, baseViewport, mediaBox: getPageMediaBox(pageNum) };
  }

  function isPageReadyForInverseSync(pageNum: number): boolean {
    return (
      hasSyncTex &&
      Boolean(oninverseSync) &&
      loadedPdfId > 0 &&
      loadedPdfId === pdfId &&
      pageNum <= pageCount &&
      !deferredPageFlags[pageNum] &&
      renderedPageScales[pageNum] === effectiveScale
    );
  }

  function emitInverseSync(
    pageNum: number,
    offsetX: number,
    offsetY: number,
    frameWidth: number,
    frameHeight: number,
    fromKeyboard: boolean,
  ): void {
    const pt = convertFramePointToSyncTex(
      pageNum,
      offsetX,
      offsetY,
      frameWidth,
      frameHeight,
      effectiveScale,
      pageBaseViewports[pageNum - 1],
      pageBaseSizes[pageNum - 1],
      { width: basePageWidth, height: basePageHeight },
      getPageMediaBox(pageNum),
    );
    oninverseSync?.({ page: pageNum, ...pt, fromKeyboard });
  }

  function handlePageSyncEvent(pageNum: number, event: MouseEvent): void {
    if (!isPageReadyForInverseSync(pageNum)) return;
    const frame = frameEls[pageNum];
    if (!frame) return;
    const bounds = frame.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;
    emitInverseSync(
      pageNum,
      event.clientX - bounds.left,
      event.clientY - bounds.top,
      bounds.width,
      bounds.height,
      false,
    );
  }

  function syncPageCenterToSource(pageNum: number): void {
    if (!isPageReadyForInverseSync(pageNum)) return;
    const frame = frameEls[pageNum];
    if (!frame) return;
    const bounds = frame.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;
    const { offsetX, offsetY } = computeSyncCenterOffset(
      bounds,
      viewportEl ? viewportEl.getBoundingClientRect() : null,
    );
    emitInverseSync(pageNum, offsetX, offsetY, bounds.width, bounds.height, true);
  }

  function syncVisibleViewportToSource(): void {
    const pageNum = findBestVisiblePage(
      viewportEl,
      frameEls,
      pageCount,
      effectiveScale,
      deferredPageFlags,
      renderedPageScales,
    );
    if (pageNum !== null) syncPageCenterToSource(pageNum);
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
    const target = computeScrollFrameRectTarget({
      vp,
      frame,
      page,
      rects,
      gentle,
      viewportRect,
      effectiveScale,
      baseVp: coordinator.getMeasuredOrBaseViewport(page),
      mediaBox: getPageMediaBox(page),
    });
    if (target) vp.scrollTo({ top: target.top, left: target.left, behavior });
  }

  /**
   * Scroll the preview viewport to highlight/follow a forward SyncTeX match on `page`.
   */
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
    if (gentle && (!livePreview || !liveFollowCursor)) return;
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

    const doc = coordinator.getCurrentDoc();
    const activeLoadedPdfId = loadedPdfId;
    if (!doc || activeLoadedPdfId <= 0 || page < 1 || page > pageCount) return;

    const myJumpSeq = ++jumpSeq;
    const isFollowStillValid = () =>
      (!gentle || (livePreview && liveFollowCursor && myGentleSeq === gentleFollowSeq)) &&
      (!scrollOpts?.isCurrent || scrollOpts.isCurrent());

    for (let p = Math.max(1, page - 1); p <= Math.min(pageCount, page + 1); p++) {
      coordinator.nearPages.add(p);
    }
    coordinator.pumpRenderQueue();

    const pagesToMeasure = new Set<number>([page]);
    const measureLimit = Math.min(page, 25);
    for (let p = 1; p <= measureLimit; p++) pagesToMeasure.add(p);

    let measuredChanged = false;
    for (const p of pagesToMeasure) {
      if (coordinator.getMeasuredViewport(p)) continue;
      try {
        const vp = await getPdfPageViewport(doc, p);
        if (
          unmounted ||
          coordinator.getCurrentDoc() !== doc ||
          loadedPdfId !== activeLoadedPdfId ||
          myJumpSeq !== jumpSeq ||
          !isFollowStillValid() ||
          isStale ||
          !visible
        ) {
          return;
        }
        if (vp.width > 0 && vp.height > 0) {
          coordinator.setMeasuredViewport(p, vp);
          if (!coordinator.selectionGuard.isPageDisplayGeometryDeferred(p)) {
            if (coordinator.applyPageViewportMetadata(p, vp)) measuredChanged = true;
          }
        }
      } catch {
        // Ignore single-page measurement failures
      }
    }

    if (measuredChanged || coordinator.nearPages.size > 0) {
      await tick();
      if (
        unmounted ||
        coordinator.getCurrentDoc() !== doc ||
        loadedPdfId !== activeLoadedPdfId ||
        myJumpSeq !== jumpSeq ||
        !isFollowStillValid() ||
        isStale ||
        !visible
      ) {
        return;
      }
    }

    if (!isFollowStillValid() || myJumpSeq !== jumpSeq) return;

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

  $effect(() => {
    const bytes = pdfData;
    const targetPdfId = pdfId;
    untrack(() => coordinator.loadPdf(bytes, targetPdfId));
  });

  $effect(() => {
    if (isStale || !visible) {
      jumpSeq += 1;
      cancelActiveSyncTextLease(false);
      activeSyncAnchor = null;
      pendingSyncTarget = null;
    }
  });

  $effect(() => {
    if (!livePreview || !liveFollowCursor) cancelPendingFollow();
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
        coordinator.cancelAllInFlightRenders();
        return;
      }
      const w = measureViewportWidth(vp);
      if (w > 40 && containerWidth !== w) containerWidth = w;
      if (layoutVer >= 0 && coordinator.getCurrentDoc() && pageCount > 0) {
        void setupPageObserver();
      }
    });
  });

  $effect(() => {
    const isLive = livePreview;
    const compiling = isCompiling;
    const stale = isStale;
    const isVis = visible;
    const ver = docVersion;
    untrack(() => coordinator.handleSharpenEffect(isLive, compiling, stale, isVis, ver));
  });

  $effect(() => {
    const scale = effectiveScale;
    const isVis = visible;
    const ver = docVersion;
    untrack(() => {
      if (scale > 0 && isVis && ver > 0 && coordinator.getCurrentDoc() && pageCount > 0) {
        coordinator.pumpRenderQueue();
      }
    });
  });

  onMount(() => {
    coordinator.ensurePdfWorker();
    const initialW = measureViewportWidth(viewportEl);
    if (initialW > 40) containerWidth = initialW;

    const resizeObserver = new ResizeObserver(() => {
      const width = measureViewportWidth(viewportEl);
      if (width <= 40 || width === containerWidth) return;
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const latestW = measureViewportWidth(viewportEl);
        if (latestW > 40 && latestW !== containerWidth) containerWidth = latestW;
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

    const onSelectionChange = () => coordinator.handleSelectionChange();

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
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
      document.removeEventListener('selectionchange', onSelectionChange);
      viewportEl?.removeEventListener('wheel', onViewportInteract);
      viewportEl?.removeEventListener('pointerdown', onViewportInteract);
      viewportEl?.removeEventListener('touchstart', onViewportInteract);
      viewportEl?.removeEventListener('keydown', onViewportKeyDown);
      resizeObserver.disconnect();
      coordinator.dispose();
    };
  });

  function zoomOut(): void {
    manualScale = Math.max(PDF_MIN_SCALE, Number((effectiveScale - PDF_ZOOM_STEP).toFixed(2)));
    zoomMode = 'manual';
  }

  function zoomIn(): void {
    manualScale = Math.min(PDF_MAX_SCALE, Number((effectiveScale + PDF_ZOOM_STEP).toFixed(2)));
    zoomMode = 'manual';
  }

  function zoom100(): void {
    manualScale = 1.0;
    zoomMode = 'manual';
  }

  function zoomFitWidth(): void {
    zoomMode = 'fit';
  }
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
        disabled={pageCount === 0 || effectiveScale <= PDF_MIN_SCALE}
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
        disabled={pageCount === 0 || effectiveScale >= PDF_MAX_SCALE}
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
          <button type="button" class="ctrl-btn compact" onclick={onretryCompile}>Retry</button>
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
      <div class="err-summary"><strong>PDF render error:</strong> {pdfRenderError}</div>
      {#if hasFailedPages}
        <button type="button" class="ctrl-btn compact" onclick={() => coordinator.retryFailedPages()}>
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
            ? (pageBaseSizes[pageNum - 1] ?? { width: basePageWidth, height: basePageHeight })
            : (retainedRemovedPageSizes[pageNum] ?? { width: basePageWidth, height: basePageHeight })}
          {@const pageUserUnit =
            (!isRemovedRetained
              ? pageBaseViewports[pageNum - 1]?.userUnit
              : retainedRemovedPageViewports[pageNum]?.userUnit) ?? 1}
          {@const isPageSyncReady =
            !isRemovedRetained &&
            Boolean(
              hasSyncTex &&
                loadedPdfId > 0 &&
                loadedPdfId === pdfId &&
                !deferredPageFlags[pageNum] &&
                renderedPageScales[pageNum] === effectiveScale,
            )}
          {@const pageSyncHighlight =
            !isRemovedRetained &&
            hasSyncTex &&
            loadedPdfId > 0 &&
            loadedPdfId === pdfId &&
            syncHighlight &&
            syncHighlight.page === pageNum
              ? syncHighlight
              : null}
          <PdfPageFrame
            bind:this={pageFrameRefs[pageNum]}
            {pageNum}
            {baseSize}
            {effectiveScale}
            {pageUserUnit}
            textGeom={committedTextGeom[pageNum]}
            textRotation={committedTextRotations[pageNum] ?? null}
            isSyncReady={isPageSyncReady}
            canInverseSync={Boolean(oninverseSync)}
            syncHighlight={pageSyncHighlight}
            highlightViewport={pageSyncHighlight
              ? coordinator.getMeasuredOrBaseViewport(pageNum)
              : undefined}
            mediaBox={pageSyncHighlight ? getPageMediaBox(pageNum) : null}
            {docVersion}
            onregisterframe={registerFrameEl}
            onpagesync={handlePageSyncEvent}
            onsyncpagecenter={syncPageCenterToSource}
          />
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
