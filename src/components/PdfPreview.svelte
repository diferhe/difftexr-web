<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import {
    getPdfPageBaseSize,
    loadPdfDocument,
    renderPdfPage,
    type PDFDocumentProxy,
    type PdfLoadHandle,
    type PdfRenderHandle,
  } from '../lib/pdf';
  import type { BusyTexStage, SyncTexRect } from '../lib/types';

  interface Props {
    pdfData: Uint8Array | null;
    busyTexStage: BusyTexStage;
    busyTexDetail: string;
    isCompiling: boolean;
    compileError: string | null;
    isStale?: boolean;
    visible?: boolean;
    hasSyncTex?: boolean;
    syncHighlight?: { page: number; rects: SyncTexRect[]; id: number } | null;
    syncNotice?: string | null;
    onopenDiagnostics?: () => void;
    onretryCompile?: () => void;
    oninverseSync?: (page: number, xPt: number, yPt: number) => void;
  }

  let {
    pdfData,
    busyTexStage,
    busyTexDetail,
    isCompiling,
    compileError,
    isStale = false,
    visible = true,
    hasSyncTex = false,
    syncHighlight = null,
    syncNotice = null,
    onopenDiagnostics,
    onretryCompile,
    oninverseSync,
  }: Props = $props();

  const MIN_SCALE = 0.2;
  const MAX_SCALE = 3.0;
  const ZOOM_STEP = 0.15;
  const MAX_CONCURRENT_RENDERS = 2;

  let viewportEl: HTMLDivElement | undefined = $state();
  const frameEls: Record<number, HTMLDivElement | undefined> = {};
  const canvasEls: Record<number, HTMLCanvasElement | undefined> = {};

  let pageCount = $state(0);
  let basePageWidth = $state(612);
  let basePageHeight = $state(792);
  let pageBaseSizes = $state<Array<{ width: number; height: number }>>([]);
  let containerWidth = $state(0);
  let zoomMode = $state<'fit' | 'manual'>('fit');
  let manualScale = $state(1.15);
  let pdfRenderError = $state<string | null>(null);
  let hasFailedPages = $state(false);
  let docVersion = $state(0);

  let currentDoc: PDFDocumentProxy | null = null;
  let activeLoadHandle: PdfLoadHandle | null = null;
  let intersectionObserver: IntersectionObserver | null = null;

  const nearPages = new Set<number>();
  const renderedScaleByPage = new Map<number, number>();
  const failedPages = new Set<number>();
  const inFlightRenders = new Map<number, { scale: number; handle: PdfRenderHandle }>();

  let failedBucketKey = '';
  let loadSeq = 0;
  let unmounted = false;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;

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

  function cancelAllInFlightRenders(): void {
    for (const entry of inFlightRenders.values()) {
      entry.handle.cancel();
    }
    inFlightRenders.clear();
  }

  function releaseCanvasMemory(pageNum: number): void {
    const inFlight = inFlightRenders.get(pageNum);
    if (inFlight) {
      inFlight.handle.cancel();
      inFlightRenders.delete(pageNum);
    }
    renderedScaleByPage.delete(pageNum);
    const canvas = canvasEls[pageNum];
    if (canvas && (canvas.width > 0 || canvas.height > 0)) {
      canvas.width = 0;
      canvas.height = 0;
      canvas.style.width = '0px';
      canvas.style.height = '0px';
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
    }
  }

  function evictDistantPages(): void {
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
        releaseCanvasMemory(p);
      }
    }
  }

  function pumpRenderQueue(): void {
    if (unmounted || !visible || !currentDoc || pageCount === 0) {
      return;
    }

    const doc = currentDoc;
    const targetScale = effectiveScale;
    const bucketKey = `${docVersion}:${targetScale}`;
    if (failedBucketKey !== bucketKey) {
      failedBucketKey = bucketKey;
      failedPages.clear();
      hasFailedPages = false;
    }

    // Cancel any in-flight renders from a previous zoom scale
    for (const [pageNum, entry] of Array.from(inFlightRenders.entries())) {
      if (entry.scale !== targetScale) {
        entry.handle.cancel();
        inFlightRenders.delete(pageNum);
      }
    }

    evictDistantPages();

    const orderedCandidates = Array.from(nearPages)
      .filter((p) => p >= 1 && p <= doc.numPages)
      .sort((a, b) => a - b);

    for (const pageNum of orderedCandidates) {
      if (inFlightRenders.size >= MAX_CONCURRENT_RENDERS) {
        break;
      }
      if (inFlightRenders.has(pageNum)) {
        continue;
      }
      if (failedPages.has(pageNum)) {
        continue;
      }
      if (renderedScaleByPage.get(pageNum) === targetScale) {
        continue;
      }
      const canvas = canvasEls[pageNum];
      if (!canvas) {
        continue;
      }

      const handle = renderPdfPage(doc, pageNum, canvas, targetScale);
      inFlightRenders.set(pageNum, { scale: targetScale, handle });

      void handle.promise
        .then((res) => {
          const wasActive = inFlightRenders.get(pageNum)?.handle === handle;
          if (wasActive) {
            inFlightRenders.delete(pageNum);
          }
          if (!wasActive || unmounted || currentDoc !== doc || effectiveScale !== targetScale) {
            if (!unmounted && currentDoc === doc && visible) {
              pumpRenderQueue();
            }
            return;
          }
          if (!res.cancelled) {
            renderedScaleByPage.set(pageNum, targetScale);
            if (res.width > 0 && res.height > 0 && targetScale > 0) {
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
            if (failedPages.size === 0) {
              pdfRenderError = null;
            }
          }
          pumpRenderQueue();
        })
        .catch((err) => {
          const wasActive = inFlightRenders.get(pageNum)?.handle === handle;
          if (wasActive) {
            inFlightRenders.delete(pageNum);
          }
          if (!wasActive || unmounted || currentDoc !== doc || effectiveScale !== targetScale) {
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

  // Load new PDF bytes (or clear document when pdfData becomes null)
  $effect(() => {
    const bytes = pdfData;
    const myLoadSeq = ++loadSeq;

    untrack(() => {
      if (activeLoadHandle) {
        void activeLoadHandle.cancel();
        activeLoadHandle = null;
      }

      if (!bytes || bytes.byteLength === 0) {
        disconnectPageObserver();
        cancelAllInFlightRenders();
        nearPages.clear();
        renderedScaleByPage.clear();
        failedPages.clear();
        failedBucketKey = '';
        hasFailedPages = false;
        pageCount = 0;
        pageBaseSizes = [];
        pdfRenderError = null;
        docVersion = 0;
        const oldDoc = currentDoc;
        currentDoc = null;
        void destroyDoc(oldDoc);
        return;
      }

      const loadHandle = loadPdfDocument(bytes);
      activeLoadHandle = loadHandle;

      void (async () => {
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

          const firstSize = await getPdfPageBaseSize(loadedDoc, 1);
          if (unmounted || myLoadSeq !== loadSeq) {
            return;
          }

          disconnectPageObserver();
          cancelAllInFlightRenders();
          nearPages.clear();
          renderedScaleByPage.clear();
          failedPages.clear();
          failedBucketKey = '';
          hasFailedPages = false;

          const oldDoc = currentDoc;
          currentDoc = loadedDoc;
          transferredOwnership = true;

          const w = firstSize.width > 0 ? firstSize.width : 612;
          const h = firstSize.height > 0 ? firstSize.height : 792;
          basePageWidth = w;
          basePageHeight = h;
          pageCount = loadedDoc.numPages;
          pageBaseSizes = Array.from({ length: loadedDoc.numPages }, () => ({
            width: w,
            height: h,
          }));
          pdfRenderError = null;
          docVersion = myLoadSeq;

          await destroyDoc(oldDoc);
        } catch (err) {
          if (activeLoadHandle === loadHandle) {
            activeLoadHandle = null;
          }
          if (!unmounted && myLoadSeq === loadSeq) {
            pdfRenderError = err instanceof Error ? err.message : String(err);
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
    const ver = docVersion;
    const isVis = visible;
    const vp = viewportEl;
    untrack(() => {
      if (!isVis) {
        disconnectPageObserver();
        cancelAllInFlightRenders();
        return;
      }
      if (vp) {
        const w = vp.clientWidth;
        if (w > 40) {
          containerWidth = w;
        }
      }
      if (ver > 0 && currentDoc && pageCount > 0) {
        void setupPageObserver();
      }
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
    if (viewportEl && viewportEl.clientWidth > 40) {
      containerWidth = viewportEl.clientWidth;
    }

    const resizeObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      if (width <= 40) return;
      if (resizeTimer !== undefined) {
        clearTimeout(resizeTimer);
      }
      resizeTimer = setTimeout(() => {
        containerWidth = Math.round(width);
      }, 80);
    });

    if (viewportEl) {
      resizeObserver.observe(viewportEl);
    }

    return () => {
      unmounted = true;
      if (resizeTimer !== undefined) {
        clearTimeout(resizeTimer);
      }
      resizeObserver.disconnect();
      disconnectPageObserver();
      cancelAllInFlightRenders();
      if (activeLoadHandle) {
        void activeLoadHandle.cancel();
        activeLoadHandle = null;
      }
      const docToDestroy = currentDoc;
      currentDoc = null;
      void destroyDoc(docToDestroy);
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

  function handlePageSyncEvent(pageNum: number, event: MouseEvent): void {
    if (!hasSyncTex || !oninverseSync) return;
    const frame = frameEls[pageNum];
    if (!frame) return;
    const bounds = frame.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;

    const baseSize = pageBaseSizes[pageNum - 1] ?? {
      width: basePageWidth,
      height: basePageHeight,
    };
    const scaleX = bounds.width / baseSize.width;
    const scaleY = bounds.height / baseSize.height;
    const xPt = (event.clientX - bounds.left) / (scaleX > 0 ? scaleX : effectiveScale);
    const yPt = (event.clientY - bounds.top) / (scaleY > 0 ? scaleY : effectiveScale);
    oninverseSync(pageNum, xPt, yPt);
  }

  export async function scrollToSyncTarget(
    page: number,
    rects: ReadonlyArray<SyncTexRect>,
  ): Promise<void> {
    if (unmounted || !currentDoc || page < 1 || page > pageCount) {
      return;
    }

    for (let p = Math.max(1, page - 1); p <= Math.min(pageCount, page + 1); p++) {
      nearPages.add(p);
    }
    pumpRenderQueue();
    await tick();

    const vp = viewportEl;
    const frame = frameEls[page];
    if (!vp || !frame) return;

    const vpRect = vp.getBoundingClientRect();
    const frameRect = frame.getBoundingClientRect();
    const targetYInFrame =
      rects.length > 0
        ? (rects[0].top + rects[0].height / 2) * effectiveScale
        : frameRect.height * 0.35;
    const targetTop =
      vp.scrollTop + (frameRect.top - vpRect.top) + targetYInFrame - vp.clientHeight * 0.35;
    vp.scrollTo({
      top: Math.max(0, targetTop),
      behavior: 'smooth',
    });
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

      {#if hasSyncTex && pageCount > 0}
        <span
          class="pill ok"
          data-testid="synctex-pill"
          title="SyncTeX ready — double-click or Ctrl/Cmd-click on the PDF to jump to source"
        >
          SyncTeX
        </span>
      {/if}

      {#if syncNotice}
        <span class="pill info mono" data-testid="synctex-notice">
          {syncNotice}
        </span>
      {/if}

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

  {#if compileError && pageCount > 0}
    <div class="non-destructive-error" role="alert" data-testid="pdf-compile-error-banner">
      <div class="err-summary">
        <strong>Compile failed</strong> (showing previous PDF): {compileError}
      </div>
      {#if onopenDiagnostics}
        <button type="button" class="ctrl-btn compact" onclick={onopenDiagnostics}>
          View Diagnostics
        </button>
      {/if}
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
    {#if pageCount > 0}
      <div class="pages-stack" class:recompiling={isCompiling}>
        {#each Array.from({ length: pageCount }, (_, idx) => idx + 1) as pageNum (pageNum)}
          {@const baseSize = pageBaseSizes[pageNum - 1] ?? {
            width: basePageWidth,
            height: basePageHeight,
          }}
          {@const frameW = Math.max(1, Math.round(baseSize.width * effectiveScale))}
          {@const frameH = Math.max(1, Math.round(baseSize.height * effectiveScale))}
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
          <div
            bind:this={frameEls[pageNum]}
            class="pdf-page-frame"
            class:synctex-ready={hasSyncTex}
            data-page={pageNum}
            style:width={`${frameW}px`}
            style:height={`${frameH}px`}
            title={hasSyncTex
              ? 'Double-click or Ctrl/Cmd-click to jump to LaTeX source'
              : undefined}
            ondblclick={(e) => handlePageSyncEvent(pageNum, e)}
            onclick={(e) => {
              if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                handlePageSyncEvent(pageNum, e);
              }
            }}
          >
            <canvas bind:this={canvasEls[pageNum]} class="pdf-canvas"></canvas>
            {#if syncHighlight && syncHighlight.page === pageNum && syncHighlight.rects.length > 0}
              {#key syncHighlight.id}
                <div class="synctex-overlay" aria-hidden="true">
                  {#each syncHighlight.rects as r, idx (idx)}
                    <div
                      class="synctex-highlight-box"
                      data-testid="synctex-highlight"
                      style:left={`${r.left * effectiveScale}px`}
                      style:top={`${r.top * effectiveScale}px`}
                      style:width={`${r.width * effectiveScale}px`}
                      style:height={`${r.height * effectiveScale}px`}
                    ></div>
                  {/each}
                </div>
              {/key}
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
    flex-wrap: wrap;
    min-height: 32px;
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
    flex-wrap: wrap;
  }

  .ctrl-btn.compact {
    height: 23px;
    padding: 0 7px;
    font-size: 11.5px;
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
    max-width: none;
  }

  .pdf-page-frame.synctex-ready {
    cursor: text;
  }

  .synctex-overlay {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }

  .synctex-highlight-box {
    position: absolute;
    border-radius: 3px;
    background: rgba(217, 107, 31, 0.24);
    box-shadow: 0 0 0 1.5px rgba(217, 107, 31, 0.85);
    animation: synctex-pulse 2.6s ease-out forwards;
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
