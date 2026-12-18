import type {
  PDFDocumentProxy,
  PDFPageProxy,
  PDFWorker,
  PageTextLease,
  PageViewport,
  PdfLoadHandle,
  PdfRasterHandle,
  PdfTextHandle,
  PendingRasterPayload,
  PendingTextLayerPayload,
} from './pdf.ts';
import type { CachedPageTextContent, PageTextExtractor } from './pdf-text.ts';
import { LIVE_SHARPEN_IDLE_MS, computeGentleScrollTarget } from './live-preview.ts';
import { syncTexRectToViewportRect, viewportPointToSyncTexPoint } from './synctex.ts';
import {
  PdfSelectionGuard,
  type PageSize,
  type PendingPageCommit,
} from './pdf-selection-guard.ts';
import type { PdfPageTextData, SyncTexRect } from './types.ts';

export type { PageSize };

export const PDF_MIN_SCALE = 0.2;
export const PDF_MAX_SCALE = 3.0;
export const PDF_ZOOM_STEP = 0.15;
export const MAX_CONCURRENT_RASTERS = 2;
export const MAX_CONCURRENT_TEXTS = 2;

export interface RectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

export interface RectElementLike {
  getBoundingClientRect(): RectLike;
}

export interface ScrollViewportLike extends RectElementLike {
  scrollTop: number;
  scrollLeft: number;
  clientHeight: number;
  clientWidth: number;
  scrollWidth: number;
  scrollTo(options: { top?: number; left?: number; behavior?: ScrollBehavior }): void;
}

export interface ViewportAnchor {
  page: number;
  offsetRatio: number;
  scrollLeft: number;
  atOrigin: boolean;
}

export interface ScrollFrameRectTargetParams {
  vp: ScrollViewportLike;
  frame: RectElementLike;
  page: number;
  rects: ReadonlyArray<SyncTexRect>;
  gentle: boolean;
  viewportRect?: SyncTexRect;
  effectiveScale: number;
  baseVp: PageViewport | undefined;
  mediaBox: ReadonlyArray<number> | null;
}

export interface PendingSyncTarget {
  pdfId: number;
  page: number;
  rects: ReadonlyArray<SyncTexRect>;
  gentle?: boolean;
  gentleSeq?: number;
  viewportRect?: SyncTexRect;
  isCurrent?: () => boolean;
}

export interface ActiveSyncAnchor extends PendingSyncTarget {
  jumpSeq: number;
  expiresAt: number;
}

export interface ReloadScrollAnchor extends ViewportAnchor {
  loadSeq: number;
  userScrollGen: number;
  expiresAt: number;
}

export interface ReloadPageGeometryResult {
  nextSizes: PageSize[];
  nextViewports: Array<PageViewport | undefined>;
  geometryStable: boolean;
}

export interface RenderQueuePageContext {
  renderDocVersion: number;
  targetScale: number;
  desiredQuality: 'draft' | 'full';
  inFlightRasters: ReadonlyMap<number, unknown>;
  inFlightTexts: ReadonlyMap<number, unknown>;
  failedPages: ReadonlySet<number>;
  rasteredScaleByPage: ReadonlyMap<number, number>;
  rasteredQualityByPage: ReadonlyMap<number, 'draft' | 'full'>;
  renderedScaleByPage: ReadonlyMap<number, number>;
  pendingCommit: PendingPageCommit | undefined;
}

/**
 * Return `true` when two PDF.js `PageViewport` objects have matching dimensions, rotation, and viewBox.
 */
export function viewportsMatch(a: PageViewport | undefined, b: PageViewport): boolean {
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

/**
 * Compute the CSS transform string needed to keep an already-committed text layer aligned
 * during zoom changes before the page re-renders at the new scale.
 */
export function buildTextLayerZoomTransform(
  geomScale: number | undefined,
  effectiveScale: number,
  rotation: string | null | undefined,
): string | undefined {
  if (!geomScale || Math.abs(geomScale - effectiveScale) <= 1e-4) return undefined;
  const ratio = effectiveScale / geomScale;
  if (rotation === '90') return `scale(${ratio}) rotate(90deg) translateY(-100%)`;
  if (rotation === '180') return `scale(${ratio}) rotate(180deg) translate(-100%, -100%)`;
  if (rotation === '270') return `scale(${ratio}) rotate(270deg) translateX(-100%)`;
  return `scale(${ratio})`;
}

/**
 * Compute the fit-width zoom scale clamped between `minScale` and `2.0`.
 */
export function computeFitWidthScale(
  containerWidth: number,
  basePageWidth: number,
  minScale = PDF_MIN_SCALE,
): number {
  if (containerWidth > 60 && basePageWidth > 0) {
    const fitted = Math.max(60, containerWidth - 36) / basePageWidth;
    return Math.max(minScale, Math.min(2.0, Number(fitted.toFixed(3))));
  }
  return 1.1;
}

/**
 * Determine which pages (up to 8) are currently near or inside the scrollable PDF viewport.
 */
export function computeCurrentlyVisiblePages(
  viewportEl: RectElementLike | undefined,
  frameEls: Record<number, RectElementLike | undefined>,
  pageCount: number,
  numPages: number,
  visible: boolean,
): number[] {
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

/**
 * Capture the current scroll position as a page-relative anchor before a PDF reload swaps geometry.
 */
export function captureViewportAnchor(
  viewportEl: ScrollViewportLike | undefined,
  frameEls: Record<number, RectElementLike | undefined>,
  pageCount: number,
  maxPage: number,
  visible: boolean,
): ViewportAnchor | null {
  if (!visible || !viewportEl || pageCount <= 0 || maxPage <= 0) return null;
  const vpRect = viewportEl.getBoundingClientRect();
  if (vpRect.width <= 0 || vpRect.height <= 0) return null;
  if (viewportEl.scrollTop <= 1 && viewportEl.scrollLeft <= 1) {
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
        scrollLeft: viewportEl.scrollLeft,
        atOrigin: false,
      };
    }
  }
  return null;
}

/**
 * Restore scroll offset from a previously captured `ViewportAnchor`.
 */
export function restoreScrollAnchor(
  viewportEl: ScrollViewportLike | undefined,
  frameEls: Record<number, RectElementLike | undefined>,
  anchor: ViewportAnchor,
): void {
  if (!viewportEl) return;
  if (anchor.atOrigin) {
    if (viewportEl.scrollTop !== 0 || viewportEl.scrollLeft !== 0) {
      viewportEl.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    }
    return;
  }
  const frame = frameEls[anchor.page];
  if (!frame) return;
  const vpRect = viewportEl.getBoundingClientRect();
  const frameRect = frame.getBoundingClientRect();
  const targetTop =
    viewportEl.scrollTop + (frameRect.top - vpRect.top) + frameRect.height * anchor.offsetRatio;
  viewportEl.scrollTo({ top: Math.max(0, targetTop), left: Math.max(0, anchor.scrollLeft), behavior: 'auto' });
}

/**
 * Transform an unrotated SyncTeX highlight rectangle into CSS pixels relative to a rendered page frame.
 */
