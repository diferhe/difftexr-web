import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { TexCompiler } from '../../src/lib/busytex.ts';
import {
  classifyLiveCompileError,
  computeBibFingerprint,
  computeGentleScrollTarget,
  extractCacheableAuxFiles,
  isCacheableAuxPath,
  logIndicatesAuxError,
  logIndicatesRerunOrUnresolved,
  mergeCachedAuxFiles,
  mergeUpdatedAuxCache,
  shouldPublishIntermediateLivePdf,
} from '../../src/lib/live-preview.ts';
import {
  createDeferred,
  createMockMemfsAuxEnv,
  createMockTexSession,
  encoder,
  ensureBusytexHookBuilt,
  withTimeout,
} from './helpers.mjs';

const hookScriptPath = () =>
  resolve(dirname(fileURLToPath(import.meta.url)), '../../public/busytex-aux-capture.js');

test('Live Preview helpers: aux filtering/caps, user override, draft .bbl preservation, logs, and fingerprints', () => {
  // 1. Path filtering
  for (const okPath of [
    'diff.aux',
    './sections/ch1.aux',
    'diff.bbl',
    'diff.toc',
    'diff.out',
    'diff.lof',
    'diff.lot',
    'diff.nav',
    'diff.snm',
    'diff.vrb',
  ]) {
    assert.equal(isCacheableAuxPath(okPath), true);
  }
  for (const badPath of [
    'main.tex',
    'refs.bib',
    'diff.pdf',
    'diff.log',
    'diff.bcf',
    'diff.synctex.gz',
    '/etc/diff.aux',
    '../escape.aux',
  ]) {
    assert.equal(isCacheableAuxPath(badPath), false);
  }

  // 2. Extraction, size/count caps, and non-detaching clones during merge
  const extracted = extractCacheableAuxFiles(
    [
      { path: './diff.aux', content: 'aux-body' },
      { path: 'diff.bbl', content: 'bbl-body' },
      { path: 'diff.tex', content: 'ignored' },
      { path: 'diff.pdf', content: new Uint8Array([1, 2, 3]) },
      { path: 'too-big.toc', content: new Uint8Array(64) },
    ],
    10,
    40,
  );
  assert.deepEqual(
    extracted.map((f) => f.path),
    ['diff.aux', 'diff.bbl'],
  );
  assert.equal(extractCacheableAuxFiles(extracted.map((f) => ({ path: f.path, content: f.bytes })), 1, 1000).length, 1);

  const mergedWithUserBbl = mergeCachedAuxFiles(
    [
      { path: 'diff.tex', content: 'tex' },
      { path: 'DIFF.BBL', content: 'user-supplied-bbl' },
    ],
    extracted,
  );
  assert.equal(mergedWithUserBbl.length, 3);
  const injectedAux = mergedWithUserBbl.find((f) => f.path === 'diff.aux');
  assert.ok(injectedAux && injectedAux.content instanceof Uint8Array);
  assert.notEqual(injectedAux.content, extracted[0].bytes);
  assert.equal(mergedWithUserBbl.find((f) => f.path === 'DIFF.BBL')?.content, 'user-supplied-bbl');

  // 3. mergeUpdatedAuxCache preserves .bbl across drafts & compares non-.bbl bytes
  const draftSameAux = mergeUpdatedAuxCache(
    extracted,
    [{ path: 'diff.aux', bytes: encoder.encode('aux-body') }],
    true,
  );
  assert.equal(draftSameAux.auxChanged, false);
  assert.deepEqual(
    draftSameAux.nextCache.map((f) => f.path),
    ['diff.aux', 'diff.bbl'],
  );

  const draftChangedAux = mergeUpdatedAuxCache(
    extracted,
    [{ path: 'diff.aux', bytes: encoder.encode('aux-body-updated') }],
    true,
  );
  assert.equal(draftChangedAux.auxChanged, true);
  assert.equal(draftChangedAux.nextCache.some((f) => f.path === 'diff.bbl'), true);

  const fullWithoutBbl = mergeUpdatedAuxCache(
    extracted,
    [{ path: 'diff.aux', bytes: encoder.encode('aux-body') }],
    false,
  );
  assert.equal(fullWithoutBbl.auxChanged, false);
  assert.equal(fullWithoutBbl.nextCache.some((f) => f.path === 'diff.bbl'), false);

  // 4. Rerun / unresolved / stale-aux log detection
  assert.equal(logIndicatesRerunOrUnresolved('LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.'), true);
  assert.equal(logIndicatesRerunOrUnresolved("LaTeX Warning: Citation `newkey' on page 1 undefined on input line 12."), true);
  assert.equal(logIndicatesRerunOrUnresolved('Package biblatex Warning: Please (re)run Biber on the file: diff'), true);
  assert.equal(logIndicatesRerunOrUnresolved('Output written on diff.pdf (1 page).'), false);

  assert.equal(logIndicatesAuxError('(./diff.aux\n! Undefined control sequence.\nl.3 \\brokenmacro'), true);
  assert.equal(logIndicatesAuxError('(diff.aux\n! Undefined control sequence.'), true);
  assert.equal(logIndicatesAuxError('File ended while scanning use of \\@writefile in diff.aux.'), true);
  assert.equal(logIndicatesAuxError('(./diff.aux) (./diff.tex\n! Undefined control sequence.\nl.12 \\foo'), false);

  // 5. Bibliography fingerprint & intermediate PDF publication gating
  const fp1 = computeBibFingerprint([{ path: 'refs.bib', content: '@article{k1,title={One}}' }], '\\cite{k1}', 'auto');
  const fp2 = computeBibFingerprint([{ path: 'refs.bib', content: '@article{k1,title={One}}' }], '\\cite{k2,k1}', 'auto');
  const fp3 = computeBibFingerprint([{ path: 'refs.bib', content: '@article{k1,title={Two}}' }], '\\cite{k1}', 'auto');
  assert.notEqual(fp1, fp2);
  assert.notEqual(fp1, fp3);

  const pubBase = {
    targetRevision: 6,
    currentPdfRevision: 4,
    activeEngine: 'pdflatex',
    currentEngine: 'pdflatex',
    activeBibBackend: 'auto',
    currentBibBackend: 'auto',
    targetProjectGen: 2,
    currentProjectGen: 2,
  };
  assert.equal(shouldPublishIntermediateLivePdf(pubBase), true);
  assert.equal(shouldPublishIntermediateLivePdf({ ...pubBase, targetRevision: 4 }), false);
  assert.equal(shouldPublishIntermediateLivePdf({ ...pubBase, currentEngine: 'xelatex' }), false);
  assert.equal(shouldPublishIntermediateLivePdf({ ...pubBase, targetAuxGen: 1, currentAuxGen: 2 }), false);
});

