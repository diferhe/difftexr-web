import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream'
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { PRECOMPILED_FMT_DIR, decodeSyncTexPayload, parseTeXDiagnostics } from '../src/lib/busytex.ts';
import { forwardSync, parseSyncTex } from '../src/lib/synctex.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function usedPrecompiledFmt(result) {
  return Array.isArray(result?.logs) && result.logs.some((l) => String(l?.cmd || '').includes(`--fmt ${PRECOMPILED_FMT_DIR}/`));
}

async function createRealBusytexWorkerHarness({
  assetDirectory = 'public',
  preloadPackages = ['texlive-basic.js', 'texlive-recommended.js', 'texlive-extra.js'],
  missingPart = false,
  initTimeoutMs,
} = {}) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const publicDir = path.resolve(scriptDir, '..', assetDirectory)
  const coreDir = path.join(publicDir, 'core/busytex');
  const coreUrl = new URL('http://localhost/demo/core/busytex/')
  const resolveCoreAsset = (url) => path.join(coreDir, new URL(url, coreUrl).pathname.slice(coreUrl.pathname.length))

  const listeners = new Set();

  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    WorkerGlobalScope: function WorkerGlobalScope() {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    setImmediate,
    clearImmediate,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    performance,
    Headers,
    Response,
    Request,
    ReadableStream,
    Blob,
    DOMException,
    AbortController,
    AbortSignal,
    Intl,
    structuredClone,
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
    location: new URL('busytex_worker.js', coreUrl),
    fetch: async (url) => {
      const full = resolveCoreAsset(url)
      if (missingPart && /texlive-extra\.1\..+\.data$/.test(full)) {
        return new Response(null, { status: 404 })
      }
      return new Response(Readable.toWeb(fs.createReadStream(full)), {
        status: 200,
        headers: { 'Content-Length': String(fs.statSync(full).size) },
      })
    },
    postMessage: (msg, _transfer) => {
      if (msg && typeof msg === 'object' && Object.prototype.hasOwnProperty.call(msg, 'print')) {
        return;
      }
      for (const listener of Array.from(listeners)) {
        listener(msg);
      }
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
          : resolveCoreAsset(u)
      vm.runInContext(fs.readFileSync(full, 'utf8'), ctx, { filename: full });
    }
  };

  // Load the REAL worker script (which itself imports busytex_biber.js + busytex_pipeline.js)
  vm.runInContext(fs.readFileSync(path.join(coreDir, 'busytex_worker.js'), 'utf8'), ctx, {
    filename: path.join(coreDir, 'busytex_worker.js'),
  });

  function postWorkerAndWait(payload, matchFn, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(onMsg);
        reject(new Error(`Timed out waiting for worker response to keys: ${Object.keys(payload || {}).join(', ')}`));
      }, timeoutMs);

      function onMsg(msg) {
        if (!matchFn(msg)) return;
        clearTimeout(timer);
        listeners.delete(onMsg);
        if (msg && typeof msg === 'object' && typeof msg.exception === 'string') {
          reject(new Error(msg.exception));
          return;
        }
        resolve(msg);
      }

      listeners.add(onMsg);
      Promise.resolve(sandbox.onmessage({ data: payload })).catch((err) => {
        clearTimeout(timer);
        listeners.delete(onMsg);
        reject(err);
      });
    });
  }

  const initMsg = await postWorkerAndWait(
    {
      busytex_wasm: 'busytex.wasm',
      busytex_js: 'busytex.js',
      preload_data_packages_js: preloadPackages.map((name) => new URL(name, coreUrl).href),
      data_packages_js: [],
      texmf_local: [],
      biber_js: 'biber.js',
      biber_wasm: 'biber.wasm',
      biber_data: 'biber.data',
      preload: true,
    },
    (m) => Boolean(m && (m.initialized || m.exception)),
    initTimeoutMs,
  );
  assert.ok(initMsg.initialized, 'worker initialized payload present');

  const hookMsg = await postWorkerAndWait(
    { load_shell_handler_script: 'busytex-aux-capture.js' },
    (m) => Boolean(m && (m.shell_handler_script_loaded || m.exception)),
  );
  assert.equal(hookMsg.shell_handler_script_loaded, 'busytex-aux-capture.js');

  let nextReqId = 1;

  async function compile(
    files,
    mainTexPath,
    {
      accelerate = true,
      allowBuildFmt = true,
      rerun = true,
      bibtex = false,
      biber = null,
      makeindex = null,
      driver = 'pdftex_bibtex8',
    } = {},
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
    return await postWorkerAndWait(
      {
        files,
        main_tex_path: mainTexPath,
        bibtex,
        biber,
        makeindex,
        rerun,
        verbose: 'silent',
        driver,
        data_packages_js: [],
      },
      (m) => Boolean(m && (typeof m.exit_code === 'number' || m.exception)),
    );
  }

  async function getFmtStats() {
    const requestId = nextReqId++;
    const msg = await postWorkerAndWait(
      { difftexr_get_fmt_stats: { requestId } },
      (m) => Boolean(m && m.requestId === requestId && ('difftexr_fmt_stats' in m || 'difftexr_fmt_error' in m || 'exception' in m)),
    );
    if (msg.difftexr_fmt_error) {
      throw new Error(msg.difftexr_fmt_error);
    }
    return msg.difftexr_fmt_stats ?? null;
  }

  async function readAuxFiles({ mainTexPath = 'diff.tex', maxFiles = 32, maxTotalBytes = 512 * 1024 } = {}) {
    const requestId = nextReqId++;
    const msg = await postWorkerAndWait(
      { difftexr_read_aux_files: { requestId, mainTexPath, maxFiles, maxTotalBytes } },
      (m) => Boolean(m && m.requestId === requestId && ('difftexr_aux_files' in m || 'difftexr_aux_error' in m || 'exception' in m)),
    );
    if (msg.difftexr_aux_error) {
      throw new Error(msg.difftexr_aux_error);
    }
    return {
      files: Array.from(msg.difftexr_aux_files || []),
      truncated: Boolean(msg.truncated),
    };
  }

  async function getModule() {
    return await sandbox.pipeline.Module;
  }

  async function getFS() {
    return (await sandbox.pipeline.Module).FS;
  }

  return {
    sandbox,
    compile,
    getFmtStats,
    readAuxFiles,
    getModule,
    getFS,
  };
}