export function transformRectForPage(
  rect: SyncTexRect,
  _pageNum: number,
  effectiveScale: number,
  baseVp: PageViewport | undefined,
  mediaBox: ReadonlyArray<number> | null,
): SyncTexRect {
  if (baseVp) {
    return syncTexRectToViewportRect(rect, baseVp.clone({ scale: effectiveScale }), mediaBox);
  }
  return {
    left: rect.left * effectiveScale,
    top: rect.top * effectiveScale,
    width: rect.width * effectiveScale,
    height: rect.height * effectiveScale,
  };
}

/**
 * Convert a click/center point in page-frame CSS pixels to unrotated SyncTeX points and base viewport coordinates.
 */
export function convertFramePointToSyncTex(
  _pageNum: number,
  offsetX: number,
  offsetY: number,
  frameWidth: number,
  frameHeight: number,
  effectiveScale: number,
  baseVp: PageViewport | undefined,
  baseSize: PageSize | undefined,
  defaultSize: PageSize,
  mediaBox: ReadonlyArray<number> | null,
): { xPt: number; yPt: number; vpX: number; vpY: number } {
  if (baseVp && frameWidth > 0 && frameHeight > 0) {
    const vpX = (offsetX / frameWidth) * baseVp.width;
    const vpY = (offsetY / frameHeight) * baseVp.height;
    const pt = viewportPointToSyncTexPoint(vpX, vpY, baseVp, mediaBox);
    return { xPt: pt.xPt, yPt: pt.yPt, vpX, vpY };
  }
  const resolvedSize = baseSize ?? defaultSize;
  const scaleX = frameWidth > 0 ? frameWidth / resolvedSize.width : effectiveScale;
  const scaleY = frameHeight > 0 ? frameHeight / resolvedSize.height : effectiveScale;
  const vpX = offsetX / (scaleX > 0 ? scaleX : effectiveScale);
  const vpY = offsetY / (scaleY > 0 ? scaleY : effectiveScale);
  return { xPt: vpX, yPt: vpY, vpX, vpY };
}

/**
 * Compute target `{ top, left }` scroll offsets for gentle cursor-follow or explicit SyncTeX jumps,
 * returning `null` when gentle scrolling determines no scroll adjustment is needed.
 */
export function computeScrollFrameRectTarget(
  params: ScrollFrameRectTargetParams,
): { top: number; left: number } | null {
  const { vp, frame, page, rects, gentle, viewportRect, effectiveScale, baseVp, mediaBox } = params;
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
      ? transformRectForPage(rects[0], page, effectiveScale, baseVp, mediaBox)
      : null;

  if (gentle && vp.clientHeight > 0 && vp.clientWidth > 0) {
    const gentleTarget = computeGentleScrollTarget({
      scrollTop: vp.scrollTop,
      scrollLeft: vp.scrollLeft,
      clientHeight: vp.clientHeight,
      clientWidth: vp.clientWidth,
      scrollWidth: vp.scrollWidth,
      boxTopInVp: frameRect.top - vpRect.top + (targetBox ? targetBox.top : frameRect.height * 0.35),
      boxHeight: targetBox ? Math.max(8, targetBox.height) : 14,
      boxLeftInVp: frameRect.left - vpRect.left + (targetBox ? targetBox.left : frameRect.width * 0.5),
      boxWidth: targetBox ? Math.max(8, targetBox.width) : 8,
    });
    return gentleTarget.changed ? { top: gentleTarget.top, left: gentleTarget.left } : null;
  }

  const targetCenterYInFrame = targetBox
    ? targetBox.top + targetBox.height / 2
    : frameRect.height * 0.35;
  const targetTop =
    vp.scrollTop + (frameRect.top - vpRect.top) + targetCenterYInFrame - vp.clientHeight * 0.35;

  let targetLeft = vp.scrollLeft;
  if (vp.scrollWidth > vp.clientWidth + 2) {
    const boxLeft =
      vp.scrollLeft +
      (frameRect.left - vpRect.left) +
      (targetBox ? targetBox.left : frameRect.width * 0.5);
    const boxWidth = targetBox ? targetBox.width : 0;
    const boxRight = boxLeft + boxWidth;
    if (boxLeft < vp.scrollLeft + 24 || boxRight > vp.scrollLeft + vp.clientWidth - 24) {
      targetLeft = Math.max(0, boxLeft + boxWidth / 2 - vp.clientWidth * 0.5);
    }
  }

  return { top: Math.max(0, targetTop), left: Math.max(0, targetLeft) };
}

/**
 * Find the rendered, non-deferred page with greatest vertical overlap inside `viewportEl`.
 */
export function findBestVisiblePage(
  viewportEl: RectElementLike | undefined,
  frameEls: Record<number, RectElementLike | undefined>,
  pageCount: number,
  effectiveScale: number,
  deferredPageFlags: Record<number, boolean>,
  renderedPageScales: Record<number, number>,
): number | null {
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

/**
 * Compute the center `(offsetX, offsetY)` within `bounds` intersected with `vpRect` for keyboard inverse sync.
 */
export function computeSyncCenterOffset(
  bounds: RectLike,
  vpRect: RectLike | null,
): { offsetX: number; offsetY: number } {
  let offsetX = bounds.width * 0.5;
  let offsetY = bounds.height * 0.35;
  if (vpRect) {
    const visTop = Math.max(bounds.top, vpRect.top);
    const visBottom = Math.min(bounds.bottom, vpRect.bottom);
    const visLeft = Math.max(bounds.left, vpRect.left);
    const visRight = Math.min(bounds.right, vpRect.right);
    if (visBottom > visTop) offsetY = (visTop + visBottom) * 0.5 - bounds.top;
    if (visRight > visLeft) offsetX = (visLeft + visRight) * 0.5 - bounds.left;
  }
  return { offsetX, offsetY };
}

/**
 * Compute initial per-page sizes/viewports across a document reload and determine whether layout
 * above `anchor.page` stayed geometry-stable.
 */
export function buildReloadPageGeometry(params: {
  numPages: number;
  firstViewport: PageViewport;
  defaultSize: PageSize;
  preMeasured: ReadonlyMap<number, PageViewport>;
  selectedOnReload: ReadonlySet<number>;
  prevSizes: ReadonlyArray<PageSize | undefined>;
  prevViewports: ReadonlyArray<PageViewport | undefined>;
  prevRetainedSizes: Record<number, PageSize>;
  prevRetainedViewports: Record<number, PageViewport | undefined>;
  canReuseObserver: boolean;
  anchor: ViewportAnchor | null;
}): ReloadPageGeometryResult {
  const {
    numPages,
    firstViewport,
    defaultSize,
    preMeasured,
    selectedOnReload,
    prevSizes,
    prevViewports,
    prevRetainedSizes,
    prevRetainedViewports,
    canReuseObserver,
    anchor,
  } = params;
  const nextSizes: PageSize[] = [];
  const nextViewports: Array<PageViewport | undefined> = [];

  for (let p = 1; p <= numPages; p++) {
    const carriedSize = prevSizes[p - 1] ?? prevRetainedSizes[p];
    const carriedVp = prevViewports[p - 1] ?? prevRetainedViewports[p];
    if (selectedOnReload.has(p) && carriedSize) {
      nextSizes.push({ ...carriedSize });
      nextViewports.push(carriedVp ?? firstViewport);
      continue;
    }
    const measuredVp = preMeasured.get(p);
    if (measuredVp && measuredVp.width > 0 && measuredVp.height > 0) {
      nextSizes.push({ width: measuredVp.width, height: measuredVp.height });
      nextViewports.push(measuredVp);
    } else if (carriedSize) {
      nextSizes.push({ ...carriedSize });
      nextViewports.push(carriedVp ?? firstViewport);
    } else {
      nextSizes.push({ width: defaultSize.width, height: defaultSize.height });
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
        prev !== undefined &&
        Math.abs(sz.width - prev.width) <= 0.5 &&
        Math.abs(sz.height - prev.height) <= 0.5
      );
    });

  return { nextSizes, nextViewports, geometryStable };
}

