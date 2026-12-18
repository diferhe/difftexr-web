import assert from 'node:assert/strict';
import test from 'node:test';
import { PdfSelectionGuard } from '../../src/lib/pdf-selection-guard.ts';
import {
  buildReloadPageGeometry,
  buildTextLayerZoomTransform,
  captureViewportAnchor,
  computeFitWidthScale,
  computeScrollFrameRectTarget,
  convertFramePointToSyncTex,
  restoreScrollAnchor,
  shouldQueueRasterPage,
  shouldQueueTextPage,
  transformRectForPage,
  viewportsMatch,
} from '../../src/lib/pdf-viewport.ts';

function makeMockViewport(
  width = 612,
  height = 792,
  rotation = 0,
  scale = 1,
  viewBox = [0, 0, width / scale, height / scale],
) {
  const baseHeight = viewBox[3] - viewBox[1];
  return {
    width,
    height,
    rotation,
    userUnit: 1,
    scale,
    offsetX: 0,
    offsetY: 0,
    transform: [scale, 0, 0, -scale, 0, height],
    viewBox,
    rawDims: { pageWidth: width / scale, pageHeight: height / scale, pageX: 0, pageY: 0 },
    clone({ scale: nextScale = scale } = {}) {
      const ratio = nextScale / scale;
      return makeMockViewport(width * ratio, height * ratio, rotation, nextScale, viewBox);
    },
    convertToViewportPoint(x, y) {
      return [x * scale, (baseHeight - y) * scale];
    },
    convertToViewportRectangle(rect) {
      return [
        rect[0] * scale,
        (baseHeight - rect[3]) * scale,
        rect[2] * scale,
        (baseHeight - rect[1]) * scale,
      ];
    },
    convertToPdfPoint(x, y) {
      return [x / scale, baseHeight - y / scale];
    },
  };
}

function makeMockCanvas(width = 800, height = 1000) {
  return { width, height };
}

test('PdfSelectionGuard: default constructor is DOM-free and reports non-deferred initially', () => {
  const guard = new PdfSelectionGuard();
  assert.equal(guard.isPageDisplayGeometryDeferred(1), false);
  assert.equal(guard.deferredRemovedMaxPage, 0);
  assert.deepEqual(guard.getDeferredPageFlags(), {});
});

test('PdfSelectionGuard: snapshotReloadSelection retains removed tail pages and marks surviving selected pages', () => {
  const selected = new Set([2, 5]);
  const guard = new PdfSelectionGuard((pageNum) => selected.has(pageNum));

  const prevSizes = [
    { width: 612, height: 792 },
    { width: 595, height: 842 },
    { width: 612, height: 792 },
    { width: 600, height: 800 },
    { width: 500, height: 700 },
  ];
  const prevViewports = prevSizes.map((s) => makeMockViewport(s.width, s.height));

  const snap1 = guard.snapshotReloadSelection({
    prevPageCount: 5,
    nextPageCount: 3,
    prevPageSizes: prevSizes,
    prevPageViewports: prevViewports,
    defaultPageSize: { width: 612, height: 792 },
  });

  assert.deepEqual([...snap1.selectedOnReload].sort((a, b) => a - b), [2, 5]);
  assert.equal(snap1.maxSelectedRemoved, 5);
  assert.equal(snap1.prevDeferredRemovedMaxPage, 0);
  assert.equal(snap1.maxKeptPage, 5);
  assert.equal(guard.deferredRemovedMaxPage, 5);
  assert.deepEqual(guard.retainedRemovedPageSizes[4], { width: 600, height: 800 });
  assert.deepEqual(guard.retainedRemovedPageSizes[5], { width: 500, height: 700 });
  assert.equal(guard.retainedRemovedPageViewports[5], prevViewports[4]);
  assert.equal(guard.deferredReloadPages.has(2), true);
  assert.equal(guard.deferredReloadPages.has(5), false);
  assert.equal(guard.isPageDisplayGeometryDeferred(2), true);

  // Chained reload while page 5 is still selected and doc shrinks further to 2 pages
  selected.add(3);
  const snap2 = guard.snapshotReloadSelection({
    prevPageCount: 3,
    nextPageCount: 2,
    prevPageSizes: prevSizes.slice(0, 3),
    prevPageViewports: prevViewports.slice(0, 3),
    defaultPageSize: { width: 612, height: 792 },
  });

  assert.equal(snap2.prevDeferredRemovedMaxPage, 5);
  assert.equal(snap2.maxSelectedRemoved, 5);
  assert.deepEqual(guard.retainedRemovedPageSizes[3], { width: 612, height: 792 });
  assert.deepEqual(guard.retainedRemovedPageSizes[5], { width: 500, height: 700 });
});