test('Live Preview review fixes: style/order fingerprints, bounded merge, MEMFS collisions, gentle scroll, error labels, and worker aux capture', async () => {
  // 1. Style, bibliography directive, and citation order changes alter computeBibFingerprint
  const bibFiles = [{ path: 'refs.bib', content: '@article{a,title={A}}\n@article{b,title={B}}' }];
  const fpPlain = computeBibFingerprint(
    bibFiles,
    '\\bibliographystyle{plain}\\cite{a}\\cite{b}\\bibliography{refs}',
    'bibtex',
  );
  const fpUnsrt = computeBibFingerprint(
    bibFiles,
    '\\bibliographystyle{unsrt}\\cite{a}\\cite{b}\\bibliography{refs}',
    'bibtex',
  );
  const fpOrderSwapped = computeBibFingerprint(
    bibFiles,
    '\\bibliographystyle{unsrt}\\cite{b}\\cite{a}\\bibliography{refs}',
    'bibtex',
  );
  assert.notEqual(fpPlain, fpUnsrt);
  assert.notEqual(fpUnsrt, fpOrderSwapped);

  // 2. mergeUpdatedAuxCache enforces maxFiles and maxTotalBytes across merged prev .bbl + fresh aux
  const thirtyTwoAux = Array.from({ length: 32 }, (_, idx) => ({
    path: `sec${String(idx + 1).padStart(2, '0')}.aux`,
    bytes: encoder.encode('x'),
  }));
  const mergedCountBounded = mergeUpdatedAuxCache(
    [{ path: 'z-prev.bbl', bytes: encoder.encode('bbl-entry') }],
    thirtyTwoAux,
    true,
  );
  assert.equal(mergedCountBounded.nextCache.length, 32);

  const threeMiB = new Uint8Array(3 * 1024 * 1024);
  const mergedBytesBounded = mergeUpdatedAuxCache(
    [{ path: 'prev.bbl', bytes: threeMiB }],
    [{ path: 'main.aux', bytes: threeMiB }],
    true,
  );
  const totalMergedBytes = mergedBytesBounded.nextCache.reduce((sum, f) => sum + f.bytes.byteLength, 0);
  assert.ok(totalMergedBytes <= 4 * 1024 * 1024);
  assert.equal(mergedBytesBounded.nextCache.length, 1);

  // 3. mergeCachedAuxFiles blocks case-insensitive file/dir prefix collisions in both directions
  const mergedSafe = mergeCachedAuxFiles(
    [
      { path: 'Sections', content: 'regular-file-named-sections' },
      { path: 'Diff.Aux/child.tex', content: 'child-under-dir-named-diff.aux' },
    ],
    [
      { path: 'sections/ch1.aux', bytes: encoder.encode('bad1') },
      { path: 'diff.aux', bytes: encoder.encode('bad2') },
      { path: 'ok.aux', bytes: encoder.encode('good') },
    ],
  );
  assert.deepEqual(
    mergedSafe.map((f) => f.path),
    ['Sections', 'Diff.Aux/child.tex', 'ok.aux'],
  );

  // 4. computeGentleScrollTarget scrolls axes independently only when offscreen
  const visibleNoMove = computeGentleScrollTarget({
    scrollTop: 200,
    scrollLeft: 50,
    clientHeight: 600,
    clientWidth: 500,
    scrollWidth: 900,
    boxTopInVp: 12,
    boxHeight: 16,
    boxLeftInVp: 40,
    boxWidth: 120,
  });
  assert.equal(visibleNoMove.changed, false);
  assert.equal(visibleNoMove.top, 200);
  assert.equal(visibleNoMove.left, 50);

  const offscreenXOnly = computeGentleScrollTarget({
    scrollTop: 200,
    scrollLeft: 50,
    clientHeight: 600,
    clientWidth: 500,
    scrollWidth: 900,
    boxTopInVp: 25,
    boxHeight: 16,
    boxLeftInVp: 490,
    boxWidth: 100,
  });
  assert.equal(offscreenXOnly.changed, true);
  assert.equal(offscreenXOnly.top, 200);
  assert.ok(offscreenXOnly.left > 50);

  const offscreenYOnly = computeGentleScrollTarget({
    scrollTop: 200,
    scrollLeft: 50,
    clientHeight: 600,
    clientWidth: 500,
    scrollWidth: 900,
    boxTopInVp: -30,
    boxHeight: 16,
    boxLeftInVp: 20,
    boxWidth: 100,
  });
  assert.equal(offscreenYOnly.changed, true);
  assert.equal(offscreenYOnly.left, 50);
  assert.ok(offscreenYOnly.top < 200);

  // 5. classifyLiveCompileError classifies error types accurately
  assert.equal(
    classifyLiveCompileError({
      errorMessage: 'LaTeX compilation timed out',
      diagnostics: [],
      rawLog: '',
      origin: 'live-draft',
    }),
    '⚠ Compile timed out',
  );
  assert.equal(
    classifyLiveCompileError({
      errorMessage: 'BibTeX Error: I found no database files',
      diagnostics: [],
      rawLog: '',
      origin: 'live-finalize',
    }),
    '⚠ Bibliography error',
  );
  assert.equal(
    classifyLiveCompileError({
      errorMessage: 'Undefined control sequence',
      diagnostics: [{ severity: 'error', message: 'Undefined control sequence' }],
      rawLog: '! Undefined control sequence.',
      origin: 'live-draft',
    }),
    '⚠ TeX error',
  );
  assert.equal(
    classifyLiveCompileError({
      errorMessage: 'Worker crashed',
      diagnostics: [],
      rawLog: '',
      origin: 'live-draft',
      fromException: true,
    }),
    '⚠ Preview error',
  );

  // 6. busytex-aux-capture.js filters/budgets inside worker before FS.readFile
  await ensureBusytexHookBuilt();
  const captureScriptSrc = readFileSync(hookScriptPath(), 'utf8');
  const readPaths = [];
  const posted = [];
  const heapData = new Uint8Array([10, 20, 30, 40]);

  const entries = {
    '/proj': ['diff.aux', 'diff.pdf', 'huge.aux', 'link.aux', 'plot.png', 'sub', 'z.bbl'],
    '/proj/sub': ['ch1.aux', 'ignore.tex'],
  };
  const stats = {
    '/proj/diff.aux': { mode: 0o100644, size: 4 },
    '/proj/diff.pdf': { mode: 0o100644, size: 5000 },
    '/proj/huge.aux': { mode: 0o100644, size: 500 },
    '/proj/link.aux': { mode: 0o120777, size: 4 },
    '/proj/plot.png': { mode: 0o100644, size: 100 },
    '/proj/sub': { mode: 0o040755, size: 0 },
    '/proj/sub/ch1.aux': { mode: 0o100644, size: 3 },
    '/proj/sub/ignore.tex': { mode: 0o100644, size: 10 },
    '/proj/z.bbl': { mode: 0o100644, size: 8 },
  };
  const contents = {
    '/proj/diff.aux': heapData,
    '/proj/sub/ch1.aux': new Uint8Array([1, 2, 3]),
    '/proj/z.bbl': new Uint8Array([5, 6, 7, 8, 9, 10, 11, 12]),
  };

  let forwarded = null;
  const mockWorkerGlobal = {
    pipeline: {
      project_dir: '/proj',
      Module: Promise.resolve({
        FS: {
          analyzePath: (p) => ({ exists: p === '/proj' }),
          readdir: (d) => entries[d] ?? [],
          lstat: (p) => stats[p],
          stat: (p) => stats[p],
          isDir: (m) => (m & 0o170000) === 0o040000,
          isLink: (m) => (m & 0o170000) === 0o120000,
          isFile: (m) => (m & 0o170000) === 0o100000,
          readFile: (p) => {
            readPaths.push(p);
            return contents[p];
          },
        },
        PATH: { join: (a, b) => (a.endsWith('/') ? `${a}${b}` : `${a}/${b}`) },
      }),
    },
    onmessage: (ev) => {
      forwarded = ev.data;
    },
    postMessage: (msg, transferables) => {
      posted.push({ msg, transferables });
    },
  };
  mockWorkerGlobal.self = mockWorkerGlobal;

  runInNewContext(captureScriptSrc, mockWorkerGlobal);
  await mockWorkerGlobal.onmessage({
    data: { difftexr_read_aux_files: { requestId: 42, maxFiles: 2, maxTotalBytes: 20 } },
  });

  assert.equal(posted.length, 1);
  assert.equal(posted[0].msg.requestId, 42);
  assert.deepEqual(
    Array.from(posted[0].msg.difftexr_aux_files, (f) => String(f.path)),
    ['diff.aux', 'sub/ch1.aux'],
  );
  // Assert FS.readFile was never touched for .pdf, .png, symlinks, oversized files, or files beyond maxFiles
  assert.deepEqual(Array.from(readPaths), ['/proj/diff.aux', '/proj/sub/ch1.aux']);
  // Transferred buffers must be independent of WASM heapData.buffer
  assert.equal(posted[0].transferables.length, 2);
  assert.equal(posted[0].msg.difftexr_aux_files[0].bytes.byteLength, 4);
  assert.equal(posted[0].transferables[0], posted[0].msg.difftexr_aux_files[0].bytes.buffer);
  assert.notEqual(posted[0].msg.difftexr_aux_files[0].bytes.buffer, heapData.buffer);

  await mockWorkerGlobal.onmessage({ data: { ping: 'other-message' } });
  assert.equal(forwarded?.ping, 'other-message');
});