/**
 * Determine whether a candidate page should start a raster render job in Queue 1.
 */
export function shouldQueueRasterPage(
  pageNum: number,
  ctx: RenderQueuePageContext,
  isSelected: boolean,
  hasCanvas: boolean,
): boolean {
  if (
    ctx.inFlightRasters.has(pageNum) ||
    ctx.inFlightTexts.has(pageNum) ||
    ctx.failedPages.has(pageNum)
  ) {
    return false;
  }
  const currentQuality = ctx.rasteredQualityByPage.get(pageNum);
  const qualitySatisfied = currentQuality === 'full' || ctx.desiredQuality === 'draft';
  if (ctx.rasteredScaleByPage.get(pageNum) === ctx.targetScale && qualitySatisfied) return false;
  if (ctx.renderedScaleByPage.get(pageNum) === ctx.targetScale && qualitySatisfied) return false;
  const isSharpenOnly =
    ctx.desiredQuality === 'full' &&
    currentQuality === 'draft' &&
    ctx.renderedScaleByPage.get(pageNum) === ctx.targetScale;
  if (isSharpenOnly && isSelected) return false;
  if (
    ctx.pendingCommit &&
    ctx.pendingCommit.docVersion === ctx.renderDocVersion &&
    ctx.pendingCommit.scale === ctx.targetScale
  ) {
    return false;
  }
  return hasCanvas;
}

/**
 * Determine whether a candidate page should start text extraction / TextLayer construction in Queue 2.
 */
export function shouldQueueTextPage(pageNum: number, ctx: RenderQueuePageContext): boolean {
  if (
    ctx.inFlightTexts.has(pageNum) ||
    ctx.inFlightRasters.has(pageNum) ||
    ctx.failedPages.has(pageNum)
  ) {
    return false;
  }
  if (ctx.renderedScaleByPage.get(pageNum) === ctx.targetScale) return false;
  if (ctx.rasteredScaleByPage.get(pageNum) !== ctx.targetScale) return false;
  if (
    ctx.pendingCommit &&
    ctx.pendingCommit.docVersion === ctx.renderDocVersion &&
    ctx.pendingCommit.scale === ctx.targetScale &&
    ctx.pendingCommit.textReady
  ) {
    return false;
  }
  return true;
}

/**
 * Return `true` when an `ActiveSyncAnchor` or `PendingSyncTarget` is still current for follow/jump.
 */
export function isSyncTargetCurrent(
  target: PendingSyncTarget,
  state: { livePreview: boolean; liveFollowCursor: boolean; gentleFollowSeq: number },
): boolean {
  if (target.isCurrent && !target.isCurrent()) return false;
  if (
    target.gentle &&
    (!state.livePreview || !state.liveFollowCursor || target.gentleSeq !== state.gentleFollowSeq)
  ) {
    return false;
  }
  return true;
}

export interface PdfPageFrameHandle {
  isTextSelected(): boolean;
  hasCanvas(): boolean;
  paintRaster(
    scratch: HTMLCanvasElement,
    pixelWidth: number,
    pixelHeight: number,
    releaseScratch: boolean,
  ): void;
  applyTextLayer(payload: PendingTextLayerPayload | null): void;
  clearTextLayer(): void;
  clearMedia(): void;
}

export interface PdfRenderMutableState {
  pageCount: number;
  basePageWidth: number;
  basePageHeight: number;
  pageBaseSizes: PageSize[];
  pageBaseViewports: Array<PageViewport | undefined>;
  renderedPageScales: Record<number, number>;
  loadedPdfId: number;
  docVersion: number;
  pdfRenderError: string | null;
  hasFailedPages: boolean;
  deferredPageFlags: Record<number, boolean>;
  deferredRemovedMaxPage: number;
  retainedRemovedPageSizes: Record<number, PageSize>;
  retainedRemovedPageViewports: Record<number, PageViewport | undefined>;
}

export interface PdfRenderStateSnapshot extends PdfRenderMutableState {
  effectiveScale: number;
  visible: boolean;
  isStale: boolean;
  isCompiling: boolean;
  livePreview: boolean;
}

export interface PdfDocReadyEvent {
  targetPdfId: number;
  myLoadSeq: number;
  startUserScrollGen: number;
  anchor: ViewportAnchor | null;
  geometryStable: boolean;
  isCurrentLoad: () => boolean;
}

export interface PdfRenderHost {
  getState(): PdfRenderStateSnapshot;
  patchState(patch: Partial<PdfRenderMutableState>): void;
  getViewportEl(): ScrollViewportLike | undefined;
  getFrameEls(): Record<number, RectElementLike | undefined>;
  getPageFrame(pageNum: number): PdfPageFrameHandle | undefined;
  getUserScrollGen(): number;
  getDevicePixelRatio(): number;
  hasObserver(): boolean;
  disconnectObserver(): void;
  bumpObserverLayoutVersion(): void;
  setCommittedTextMeta(
    pageNum: number,
    geom: { scale: number; userUnit: number },
    rotation: string | null,
  ): void;
  deleteCommittedTextMeta(pageNum: number): void;
  onPdfLoaded(id: number): void;
  onLoadStarted(): void;
  onClearedEmpty(): void;
  cancelActiveSyncTextLease(): void;
  onDocumentReady(ev: PdfDocReadyEvent): Promise<void>;
  onLoadError(errMsg: string): void;
  onRasterPageComplete(pageNum: number): void;
  onDispose(): void;
  createWorker(): PDFWorker;
  loadDocument(bytes: Uint8Array, worker?: PDFWorker): PdfLoadHandle;
  getPageWithViewport(
    doc: PDFDocumentProxy,
    pageNum: number,
  ): Promise<{ page: PDFPageProxy; viewport: PageViewport }>;
  renderPageRaster(
    doc: PDFDocumentProxy,
    pageNum: number,
    scale: number,
    onRasterReady: (raster: PendingRasterPayload) => void,
    opts?: { maxDpr?: number; cleanup?: boolean; useScratchPool?: boolean },
  ): PdfRasterHandle;
  renderPageText(
    doc: PDFDocumentProxy,
    pageNum: number,
    scale: number,
    buildTextLayer?: boolean,
    source?: PageTextLease | null,
  ): PdfTextHandle;
  createTextExtractor(opts: {
    maxConcurrent: number;
    cleanupPage: boolean;
    onSlotAvailable: () => void;
  }): PageTextExtractor;
  clearScratchPool(): void;
}

/**
 * Headless coordinator owning PDF.js document/worker lifecycle, two-pass HiDPI sharpening,
 * bounded raster/text rendering queues, and selection-guard reconciliation.
 */
export class PdfRenderCoordinator {
  readonly selectionGuard: PdfSelectionGuard;
  readonly nearPages = new Set<number>();