test('PdfSelectionGuard: setPendingCommit, recordPendingText, disposePendingCommit, and disposeAllPendingCommits zero canvases safely', () => {
  const guard = new PdfSelectionGuard();
  const c1 = makeMockCanvas(640, 480);
  const c2 = makeMockCanvas(800, 600);
  const c3 = makeMockCanvas(320, 240);
  const vp = makeMockViewport();

  const entry1 = {
    docVersion: 1,
    scale: 1.0,
    userUnit: 1,
    rasterCanvas: c1,
    pixelWidth: 640,
    pixelHeight: 480,
    baseViewport: vp,
    textReady: false,
    payload: null,
    textData: null,
    textLayerFailed: false,
    rasterApplied: false,
  };
  guard.setPendingCommit(1, entry1);
  assert.deepEqual(guard.getDeferredPageFlags(), { 1: true });
  assert.equal(guard.isPageDisplayGeometryDeferred(1), true);

  // Record matching text payload onto existing pending raster commit without zeroing c1
  guard.recordPendingText(1, {
    docVersion: 1,
    scale: 1.0,
    userUnit: 1,
    baseViewport: vp,
    payload: { mainRotation: null, width: '612px', height: '792px', minFontSize: '', nodes: [] },
    textData: { pageNum: 1, viewportWidth: 612, viewportHeight: 792, spans: [] },
    textLayerFailed: false,
  });
  assert.equal(c1.width, 640);
  assert.equal(entry1.textReady, true);

  // Replacing commit for page 1 zeroes c1
  guard.setPendingCommit(1, {
    docVersion: 2,
    scale: 1.25,
    userUnit: 1,
    rasterCanvas: c2,
    pixelWidth: 800,
    pixelHeight: 600,
    baseViewport: vp,
    textReady: false,
    payload: null,
    textData: null,
    textLayerFailed: false,
    rasterApplied: false,
  });
  assert.equal(c1.width, 0);
  assert.equal(c1.height, 0);
  assert.equal(c2.width, 800);

  guard.setPendingCommit(2, {
    docVersion: 2,
    scale: 1.25,
    userUnit: 1,
    rasterCanvas: c3,
    pixelWidth: 320,
    pixelHeight: 240,
    baseViewport: vp,
    textReady: false,
    payload: null,
    textData: null,
    textLayerFailed: false,
    rasterApplied: false,
  });

  guard.disposePendingCommit(1);
  assert.equal(c2.width, 0);
  assert.equal(c2.height, 0);
  assert.deepEqual(guard.getDeferredPageFlags(), { 2: true });

  guard.disposeAllPendingCommits();
  assert.equal(c3.width, 0);
  assert.equal(c3.height, 0);
  assert.deepEqual(guard.getDeferredPageFlags(), {});
});