test('Live Preview turn-8 fixes: main-job aux priority, bounded walk/truncated flag, wide-line idempotence, and failureKind labels', async () => {
  // 1. Widened rerun pattern detects missing .toc/.lof/.lot/.aux/.out
  assert.equal(logIndicatesRerunOrUnresolved('No file diff.toc.'), true);
  assert.equal(logIndicatesRerunOrUnresolved('No file diff.lof.'), true);

  // 2. mergeUpdatedAuxCache prioritizes mainTexPath artifacts and reports truncated: true
  const manyChapters = Array.from({ length: 32 }, (_, idx) => ({
    path: `ch${String(idx + 1).padStart(2, '0')}.aux`,
    bytes: encoder.encode('ch'),
  }));
  const prioritized = mergeUpdatedAuxCache(
    [],
    [
      ...manyChapters,
      { path: 'zmain.aux', bytes: encoder.encode('main-aux') },
      { path: 'zmain.toc', bytes: encoder.encode('main-toc') },
    ],
    false,
    32,
    1024 * 1024,
    'zmain.tex',
  );
  assert.equal(prioritized.truncated, true);
  assert.equal(prioritized.nextCache.length, 32);
  assert.equal(prioritized.nextCache.some((f) => f.path === 'zmain.aux'), true);
  assert.equal(prioritized.nextCache.some((f) => f.path === 'zmain.toc'), true);

  // 3. computeGentleScrollTarget is idempotent for wide targets (no left/right ping-pong)
  const overlapWide = computeGentleScrollTarget({
    scrollTop: 100,
    scrollLeft: 264,
    clientHeight: 600,
    clientWidth: 400,
    scrollWidth: 1200,
    boxTopInVp: 40,
    boxHeight: 16,
    boxLeftInVp: -120,
    boxWidth: 600,
  });
  assert.equal(overlapWide.changed, false);
  assert.equal(overlapWide.left, 264);

  const offscreenWideStep1 = computeGentleScrollTarget({
    scrollTop: 100,
    scrollLeft: 0,
    clientHeight: 600,
    clientWidth: 400,
    scrollWidth: 1200,
    boxTopInVp: 40,
    boxHeight: 16,
    boxLeftInVp: 450,
    boxWidth: 600,
  });
  assert.equal(offscreenWideStep1.changed, true);
  assert.equal(offscreenWideStep1.left, 426);

  const offscreenWideStep2 = computeGentleScrollTarget({
    scrollTop: 100,
    scrollLeft: offscreenWideStep1.left,
    clientHeight: 600,
    clientWidth: 400,
    scrollWidth: 1200,
    boxTopInVp: 40,
    boxHeight: 16,
    boxLeftInVp: 450 - offscreenWideStep1.left,
    boxWidth: 600,
  });
  assert.equal(offscreenWideStep2.changed, false);
  assert.equal(offscreenWideStep2.left, 426);

  // 4. classifyLiveCompileError respects failureKind and avoids labeling worker exceptions as Syntax error
  assert.equal(
    classifyLiveCompileError({
      errorMessage: 'Worker RuntimeError: memory access out of bounds',
      diagnostics: [{ severity: 'error', message: 'Worker RuntimeError: memory access out of bounds' }],
      rawLog: 'Worker RuntimeError: memory access out of bounds',
      origin: 'live-draft',
      failureKind: 'worker',
    }),
    '⚠ Preview error',
  );
  assert.equal(
    classifyLiveCompileError({
      errorMessage: 'Worker RuntimeError',
      diagnostics: [{ severity: 'error', message: 'Worker RuntimeError' }],
      rawLog: 'Worker RuntimeError',
      origin: 'live-finalize',
      failureKind: 'worker',
    }),
    '⚠ Finalize failed',
  );
  assert.equal(
    classifyLiveCompileError({
      errorMessage: 'TeX timed out',
      diagnostics: [],
      rawLog: '',
      origin: 'live-draft',
      failureKind: 'timeout',
    }),
    '⚠ Compile timed out',
  );
  assert.equal(
    classifyLiveCompileError({
      errorMessage: 'Bib failure',
      diagnostics: [],
      rawLog: '',
      origin: 'live-draft',
      failureKind: 'bib',
    }),
    '⚠ Bibliography error',
  );
  assert.equal(
    classifyLiveCompileError({
      errorMessage: 'Undefined control sequence',
      diagnostics: [{ severity: 'error', message: 'Undefined control sequence' }],
      rawLog: '! Undefined control sequence.',
      origin: 'live-draft',
      failureKind: 'tex',
    }),
    '⚠ TeX error',
  );
  assert.equal(
    classifyLiveCompileError({
      errorMessage: "LaTeX Error: File 'diagram.pdf' not found.",
      diagnostics: [{ severity: 'error', message: "LaTeX Error: File 'diagram.pdf' not found." }],
      rawLog: "! LaTeX Error: File 'diagram.pdf' not found.",
      origin: 'live-draft',
      failureKind: 'tex',
    }),
    '⚠ TeX error',
  );

  // 5. busytex-aux-capture.js: (a) 32 chapters + diff.aux + diff.toc prioritizes diff.* & sets truncated
  await ensureBusytexHookBuilt();
  const captureScriptSrc = readFileSync(hookScriptPath(), 'utf8');

  const chEntries = Array.from({ length: 32 }, (_, idx) => `a_ch${String(idx + 1).padStart(2, '0')}.aux`);
  const allNames = [...chEntries, 'z_diff.aux', 'z_diff.toc'];
  const postedA = [];
  const mockA = {
    pipeline: {
      project_dir: '/proj',
      Module: Promise.resolve({
        FS: {
          analyzePath: (p) => ({ exists: p === '/proj' || allNames.some((n) => p === `/proj/${n}`) }),
          readdir: () => allNames,
          lstat: (p) => {
            const name = p.slice('/proj/'.length);
            if (!allNames.includes(name)) throw new Error('ENOENT');
            return { mode: 0o100644, size: 4 };
          },
          stat: () => Promise.resolve(null),
          isDir: (m) => (m & 0o170000) === 0o040000,
          isLink: () => false,
          isFile: (m) => (m & 0o170000) === 0o100000,
          readFile: (p) => encoder.encode(p.endsWith('.toc') ? 'toc!' : 'aux!'),
        },
        PATH: { join: (a, b) => (a.endsWith('/') ? `${a}${b}` : `${a}/${b}`) },
      }),
    },
    onmessage: null,
    postMessage: (msg) => {
      postedA.push(msg);
    },
  };
  mockA.self = mockA;
  runInNewContext(captureScriptSrc, mockA);
  await mockA.onmessage({
    data: {
      difftexr_read_aux_files: {
        requestId: 1,
        maxFiles: 32,
        maxTotalBytes: 4 * 1024 * 1024,
        mainTexPath: 'z_diff.tex',
      },
    },
  });
  assert.equal(postedA.length, 1);
  assert.equal(postedA[0].truncated, true);
  assert.equal(postedA[0].difftexr_aux_files.length, 32);
  const pathsA = Array.from(postedA[0].difftexr_aux_files, (f) => String(f.path));
  assert.equal(pathsA.includes('z_diff.aux'), true);
  assert.equal(pathsA.includes('z_diff.toc'), true);

  // (b) 20,000-entry directory performs strictly bounded stats & sets truncated: true
  const hugeEntries = Array.from({ length: 20_000 }, (_, i) => `f_${String(i).padStart(5, '0')}.aux`);
  let lstatCalls = 0;
  let readCalls = 0;
  const postedB = [];
  const mockB = {
    pipeline: {
      project_dir: '/proj',
      Module: Promise.resolve({
        FS: {
          analyzePath: (p) => ({ exists: p === '/proj' }),
          readdir: () => hugeEntries,
          lstat: (p) => {
            lstatCalls += 1;
            if (p.endsWith('main.aux')) return { mode: 0o100644, size: 5 };
            if (p.startsWith('/proj/f_')) return { mode: 0o100644, size: 5 };
            throw new Error('ENOENT');
          },
          isDir: () => false,
          isLink: () => false,
          isFile: () => true,
          readFile: () => {
            readCalls += 1;
            return new Uint8Array([1, 2, 3, 4, 5]);
          },
        },
        PATH: { join: (a, b) => (a.endsWith('/') ? `${a}${b}` : `${a}/${b}`) },
      }),
    },
    onmessage: null,
    postMessage: (msg) => {
      postedB.push(msg);
    },
  };
  mockB.self = mockB;
  runInNewContext(captureScriptSrc, mockB);
  await mockB.onmessage({
    data: {
      difftexr_read_aux_files: {
        requestId: 2,
        maxFiles: 32,
        maxTotalBytes: 4 * 1024 * 1024,
        mainTexPath: 'main.tex',
      },
    },
  });
  assert.equal(postedB.length, 1);
  assert.equal(postedB[0].truncated, true);
  assert.equal(postedB[0].difftexr_aux_files.length, 32);
  assert.ok(lstatCalls <= 525, `Expected bounded lstat calls <= 525, got ${lstatCalls}`);
  assert.equal(readCalls, 32);
  const pathsB = Array.from(postedB[0].difftexr_aux_files, (f) => String(f.path));
  assert.equal(pathsB.includes('main.aux'), true);

  // 6. Compile-time MEMFS recording avoids FS.readdir completely even with 20,000 flat aux files
  const envC = createMockMemfsAuxEnv(captureScriptSrc, {
    includeUnlink: false,
    throwOnReaddir: true,
    compileFn: async ({ rootNode, MEMFS }) => {
      const subDir = MEMFS.createNode(rootNode, 'sub', 0o040755);
      const addFile = (parent, name, contentStr) => {
        const n = MEMFS.createNode(parent, name, 0o100644);
        n.contents = encoder.encode(contentStr);
      };
      addFile(rootNode, 'z_diff.aux', 'main-aux');
      addFile(rootNode, 'z_diff.toc', 'main-toc');
      const tmpNode = MEMFS.createNode(subDir, 'temp.txt', 0o100644);
      tmpNode.contents = encoder.encode('bbl-bytes');
      MEMFS.node_ops.rename(tmpNode, subDir, 'renamed.bbl');
      for (let i = 0; i < 20_000; i++) {
        addFile(rootNode, `z_flat_${String(i).padStart(5, '0')}.aux`, 'flat');
      }
      return { success: true };
    },
  });

  await envC.mockWorker.pipeline.compile();
  await envC.mockWorker.onmessage({
    data: {
      difftexr_read_aux_files: {
        requestId: 3,
        maxFiles: 32,
        maxTotalBytes: 4 * 1024 * 1024,
        mainTexPath: 'z_diff.tex',
      },
    },
  });

  assert.equal(envC.readdirCalls, 0);
  assert.equal(envC.posted.length, 1);
  assert.equal(envC.posted[0].truncated, true);
  assert.equal(envC.posted[0].difftexr_aux_files.length, 32);
  const pathsC = Array.from(envC.posted[0].difftexr_aux_files, (f) => String(f.path));
  assert.equal(pathsC.includes('z_diff.aux'), true);
  assert.equal(pathsC.includes('z_diff.toc'), true);
  assert.equal(pathsC.includes('sub/renamed.bbl'), true);
});

