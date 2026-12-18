import assert from 'node:assert/strict';
import test from 'node:test';
import { AbortException, getDocument } from '../../node_modules/pdfjs-dist/legacy/build/pdf.mjs';
import {
  createPageTextExtractor,
  extractPageTextData,
  readCancellableTextContent,
  resolvePdfPageFontNames,
} from '../../src/lib/pdf-text.ts';
import { encoder } from './helpers.mjs';

function buildMinimalTextPdf(objs) {
  let pdf = '%PDF-1.4\n';
  const offs = [0];
  for (const o of objs) {
    offs.push(pdf.length);
    pdf += `${o}\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offs[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return encoder.encode(pdf);
}

test('pdf-text: resolvePdfPageFontNames & extractPageTextData resolve BaseFont names on generated font IDs', async () => {
  const buildSingleGlyphPdf = (baseFont) =>
    buildMinimalTextPdf([
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
      `4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /${baseFont} >> endobj`,
      '5 0 obj << /Length 31 >> stream\nBT /F1 12 Tf 50 100 Td (Z) Tj ET\nendstream endobj',
    ]);

  const extractSinglePageWithFonts = async (baseFont) => {
    const doc = await getDocument({
      data: buildSingleGlyphPdf(baseFont),
      useWorkerFetch: false,
      isEvalSupported: false,
      verbosity: 0,
    }).promise;
    try {
      const page = await doc.getPage(1);
      try {
        const baseViewport = page.getViewport({ scale: 1 });
        const textContent = await page.getTextContent();
        const fontNames = await resolvePdfPageFontNames(page, textContent);
        return extractPageTextData(1, textContent, baseViewport, fontNames);
      } finally {
        page.cleanup();
      }
    } finally {
      await doc.destroy();
    }
  };

  const extractedCmexPage = await extractSinglePageWithFonts('ABCDEF+CMEX10');
  const cmexSpan = extractedCmexPage.spans.find((s) => s.str === 'Z');
  assert.ok(cmexSpan && /cmex/i.test(cmexSpan.fontName || ''), `expected resolved CMEX fontName, got ${cmexSpan?.fontName}`);

  const extractedCmmiPage = await extractSinglePageWithFonts('ABCDEF+CMMI10');
  const cmmiSpan = extractedCmmiPage.spans.find((s) => s.str === 'Z');
  assert.ok(cmmiSpan && /cmmi/i.test(cmmiSpan.fontName || ''), `expected resolved CMMI fontName, got ${cmmiSpan?.fontName}`);
});

test('pdf-text: readCancellableTextContent handles multi-chunk PDF.js cancel & waits for cancel acknowledgement', async () => {
  // Multi-chunk PDF.js streamTextContent cancellation uses AbortException with zero stream errors
  const streamLines = [];
  for (let i = 0; i < 260; i++) {
    streamLines.push(`BT /F1 10 Tf 50 ${760 - (i % 70) * 10} Td (w${i}) Tj ET`);
  }
  const streamBody = streamLines.join('\n');
  const multiChunkPdf = buildMinimalTextPdf([
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    `5 0 obj << /Length ${streamBody.length} >> stream\n${streamBody}\nendstream endobj`,
  ]);

  const mcDoc = await getDocument({
    data: multiChunkPdf,
    useWorkerFetch: false,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;
  try {
    const mcPage = await mcDoc.getPage(1);
    const observedCancelReasons = [];
    const origStream = mcPage.streamTextContent.bind(mcPage);
    let cancelled = false;
    let cancelFn = null;
    const wrappedPage = {
      getTextContent: mcPage.getTextContent.bind(mcPage),
      streamTextContent: () => {
        const realStream = origStream();
        return {
          getReader: () => {
            const realReader = realStream.getReader();
            let reads = 0;
            return {
              read: async () => {
                const res = await realReader.read();
                reads += 1;
                if (reads === 1) {
                  cancelled = true;
                  if (cancelFn) void cancelFn();
                }
                return res;
              },
              cancel: (reason) => {
                observedCancelReasons.push(reason);
                return realReader.cancel(reason);
              },
              releaseLock: () => realReader.releaseLock(),
            };
          },
        };
      },
    };
    const mcRes = await readCancellableTextContent(wrappedPage, {
      isCancelled: () => cancelled,
      setCancelReader: (fn) => {
        cancelFn = fn;
      },
      createAbortReason: () => new AbortException('Text extraction cancelled.'),
    });
    assert.equal(mcRes, null);
    assert.equal(observedCancelReasons.length, 1);
    assert.ok(observedCancelReasons[0] instanceof AbortException);
    assert.ok(observedCancelReasons[0] instanceof Error);
    mcPage.cleanup();
  } finally {
    await mcDoc.destroy();
  }

  // readCancellableTextContent waits for cancel acknowledgement before settling and releasing lock
  let ackResolve;
  const ackPromise = new Promise((r) => {
    ackResolve = r;
  });
  let ackReleased = false;
  let ackReadSettled = false;
  let ackCancelled = false;
  let ackCancelFn = null;
  const mockAckPage = {
    getTextContent: async () => ({ items: [], styles: {}, lang: null }),
    streamTextContent: () => ({
      getReader: () => {
        let count = 0;
        let pendingResolve = null;
        return {
          read: () => {
            count += 1;
            if (count === 1) {
              return Promise.resolve({
                done: false,
                value: { items: [{ str: 'a' }], styles: {}, lang: null },
              });
            }
            return new Promise((r) => {
              pendingResolve = r;
            });
          },
          cancel: (reason) => {
            assert.ok(reason instanceof Error);
            assert.equal(reason.name, 'AbortException');
            if (pendingResolve) pendingResolve({ done: true, value: undefined });
            return ackPromise;
          },
          releaseLock: () => {
            ackReleased = true;
          },
        };
      },
    }),
  };
  const ackReadPromise = readCancellableTextContent(mockAckPage, {
    isCancelled: () => ackCancelled,
    setCancelReader: (fn) => {
      ackCancelFn = fn;
    },
  }).then((res) => {
    ackReadSettled = true;
    return res;
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(ackCancelFn, 'cancelReader callback should be registered while streaming');
  ackCancelled = true;
  void ackCancelFn();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ackReadSettled, false, 'readCancellableTextContent must hold until cancel ack settles');
  assert.equal(ackReleased, false, 'reader lock must not be released before cancel ack settles');
  ackResolve();
  const ackResult = await ackReadPromise;
  assert.equal(ackResult, null);
  assert.equal(ackReadSettled, true);
  assert.equal(ackReleased, true);
});

test('pdf-text: createPageTextExtractor deduplicates, enforces bounds, holds settling slots, and prioritizes high', async () => {
  const startOrder = [];
  const pageExtractCounts = new Map();
  const pageControls = new Map();

  const createControlledDoc = () => ({
    getPage: async (pageNum) => {
      pageExtractCounts.set(pageNum, (pageExtractCounts.get(pageNum) ?? 0) + 1);
      startOrder.push(pageNum);
      let resolveFinish = null;
      let finishStream = false;
      let resolveCancelAck = null;
      const cancelReasons = [];
      let cancelled = false;
      const ctrl = {
        finish: () => {
          finishStream = true;
          if (resolveFinish) {
            resolveFinish({
              done: false,
              value: {
                items: [
                  {
                    str: `page${pageNum}`,
                    dir: 'ltr',
                    width: 40,
                    height: 10,
                    transform: [10, 0, 0, 10, 50, 700],
                    fontName: 'g_d0_f1',
                    hasEOL: true,
                  },
                ],
                styles: { g_d0_f1: { fontFamily: 'serif', ascent: 0.8, descent: -0.2, vertical: false } },
                lang: null,
              },
            });
          }
        },
        ackCancel: () => {
          if (resolveCancelAck) resolveCancelAck();
        },
        cancelReasons,
        isCancelled: () => cancelled,
      };
      pageControls.set(pageNum, ctrl);
      return {
        getViewport: ({ scale }) => ({
          width: 600 * scale,
          height: 800 * scale,
          scale,
          rotation: 0,
          viewBox: [0, 0, 600, 800],
          transform: [scale, 0, 0, -scale, 0, 800 * scale],
          userUnit: 1,
        }),
        getTextContent: async () => ({ items: [], styles: {}, lang: null }),
        streamTextContent: () => ({
          getReader: () => {
            let sentChunk = false;
            return {
              read: () => {
                if (cancelled) return Promise.resolve({ done: true, value: undefined });
                if (!finishStream) {
                  return new Promise((r) => {
                    resolveFinish = (chunkRes) => {
                      sentChunk = true;
                      r(chunkRes);
                    };
                  });
                }
                if (!sentChunk) {
                  sentChunk = true;
                  return Promise.resolve({
                    done: false,
                    value: { items: [], styles: {}, lang: null },
                  });
                }
                return Promise.resolve({ done: true, value: undefined });
              },
              cancel: (reason) => {
                cancelled = true;
                cancelReasons.push(reason);
                if (resolveFinish) {
                  resolveFinish({ done: true, value: undefined });
                }
                return new Promise((r) => {
                  resolveCancelAck = r;
                });
              },
              releaseLock: () => {},
            };
          },
        }),
        cleanup: () => {},
      };
    },
  });

  const sharedDoc = createControlledDoc();
  const extractor = createPageTextExtractor({ maxConcurrent: 2 });

  // Deduplicate concurrent normal + high requests on page 1, survive partial cancel, then serve cache
  const lease1Render = extractor.acquire(sharedDoc, 1, { priority: 'normal' });
  const lease1Sync = extractor.acquire(sharedDoc, 1, { priority: 'high' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(pageExtractCounts.get(1), 1, 'concurrent render + SyncTeX on same page share 1 extraction');
  lease1Render.cancel();
  assert.equal(await lease1Render.promise, null);
  assert.equal(pageControls.get(1).isCancelled(), false, 'cancelling 1 of 2 consumers keeps extraction alive');
  pageControls.get(1).finish();
  const res1 = await lease1Sync.promise;
  assert.ok(res1 && res1.textData.spans[0].str === 'page1');
  assert.equal(extractor.hasCached(sharedDoc, 1), true);
  const res1Cached = await extractor.acquire(sharedDoc, 1, { priority: 'normal' }).promise;
  assert.equal(res1Cached, res1);
  assert.equal(pageExtractCounts.get(1), 1, 'zoom-independent cache avoids re-extraction');

  // Enforce maxConcurrent=2, hold settling slot across cancel ack, and prefer high priority over normal when slot frees
  startOrder.length = 0;
  const lease2 = extractor.acquire(sharedDoc, 2, { priority: 'normal' });
  const lease3 = extractor.acquire(sharedDoc, 3, { priority: 'normal' });
  const lease4 = extractor.acquire(sharedDoc, 4, { priority: 'normal' });
  const lease5 = extractor.acquire(sharedDoc, 5, { priority: 'high' });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(startOrder, [2, 3]);
  assert.equal(extractor.getOccupiedSlots(), 2);

  lease2.cancel();
  assert.equal(await lease2.promise, null);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(extractor.isPageSettling(sharedDoc, 2), true);
  assert.equal(extractor.getOccupiedSlots(), 2, 'cancelled job holds worker slot until cancel ack');
  assert.deepEqual(startOrder, [2, 3], 'queued jobs wait for cancel ack before claiming slot');
  assert.equal(pageControls.get(2).cancelReasons[0].name, 'AbortException');

  pageControls.get(2).ackCancel();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(startOrder, [2, 3, 5], 'high-priority SyncTeX page 5 runs before normal page 4');

  pageControls.get(3).finish();
  pageControls.get(5).finish();
  await new Promise((r) => setTimeout(r, 15));
  pageControls.get(4).finish();
  assert.ok((await lease3.promise)?.textData.spans[0].str === 'page3');
  assert.ok((await lease5.promise)?.textData.spans[0].str === 'page5');
  assert.ok((await lease4.promise)?.textData.spans[0].str === 'page4');
  extractor.disposeAll();
});

test('pdf-text: createPageTextExtractor handles document disposal, destroyed worker release, and lease priority/seq ordering', async () => {
  // Retiring/destroying a real PDF.js document during getOperatorList() unblocks all queued slots immediately
  const buildTwoPageFontPdf = (baseFont, t1, t2) => {
    const s1 = `BT /F1 12 Tf 50 100 Td (${t1}) Tj ET`;
    const s2 = `BT /F1 12 Tf 50 100 Td (${t2}) Tj ET`;
    return buildMinimalTextPdf([
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
      `4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /${baseFont} >> endobj`,
      `5 0 obj << /Length ${s1.length} >> stream\n${s1}\nendstream endobj`,
      '6 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >> endobj',
      `7 0 obj << /Length ${s2.length} >> stream\n${s2}\nendstream endobj`,
    ]);
  };

  const docOld = await getDocument({
    data: buildTwoPageFontPdf('ABCDEF+CMEX10', 'OldPageOne', 'OldPageTwo'),
    useWorkerFetch: false,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;
  const docNext = await getDocument({
    data: buildTwoPageFontPdf('Helvetica', 'NextPageOne', 'NextPageTwo'),
    useWorkerFetch: false,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;

  let opListsEntered = 0;
  let resolveBothOpLists;
  const bothEnteredPromise = new Promise((r) => {
    resolveBothOpLists = r;
  });
  const origOldGetPage = docOld.getPage.bind(docOld);
  const oldDocProxy = {
    getPage: async (pageNum) => {
      const realPage = await origOldGetPage(pageNum);
      const origOpList = realPage.getOperatorList.bind(realPage);
      return {
        commonObjs: realPage.commonObjs,
        getViewport: realPage.getViewport.bind(realPage),
        getTextContent: realPage.getTextContent.bind(realPage),
        streamTextContent: realPage.streamTextContent.bind(realPage),
        cleanup: realPage.cleanup.bind(realPage),
        getOperatorList: () => {
          const p = origOpList();
          opListsEntered += 1;
          if (opListsEntered === 2) {
            resolveBothOpLists();
          }
          // Keep unresolved on oldDocProxy to simulate an orphaned PDF.js opList on doc.destroy()
          return new Promise(() => {
            void p.catch(() => {});
          });
        },
      };
    },
  };

  const r6Extractor = createPageTextExtractor({ maxConcurrent: 2 });
  try {
    const oldLease1 = r6Extractor.acquire(oldDocProxy, 1, { priority: 'normal' });
    const oldLease2 = r6Extractor.acquire(oldDocProxy, 2, { priority: 'normal' });
    await bothEnteredPromise;

    r6Extractor.disposeDocument(oldDocProxy);
    await docOld.destroy();

    const [rOld1, rOld2] = await Promise.all([oldLease1.promise, oldLease2.promise]);
    assert.equal(rOld1, null);
    assert.equal(rOld2, null);

    const nextLease = r6Extractor.acquire(docNext, 1, { priority: 'high' });
    const nextRes = await Promise.race([
      nextLease.promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('replacement doc extraction stalled')), 1500),
      ),
    ]);
    assert.ok(nextRes && nextRes.textData.spans.some((s) => s.str === 'NextPageOne'));
    assert.equal(r6Extractor.getOccupiedSlots(), 0);
  } finally {
    await docOld.destroy().catch(() => {});
    await docNext.destroy().catch(() => {});
    r6Extractor.disposeAll();
  }

  // releaseDestroyedDocument unblocks a settling streamTextContent cancel immediately when worker dies
  const r6DestroyExtractor = createPageTextExtractor({ maxConcurrent: 1 });
  const neverAckDoc = {
    getPage: async () => ({
      getViewport: ({ scale }) => ({
        width: 600 * scale,
        height: 800 * scale,
        scale,
        rotation: 0,
        viewBox: [0, 0, 600, 800],
        transform: [scale, 0, 0, -scale, 0, 800 * scale],
        userUnit: 1,
      }),
      getTextContent: async () => ({ items: [], styles: {}, lang: null }),
      streamTextContent: () => ({
        getReader: () => {
          let readResolve = null;
          return {
            read: () =>
              new Promise((r) => {
                readResolve = r;
              }),
            cancel: () => {
              if (readResolve) readResolve({ done: true, value: undefined });
              return new Promise(() => {}); // Never settles if worker was terminated
            },
            releaseLock: () => {},
          };
        },
      }),
      cleanup: () => {},
    }),
  };
  const liveFollowupDoc = {
    getPage: async () => ({
      getViewport: ({ scale }) => ({
        width: 600 * scale,
        height: 800 * scale,
        scale,
        rotation: 0,
        viewBox: [0, 0, 600, 800],
        transform: [scale, 0, 0, -scale, 0, 800 * scale],
        userUnit: 1,
      }),
      getTextContent: async () => ({
        items: [{ str: 'FreshDoc', dir: 'ltr', width: 40, height: 10, transform: [10, 0, 0, 10, 50, 700], fontName: 'g_d0_f1', hasEOL: true }],
        styles: {},
        lang: null,
      }),
      cleanup: () => {},
    }),
  };
  const stuckLease = r6DestroyExtractor.acquire(neverAckDoc, 1, { priority: 'normal' });
  await new Promise((r) => setTimeout(r, 15));
  r6DestroyExtractor.disposeDocument(neverAckDoc);
  r6DestroyExtractor.releaseDestroyedDocument(neverAckDoc);
  assert.equal(await stuckLease.promise, null);
  const fastFollowup = await Promise.race([
    r6DestroyExtractor.acquire(liveFollowupDoc, 1, { priority: 'high' }).promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('destroyed worker slot not freed rapidly')), 300),
    ),
  ]);
  assert.equal(fastFollowup?.textData.spans[0].str, 'FreshDoc');
  r6DestroyExtractor.disposeAll();

  // Cancelling high-priority SyncTeX lease reverts queued render job back to normal priority
  const makeControlledTextDoc = (startOrder, finishMap, prefix) => ({
    getPage: async (pageNum) => {
      startOrder.push(pageNum);
      return {
        getViewport: ({ scale }) => ({
          width: 600 * scale,
          height: 800 * scale,
          scale,
          rotation: 0,
          viewBox: [0, 0, 600, 800],
          transform: [scale, 0, 0, -scale, 0, 800 * scale],
          userUnit: 1,
        }),
        getTextContent: () =>
          new Promise((resolve) => {
            finishMap.set(pageNum, () =>
              resolve({
                items: [
                  {
                    str: `${prefix}${pageNum}`,
                    dir: 'ltr',
                    width: 20,
                    height: 10,
                    transform: [10, 0, 0, 10, 50, 700],
                    fontName: 'g_d0_f1',
                    hasEOL: true,
                  },
                ],
                styles: {},
                lang: null,
              }),
            );
          }),
        cleanup: () => {},
      };
    },
  });

  const prioStartOrder = [];
  const prioFinishMap = new Map();
  const prioDoc = makeControlledTextDoc(prioStartOrder, prioFinishMap, 'p');
  const prioExtractor = createPageTextExtractor({ maxConcurrent: 2 });
  const pLease1 = prioExtractor.acquire(prioDoc, 1, { priority: 'normal' });
  const pLease9 = prioExtractor.acquire(prioDoc, 9, { priority: 'normal' });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(prioStartOrder, [1, 9]);

  const pLease2Render = prioExtractor.acquire(prioDoc, 2, { priority: 'normal' });
  const pLease2Sync = prioExtractor.acquire(prioDoc, 2, { priority: 'high' });
  pLease2Sync.cancel();
  assert.equal(await pLease2Sync.promise, null);

  const pLease3Sync = prioExtractor.acquire(prioDoc, 3, { priority: 'high' });
  prioFinishMap.get(1)();
  await pLease1.promise;
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(prioStartOrder, [1, 9, 3], 'cancelled SyncTeX promotion must not beat newer page-3 SyncTeX');

  prioFinishMap.get(9)();
  await pLease9.promise;
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(prioStartOrder, [1, 9, 3, 2]);
  prioFinishMap.get(3)();
  prioFinishMap.get(2)();
  assert.equal((await pLease3Sync.promise)?.textData.spans[0].str, 'p3');
  assert.equal((await pLease2Render.promise)?.textData.spans[0].str, 'p2');
  prioExtractor.disposeAll();

  // Cancelling an earlier high-priority lease orders surviving normal leases on that job by their own seq
  const normalOrder = [];
  const normalFinish = new Map();
  const normalOrderDoc = makeControlledTextDoc(normalOrder, normalFinish, 'n');
  const normExtractor = createPageTextExtractor({ maxConcurrent: 1 });
  const nLease1 = normExtractor.acquire(normalOrderDoc, 1, { priority: 'normal' });
  await new Promise((r) => setTimeout(r, 15));
  const nLease2High = normExtractor.acquire(normalOrderDoc, 2, { priority: 'high' });
  const nLease3Normal = normExtractor.acquire(normalOrderDoc, 3, { priority: 'normal' });
  const nLease2Normal = normExtractor.acquire(normalOrderDoc, 2, { priority: 'normal' });
  nLease2High.cancel();
  assert.equal(await nLease2High.promise, null);

  normalFinish.get(1)();
  await nLease1.promise;
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(normalOrder, [1, 3], 'page 3 normal lease acquired earlier than page 2 surviving normal lease must run first');

  normalFinish.get(3)();
  await nLease3Normal.promise;
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(normalOrder, [1, 3, 2]);
  normalFinish.get(2)();
  assert.equal((await nLease2Normal.promise)?.textData.spans[0].str, 'n2');
  normExtractor.disposeAll();
});

test('pdf-text: createPageTextExtractor respects cleanupPage: false vs default cleanup', async () => {
  let cleanupCalls = 0;
  const createCleanupDoc = () => ({
    getPage: async () => ({
      getViewport: ({ scale }) => ({
        width: 600 * scale,
        height: 800 * scale,
        scale,
        rotation: 0,
        viewBox: [0, 0, 600, 800],
        transform: [scale, 0, 0, -scale, 0, 800 * scale],
        userUnit: 1,
      }),
      getTextContent: async () => ({
        items: [
          {
            str: 'hello',
            dir: 'ltr',
            width: 30,
            height: 10,
            transform: [10, 0, 0, 10, 50, 700],
            fontName: 'g_d0_f1',
            hasEOL: true,
          },
        ],
        styles: { g_d0_f1: { fontFamily: 'serif', ascent: 0.8, descent: -0.2, vertical: false } },
        lang: null,
      }),
      cleanup: () => {
        cleanupCalls += 1;
      },
    }),
  });

  const noCleanupExtractor = createPageTextExtractor({ cleanupPage: false });
  const extractedNoCleanup = await noCleanupExtractor.acquire(createCleanupDoc(), 1).promise;
  assert.ok(extractedNoCleanup && extractedNoCleanup.textData.spans[0].str === 'hello');
  assert.equal(cleanupCalls, 0);
  noCleanupExtractor.disposeAll();

  cleanupCalls = 0;
  const defaultExtractor = createPageTextExtractor();
  const extractedDefault = await defaultExtractor.acquire(createCleanupDoc(), 1).promise;
  assert.ok(extractedDefault && extractedDefault.textData.spans[0].str === 'hello');
  assert.equal(cleanupCalls, 1);
  defaultExtractor.disposeAll();
});
