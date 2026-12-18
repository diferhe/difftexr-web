import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync } from 'fflate';
import {
  buildCompilationAdditionalFiles,
  buildProjectZipBytes,
  chooseOutputName,
  cloneProjectTree,
  collapseRelativePath,
  collectTexSourcesForBib,
  formatSkippedFilesNotice,
  getMainDir,
  hasPathOrPrefixCollision,
  overlayProjectTextFiles,
  resolveDiagnosticTarget,
  resolvePregeneratedMainBbl,
} from '../../src/lib/project-ops.ts';

function makeDiffResult(overrides = {}) {
  return {
    text: '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n',
    compilableText: '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n',
    isFragment: false,
    usesGraphics: false,
    wrapperHeaderLines: 0,
    lineMap: [1, 2, 3, 4],
    lineMapText: '1\n2\n3\n4\n',
    oldImages: [],
    flattenWarnings: [],
    sourceFiles: ['main.tex'],
    lineMapFileIndices: [0, 0, 0, 0],
    ...overrides,
  };
}

function makeSnapshot({
  oldFiles,
  newFiles,
  oldMain = 'main.tex',
  newMain = 'main.tex',
  outputName = 'diff.tex',
  resultOverrides = {},
}) {
  return {
    revision: 1,
    result: makeDiffResult(resultOverrides),
    oldSnap: { mainFile: oldMain, files: oldFiles },
    newSnap: { mainFile: newMain, files: newFiles },
    mainDir: getMainDir(newMain),
    outputName,
  };
}

test('chooseOutputName avoids diff.tex, diff.aux, and segment/prefix collisions', () => {
  const clean = chooseOutputName({
    mainFile: 'main.tex',
    files: [{ path: 'main.tex', kind: 'text', text: '' }],
  });
  assert.deepEqual(clean, {
    mainDir: '',
    outputName: 'diff.tex',
    mainTexPath: 'diff.tex',
  });

  // Direct diff.tex collision
  const directCollision = chooseOutputName({
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'diff.tex', kind: 'text', text: '' },
    ],
  });
  assert.equal(directCollision.outputName, '__difftexr_diff.tex');

  // Reserved job extension collision (diff.aux) in mainDir
  const auxCollision = chooseOutputName({
    mainFile: 'paper/main.tex',
    files: [
      { path: 'paper/main.tex', kind: 'text', text: '' },
      { path: 'paper/diff.aux', kind: 'text', text: '' },
    ],
  });
  assert.deepEqual(auxCollision, {
    mainDir: 'paper',
    outputName: '__difftexr_diff.tex',
    mainTexPath: 'paper/__difftexr_diff.tex',
  });

  // Directory segment collision anywhere in tree (e.g. figures/diff/plot.png or difftexr-old-images)
  const segCollision = chooseOutputName({
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'figures/diff/plot.png', kind: 'binary', bytes: new Uint8Array([1]) },
    ],
  });
  assert.equal(segCollision.outputName, '__difftexr_diff.tex');

  // Prefix/segment collision with diff.tex and __difftexr_diff.tex -> __difftexr_diff_2.tex
  const chained = chooseOutputName({
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'DIFF.AUX', kind: 'text', text: '' },
      { path: '__difftexr_diff.synctex.gz', kind: 'binary', bytes: new Uint8Array([2]) },
    ],
  });
  assert.equal(chained.outputName, '__difftexr_diff_2.tex');

  // Conflicting path segment for difftexr-old-images inside main file / tree
  const oldImgSeg = chooseOutputName({
    mainFile: 'difftexr-old-images/main.tex',
    files: [{ path: 'difftexr-old-images/main.tex', kind: 'text', text: '' }],
  });
  assert.equal(oldImgSeg.mainDir, 'difftexr-old-images');
  assert.equal(oldImgSeg.outputName, 'diff.tex');

  assert.equal(hasPathOrPrefixCollision(['a/diff'], 'a/diff/file.tex'), true);
  assert.equal(hasPathOrPrefixCollision(['a/diff.tex'], 'a/diff'), false);
});

