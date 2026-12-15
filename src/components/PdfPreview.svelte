<script lang="ts">
  import { onMount, tick } from 'svelte';
  import {
    getPdfPageBaseSize,
    loadPdfDocument,
    renderPdfPage,
    type PDFDocumentProxy,
    type PdfRenderHandle,
  } from '../lib/pdf';
  import type { BusyTexStage } from '../lib/types';

  interface Props {
    pdfData: Uint8Array | null;
    busyTexStage: BusyTexStage;
    busyTexDetail: string;
    isCompiling: boolean;
    compileError: string | null;
    visible?: boolean;
    onopenDiagnostics?: () => void;
    onretryCompile?: () => void;
  }

  let {
    pdfData,
    busyTexStage,
    busyTexDetail,
    isCompiling,
    compileError,
    visible = true,
    onopenDiagnostics,
    onretryCompile,
  }: Props = $props();

  let viewportEl: HTMLDivElement | undefined = $state();
  let canvasEls: Record<number, HTMLCanvasElement | undefined> = {};

  let pageCount = $state(0);
  let basePageWidth = $state(612);
  let containerWidth = $state(0);
  let zoomMode = $state<'fit' | 'manual'>('fit');
  let manualScale = $state(1.15);
  let pdfRenderError = $state<string | null>(null);
  let docVersion = $state(0);

  let currentDoc: PDFDocumentProxy | null = null;
  let activeHandles: PdfRenderHandle[] = [];
  let loadSeq = 0;
  let renderSeq = 0;
  let unmounted = false;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;

  const MIN_SCALE = 0.45;
  const MAX_SCALE = 3.0;
  const ZOOM_STEP = 0.15;

  let effectiveScale = $derived.by(() => {
    if (zoomMode === 'manual') {
      return manualScale;
    }
    if (containerWidth > 80 && basePageWidth > 0) {
      const available = Math.max(200, containerWidth - 40);
      const fitted = available / basePageWidth;
      return Math.max(MIN_SCALE, Math.min(2.0, Number(fitted.toFixed(3))));
    }
    return 1.1;
  });

  let zoomPercent = $derived(Math.round(effectiveScale * 100));

  function cancelActiveRenders(): void {
    for (const h of activeHandles) {
      h.cancel();
    }
    activeHandles = [];
  }

  async function destroyDoc(doc: PDFDocumentProxy | null): Promise<void> {
    if (!doc) return;
    try {
      await doc.destroy();
    } catch {
      // Ignore cleanup errors on already destroyed PDF proxies
    }
  }

  async function renderAllPages(scaleToRender: number): Promise<void> {
    const doc = currentDoc;
    if (!doc || pageCount === 0 || unmounted) return;

    const myRenderSeq = ++renderSeq;
    cancelActiveRenders();

    await tick();
    if (myRenderSeq !== renderSeq || currentDoc !== doc || unmounted) return;

    const handles: PdfRenderHandle[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const canvas = canvasEls[p];
      if (!canvas) continue;
      handles.push(renderPdfPage(doc, p, canvas, scaleToRender));
    }
    activeHandles = handles;

    try {
      await Promise.all(handles.map((h) => h.promise));
      if (myRenderSeq === renderSeq) {
        pdfRenderError = null;
      }
    } catch (err) {
      if (myRenderSeq === renderSeq && !unmounted) {
        pdfRenderError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  // Load new PDF bytes whenever pdfData updates
  $effect(() => {
    const bytes = pdfData;
    if (!bytes || bytes.byteLength === 0) {
      return;
    }

    const myLoadSeq = ++loadSeq;
    void (async () => {
      try {
        const nextDoc = await loadPdfDocument(bytes);
        if (unmounted || myLoadSeq !== loadSeq) {
          await destroyDoc(nextDoc);
          return;
        }

        const size = await getPdfPageBaseSize(nextDoc, 1);
        if (unmounted || myLoadSeq !== loadSeq) {
          await destroyDoc(nextDoc);
          return;
        }

        cancelActiveRenders();
        const oldDoc = currentDoc;
        currentDoc = nextDoc;
        basePageWidth = size.width > 0 ? size.width : 612;
        pageCount = nextDoc.numPages;
        pdfRenderError = null;
        docVersion += 1;

        await destroyDoc(oldDoc);
      } catch (err) {
        if (!unmounted && myLoadSeq === loadSeq) {
          pdfRenderError = err instanceof Error ? err.message : String(err);
        }
      }
    })();
  });

  // Re-render whenever document version or effective zoom scale changes
  $effect(() => {
    const ver = docVersion;
    const scale = effectiveScale;
    if (ver > 0 && currentDoc) {
      void renderAllPages(scale);
    }
  });

  // Re-measure container width when tab becomes visible
  $effect(() => {
    if (visible && viewportEl) {
      const w = viewportEl.clientWidth;
      if (w > 40) {
        containerWidth = w;
      }
    }
  });

  onMount(() => {
    if (viewportEl && viewportEl.clientWidth > 40) {
      containerWidth = viewportEl.clientWidth;
    }

    const observer = new ResizeObserver((entries) => {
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
      observer.observe(viewportEl);
    }

    return () => {
      unmounted = true;
      if (resizeTimer !== undefined) {
        clearTimeout(resizeTimer);
      }
      observer.disconnect();
      cancelActiveRenders();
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
    </div>
  {/if}

  <div class="pdf-viewport" bind:this={viewportEl}>
    {#if pageCount > 0}
      <div class="pages-stack" class:recompiling={isCompiling}>
        {#each Array.from({ length: pageCount }, (_, idx) => idx + 1) as pageNum (pageNum)}
          <div class="pdf-page-frame" data-page={pageNum}>
            <canvas bind:this={canvasEls[pageNum]} class="pdf-canvas"></canvas>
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
                Initializing WebAssembly TeX Live Engine
              {:else}
                Typesetting Marked-Up Diff…
              {/if}
            </h3>
            <p class="status-detail mono">
              {busyTexDetail || 'Preparing BusyTeX worker and TeX Live packages…'}
            </p>
            <p class="status-hint">
              <code>difftexr</code> already computed the LaTeX diff in WebAssembly — inspect the
              <strong>Diff Source</strong> tab anytime while BusyTeX finishes loading.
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
    align-items: center;
  }

  .pages-stack {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
    transition: opacity 0.15s ease;
  }

  .pages-stack.recompiling {
    opacity: 0.92;
  }

  .pdf-page-frame {
    background: #ffffff;
    box-shadow: var(--shadow-page);
    border-radius: 2px;
    line-height: 0;
  }

  .pdf-canvas {
    display: block;
    max-width: none;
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