test('PdfSelectionGuard: reconcileSelectionChange defers selected pages until cleared, then commits and releases removed tail', () => {
  const selected = new Set([1, 4]);
  const guard = new PdfSelectionGuard((pageNum) => selected.has(pageNum));
  const vp1 = makeMockViewport(612, 792);
  const vp4 = makeMockViewport(500, 700);

  guard.snapshotReloadSelection({
    prevPageCount: 4,
    nextPageCount: 2,
    prevPageSizes: [
      { width: 612, height: 792 },
      { width: 612, height: 792 },
      { width: 612, height: 792 },
      { width: 500, height: 700 },
    ],
    prevPageViewports: [vp1, vp1, vp1, vp4],
    defaultPageSize: { width: 612, height: 792 },
  });

  const canvas1 = makeMockCanvas(700, 900);
  guard.setPendingCommit(1, {
    docVersion: 2,
    scale: 1.5,
    userUnit: 1,
    rasterCanvas: canvas1,
    pixelWidth: 700,
    pixelHeight: 900,
    baseViewport: vp1,
    textReady: true,
    payload: { mainRotation: null, width: '918px', height: '1188px', minFontSize: '', nodes: [] },
    textData: { pageNum: 1, viewportWidth: 612, viewportHeight: 792, spans: [] },
    textLayerFailed: false,
    rasterApplied: false,
  });

  const committedRasters = [];
  const committedTexts = [];
  const releasedPages = [];

  // While pages 1 and 4 are still selected, nothing commits or releases
  const resStillSelected = guard.reconcileSelectionChange(
    { docVersion: 2, effectiveScale: 1.5, pageCount: 2 },
    {
      onCommitRaster: (p) => committedRasters.push(p),
      onCommitText: (p) => committedTexts.push(p),
      onReleaseRemovedPage: (p) => releasedPages.push(p),
    },
  );
  assert.equal(resStillSelected.changed, false);
  assert.deepEqual(committedRasters, []);
  assert.deepEqual(committedTexts, []);
  assert.deepEqual(releasedPages, []);
  assert.equal(guard.pendingPageCommits.has(1), true);
  assert.equal(guard.deferredRemovedMaxPage, 4);

  // Clear selection on page 1 and shrink selection on removed tail from 4 -> 3
  selected.delete(1);
  selected.delete(4);
  selected.add(3);
  const resPartial = guard.reconcileSelectionChange(
    { docVersion: 2, effectiveScale: 1.5, pageCount: 2 },
    {
      onCommitRaster: (p) => committedRasters.push(p),
      onCommitText: (p) => committedTexts.push(p),
      onReleaseRemovedPage: (p) => releasedPages.push(p),
    },
  );
  assert.equal(resPartial.changed, true);
  assert.equal(resPartial.touchedPending, true);
  assert.equal(resPartial.releasedRemoved, true);
  assert.deepEqual(committedRasters, [1]);
  assert.deepEqual(committedTexts, [1]);
  assert.deepEqual(releasedPages, [4]);
  assert.equal(canvas1.width, 0);
  assert.equal(canvas1.height, 0);
  assert.equal(guard.deferredReloadPages.has(1), false);
  assert.equal(guard.deferredRemovedMaxPage, 3);
  assert.equal(guard.retainedRemovedPageSizes[4], undefined);
  assert.ok(guard.retainedRemovedPageSizes[3]);

  // Clear final removed page 3
  selected.delete(3);
  const resFinal = guard.reconcileSelectionChange(
    { docVersion: 2, effectiveScale: 1.5, pageCount: 2 },
    {
      onReleaseRemovedPage: (p) => releasedPages.push(p),
    },
  );
  assert.equal(resFinal.changed, true);
  assert.equal(resFinal.releasedRemoved, true);
  assert.deepEqual(releasedPages, [4, 3]);
  assert.equal(guard.deferredRemovedMaxPage, 0);
});

test('PdfSelectionGuard: reconcileSelectionChange discards stale commits and detects sharpen pump / eviction release', () => {
  const selected = new Set([1, 2, 10]);
  const guard = new PdfSelectionGuard((p) => selected.has(p));

  const staleCanvas = makeMockCanvas(500, 700);
  guard.setPendingCommit(1, {
    docVersion: 1,
    scale: 1.0,
    userUnit: 1,
    rasterCanvas: staleCanvas,
    pixelWidth: 500,
    pixelHeight: 700,
    baseViewport: makeMockViewport(),
    textReady: true,
    payload: null,
    textData: null,
    textLayerFailed: false,
    rasterApplied: false,
  });

  // Page 10 is distant and protected during eviction
  const evictable = guard.computeEvictablePages(new Set([1, 2]), 10);
  assert.equal(evictable.includes(10), false);
  assert.equal(guard.selectedProtectedPages.has(10), true);

  selected.delete(1);
  selected.delete(2);
  selected.delete(10);

  const discarded = [];
  const committed = [];
  const res = guard.reconcileSelectionChange(
    {
      docVersion: 2,
      effectiveScale: 1.5,
      pageCount: 10,
      nearPages: new Set([2]),
      preferDraftDprDocVersion: 2,
      sharpenPromotedForDoc: true,
      rasteredScaleByPage: new Map([[2, 1.5]]),
      rasteredQualityByPage: new Map([[2, 'draft']]),
      inFlightRasters: new Map(),
    },
    {
      onCommitRaster: (p) => committed.push(p),
      onDiscardStaleCommit: (p) => discarded.push(p),
    },
  );

  assert.equal(res.changed, true);
  assert.equal(res.releasedProtected, true);
  assert.equal(res.needsSharpenPump, true);
  assert.deepEqual(committed, []);
  assert.deepEqual(discarded, [1]);
  assert.equal(staleCanvas.width, 0);
  assert.equal(staleCanvas.height, 0);
});

