import type { PageViewport } from 'pdfjs-dist';
import type { PdfPageTextData } from './types.ts';
import type { PendingTextLayerPayload } from './pdf.ts';

export interface PageSize {
  width: number;
  height: number;
}

export interface PendingPageCommit {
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

export interface PendingTextCommitInput {
  docVersion: number;
  scale: number;
  userUnit: number;
  baseViewport: PageViewport | null;
  payload: PendingTextLayerPayload | null;
  textData: PdfPageTextData | null;
  textLayerFailed: boolean;
}

export interface SelectionSnapshotParams {
  prevPageCount: number;
  nextPageCount: number;
  prevPageSizes: ReadonlyArray<PageSize | undefined>;
  prevPageViewports: ReadonlyArray<PageViewport | undefined>;
  defaultPageSize: PageSize;
}

export interface SelectionSnapshotResult {
  selectedOnReload: Set<number>;
  maxSelectedRemoved: number;
  prevDeferredRemovedMaxPage: number;
  maxKeptPage: number;
  nextRetainedSizes: Record<number, PageSize>;
  nextRetainedViewports: Record<number, PageViewport | undefined>;
  prevRetainedSizes: Record<number, PageSize>;
  prevRetainedViewports: Record<number, PageViewport | undefined>;
}

export interface SelectionReconcileParams {
  docVersion: number;
  effectiveScale: number;
  pageCount: number;
  nearPages?: ReadonlySet<number>;
  preferDraftDprDocVersion?: number;
  sharpenPromotedForDoc?: boolean;
  rasteredScaleByPage?: ReadonlyMap<number, number>;
  rasteredQualityByPage?: ReadonlyMap<number, 'draft' | 'full'>;
  inFlightRasters?: ReadonlyMap<number, unknown>;
}

export interface SelectionReconcileCallbacks {
  onCommitRaster?: (pageNum: number, entry: PendingPageCommit) => void;
  onCommitText?: (pageNum: number, entry: PendingPageCommit) => void;
  onClearStaleText?: (pageNum: number, docVersion: number) => void;
  onDiscardStaleCommit?: (pageNum: number, entry: PendingPageCommit) => void;
  onApplyDeferredReloadMetadata?: (pageNum: number) => void;
  onReleaseRemovedPage?: (pageNum: number) => void;
}

export interface SelectionReconcileResult {
  changed: boolean;
  touchedPending: boolean;
  releasedProtected: boolean;
  releasedRemoved: boolean;
  needsSharpenPump: boolean;
}

function zeroCanvasBacking(canvas: { width: number; height: number } | null): void {
  if (canvas) {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Coordinates selection-deferred raster/text commits, removed-page retention, and
 * eviction protection so active text selections in the PDF preview are never destroyed mid-drag.
 */
export class PdfSelectionGuard {
  pendingPageCommits = new Map<number, PendingPageCommit>();
  deferredReloadPages = new Set<number>();
  selectedProtectedPages = new Set<number>();
  retainedRemovedPageSizes: Record<number, PageSize> = {};
  retainedRemovedPageViewports: Record<number, PageViewport | undefined> = {};
  deferredRemovedMaxPage = 0;

  private readonly isPageSelected: (pageNum: number) => boolean;

  constructor(isPageSelected: (pageNum: number) => boolean = () => false) {
    this.isPageSelected = isPageSelected;
  }

  /**
   * Return whether updating displayed page dimensions/viewports for `pageNum` must be deferred.
   */
  isPageDisplayGeometryDeferred(pageNum: number): boolean {
    return (
      this.isPageSelected(pageNum) ||
      this.pendingPageCommits.has(pageNum) ||
      this.deferredReloadPages.has(pageNum)
    );
  }

  /**
   * Return a reactive-friendly map of page numbers with pending deferred commits.
   */
  getDeferredPageFlags(): Record<number, boolean> {
    const flags: Record<number, boolean> = {};
    for (const pageNum of this.pendingPageCommits.keys()) {
      flags[pageNum] = true;
    }
    return flags;
  }

  /**
   * Store or replace a deferred page commit, releasing any superseded offscreen raster canvas.
   */
  setPendingCommit(pageNum: number, entry: PendingPageCommit): void {
    const prev = this.pendingPageCommits.get(pageNum);
    if (prev && prev !== entry && prev.rasterCanvas && prev.rasterCanvas !== entry.rasterCanvas) {
      zeroCanvasBacking(prev.rasterCanvas);
    }
    this.pendingPageCommits.set(pageNum, entry);
  }

  /**
   * Merge completed text extraction output into an existing deferred raster commit, or create
   * a text-only deferred commit when raster was already painted.
   */
  recordPendingText(pageNum: number, input: PendingTextCommitInput): void {
    const existing = this.pendingPageCommits.get(pageNum);
    if (existing && existing.docVersion === input.docVersion && existing.scale === input.scale) {
      existing.userUnit = input.userUnit;
      existing.baseViewport = existing.baseViewport ?? input.baseViewport;
      existing.textReady = true;
      existing.payload = input.payload;
      existing.textData = input.textData;
      existing.textLayerFailed = input.textLayerFailed;
      return;
    }
    this.setPendingCommit(pageNum, {
      docVersion: input.docVersion,
      scale: input.scale,
      userUnit: input.userUnit,
      rasterCanvas: null,
      pixelWidth: 0,
      pixelHeight: 0,
      baseViewport: input.baseViewport,
      textReady: true,
      payload: input.payload,
      textData: input.textData,
      textLayerFailed: input.textLayerFailed,
      rasterApplied: true,
    });
  }

  /**
   * Dispose any deferred commit for `pageNum` and zero its retained scratch canvas dimensions.
   */
  disposePendingCommit(pageNum: number): void {
    const existing = this.pendingPageCommits.get(pageNum);
    if (existing?.rasterCanvas) {
      zeroCanvasBacking(existing.rasterCanvas);
      existing.rasterCanvas = null;
    }
    this.pendingPageCommits.delete(pageNum);
  }

  /**
   * Dispose all deferred commits and zero all retained scratch canvas dimensions.
   */
  disposeAllPendingCommits(): void {
    for (const entry of this.pendingPageCommits.values()) {
      if (entry.rasterCanvas) {
        zeroCanvasBacking(entry.rasterCanvas);
        entry.rasterCanvas = null;
      }
    }
    this.pendingPageCommits.clear();
  }

  /**
   * Reset all selection-guard state when clearing the document.
   */
  reset(): void {
    this.disposeAllPendingCommits();
    this.selectedProtectedPages.clear();
    this.deferredReloadPages.clear();
    this.deferredRemovedMaxPage = 0;
    this.retainedRemovedPageSizes = {};
    this.retainedRemovedPageViewports = {};
  }

  /**
   * Snapshot active selections across a document reload, retaining removed tail pages that
   * remain selected and deferring geometry updates on surviving selected pages.
   */
  snapshotReloadSelection(params: SelectionSnapshotParams): SelectionSnapshotResult {
    const prevRetainedSizes = { ...this.retainedRemovedPageSizes };
    const prevRetainedViewports = { ...this.retainedRemovedPageViewports };
    const prevDeferredRemovedMaxPage = this.deferredRemovedMaxPage;
    const getPrevPageSize = (p: number) => params.prevPageSizes[p - 1] ?? prevRetainedSizes[p];
    const getPrevPageViewport = (p: number) =>
      params.prevPageViewports[p - 1] ?? prevRetainedViewports[p];

    const prevSlotCount = Math.max(params.prevPageCount, prevDeferredRemovedMaxPage);
    const selectedOnReload = new Set<number>();
    for (let p = 1; p <= prevSlotCount; p++) {
      if (this.isPageSelected(p)) {
        selectedOnReload.add(p);
      }
    }

    let maxSelectedRemoved = 0;
    for (const p of selectedOnReload) {
      if (p > params.nextPageCount && this.isPageSelected(p) && p > maxSelectedRemoved) {
        maxSelectedRemoved = p;
      }
    }

    const nextRetainedSizes: Record<number, PageSize> = {};
    const nextRetainedViewports: Record<number, PageViewport | undefined> = {};
    for (let p = params.nextPageCount + 1; p <= maxSelectedRemoved; p++) {
      nextRetainedSizes[p] = getPrevPageSize(p) ?? {
        width: params.defaultPageSize.width,
        height: params.defaultPageSize.height,
      };
      nextRetainedViewports[p] = getPrevPageViewport(p);
    }

    this.disposeAllPendingCommits();
    this.selectedProtectedPages.clear();
    this.deferredReloadPages.clear();
    for (const p of selectedOnReload) {
      if (p >= 1 && p <= params.nextPageCount && getPrevPageSize(p)) {
        this.deferredReloadPages.add(p);
      }
    }
    this.retainedRemovedPageSizes = nextRetainedSizes;
    this.retainedRemovedPageViewports = nextRetainedViewports;
    this.deferredRemovedMaxPage = maxSelectedRemoved;

    return {
      selectedOnReload,
      maxSelectedRemoved,
      prevDeferredRemovedMaxPage,
      maxKeptPage: Math.max(params.nextPageCount, maxSelectedRemoved),
      nextRetainedSizes,
      nextRetainedViewports,
      prevRetainedSizes,
      prevRetainedViewports,
    };
  }

  /**
   * Discard deferred commits from older document versions or zoom scales and restore raster caches.
   */
  pruneSuperseded(
    docVersion: number,
    targetScale: number,
    renderedScaleByPage: ReadonlyMap<number, number>,
    rasteredScaleByPage: Map<number, number>,
    rasteredQualityByPage: Map<number, 'draft' | 'full'>,
  ): boolean {
    let pruned = false;
    for (const [pageNum, entry] of Array.from(this.pendingPageCommits.entries())) {
      if (entry.docVersion !== docVersion || entry.scale !== targetScale) {
        const hadAppliedRaster = entry.rasterApplied;
        this.disposePendingCommit(pageNum);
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
        pruned = true;
      }
    }
    return pruned;
  }

  /**
   * Determine which distant pages outside `nearPages ± 1` can be evicted without breaking selection.
   */
  computeEvictablePages(nearPages: ReadonlySet<number>, pageCount: number): number[] {
    this.selectedProtectedPages.clear();
    if (nearPages.size === 0 || pageCount === 0) return [];
    let minNear = Infinity;
    let maxNear = -Infinity;
    for (const p of nearPages) {
      if (p < minNear) minNear = p;
      if (p > maxNear) maxNear = p;
    }
    // Keep one extra page on each side of nearPages to avoid repeated re-renders at scroll edges.
    const keepMin = minNear - 1;
    const keepMax = maxNear + 1;
    const evictable: number[] = [];
    for (let p = 1; p <= pageCount; p++) {
      if (p < keepMin || p > keepMax) {
        if (this.isPageSelected(p)) {
          this.selectedProtectedPages.add(p);
          continue;
        }
        evictable.push(p);
      }
    }
    return evictable;
  }

  /**
   * Reconcile pending commits, reload-deferred pages, retained removed pages, and eviction
   * protection whenever browser selection changes.
   */
  reconcileSelectionChange(
    params: SelectionReconcileParams,
    callbacks: SelectionReconcileCallbacks = {},
  ): SelectionReconcileResult {
    let touchedPending = false;
    for (const [p, entry] of Array.from(this.pendingPageCommits.entries())) {
      if (this.isPageSelected(p)) continue;
      this.pendingPageCommits.delete(p);
      touchedPending = true;

      if (
        entry.docVersion === params.docVersion &&
        entry.scale === params.effectiveScale &&
        p <= params.pageCount
      ) {
        if (!entry.rasterApplied && entry.rasterCanvas) {
          this.deferredReloadPages.delete(p);
          callbacks.onCommitRaster?.(p, entry);
          if (entry.rasterCanvas) {
            zeroCanvasBacking(entry.rasterCanvas);
            entry.rasterCanvas = null;
          }
        } else if (entry.rasterCanvas) {
          zeroCanvasBacking(entry.rasterCanvas);
          entry.rasterCanvas = null;
        }
        if (entry.textReady) {
          this.deferredReloadPages.delete(p);
          callbacks.onCommitText?.(p, entry);
        } else {
          callbacks.onClearStaleText?.(p, params.docVersion);
        }
      } else {
        if (entry.rasterCanvas) {
          zeroCanvasBacking(entry.rasterCanvas);
          entry.rasterCanvas = null;
        }
        callbacks.onDiscardStaleCommit?.(p, entry);
      }
    }

    for (const p of Array.from(this.deferredReloadPages)) {
      if (!this.isPageSelected(p) && !this.pendingPageCommits.has(p)) {
        this.deferredReloadPages.delete(p);
        callbacks.onApplyDeferredReloadMetadata?.(p);
        touchedPending = true;
      }
    }

    let releasedRemoved = false;
    if (this.deferredRemovedMaxPage > params.pageCount) {
      let maxStillSelectedRemoved = 0;
      for (let p = params.pageCount + 1; p <= this.deferredRemovedMaxPage; p++) {
        if (this.isPageSelected(p)) {
          maxStillSelectedRemoved = p;
        }
      }
      const nextLimit = Math.max(params.pageCount, maxStillSelectedRemoved);
      if (maxStillSelectedRemoved < this.deferredRemovedMaxPage) {
        releasedRemoved = true;
        for (let p = nextLimit + 1; p <= this.deferredRemovedMaxPage; p++) {
          delete this.retainedRemovedPageSizes[p];
          delete this.retainedRemovedPageViewports[p];
          callbacks.onReleaseRemovedPage?.(p);
        }
        this.deferredRemovedMaxPage = maxStillSelectedRemoved;
      }
    }

    let releasedProtected = false;
    for (const p of this.selectedProtectedPages) {
      if (!this.isPageSelected(p)) {
        releasedProtected = true;
        break;
      }
    }

    let needsSharpenPump = false;
    if (
      params.preferDraftDprDocVersion !== undefined &&
      params.preferDraftDprDocVersion === params.docVersion &&
      params.sharpenPromotedForDoc &&
      params.nearPages
    ) {
      for (const p of params.nearPages) {
        if (
          params.rasteredScaleByPage?.get(p) === params.effectiveScale &&
          params.rasteredQualityByPage?.get(p) === 'draft' &&
          !params.inFlightRasters?.has(p) &&
          !this.isPageSelected(p)
        ) {
          needsSharpenPump = true;
          break;
        }
      }
    }

    return {
      changed: touchedPending || releasedProtected || releasedRemoved || needsSharpenPump,
      touchedPending,
      releasedProtected,
      releasedRemoved,
      needsSharpenPump,
    };
  }
}