test('Live Preview turn-10 fixes: MEMFS directory rename tracking and TexCompiler aux-loader timeout recovery', async () => {
  // Part A: Directory renames, nested directory moves, unlinks, and overwrites in busytex-aux-capture.js
  await ensureBusytexHookBuilt();
  const captureScriptSrc = readFileSync(hookScriptPath(), 'utf8');
  const decoder = new TextDecoder();

  const envA = createMockMemfsAuxEnv(captureScriptSrc, {
    includeUnlink: false,
    updateParentInRename: false,
    throwOnReaddir: true,
    compileFn: async ({ rootNode, MEMFS, fsRename, fsUnlink }) => {
      // 1. Create old_dir/chapter.aux, rename old_dir -> new_dir, then move new_dir -> nested/moved_dir
      const oldDir = MEMFS.createNode(rootNode, 'old_dir', 0o040755);
      const chapterAux = MEMFS.createNode(oldDir, 'chapter.aux', 0o100644);
      chapterAux.contents = encoder.encode('chapter-aux');
      const nestedDir = MEMFS.createNode(rootNode, 'nested', 0o040755);
      const newDir = MEMFS.createNode(rootNode, 'new_dir', 0o040755);
      fsUnlink(rootNode, 'new_dir');
      void newDir;
      fsRename(oldDir, rootNode, 'new_dir');
      fsRename(oldDir, nestedDir, 'moved_dir');

      // 2. Create dir_x/temp.txt, rename file temp.txt -> later.bbl, then rename dir_x -> dir_y
      const dirX = MEMFS.createNode(rootNode, 'dir_x', 0o040755);
      const tempTxt = MEMFS.createNode(dirX, 'temp.txt', 0o100644);
      tempTxt.contents = encoder.encode('bbl-bytes');
      fsRename(tempTxt, dirX, 'later.bbl');
      fsRename(dirX, rootNode, 'dir_y');

      // 3. Create ephemeral.aux and unlink it -> must NOT be captured
      const eph = MEMFS.createNode(rootNode, 'ephemeral.aux', 0o100644);
      eph.contents = encoder.encode('ephemeral');
      fsUnlink(rootNode, 'ephemeral.aux');

      // 4. Create renamed_away.aux and rename it to renamed_away.tmp -> must NOT be captured
      const renAway = MEMFS.createNode(rootNode, 'renamed_away.aux', 0o100644);
      renAway.contents = encoder.encode('away');
      fsRename(renAway, rootNode, 'renamed_away.tmp');

      // 5. Create overwritten.aux ('old') and replacement.tmp ('new'), overwrite via rename -> captures 'new'
      const oldOver = MEMFS.createNode(rootNode, 'overwritten.aux', 0o100644);
      oldOver.contents = encoder.encode('old');
      const newOver = MEMFS.createNode(rootNode, 'replacement.tmp', 0o100644);
      newOver.contents = encoder.encode('new');
      fsRename(newOver, rootNode, 'overwritten.aux');

      return { success: true };
    },
  });

  await envA.mockWorker.pipeline.compile();
  await envA.mockWorker.onmessage({
    data: {
      difftexr_read_aux_files: {
        requestId: 101,
        maxFiles: 32,
        maxTotalBytes: 4 * 1024 * 1024,
        mainTexPath: 'main.tex',
      },
    },
  });

  assert.equal(envA.readdirCalls, 0);
  assert.equal(envA.posted.length, 1);
  assert.equal(envA.posted[0].truncated, false);
  const capturedMap = new Map(
    Array.from(envA.posted[0].difftexr_aux_files, (f) => [String(f.path), decoder.decode(f.bytes)]),
  );
  assert.deepEqual(
    [...capturedMap.keys()],
    ['dir_y/later.bbl', 'nested/moved_dir/chapter.aux', 'overwritten.aux'],
  );
  assert.equal(capturedMap.get('nested/moved_dir/chapter.aux'), 'chapter-aux');
  assert.equal(capturedMap.get('dir_y/later.bbl'), 'bbl-bytes');
  assert.equal(capturedMap.get('overwritten.aux'), 'new');

  // Part B: TexCompiler aux-loader timeout retires worker before compile, ignores late importScripts errors, and starts compile deadline after reinit
  const validPdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  let sessionsCreated = 0;
  let session1Terminated = false;
  let tool1CompileCalls = 0;
  let tool2CompileCalls = 0;
  let worker2PostCalls = 0;
  const lateTimers = [];

  const compiler1 = new TexCompiler({
    auxCaptureTimeoutMs: 30,
    createRunnerSession: () => {
      sessionsCreated += 1;
      const idx = sessionsCreated;
      if (idx === 1) {
        return createMockTexSession({
          onLoadHook: (_msg, worker) => {
            const t = setTimeout(() => {
              worker.onmessage?.({ data: { exception: 'late importScripts failure' } });
            }, 55);
            lateTimers.push(t);
          },
          onTerminate: () => {
            session1Terminated = true;
          },
          compileFn: async () => {
            tool1CompileCalls += 1;
            return { success: true, pdf: validPdf, logs: [], log: '', exitCode: 0 };
          },
        });
      }
      return createMockTexSession({
        onLoadHook: 'manual',
        onMessage: () => {
          worker2PostCalls += 1;
        },
        onInitialize: async ({ markInitialized }) => {
          await new Promise((r) => setTimeout(r, 45));
          markInitialized();
        },
        compileFn: async () => {
          tool2CompileCalls += 1;
          await new Promise((r) => setTimeout(r, 45));
          return { success: true, pdf: validPdf, logs: [], log: '', exitCode: 0 };
        },
      });
    },
  });

  // Total wall time (~120ms = 30ms install timeout + 45ms reinit + 45ms compile) exceeds timeoutMs (85ms),
  // but compile deadline starts after reinit (45ms < 85ms), so compile MUST succeed!
  const res1 = await compiler1.compile('\\documentclass{article}\\begin{document}Hi\\end{document}', {
    engine: 'pdflatex',
    captureAux: true,
    timeoutMs: 85,
  });
  for (const t of lateTimers) clearTimeout(t);

  assert.equal(res1.success, true);
  assert.ok(res1.pdf && res1.pdf.byteLength === 4);
  assert.equal(res1.auxFiles, undefined);
  assert.equal(res1.auxTruncated, true);
  assert.equal(sessionsCreated, 2);
  assert.equal(session1Terminated, true);
  assert.equal(tool1CompileCalls, 0);
  assert.equal(tool2CompileCalls, 1);
  assert.equal(worker2PostCalls, 0);

  // Non-timeout immediate exception from load_shell_handler_script should proceed on the same worker
  let nonTimeoutTerminated = false;
  let nonTimeoutCompileCalls = 0;
  const compiler2 = new TexCompiler({
    auxCaptureTimeoutMs: 50,
    createRunnerSession: () =>
      createMockTexSession({
        onLoadHook: (_msg, worker) => {
          queueMicrotask(() => {
            worker.onmessage?.({ data: { exception: '404 Not Found' } });
          });
        },
        onTerminate: () => {
          nonTimeoutTerminated = true;
        },
        compileFn: async () => {
          nonTimeoutCompileCalls += 1;
          return { success: true, pdf: validPdf, logs: [], log: '', exitCode: 0 };
        },
      }),
  });
  const res2 = await compiler2.compile('\\documentclass{article}\\begin{document}Hi\\end{document}', {
    engine: 'pdflatex',
    captureAux: true,
  });
  assert.equal(res2.success, true);
  assert.equal(res2.auxTruncated, true);
  assert.equal(nonTimeoutTerminated, false);
  assert.equal(nonTimeoutCompileCalls, 1);

  // Cancelling during post-timeout reinit must abort cleanly and terminate the reinitializing worker
  let cancelSession = 0;
  let cancelSession2Terminated = false;
  let cancelTimer = null;
  const compiler3 = new TexCompiler({
    auxCaptureTimeoutMs: 20,
    createRunnerSession: () => {
      cancelSession += 1;
      const idx = cancelSession;
      return createMockTexSession({
        onLoadHook: 'manual',
        onInitialize: async ({ markInitialized }) => {
          if (idx === 1) {
            markInitialized();
            return;
          }
          await new Promise((r) => {
            cancelTimer = setTimeout(r, 200);
          });
          markInitialized();
        },
        onTerminate: () => {
          if (idx === 2) cancelSession2Terminated = true;
        },
        compileFn: async () => ({ success: true, pdf: validPdf, logs: [], log: '', exitCode: 0 }),
      });
    },
  });

  const pendingCancelPromise = compiler3.compile(
    '\\documentclass{article}\\begin{document}Hi\\end{document}',
    { engine: 'pdflatex', captureAux: true },
  );
  await new Promise((r) => setTimeout(r, 35));
  compiler3.cancel();
  const res3 = await pendingCancelPromise;
  if (cancelTimer !== null) clearTimeout(cancelTimer);

  assert.equal(res3.success, false);
  assert.equal(res3.failureKind, 'cancelled');
  assert.equal(cancelSession, 2);
  assert.equal(cancelSession2Terminated, true);
});