  private readonly host: PdfRenderHost;
  private readonly textExtractor: PageTextExtractor;
  private readonly renderedScaleByPage = new Map<number, number>();
  private readonly rasteredScaleByPage = new Map<number, number>();
  private readonly rasteredQualityByPage = new Map<number, 'draft' | 'full'>();
  private readonly pageTextDataCache = new Map<number, PdfPageTextData>();
  private readonly failedPages = new Set<number>();
  private readonly measuredPageViewports = new Map<number, PageViewport>();
  private readonly committedTextDocVersions: Record<number, number> = {};
  private readonly inFlightRasters = new Map<
    number,
    { scale: number; docVersion: number; quality: 'draft' | 'full'; handle: PdfRasterHandle }
  >();
  private readonly inFlightTexts = new Map<
    number,
    { scale: number; docVersion: number; handle: PdfTextHandle }
  >();
  private readonly pendingDestroyDocs = new Set<PDFDocumentProxy>();

  private currentDoc: PDFDocumentProxy | null = null;
  private pdfWorker: PDFWorker | null = null;
  private activeLoadHandle: PdfLoadHandle | null = null;
  private pendingDestroyTimer: ReturnType<typeof setTimeout> | undefined;
  private activePages = new Map<number, PDFPageProxy>();
  private preferDraftDprDocVersion = 0;
  private sharpenPromotedForDoc = false;
  private sharpenTimer: ReturnType<typeof setTimeout> | undefined;
  private failedBucketKey = '';
  private loadSeq = 0;
  private unmounted = false;

  constructor(host: PdfRenderHost) {
    this.host = host;
    this.selectionGuard = new PdfSelectionGuard(
      (pageNum) => host.getPageFrame(pageNum)?.isTextSelected() ?? false,
    );
    this.textExtractor = host.createTextExtractor({
      maxConcurrent: MAX_CONCURRENT_TEXTS,
      cleanupPage: false,
      onSlotAvailable: () => {
        if (!this.unmounted && this.host.getState().visible) this.pumpRenderQueue();
      },
    });
  }

  getCurrentDoc(): PDFDocumentProxy | null {
    return this.currentDoc;
  }

  getLoadSeq(): number {
    return this.loadSeq;
  }

  getCachedTextData(pageNum: number): PdfPageTextData | null {
    return this.pageTextDataCache.get(pageNum) ?? null;
  }

  setCachedTextData(pageNum: number, data: PdfPageTextData): void {
    this.pageTextDataCache.set(pageNum, data);
  }

  getMeasuredViewport(pageNum: number): PageViewport | undefined {
    return this.measuredPageViewports.get(pageNum);
  }

  setMeasuredViewport(pageNum: number, vp: PageViewport): void {
    this.measuredPageViewports.set(pageNum, vp);
  }

  getMeasuredOrBaseViewport(pageNum: number): PageViewport | undefined {
    return (
      this.measuredPageViewports.get(pageNum) ??
      this.host.getState().pageBaseViewports[pageNum - 1]
    );
  }

  getCachedExtractedText(doc: PDFDocumentProxy, pageNum: number): CachedPageTextContent | null {
    return this.textExtractor.getCached(doc, pageNum);
  }

  acquireHighPriorityTextLease(doc: PDFDocumentProxy, pageNum: number): PageTextLease {
    return this.textExtractor.acquire(doc, pageNum, { priority: 'high' });
  }

  ensurePdfWorker(): PDFWorker {
    if (!this.pdfWorker || this.pdfWorker.destroyed) {
      this.pdfWorker = this.host.createWorker();
    }
    return this.pdfWorker;
  }

  private syncFlags(): void {
    this.host.patchState({ deferredPageFlags: this.selectionGuard.getDeferredPageFlags() });
  }

  private syncRemovedMirror(): void {
    this.host.patchState({
      deferredRemovedMaxPage: this.selectionGuard.deferredRemovedMaxPage,
      retainedRemovedPageSizes: { ...this.selectionGuard.retainedRemovedPageSizes },
      retainedRemovedPageViewports: { ...this.selectionGuard.retainedRemovedPageViewports },
    });
  }

  private cancelInFlightText(pageNum: number): void {
    const inFlight = this.inFlightTexts.get(pageNum);
    if (!inFlight) return;
    inFlight.handle.cancel();
    this.inFlightTexts.delete(pageNum);
  }

  cancelAllInFlightRenders(): void {
    for (const entry of this.inFlightRasters.values()) entry.handle.cancel();
    this.inFlightRasters.clear();
    for (const pageNum of Array.from(this.inFlightTexts.keys())) this.cancelInFlightText(pageNum);
  }

  private async destroyDoc(doc: PDFDocumentProxy | null): Promise<void> {
    if (!doc) return;
    try {
      await doc.destroy();
    } catch {
      // Ignore cleanup errors on already destroyed PDF proxies
    } finally {
      this.textExtractor.releaseDestroyedDocument(doc);
    }
  }

  private flushPendingDestroyDocs(): void {
    if (this.pendingDestroyTimer !== undefined) {
      clearTimeout(this.pendingDestroyTimer);
      this.pendingDestroyTimer = undefined;
    }
    if (this.pendingDestroyDocs.size === 0) return;
    const docs = Array.from(this.pendingDestroyDocs);
    this.pendingDestroyDocs.clear();
    for (const doc of docs) void this.destroyDoc(doc);
  }

  private queueDeferredDestroyDoc(doc: PDFDocumentProxy | null): void {
    if (!doc) return;
    if (this.unmounted) {
      void this.destroyDoc(doc);
      return;
    }
    this.pendingDestroyDocs.add(doc);
    while (this.pendingDestroyDocs.size > 1) {
      const oldest = this.pendingDestroyDocs.values().next().value;
      if (!oldest) break;
      this.pendingDestroyDocs.delete(oldest);
      void this.destroyDoc(oldest);
    }
    if (this.pendingDestroyTimer !== undefined) clearTimeout(this.pendingDestroyTimer);
    this.pendingDestroyTimer = setTimeout(() => {
      this.pendingDestroyTimer = undefined;
      this.flushPendingDestroyDocs();
    }, 500);
  }

  private clearSharpenTimer(): void {
    if (this.sharpenTimer !== undefined) {
      clearTimeout(this.sharpenTimer);
      this.sharpenTimer = undefined;
    }
  }

  private maybeScheduleSharpen(): void {
    const st = this.host.getState();
    if (
      this.unmounted ||
      this.preferDraftDprDocVersion !== st.docVersion ||
      this.sharpenPromotedForDoc ||
      !st.livePreview ||
      st.isCompiling ||
      st.isStale ||
      !st.visible ||
      !this.currentDoc ||
      st.pageCount === 0 ||
      this.nearPages.size === 0
    ) {
      return;
    }
    const targetScale = st.effectiveScale;
    for (const p of this.nearPages) {
      if (this.rasteredScaleByPage.get(p) !== targetScale) return;
    }
    if (this.sharpenTimer !== undefined) return;
    const scheduledDocVersion = st.docVersion;
    this.sharpenTimer = setTimeout(() => {
      this.sharpenTimer = undefined;
      const latest = this.host.getState();
      if (
        this.unmounted ||
        latest.docVersion !== scheduledDocVersion ||
        this.preferDraftDprDocVersion !== scheduledDocVersion ||
        this.sharpenPromotedForDoc ||
        !latest.livePreview ||
        latest.isCompiling ||
        latest.isStale ||
        !latest.visible
      ) {
        return;
      }
      this.sharpenPromotedForDoc = true;
      this.pumpRenderQueue();
    }, LIVE_SHARPEN_IDLE_MS);
  }