test('resolvePregeneratedMainBbl handles auto, none, and .bib presence', () => {
  const noBibSnap = makeSnapshot({
    oldFiles: [{ path: 'sub/paper.tex', kind: 'text', text: '' }],
    newFiles: [
      { path: 'sub/paper.tex', kind: 'text', text: '' },
      { path: 'sub/paper.bbl', kind: 'text', text: '\\begin{thebibliography}{1}\\end{thebibliography}' },
    ],
    oldMain: 'sub/paper.tex',
    newMain: 'sub/paper.tex',
    outputName: 'diff.tex',
  });

  // auto -> none when no .bib exists
  const autoNoBib = resolvePregeneratedMainBbl(noBibSnap, 'auto');
  assert.deepEqual(autoNoBib, {
    outputBblPath: 'sub/diff.bbl',
    content: '\\begin{thebibliography}{1}\\end{thebibliography}',
    effectiveBibBackend: 'none',
  });

  // explicit backend preserved when no .bib exists
  const bibtexNoBib = resolvePregeneratedMainBbl(noBibSnap, 'bibtex8');
  assert.equal(bibtexNoBib?.effectiveBibBackend, 'bibtex8');

  // When a .bib exists, pre-generated .bbl is ignored unless backend is 'none'
  const withBibSnap = makeSnapshot({
    oldFiles: [{ path: 'sub/paper.tex', kind: 'text', text: '' }],
    newFiles: [
      ...noBibSnap.newSnap.files,
      { path: 'sub/refs.bib', kind: 'text', text: '@article{a, title={A}}' },
    ],
    oldMain: 'sub/paper.tex',
    newMain: 'sub/paper.tex',
    outputName: '__difftexr_diff.tex',
  });

  assert.equal(resolvePregeneratedMainBbl(withBibSnap, 'auto'), null);
  assert.equal(resolvePregeneratedMainBbl(withBibSnap, 'bibtex8'), null);
  assert.equal(resolvePregeneratedMainBbl(withBibSnap, 'biber'), null);

  const forcedNone = resolvePregeneratedMainBbl(withBibSnap, 'none');
  assert.deepEqual(forcedNone, {
    outputBblPath: 'sub/__difftexr_diff.bbl',
    content: '\\begin{thebibliography}{1}\\end{thebibliography}',
    effectiveBibBackend: 'none',
  });
});

test('collapseRelativePath normalizes BusyTeX virtual roots and relative segments', () => {
  assert.equal(collapseRelativePath('chapters', 'intro.tex'), 'chapters/intro.tex');
  assert.equal(collapseRelativePath('chapters', './sub/../intro.tex'), 'chapters/intro.tex');
  assert.equal(
    collapseRelativePath('chapters', '"/home/web_user/project_dir/shared/macros.tex"'),
    'shared/macros.tex',
  );
  assert.equal(collapseRelativePath('chapters', '/work/sub\\fig.tex'), 'sub/fig.tex');
  assert.equal(collapseRelativePath('', '../escape.tex'), null);
  assert.equal(collapseRelativePath('chapters', '../../escape.tex'), null);
  assert.equal(collapseRelativePath('', '/etc/passwd'), null);
  assert.equal(collapseRelativePath('', '   '), null);
});

test('overlayProjectTextFiles updates existing or appends missing file immutably', () => {
  const base = [
    { path: 'main.tex', kind: 'text', text: 'old' },
    { path: 'fig.png', kind: 'binary', bytes: new Uint8Array([9, 8]) },
  ];

  const replaced = overlayProjectTextFiles(base, 'main.tex', 'new');
  assert.equal(replaced.length, 2);
  assert.equal(replaced[0].text, 'new');
  assert.equal(base[0].text, 'old');

  const appended = overlayProjectTextFiles(base, 'diff.tex', 'diff body');
  assert.equal(appended.length, 3);
  assert.deepEqual(appended[2], { path: 'diff.tex', kind: 'text', text: 'diff body' });
  assert.equal(base.length, 2);
});

test('buildCompilationAdditionalFiles filters inactive bibs, supplements removed entries, and places oldImages', () => {
  const oldImgBytes = new Uint8Array([1, 2, 3]);
  const mainTex = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\cite{kept,removed}',
    '\\bibliography{refs}',
    '\\end{document}',
  ].join('\n');

  const snap = makeSnapshot({
    oldMain: 'doc/main.tex',
    newMain: 'doc/main.tex',
    outputName: 'diff.tex',
    oldFiles: [
      { path: 'doc/main.tex', kind: 'text', text: mainTex },
      {
        path: 'doc/refs.bib',
        kind: 'text',
        text: '@article{kept, title={Old}}\n@article{removed, title={Removed}}\n',
      },
    ],
    newFiles: [
      { path: 'doc/main.tex', kind: 'text', text: mainTex },
      { path: 'doc/refs.bib', kind: 'text', text: '@article{kept, title={New}}\n' },
      { path: 'doc/unused.bib', kind: 'text', text: '@article{unused, title={Unused}}\n' },
    ],
    resultOverrides: {
      compilableText: mainTex,
      oldImages: [{ path: 'difftexr-old-images/fig1.png', bytes: oldImgBytes }],
    },
  });

  const { additionalFiles, effectiveBibBackend } = buildCompilationAdditionalFiles(snap, 'auto');
  assert.equal(effectiveBibBackend, 'auto');

  const paths = additionalFiles.map((f) => f.path);
  assert.ok(paths.includes('doc/main.tex'));
  assert.ok(paths.includes('doc/refs.bib'));
  assert.ok(!paths.includes('doc/unused.bib'));
  assert.ok(paths.includes('doc/difftexr-old-images/fig1.png'));

  const refs = additionalFiles.find((f) => f.path === 'doc/refs.bib');
  assert.equal(typeof refs?.content, 'string');
  assert.match(String(refs?.content), /kept/);
  assert.match(String(refs?.content), /removed/);
  assert.match(String(refs?.content), /New/);

  // Also test no-.bib pregenerated .bbl downgrade in buildCompilationAdditionalFiles
  const preBblSnap = makeSnapshot({
    oldFiles: [{ path: 'main.tex', kind: 'text', text: '\\documentclass{article}' }],
    newFiles: [
      { path: 'main.tex', kind: 'text', text: '\\documentclass{article}' },
      { path: 'main.bbl', kind: 'text', text: 'bbl-body' },
    ],
  });
  const preRes = buildCompilationAdditionalFiles(preBblSnap, 'auto');
  assert.equal(preRes.effectiveBibBackend, 'none');
  assert.ok(preRes.additionalFiles.some((f) => f.path === 'diff.bbl' && f.content === 'bbl-body'));
});