test('PdfSelectionGuard: pruneSuperseded discards stale doc/scale commits and restores raster caches cleanly', () => {
  const guard = new PdfSelectionGuard();
  const cKeep = makeMockCanvas(400, 600);
  const cStaleUnapplied = makeMockCanvas(300, 400);
  const cStaleApplied = makeMockCanvas(200, 300);
  const cStaleNoCommit = makeMockCanvas(100, 150);
  const vp = makeMockViewport();

  guard.setPendingCommit(1, {
    docVersion: 3,
    scale: 1.5,
    userUnit: 1,
    rasterCanvas: cKeep,
    pixelWidth: 400,
    pixelHeight: 600,
    baseViewport: vp,
    textReady: false,
    payload: null,
    textData: null,
    textLayerFailed: false,
    rasterApplied: false,
  });
  guard.setPendingCommit(2, {
    docVersion: 3,
    scale: 1.0,
    userUnit: 1,
    rasterCanvas: cStaleUnapplied,
    pixelWidth: 300,
    pixelHeight: 400,
    baseViewport: vp,
    textReady: false,
    payload: null,
    textData: null,
    textLayerFailed: false,
    rasterApplied: false,
  });
  guard.setPendingCommit(3, {
    docVersion: 2,
    scale: 1.5,
    userUnit: 1,
    rasterCanvas: cStaleApplied,
    pixelWidth: 200,
    pixelHeight: 300,
    baseViewport: vp,
    textReady: true,
    payload: null,
    textData: null,
    textLayerFailed: false,
    rasterApplied: true,
  });
  guard.setPendingCommit(4, {
    docVersion: 2,
    scale: 1.5,
    userUnit: 1,
    rasterCanvas: cStaleNoCommit,
    pixelWidth: 100,
    pixelHeight: 150,
    baseViewport: vp,
    textReady: false,
    payload: null,
    textData: null,
    textLayerFailed: false,
    rasterApplied: false,
  });

  const renderedScaleByPage = new Map([
    [2, 1.25],
    [3, 1.5],
  ]);
  const rasteredScaleByPage = new Map([
    [1, 1.5],
    [2, 1.0],
    [3, 1.5],
    [4, 1.5],
  ]);
  const rasteredQualityByPage = new Map([
    [1, 'full'],
    [2, 'full'],
    [3, 'draft'],
    [4, 'full'],
  ]);

  const pruned = guard.pruneSuperseded(
    3,
    1.5,
    renderedScaleByPage,
    rasteredScaleByPage,
    rasteredQualityByPage,
  );

  assert.equal(pruned, true);
  assert.equal(guard.pendingPageCommits.has(1), true);
  assert.equal(cKeep.width, 400);

  assert.equal(guard.pendingPageCommits.has(2), false);
  assert.equal(cStaleUnapplied.width, 0);
  assert.equal(rasteredScaleByPage.get(2), 1.25);
  assert.equal(rasteredQualityByPage.has(2), false);

  assert.equal(guard.pendingPageCommits.has(3), false);
  assert.equal(cStaleApplied.width, 0);
  assert.equal(rasteredScaleByPage.get(3), 1.5);
  assert.equal(rasteredQualityByPage.get(3), 'draft');

  assert.equal(guard.pendingPageCommits.has(4), false);
  assert.equal(cStaleNoCommit.width, 0);
  assert.equal(rasteredScaleByPage.has(4), false);
  assert.equal(rasteredQualityByPage.has(4), false);
});

