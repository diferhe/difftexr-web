<script lang="ts">
  import type { PageViewport, PendingTextLayerPayload } from '../lib/pdf';
  import {
    buildTextLayerZoomTransform,
    transformRectForPage,
    type PageSize,
  } from '../lib/pdf-viewport';
  import type { PdfSyncHighlight } from '../lib/types';

  interface Props {
    pageNum: number;
    baseSize: PageSize;
    effectiveScale: number;
    pageUserUnit: number;
    textGeom?: { scale: number; userUnit: number };
    textRotation?: string | null;
    isSyncReady: boolean;
    canInverseSync: boolean;
    syncHighlight?: PdfSyncHighlight | null;
    highlightViewport?: PageViewport;
    mediaBox?: [number, number, number, number] | null;
    docVersion: number;
    onregisterframe?: (pageNum: number, el: HTMLDivElement | undefined) => void;
    onregistercanvas?: (pageNum: number, el: HTMLCanvasElement | undefined) => void;
    onregistertextlayer?: (pageNum: number, el: HTMLDivElement | undefined) => void;
    onpagesync?: (pageNum: number, event: MouseEvent) => void;
    onsyncpagecenter?: (pageNum: number) => void;
  }

  let {
    pageNum,
    baseSize,
    effectiveScale,
    pageUserUnit,
    textGeom,
    textRotation = null,
    isSyncReady,
    canInverseSync,
    syncHighlight = null,
    highlightViewport,
    mediaBox = null,
    docVersion,
    onregisterframe,
    onregistercanvas,
    onregistertextlayer,
    onpagesync,
    onsyncpagecenter,
  }: Props = $props();

  let frameEl: HTMLDivElement | undefined;
  let canvasEl: HTMLCanvasElement | undefined;
  let textLayerEl: HTMLDivElement | undefined;
  let pointerDownInfo: { x: number; y: number; moved: boolean } | null = null;

  $effect(() => {
    void docVersion;
    pointerDownInfo = null;
  });

  let frameW = $derived(Math.max(1, Math.round(baseSize.width * effectiveScale)));
  let frameH = $derived(Math.max(1, Math.round(baseSize.height * effectiveScale)));
  let textScaleFactor = $derived(textGeom?.scale ?? effectiveScale);
  let textUserUnit = $derived(textGeom?.userUnit ?? pageUserUnit);
  let textZoomTransform = $derived(
    buildTextLayerZoomTransform(textGeom?.scale, effectiveScale, textRotation),
  );

  let hlBox = $derived.by(() => {
    if (!syncHighlight) return null;
    if (syncHighlight.viewportRect) {
      return {
        left: syncHighlight.viewportRect.left * effectiveScale,
        top: syncHighlight.viewportRect.top * effectiveScale,
        width: syncHighlight.viewportRect.width * effectiveScale,
        height: syncHighlight.viewportRect.height * effectiveScale,
      };
    }
    if (syncHighlight.rects.length > 0) {
      return transformRectForPage(
        syncHighlight.rects[0],
        pageNum,
        effectiveScale,
        highlightViewport,
        mediaBox,
      );
    }
    return null;
  });

  /**
   * Return this page frame's root DOM element when mounted.
   */
  export function getFrameEl(): HTMLDivElement | undefined {
    return frameEl;
  }

  /**
   * Return whether the browser selection currently intersects this page's text layer.
   */
  export function isTextSelected(): boolean {
    if (typeof window === 'undefined') return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !textLayerEl) return false;
    if (
      (sel.anchorNode && textLayerEl.contains(sel.anchorNode)) ||
      (sel.focusNode && textLayerEl.contains(sel.focusNode))
    ) {
      return true;
    }
    for (let i = 0; i < sel.rangeCount; i++) {
      const range = sel.getRangeAt(i);
      if (typeof range.intersectsNode === 'function' && range.intersectsNode(textLayerEl)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Return `true` when the underlying canvas DOM element is mounted.
   */
  export function hasCanvas(): boolean {
    return Boolean(canvasEl);
  }

  /**
   * Clear all text-layer attributes, inline sizing, and child span nodes.
   */
  export function clearTextLayer(): void {
    if (!textLayerEl) return;
    textLayerEl.removeAttribute('data-main-rotation');
    textLayerEl.style.width = '';
    textLayerEl.style.height = '';
    textLayerEl.style.removeProperty('--min-font-size');
    textLayerEl.replaceChildren();
  }

  /**
   * Populate the page's text-layer element from an off-DOM `PendingTextLayerPayload`.
   */
  export function applyTextLayer(payload: PendingTextLayerPayload | null): void {
    if (!textLayerEl) return;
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
      clearTextLayer();
    }
  }

  /**
   * Draw a rendered offscreen scratch canvas onto this page's visible `<canvas>`, optionally
   * zeroing the scratch backing buffer afterward.
   */
  export function paintRaster(
    scratch: HTMLCanvasElement,
    pixelWidth: number,
    pixelHeight: number,
    releaseScratch: boolean,
  ): void {
    if (canvasEl && scratch.width > 0 && scratch.height > 0) {
      const dstCtx = canvasEl.getContext('2d', { alpha: false });
      if (dstCtx) {
        if (canvasEl.width !== pixelWidth) {
          canvasEl.width = pixelWidth;
        }
        if (canvasEl.height !== pixelHeight) {
          canvasEl.height = pixelHeight;
        }
        dstCtx.drawImage(scratch, 0, 0);
      }
    }
    if (releaseScratch) {
      scratch.width = 0;
      scratch.height = 0;
    }
  }

  /**
   * Release canvas backing memory and clear the page's text layer during eviction or disposal.
   */
  export function clearMedia(): void {
    clearTextLayer();
    if (canvasEl) {
      if (canvasEl.width > 0 || canvasEl.height > 0) {
        canvasEl.width = 0;
        canvasEl.height = 0;
      }
      canvasEl.style.width = '';
      canvasEl.style.height = '';
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex -->
<div
  bind:this={
    () => frameEl,
    (el: HTMLDivElement | null | undefined) => {
      const next = el ?? undefined;
      frameEl = next;
      onregisterframe?.(pageNum, next);
    }
  }
  class="pdf-page-frame"
  class:synctex-ready={isSyncReady}
  data-page={pageNum}
  role="region"
  tabindex={isSyncReady ? 0 : -1}
  aria-label={isSyncReady
    ? `PDF page ${pageNum}. Ctrl/Cmd-click or press Enter to jump to LaTeX source`
    : `PDF page ${pageNum}`}
  style:width={`${frameW}px`}
  style:height={`${frameH}px`}
  style:--scale-factor={effectiveScale}
  style:--user-unit={pageUserUnit}
  style:--total-scale-factor={effectiveScale * pageUserUnit}
  style:--scale-round-x="1px"
  style:--scale-round-y="1px"
  title={isSyncReady
    ? 'Ctrl/Cmd-click or press Enter to jump to LaTeX source'
    : undefined}
  onpointerdown={(e) => {
    pointerDownInfo = { x: e.clientX, y: e.clientY, moved: false };
  }}
  onpointermove={(e) => {
    if (
      pointerDownInfo &&
      !pointerDownInfo.moved &&
      Math.hypot(e.clientX - pointerDownInfo.x, e.clientY - pointerDownInfo.y) > 4
    ) {
      pointerDownInfo.moved = true;
    }
  }}
  onpointercancel={() => {
    pointerDownInfo = null;
  }}
  onclick={(e) => {
    if ((e.ctrlKey || e.metaKey) && isSyncReady && canInverseSync) {
      const sel = window.getSelection();
      if (pointerDownInfo?.moved || (sel && !sel.isCollapsed)) {
        return;
      }
      e.preventDefault();
      window.getSelection()?.removeAllRanges();
      onpagesync?.(pageNum, e);
    }
  }}
  onkeydown={(e) => {
    if (!isSyncReady || !canInverseSync) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      onsyncpagecenter?.(pageNum);
    } else if (e.key === ' ' && !window.getSelection()?.toString()) {
      e.preventDefault();
      onsyncpagecenter?.(pageNum);
    }
  }}
>
  <canvas
    bind:this={
      () => canvasEl,
      (el: HTMLCanvasElement | null | undefined) => {
        const next = el ?? undefined;
        canvasEl = next;
        onregistercanvas?.(pageNum, next);
      }
    }
    class="pdf-canvas"
  ></canvas>
  <div
    bind:this={
      () => textLayerEl,
      (el: HTMLDivElement | null | undefined) => {
        const next = el ?? undefined;
        textLayerEl = next;
        onregistertextlayer?.(pageNum, next);
      }
    }
    class="pdf-text-layer textLayer"
    data-testid="pdf-text-layer"
    style:--scale-factor={textScaleFactor}
    style:--user-unit={textUserUnit}
    style:--total-scale-factor={textScaleFactor * textUserUnit}
    style:transform={textZoomTransform}
    style:transform-origin={textZoomTransform ? '0 0' : undefined}
  ></div>
  {#if syncHighlight && (hlBox || syncHighlight.caret)}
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
</div>

<style>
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
</style>
