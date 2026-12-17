import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { PRECOMPILED_FMT_DIR, decodeSyncTexPayload, parseTeXDiagnostics } from '../src/lib/busytex.ts';
import { forwardSync, parseSyncTex } from '../src/lib/synctex.ts';

const encoder = new TextEncoder();

async function createRealBusytexHarness() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const publicDir = path.resolve(scriptDir, '../public');
  const coreDir = path.join(publicDir, 'core/busytex');

  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    WorkerGlobalScope: function WorkerGlobalScope() {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    performance,
    Headers,
    Response,
    ReadableStream,
    WebAssembly: {
      ...WebAssembly,
      compile: WebAssembly.compile.bind(WebAssembly),
      instantiate: WebAssembly.instantiate.bind(WebAssembly),
      Module: WebAssembly.Module,
      Instance: WebAssembly.Instance,
      Memory: WebAssembly.Memory,
      Table: WebAssembly.Table,
      RuntimeError: WebAssembly.RuntimeError,
      compileStreaming: async (p) => WebAssembly.compile(await (await p).arrayBuffer()),
    },
    ArrayBuffer,
    SharedArrayBuffer,
    DataView,
    Uint8Array,
    Int8Array,
    Uint16Array,
    Int16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    Float64Array,
    BigInt64Array,
    BigUint64Array,
    Math,
    Date,
    JSON,
    Promise,
    Map,
    Set,
    WeakMap,
    WeakSet,
    WeakRef,
    RegExp,
    Error,
    TypeError,
    RangeError,
    Symbol,
    BigInt,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Function,
    atob,
    btoa,
    crypto,
    location: { href: 'http://localhost/core/busytex/worker.js', pathname: '/core/busytex/worker.js' },
    fetch: async (url) => {
      const rel = String(url).replace(/^https?:\/\/[^/]+\//, '');
      const full = path.resolve(coreDir, path.basename(rel));
      const buf = fs.readFileSync(full);
      return new Response(buf, {
        status: 200,
        headers: { 'Content-Length': String(buf.byteLength) },
      });
    },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  sandbox.importScripts = (...urls) => {
    for (const u of urls) {
      const base = path.basename(String(u));
      const full =
        base === 'busytex-aux-capture.js'
          ? path.join(publicDir, 'busytex-aux-capture.js')
          : path.join(coreDir, base);
      vm.runInContext(fs.readFileSync(full, 'utf8'), ctx, { filename: full });
    }
  };

  vm.runInContext(fs.readFileSync(path.join(coreDir, 'busytex_pipeline.js'), 'utf8'), ctx, {
    filename: 'busytex_pipeline.js',
  });

  const preloadPkgs = ['texlive-basic.js', 'texlive-recommended.js', 'texlive-extra.js'];
  const pipeline = new sandbox.BusytexPipeline(
    'busytex.js',
    'busytex.wasm',
    [],
    preloadPkgs,
    [],
    () => {},
    () => {},
    true,
    (u) => {
      sandbox.importScripts(u);
      return Promise.resolve();
    },
  );
  sandbox.pipeline = pipeline;
  sandbox.onmessage = () => {};
  const posted = [];
  sandbox.postMessage = (m) => {
    posted.push(m);
  };

  vm.runInContext(fs.readFileSync(path.join(publicDir, 'busytex-aux-capture.js'), 'utf8'), ctx, {
    filename: 'busytex-aux-capture.js',
  });

  const mod = await pipeline.Module;

  async function compile(
    files,
    mainTexPath,
    { accelerate = true, allowBuildFmt = true, rerun = true, bibtex = false, driver = 'pdftex_bibtex8' } = {},
  ) {
    await sandbox.onmessage({
      data: {
        difftexr_compile_plan: {
          accelerate,
          allowBuildFmt,
          expectedMainTexPath: mainTexPath,
          expectedDriver: driver,
        },
      },
    });
    return await pipeline.compile(
      files,
      mainTexPath,
      bibtex,
      false,
      null,
      rerun,
      'silent',
      driver,
      [],
    );
  }

  async function getFmtStats() {
    const reqId = posted.length + 1;
    await sandbox.onmessage({ data: { difftexr_get_fmt_stats: { requestId: reqId } } });
    return posted.at(-1)?.difftexr_fmt_stats ?? null;
  }

  return { mod, FS: mod.FS, pipeline, compile, getFmtStats };
}

test('Real BusyTeX WASM parity: reference vs accelerated preamble cache, fallbacks, metadata, makeidx, @abspage@last, hyperref, SyncTeX, and errors', async () => {
  const h = await createRealBusytexHarness();

  // 1. Computed preamble dependency (\def\dep{defs.tex}\input{\dep}): OLD -> NEW mutates both string & byte-backed deps cleanly
  const computedMain = [
    '\\documentclass{article}',
    '\\def\\dep{defs.tex}\\input{\\dep}',
    '\\begin{document}',
    '\\typeout{DEPVAL=\\myval}',
    'Value: \\myval.',
    '\\end{document}',
  ].join('\n');

  const resComp1 = await h.compile(
    [
      { path: 'diff.tex', contents: computedMain },
      { path: 'defs.tex', contents: '\\newcommand{\\myval}{OLDVAL}\n' },
    ],
    'diff.tex',
    { accelerate: true, allowBuildFmt: true, rerun: false },
  );
  assert.equal(resComp1.exit_code, 0);
  assert.equal(resComp1.logs[0].cmd.includes(`--fmt ${PRECOMPILED_FMT_DIR}/`), true);
  assert.equal(resComp1.logs[0].stdout.includes('DEPVAL=OLDVAL'), true);

  const resComp2 = await h.compile(
    [
      { path: 'diff.tex', contents: computedMain },
      { path: 'defs.tex', contents: encoder.encode('\\newcommand{\\myval}{NEWVAL}\n') },
    ],
    'diff.tex',
    { accelerate: true, allowBuildFmt: true, rerun: false },
  );
  assert.equal(resComp2.exit_code, 0);
  assert.equal(resComp2.logs[0].cmd.includes(`--fmt ${PRECOMPILED_FMT_DIR}/`), true);
  assert.equal(resComp2.logs[0].stdout.includes('DEPVAL=NEWVAL'), true);
  assert.equal(resComp2.logs[0].stdout.includes('DEPVAL=OLDVAL'), false);

  // 2. Open TeX conditionals across \begin{document} (direct \iftrue AND macro-hidden \openif): both match reference exit_code === 0
  for (const [label, src] of [
    ['direct-iftrue', '\\documentclass{article}\n\\iftrue\n\\begin{document}\nOpen cond\n\\fi\n\\end{document}\n'],
    ['macro-iftrue', '\\documentclass{article}\n\\def\\openif{\\iftrue}\n\\openif\n\\begin{document}\nMacro cond\n\\fi\n\\end{document}\n'],
  ]) {
    const refRes = await h.compile([{ path: 'diff.tex', contents: src }], 'diff.tex', {
      accelerate: false,
      rerun: false,
    });
    const accRes = await h.compile([{ path: 'diff.tex', contents: src }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(refRes.exit_code, 0, `${label} ref exit`);
    assert.equal(accRes.exit_code, 0, `${label} acc exit`);
    assert.ok(accRes.pdf && accRes.pdf.byteLength > 500, `${label} acc pdf`);
  }

  // 3. Preamble \pdfinfo{/Subject (KeepMe)} is preserved in accelerated PDF (not dropped by .fmt dump)
  const pdfInfoTex = [
    '\\documentclass{article}',
    '\\pdfinfo{/Subject (KeepMe)}',
    '\\begin{document}',
    'Metadata test.',
    '\\end{document}',
  ].join('\n');
  const refPdfInfo = await h.compile([{ path: 'diff.tex', contents: pdfInfoTex }], 'diff.tex', {
    accelerate: false,
    rerun: false,
  });
  const accPdfInfo = await h.compile([{ path: 'diff.tex', contents: pdfInfoTex }], 'diff.tex', {
    accelerate: true,
    allowBuildFmt: true,
    rerun: false,
  });
  assert.equal(refPdfInfo.exit_code, 0);
  assert.equal(accPdfInfo.exit_code, 0);
  assert.equal(Buffer.from(refPdfInfo.pdf).toString('latin1').includes('/Subject (KeepMe)'), true);
  assert.equal(Buffer.from(accPdfInfo.pdf).toString('latin1').includes('/Subject (KeepMe)'), true);

  // 4. makeidx (\makeindex) produces .idx entries cleanly and leaves zero scratch dirs in /tmp/difftexr_fmt_build
  const makeidxTex = [
    '\\documentclass{article}',
    '\\usepackage{makeidx}',
    '\\makeindex',
    '\\begin{document}',
    'Alpha\\index{Alpha}.',
    '\\end{document}',
  ].join('\n');
  const accIdx = await h.compile([{ path: 'diff.tex', contents: makeidxTex }], 'diff.tex', {
    accelerate: true,
    allowBuildFmt: true,
    rerun: false,
  });
  assert.equal(accIdx.exit_code, 0);
  assert.equal(h.FS.analyzePath('/home/web_user/project_dir/diff.idx').exists, true);
  const idxText = h.FS.readFile('/home/web_user/project_dir/diff.idx', { encoding: 'utf8' });
  assert.equal(idxText.includes('\\indexentry{Alpha}{1}'), true);
  if (h.FS.analyzePath('/tmp/difftexr_fmt_build').exists) {
    assert.deepEqual(
      Array.from(h.FS.readdir('/tmp/difftexr_fmt_build')).filter((n) => n !== '.' && n !== '..'),
      [],
    );
  }

  // 5. Local .sty reading \@abspage@last (not mentioned in main.tex): finalize converges to ABSPAGE=1 (never 1073741823!)
  const absSty = [
    '\\NeedsTeXFormat{LaTeX2e}',
    '\\ProvidesPackage{pageshow}',
    '\\makeatletter',
    '\\AtBeginDocument{\\typeout{ABSPAGE=\\@abspage@last}}',
    '\\makeatother',
    '\\endinput',
  ].join('\n');
  const absDoc = [
    '\\documentclass{article}',
    '\\usepackage{pageshow}',
    '\\begin{document}',
    'Page check.',
    '\\end{document}',
  ].join('\n');
  const refAbs = await h.compile(
    [
      { path: 'diff.tex', contents: absDoc },
      { path: 'pageshow.sty', contents: absSty },
    ],
    'diff.tex',
    { accelerate: false, rerun: true },
  );
  const accAbs = await h.compile(
    [
      { path: 'diff.tex', contents: absDoc },
      { path: 'pageshow.sty', contents: absSty },
    ],
    'diff.tex',
    { accelerate: true, allowBuildFmt: true, rerun: true },
  );
  assert.equal(refAbs.exit_code, 0);
  assert.equal(accAbs.exit_code, 0);
  assert.equal(refAbs.logs.at(-1).stdout.includes('ABSPAGE=1'), true);
  assert.equal(accAbs.logs.at(-1).stdout.includes('ABSPAGE=1'), true);
  assert.equal(accAbs.logs.at(-1).stdout.includes('1073741823'), false);

  // 6. Stable hyperref document: uses .fmt, converges in 2 pdflatex passes (vs 4 in reference), and preserves Title/Subject
  const hypDoc = [
    '\\documentclass{article}',
    '\\usepackage[pdftitle={MyTitle},pdfsubject={MySubj}]{hyperref}',
    '\\begin{document}',
    'Hyperref body.',
    '\\end{document}',
  ].join('\n');
  const refHyp = await h.compile([{ path: 'diff.tex', contents: hypDoc }], 'diff.tex', {
    accelerate: false,
    rerun: true,
  });
  const accHyp = await h.compile([{ path: 'diff.tex', contents: hypDoc }], 'diff.tex', {
    accelerate: true,
    allowBuildFmt: true,
    rerun: true,
  });
  assert.equal(refHyp.exit_code, 0);
  assert.equal(accHyp.exit_code, 0);
  assert.equal(refHyp.logs.filter((l) => l.cmd.startsWith('pdflatex ')).length >= 3, true);
  assert.equal(accHyp.logs.filter((l) => l.cmd.startsWith('pdflatex ')).length, 2);
  const accHypPdfStr = Buffer.from(accHyp.pdf).toString('latin1');
  assert.equal(accHypPdfStr.includes('M\0y\0T\0i\0t\0l\0e') || accHypPdfStr.includes('\\000M\\000y\\000T'), true);
  assert.equal(accHypPdfStr.includes('M\0y\0S\0u\0b\0j') || accHypPdfStr.includes('\\000M\\000y\\000S'), true);

  // 7. Nested mainTexPath (paper/diff.tex): SyncTeX body line parity + preserved preamble warnings + body error line parity
  const localWarnSty = [
    '\\NeedsTeXFormat{LaTeX2e}',
    '\\ProvidesPackage{localwarn}',
    '\\PackageWarning{localwarn}{Careful here}',
    '\\endinput',
  ].join('\n');
  const nestedDoc = [
    '\\documentclass[bogusopt]{article}',
    '\\usepackage{localwarn}',
    '\\begin{document}',
    'LineFourMarker',
    '\\end{document}',
  ].join('\n');
  const nestedFiles = [
    { path: 'paper/diff.tex', contents: nestedDoc },
    { path: 'paper/localwarn.sty', contents: localWarnSty },
  ];
  const refNested = await h.compile(nestedFiles, 'paper/diff.tex', {
    accelerate: false,
    rerun: true,
  });
  const accNested = await h.compile(nestedFiles, 'paper/diff.tex', {
    accelerate: true,
    allowBuildFmt: true,
    rerun: true,
  });
  assert.equal(refNested.exit_code, 0);
  assert.equal(accNested.exit_code, 0);
  const refSt = parseSyncTex(decodeSyncTexPayload(refNested.synctex));
  const accSt = parseSyncTex(decodeSyncTexPayload(accNested.synctex));
  assert.ok(refSt && accSt);
  const refMatch = forwardSync(refSt, 'paper/diff.tex', 4);
  const accMatch = forwardSync(accSt, 'paper/diff.tex', 4);
  assert.ok(refMatch && refMatch.rects.length > 0);
  assert.ok(accMatch && accMatch.rects.length > 0);
  assert.equal(refMatch.matchedLine, 4);
  assert.equal(accMatch.matchedLine, 4);
  assert.equal(accMatch.page, refMatch.page);
  assert.ok(Math.abs(accMatch.rects[0].top - refMatch.rects[0].top) < 0.05);
  assert.ok(Math.abs(accMatch.rects[0].left - refMatch.rects[0].left) < 0.05);

  const accNestedDiags = parseTeXDiagnostics(accNested.logs.at(-1).log, {
    mainDir: 'paper',
    knownFiles: new Set(['paper/diff.tex', 'paper/localwarn.sty']),
  });
  assert.equal(
    accNestedDiags.some((d) => d.message.includes('Unused global option(s)') && d.file === 'paper/diff.tex'),
    true,
  );
  assert.equal(
    accNestedDiags.some((d) => d.message.includes('Careful here') && d.file === 'paper/localwarn.sty'),
    true,
  );

  // Body error with nested warm fmt reports same line number as reference
  const nestedErrDoc = [
    '\\documentclass[bogusopt]{article}',
    '\\usepackage{localwarn}',
    '\\begin{document}',
    'Bad \\noSuchMacroHere',
    '\\end{document}',
  ].join('\n');
  const refErr = await h.compile(
    [
      { path: 'paper/diff.tex', contents: nestedErrDoc },
      { path: 'paper/localwarn.sty', contents: localWarnSty },
    ],
    'paper/diff.tex',
    { accelerate: false, rerun: true },
  );
  const accErr = await h.compile(
    [
      { path: 'paper/diff.tex', contents: nestedErrDoc },
      { path: 'paper/localwarn.sty', contents: localWarnSty },
    ],
    'paper/diff.tex',
    { accelerate: true, allowBuildFmt: true, rerun: true },
  );
  assert.notEqual(refErr.exit_code, 0);
  assert.notEqual(accErr.exit_code, 0);
  const refErrDiags = parseTeXDiagnostics(refErr.logs.at(-1).log, {
    mainDir: 'paper',
    knownFiles: new Set(['paper/diff.tex', 'paper/localwarn.sty']),
  });
  const accErrDiags = parseTeXDiagnostics(accErr.logs.at(-1).log, {
    mainDir: 'paper',
    knownFiles: new Set(['paper/diff.tex', 'paper/localwarn.sty']),
  });
  const refErrLine = refErrDiags.find((d) => d.severity === 'error')?.line;
  const accErrLine = accErrDiags.find((d) => d.severity === 'error')?.line;
  assert.equal(refErrLine, 4);
  assert.equal(accErrLine, 4);

  // 8. Final-pass no-output parity ("No pages of output.") matches reference exit_code and empty PDF
  const emptyDoc = '\\documentclass{article}\n\\begin{document}\n\\end{document}\n';
  const refNoPages = await h.compile([{ path: 'diff.tex', contents: emptyDoc }], 'diff.tex', {
    accelerate: false,
    rerun: true,
  });
  const accNoPages = await h.compile([{ path: 'diff.tex', contents: emptyDoc }], 'diff.tex', {
    accelerate: true,
    allowBuildFmt: true,
    rerun: true,
  });
  assert.equal(accNoPages.exit_code, refNoPages.exit_code);
  assert.equal(refNoPages.pdf?.byteLength ?? 0, 0);
  assert.equal(accNoPages.pdf?.byteLength ?? 0, 0);
  assert.equal(accNoPages.logs.at(-1).stdout.includes('No pages of output.'), true);

  const stats = await h.getFmtStats();
  assert.ok(stats && stats.builds >= 1);
});