  applyPageViewportMetadata(pageNum: number, baseViewport: PageViewport | null): boolean {
    if (!baseViewport || baseViewport.width <= 0 || baseViewport.height <= 0) return false;
    this.measuredPageViewports.set(pageNum, baseViewport);
    const st = this.host.getState();
    let changed = false;
    if (!viewportsMatch(st.pageBaseViewports[pageNum - 1], baseViewport)) {
      st.pageBaseViewports[pageNum - 1] = baseViewport;
      changed = true;
    }
    const prevSize = st.pageBaseSizes[pageNum - 1];
    if (
      !prevSize ||
      Math.abs(prevSize.width - baseViewport.width) > 0.5 ||
      Math.abs(prevSize.height - baseViewport.height) > 0.5
    ) {
      st.pageBaseSizes[pageNum - 1] = { width: baseViewport.width, height: baseViewport.height };
      changed = true;
    }
    return changed;
  }

  private clearStaleTextLayerForDoc(pageNum: number, renderDocVersion: number): void {
    if (
      this.committedTextDocVersions[pageNum] !== undefined &&
      this.committedTextDocVersions[pageNum] !== renderDocVersion
    ) {
      this.host.getPageFrame(pageNum)?.clearTextLayer();
      this.host.deleteCommittedTextMeta(pageNum);
      delete this.committedTextDocVersions[pageNum];
    }
  }

  private commitTextResult(
    pageNum: number,
    renderDocVersion: number,
    scale: number,
    userUnit: number,
    baseViewport: PageViewport | null,
    payload: PendingTextLayerPayload | null,
    textData: PdfPageTextData | null,
  ): void {
    const st = this.host.getState();
    this.applyPageViewportMetadata(pageNum, baseViewport);
    this.host.getPageFrame(pageNum)?.applyTextLayer(payload);
    this.host.setCommittedTextMeta(pageNum, { scale, userUnit }, payload?.mainRotation ?? null);
    this.committedTextDocVersions[pageNum] = renderDocVersion;
    if (textData) this.pageTextDataCache.set(pageNum, textData);
    else this.pageTextDataCache.delete(pageNum);
    this.renderedScaleByPage.set(pageNum, scale);
    st.renderedPageScales[pageNum] = scale;
  }

  private releaseCanvasMemory(pageNum: number): void {
    const st = this.host.getState();
    const inFlightRaster = this.inFlightRasters.get(pageNum);
    if (inFlightRaster) {
      inFlightRaster.handle.cancel();
      this.inFlightRasters.delete(pageNum);
    }
    this.cancelInFlightText(pageNum);
    this.selectionGuard.disposePendingCommit(pageNum);
    this.selectionGuard.deferredReloadPages.delete(pageNum);
    this.syncFlags();
    this.rasteredScaleByPage.delete(pageNum);
    this.rasteredQualityByPage.delete(pageNum);
    this.renderedScaleByPage.delete(pageNum);
    delete st.renderedPageScales[pageNum];
    this.host.deleteCommittedTextMeta(pageNum);
    delete this.committedTextDocVersions[pageNum];
    try {
      this.activePages.get(pageNum)?.cleanup();
    } catch {
      // Ignore cleanup errors on already destroyed pages
    }
    this.activePages.delete(pageNum);
    this.host.getPageFrame(pageNum)?.clearMedia();
    const measuredVp = this.measuredPageViewports.get(pageNum);
    if (measuredVp && pageNum <= st.pageCount) this.applyPageViewportMetadata(pageNum, measuredVp);
  }

  private evictDistantPages(): void {
    const pageCount = this.host.getState().pageCount;
    for (const p of this.selectionGuard.computeEvictablePages(this.nearPages, pageCount)) {
      this.releaseCanvasMemory(p);
    }
  }

  private clearPerDocCaches(maxKeptPage = 0): void {
    this.clearSharpenTimer();
    this.rasteredScaleByPage.clear();
    this.rasteredQualityByPage.clear();
    this.renderedScaleByPage.clear();
    this.pageTextDataCache.clear();
    this.failedPages.clear();
    this.measuredPageViewports.clear();
    this.host.patchState({ renderedPageScales: {}, hasFailedPages: false });
    for (const key of Object.keys(this.committedTextDocVersions)) {
      const p = Number(key);
      if (p > maxKeptPage) {
        this.host.deleteCommittedTextMeta(p);
        delete this.committedTextDocVersions[p];
      }
    }
    this.failedBucketKey = '';
  }

  private isStaleJobExit(
    wasActive: boolean,
    doc: PDFDocumentProxy,
    renderDocVersion: number,
    targetScale: number,
  ): boolean {
    const st = this.host.getState();
    if (
      !wasActive ||
      this.unmounted ||
      this.currentDoc !== doc ||
      st.docVersion !== renderDocVersion ||
      st.effectiveScale !== targetScale
    ) {
      if (!this.unmounted && this.currentDoc === doc && st.visible) this.pumpRenderQueue();
      return true;
    }
    return false;
  }

  private recordJobFailure(pageNum: number, err: unknown): void {
    this.failedPages.add(pageNum);
    this.host.patchState({
      hasFailedPages: true,
      pdfRenderError: err instanceof Error ? err.message : String(err),
    });
    this.pumpRenderQueue();
  }