test('pdf-viewport helpers run cleanly in Node 24 without DOM globals', () => {
  const vpA = makeMockViewport(612, 792, 0);
  const vpB = makeMockViewport(612.05, 791.95, 0);
  const vpBoxMismatch = makeMockViewport(612.2, 791.9, 0);
  const vpRot = makeMockViewport(792, 612, 90);
  assert.equal(viewportsMatch(vpA, vpB), true);
  assert.equal(viewportsMatch(vpA, vpBoxMismatch), false);
  assert.equal(viewportsMatch(vpA, vpRot), false);

  assert.equal(buildTextLayerZoomTransform(1.0, 1.0, null), undefined);
  assert.equal(buildTextLayerZoomTransform(1.0, 1.5, '90'), 'scale(1.5) rotate(90deg) translateY(-100%)');
  assert.equal(computeFitWidthScale(648, 612), 1);

  const rect = transformRectForPage({ left: 100, top: 200, width: 50, height: 12 }, 1, 1.5, vpA, null);
  assert.ok(Math.abs(rect.left - 150) < 1e-6);
  assert.ok(Math.abs(rect.top - 300) < 1e-6);

  const syncPt = convertFramePointToSyncTex(
    1,
    150,
    300,
    612 * 1.5,
    792 * 1.5,
    1.5,
    vpA,
    { width: 612, height: 792 },
    { width: 612, height: 792 },
    null,
  );
  assert.ok(Math.abs(syncPt.xPt - 100) < 1e-6);
  assert.ok(Math.abs(syncPt.yPt - 200) < 1e-6);

  const scrollCalls = [];
  const vpEl = {
    scrollTop: 500,
    scrollLeft: 0,
    clientHeight: 600,
    clientWidth: 800,
    scrollWidth: 800,
    getBoundingClientRect: () => ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600 }),
    scrollTo: (opts) => scrollCalls.push(opts),
  };
  const frameEl = {
    getBoundingClientRect: () => ({ top: 50, bottom: 850, left: 100, right: 700, width: 600, height: 800 }),
  };

  const anchor = captureViewportAnchor(vpEl, { 1: frameEl }, 1, 1, true);
  assert.deepEqual(anchor, { page: 1, offsetRatio: 0, scrollLeft: 0, atOrigin: false });
  restoreScrollAnchor(vpEl, { 1: frameEl }, anchor);
  assert.equal(scrollCalls.length, 1);

  const jumpTarget = computeScrollFrameRectTarget({
    vp: vpEl,
    frame: frameEl,
    page: 1,
    rects: [{ left: 100, top: 200, width: 50, height: 12 }],
    gentle: false,
    effectiveScale: 1,
    baseVp: vpA,
    mediaBox: null,
  });
  assert.ok(jumpTarget && jumpTarget.top > 0);

  const gentleInView = computeScrollFrameRectTarget({
    vp: vpEl,
    frame: frameEl,
    page: 1,
    rects: [{ left: 100, top: 200, width: 50, height: 12 }],
    gentle: true,
    effectiveScale: 1,
    baseVp: vpA,
    mediaBox: null,
  });
  assert.equal(gentleInView, null);

  const geom = buildReloadPageGeometry({
    numPages: 2,
    firstViewport: vpA,
    defaultSize: { width: 612, height: 792 },
    preMeasured: new Map([[1, vpA]]),
    selectedOnReload: new Set([2]),
    prevSizes: [{ width: 612, height: 792 }, { width: 500, height: 700 }],
    prevViewports: [vpA, makeMockViewport(500, 700)],
    prevRetainedSizes: {},
    prevRetainedViewports: {},
    canReuseObserver: true,
    anchor,
  });
  assert.equal(geom.geometryStable, true);
  assert.deepEqual(geom.nextSizes[1], { width: 500, height: 700 });

  const qCtx = {
    renderDocVersion: 1,
    targetScale: 1,
    desiredQuality: 'full',
    inFlightRasters: new Map(),
    inFlightTexts: new Map(),
    failedPages: new Set(),
    rasteredScaleByPage: new Map(),
    rasteredQualityByPage: new Map(),
    renderedScaleByPage: new Map(),
    pendingCommit: undefined,
  };
  assert.equal(shouldQueueRasterPage(1, qCtx, false, true), true);
  assert.equal(shouldQueueTextPage(1, qCtx), false);
});