test('Live Preview turn-11/12 fixes: cancellable BusyTexRunner init + cache paths and weak/released aux capture', async () => {
  const validPdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  const origWorker = globalThis.Worker;
  const origIndexedDB = globalThis.indexedDB;
  const origLocalStorageDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  try {
    // Part A: CancellableBusyTexRunner handles cache preflight/eviction, init timer, and retry loop on Cancel
    let scenario = 'aux-timeout-recovery';
    let workersCreated = 0;
    let workersTerminated = 0;
    let onSecondWorkerCreated = null;

    let openCount = 0;
    let deleteDbCount = 0;
    let dbClosedCount = 0;
    let readwriteTxCount = 0;
    let metadataKeys = ['metadata/texlive-extra.data', 'metadata/other.data'];
    let packageKeys = ['package/texlive-extra.data/a', 'package/other.data/b'];
    const deletedKeys = [];
    let holdDeleteDb = false;
    let holdGetAllKeys = false;
    let triggerGetAllKeys = null;
    let storageVersion = '1.4';

    globalThis.localStorage = /** @type {any} */ ({
      getItem: (key) => (key === 'texlyre-busytex-version' ? storageVersion : null),
      setItem: (key, val) => {
        if (key === 'texlyre-busytex-version') storageVersion = String(val);
      },
    });

    globalThis.indexedDB = /** @type {any} */ ({
      deleteDatabase: () => {
        deleteDbCount += 1;
        const req = { onsuccess: null, onerror: null, onblocked: null };
        if (!holdDeleteDb) {
          queueMicrotask(() => req.onsuccess?.());
        }
        return req;
      },
      open: () => {
        openCount += 1;
        const db = {
          objectStoreNames: {
            contains: (name) => name === 'METADATA' || name === 'PACKAGES',
          },
          close: () => {
            dbClosedCount += 1;
          },
          transaction: (_stores, mode) => {
            if (mode === 'readwrite') readwriteTxCount += 1;
            let aborted = false;
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              abort: () => {
                if (aborted) return;
                aborted = true;
                queueMicrotask(() => tx.onabort?.());
              },
              objectStore: (storeName) => {
                if (storeName === 'METADATA') {
                  return {
                    getAllKeys: () => {
                      const req = { onsuccess: null, onerror: null, result: undefined };
                      const finish = (keys) => {
                        if (aborted) return;
                        req.result = keys;
                        req.onsuccess?.();
                        if (!aborted) queueMicrotask(() => tx.oncomplete?.());
                      };
                      if (holdGetAllKeys) {
                        triggerGetAllKeys = () => finish([...metadataKeys]);
                      } else {
                        queueMicrotask(() => finish([...metadataKeys]));
                      }
                      return req;
                    },
                    delete: (k) => {
                      deletedKeys.push(k);
                      metadataKeys = metadataKeys.filter((item) => item !== k);
                    },
                  };
                }
                return {
                  openKeyCursor: () => {
                    const req = { onsuccess: null, onerror: null, result: null };
                    const snapshot = [...packageKeys];
                    let idx = 0;
                    const step = () => {
                      if (aborted) return;
                      if (idx >= snapshot.length) {
                        req.result = null;
                        req.onsuccess?.();
                        if (!aborted) queueMicrotask(() => tx.oncomplete?.());
                        return;
                      }
                      const key = snapshot[idx++];
                      req.result = { key, continue: () => queueMicrotask(step) };
                      req.onsuccess?.();
                    };
                    queueMicrotask(step);
                    return req;
                  },
                  delete: (k) => {
                    deletedKeys.push(k);
                    packageKeys = packageKeys.filter((item) => item !== k);
                  },
                };
              },
            };
            return tx;
          },
        };
        const req = {
          result: db,
          onsuccess: null,
          onerror: null,
          onblocked: null,
          onupgradeneeded: null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    });

    class MockWorker {
      constructor() {
        workersCreated += 1;
        this.idx = workersCreated;
        this.onmessage = null;
        this.onerror = null;
        this.terminated = false;
        if (this.idx === 2 && onSecondWorkerCreated) {
          onSecondWorkerCreated();
        }
      }
      postMessage(msg) {
        if (this.terminated || !msg || typeof msg !== 'object') return;
        if (msg.busytex_js) {
          if (scenario === 'aux-timeout-recovery') {
            if (this.idx === 1) {
              queueMicrotask(() => {
                if (!this.terminated) {
                  this.onmessage?.({ data: { initialized: { pdftex: 'ok' } } });
                }
              });
            }
          } else if (scenario === 'retry-delay-cancel' || scenario === 'lookup-cancel') {
            queueMicrotask(() => {
              if (!this.terminated) {
                this.onmessage?.({ data: { exception: 'transient init failure' } });
              }
            });
          } else if (scenario === 'non-cancel-retry') {
            if (this.idx === 2) {
              queueMicrotask(() => {
                if (!this.terminated) {
                  this.onmessage?.({ data: { initialized: { pdftex: 'ok' } } });
                }
              });
            }
          } else if (scenario === 'denied-storage') {
            queueMicrotask(() => {
              if (!this.terminated) {
                this.onmessage?.({ data: { initialized: { pdftex: 'ok' } } });
              }
            });
          }
          return;
        }
        if (
          msg.main_tex_path &&
          ((scenario === 'non-cancel-retry' && this.idx === 2) ||
            (scenario === 'denied-storage' && this.idx === 1))
        ) {
          queueMicrotask(() => {
            if (!this.terminated) {
              this.onmessage?.({ data: { exit_code: 0, pdf: validPdf, log: '', logs: [] } });
            }
          });
        }
      }
      terminate() {
        if (!this.terminated) {
          this.terminated = true;
          workersTerminated += 1;
        }
      }
    }
    globalThis.Worker = /** @type {any} */ (MockWorker);

    const resetCounters = () => {
      workersCreated = 0;
      workersTerminated = 0;
      openCount = 0;
      deleteDbCount = 0;
      dbClosedCount = 0;
      readwriteTxCount = 0;
      metadataKeys = ['metadata/texlive-extra.data', 'metadata/other.data'];
      packageKeys = ['package/texlive-extra.data/a', 'package/other.data/b'];
      deletedKeys.length = 0;
      holdDeleteDb = false;
      holdGetAllKeys = false;
      triggerGetAllKeys = null;
      storageVersion = '1.4';
      onSecondWorkerCreated = null;
    };

    // Scenario 1: Up-to-date localStorage never opens indexedDB; Cancel during Worker 2 recovery stops retries
    resetCounters();
    scenario = 'aux-timeout-recovery';
    const compiler1 = new TexCompiler({
      auxCaptureTimeoutMs: 25,
      initTimeoutMs: 40,
      initRetryDelayMs: 25,
      initRetries: 2,
    });
    onSecondWorkerCreated = () => {
      setTimeout(() => compiler1.cancel(), 5);
    };
    const res1 = await compiler1.compile('\\documentclass{article}\\begin{document}A\\end{document}', {
      engine: 'pdflatex',
      captureAux: true,
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(res1.success, false);
    assert.equal(res1.failureKind, 'cancelled');
    assert.equal(workersCreated, 2);
    assert.equal(workersTerminated, 2);
    assert.equal(openCount, 0);
    assert.equal(readwriteTxCount, 0);

    // Scenario 2a: Blocked indexedDB.deleteDatabase during ensureCacheVersion() aborts on Cancel
    resetCounters();
    storageVersion = null;
    holdDeleteDb = true;
    const compiler2a = new TexCompiler({ initTimeoutMs: 120, initRetries: 1 });
    const compile2aPromise = compiler2a.compile(
      '\\documentclass{article}\\begin{document}Blocked\\end{document}',
      { engine: 'pdflatex' },
    );
    await new Promise((r) => setTimeout(r, 15));
    compiler2a.cancel();
    const res2a = await compile2aPromise;
    assert.equal(res2a.success, false);
    assert.equal(res2a.failureKind, 'cancelled');
    assert.equal(deleteDbCount, 1);
    assert.equal(workersCreated, 0);

    // Scenario 2b: Blocked indexedDB.deleteDatabase times out cleanly under initTimeoutMs
    resetCounters();
    storageVersion = null;
    holdDeleteDb = true;
    const compiler2b = new TexCompiler({ initTimeoutMs: 35, initRetries: 1 });
    const res2b = await compiler2b.compile(
      '\\documentclass{article}\\begin{document}Timeout\\end{document}',
      { engine: 'pdflatex' },
    );
    assert.equal(res2b.success, false);
    assert.equal(res2b.failureKind, 'timeout');
    assert.equal(deleteDbCount, 1);
    assert.equal(workersCreated, 0);

    // Scenario 3: Cancel while findMetadataKey lookup is pending prevents any readwrite transaction
    resetCounters();
    scenario = 'lookup-cancel';
    holdGetAllKeys = true;
    const compiler3 = new TexCompiler({ initTimeoutMs: 120, initRetryDelayMs: 30, initRetries: 1 });
    const compile3Promise = compiler3.compile(
      '\\documentclass{article}\\begin{document}Lookup\\end{document}',
      { engine: 'pdflatex' },
    );
    for (let i = 0; i < 40 && !triggerGetAllKeys; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(triggerGetAllKeys, 'expected pending metadata lookup before cancel');
    compiler3.cancel();
    const res3 = await compile3Promise;
    triggerGetAllKeys();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(res3.success, false);
    assert.equal(res3.failureKind, 'cancelled');
    assert.equal(openCount, 1);
    assert.equal(readwriteTxCount, 0);
    assert.deepEqual(deletedKeys, []);
    assert.ok(dbClosedCount >= 1);
    assert.equal(workersCreated, 1);

    // Scenario 4: Cancel while sleeping inside BusyTexRunner retry backoff
    resetCounters();
    scenario = 'retry-delay-cancel';
    const compiler4 = new TexCompiler({ initTimeoutMs: 40, initRetryDelayMs: 60, initRetries: 2 });
    const compile4Promise = compiler4.compile(
      '\\documentclass{article}\\begin{document}B\\end{document}',
      { engine: 'pdflatex' },
    );
    await new Promise((r) => setTimeout(r, 15));
    compiler4.cancel();
    const res4 = await compile4Promise;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(res4.success, false);
    assert.equal(res4.failureKind, 'cancelled');
    assert.equal(workersCreated, 1);
    assert.equal(workersTerminated, 1);

    // Scenario 5: Genuine non-cancelled attempt-1 timeout evicts matching package keys and retries
    resetCounters();
    scenario = 'non-cancel-retry';
    const compiler5 = new TexCompiler({ initTimeoutMs: 30, initRetryDelayMs: 15, initRetries: 1 });
    const res5 = await compiler5.compile(
      '\\documentclass{article}\\begin{document}C\\end{document}',
      { engine: 'pdflatex' },
    );
    assert.equal(res5.success, true);
    assert.ok(res5.pdf && res5.pdf.byteLength === 4);
    assert.equal(workersCreated, 2);
    assert.equal(openCount, 1);
    assert.equal(readwriteTxCount, 1);
    assert.ok(dbClosedCount >= 1);
    assert.deepEqual(deletedKeys.sort(), ['metadata/texlive-extra.data', 'package/texlive-extra.data/a']);
    assert.deepEqual(metadataKeys, ['metadata/other.data']);
    assert.deepEqual(packageKeys, ['package/other.data/b']);
    compiler5.dispose();

    // Scenario 6: Denied browser storage access (SecurityError) is nonfatal during preflight
    resetCounters();
    scenario = 'denied-storage';
    const securityErr = Object.assign(new Error('Storage access is denied'), { name: 'SecurityError' });
    globalThis.localStorage = /** @type {any} */ ({
      getItem: () => {
        throw securityErr;
      },
      setItem: () => {
        throw securityErr;
      },
    });
    const compiler6a = new TexCompiler({ initTimeoutMs: 50, initRetries: 0 });
    const res6a = await compiler6a.compile(
      '\\documentclass{article}\\begin{document}DeniedMethod\\end{document}',
      { engine: 'pdflatex' },
    );
    assert.equal(res6a.success, true);
    assert.ok(res6a.pdf && res6a.pdf.byteLength === 4);
    assert.equal(workersCreated, 1);
    compiler6a.dispose();

    // Throwing global getter for localStorage is also nonfatal
    resetCounters();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw securityErr;
      },
    });
    const compiler6b = new TexCompiler({ initTimeoutMs: 50, initRetries: 0 });
    const res6b = await compiler6b.compile(
      '\\documentclass{article}\\begin{document}DeniedGetter\\end{document}',
      { engine: 'pdflatex' },
    );
    assert.equal(res6b.success, true);
    assert.ok(res6b.pdf && res6b.pdf.byteLength === 4);
    assert.equal(workersCreated, 1);
    compiler6b.dispose();
  } finally {
    globalThis.Worker = origWorker;
    globalThis.indexedDB = origIndexedDB;
    if (origLocalStorageDesc) {
      Object.defineProperty(globalThis, 'localStorage', origLocalStorageDesc);
    } else {
      delete globalThis.localStorage;
    }
  }

  // Part B: unlink frees recorder slots, record clears after capture, and detached buffers GC
  await ensureBusytexHookBuilt();
  const captureScriptSrc = readFileSync(hookScriptPath(), 'utf8');

  const envB = createMockMemfsAuxEnv(captureScriptSrc, {
    includeUnlink: true,
    updateParentInRename: false,
    onReaddir: (_dir, rootNode) => Object.keys(rootNode.contents),
    compileFn: async ({ rootNode, MEMFS }) => {
      for (let i = 0; i < 150; i++) {
        const tmpName = `temp_${i}.aux`;
        const n = MEMFS.createNode(rootNode, tmpName, 0o100644);
        n.contents = encoder.encode('tmp');
        MEMFS.node_ops.unlink(rootNode, tmpName);
      }
      const kept = MEMFS.createNode(rootNode, 'kept.aux', 0o100644);
      kept.contents = encoder.encode('kept-data');
      return { success: true };
    },
  });

  await envB.mockWorker.pipeline.compile();
  await envB.mockWorker.onmessage({
    data: {
      difftexr_read_aux_files: {
        requestId: 1,
        maxFiles: 32,
        maxTotalBytes: 4 * 1024 * 1024,
        mainTexPath: 'main.tex',
      },
    },
  });
  assert.equal(envB.readdirCalls, 0);
  assert.equal(envB.posted.length, 1);
  assert.equal(envB.posted[0].truncated, false);
  assert.deepEqual(
    Array.from(envB.posted[0].difftexr_aux_files, (f) => String(f.path)),
    ['kept.aux'],
  );

  // Second read without another compile falls back to walk() because lastCompileRecord was released
  await envB.mockWorker.onmessage({
    data: {
      difftexr_read_aux_files: {
        requestId: 2,
        maxFiles: 32,
        maxTotalBytes: 4 * 1024 * 1024,
        mainTexPath: 'main.tex',
      },
    },
  });
  assert.equal(envB.readdirCalls, 1);

  const gcProbeBody = [
    'const gcRoot = { name: "/", parent: null, mode: 0o040755, mount: null, contents: {} };',
    'gcRoot.parent = gcRoot;',
    'const gcMount = { mountpoint: "/proj", root: gcRoot };',
    'gcRoot.mount = gcMount;',
    'const gcMemfs = {',
    '  createNode(parent, name, mode) {',
    '    const n = { name, parent, mode, mount: gcMount, contents: new Uint8Array(0) };',
    '    parent.contents[name] = n;',
    '    return n;',
    '  },',
    '  node_ops: { rename() {}, unlink(p, name) { delete p.contents[name]; } },',
    '};',
    'let lastPosted = null;',
    'const gcMock = {',
    '  pipeline: {',
    '    project_dir: "/proj",',
    '    Module: Promise.resolve({',
    '      FS: {',
    '        filesystems: { MEMFS: gcMemfs },',
    '        analyzePath: () => ({ exists: true, object: gcRoot }),',
    '        readdir: () => [],',
    '        lstat: (p) => {',
    '          const n = gcRoot.contents[p.slice("/proj/".length)];',
    '          if (!n) throw new Error("ENOENT");',
    '          return { mode: n.mode, size: n.contents.byteLength };',
    '        },',
    '        isDir: (m) => (m & 0o170000) === 0o040000,',
    '        isLink: () => false,',
    '        isFile: (m) => (m & 0o170000) === 0o100000,',
    '        readFile: (p) => gcRoot.contents[p.slice("/proj/".length)].contents,',
    '      },',
    '      PATH: { join: (a, b) => a + "/" + b },',
    '    }),',
    '    async compile() {',
    '      return await this.__compileBody();',
    '    },',
    '  },',
    '  onmessage: null,',
    '  postMessage: (m) => { lastPosted = m; },',
    '};',
    'gcMock.self = gcMock;',
    'runInNewContext(src, gcMock);',
    'let midBuildNodeWeak;',
    'let midBuildBufWeak;',
    'function allocateAndDetachDirectly() {',
    '  const big = gcMemfs.createNode(gcRoot, "mid_big.aux", 0o100644);',
    '  big.contents = new Uint8Array(8 * 1024 * 1024);',
    '  midBuildNodeWeak = new WeakRef(big);',
    '  midBuildBufWeak = new WeakRef(big.contents);',
    '  delete gcRoot.contents["mid_big.aux"];',
    '}',
    'gcMock.pipeline.__compileBody = async () => {',
    '  allocateAndDetachDirectly();',
    '  await new Promise((r) => setTimeout(r, 0));',
    '  globalThis.gc();',
    '  await new Promise((r) => setTimeout(r, 0));',
    '  globalThis.gc();',
    '  assert.equal(midBuildNodeWeak.deref(), undefined);',
    '  assert.equal(midBuildBufWeak.deref(), undefined);',
    '  const small = gcMemfs.createNode(gcRoot, "kept_small.aux", 0o100644);',
    '  small.contents = new Uint8Array([1, 2, 3]);',
    '  return { success: true };',
    '};',
    'await gcMock.pipeline.compile();',
    'await gcMock.onmessage({ data: { difftexr_read_aux_files: { requestId: 1, maxFiles: 32, maxTotalBytes: 4194304, mainTexPath: "main.tex" } } });',
    'assert.equal(lastPosted.difftexr_aux_files.length, 1);',
    'let keptWeak;',
    'function detachKept() {',
    '  keptWeak = new WeakRef(gcRoot.contents["kept_small.aux"]);',
    '  delete gcRoot.contents["kept_small.aux"];',
    '}',
    'detachKept();',
    'lastPosted = null;',
    'await new Promise((r) => setTimeout(r, 0));',
    'globalThis.gc();',
    'await new Promise((r) => setTimeout(r, 0));',
    'globalThis.gc();',
    'assert.equal(keptWeak.deref(), undefined);',
  ].join('\n');

  if (typeof globalThis.gc === 'function') {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const runProbe = new AsyncFunction('assert', 'runInNewContext', 'src', gcProbeBody);
    await runProbe(assert, runInNewContext, captureScriptSrc);
  } else {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const gcSubprocessScript = [
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "import { runInNewContext } from 'node:vm';",
      "const src = readFileSync('web/public/busytex-aux-capture.js', 'utf8');",
      gcProbeBody,
    ].join('\n');
    execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', gcSubprocessScript], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
  }
});

test('Live Preview speedup: onPdfReady parallel post-compile', async () => {
  const validPdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  const rawLog = 'This is pdfTeX\n(./diff.tex\n! Warning on line 3\n)\n';
  const rewrittenLogText = 'This is pdfTeX\n(./main.tex\n! Warning on line 3\n)\n';
  const auxPayload = [{ path: 'main.aux', bytes: encoder.encode('\\relax\n') }];

  // Case 1: Early onPdfReady + parallel rewriteLog and aux capture
  const rewriteDeferred = createDeferred();
  const rewriteCalledDeferred = createDeferred();
  const auxReadCalledDeferred = createDeferred();
  const onPdfReadyDeferred = createDeferred();
  let rewriteCalled = false;
  let rewriteResolved = false;
  let auxReadCalled = false;
  let auxResolved = false;
  let auxRequestId = null;
  let activeWorker = null;
  let onPdfReadySawPending = false;
  let compileSettled = false;
  const earlyPayloads = [];

  const compiler1 = new TexCompiler({
    auxCaptureTimeoutMs: 2_000,
    createRunnerSession: () =>
      createMockTexSession({
        onAuxRead: (req, worker) => {
          auxRequestId = req.requestId;
          activeWorker = worker;
          auxReadCalled = true;
          auxReadCalledDeferred.resolve();
        },
        compileFn: async () => ({
          success: true,
          pdf: validPdf,
          logs: [{ cmd: 'pdflatex', log: rawLog }],
          log: rawLog,
          exitCode: 0,
        }),
      }),
  });

  const compilePromise = compiler1
    .compile('\\documentclass{article}\\begin{document}Hi\\end{document}', {
      engine: 'pdflatex',
      captureAux: true,
      lineMapText: '1 1\n',
      rewriteLog: () => {
        rewriteCalled = true;
        rewriteCalledDeferred.resolve();
        return rewriteDeferred.promise;
      },
      onPdfReady: (early) => {
        earlyPayloads.push(early);
        onPdfReadySawPending = !rewriteResolved && !auxResolved && !compileSettled;
        onPdfReadyDeferred.resolve();
      },
    })
    .finally(() => {
      compileSettled = true;
    });

  await withTimeout(onPdfReadyDeferred.promise, 1_000, 'onPdfReady callback');
  assert.equal(earlyPayloads.length, 1);
  assert.ok(earlyPayloads[0]?.pdf instanceof Uint8Array);
  assert.deepEqual(Array.from(earlyPayloads[0].pdf), Array.from(validPdf));
  assert.equal(onPdfReadySawPending, true);
  assert.equal(rewriteResolved, false);
  assert.equal(auxResolved, false);
  assert.equal(compileSettled, false);

  await withTimeout(
    Promise.all([rewriteCalledDeferred.promise, auxReadCalledDeferred.promise]),
    1_000,
    'concurrent rewriteLog and difftexr_read_aux_files invocations',
  );
  assert.equal(rewriteCalled, true);
  assert.equal(auxReadCalled, true);
  assert.equal(rewriteResolved, false);
  assert.equal(auxResolved, false);
  assert.equal(compileSettled, false);

  rewriteResolved = true;
  rewriteDeferred.resolve(rewrittenLogText);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(compileSettled, false);

  auxResolved = true;
  assert.notEqual(auxRequestId, null);
  activeWorker?.onmessage?.({
    data: {
      requestId: auxRequestId,
      difftexr_aux_files: auxPayload,
      truncated: false,
    },
  });

  const res1 = await withTimeout(compilePromise, 1_000, 'Case 1 compile() completion');
  assert.equal(res1.success, true);
  assert.equal(res1.log, rawLog);
  assert.equal(res1.rewrittenLog, rewrittenLogText);
  assert.ok(res1.pdf && res1.pdf.byteLength === validPdf.byteLength);
  assert.equal(res1.auxTruncated, false);
  assert.equal(res1.auxFiles?.length, 1);
  assert.equal(res1.auxFiles?.[0].path, 'main.aux');
  assert.equal(new TextDecoder().decode(res1.auxFiles?.[0].bytes), '\\relax\n');
  compiler1.dispose();

  // Case 2: Non-fatal rewriteLog failure after onPdfReady falls back to rawLog
  let early2 = null;
  const compiler2 = new TexCompiler({
    createRunnerSession: () =>
      createMockTexSession({
        compileFn: async () => ({
          success: true,
          pdf: validPdf,
          logs: [{ cmd: 'pdflatex', log: rawLog }],
          log: rawLog,
          exitCode: 0,
        }),
      }),
  });

  const res2 = await compiler2.compile('\\documentclass{article}\\begin{document}Hi\\end{document}', {
    engine: 'pdflatex',
    lineMapText: '1 1\n',
    rewriteLog: () => Promise.reject(new Error('worker hiccup')),
    onPdfReady: (early) => {
      early2 = early;
    },
  });
  assert.ok(early2 && early2.pdf instanceof Uint8Array);
  assert.equal(early2.pdf.byteLength, validPdf.byteLength);
  assert.equal(res2.success, true);
  assert.equal(res2.rewrittenLog, rawLog);
  assert.ok(res2.pdf && res2.pdf.byteLength === validPdf.byteLength);
  compiler2.dispose();
});