test('BusyTeX extra-only preload compiles a PDF', async () => {
  const pages = process.env.DIFFTEXR_TEST_PAGES === '1'
  const indexHtml = pages ? fs.readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8') : ''
  const loader = pages
    ? indexHtml.match(/<meta name="difftexr-texlive-loader" content="(texlive-extra\.[a-f0-9]{16}\/texlive-extra\.js)"/)?.[1]
    : 'texlive-extra.js'
  assert.ok(loader, 'TeX Live loader URL')
  const options = { assetDirectory: pages ? 'dist' : 'public', preloadPackages: [loader] }
  if (pages) {
    await assert.rejects(
      createRealBusytexWorkerHarness({ ...options, missingPart: true, initTimeoutMs: 10_000 }),
      /Could not preload TeX Live: Could not load .*texlive-extra\.1\..+\.data \(HTTP 404\)/,
    )
  }

  const worker = await createRealBusytexWorkerHarness(options)
  const source = String.raw`\documentclass{article}
\usepackage{booktabs,ulem}
\begin{document}
\uline{Hello from TeX Live.}
\end{document}
`
  const result = await worker.compile([{ path: 'diff.tex', contents: source }], 'diff.tex', { accelerate: false })
  assert.equal(result.exit_code, 0)
  assert.ok(result.pdf?.byteLength > 500)
})