test('resolveDiagnosticTarget distinguishes diff source, editable project files, and non-editable targets', () => {
  const opts = {
    mainFile: 'chapters/main.tex',
    outputName: '__difftexr_diff.tex',
    files: [
      { path: 'chapters/main.tex', kind: 'text', text: '' },
      { path: 'chapters/intro.tex', kind: 'text', text: '' },
      { path: 'chapters/plot.png', kind: 'binary', bytes: new Uint8Array([1]) },
    ],
  };

  assert.deepEqual(
    resolveDiagnosticTarget('/home/web_user/project_dir/chapters/__difftexr_diff.tex', 42, opts),
    {
      kind: 'diff-source',
      line: 42,
      label: 'chapters/__difftexr_diff.tex:42',
    },
  );

  assert.deepEqual(resolveDiagnosticTarget('./chapters/intro.tex', 7, opts), {
    kind: 'project-file',
    path: 'chapters/intro.tex',
    line: 7,
    label: 'chapters/intro.tex:7',
  });

  assert.equal(resolveDiagnosticTarget('chapters/plot.png', 1, opts), null);
  assert.equal(resolveDiagnosticTarget('/usr/share/texmf/tex/latex/base/article.cls', 10, opts), null);
  assert.equal(resolveDiagnosticTarget(null, 5, opts), null);
  assert.equal(resolveDiagnosticTarget('chapters/main.tex', 0, opts), null);
});

test('cloneProjectTree, collectTexSourcesForBib, formatSkippedFilesNotice, and buildProjectZipBytes work cleanly', () => {
  const bytes = new Uint8Array([10, 20, 30]);
  const tree = {
    mainFile: 'sub/main.tex',
    sourceLabel: 'demo',
    files: [
      { path: 'sub/main.tex', kind: 'text', text: '\\input{sec1}\n\\cite{a}' },
      { path: 'sub/sec1.tex', kind: 'text', text: 'Section text' },
      { path: 'sub/fig.png', kind: 'binary', bytes },
    ],
  };
  const cloned = cloneProjectTree(tree);
  assert.equal(cloned.mainFile, tree.mainFile);
  assert.equal(cloned.sourceLabel, tree.sourceLabel);
  assert.equal(cloned.files.length, 3);
  assert.notEqual(cloned.files, tree.files);
  assert.notEqual(cloned.files[0], tree.files[0]);
  assert.equal(cloned.files[0].text, tree.files[0].text);
  assert.equal(cloned.files[2].bytes, bytes);

  assert.equal(
    formatSkippedFilesNotice(['a.aux', 'b.log', 'c.out', 'd.toc']),
    'Skipped 4 ignored files: a.aux, b.log, c.out (+1 more)',
  );
  assert.equal(formatSkippedFilesNotice(['a.aux']), 'Skipped 1 ignored file: a.aux');
  assert.equal(formatSkippedFilesNotice([]), null);

  const snap = makeSnapshot({
    oldMain: 'sub/main.tex',
    newMain: 'sub/main.tex',
    oldFiles: tree.files,
    newFiles: tree.files,
    outputName: 'diff.tex',
    resultOverrides: {
      compilableText: '\\input{sec1}\nDIFF',
      oldImages: [{ path: 'difftexr-old-images/old.png', bytes: new Uint8Array([7]) }],
    },
  });

  const texSources = collectTexSourcesForBib(snap);
  assert.ok(texSources.some((s) => s.includes('Section text')));
  assert.ok(texSources.some((s) => s.includes('DIFF')));

  const zipBytes = buildProjectZipBytes(snap, 'auto');
  const entries = unzipSync(zipBytes);
  assert.ok('sub/diff.tex' in entries);
  assert.ok('sub/main.tex' in entries);
  assert.ok('sub/sec1.tex' in entries);
  assert.ok('sub/fig.png' in entries);
  assert.ok('sub/difftexr-old-images/old.png' in entries);
});
