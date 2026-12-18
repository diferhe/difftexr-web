import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { PRECOMPILED_FMT_DIR, TexCompiler, parseTeXDiagnostics } from '../../src/lib/busytex.ts';
import {
  LIVE_DIFF_DEBOUNCE_MS,
  LIVE_DRAFT_COMPILE_DEBOUNCE_MS,
  LIVE_SHARPEN_IDLE_MS,
} from '../../src/lib/live-preview.ts';
import {
  extractPreambleWarningLog,
  isLikelyFormatError,
  needsRerunFromLog,
  parseFlsRecorder,
  resolveAbsPath,
} from '../../src/worker/busytex-hook/fls-log.ts';
import {
  MAX_PREAMBLE_BYTES,
  extractPrecompiledPreamblePlan,
  findDocumentBeginOffset,
  hasUnsafePreambleConstruct,
  isUnsafeLoadedDependencyContent,
  stripTexLineComments,
} from '../../src/worker/busytex-hook/preamble-plan.ts';
import { createMockTexSession, encoder, ensureBusytexHookBuilt } from './helpers.mjs';

test('Precompiled preamble planning: direct ES imports in Node (no vm), TeX-aware split, safety checks, recorder parsing, and padding', () => {
  assert.equal(LIVE_DIFF_DEBOUNCE_MS, 50);
  assert.equal(LIVE_DRAFT_COMPILE_DEBOUNCE_MS, 0);
  assert.equal(LIVE_SHARPEN_IDLE_MS, 280);
  assert.equal(MAX_PREAMBLE_BYTES, 512 * 1024);

  // Direct ES import checks for fls-log.ts helpers in Node
  assert.equal(resolveAbsPath('/work/paper', '../shared/macros.sty'), '/work/shared/macros.sty');
  assert.equal(
    needsRerunFromLog(
      { rerun_patterns: ['Label(s) may have changed'] },
      'LaTeX Warning: Label(s) may have changed.',
    ),
    true,
  );
  assert.equal(
    isLikelyFormatError(
      [{ cmd: 'pdflatex diff.tex', log: '', stdout: "Fatal format file error; I'm stymied", stderr: '', exit_code: 1 }],
      'diff.tex',
      'diff.tex',
      false,
    ),
    true,
  );

  // 1. findDocumentBeginOffset ignores comments, escaped sequences, brace groups, \verb, verbatim/comment envs, and open/closed conditionals
  const trickyTex = [
    '\\documentclass[11pt]{article}',
    '% \\begin{document} inside comment',
    '\\newcommand{\\fakeOne}{\\begin{document}}',
    '\\def\\fakeTwo{\\begin{document}}',
    '% trailing \\\\begin{document} after escaped backslash in text \\\\begin{document}',
    '\\newcommand{\\vshow}{\\verb|\\begin{document}| \\verb*+{\\begin{document}}+}',
    '\\begin{comment}',
    'inline \\end{comment} must not close comment block!',
    '\\begin{document}',
    '  \\end{comment}  ',
    '\\begin{verbatim*}',
    '\\begin{document}',
    '\\end{verbatim*}',
    '\\newif\\ifcustomopt',
    '\\let\\aliasedif\\iffalse',
    '\\iffalse \\begin{document} \\fi',
    '\\iftrue \\def\\okif{1} \\fi',
    '\\usepackage{xcolor}\\begin{document}',
    'Body line one.',
    '\\end{document}',
  ].join('\n');

  const offset = findDocumentBeginOffset(trickyTex);
  assert.ok(offset > 0);
  assert.equal(trickyTex.slice(offset).startsWith('\\begin{document}'), true);
  assert.equal(trickyTex.slice(0, offset).endsWith('\\usepackage{xcolor}'), true);

  // Open top-level \iftrue across \begin{document}...\fi must decline splitting!
  assert.equal(
    findDocumentBeginOffset('\\documentclass{article}\n\\iftrue\n\\begin{document}\nHi\n\\fi\n\\end{document}\n'),
    -1,
  );
  // Top-level unmatched \fi / \else before \begin{document} must decline splitting!
  assert.equal(
    findDocumentBeginOffset('\\documentclass{article}\n\\else\n\\begin{document}\nHi\n\\end{document}\n'),
    -1,
  );
  // Inline \end{comment} followed only by real anchored \end{comment} stays inside comment!
  assert.equal(
    findDocumentBeginOffset('\\documentclass{article}\n\\begin{comment}\nx \\end{comment}\n\\begin{document}\n\\end{comment}\n\\begin{document}\nReal\n\\end{document}\n'),
    '\\documentclass{article}\n\\begin{comment}\nx \\end{comment}\n\\begin{document}\n\\end{comment}\n'.length,
  );

  // Escaped \\ followed immediately by \begin{document} outside braces is a real \\ line break + \begin{document}
  const oddBackslashTex = '\\documentclass{article}\n\\\\\\begin{document}\nHi\n\\end{document}\n';
  const oddOff = findDocumentBeginOffset(oddBackslashTex);
  assert.equal(oddBackslashTex.slice(oddOff).startsWith('\\begin{document}'), true);

  // Even backslashes (\\begin{document}) is NOT \begin{document}
  const evenBackslashTex = '\\documentclass{article}\n\\\\begin{document}\n\\begin{document}\nHi\n\\end{document}\n';
  const evenOff = findDocumentBeginOffset(evenBackslashTex);
  assert.equal(evenOff, evenBackslashTex.lastIndexOf('\\begin{document}'));

  // Fragment without \begin{document} returns -1
  assert.equal(findDocumentBeginOffset('\\section{Notes}\nJust text.\n'), -1);

  // CR-only line endings isolate % comments cleanly per CR line!
  const crStripped = stripTexLineComments('\\documentclass{article}\r% hidden \\dump\r\\usepackage{xcolor}');
  assert.equal(crStripped.includes('\\usepackage{xcolor}'), true);
  assert.equal(crStripped.includes('\\dump'), false);
  assert.equal(
    hasUnsafePreambleConstruct('\\documentclass{article}\r% comment\r\\usepackage{xcolor}\r'),
    false,
  );

  // 2. hasUnsafePreambleConstruct: allows standard, difftexr graphics/linkcolor, and \makeatletter/\makeatother; blocks raw \catcode and unsafe constructs
  const safeDifftexrPreamble = [
    '\\documentclass[11pt]{article}',
    '\\makeatletter\\def\\DIF@tmp{1}\\makeatother',
    '\\usepackage[T1]{fontenc}',
    '\\usepackage{graphicx,xcolor,ulem}',
    '\\usepackage[colorlinks=true]{hyperref}',
    '\\DeclareRobustCommand\\DIFgraphicsold[2][]{%',
    '  \\includegraphics[#1,totalheight=\\DIF@oldheight,keepaspectratio]{#2}}',
    '\\DeclareRobustCommand\\DIFgraphicspair[2]{\\begingroup\\sbox\\DIF@graphicsbox{#2}\\endgroup}',
    '\\makeatletter',
    '\\@ifundefined{ifDIF@linksnext}{\\newif\\ifDIF@linksnext}{}',
    '\\providecommand\\DIFlinkcolor[1]{\\ifDIF@linksnext\\global\\DIF@linksnextfalse\\DIF@linkcolor{#1}\\fi}',
    '\\let\\DIF@linkcolor\\@gobble',
    "\\def\\DIF@linkcolor@set#1{\\hypersetup{allcolors=#1}\\ifcsname color_if_exist:nT\\endcsname",
    "  \\csname color_if_exist:nT\\endcsname{hyp/color/cite}{\\hypersetup{citecolor=#1}}\\fi}",
    "\\def\\DIF@linkcolor@flag#1{\\@ifundefined{#1}{}{\\csname #1\\endcsname\\@tempswatrue\\fi}}",
    "\\def\\DIF@linkcolor@bool#1{\\@ifundefined{#1}{}{\\ifnum\\csname #1\\endcsname=1 \\@tempswatrue\\fi}}",
    "\\def\\DIF@linkcolor@generic#1{\\@tempswafalse",
    "  \\@for\\DIF@type:=url,link,file,menu,run\\do{%",
    "    \\DIF@linkcolor@bool{l_hyp_annot_color\\DIF@type _bool}%",
    "    \\DIF@linkcolor@bool{l_hyp_annot_ocgcolor\\DIF@type _bool}}%",
    "  \\if@tempswa\\DIF@linkcolor@set{#1}\\fi}",
    "\\AtBeginDocument{\\ifdefined\\hypersetup",
    "  \\@ifundefined{l_hyp_annot_colorlink_bool}{\\@tempswafalse",
    "    \\DIF@linkcolor@flag{ifHy@colorlinks}\\DIF@linkcolor@flag{ifHy@ocgcolorlinks}%",
    "    \\if@tempswa\\let\\DIF@linkcolor\\DIF@linkcolor@set\\fi}{%",
    "    \\let\\DIF@linkcolor\\DIF@linkcolor@generic}\\fi}",
    '\\makeatother',
    '\\AtBeginDocument{\\hypersetup{allcolors=blue}}',
    '\\AtBeginDocument{\\@ifpackageloaded{hyperref}{\\pdfstringdefDisableCommands{\\def\\DIFadd#1{#1}}}}',
  ].join('\n');
  assert.equal(hasUnsafePreambleConstruct(safeDifftexrPreamble), false);
  assert.equal(
    hasUnsafePreambleConstruct('\\documentclass{article}\n\\makeatletter\\def\\my@helper{OK}\\makeatother\n'),
    false,
  );
  assert.equal(hasUnsafePreambleConstruct('\\documentclass{article}\n\\catcode64=11\\catcode64=12\n'), true);

  for (const unsafe of [
    '\\section{No docclass}',
    '\\documentclass{article}\n\\begin{filecontents*}{refs.bib}\n@book{a,title={T}}\n\\end{filecontents*}',
    '\\documentclass{article}\n\\newwrite\\myout\\openout\\myout=out.txt',
    '\\documentclass{article}\n\\closeout\\myout',
    '\\documentclass{article}\n\\write18{echo hi}',
    '\\documentclass{article}\n\\immediate\\write\\myout{hi}',
    '\\documentclass{article}\n\\IfFileExists{\\jobname.aux}{A}{B}',
    '\\documentclass{article}\n\\InputIfFileExists{\\jobname.aux}{}{}',
    '\\documentclass{article}\n\\newread\\r\\openin\\r=state.aux\\ifeof\\r\\fi\\closein\\r',
    '\\documentclass{article}\n\\readline\\r to \\linebuf',
    '\\documentclass{article}\n\\ExplSyntaxOn\\file_if_exist:nTF{\\jobname.aux}{A}{B}\\ExplSyntaxOff',
    '\\documentclass{article}\n\\file_if_exist:nTF{\\jobname.aux}{A}{B}',
    '\\documentclass{article}\n\\Expl^^53yntaxOn\\f^^69le_if_exist:nTF{\\jobname.aux}{A}{B}\\ExplSyntaxOff',
    '\\documentclass{article}\n\\Exp^^61ndArgs{c}\\@firstofone{pdfinfo}{/Subject(KeepMe)}',
    '\\documentclass{article}\n\\ExplSyntaxOn\\exp_args:Nc \\use:n {pdfinfo} {/Subject(KeepMe)}\\ExplSyntaxOff',
    '\\documentclass{article}\n\\ExpandArgs{c}\\@firstofone{pdfinfo}{/Subject(KeepMe)}',
    '\\documentclass{article}\n\\ProvidesExplPackage{myhelper}{2026-01-01}{1.0}{desc}',
    '\\documentclass{article}\n\\pdffilesize{\\jobname.aux}',
    '\\documentclass{article}\n\\scantokens{\\def\\x{1}}',
    '\\documentclass{article}\n\\ExplSyntaxOn\\ExplSyntaxOff',
    '\\documentclass{article}\n\\csname pdfinfo\\endcsname{/Subject (S)}',
    '\\documentclass{article}\n\\UseName{pdfinfo}{/Subject (S)}',
    '\\documentclass{article}\n\\dump',
    '\\documentclass{article}\n\\endinput',
    '\\DocumentMetadata{}\n\\documentclass{article}',
    '\\documentclass{article}\n\\end{document}',
    '\\documentclass{article}\n\\pdfinfo{/Subject (Meta)}',
    '\\documentclass{article}\n\\pdfcatalog{/PageMode /UseOutlines}',
    '\\documentclass{article}\n\\pdfpageresources{/ExtGState << >>}',
    '\\documentclass{article}\n\\pdftrailerid{}',
    '\\documentclass{article}\n\\pdftrailerid{CustomSeed}',
    '\\documentclass{article}\n\\pdfoutput=0',
    '\\documentclass{article}\n\\makeindex',
    '\\documentclass{article}\n\\special{papersize=8.5in,11in}',
    '\\documentclass{article}\n\\catcode`\\%=12',
    '\\documentclass{article}\n\\catcode37=12',
    '\\documentclass{article}\n\\catcode"25=12',
    "\\documentclass{article}\n\\catcode'45=12",
    '\\documentclass{article}\n\\catcode`\\~=12',
    '\\documentclass{article}\n\\catcode64=0',
    '\\documentclass{article}\n\\catcode64=7',
    '\\documentclass{article}\n\\catcode`\\@=0',
    '\\documentclass{article}\n\\catcode`\\@=7',
    '\\documentclass{article}\n\\catcode`\\@=13',
    '\\documentclass{article}\n\\catcode64=110',
    '\\documentclass{article}\n\\catcode64=\\mycat',
    '\\documentclass{article}\n\\catcode64 11',
    '\\documentclass{article}\n\\divide\\catcode64 12',
    '\\documentclass{article}\n\\let\\cc=\\catcode64=11',
    '\\documentclass{article}\n\\def\\capture#1#2=#3\\relax{\\let\\cc=#1}\\capture\\catcode64=11\\relax',
    '\\documentclass{article}\n\\def\\capture#1@#2=#3\\relax{\\let\\cc=#1}\\capture\\catcode@64=11\\relax',
    '\\documentclass{article}\n\\def\\c#1_{\\let\\p=#1}\\c\\pdftrailerid_\\p{}',
    '\\documentclass{article}\n\\def\\c#10{\\let\\p=#1}\\c\\pdfinfo0\\p{/Subject(KeepMe)}',
    '\\documentclass{article}\n\\def\\c#1@{\\let\\p=#1}\\c\\ExpandArgs@',
    '\\documentclass{article}\n\\special@{papersize=8.5in,11in}',
    '\\documentclass{article}\n\\def\\DIF@linkcolor@flag#1{\\@ifundefined{#1}{}{\\csname #1\\endcsname\\@tempswatrue\\fi}}\n\\iftrue\\DIF@linkcolor@flag{ExplSyntaxOn}',
    '\\documentclass{article}\n\\ExplSyntaxOn',
    '\\documentclass{article}\n\\newsavebox\\mybox\\sbox\\mybox{\\includegraphics{fig.png}}',
    '\\documentclass{article}\n\\savebox{\\mybox}{hi}',
    '\\documentclass{article}\n\\setbox0=\\hbox{hi}',
    '\\documentclass{article}\n\\includegraphics{logo.png}',
    '\\documentclass{article}\n\\pgfdeclareimage{logo}{logo.png}',
    '\\documentclass{article}\n' + 'x'.repeat(MAX_PREAMBLE_BYTES + 1),
  ]) {
    assert.equal(hasUnsafePreambleConstruct(unsafe), true, `Expected unsafe preamble to be rejected: ${unsafe.slice(0, 80)}`);
  }

  // Loaded dependency checks allow normal .sty \endinput and braced \sbox (plus internal \special@ inside .sty), while rejecting unsafe PDF/file/expl3/computed/delimited constructs
  assert.equal(
    isUnsafeLoadedDependencyContent('\\ProvidesPackage{ok}\n\\DeclareRobustCommand\\foo[1]{\\sbox0{#1}}\n\\endinput\n', 'ok.sty'),
    false,
  );
  assert.equal(
    isUnsafeLoadedDependencyContent('\\ProvidesPackage{ok2}\n\\def\\special@helper{1}\n\\endinput\n', 'ok2.sty'),
    false,
  );
  assert.equal(
    isUnsafeLoadedDependencyContent('\\special@{papersize=8.5in,11in}\n', 'defs.tex'),
    true,
  );
  for (const unsafeDep of [
    '\\ProvidesPackage{bad}\n\\pdfinfo{/Title (X)}\n\\endinput\n',
    '\\ProvidesPackage{bad2}\n\\makeindex\n',
    '\\ProvidesPackage{bad3}\n\\special{x}\n',
    '\\ProvidesPackage{bad4}\n\\csname pdfinfo\\endcsname{/T (1)}\n',
    '\\ProvidesPackage{bad5}\n\\IfFileExists{state.aux}{}{}\n',
    '\\ProvidesPackage{bad6}\n\\ExplSyntaxOn\\file_if_exist:nTF{\\jobname.aux}{A}{B}\\ExplSyntaxOff\n',
    '\\ProvidesPackage{bad7}\n\\file_if_exist:nTF{\\jobname.aux}{A}{B}\n',
    '\\ProvidesPackage{bad8}\n\\ExplSyntaxOn\\exp_args:Nc \\use:n {pdfinfo} {/Subject(KeepMe)}\\ExplSyntaxOff\n',
    '\\ProvidesPackage{bad9}\n\\ExpandArgs{c}\\@firstofone{pdfinfo}{/Subject(KeepMe)}\n',
    '\\ProvidesExplPackage{myhelper}{2026-01-01}{1.0}{desc}\n',
    '\\ProvidesPackage{bad10}\n\\pdffilesize{\\jobname.aux}\n',
    '\\ProvidesPackage{bad11}\n\\scantokens{\\def\\x{1}}\n',
    '\\ProvidesPackage{bad12}\n\\Expl^^53yntaxOn\\f^^69le_if_exist:nTF{\\jobname.aux}{A}{B}\\ExplSyntaxOff\n',
    '\\ProvidesPackage{bad13}\n\\Exp^^61ndArgs{c}\\@firstofone{pdfinfo}{/Subject(KeepMe)}\n',
    '\\ProvidesPackage{bad14}\n\\pdftrailerid{}\n',
    '\\ProvidesPackage{bad15}\n\\pdftrailerid{CustomSeed}\n',
    '\\ProvidesPackage{bad16}\n\\pdfoutput=0\n',
    '\\ProvidesPackage{bad17}\n\\catcode64=0\n',
    '\\ProvidesPackage{bad18}\n\\catcode64=7\n',
    '\\ProvidesPackage{bad19}\n\\MakeOther\\#\n',
    '\\def\\capture#1@#2=#3\\relax{\\let\\cc=#1}\\capture\\catcode@64=11\\relax\n',
    '\\def\\c#1_{\\let\\p=#1}\\c\\pdftrailerid_\\p{}\n',
    '\\def\\c#10{\\let\\p=#1}\\c\\pdfinfo0\\p{/Subject(KeepMe)}\n',
    '\\def\\c#1@{\\let\\p=#1}\\c\\ExpandArgs@\n',
  ]) {
    assert.equal(
      isUnsafeLoadedDependencyContent(unsafeDep),
      true,
      `Expected unsafe loaded dep to be rejected: ${unsafeDep.slice(0, 80)}`,
    );
  }

  // Escaped % comment containing \dump or ^^ is ignored
  assert.equal(
    hasUnsafePreambleConstruct('\\documentclass{article}\n% \\dump \\write18{x} ^^53\n\\usepackage{xcolor}\n'),
    false,
  );

  // Linear-time safety check across ~490 KB preambles (no quadratic prefix rescan)
  const bigCatcodePre = `\\documentclass{article}\n${'\\catcode64=11\n'.repeat(35000)}`;
  const tCat0 = performance.now();
  assert.equal(hasUnsafePreambleConstruct(bigCatcodePre), true);
  assert.equal(performance.now() - tCat0 < 500, true, 'expected fast linear rejection for large catcode preamble');

  const bigCleanPre = `\\documentclass{article}\n${'\\def\\foo{bar}\n'.repeat(35000)}`;
  const tClean0 = performance.now();
  assert.equal(hasUnsafePreambleConstruct(bigCleanPre), false);
  assert.equal(performance.now() - tClean0 < 500, true, 'expected fast linear acceptance for large clean preamble');

  // 3. extractPrecompiledPreamblePlan preserves line numbers & skips huge 25 MiB bodies fast
  const fullCrlf = [
    '\\documentclass{mycustomcls}',
    '\\usepackage{pkgA, pkgB}',
    '\\input{macros/pre-macros}',
    '\\begin{document}',
    'Hello.',
    '\\end{document}',
  ].join('\r\n');

  assert.equal(extractPrecompiledPreamblePlan(fullCrlf, 'sub/diff.tex', 'xetex_bibtex8_dvipdfmx'), null);
  assert.equal(extractPrecompiledPreamblePlan('\\section{Frag}\nHi\n', 'diff.tex', 'pdftex_bibtex8'), null);

  const planV1 = extractPrecompiledPreamblePlan(fullCrlf, 'sub/diff.tex', 'pdftex_bibtex8');
  assert.ok(planV1);
  assert.equal(planV1.jobStem, 'diff');
  assert.equal(planV1.prefixNewlines, 3);
  assert.equal(planV1.paddedBody.startsWith('%\n%\n%\n\\begin{document}'), true);
  assert.equal(
    fullCrlf.split(/\r\n|\r|\n/).findIndex((l) => l.startsWith('\\begin{document}')),
    planV1.paddedBody.split(/\r\n|\r|\n/).findIndex((l) => l.startsWith('\\begin{document}')),
  );

  const planDifferentStem = extractPrecompiledPreamblePlan(fullCrlf, 'sub/other.tex', 'pdftex_bibtex8');
  assert.ok(planDifferentStem && planDifferentStem.preambleHash !== planV1.preambleHash);
  const planRootDir = extractPrecompiledPreamblePlan(fullCrlf, 'diff.tex', 'pdftex_bibtex8');
  assert.ok(planRootDir && planRootDir.preambleHash !== planV1.preambleHash);

  // 4. parseFlsRecorder resolves relative/nested INPUTs and rejects unexpected OUTPUTs
  const flsOk = [
    'PWD /home/web_user/project_dir/paper',
    'INPUT /tmp/difftexr_fmt_build/b_1/pre.tex',
    'OUTPUT /tmp/difftexr_fmt_build/b_1/diff.log',
    'INPUT /texlive/texmf-dist/tex/latex/base/article.cls',
    'INPUT ./defs.tex',
    'INPUT ../shared/macros.sty',
    'OUTPUT /tmp/difftexr_fmt_build/b_1/diff.fmt',
    'OUTPUT /tmp/difftexr_fmt_build/b_1/diff.fls',
  ].join('\n');
  const parsedOk = parseFlsRecorder(
    flsOk,
    '/home/web_user/project_dir',
    '/home/web_user/project_dir/paper',
    '/tmp/difftexr_fmt_build/b_1',
    '/tmp/difftexr_fmt_build/b_1/pre.tex',
    'diff',
  );
  assert.equal(parsedOk.ok, true);
  assert.deepEqual(Array.from(parsedOk.projectInputs), ['paper/defs.tex', 'shared/macros.sty']);

  const parsedIdxOut = parseFlsRecorder(
    `${flsOk}\nOUTPUT /tmp/difftexr_fmt_build/b_1/diff.idx\n`,
    '/home/web_user/project_dir',
    '/home/web_user/project_dir/paper',
    '/tmp/difftexr_fmt_build/b_1',
    '/tmp/difftexr_fmt_build/b_1/pre.tex',
    'diff',
  );
  assert.equal(parsedIdxOut.ok, false);
  assert.deepEqual(Array.from(parsedIdxOut.projectInputs), ['paper/defs.tex', 'shared/macros.sty']);

  // 5. extractPreambleWarningLog keeps LaTeX, Font, Package, and Class warnings with file attribution
  const warnLog = [
    '(/tmp/difftexr_fmt_build/b_1/pre.tex',
    'LaTeX2e <2025-11-01>',
    'LaTeX Warning: Unused global option(s):',
    '    [bogusopt].',
    "LaTeX Font Warning: Font shape `OT1/nosuchfont/m/n' undefined",
    "(Font)              using `OT1/cmr/m/n' instead on input line 2.",
    '(./localwarn.sty',
    'Package localwarn Warning: Careful on input line 3.',
    ')',
    ')',
    'Beginning to dump on file /tmp/difftexr_fmt_build/b_1/diff.fmt',
  ].join('\n');
  const extractedWarn = extractPreambleWarningLog(
    warnLog,
    '/tmp/difftexr_fmt_build/b_1/pre.tex',
    'diff.tex',
  );
  assert.equal(extractedWarn.includes('./diff.tex'), true);
  assert.equal(extractedWarn.includes('Unused global option(s)'), true);
  assert.equal(extractedWarn.includes('LaTeX Font Warning:'), true);
  assert.equal(extractedWarn.includes('on input line 2.'), true);
  assert.equal(extractedWarn.includes('./localwarn.sty'), true);
  assert.equal(extractedWarn.includes('Package localwarn Warning: Careful on input line 3.'), true);

  const fontDiags = parseTeXDiagnostics(extractedWarn, {
    mainDir: '',
    knownFiles: new Set(['diff.tex', 'localwarn.sty']),
  });
  assert.equal(
    fontDiags.some(
      (d) =>
        d.severity === 'warning' &&
        d.file === 'diff.tex' &&
        d.line === 2 &&
        d.message.includes('LaTeX Font Warning:'),
    ),
    true,
  );
});