test('Real BusyTeX worker WASM parity suite (pdflatex, xelatex, biber, fmt cache, fallbacks, traps, and aux delivery)', async (t) => {
  const h = await createRealBusytexWorkerHarness();

  await t.test('1. Computed preamble dependency (\\def\\dep{defs.tex}\\input{\\dep}): OLD -> NEW mutates cleanly with --fmt', async () => {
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
    assert.equal(usedPrecompiledFmt(resComp1), true);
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
    assert.equal(usedPrecompiledFmt(resComp2), true);
    assert.equal(resComp2.logs[0].stdout.includes('DEPVAL=NEWVAL'), true);
    assert.equal(resComp2.logs[0].stdout.includes('DEPVAL=OLDVAL'), false);
  });

  await t.test('2. Open TeX conditionals across \\begin{document} match reference exit_code === 0', async () => {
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
  });

  await t.test('3. Preamble \\pdfinfo{/Subject (KeepMe)} is preserved in accelerated PDF', async () => {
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
  });

  await t.test('4. makeidx (\\makeindex) produces .idx entries cleanly and leaves zero scratch dirs in /tmp/difftexr_fmt_build', async () => {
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
    const fsMem = await h.getFS();
    assert.equal(fsMem.analyzePath('/home/web_user/project_dir/diff.idx').exists, true);
    const idxText = fsMem.readFile('/home/web_user/project_dir/diff.idx', { encoding: 'utf8' });
    assert.equal(idxText.includes('\\indexentry{Alpha}{1}'), true);
    if (fsMem.analyzePath('/tmp/difftexr_fmt_build').exists) {
      assert.deepEqual(
        Array.from(fsMem.readdir('/tmp/difftexr_fmt_build')).filter((n) => n !== '.' && n !== '..'),
        [],
      );
    }
  });

  await t.test('5. Local .sty reading \\@abspage@last converges to ABSPAGE=1 (never 1073741823)', async () => {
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
  });

  await t.test('6. Stable hyperref uses .fmt, converges in 2 pdflatex passes (vs >=3 reference), preserves Title/Subject', async () => {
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
    assert.equal(usedPrecompiledFmt(accHyp), true);
    assert.equal(refHyp.logs.filter((l) => l.cmd.startsWith('pdflatex ')).length >= 3, true);
    assert.equal(accHyp.logs.filter((l) => l.cmd.startsWith('pdflatex ')).length, 2);
    const accHypPdfStr = Buffer.from(accHyp.pdf).toString('latin1');
    assert.equal(accHypPdfStr.includes('M\0y\0T\0i\0t\0l\0e') || accHypPdfStr.includes('\\000M\\000y\\000T'), true);
    assert.equal(accHypPdfStr.includes('M\0y\0S\0u\0b\0j') || accHypPdfStr.includes('\\000M\\000y\\000S'), true);
  });

  await t.test('7. Nested mainTexPath (paper/diff.tex): uses .fmt, SyncTeX line parity, preamble warnings, and body error line parity', async () => {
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
    assert.equal(usedPrecompiledFmt(accNested), true);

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
    assert.equal(refErrDiags.find((d) => d.severity === 'error')?.line, 4);
    assert.equal(accErrDiags.find((d) => d.severity === 'error')?.line, 4);
  });

  await t.test('8. Final-pass no-output parity ("No pages of output.") matches reference exit_code and empty PDF', async () => {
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
  });

  await t.test('9. Round 2: \\IfFileExists{\\jobname.aux}{WARM}{COLD} in preamble renders WARM matching reference', async () => {
    const ifAuxDoc = [
      '\\documentclass{article}',
      '\\IfFileExists{\\jobname.aux}{\\def\\auxstatus{WARM}}{\\def\\auxstatus{COLD}}',
      '\\begin{document}',
      '\\typeout{AUXCHECK=\\auxstatus}',
      'Status: \\auxstatus.',
      '\\end{document}',
    ].join('\n');
    const refRes = await h.compile([{ path: 'diff.tex', contents: ifAuxDoc }], 'diff.tex', {
      accelerate: false,
      rerun: true,
    });
    const accRes = await h.compile([{ path: 'diff.tex', contents: ifAuxDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: true,
    });
    assert.equal(refRes.exit_code, 0);
    assert.equal(accRes.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accRes), false);
    assert.equal(refRes.logs.at(-1).stdout.includes('AUXCHECK=WARM'), true);
    assert.equal(accRes.logs.at(-1).stdout.includes('AUXCHECK=WARM'), true);
    assert.ok(accRes.pdf && accRes.pdf.byteLength > 500);
  });

  await t.test('10. Round 2: Adding state.aux between requests invalidates .fmt key and reflects new state.aux', async () => {
    const extractFmtPath = (result) => {
      for (const l of result?.logs || []) {
        const m = String(l?.cmd || '').match(/--fmt\s+(\/tmp\/difftexr_fmt\/\S+)/);
        if (m) return m[1];
      }
      return null;
    };

    const stateDoc = [
      '\\documentclass{article}',
      '\\newcommand{\\stateKeyTag}{STATEAUXPARITYV2}',
      '\\begin{document}',
      '\\IfFileExists{state.aux}{\\input{state.aux}}{\\def\\stateval{MISSING}}',
      '\\typeout{STATEVAL=\\stateval:\\stateKeyTag}',
      'State: \\stateval.',
      '\\end{document}',
    ].join('\n');

    const beforeStats = await h.getFmtStats();
    const resWithoutAux = await h.compile([{ path: 'diff.tex', contents: stateDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(resWithoutAux.exit_code, 0);
    assert.ok(resWithoutAux.pdf && resWithoutAux.pdf.byteLength > 500);
    const fmtWithoutAux = extractFmtPath(resWithoutAux);
    assert.ok(fmtWithoutAux, 'expected precompiled --fmt path without state.aux');
    assert.equal(resWithoutAux.logs.at(-1).stdout.includes('STATEVAL=MISSING:STATEAUXPARITYV2'), true);

    const midStats = await h.getFmtStats();
    assert.equal(midStats?.builds, (beforeStats?.builds ?? 0) + 1);

    const stateFiles = [
      { path: 'diff.tex', contents: stateDoc },
      { path: 'state.aux', contents: '\\gdef\\stateval{FROMAUX}\n' },
    ];
    const refWithAux = await h.compile(stateFiles, 'diff.tex', {
      accelerate: false,
      rerun: false,
    });
    const accWithAux = await h.compile(stateFiles, 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(refWithAux.exit_code, 0);
    assert.equal(accWithAux.exit_code, 0);
    assert.ok(refWithAux.pdf && refWithAux.pdf.byteLength > 500);
    assert.ok(accWithAux.pdf && accWithAux.pdf.byteLength > 500);
    const fmtWithAux = extractFmtPath(accWithAux);
    assert.ok(fmtWithAux, 'expected precompiled --fmt path with state.aux');
    assert.notEqual(fmtWithAux, fmtWithoutAux, 'added state.aux must produce a distinct .fmt cache key');
    const refWithAuxOut = `${refWithAux.logs.at(-1).stdout || ''}\n${refWithAux.logs.at(-1).log || ''}`;
    assert.equal(refWithAuxOut.includes('STATEVAL=FROMAUX:STATEAUXPARITYV2'), true);
    assert.equal(accWithAux.logs.at(-1).stdout.includes('STATEVAL=FROMAUX:STATEAUXPARITYV2'), true);

    const afterStats = await h.getFmtStats();
    assert.equal(afterStats?.builds, midStats.builds + 1, 'added state.aux produced distinct path-set cache key & build');

    // Updating state.aux reuses fmtWithAux and reflects UPDATEDAUX
    const accUpdatedAux = await h.compile(
      [
        { path: 'diff.tex', contents: stateDoc },
        { path: 'state.aux', contents: '\\gdef\\stateval{UPDATEDAUX}\n' },
      ],
      'diff.tex',
      { accelerate: true, allowBuildFmt: true, rerun: false },
    );
    assert.equal(accUpdatedAux.exit_code, 0);
    assert.ok(accUpdatedAux.pdf && accUpdatedAux.pdf.byteLength > 500);
    assert.equal(extractFmtPath(accUpdatedAux), fmtWithAux);
    assert.equal(accUpdatedAux.logs.at(-1).stdout.includes('STATEVAL=UPDATEDAUX:STATEAUXPARITYV2'), true);

    // Removing state.aux hits fmtWithoutAux and reverts to MISSING
    const accRemovedAux = await h.compile([{ path: 'diff.tex', contents: stateDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(accRemovedAux.exit_code, 0);
    assert.ok(accRemovedAux.pdf && accRemovedAux.pdf.byteLength > 500);
    assert.equal(extractFmtPath(accRemovedAux), fmtWithoutAux);
    assert.equal(accRemovedAux.logs.at(-1).stdout.includes('STATEVAL=MISSING:STATEAUXPARITYV2'), true);
  });

  await t.test('11. Round 2: \\csname pdfinfo\\endcsname{/Subject (KeepMe)} is preserved in accelerated PDF', async () => {
    const csnameDoc = [
      '\\documentclass{article}',
      '\\csname pdfinfo\\endcsname{/Subject (KeepMe)}',
      '\\begin{document}',
      'Csname metadata test.',
      '\\end{document}',
    ].join('\n');
    const refCs = await h.compile([{ path: 'diff.tex', contents: csnameDoc }], 'diff.tex', {
      accelerate: false,
      rerun: false,
    });
    const accCs = await h.compile([{ path: 'diff.tex', contents: csnameDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(refCs.exit_code, 0);
    assert.equal(accCs.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accCs), false);
    assert.equal(Buffer.from(refCs.pdf).toString('latin1').includes('/Subject (KeepMe)'), true);
    assert.equal(Buffer.from(accCs.pdf).toString('latin1').includes('/Subject (KeepMe)'), true);
  });

  await t.test('12. Round 2: Preamble LaTeX Font Warning preserved through .fmt and parsed by parseTeXDiagnostics', async () => {
    const fontWarnDoc = [
      '\\documentclass{article}',
      '\\fontfamily{nosuchfont}\\selectfont',
      '\\begin{document}',
      'Font warning body.',
      '\\end{document}',
    ].join('\n');
    const refFont = await h.compile([{ path: 'diff.tex', contents: fontWarnDoc }], 'diff.tex', {
      accelerate: false,
      rerun: false,
    });
    const accFont = await h.compile([{ path: 'diff.tex', contents: fontWarnDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(refFont.exit_code, 0);
    assert.equal(accFont.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accFont), true);
    assert.equal(accFont.logs.at(-1).log.includes('LaTeX Font Warning:'), true);

    const fontDiags = parseTeXDiagnostics(accFont.logs.at(-1).log, {
      mainDir: '',
      knownFiles: new Set(['diff.tex']),
    });
    const match = fontDiags.find((d) => d.message.includes('Font shape') && d.message.includes('nosuchfont'));
    assert.ok(match, `expected parsed LaTeX Font Warning, got: ${JSON.stringify(fontDiags)}`);
    assert.equal(match.severity, 'warning');
    assert.equal(match.file, 'diff.tex');
    assert.equal(match.line, 2);
  });

  await t.test('13. Round 2: Unsafe dependency defs.tex (\\pdfinfo) fixed to safe defs.tex clears blacklist and re-enables --fmt', async () => {
    const depDoc = [
      '\\documentclass{article}',
      '\\def\\dep{defs.tex}\\input{\\dep}',
      '\\begin{document}',
      '\\typeout{DEPFIX=\\myval}',
      'Value: \\myval.',
      '\\end{document}',
    ].join('\n');

    const unsafeRes = await h.compile(
      [
        { path: 'diff.tex', contents: depDoc },
        { path: 'defs.tex', contents: '\\pdfinfo{/Subject (Bad)}\n\\newcommand{\\myval}{BAD}\n' },
      ],
      'diff.tex',
      { accelerate: true, allowBuildFmt: true, rerun: false },
    );
    assert.equal(unsafeRes.exit_code, 0);
    assert.equal(usedPrecompiledFmt(unsafeRes), false);
    assert.equal(Buffer.from(unsafeRes.pdf).toString('latin1').includes('/Subject (Bad)'), true);
    const badStats = await h.getFmtStats();
    assert.ok(badStats && badStats.blacklistedKeys.length >= 1, 'unsafe dependency was blacklisted');

    const fixedRes = await h.compile(
      [
        { path: 'diff.tex', contents: depDoc },
        { path: 'defs.tex', contents: '\\newcommand{\\myval}{SAFE}\n' },
      ],
      'diff.tex',
      { accelerate: true, allowBuildFmt: true, rerun: false },
    );
    assert.equal(fixedRes.exit_code, 0);
    assert.equal(usedPrecompiledFmt(fixedRes), true);
    assert.equal(fixedRes.logs.at(-1).stdout.includes('DEPFIX=SAFE'), true);
    assert.equal(Buffer.from(fixedRes.pdf).toString('latin1').includes('/Subject (Bad)'), false);
  });

  await t.test('14. Round 2: Injected WebAssembly.RuntimeError trap on --fmt pass reloads fresh Module and recovers via base pdflatex.fmt', async () => {
    const trapDoc = [
      '\\documentclass{article}',
      '\\usepackage{amsmath}',
      '\\begin{document}',
      'Trap recovery test $a^2 + b^2 = c^2$.',
      '\\end{document}',
    ].join('\n');

    // Warm the .fmt on the current Module first
    const warmRes = await h.compile([{ path: 'diff.tex', contents: trapDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(warmRes.exit_code, 0);
    assert.equal(usedPrecompiledFmt(warmRes), true);

    const modBeforeTrap = await h.getModule();
    const origCallMain = modBeforeTrap.callMainWithRedirects;
    let injected = false;
    modBeforeTrap.callMainWithRedirects = function wrappedForTrap(cmd, doPrint) {
      const fmtIdx = Array.isArray(cmd) ? cmd.indexOf('--fmt') : -1;
      const fmtArg = fmtIdx !== -1 ? String(cmd[fmtIdx + 1] || '') : '';
      if (!injected && fmtArg.startsWith(`${PRECOMPILED_FMT_DIR}/`)) {
        injected = true;
        throw new h.sandbox.WebAssembly.RuntimeError('unreachable trap injected during precompiled .fmt pass');
      }
      return origCallMain.call(this, cmd, doPrint);
    };

    const recovered = await h.compile([{ path: 'diff.tex', contents: trapDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: true,
    });
    assert.equal(injected, true, 'trap was triggered inside --fmt pass');
    assert.equal(recovered.exit_code, 0);
    assert.ok(recovered.pdf && recovered.pdf.byteLength > 500);
    assert.equal(usedPrecompiledFmt(recovered), false);

    const modAfterTrap = await h.getModule();
    assert.notEqual(modAfterTrap, modBeforeTrap, 'fresh WASM Module was reloaded after RuntimeError');
    const postTrapStats = await h.getFmtStats();
    assert.ok(postTrapStats && postTrapStats.fallbacks >= 1 && postTrapStats.blacklistedKeys.length >= 1);

    // Verify new fresh Module can still build and use a .fmt for another document
    const freshDoc = [
      '\\documentclass{article}',
      '\\begin{document}',
      'Post-trap fresh fmt works.',
      '\\end{document}',
    ].join('\n');
    const afterTrapFmt = await h.compile([{ path: 'diff.tex', contents: freshDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(afterTrapFmt.exit_code, 0);
    assert.equal(usedPrecompiledFmt(afterTrapFmt), true);
  });

  await t.test('15. Round 2: XeLaTeX (xetex_bibtex8_dvipdfmx) reference vs accelerated PDF + SyncTeX line parity', async () => {
    const xeDoc = [
      '\\documentclass{article}',
      '\\begin{document}',
      'First XeLaTeX line.',
      '',
      'Second XeLaTeX target line.',
      '\\end{document}',
    ].join('\n');

    const refXe = await h.compile([{ path: 'paper/xe.tex', contents: xeDoc }], 'paper/xe.tex', {
      accelerate: false,
      rerun: true,
      driver: 'xetex_bibtex8_dvipdfmx',
    });
    const accXe = await h.compile([{ path: 'paper/xe.tex', contents: xeDoc }], 'paper/xe.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: true,
      driver: 'xetex_bibtex8_dvipdfmx',
    });
    assert.equal(refXe.exit_code, 0);
    assert.equal(accXe.exit_code, 0);
    assert.ok(refXe.pdf && refXe.pdf.byteLength > 500);
    assert.ok(accXe.pdf && accXe.pdf.byteLength > 500);
    assert.equal(accXe.logs.some((l) => String(l.cmd).startsWith('xelatex ')), true);
    assert.equal(accXe.logs.some((l) => String(l.cmd).startsWith('xdvipdfmx ')), true);

    const refSt = parseSyncTex(decodeSyncTexPayload(refXe.synctex));
    const accSt = parseSyncTex(decodeSyncTexPayload(accXe.synctex));
    assert.ok(refSt && accSt);
    const refMatch = forwardSync(refSt, 'paper/xe.tex', 5);
    const accMatch = forwardSync(accSt, 'paper/xe.tex', 5);
    assert.ok(refMatch && refMatch.rects.length > 0);
    assert.ok(accMatch && accMatch.rects.length > 0);
    assert.equal(refMatch.matchedLine, 5);
    assert.equal(accMatch.matchedLine, 5);
    assert.equal(accMatch.page, refMatch.page);
    assert.ok(Math.abs(accMatch.rects[0].top - refMatch.rects[0].top) < 0.05);
    assert.ok(Math.abs(accMatch.rects[0].left - refMatch.rects[0].left) < 0.05);
  });

  await t.test('16. Round 2: Biber (biblatex backend=biber) real BusytexBiber WASM resolves citation identically', async () => {
    const bibTex = [
      '\\documentclass{article}',
      '\\usepackage[backend=biber]{biblatex}',
      '\\addbibresource{refs.bib}',
      '\\begin{document}',
      'Cited work \\autocite{k1}.',
      '\\printbibliography',
      '\\end{document}',
    ].join('\n');
    const refsBib = [
      '@article{k1,',
      '  author = {Ada Lovelace},',
      '  title = {Notes on the Analytical Engine},',
      '  journal = {Scientific Memoirs},',
      '  year = {1843},',
      '}',
    ].join('\n');
    const bibFiles = [
      { path: 'diff.tex', contents: bibTex },
      { path: 'refs.bib', contents: refsBib },
    ];

    const refBib = await h.compile(bibFiles, 'diff.tex', {
      accelerate: false,
      rerun: true,
      bibtex: true,
      biber: true,
    });
    const refFs = await h.getFS();
    const refBbl = refFs.analyzePath('/home/web_user/project_dir/diff.bbl').exists
      ? refFs.readFile('/home/web_user/project_dir/diff.bbl', { encoding: 'utf8' })
      : '';

    const accBib = await h.compile(bibFiles, 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: true,
      bibtex: true,
      biber: true,
    });
    const accFs = await h.getFS();
    const accBbl = accFs.analyzePath('/home/web_user/project_dir/diff.bbl').exists
      ? accFs.readFile('/home/web_user/project_dir/diff.bbl', { encoding: 'utf8' })
      : '';

    assert.equal(refBib.exit_code, 0);
    assert.equal(accBib.exit_code, 0);
    assert.ok(refBib.pdf && refBib.pdf.byteLength > 500);
    assert.ok(accBib.pdf && accBib.pdf.byteLength > 500);
    assert.equal(refBib.logs.some((l) => String(l.cmd).startsWith('biber')), true, 'reference ran biber');
    assert.equal(accBib.logs.some((l) => String(l.cmd).startsWith('biber')), true, 'accelerated ran biber');
    assert.equal(refBbl.includes('Lovelace'), true);
    assert.equal(accBbl, refBbl, 'biber .bbl matches identically');
    const accLogText = accBib.logs.at(-1).log || '';
    assert.equal(accLogText.includes('There were undefined references'), false);
    assert.equal(accLogText.includes("Citation 'k1'"), false);
    assert.equal(accLogText.includes('Empty bibliography'), false);
  });

  await t.test('17. Round 2: Worker { difftexr_read_aux_files } message returns captured .aux bytes cleanly', async () => {
    const auxLabelDoc = [
      '\\documentclass{article}',
      '\\begin{document}',
      '\\section{Probe}\\label{sec:aux-probe}',
      'Referenced section \\ref{sec:aux-probe}.',
      '\\end{document}',
    ].join('\n');

    const res = await h.compile([{ path: 'diff.tex', contents: auxLabelDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: true,
    });
    assert.equal(res.exit_code, 0);

    const captured = await h.readAuxFiles({ mainTexPath: 'diff.tex', maxFiles: 32, maxTotalBytes: 512 * 1024 });
    assert.equal(captured.truncated, false);
    const mainAux = captured.files.find((f) => f.path === 'diff.aux');
    assert.ok(mainAux && mainAux.bytes instanceof Uint8Array && mainAux.bytes.byteLength > 0);
    const auxText = decoder.decode(mainAux.bytes);
    assert.equal(auxText.includes('sec:aux-probe'), true);
  });

  await t.test('18. Round 3: \\ExplSyntaxOn + \\file_if_exist:nTF{\\jobname.aux} renders WARM matching reference and bypasses .fmt', async () => {
    const explAuxDoc = [
      '\\documentclass{article}',
      '\\ExplSyntaxOn',
      '\\file_if_exist:nTF { \\jobname.aux } { \\gdef\\auxstatus{WARM} } { \\gdef\\auxstatus{COLD} }',
      '\\ExplSyntaxOff',
      '\\begin{document}',
      '\\typeout{EXPLAUX=\\auxstatus}',
      'Expl3 status: \\auxstatus.',
      '\\end{document}',
    ].join('\n');

    const refRes = await h.compile([{ path: 'diff.tex', contents: explAuxDoc }], 'diff.tex', {
      accelerate: false,
      rerun: true,
    });
    const accRes = await h.compile([{ path: 'diff.tex', contents: explAuxDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: true,
    });
    assert.equal(refRes.exit_code, 0);
    assert.equal(accRes.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accRes), false);
    assert.ok(refRes.pdf && refRes.pdf.byteLength > 500);
    assert.ok(accRes.pdf && accRes.pdf.byteLength > 500);
    assert.equal(refRes.logs.at(-1).stdout.includes('EXPLAUX=WARM'), true);
    assert.equal(accRes.logs.at(-1).stdout.includes('EXPLAUX=WARM'), true);
  });

  await t.test('19. Round 3: Computed metadata via \\exp_args:Nc and \\ExpandArgs{c} preserves /Subject(KeepMe)', async () => {
    const explMetaDoc = [
      '\\documentclass{article}',
      '\\ExplSyntaxOn',
      '\\exp_args:Nc \\use:n {pdfinfo} {/Subject(KeepMe)}',
      '\\ExplSyntaxOff',
      '\\begin{document}',
      'Expl3 computed pdfinfo.',
      '\\end{document}',
    ].join('\n');
    const expandArgsDoc = [
      '\\documentclass{article}',
      '\\makeatletter',
      '\\ExpandArgs{c}\\@firstofone{pdfinfo}{/Subject(KeepMe)}',
      '\\makeatother',
      '\\begin{document}',
      'LaTeX2e ExpandArgs pdfinfo.',
      '\\end{document}',
    ].join('\n');

    for (const [label, src] of [
      ['exp_args:Nc', explMetaDoc],
      ['ExpandArgs{c}', expandArgsDoc],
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
      assert.equal(usedPrecompiledFmt(accRes), false, `${label} skips fmt`);
      const refStr = Buffer.from(refRes.pdf).toString('latin1');
      const accStr = Buffer.from(accRes.pdf).toString('latin1');
      assert.match(refStr, /\/Subject\s*\(KeepMe\)/, `${label} ref preserves KeepMe`);
      assert.match(accStr, /\/Subject\s*\(KeepMe\)/, `${label} acc preserves KeepMe`);
    }
  });

  await t.test('20. Round 3: \\pdffilesize{\\jobname.aux} matches reference and difftexr linkcolor+hyperref still uses --fmt', async () => {
    const sizeDoc = [
      '\\documentclass{article}',
      '\\edef\\auxbytes{\\pdffilesize{\\jobname.aux}}',
      '\\begin{document}',
      '\\typeout{AUXBYTES=\\auxbytes}',
      'Aux bytes: \\auxbytes.',
      '\\end{document}',
    ].join('\n');

    const refSize = await h.compile([{ path: 'diff.tex', contents: sizeDoc }], 'diff.tex', {
      accelerate: false,
      rerun: true,
    });
    const accSize = await h.compile([{ path: 'diff.tex', contents: sizeDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: true,
    });
    assert.equal(refSize.exit_code, 0);
    assert.equal(accSize.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accSize), false);
    const refMatch = /AUXBYTES=(\d+)/.exec(refSize.logs.at(-1).stdout || '');
    const accMatch = /AUXBYTES=(\d+)/.exec(accSize.logs.at(-1).stdout || '');
    assert.ok(refMatch && Number(refMatch[1]) > 0, `expected positive ref AUXBYTES, got: ${refSize.logs.at(-1).stdout}`);
    assert.ok(accMatch && Number(accMatch[1]) > 0, `expected positive acc AUXBYTES, got: ${accSize.logs.at(-1).stdout}`);
    assert.equal(accMatch[1], refMatch[1]);

    const difftexrLinkDoc = [
      '\\documentclass{article}',
      '\\usepackage[colorlinks=true]{hyperref}',
      '\\makeatletter',
      '\\@ifundefined{ifDIF@linksnext}{\\newif\\ifDIF@linksnext}{}',
      '\\providecommand\\DIFlinksnext{\\global\\DIF@linksnexttrue}',
      '\\providecommand\\DIFlinkcolor[1]{\\ifDIF@linksnext\\global\\DIF@linksnextfalse\\DIF@linkcolor{#1}\\fi}',
      '\\let\\DIF@linkcolor\\@gobble',
      '\\def\\DIF@linkcolor@set#1{\\hypersetup{allcolors=#1}\\ifcsname color_if_exist:nT\\endcsname',
      '  \\csname color_if_exist:nT\\endcsname{hyp/color/cite}{\\hypersetup{citecolor=#1}}\\fi}',
      '\\def\\DIF@linkcolor@flag#1{\\@ifundefined{#1}{}{\\csname #1\\endcsname\\@tempswatrue\\fi}}',
      '\\def\\DIF@linkcolor@bool#1{\\@ifundefined{#1}{}{\\ifnum\\csname #1\\endcsname=1 \\@tempswatrue\\fi}}',
      '\\def\\DIF@linkcolor@generic#1{\\@tempswafalse',
      '  \\@for\\DIF@type:=url,link,file,menu,run\\do{%',
      '    \\DIF@linkcolor@bool{l_hyp_annot_color\\DIF@type _bool}%',
      '    \\DIF@linkcolor@bool{l_hyp_annot_ocgcolor\\DIF@type _bool}}%',
      '  \\if@tempswa\\DIF@linkcolor@set{#1}\\fi}',
      '\\AtBeginDocument{\\ifdefined\\hypersetup',
      '  \\@ifundefined{l_hyp_annot_colorlink_bool}{\\@tempswafalse',
      '    \\DIF@linkcolor@flag{ifHy@colorlinks}\\DIF@linkcolor@flag{ifHy@ocgcolorlinks}%',
      '    \\if@tempswa\\let\\DIF@linkcolor\\DIF@linkcolor@set\\fi}{%',
      '    \\let\\DIF@linkcolor\\DIF@linkcolor@generic}\\fi}',
      '\\makeatother',
      '\\begin{document}',
      '\\section{Intro}\\label{sec:intro}',
      '\\DIFlinksnext\\DIFlinkcolor{blue}See Section~\\ref{sec:intro}.',
      '\\end{document}',
    ].join('\n');

    const linkRes = await h.compile([{ path: 'diff.tex', contents: difftexrLinkDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: true,
    });
    assert.equal(linkRes.exit_code, 0);
    assert.ok(linkRes.pdf && linkRes.pdf.byteLength > 500);
    assert.equal(usedPrecompiledFmt(linkRes), true, 'difftexr linkcolor+hyperref preamble must still use --fmt');
  });

  await t.test('21. Round 4: TeX ^^ notation (\\Expl^^53yntaxOn, \\f^^69le_if_exist:nTF, \\Exp^^61ndArgs{c}) matches reference', async () => {
    const caretAuxDoc = [
      '\\documentclass{article}',
      '\\Expl^^53yntaxOn',
      '\\f^^69le_if_exist:nTF { \\jobname.aux } { \\gdef\\auxstatus{WARM} } { \\gdef\\auxstatus{COLD} }',
      '\\ExplSyntaxOff',
      '\\begin{document}',
      '\\typeout{CARETAUX=\\auxstatus}',
      'Caret status: \\auxstatus.',
      '\\end{document}',
    ].join('\n');

    const refAux = await h.compile([{ path: 'diff.tex', contents: caretAuxDoc }], 'diff.tex', {
      accelerate: false,
      rerun: true,
    });
    const accAux = await h.compile([{ path: 'diff.tex', contents: caretAuxDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: true,
    });
    assert.equal(refAux.exit_code, 0);
    assert.equal(accAux.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accAux), false);
    assert.ok(refAux.pdf && refAux.pdf.byteLength > 500);
    assert.ok(accAux.pdf && accAux.pdf.byteLength > 500);
    assert.equal(refAux.logs.at(-1).stdout.includes('CARETAUX=WARM'), true);
    assert.equal(accAux.logs.at(-1).stdout.includes('CARETAUX=WARM'), true);

    const caretExpandDoc = [
      '\\documentclass{article}',
      '\\makeatletter',
      '\\Exp^^61ndArgs{c}\\@firstofone{pdfinfo}{/Subject(KeepMe)}',
      '\\makeatother',
      '\\begin{document}',
      'Caret ExpandArgs metadata.',
      '\\end{document}',
    ].join('\n');
    const refMeta = await h.compile([{ path: 'diff.tex', contents: caretExpandDoc }], 'diff.tex', {
      accelerate: false,
      rerun: false,
    });
    const accMeta = await h.compile([{ path: 'diff.tex', contents: caretExpandDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(refMeta.exit_code, 0);
    assert.equal(accMeta.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accMeta), false);
    assert.match(Buffer.from(refMeta.pdf).toString('latin1'), /\/Subject\s*\(KeepMe\)/);
    assert.match(Buffer.from(accMeta.pdf).toString('latin1'), /\/Subject\s*\(KeepMe\)/);
  });

  await t.test('22. Round 4: \\pdftrailerid{} omits /ID and \\pdftrailerid{DeterministicSeed} matches reference /ID', async () => {
    const emptyIdDoc = [
      '\\documentclass{article}',
      '\\pdftrailerid{}',
      '\\begin{document}',
      'Trailer omitted.',
      '\\end{document}',
    ].join('\n');
    const refEmpty = await h.compile([{ path: 'diff.tex', contents: emptyIdDoc }], 'diff.tex', {
      accelerate: false,
      rerun: false,
    });
    const accEmpty = await h.compile([{ path: 'diff.tex', contents: emptyIdDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(refEmpty.exit_code, 0);
    assert.equal(accEmpty.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accEmpty), false);
    assert.ok(refEmpty.pdf && refEmpty.pdf.byteLength > 500);
    assert.ok(accEmpty.pdf && accEmpty.pdf.byteLength > 500);
    assert.equal(Buffer.from(refEmpty.pdf).toString('latin1').includes('/ID ['), false);
    assert.equal(Buffer.from(accEmpty.pdf).toString('latin1').includes('/ID ['), false);

    const seedIdDoc = [
      '\\documentclass{article}',
      '\\pdftrailerid{DeterministicSeed}',
      '\\begin{document}',
      'Trailer seeded.',
      '\\end{document}',
    ].join('\n');
    const refSeed = await h.compile([{ path: 'diff.tex', contents: seedIdDoc }], 'diff.tex', {
      accelerate: false,
      rerun: false,
    });
    const accSeed = await h.compile([{ path: 'diff.tex', contents: seedIdDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(refSeed.exit_code, 0);
    assert.equal(accSeed.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accSeed), false);
    const refIdMatch = /\/ID\s*\[[^\]]+\]/.exec(Buffer.from(refSeed.pdf).toString('latin1'));
    const accIdMatch = /\/ID\s*\[[^\]]+\]/.exec(Buffer.from(accSeed.pdf).toString('latin1'));
    assert.ok(refIdMatch && accIdMatch, 'expected deterministic /ID array in both PDFs');
    assert.equal(accIdMatch[0], refIdMatch[0]);
  });

  await t.test('23. Round 5/6: @ catcode & \\catcode alias capture bypasses .fmt while \\makeatletter/\\makeatother still uses --fmt', async () => {
    const atEscapeDoc = [
      '\\documentclass{article}',
      '\\catcode64=0',
      '@pdftrailerid{}',
      '@catcode64=12',
      '\\begin{document}',
      'At escape trailerid omitted.',
      '\\end{document}',
    ].join('\n');
    const refEscape = await h.compile([{ path: 'diff.tex', contents: atEscapeDoc }], 'diff.tex', {
      accelerate: false,
      rerun: false,
    });
    const accEscape = await h.compile([{ path: 'diff.tex', contents: atEscapeDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(refEscape.exit_code, 0);
    assert.equal(accEscape.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accEscape), false);
    assert.ok(refEscape.pdf && refEscape.pdf.byteLength > 500);
    assert.ok(accEscape.pdf && accEscape.pdf.byteLength > 500);
    assert.equal(Buffer.from(refEscape.pdf).toString('latin1').includes('/ID ['), false);
    assert.equal(Buffer.from(accEscape.pdf).toString('latin1').includes('/ID ['), false);

    const atSuperDoc = [
      '\\documentclass{article}',
      '\\catcode64=7',
      '\\Expl@@53yntaxOn',
      '\\f@@69le_if_exist:nTF { \\jobname.aux } { \\gdef\\auxstatus{WARM} } { \\gdef\\auxstatus{COLD} }',
      '\\ExplSyntaxOff',
      '\\catcode64=12',
      '\\begin{document}',
      '\\typeout{ATCAT=\\auxstatus}',
      'At super status: \\auxstatus.',
      '\\end{document}',
    ].join('\n');
    const refSuper = await h.compile([{ path: 'diff.tex', contents: atSuperDoc }], 'diff.tex', {
      accelerate: false,
      rerun: true,
    });
    const accSuper = await h.compile([{ path: 'diff.tex', contents: atSuperDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: true,
    });
    assert.equal(refSuper.exit_code, 0);
    assert.equal(accSuper.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accSuper), false);
    assert.ok(refSuper.pdf && refSuper.pdf.byteLength > 500);
    assert.ok(accSuper.pdf && accSuper.pdf.byteLength > 500);
    assert.equal(refSuper.logs.at(-1).stdout.includes('ATCAT=WARM'), true);
    assert.equal(accSuper.logs.at(-1).stdout.includes('ATCAT=WARM'), true);

    // Macro-captured \catcode alias (\let\cc=\catcode) with \cc64=0 and \cc64=7
    const aliasEscapeDoc = [
      '\\documentclass{article}',
      '\\def\\capture#1#2=#3\\relax{\\let\\cc=#1}',
      '\\capture\\catcode64=11\\relax',
      '\\cc64=0',
      '@pdftrailerid{}',
      '@cc64=12',
      '\\begin{document}',
      'Alias escape trailerid omitted.',
      '\\end{document}',
    ].join('\n');
    const refAliasEscape = await h.compile([{ path: 'diff.tex', contents: aliasEscapeDoc }], 'diff.tex', {
      accelerate: false,
      rerun: false,
    });
    const accAliasEscape = await h.compile([{ path: 'diff.tex', contents: aliasEscapeDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(refAliasEscape.exit_code, 0);
    assert.equal(accAliasEscape.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accAliasEscape), false);
    assert.ok(refAliasEscape.pdf && refAliasEscape.pdf.byteLength > 500);
    assert.ok(accAliasEscape.pdf && accAliasEscape.pdf.byteLength > 500);
    assert.equal(Buffer.from(refAliasEscape.pdf).toString('latin1').includes('/ID ['), false);
    assert.equal(Buffer.from(accAliasEscape.pdf).toString('latin1').includes('/ID ['), false);

    const aliasSuperDoc = [
      '\\documentclass{article}',
      '\\def\\capture#1#2=#3\\relax{\\let\\cc=#1}',
      '\\capture\\catcode64=11\\relax',
      '\\cc64=7',
      '\\Expl@@53yntaxOn',
      '\\f@@69le_if_exist:nTF { \\jobname.aux } { \\gdef\\auxstatus{WARM} } { \\gdef\\auxstatus{COLD} }',
      '\\ExplSyntaxOff',
      '\\cc64=12',
      '\\begin{document}',
      '\\typeout{ALIASAT=\\auxstatus}',
      'Alias super status: \\auxstatus.',
      '\\end{document}',
    ].join('\n');
    const refAliasSuper = await h.compile([{ path: 'diff.tex', contents: aliasSuperDoc }], 'diff.tex', {
      accelerate: false,
      rerun: true,
    });
    const accAliasSuper = await h.compile([{ path: 'diff.tex', contents: aliasSuperDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: true,
    });
    assert.equal(refAliasSuper.exit_code, 0);
    assert.equal(accAliasSuper.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accAliasSuper), false);
    assert.ok(refAliasSuper.pdf && refAliasSuper.pdf.byteLength > 500);
    assert.ok(accAliasSuper.pdf && accAliasSuper.pdf.byteLength > 500);
    assert.equal(refAliasSuper.logs.at(-1).stdout.includes('ALIASAT=WARM'), true);
    assert.equal(accAliasSuper.logs.at(-1).stdout.includes('ALIASAT=WARM'), true);

    const makeAtLetterDoc = [
      '\\documentclass{article}',
      '\\makeatletter\\def\\my@helper{OK}\\makeatother',
      '\\begin{document}',
      '\\makeatletter\\typeout{ATHELPER=\\my@helper}Helper: \\my@helper.\\makeatother',
      '\\end{document}',
    ].join('\n');
    const accLetter = await h.compile([{ path: 'diff.tex', contents: makeAtLetterDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(accLetter.exit_code, 0);
    assert.ok(accLetter.pdf && accLetter.pdf.byteLength > 500);
    assert.equal(usedPrecompiledFmt(accLetter), true);
    assert.equal(accLetter.logs.at(-1).stdout.includes('ATHELPER=OK'), true);
  });

  await t.test('24. Round 7: Non-letter delimiters (@, _, digit) in preamble and loaded project files match reference', async () => {
    // (a) Direct preamble @ delimiter on \catcode@ with \cc64=0 @pdftrailerid{}
    const delimEscapePreDoc = [
      '\\documentclass{article}',
      '\\def\\capture#1@#2=#3\\relax{\\let\\cc=#1}\\capture\\catcode@64=11\\relax',
      '\\cc64=0',
      '@pdftrailerid{}',
      '@cc64=12',
      '\\begin{document}',
      'Delimiter escape direct preamble.',
      '\\end{document}',
    ].join('\n');
    const refDelimPre = await h.compile([{ path: 'diff.tex', contents: delimEscapePreDoc }], 'diff.tex', {
      accelerate: false,
      rerun: false,
    });
    const accDelimPre = await h.compile([{ path: 'diff.tex', contents: delimEscapePreDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(refDelimPre.exit_code, 0);
    assert.equal(accDelimPre.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accDelimPre), false);
    assert.ok(refDelimPre.pdf && refDelimPre.pdf.byteLength > 500);
    assert.ok(accDelimPre.pdf && accDelimPre.pdf.byteLength > 500);
    assert.equal(Buffer.from(refDelimPre.pdf).toString('latin1').includes('/ID ['), false);
    assert.equal(Buffer.from(accDelimPre.pdf).toString('latin1').includes('/ID ['), false);

    // (b) Same bypass via loaded project file defs.tex (\input{defs.tex})
    const delimMainTex = [
      '\\documentclass{article}',
      '\\input{defs.tex}',
      '\\begin{document}',
      'Delimiter escape via defs.tex.',
      '\\end{document}',
    ].join('\n');
    const delimDefsTex = [
      '\\def\\capture#1@#2=#3\\relax{\\let\\cc=#1}\\capture\\catcode@64=11\\relax',
      '\\cc64=0',
      '@pdftrailerid{}',
      '@cc64=12',
    ].join('\n');
    const refDelimDep = await h.compile(
      [
        { path: 'diff.tex', contents: delimMainTex },
        { path: 'defs.tex', contents: delimDefsTex },
      ],
      'diff.tex',
      { accelerate: false, rerun: false },
    );
    const accDelimDep = await h.compile(
      [
        { path: 'diff.tex', contents: delimMainTex },
        { path: 'defs.tex', contents: delimDefsTex },
      ],
      'diff.tex',
      { accelerate: true, allowBuildFmt: true, rerun: false },
    );
    assert.equal(refDelimDep.exit_code, 0);
    assert.equal(accDelimDep.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accDelimDep), false);
    assert.ok(refDelimDep.pdf && refDelimDep.pdf.byteLength > 500);
    assert.ok(accDelimDep.pdf && accDelimDep.pdf.byteLength > 500);
    assert.equal(Buffer.from(refDelimDep.pdf).toString('latin1').includes('/ID ['), false);
    assert.equal(Buffer.from(accDelimDep.pdf).toString('latin1').includes('/ID ['), false);

    // (c) @ delimiter turning @ into superscript + expl3 aux probe -> ATDELIM=WARM
    const delimSuperDoc = [
      '\\documentclass{article}',
      '\\def\\capture#1@#2=#3\\relax{\\let\\cc=#1}\\capture\\catcode@64=11\\relax',
      '\\cc64=7',
      '\\Expl@@53yntaxOn',
      '\\f@@69le_if_exist:nTF { \\jobname.aux } { \\gdef\\auxstatus{WARM} } { \\gdef\\auxstatus{COLD} }',
      '\\ExplSyntaxOff',
      '\\cc64=12',
      '\\begin{document}',
      '\\typeout{ATDELIM=\\auxstatus}',
      'Delimiter super status: \\auxstatus.',
      '\\end{document}',
    ].join('\n');
    const refDelimSuper = await h.compile([{ path: 'diff.tex', contents: delimSuperDoc }], 'diff.tex', {
      accelerate: false,
      rerun: true,
    });
    const accDelimSuper = await h.compile([{ path: 'diff.tex', contents: delimSuperDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: true,
    });
    assert.equal(refDelimSuper.exit_code, 0);
    assert.equal(accDelimSuper.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accDelimSuper), false);
    assert.ok(refDelimSuper.pdf && refDelimSuper.pdf.byteLength > 500);
    assert.ok(accDelimSuper.pdf && accDelimSuper.pdf.byteLength > 500);
    assert.equal(refDelimSuper.logs.at(-1).stdout.includes('ATDELIM=WARM'), true);
    assert.equal(accDelimSuper.logs.at(-1).stdout.includes('ATDELIM=WARM'), true);

    // (d) Underscore delimiter on \pdftrailerid_\p{}
    const underscoreDoc = [
      '\\documentclass{article}',
      '\\def\\c#1_{\\let\\p=#1}\\c\\pdftrailerid_\\p{}',
      '\\begin{document}',
      'Underscore delimiter trailerid omitted.',
      '\\end{document}',
    ].join('\n');
    const refUnderscore = await h.compile([{ path: 'diff.tex', contents: underscoreDoc }], 'diff.tex', {
      accelerate: false,
      rerun: false,
    });
    const accUnderscore = await h.compile([{ path: 'diff.tex', contents: underscoreDoc }], 'diff.tex', {
      accelerate: true,
      allowBuildFmt: true,
      rerun: false,
    });
    assert.equal(refUnderscore.exit_code, 0);
    assert.equal(accUnderscore.exit_code, 0);
    assert.equal(usedPrecompiledFmt(accUnderscore), false);
    assert.ok(refUnderscore.pdf && refUnderscore.pdf.byteLength > 500);
    assert.ok(accUnderscore.pdf && accUnderscore.pdf.byteLength > 500);
    assert.equal(Buffer.from(refUnderscore.pdf).toString('latin1').includes('/ID ['), false);
    assert.equal(Buffer.from(accUnderscore.pdf).toString('latin1').includes('/ID ['), false);
  });

  const stats = await h.getFmtStats();
  assert.ok(stats && stats.builds >= 1);
});