  private startRasterJob(
    doc: PDFDocumentProxy,
    pageNum: number,
    renderDocVersion: number,
    targetScale: number,
    quality: 'draft' | 'full',
  ): void {
    const renderUserUnit =
      this.measuredPageViewports.get(pageNum)?.userUnit ??
      this.host.getState().pageBaseViewports[pageNum - 1]?.userUnit ??
      1;
    let myHandle: PdfRasterHandle | null = null;
    let skippedSharpenDueToSelection = false;
    let wasSharpenOnlyPass = false;
    const isCurrentRaster = () => {
      const st = this.host.getState();
      return Boolean(
        myHandle &&
          !this.unmounted &&
          this.inFlightRasters.get(pageNum)?.handle === myHandle &&
          st.docVersion === renderDocVersion &&
          this.currentDoc === doc &&
          st.effectiveScale === targetScale,
      );
    };

    myHandle = this.host.renderPageRaster(
      doc,
      pageNum,
      targetScale,
      (raster: PendingRasterPayload) => {
        if (!isCurrentRaster()) return;
        if (raster.page && this.currentDoc === doc) this.activePages.set(pageNum, raster.page);
        this.measuredPageViewports.set(pageNum, raster.baseViewport);
        const actualUserUnit = raster.baseViewport.userUnit ?? renderUserUnit;
        const isSharpenOnlyPass =
          quality === 'full' &&
          this.renderedScaleByPage.get(pageNum) === targetScale &&
          this.committedTextDocVersions[pageNum] === renderDocVersion;
        if (isSharpenOnlyPass) wasSharpenOnlyPass = true;
        if (this.host.getPageFrame(pageNum)?.isTextSelected()) {
          if (isSharpenOnlyPass) {
            skippedSharpenDueToSelection = true;
            return;
          }
          raster.takeOwnership();
          this.selectionGuard.setPendingCommit(pageNum, {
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
          this.syncFlags();
          return;
        }
        this.selectionGuard.disposePendingCommit(pageNum);
        this.selectionGuard.deferredReloadPages.delete(pageNum);
        this.syncFlags();
        this.host
          .getPageFrame(pageNum)
          ?.paintRaster(raster.scratch, raster.pixelWidth, raster.pixelHeight, false);
        this.applyPageViewportMetadata(pageNum, raster.baseViewport);
        if (this.renderedScaleByPage.get(pageNum) !== targetScale) {
          this.renderedScaleByPage.delete(pageNum);
          delete this.host.getState().renderedPageScales[pageNum];
        }
        this.clearStaleTextLayerForDoc(pageNum, renderDocVersion);
      },
      { maxDpr: quality === 'draft' ? 1 : 3, cleanup: false, useScratchPool: true },
    );
    const handle = myHandle;
    this.inFlightRasters.set(pageNum, { scale: targetScale, docVersion: renderDocVersion, quality, handle });

    void handle.promise
      .then((res) => {
        const wasActive = this.inFlightRasters.get(pageNum)?.handle === handle;
        if (wasActive) this.inFlightRasters.delete(pageNum);
        if (this.isStaleJobExit(wasActive, doc, renderDocVersion, targetScale)) return;
        if (!res.cancelled) {
          this.rasteredScaleByPage.set(pageNum, targetScale);
          if (!skippedSharpenDueToSelection) this.rasteredQualityByPage.set(pageNum, quality);
          if (res.baseViewport && res.baseViewport.width > 0 && res.baseViewport.height > 0) {
            this.measuredPageViewports.set(pageNum, res.baseViewport);
            if (!this.selectionGuard.isPageDisplayGeometryDeferred(pageNum)) {
              this.applyPageViewportMetadata(pageNum, res.baseViewport);
            }
          } else if (
            res.width > 0 &&
            res.height > 0 &&
            targetScale > 0 &&
            !this.selectionGuard.isPageDisplayGeometryDeferred(pageNum)
          ) {
            const unscaledW = res.width / targetScale;
            const unscaledH = res.height / targetScale;
            const sizes = this.host.getState().pageBaseSizes;
            const prev = sizes[pageNum - 1];
            if (!prev || Math.abs(prev.width - unscaledW) > 0.5 || Math.abs(prev.height - unscaledH) > 0.5) {
              sizes[pageNum - 1] = { width: unscaledW, height: unscaledH };
            }
          }
          if (!wasSharpenOnlyPass) this.host.onRasterPageComplete(pageNum);
          if (this.failedPages.size === 0) this.host.patchState({ pdfRenderError: null });
          const allNearRastered =
            this.nearPages.size > 0 &&
            Array.from(this.nearPages).every((p) => this.rasteredScaleByPage.get(p) === targetScale);
          if (allNearRastered) {
            this.flushPendingDestroyDocs();
            this.maybeScheduleSharpen();
          }
        }
        this.pumpRenderQueue();
      })
      .catch((err) => {
        const wasActive = this.inFlightRasters.get(pageNum)?.handle === handle;
        if (wasActive) this.inFlightRasters.delete(pageNum);
        if (this.isStaleJobExit(wasActive, doc, renderDocVersion, targetScale)) return;
        this.recordJobFailure(pageNum, err);
      });
  }

  private startTextJob(
    doc: PDFDocumentProxy,
    pageNum: number,
    renderDocVersion: number,
    targetScale: number,
  ): void {
    const renderUserUnit =
      this.measuredPageViewports.get(pageNum)?.userUnit ??
      this.host.getState().pageBaseViewports[pageNum - 1]?.userUnit ??
      1;
    const lease = this.textExtractor.acquire(doc, pageNum, { priority: 'normal' });
    const handle = this.host.renderPageText(doc, pageNum, targetScale, true, lease);
    this.inFlightTexts.set(pageNum, { scale: targetScale, docVersion: renderDocVersion, handle });

    void handle.promise
      .then((res) => {
        const wasActive = this.inFlightTexts.get(pageNum)?.handle === handle;
        if (wasActive) this.inFlightTexts.delete(pageNum);
        if (this.isStaleJobExit(wasActive, doc, renderDocVersion, targetScale)) return;
        if (!res.cancelled) {
          if (res.baseViewport && res.baseViewport.width > 0 && res.baseViewport.height > 0) {
            this.measuredPageViewports.set(pageNum, res.baseViewport);
          }
          const actualUserUnit = res.baseViewport?.userUnit ?? renderUserUnit;
          const existing = this.selectionGuard.pendingPageCommits.get(pageNum);
          if (this.host.getPageFrame(pageNum)?.isTextSelected()) {
            this.selectionGuard.recordPendingText(pageNum, {
              docVersion: renderDocVersion,
              scale: targetScale,
              userUnit: actualUserUnit,
              baseViewport: res.baseViewport,
              payload: res.payload,
              textData: res.textData,
              textLayerFailed: res.textLayerFailed,
            });
            this.syncFlags();
          } else {
            if (
              existing &&
              existing.docVersion === renderDocVersion &&
              existing.scale === targetScale &&
              !existing.rasterApplied &&
              existing.rasterCanvas
            ) {
              this.host
                .getPageFrame(pageNum)
                ?.paintRaster(existing.rasterCanvas, existing.pixelWidth, existing.pixelHeight, true);
              existing.rasterCanvas = null;
              this.applyPageViewportMetadata(pageNum, existing.baseViewport ?? res.baseViewport);
            }
            this.selectionGuard.disposePendingCommit(pageNum);
            this.selectionGuard.deferredReloadPages.delete(pageNum);
            this.syncFlags();
            this.commitTextResult(
              pageNum,
              renderDocVersion,
              targetScale,
              actualUserUnit,
              res.baseViewport,
              res.payload,
              res.textData,
            );
          }
          if (this.failedPages.size === 0) this.host.patchState({ pdfRenderError: null });
        }
        this.pumpRenderQueue();
      })
      .catch((err) => {
        const wasActive = this.inFlightTexts.get(pageNum)?.handle === handle;
        if (wasActive) this.inFlightTexts.delete(pageNum);
        if (this.isStaleJobExit(wasActive, doc, renderDocVersion, targetScale)) return;
        this.recordJobFailure(pageNum, err);
      });
  }

  pumpRenderQueue(): void {
    const st = this.host.getState();
    if (this.unmounted || !st.visible || !this.currentDoc || st.pageCount === 0) return;

    const doc = this.currentDoc;
    const targetScale = st.effectiveScale;
    const renderDocVersion = st.docVersion;
    const desiredQuality: 'draft' | 'full' =
      this.preferDraftDprDocVersion === renderDocVersion &&
      st.livePreview &&
      !this.sharpenPromotedForDoc
        ? 'draft'
        : 'full';
    const bucketKey = `${renderDocVersion}:${targetScale}`;
    if (this.failedBucketKey !== bucketKey) {
      this.failedBucketKey = bucketKey;
      this.failedPages.clear();
      this.host.patchState({ hasFailedPages: false });
      this.clearSharpenTimer();
    }

    for (const [pageNum, entry] of Array.from(this.inFlightRasters.entries())) {
      if (entry.scale !== targetScale || entry.docVersion !== renderDocVersion) {
        entry.handle.cancel();
        this.inFlightRasters.delete(pageNum);
      }
    }
    for (const [pageNum, entry] of Array.from(this.inFlightTexts.entries())) {
      if (entry.scale !== targetScale || entry.docVersion !== renderDocVersion) {
        this.cancelInFlightText(pageNum);
      }
    }

    if (
      this.selectionGuard.pruneSuperseded(
        renderDocVersion,
        targetScale,
        this.renderedScaleByPage,
        this.rasteredScaleByPage,
        this.rasteredQualityByPage,
      )
    ) {
      this.syncFlags();
    }

    this.evictDistantPages();

    const orderedCandidates = Array.from(this.nearPages)
      .filter((p) => p >= 1 && p <= doc.numPages)
      .sort((a, b) => a - b);

    const buildCtx = (pageNum: number): RenderQueuePageContext => ({
      renderDocVersion,
      targetScale,
      desiredQuality,
      inFlightRasters: this.inFlightRasters,
      inFlightTexts: this.inFlightTexts,
      failedPages: this.failedPages,
      rasteredScaleByPage: this.rasteredScaleByPage,
      rasteredQualityByPage: this.rasteredQualityByPage,
      renderedScaleByPage: this.renderedScaleByPage,
      pendingCommit: this.selectionGuard.pendingPageCommits.get(pageNum),
    });

    for (const pageNum of orderedCandidates) {
      if (this.inFlightRasters.size >= MAX_CONCURRENT_RASTERS) break;
      const frame = this.host.getPageFrame(pageNum);
      if (
        shouldQueueRasterPage(
          pageNum,
          buildCtx(pageNum),
          frame?.isTextSelected() ?? false,
          Boolean(frame?.hasCanvas()),
        )
      ) {
        this.startRasterJob(doc, pageNum, renderDocVersion, targetScale, desiredQuality);
      }
    }

    for (const pageNum of orderedCandidates) {
      if (this.inFlightTexts.size >= MAX_CONCURRENT_TEXTS) break;
      if (!shouldQueueTextPage(pageNum, buildCtx(pageNum))) continue;
      const alreadyCachedOrActive =
        this.textExtractor.hasCached(doc, pageNum) || this.textExtractor.isPageActive(doc, pageNum);
      if (
        !alreadyCachedOrActive &&
        (this.textExtractor.isPageSettling(doc, pageNum) ||
          this.textExtractor.getOccupiedSlots() >= MAX_CONCURRENT_TEXTS)
      ) {
        continue;
      }
      this.startTextJob(doc, pageNum, renderDocVersion, targetScale);
    }
  }

  retryFailedPages(): void {
    this.failedPages.clear();
    this.host.patchState({ hasFailedPages: false, pdfRenderError: null });
    this.pumpRenderQueue();
  }

  loadPdf(bytes: Uint8Array | null, targetPdfId: number): void {
    const myLoadSeq = ++this.loadSeq;
    if (this.activeLoadHandle) {
      void this.activeLoadHandle.cancel();
      this.activeLoadHandle = null;
    }

    this.host.patchState({ loadedPdfId: 0 });
    this.host.onLoadStarted();
    this.host.onPdfLoaded(0);

    if (!bytes || bytes.byteLength === 0) {
      this.host.disconnectObserver();
      this.host.bumpObserverLayoutVersion();
      this.preferDraftDprDocVersion = 0;
      this.sharpenPromotedForDoc = true;
      this.cancelAllInFlightRenders();
      this.selectionGuard.reset();
      this.syncFlags();
      this.syncRemovedMirror();
      this.nearPages.clear();
      this.clearPerDocCaches(0);
      this.host.patchState({
        pageCount: 0,
        pageBaseSizes: [],
        pageBaseViewports: [],
        pdfRenderError: null,
        docVersion: 0,
      });
      this.host.onClearedEmpty();
      this.flushPendingDestroyDocs();
      this.activePages.clear();
      const oldDoc = this.currentDoc;
      this.currentDoc = null;
      if (oldDoc) this.textExtractor.disposeDocument(oldDoc);
      void this.destroyDoc(oldDoc);
      return;
    }

    const loadHandle = this.host.loadDocument(bytes, this.ensurePdfWorker());
    this.activeLoadHandle = loadHandle;

    void (async () => {
      const startUserScrollGen = this.host.getUserScrollGen();
      let loadedDoc: PDFDocumentProxy | null = null;
      let transferredOwnership = false;
      try {
        loadedDoc = await loadHandle.promise;
        if (this.activeLoadHandle === loadHandle) this.activeLoadHandle = null;
        if (this.unmounted || myLoadSeq !== this.loadSeq) return;

        const beforeState = this.host.getState();
        const preservedVisible = beforeState.visible
          ? computeCurrentlyVisiblePages(
              this.host.getViewportEl(),
              this.host.getFrameEls(),
              beforeState.pageCount,
              loadedDoc.numPages,
              beforeState.visible,
            )
          : [1];
        const uniquePreMeasurePages = Array.from(
          new Set([
            1,
            ...(beforeState.visible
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
              const { page, viewport } = await this.host.getPageWithViewport(loadedDoc!, p);
              nextActivePages.set(p, page);
              if (p === 1) {
                firstViewport = viewport;
                preMeasured.set(1, viewport);
              } else if (viewport.width > 0 && viewport.height > 0) {
                preMeasured.set(p, viewport);
              }
            } catch (err) {
              if (p === 1) throw err;
            }
          }),
        );
        if (this.unmounted || myLoadSeq !== this.loadSeq) {
          nextActivePages.clear();
          return;
        }

        const st = this.host.getState();
        const prevSizes = st.pageBaseSizes;
        const prevViewports = st.pageBaseViewports;
        const prevPageCount = st.pageCount;
        const anchor =
          st.visible && this.host.getUserScrollGen() === startUserScrollGen
            ? captureViewportAnchor(
                this.host.getViewportEl(),
                this.host.getFrameEls(),
                prevPageCount,
                loadedDoc.numPages,
                st.visible,
              )
            : null;

        const snapshot = this.selectionGuard.snapshotReloadSelection({
          prevPageCount,
          nextPageCount: loadedDoc.numPages,
          prevPageSizes: prevSizes,
          prevPageViewports: prevViewports,
          defaultPageSize: { width: st.basePageWidth, height: st.basePageHeight },
        });

        const canReuseObserver = Boolean(
          st.visible &&
            this.host.hasObserver() &&
            prevPageCount === loadedDoc.numPages &&
            snapshot.maxSelectedRemoved === 0 &&
            snapshot.prevDeferredRemovedMaxPage === 0,
        );
        if (!canReuseObserver) {
          this.host.disconnectObserver();
          this.host.bumpObserverLayoutVersion();
        }
        this.cancelAllInFlightRenders();
        this.host.cancelActiveSyncTextLease();
        if (!canReuseObserver) {
          this.nearPages.clear();
          for (const p of preservedVisible) this.nearPages.add(p);
        } else if (this.nearPages.size === 0) {
          for (const p of preservedVisible) this.nearPages.add(p);
        }
        this.clearPerDocCaches(snapshot.maxKeptPage);
        for (const [p, vp] of preMeasured.entries()) this.measuredPageViewports.set(p, vp);

        const oldDoc = this.currentDoc;
        this.currentDoc = loadedDoc;
        transferredOwnership = true;
        this.activePages.clear();
        this.activePages = nextActivePages;
        if (oldDoc) {
          this.textExtractor.disposeDocument(oldDoc);
          this.queueDeferredDestroyDoc(oldDoc);
        }

        const w = firstViewport.width > 0 ? firstViewport.width : 612;
        const h = firstViewport.height > 0 ? firstViewport.height : 792;
        this.syncFlags();
        this.syncRemovedMirror();

        const { nextSizes, nextViewports, geometryStable } = buildReloadPageGeometry({
          numPages: loadedDoc.numPages,
          firstViewport,
          defaultSize: { width: w, height: h },
          preMeasured,
          selectedOnReload: snapshot.selectedOnReload,
          prevSizes,
          prevViewports,
          prevRetainedSizes: snapshot.prevRetainedSizes,
          prevRetainedViewports: snapshot.prevRetainedViewports,
          canReuseObserver,
          anchor,
        });

        if (st.docVersion > 0 && st.livePreview && this.host.getDevicePixelRatio() > 1.1) {
          this.preferDraftDprDocVersion = myLoadSeq;
          this.sharpenPromotedForDoc = false;
        } else {
          this.preferDraftDprDocVersion = 0;
          this.sharpenPromotedForDoc = true;
        }
        this.host.patchState({
          basePageWidth: w,
          basePageHeight: h,
          pageCount: loadedDoc.numPages,
          pageBaseSizes: nextSizes,
          pageBaseViewports: nextViewports,
          pdfRenderError: null,
          docVersion: myLoadSeq,
          loadedPdfId: targetPdfId,
        });
        this.host.onPdfLoaded(targetPdfId);
        if (canReuseObserver) this.pumpRenderQueue();

        await this.host.onDocumentReady({
          targetPdfId,
          myLoadSeq,
          startUserScrollGen,
          anchor,
          geometryStable,
          isCurrentLoad: () => !this.unmounted && myLoadSeq === this.loadSeq,
        });
      } catch (err) {
        if (this.activeLoadHandle === loadHandle) this.activeLoadHandle = null;
        const errMsg = err instanceof Error ? err.message : String(err);
        if (
          this.pdfWorker?.destroyed ||
          /worker\b.*\b(?:destroyed|terminated)|\b(?:destroyed|terminated)\b.*\bworker/i.test(errMsg)
        ) {
          if (this.pdfWorker && !this.pdfWorker.destroyed) {
            try {
              this.pdfWorker.destroy();
            } catch {
              // Ignore cleanup errors on failed worker
            }
          }
          this.pdfWorker = null;
        }
        if (!this.unmounted && myLoadSeq === this.loadSeq) {
          this.host.patchState({ loadedPdfId: 0, pdfRenderError: errMsg });
          this.host.onLoadError(errMsg);
          this.host.onPdfLoaded(0);
        }
      } finally {
        if (!transferredOwnership) {
          await loadHandle.cancel();
          if (loadedDoc) await this.destroyDoc(loadedDoc);
        }
      }
    })();
  }

  handleSharpenEffect(
    isLive: boolean,
    compiling: boolean,
    stale: boolean,
    isVis: boolean,
    ver: number,
  ): void {
    if (ver <= 0) return;
    if (!isLive && this.preferDraftDprDocVersion === ver && !this.sharpenPromotedForDoc) {
      this.clearSharpenTimer();
      this.sharpenPromotedForDoc = true;
      this.pumpRenderQueue();
      return;
    }
    if (compiling || stale || !isVis) {
      this.clearSharpenTimer();
      return;
    }
    this.maybeScheduleSharpen();
  }

  handleSelectionChange(): void {
    if (this.unmounted) return;
    const st = this.host.getState();
    const res = this.selectionGuard.reconcileSelectionChange(
      {
        docVersion: st.docVersion,
        effectiveScale: st.effectiveScale,
        pageCount: st.pageCount,
        nearPages: this.nearPages,
        preferDraftDprDocVersion: this.preferDraftDprDocVersion,
        sharpenPromotedForDoc: this.sharpenPromotedForDoc,
        rasteredScaleByPage: this.rasteredScaleByPage,
        rasteredQualityByPage: this.rasteredQualityByPage,
        inFlightRasters: this.inFlightRasters,
      },
      {
        onCommitRaster: (p: number, entry: PendingPageCommit) => {
          if (entry.rasterCanvas) {
            this.host
              .getPageFrame(p)
              ?.paintRaster(entry.rasterCanvas, entry.pixelWidth, entry.pixelHeight, true);
            entry.rasterCanvas = null;
          }
          this.applyPageViewportMetadata(p, entry.baseViewport);
          if (!entry.textReady && this.renderedScaleByPage.get(p) !== entry.scale) {
            this.renderedScaleByPage.delete(p);
            delete st.renderedPageScales[p];
          }
        },
        onCommitText: (p: number, entry: PendingPageCommit) => {
          this.commitTextResult(
            p,
            st.docVersion,
            entry.scale,
            entry.userUnit,
            entry.baseViewport,
            entry.payload,
            entry.textData,
          );
        },
        onClearStaleText: (p: number, currentDocVer: number) => {
          this.clearStaleTextLayerForDoc(p, currentDocVer);
        },
        onDiscardStaleCommit: (p: number, entry: PendingPageCommit) => {
          if (entry.docVersion === st.docVersion && this.renderedScaleByPage.get(p) === entry.scale) {
            this.renderedScaleByPage.delete(p);
            delete st.renderedPageScales[p];
          }
        },
        onApplyDeferredReloadMetadata: (p: number) => {
          if (p <= st.pageCount) {
            const vp = this.measuredPageViewports.get(p);
            if (vp) this.applyPageViewportMetadata(p, vp);
          }
        },
        onReleaseRemovedPage: (p: number) => {
          this.releaseCanvasMemory(p);
        },
      },
    );
    this.syncFlags();
    if (res.releasedRemoved) this.syncRemovedMirror();
    if (res.changed) {
      this.evictDistantPages();
      this.pumpRenderQueue();
    }
  }

  dispose(): void {
    this.unmounted = true;
    if (this.pendingDestroyTimer !== undefined) {
      clearTimeout(this.pendingDestroyTimer);
      this.pendingDestroyTimer = undefined;
    }
    this.clearSharpenTimer();
    this.host.disconnectObserver();
    this.cancelAllInFlightRenders();
    this.host.onDispose();
    this.selectionGuard.disposeAllPendingCommits();
    const loadCancelPromise = this.activeLoadHandle
      ? this.activeLoadHandle.cancel()
      : Promise.resolve();
    this.activeLoadHandle = null;
    this.textExtractor.disposeAll();
    this.activePages.clear();
    const docsToDestroy: PDFDocumentProxy[] = [...this.pendingDestroyDocs];
    this.pendingDestroyDocs.clear();
    const docToDestroy = this.currentDoc;
    this.currentDoc = null;
    if (docToDestroy) docsToDestroy.push(docToDestroy);
    const workerToDestroy = this.pdfWorker;
    this.pdfWorker = null;
    this.host.clearScratchPool();
    void Promise.allSettled([
      ...docsToDestroy.map((doc) => this.destroyDoc(doc)),
      loadCancelPromise,
    ]).finally(() => {
      try {
        workerToDestroy?.destroy();
      } catch {
        // Ignore worker destroy errors on unmount
      }
    });
  }
}