test('busytex-aux-capture accelerator & TexCompiler accelerate wiring', async () => {
  await ensureBusytexHookBuilt();
  const captureScriptPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../public/busytex-aux-capture.js',
  );
  const captureScriptSrc = readFileSync(captureScriptPath, 'utf8');

  class FakeExitStatus extends Error {
    constructor(status) {
      super(`Program terminated with exit(${status})`);
      this.name = 'ExitStatus';
      this.status = status;
    }
  }

  function makeFakeBusytexWorkerEnv(handlerFn) {
    const headerSize = 64;
    const initialHeapSize = 128;
    const vfs = new Map();
    const rootNode = { name: '/', parent: null, mode: 0o040755, mount: null, contents: {} };
    rootNode.parent = rootNode;
    const rootMount = { mountpoint: '/', root: rootNode };
    const projMount = { mountpoint: '/proj', root: null };

    const splitNorm = (raw) => {
      const clean = String(raw || '').replace(/\\/g, '/').replace(/\/+/g, '/');
      if (clean === '/' || !clean) return [];
      const stack = [];
      for (const seg of clean.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
          if (stack.length > 0) stack.pop();
          continue;
        }
        stack.push(seg);
      }
      return stack;
    };

    const makeDirNode = (parent, name, mount) => ({ name, parent, mode: 0o040755, mount, contents: {} });

    const getParentAndName = (p) => {
      const parts = splitNorm(p);
      if (parts.length === 0) return { parent: null, name: '' };
      return { parent: '/' + parts.slice(0, -1).join('/'), name: parts[parts.length - 1] };
    };

    vfs.set('/', { kind: 'dir', node: rootNode });
    let cwd = '/proj';

    const MEMFS = {
      createNode(parent, name, mode) {
        const isDir = (mode & 0o170000) === 0o040000;
        const node = {
          name,
          parent,
          mode,
          mount: parent?.mount || rootMount,
          contents: isDir ? {} : new Uint8Array(0),
        };
        if (parent && parent.contents && typeof parent.contents === 'object') {
          parent.contents[name] = node;
        }
        return node;
      },
      node_ops: {
        rename(oldNode, newDir, newName) {
          if (oldNode.parent && oldNode.parent.contents) {
            delete oldNode.parent.contents[oldNode.name];
          }
          newDir.contents[newName] = oldNode;
          oldNode.name = newName;
          oldNode.parent = newDir;
        },
        unlink(parent, name) {
          delete parent.contents[name];
        },
      },
      ops_table: { dir: { node: null } },
    };
    MEMFS.ops_table.dir.node = {
      rename: MEMFS.node_ops.rename,
      unlink: MEMFS.node_ops.unlink,
    };

    const resolveAbs = (p) => {
      if (!p) return cwd;
      if (p.startsWith('/')) return '/' + splitNorm(p).join('/');
      return '/' + splitNorm(`${cwd}/${p}`).join('/');
    };

    const ensureParentNode = (absPath) => {
      const parts = splitNorm(absPath);
      let curPath = '';
      let parentNode = rootNode;
      for (let i = 0; i < parts.length - 1; i++) {
        curPath += '/' + parts[i];
        let rec = vfs.get(curPath);
        if (!rec) {
          const mount = curPath === '/proj' ? projMount : parentNode.mount;
          const dirNode = makeDirNode(parentNode, parts[i], mount);
          if (curPath === '/proj') projMount.root = dirNode;
          parentNode.contents[parts[i]] = dirNode;
          rec = { kind: 'dir', node: dirNode };
          vfs.set(curPath, rec);
        }
        parentNode = rec.node;
      }
      return { parentPath: curPath || '/', parentNode, leafName: parts[parts.length - 1] };
    };

    const FS = {
      filesystems: { MEMFS },
      analyzePath(p) {
        const abs = resolveAbs(p);
        const rec = vfs.get(abs);
        return { exists: Boolean(rec), object: rec ? rec.node : null };
      },
      mkdir(p) {
        const abs = resolveAbs(p);
        if (vfs.has(abs)) return;
        const { parentNode, leafName } = ensureParentNode(abs);
        const mount = abs === '/proj' ? projMount : parentNode.mount;
        const node = MEMFS.createNode(parentNode, leafName, 0o040755);
        node.mount = mount;
        if (abs === '/proj') projMount.root = node;
        vfs.set(abs, { kind: 'dir', node });
      },
      rmdir(p) {
        const abs = resolveAbs(p);
        const rec = vfs.get(abs);
        if (!rec || rec.kind !== 'dir') throw new Error(`ENOTDIR: ${p}`);
        if (rec.node.parent && rec.node.parent.contents) {
          delete rec.node.parent.contents[rec.node.name];
        }
        vfs.delete(abs);
      },
      mount(_fs, _opts, mp) {
        const abs = resolveAbs(mp);
        const { parentNode, leafName } = ensureParentNode(abs);
        const node = makeDirNode(parentNode, leafName, projMount);
        projMount.root = node;
        parentNode.contents[leafName] = node;
        vfs.set(abs, { kind: 'dir', node });
      },
      unmount(mp) {
        const abs = resolveAbs(mp);
        const prefix = abs + '/';
        for (const k of Array.from(vfs.keys())) {
          if (k === abs || k.startsWith(prefix)) vfs.delete(k);
        }
        const { parentPath, name } = getParentAndName(abs);
        const parentRec = vfs.get(parentPath);
        if (parentRec && parentRec.node.contents) delete parentRec.node.contents[name];
        projMount.root = null;
      },
      chdir(p) {
        cwd = resolveAbs(p);
      },
      readdir(p) {
        const abs = resolveAbs(p);
        const rec = vfs.get(abs);
        if (!rec || rec.kind !== 'dir') throw new Error(`ENOTDIR: ${p}`);
        return Object.keys(rec.node.contents);
      },
      stat(p) {
        const abs = resolveAbs(p);
        const rec = vfs.get(abs);
        if (!rec) throw new Error(`ENOENT: ${p}`);
        return { mode: rec.node.mode, size: rec.kind === 'file' ? rec.data.byteLength : 0 };
      },
      lstat(p) {
        return FS.stat(p);
      },
      isDir: (m) => (m & 0o170000) === 0o040000,
      isLink: () => false,
      isFile: (m) => (m & 0o170000) === 0o100000,
      writeFile(p, data) {
        const abs = resolveAbs(p);
        const { parentPath } = getParentAndName(abs);
        if (parentPath && parentPath !== '/' && !vfs.has(parentPath)) {
          throw new Error(`ENOENT: missing parent dir ${parentPath}`);
        }
        const { parentNode, leafName } = ensureParentNode(abs);
        const bytes =
          typeof data === 'string'
            ? encoder.encode(data)
            : data instanceof Uint8Array
              ? new Uint8Array(data)
              : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const existing = vfs.get(abs);
        if (existing && existing.kind === 'file') {
          existing.data = bytes;
          existing.node.contents = bytes;
          return;
        }
        const node = MEMFS.createNode(parentNode, leafName, 0o100644);
        node.contents = bytes;
        vfs.set(abs, { kind: 'file', node, data: bytes });
      },
      readFile(p, opts) {
        const abs = resolveAbs(p);
        const rec = vfs.get(abs);
        if (!rec || rec.kind !== 'file') throw new Error(`ENOENT: ${p}`);
        if (opts && opts.encoding === 'utf8') {
          return new TextDecoder().decode(rec.data);
        }
        return new Uint8Array(rec.data);
      },
      unlink(p) {
        const abs = resolveAbs(p);
        const rec = vfs.get(abs);
        if (!rec) throw new Error(`ENOENT: ${p}`);
        if (rec.node.parent) MEMFS.node_ops.unlink(rec.node.parent, rec.node.name);
        vfs.delete(abs);
      },
      rename(oldP, newP) {
        const oldAbs = resolveAbs(oldP);
        const newAbs = resolveAbs(newP);
        const rec = vfs.get(oldAbs);
        if (!rec) throw new Error(`ENOENT: ${oldP}`);
        const { parentNode, leafName } = ensureParentNode(newAbs);
        MEMFS.node_ops.rename(rec.node, parentNode, leafName);
        vfs.delete(oldAbs);
        vfs.set(newAbs, rec);
      },
    };

    const PATH = {
      join: (...parts) => '/' + splitNorm(parts.join('/')).join('/'),
      basename: (p) => {
        const norm = String(p).replace(/\\/g, '/');
        const idx = norm.lastIndexOf('/');
        return idx === -1 ? norm : norm.slice(idx + 1);
      },
      dirname: (p) => {
        const norm = String(p).replace(/\\/g, '/');
        const idx = norm.lastIndexOf('/');
        return idx === -1 ? '.' : norm.slice(0, idx) || '/';
      },
    };

    const makeMod = () => {
      const m = {
        FS,
        PATH,
        ENV: {},
        HEAPU8: new Uint8Array(initialHeapSize),
        callMainWithRedirects(cmd) {
          if (m.HEAPU8.byteLength < initialHeapSize + 32) {
            m.HEAPU8 = new Uint8Array(initialHeapSize + 32);
          }
          m.HEAPU8.fill(0xaa);
          return handlerFn({ cmd, FS, PATH, cwd, vfs, mod: m });
        },
      };
      for (let i = 0; i < headerSize; i++) {
        m.HEAPU8[i] = (i * 7 + 3) & 0xff;
      }
      return m;
    };

    let mod = makeMod();
    let origCompileCalls = 0;
    let reloadForcedCount = 0;

    const pipeline = {
      constructor: { VerboseSilent: 'silent', VerboseInfo: 'info', VerboseDebug: 'debug' },
      project_dir: '/proj',
      mem_header_size: headerSize,
      fmt: { pdftex: '/texlive/pdflatex.fmt', xetex: '/texlive/xelatex.fmt' },
      texmflog: '/tmp/texmf.log',
      missfontlog: 'missfont.log',
      verbose_args: { silent: { pdftex: [], xetex: [], bibtex8: [], xdvipdfmx: [], biber: [] } },
      error_messages_fatal: ['Fatal error occurred', '! Undefined control sequence.'],
      error_messages_all: ['Fatal error occurred', '! Undefined control sequence.', 'no output PDF file produced', 'No pages of output.'],
      rerun_patterns: ['Rerun to get', 'rerunfilecheck', 'Label(s) may have changed', 'There were undefined references'],
      max_tex_passes: 3,
      supported_drivers: ['pdftex_bibtex8', 'xetex_bibtex8_dvipdfmx'],
      bibtex_resolver: { resolve: () => false, resolve_backend: () => 'bibtex8' },
      data_package_resolver: { data_packages_js: [], async resolve() { return {}; } },
      env: {},
      Module: Promise.resolve(mod),
      preload: true,
      biber: null,
      print() {},
      remove(fsObj, p) {
        if (fsObj.analyzePath(p).exists) fsObj.unlink(p);
      },
      read_all_text(fsObj, p) {
        return fsObj.analyzePath(p).exists ? fsObj.readFile(p, { encoding: 'utf8' }).trim() : '';
      },
      read_all_bytes(fsObj, p) {
        return fsObj.analyzePath(p).exists ? fsObj.readFile(p, { encoding: 'binary' }) : new Uint8Array();
      },
      mkdir_p(fsObj, pathObj, dirpath, dirs = new Set()) {
        if (!dirpath || dirpath === '/' || dirs.has(dirpath)) return;
        this.mkdir_p(fsObj, pathObj, pathObj.dirname(dirpath), dirs);
        if (!fsObj.analyzePath(dirpath).exists) fsObj.mkdir(dirpath);
        dirs.add(dirpath);
      },
      reload_module_if_needed(force) {
        if (force) {
          reloadForcedCount += 1;
          mod = makeMod();
          this.Module = Promise.resolve(mod);
        }
        return this.Module;
      },
      async compile() {
        origCompileCalls += 1;
        return { pdf: new Uint8Array([0x25, 0x50]), synctex: null, log: 'origCompile', exit_code: 0, logs: [] };
      },
    };

    const posted = [];
    const workerGlobal = {
      pipeline,
      onmessage: async ({ data }) => {
        if (data?.files && pipeline) {
          return await pipeline.compile(
            data.files,
            data.main_tex_path,
            data.bibtex,
            data.biber,
            data.makeindex,
            data.rerun,
            data.verbose,
            data.driver,
            data.data_packages_js || [],
          );
        }
      },
      postMessage: (m) => posted.push(m),
    };
    workerGlobal.self = workerGlobal;
    runInNewContext(captureScriptSrc, workerGlobal);
    return {
      workerGlobal,
      pipeline,
      get mod() { return mod; },
      FS,
      vfs,
      posted,
      get origCompileCalls() { return origCompileCalls; },
      get reloadForcedCount() { return reloadForcedCount; },
    };
  }

  let docBehavior = 'trivial';
  let observedCmds = [];
  let observedFlsDefs = null;
  let userFilesPreserved = false;
  let dumpedFmtSize = 256;
  let iniExtraOutputs = [];
  let iniWarningLog = '';
  let iniIncompleteCond = false;
  let iniPdfStateLine = '__DIFFTEXR_PDFSTATE__:|||0|0|0|0|';
  let loadedDepsSeen = [];
  let bodyErrorAlsoFailsOrig = true;

  const env = makeFakeBusytexWorkerEnv(({ cmd, FS, cwd }) => {
    observedCmds.push(cmd.join(' '));
    const tool = cmd[0];
    if (cmd.includes('-ini')) {
      const outDirArg = cmd.find((a) => a.startsWith('--output-directory='));
      const outDir = outDirArg ? outDirArg.slice('--output-directory='.length) : cwd;
      const jobArg = cmd.find((a) => a.startsWith('--jobname='));
      const job = jobArg ? jobArg.slice('--jobname='.length) : 'pre';
      const preFile = cmd[cmd.length - 1];
      userFilesPreserved =
        !FS.analyzePath(`${cwd}/preamble.tex`).exists ||
        (FS.readFile(`${cwd}/preamble.tex`, { encoding: 'utf8' }) === 'USER_PREAMBLE' &&
          FS.readFile(`${cwd}/diff.fmt`, { encoding: 'utf8' }) === 'USER_FMT');

      if (docBehavior === 'ini-throw-exit') throw new FakeExitStatus(1);
      if (docBehavior === 'ini-throw-trap') throw new WebAssembly.RuntimeError('Aborted(unreachable)');
      if (docBehavior === 'dump-fail') {
        FS.writeFile(`${outDir}/${job}.log`, '! Emergency stop.');
        return { exit_code: 1, stdout: '! Emergency stop.', stderr: '' };
      }

      const flsLines = [`PWD ${cwd}`, `INPUT ${preFile}`, `OUTPUT ${outDir}/${job}.log`];
      if (observedFlsDefs) {
        flsLines.push(`INPUT ${observedFlsDefs}`);
        if (FS.analyzePath(`${cwd}/${observedFlsDefs}`).exists) {
          loadedDepsSeen.push(FS.readFile(`${cwd}/${observedFlsDefs}`, { encoding: 'utf8' }));
        }
      }
      for (const extra of iniExtraOutputs) {
        FS.writeFile(`${outDir}/${extra}`, 'idx');
        flsLines.push(`OUTPUT ${outDir}/${extra}`);
      }
      flsLines.push(`OUTPUT ${outDir}/${job}.fmt`, `OUTPUT ${outDir}/${job}.fls`);

      const logContent = [
        `(${preFile}`,
        iniWarningLog,
        iniPdfStateLine,
        iniIncompleteCond ? '(\\end occurred when \\iftrue on line 2 was incomplete)' : '',
        ')',
        `Beginning to dump on file ${outDir}/${job}.fmt`,
      ].filter(Boolean).join('\n');

      FS.writeFile(`${outDir}/${job}.fmt`, new Uint8Array(dumpedFmtSize).fill(42));
      FS.writeFile(`${outDir}/${job}.log`, logContent);
      FS.writeFile(`${outDir}/${job}.fls`, flsLines.join('\n'));
      return { exit_code: 0, stdout: 'Beginning to dump', stderr: '' };
    }

    if (tool === 'bibtex8') {
      FS.writeFile(`${cwd}/diff.bbl`, '\\begin{thebibliography}{1}\\bibitem{k}Ref\\end{thebibliography}');
      FS.writeFile(`${cwd}/diff.blg`, 'Done');
      return { exit_code: 0, stdout: 'bibtex8 ok', stderr: '' };
    }
    if (tool === 'xdvipdfmx') {
      FS.writeFile(`${cwd}/diff.pdf`, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
      return { exit_code: 0, stdout: '', stderr: '' };
    }

    const fmtIdx = cmd.indexOf('--fmt');
    const usingCustomFmt = fmtIdx !== -1 && cmd[fmtIdx + 1].startsWith(PRECOMPILED_FMT_DIR + '/');
    const texFile = cmd[cmd.length - 1];
    const stem = texFile.replace(/\.tex$/, '');

    if (usingCustomFmt && (docBehavior === 'fmt-corrupt' || docBehavior === 'open-if-orig-ok')) {
      if (docBehavior === 'open-if-orig-ok') {
        FS.writeFile(`${cwd}/${stem}.log`, `(./${texFile}\n! Extra \\fi.\nl.3 \\fi\n`);
        return { exit_code: 1, stdout: '! Extra \\fi.', stderr: '' };
      }
      return { exit_code: 1, stdout: "Fatal format file error; I'm stymied", stderr: '' };
    }
    if (usingCustomFmt && docBehavior === 'fmt-use-trap') {
      throw new WebAssembly.RuntimeError('Aborted(fmt trap)');
    }
    if (docBehavior === 'body-error' && (bodyErrorAlsoFailsOrig || usingCustomFmt)) {
      FS.writeFile(`${cwd}/${stem}.log`, `(./${texFile}\n! Undefined control sequence.\nl.4 \\badcmd\n`);
      return { exit_code: 1, stdout: '! Undefined control sequence.\n', stderr: '' };
    }

    const passCount = observedCmds.filter((c) => c.startsWith('pdflatex ') || c.startsWith('xelatex ')).length;
    if (docBehavior === 'no-aux-created') {
      FS.writeFile(`${cwd}/${stem}.log`, `(./${texFile}\nOutput written on ${stem}.pdf`);
    } else if (docBehavior === 'toc-no-log' || docBehavior === 'abspage-last') {
      FS.writeFile(`${cwd}/${stem}.aux`, '\\relax \n\\gdef \\@abspage@last{1}\n');
      FS.writeFile(`${cwd}/${stem}.log`, `(./${texFile}\nOutput written on ${stem}.pdf`);
    } else if (docBehavior === 'rerunfilecheck-info') {
      FS.writeFile(`${cwd}/${stem}.aux`, '\\relax \n');
      FS.writeFile(
        `${cwd}/${stem}.log`,
        `(./${texFile}\n(/texlive/rerunfilecheck.sty\nPackage: rerunfilecheck 2025-06-21\nPackage rerunfilecheck Info: File \`diff.out' has not changed.\n)\nOutput written on ${stem}.pdf`,
      );
    } else if (docBehavior === 'rerunfilecheck-warn') {
      FS.writeFile(`${cwd}/${stem}.aux`, '\\relax \n');
      FS.writeFile(
        `${cwd}/${stem}.log`,
        passCount <= 2
          ? `(./${texFile}\nPackage rerunfilecheck Warning: File \`diff.out' has changed.\n`
          : `(./${texFile}\nPackage rerunfilecheck Info: File \`diff.out' has not changed.\nOutput written on ${stem}.pdf`,
      );
    } else if (docBehavior === 'unstable-aux') {
      FS.writeFile(`${cwd}/${stem}.aux`, passCount === 1 ? '\\newlabel{a}{{1}{1}}\n' : '\\newlabel{a}{{1}{2}}\n');
      FS.writeFile(`${cwd}/${stem}.log`, passCount === 1 ? `(./${texFile}\nLaTeX Warning: Label(s) may have changed.` : `(./${texFile}\nDone.`);
    } else if (docBehavior === 'overflow-aux') {
      for (let i = 0; i < 135; i++) {
        FS.writeFile(`${cwd}/part_${i}.aux`, `\\relax ${i}\n`);
      }
      FS.writeFile(`${cwd}/${stem}.aux`, '\\relax \n');
      FS.writeFile(`${cwd}/${stem}.log`, `(./${texFile}\nOutput written on ${stem}.pdf`);
    } else {
      FS.writeFile(`${cwd}/${stem}.aux`, '\\relax \n\\gdef \\@abspage@last{1}\n');
      FS.writeFile(`${cwd}/${stem}.log`, `(./${texFile}\nOutput written on ${stem}.pdf`);
    }

    if (tool === 'xelatex') {
      FS.writeFile(`${cwd}/${stem}.xdv`, new Uint8Array([1, 2, 3]));
    } else {
      FS.writeFile(`${cwd}/${stem}.pdf`, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
      FS.writeFile(`${cwd}/${stem}.synctex.gz`, new Uint8Array([0x1f, 0x8b]));
    }
    return { exit_code: 0, stdout: 'ok', stderr: '' };
  });

  // Verify bundled worker hook also exports __difftexrPreambleTools matching direct ES imports
  assert.ok(env.workerGlobal.__difftexrPreambleTools);
  assert.equal(env.workerGlobal.__difftexrPreambleTools.PRECOMPILED_FMT_DIR, PRECOMPILED_FMT_DIR);
  assert.equal(env.workerGlobal.__difftexrPreambleTools.MAX_PREAMBLE_BYTES, MAX_PREAMBLE_BYTES);

  const postPlan = (mainTexPath, driver, { accelerate = true, allowBuildFmt = true } = {}) =>
    env.workerGlobal.onmessage({
      data: {
        difftexr_compile_plan: {
          accelerate,
          allowBuildFmt,
          expectedMainTexPath: mainTexPath,
          expectedDriver: driver,
        },
      },
    });

  // 1. Accelerate opt-out: missing plan or accelerate: false routes to origCompile even with captureAux/hook installed!
  await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\\begin{document}Hi\\end{document}' }],
    'diff.tex',
    false,
    false,
    false,
    true,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(env.origCompileCalls, 1);

  await postPlan('diff.tex', 'pdftex_bibtex8', { accelerate: false });
  await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\\begin{document}Hi\\end{document}' }],
    'diff.tex',
    false,
    false,
    false,
    true,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(env.origCompileCalls, 2);

  // 2. Finalize requires 2 passes when TeX writes .aux state (e.g. \@abspage@last) and stops once stabilized;
  //    Draft (rerun: false) runs 1 pass; no-aux finalize runs 1 pass!
  docBehavior = 'abspage-last';
  observedCmds = [];
  await postPlan('diff.tex', 'pdftex_bibtex8');
  const resAbs = await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    true,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(resAbs.exit_code, 0);
  assert.equal(observedCmds.filter((c) => c.startsWith('pdflatex ')).length, 2);
  assert.equal(env.mod.HEAPU8[0], 3);
  assert.equal(env.mod.HEAPU8[63], (63 * 7 + 3) & 0xff);
  assert.equal(env.mod.HEAPU8[64], 0);
  assert.equal(env.mod.HEAPU8[159], 0);

  // XeLaTeX finalize with .aux created -> 2 xelatex passes + 1 xdvipdfmx
  observedCmds = [];
  await postPlan('diff.tex', 'xetex_bibtex8_dvipdfmx');
  const resXe = await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    true,
    'silent',
    'xetex_bibtex8_dvipdfmx',
  );
  assert.equal(resXe.exit_code, 0);
  assert.deepEqual(observedCmds.map((c) => c.split(' ')[0]), ['xelatex', 'xelatex', 'xdvipdfmx']);

  // Live draft (rerun: false) stays 1 pass!
  observedCmds = [];
  await postPlan('diff.tex', 'pdftex_bibtex8');
  await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\begin{document}\nHi draft\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds.length, 1);

  // No-aux finalize runs 1 pass; rerunfilecheck Info converges in 2 passes while Warning runs 3!
  docBehavior = 'no-aux-created';
  observedCmds = [];
  await postPlan('noaux.tex', 'pdftex_bibtex8', { allowBuildFmt: false });
  await env.pipeline.compile(
    [{ path: 'noaux.tex', contents: '\\documentclass{article}\\begin{document}Plain\\end{document}' }],
    'noaux.tex',
    false,
    false,
    false,
    true,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds.length, 1);

  docBehavior = 'rerunfilecheck-info';
  observedCmds = [];
  await postPlan('diff.tex', 'pdftex_bibtex8');
  await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\begin{document}\nHi info\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    true,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds.length, 2);

  docBehavior = 'rerunfilecheck-warn';
  observedCmds = [];
  await postPlan('diff.tex', 'pdftex_bibtex8');
  await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\begin{document}\nHi warn\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    true,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds.length, 3);

  // Recorder overflow falls back to conservative maxPasses (1 + 3 = 4 passes)!
  docBehavior = 'overflow-aux';
  observedCmds = [];
  await postPlan('diff.tex', 'pdftex_bibtex8');
  await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\begin{document}\nHi overflow\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    true,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds.length, 4);

  // 3. Recorder-tracked computed dependency invalidation + preamble warning preservation!
  docBehavior = 'trivial';
  observedFlsDefs = './defs.tex';
  iniWarningLog = 'LaTeX Warning: Unused global option(s):';
  loadedDepsSeen = [];
  const computedDoc = '\\documentclass[bogusopt]{article}\n\\def\\dep{defs.tex}\\input{\\dep}\n\\begin{document}\nBody\n\\end{document}\n';
  await postPlan('sub/diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  const resComputed1 = await env.pipeline.compile(
    [
      { path: 'sub/diff.tex', contents: computedDoc },
      { path: 'sub/defs.tex', contents: encoder.encode('\\newcommand{\\foo}{OLD}') },
      { path: 'sub/preamble.tex', contents: 'USER_PREAMBLE' },
      { path: 'sub/diff.fmt', contents: 'USER_FMT' },
    ],
    'sub/diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(userFilesPreserved, true);
  assert.equal(resComputed1.exit_code, 0);
  assert.equal(observedCmds[0].includes('-ini'), true);
  assert.equal(observedCmds[1].includes(`--fmt ${PRECOMPILED_FMT_DIR}/`), true);
  assert.equal(resComputed1.log.includes('Unused global option(s)'), true);

  // Same defs bytes + same file set + body edit -> warm cache hit (no -ini rebuild) & warning STILL preserved!
  await postPlan('sub/diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  const resComputedWarm = await env.pipeline.compile(
    [
      { path: 'sub/diff.tex', contents: computedDoc.replace('Body', 'Body2') },
      { path: 'sub/defs.tex', contents: encoder.encode('\\newcommand{\\foo}{OLD}') },
      { path: 'sub/preamble.tex', contents: 'USER_PREAMBLE' },
      { path: 'sub/diff.fmt', contents: 'USER_FMT' },
    ],
    'sub/diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds.length, 1);
  assert.equal(observedCmds[0].includes('-ini'), false);
  assert.equal(resComputedWarm.log.includes('Unused global option(s)'), true);

  // Adding a potential shadowing file in project -> path-set key invalidates cache & rebuilds!
  await postPlan('sub/diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  await env.pipeline.compile(
    [
      { path: 'sub/diff.tex', contents: computedDoc.replace('Body', 'Body2') },
      { path: 'sub/defs.tex', contents: encoder.encode('\\newcommand{\\foo}{OLD}') },
      { path: 'sub/preamble.tex', contents: 'USER_PREAMBLE' },
      { path: 'sub/diff.fmt', contents: 'USER_FMT' },
      { path: 'sub/extra.sty', contents: '\\ProvidesPackage{extra}' },
    ],
    'sub/diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds.length, 2);
  assert.equal(observedCmds[0].includes('-ini'), true);

  // Mutating byte-backed defs.tex -> recorder dependency check invalidates cache & rebuilds with NEW!
  await postPlan('sub/diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  await env.pipeline.compile(
    [
      { path: 'sub/diff.tex', contents: computedDoc.replace('Body', 'Body2') },
      { path: 'sub/defs.tex', contents: encoder.encode('\\newcommand{\\foo}{NEW}') },
      { path: 'sub/preamble.tex', contents: 'USER_PREAMBLE' },
      { path: 'sub/diff.fmt', contents: 'USER_FMT' },
      { path: 'sub/extra.sty', contents: '\\ProvidesPackage{extra}' },
    ],
    'sub/diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds.length, 2);
  assert.equal(observedCmds[0].includes('-ini'), true);
  assert.equal(loadedDepsSeen.at(-1), '\\newcommand{\\foo}{NEW}');
  observedFlsDefs = null;
  iniWarningLog = '';

  // 4. Unexpected .fls OUTPUT (.idx) & incomplete conditional log reject caching AND wipe scratch subdir!
  iniExtraOutputs = ['diff.idx'];
  await postPlan('diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\usepackage{xcolor}\n\\begin{document}\nIdx\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds.length, 2);
  assert.equal(observedCmds[0].includes('-ini'), true);
  assert.equal(observedCmds[1].includes('/texlive/pdflatex.fmt'), true);
  assert.deepEqual(env.FS.readdir('/tmp/difftexr_fmt_build'), []);
  iniExtraOutputs = [];

  iniIncompleteCond = true;
  await postPlan('diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\newcommand{\\incomp}{1}\n\\begin{document}\nCond\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds[1].includes('/texlive/pdflatex.fmt'), true);
  iniIncompleteCond = false;

  // Non-clean engine PDF state marker at -ini dump rejects caching!
  iniPdfStateLine = '__DIFFTEXR_PDFSTATE__:/Rotate 90|||0|0|0|0|';
  await postPlan('diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\newcommand{\\pdfst}{1}\n\\begin{document}\nState\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds[1].includes('/texlive/pdflatex.fmt'), true);
  iniPdfStateLine = '__DIFFTEXR_PDFSTATE__:|||0|0|0|0|';

  // Adding a generated aux file (state.aux) between compiles changes projectPathSetHash -> rebuilds instead of stale hit!
  observedFlsDefs = './defs.tex';
  const auxStateDoc = '\\documentclass{article}\n\\def\\dep{defs.tex}\\input{\\dep}\n\\begin{document}\nAux\n\\end{document}\n';
  await postPlan('diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  await env.pipeline.compile(
    [
      { path: 'diff.tex', contents: auxStateDoc },
      { path: 'defs.tex', contents: '\\newcommand{\\foo}{A}\n' },
    ],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds[0].includes('-ini'), true);
  await postPlan('diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  await env.pipeline.compile(
    [
      { path: 'diff.tex', contents: auxStateDoc },
      { path: 'defs.tex', contents: '\\newcommand{\\foo}{A}\n' },
      { path: 'state.aux', contents: '\\relax\n' },
    ],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds[0].includes('-ini'), true);

  // Content-scoped blacklist: unsafe dependency blocks caching, then fixing that dependency re-enables caching!
  const fixDepDoc = '\\documentclass{article}\n\\input{fixable.tex}\n\\begin{document}\nFixDep\n\\end{document}\n';
  observedFlsDefs = './fixable.tex';
  await postPlan('diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  await env.pipeline.compile(
    [
      { path: 'diff.tex', contents: fixDepDoc },
      { path: 'fixable.tex', contents: '\\pdfinfo{/Subject (Bad)}\n' },
    ],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds[1].includes('/texlive/pdflatex.fmt'), true);

  await postPlan('diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  await env.pipeline.compile(
    [
      { path: 'diff.tex', contents: fixDepDoc },
      { path: 'fixable.tex', contents: '\\newcommand{\\fixedok}{YES}\n' },
    ],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds[0].includes('-ini'), true);
  assert.equal(observedCmds[1].includes(`--fmt ${PRECOMPILED_FMT_DIR}/`), true);
  observedFlsDefs = null;

  // 5. Fallback-on-failure: when .fmt fails on a body error like Extra \fi that original compiles cleanly,
  //    retry from original source, succeed, and blacklist that fmt!
  docBehavior = 'open-if-orig-ok';
  await postPlan('diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  const resOpenIf = await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\newcommand{\\openif}{1}\n\\begin{document}\nHi\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(resOpenIf.exit_code, 0);
  assert.equal(observedCmds.length, 3);
  assert.equal(observedCmds[2].includes('/texlive/pdflatex.fmt'), true);

  // When BOTH .fmt and original fail with normal body error, still return original diagnostics without blacklisting!
  docBehavior = 'body-error';
  bodyErrorAlsoFailsOrig = true;
  await postPlan('diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  const resBodyErr = await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\newcommand{\\bodyerr}{1}\n\\begin{document}\n\\badcmd\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.notEqual(resBodyErr.exit_code, 0);
  assert.equal(observedCmds.length, 3);
  assert.equal(observedCmds[1].includes(`--fmt ${PRECOMPILED_FMT_DIR}/`), true);
  assert.equal(observedCmds[2].includes('/texlive/pdflatex.fmt'), true);

  // Next body-error compile STILL hits cached .fmt (was NOT blacklisted because original failed too)!
  await postPlan('diff.tex', 'pdftex_bibtex8');
  observedCmds = [];
  await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\newcommand{\\bodyerr}{1}\n\\begin{document}\n\\badcmd2\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(observedCmds[0].includes(`--fmt ${PRECOMPILED_FMT_DIR}/`), true);

  // 6. Byte-budget LRU eviction (> 20 MiB) & thrown ExitStatus (heap restored, same Module) vs RuntimeError (fresh Module)!
  docBehavior = 'trivial';
  dumpedFmtSize = 11 * 1024 * 1024;
  for (const tag of ['big1', 'big2']) {
    await postPlan('diff.tex', 'pdftex_bibtex8');
    await env.pipeline.compile(
      [{ path: 'diff.tex', contents: `\\documentclass{article}\n\\newcommand{\\${tag}}{1}\n\\begin{document}\nHi\n\\end{document}\n` }],
      'diff.tex',
      false,
      false,
      false,
      false,
      'silent',
      'pdftex_bibtex8',
    );
  }
  await env.workerGlobal.onmessage({ data: { difftexr_get_fmt_stats: { requestId: 999 } } });
  const byteCapStats = env.posted.at(-1).difftexr_fmt_stats;
  assert.equal(byteCapStats.cacheSize, 1);
  assert.equal(byteCapStats.cacheTotalBytes, 11 * 1024 * 1024);

  // ExitStatus thrown in -ini -> heap restored in finally, same Module reused (reloadForcedCount === 0)
  dumpedFmtSize = 256;
  docBehavior = 'ini-throw-exit';
  await postPlan('diff.tex', 'pdftex_bibtex8');
  const resExitThrow = await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\newcommand{\\exitthrow}{1}\n\\begin{document}\nHi\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(resExitThrow.exit_code, 0);
  assert.equal(env.reloadForcedCount, 0);
  assert.equal(env.mod.HEAPU8[0], 3);
  assert.equal(env.mod.HEAPU8[64], 0);

  // WebAssembly.RuntimeError trap thrown in -ini -> poisoned Module discarded & recreated cleanly!
  docBehavior = 'ini-throw-trap';
  await postPlan('diff.tex', 'pdftex_bibtex8');
  const modBeforeTrap = env.mod;
  const resTrapThrow = await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\newcommand{\\trapthrow}{1}\n\\begin{document}\nHi\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(resTrapThrow.exit_code, 0);
  assert.equal(env.reloadForcedCount, 1);
  assert.notEqual(env.mod, modBeforeTrap);
  assert.equal(env.mod.HEAPU8[0], 3);
  assert.equal(env.mod.HEAPU8[64], 0);

  // WebAssembly.RuntimeError trap during format-backed TeX pass -> reloads fresh Module, retries base fmt, and succeeds!
  docBehavior = 'fmt-use-trap';
  await postPlan('diff.tex', 'pdftex_bibtex8');
  const modBeforeFmtUseTrap = env.mod;
  const resFmtUseTrap = await env.pipeline.compile(
    [{ path: 'diff.tex', contents: '\\documentclass{article}\n\\newcommand{\\fmtusetrap}{1}\n\\begin{document}\nHi\n\\end{document}\n' }],
    'diff.tex',
    false,
    false,
    false,
    false,
    'silent',
    'pdftex_bibtex8',
  );
  assert.equal(resFmtUseTrap.exit_code, 0);
  assert.equal(env.reloadForcedCount, 2);
  assert.notEqual(env.mod, modBeforeFmtUseTrap);
  assert.equal(observedCmds.at(-1).includes('/texlive/pdflatex.fmt'), true);

  // Test Part B: TexCompiler delivers explicit lightweight control plans (rapid requests & worker restart)
  const validPdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  const workerMessages = [];
  let sessionCount = 0;
  const accelCompiler = new TexCompiler({
    createRunnerSession: () => {
      sessionCount += 1;
      return createMockTexSession({
        onMessage: (msg) => workerMessages.push(msg),
        onAuxRead: (req, worker) => {
          queueMicrotask(() => {
            worker.onmessage?.({
              data: { requestId: req.requestId, difftexr_aux_files: [], truncated: false },
            });
          });
        },
        compileFn: async () => ({
          success: true,
          pdf: validPdf,
          log: '',
          exitCode: 0,
          logs: [
            {
              cmd: `pdflatex -synctex=1 --fmt ${PRECOMPILED_FMT_DIR}/v2_0123456789abcdef.fmt diff.tex`,
              log: '',
              stdout: '',
              stderr: '',
              exit_code: 0,
            },
          ],
        }),
      });
    },
  });

  // Rapidly fire two compiles; latest replaces queued, then verify lightweight plan fields (no main-thread hashing!)
  const pSlow = accelCompiler.compile(
    '\\documentclass{article}\n\\begin{document}\nOne\n\\end{document}\n',
    { engine: 'pdflatex', accelerate: true, captureAux: true },
  );
  const pRef = accelCompiler.compile(
    '\\documentclass{article}\n\\begin{document}\nTwo\n\\end{document}\n',
    { engine: 'pdflatex', accelerate: false, captureAux: true },
  );
  const [r1, r2] = await Promise.all([pSlow, pRef]);
  assert.equal(r1.success, true);
  assert.equal(r2.success, true);
  const planMsgs = workerMessages.filter((m) => Object.prototype.hasOwnProperty.call(m, 'difftexr_compile_plan'));
  assert.equal(planMsgs.length, 2);
  assert.equal(planMsgs[0].difftexr_compile_plan.accelerate, true);
  assert.equal('paddedBody' in planMsgs[0].difftexr_compile_plan, false);
  assert.equal(planMsgs[1].difftexr_compile_plan.accelerate, false);

  // Worker restart via cancel() still re-installs hook & posts fresh compile plan!
  accelCompiler.cancel();
  const rAfterCancel = await accelCompiler.compile(
    '\\documentclass{article}\n\\begin{document}\nAfterCancel\n\\end{document}\n',
    { engine: 'xelatex', accelerate: true },
  );
  assert.equal(rAfterCancel.success, true);
  assert.equal(sessionCount, 2);
  const planAfter = workerMessages.filter((m) => Object.prototype.hasOwnProperty.call(m, 'difftexr_compile_plan')).at(-1);
  assert.equal(planAfter.difftexr_compile_plan.expectedDriver, 'xetex_bibtex8_dvipdfmx');
  accelCompiler.dispose();

  // Graceful degradation when worker hook install fails under accelerate: true
  const fallbackWorkerMsgs = [];
  const degradedCompiler = new TexCompiler({
    createRunnerSession: () =>
      createMockTexSession({
        onMessage: (msg) => fallbackWorkerMsgs.push(msg),
        onLoadHook: (_msg, worker) => {
          queueMicrotask(() => {
            worker.onmessage?.({ data: { exception: 'hook load failed' } });
          });
        },
        compileFn: async () => ({
          success: true,
          pdf: validPdf,
          log: '',
          exitCode: 0,
          logs: [{ cmd: 'pdflatex diff.tex', log: '', stdout: '', stderr: '', exit_code: 0 }],
        }),
      }),
  });
  const degradedRes = await degradedCompiler.compile(
    '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n',
    { engine: 'pdflatex', accelerate: true },
  );
  assert.equal(degradedRes.success, true);
  assert.equal(degradedRes.usedPrecompiledPreamble, false);
  assert.equal(fallbackWorkerMsgs.some((m) => Object.prototype.hasOwnProperty.call(m, 'difftexr_compile_plan')), false);
  degradedCompiler.dispose();
});
