import assert from 'node:assert/strict';
import test from 'node:test';
import { validateProjectLimits } from '../../src/lib/archive.ts';
import {
  extractCitedKeys,
  filterAdditionalBibFiles,
  parseBibEntries,
  resolveActiveBibPathsForTree,
  supplementBibFiles,
} from '../../src/lib/bib-merge.ts';
import {
  collectReachableTexSources,
  detectBibBackend,
  formatBiberBasenameCollisionError,
  parseTeXDiagnostics,
  stripTexComments,
} from '../../src/lib/busytex.ts';
import { DEMO_PRESETS } from '../../src/lib/examples.ts';

test('M6: supplementBibFiles merges removed keys ephemerally while keeping new entries authoritative', () => {
  const oldBib = `
@comment{ignored comment with {nested} braces}
@preamble{"ignored preamble"}
@string{AW = "Addison-Wesley"}

@book{knuth1984,
  author = {Donald E. Knuth},
  title = {The {\\TeX}book (Old Edition)},
  publisher = AW,
  year = {1984}
}

@book(lamport1994,
  author = "Leslie Lamport",
  title = {{\\LaTeX}: A Document Preparation System},
  year = {1994}
)
`;
  const newBib = `
@book{KNUTH1984,
  author = {Donald E. Knuth},
  title = {The {\\TeX}book (New Edition)},
  year = {1984}
}

@book{mittelbach2023,
  author = {Frank Mittelbach},
  title = {The {\\LaTeX} Companion},
  year = {2023}
}
`;

  const parsedOld = parseBibEntries(oldBib);
  assert.deepEqual(
    parsedOld.map((e) => e.key),
    ['knuth1984', 'lamport1994'],
  );

  const oldProject = {
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'refs.bib', kind: 'text', text: oldBib },
    ],
  };
  const newProject = {
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'refs.bib', kind: 'text', text: newBib },
    ],
  };

  const overrides = supplementBibFiles(oldProject, newProject);
  assert.equal(overrides.length, 1);
  assert.equal(overrides[0].path, 'refs.bib');
  assert.match(overrides[0].content, /lamport1994/);
  assert.match(overrides[0].content, /New Edition/);
  assert.doesNotMatch(overrides[0].content, /Old Edition/);
  // Must not mutate newProject
  assert.equal(newProject.files[1].text, newBib);

  // Built-in citations-refs preset genuinely removes lamport1994 in newProject
  const citPreset = DEMO_PRESETS.find((p) => p.id === 'citations-refs');
  assert.ok(citPreset);
  const oldPresetBib = citPreset.oldProject.files.find((f) => f.path === 'refs.bib')?.text ?? '';
  const newPresetBib = citPreset.newProject.files.find((f) => f.path === 'refs.bib')?.text ?? '';
  assert.match(oldPresetBib, /lamport1994/);
  assert.doesNotMatch(newPresetBib, /lamport1994/);
  const presetOverrides = supplementBibFiles(citPreset.oldProject, citPreset.newProject);
  assert.equal(presetOverrides.length, 1);
  assert.match(presetOverrides[0].content, /lamport1994/);
});

test('M7/M13: detectBibBackend strips comments & checks active citations; parseTeXDiagnostics resolves spaces and mainDir', () => {
  assert.equal(stripTexComments('100\\% real % comment\n% full comment\nok'), '100\\% real \n\nok');

  // Commented-out \bibliography -> neither bibtex nor biber
  assert.deepEqual(
    detectBibBackend('% \\bibliography{refs}\n\\cite{a}', 'auto'),
    { bibtex: false, biber: false },
  );

  // Active \bibliography but zero citations (e.g. citation-markup off) -> neither
  assert.deepEqual(
    detectBibBackend('\\bibliography{refs}\nNo citations here.', 'auto'),
    { bibtex: false, biber: false },
  );

  // Active \bibliography + \citet -> bibtex8
  assert.deepEqual(
    detectBibBackend('\\citet{knuth1984}\n\\bibliography{refs}', 'auto'),
    { bibtex: true, biber: false },
  );

  // BibLaTeX default -> biber
  assert.deepEqual(
    detectBibBackend('\\usepackage{biblatex}\n\\printbibliography', 'auto'),
    { bibtex: true, biber: true },
  );

  // BibLaTeX explicit bibtex8 -> bibtex8
  assert.deepEqual(
    detectBibBackend('\\usepackage[style=authoryear,backend=bibtex8]{biblatex}\n\\printbibliography', 'auto'),
    { bibtex: true, biber: false },
  );

  // Explicit overrides
  assert.deepEqual(detectBibBackend('\\bibliography{refs}\\cite{a}', 'none'), { bibtex: false, biber: false });
  assert.deepEqual(detectBibBackend('plain text', 'biber'), { bibtex: true, biber: true });

  // Diagnostics with spaces and mainDir (prefers mainDir over root; keeps unknown files null)
  const log = `("./my chapter.tex"\n! Undefined control sequence.\nl.14 \\foo\n)\n"/work/paper/sub dir/sec.tex":22: Missing $ inserted.\n"/texlive/texmf-dist/tex/latex/pkg/foo.sty":9: Package error.\n"./ghost.tex":7: Unknown file error.`;
  const diags = parseTeXDiagnostics(log, {
    mainDir: 'paper',
    knownFiles: new Set(['my chapter.tex', 'paper/my chapter.tex', 'paper/sub dir/sec.tex']),
  });
  assert.equal(diags.length, 4);
  assert.equal(diags[0].file, 'paper/my chapter.tex');
  assert.equal(diags[0].line, 14);
  assert.equal(diags[1].file, 'paper/sub dir/sec.tex');
  assert.equal(diags[1].line, 22);
  assert.equal(diags[2].file, null);
  assert.equal(diags[3].file, null);
});

test('Round 2 M7: detectBibBackend follows reachable \\input/\\include when flatten is off and ignores unreachable files', () => {
  const mainTex = String.raw`
\documentclass{article}
\begin{document}
\input{sections/results}
% \input{sections/commented}
\bibliographystyle{plainnat}
\bibliography{refs}
\end{document}
`;
  const additionalFiles = [
    { path: 'sections/results.tex', content: 'As shown in \\cite{knuth1984}.' },
    { path: 'sections/commented.tex', content: '\\usepackage{biblatex}\\printbibliography' },
    { path: 'unused/other.tex', content: '\\cite{unused}' },
  ];

  // Unflattened main.tex + reachable sections/results.tex -> detects bibtex8 (not biber!)
  assert.deepEqual(
    detectBibBackend(mainTex, 'auto', additionalFiles, 'diff.tex'),
    { bibtex: true, biber: false },
  );

  // Without reachable citation (only unreachable unused/other.tex has \cite) -> false
  const noCiteMain = String.raw`
\documentclass{article}
\begin{document}
\input{sections/plain}
\bibliography{refs}
\end{document}
`;
  assert.deepEqual(
    detectBibBackend(
      noCiteMain,
      'auto',
      [
        { path: 'sections/plain.tex', content: 'No citations here.' },
        { path: 'unused/other.tex', content: '\\cite{unused}' },
      ],
      'diff.tex',
    ),
    { bibtex: false, biber: false },
  );
});

test('Round 2 M6: supplementBibFiles scopes to cited keys, preserves @string deps, ignores \\nocite{*}, and checks per-database', () => {
  assert.deepEqual(
    [...extractCitedKeys('\\cite{knuth1984, lamport1994} \\nocite{*} % \\cite{ignored}')].sort(),
    ['knuth1984', 'lamport1994'],
  );

  const oldBib = `
@string{AW = "Addison-Wesley"}
@string{UNUSED_STR = "Should Not Appear"}

@book{lamport1994,
  author = {Leslie Lamport},
  title = {{\\LaTeX}},
  publisher = AW,
  year = {1994}
}

@book{uncitedOld,
  author = {Nobody},
  title = {Uncited},
  year = {1990}
}
`;
  const newBib = `
@book{knuth1984,
  author = {Donald E. Knuth},
  title = {The {\\TeX}book},
  year = {1984}
}
`;
  const unrelatedBib = `
@book{lamport1994,
  author = {Unrelated DB},
  title = {Other},
  year = {1994}
}
`;

  const oldProject = {
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'refs.bib', kind: 'text', text: oldBib },
    ],
  };
  const newProject = {
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'refs.bib', kind: 'text', text: newBib },
      { path: 'unrelated.bib', kind: 'text', text: unrelatedBib },
    ],
  };

  // With texSources citing lamport1994 + \nocite{*} + \bibliography{refs}:
  // - lamport1994 IS supplemented into refs.bib (NOT suppressed by unrelated.bib!)
  // - @string{AW = ...} IS included BEFORE lamport1994
  // - uncitedOld and UNUSED_STR are NOT included!
  const overrides = supplementBibFiles(oldProject, newProject, [
    '\\cite{lamport1994}\\nocite{*}\\bibliography{refs}',
  ]);
  assert.equal(overrides.length, 1);
  assert.equal(overrides[0].path, 'refs.bib');
  const content = overrides[0].content;
  assert.match(content, /@string\{AW = "Addison-Wesley"\}/);
  assert.match(content, /@book\{lamport1994/);
  assert.ok(
    content.indexOf('@string{AW') < content.indexOf('@book{lamport1994'),
    '@string must appear before the entry referencing it',
  );
  assert.doesNotMatch(content, /uncitedOld/);
  assert.doesNotMatch(content, /UNUSED_STR/);

  // Only \nocite{*} with zero explicit cited keys -> supplements nothing
  assert.deepEqual(supplementBibFiles(oldProject, newProject, ['\\nocite{*}']), []);
});

test('Round 3 M7: collectReachableTexSources avoids fallback on repeated \\input and traverses >200 includes up to 500', () => {
  // Repeated \input{sec} inside paper/main.tex must NOT fall back to root sec.tex on 2nd occurrence
  const repeatedMain = '\\input{sec}\n\\input{sec}\n\\input{main}\n\\bibliography{refs}';
  const files = [
    { path: 'paper/sec.tex', content: 'Inside paper/sec.tex.' },
    { path: 'sec.tex', content: '\\cite{wrongRootFile}' },
    { path: 'main.tex', content: '\\cite{wrongRootMain}' },
  ];
  const reachable = collectReachableTexSources(repeatedMain, files, 'paper/main.tex');
  assert.equal(reachable.length, 2);
  assert.doesNotMatch(reachable.join('\n'), /wrongRootFile|wrongRootMain/);
  assert.deepEqual(
    detectBibBackend(repeatedMain, 'auto', files, 'paper/main.tex'),
    { bibtex: false, biber: false },
  );

  // >200 reachable includes (250 files): citation in #250 must still be reached and detected
  const manyAdditional = [];
  const mainLines = ['\\documentclass{article}\\begin{document}'];
  for (let i = 1; i <= 250; i++) {
    mainLines.push(`\\input{s/f${i}}`);
    manyAdditional.push({
      path: `s/f${i}.tex`,
      content: i === 250 ? 'Final citation \\cite{deep250}.' : `Section ${i}.`,
    });
  }
  mainLines.push('\\bibliography{refs}\\end{document}');
  const bigMain = mainLines.join('\n');
  const bigReachable = collectReachableTexSources(bigMain, manyAdditional, 'diff.tex');
  assert.equal(bigReachable.length, 251);
  assert.deepEqual(
    detectBibBackend(bigMain, 'auto', manyAdditional, 'diff.tex'),
    { bibtex: true, biber: false },
  );
});

test('Round 3 M6: extractCitedKeys supports \\cite*{key}; a.bib -> b.bib move does not duplicate; removed .bib targets TeX-referenced db', () => {
  assert.deepEqual(
    [...extractCitedKeys('\\cite*{star1} \\citet*{star2,star3} \\parencites*{star4}{star5}')].sort(),
    ['star1', 'star2', 'star3', 'star4', 'star5'],
  );

  // Moving key `movedKey` from a.bib to b.bib while both remain active in \bibliography{a,b}
  // must NOT duplicate `movedKey` back into a.bib!
  const moveOld = {
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      {
        path: 'a.bib',
        kind: 'text',
        text: '@book{movedKey, author={A}, title={Moved}, year={2020}}\n',
      },
      {
        path: 'b.bib',
        kind: 'text',
        text: '@book{stayKey, author={B}, title={Stay}, year={2021}}\n',
      },
    ],
  };
  const moveNew = {
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'a.bib', kind: 'text', text: '' },
      {
        path: 'b.bib',
        kind: 'text',
        text: '@book{stayKey, author={B}, title={Stay}, year={2021}}\n@book{movedKey, author={A}, title={Moved Updated}, year={2022}}\n',
      },
    ],
  };
  const moveOverrides = supplementBibFiles(moveOld, moveNew, [
    '\\cite*{movedKey}\\cite{stayKey}\\bibliography{a,b}',
  ]);
  assert.deepEqual(moveOverrides, []);

  // Removed old_only.bib with \bibliography{active}: must target active.bib, NOT unrelated.bib (even if first)
  const removedOld = {
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      {
        path: 'old_only.bib',
        kind: 'text',
        text: '@book{deletedRef, author={Old}, title={Deleted}, year={1998}}\n',
      },
    ],
  };
  const removedNew = {
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'unrelated.bib', kind: 'text', text: '@book{u, author={U}, title={U}, year={2000}}\n' },
      { path: 'active.bib', kind: 'text', text: '@book{k, author={K}, title={K}, year={2023}}\n' },
    ],
  };
  const removedOverrides = supplementBibFiles(removedOld, removedNew, [
    '\\cite*{deletedRef}\\bibliography{active}',
  ]);
  assert.equal(removedOverrides.length, 1);
  assert.equal(removedOverrides[0].path, 'active.bib');
  assert.match(removedOverrides[0].content, /deletedRef/);
});

test('Round 4 M4/M6: case-insensitive file/dir prefix collision and unambiguous per-reference .bib resolution', () => {
  // Case-insensitive file/directory prefix collision (Paper/main.tex + paper)
  assert.throws(
    () =>
      validateProjectLimits([
        { path: 'Paper/main.tex', kind: 'text', text: '\\begin{document}ok\\end{document}' },
        { path: 'paper', kind: 'text', text: 'ancestor conflict' },
      ]),
    /Conflicting file and directory path/i,
  );

  // Duplicate .bib basenames in separate dirs: paper/main.tex cites \bibliography{refs}.
  // archive/refs.bib comes first and contains oldkey, while paper/refs.bib is missing oldkey.
  // Only paper/refs.bib must be active, so oldkey IS supplemented into paper/refs.bib and archive/refs.bib is ignored.
  const oldProj = {
    mainFile: 'paper/main.tex',
    files: [
      { path: 'paper/main.tex', kind: 'text', text: '' },
      {
        path: 'paper/refs.bib',
        kind: 'text',
        text: '@book{oldkey, author={Old}, title={Paper Old}, year={1999}}\n',
      },
    ],
  };
  const newProj = {
    mainFile: 'paper/main.tex',
    files: [
      { path: 'paper/main.tex', kind: 'text', text: '' },
      {
        path: 'archive/refs.bib',
        kind: 'text',
        text: '@book{oldkey, author={Archive}, title={Archive Copy}, year={1999}}\n',
      },
      {
        path: 'paper/refs.bib',
        kind: 'text',
        text: '@book{newkey, author={New}, title={Paper New}, year={2024}}\n',
      },
    ],
  };
  const overrides = supplementBibFiles(oldProj, newProj, [
    '\\cite{oldkey}\\cite{newkey}\\bibliography{refs}',
  ]);
  assert.equal(overrides.length, 1);
  assert.equal(overrides[0].path, 'paper/refs.bib');
  assert.match(overrides[0].content, /Paper Old/);

  // Pass 2 removed-.bib fallback must also target paper/refs.bib, NOT archive/refs.bib
  const removedOldProj = {
    mainFile: 'paper/main.tex',
    files: [
      { path: 'paper/main.tex', kind: 'text', text: '' },
      {
        path: 'paper/legacy.bib',
        kind: 'text',
        text: '@book{legacykey, author={Legacy}, title={Removed DB Entry}, year={1995}}\n',
      },
    ],
  };
  const pass2Overrides = supplementBibFiles(removedOldProj, newProj, [
    '\\cite{legacykey}\\bibliography{refs}',
  ]);
  assert.equal(pass2Overrides.length, 1);
  assert.equal(pass2Overrides[0].path, 'paper/refs.bib');
  assert.match(pass2Overrides[0].content, /Removed DB Entry/);
});

test('Round 5 Biber: resolveActiveBibPathsForTree and filterAdditionalBibFiles isolate active .bib in both orders and warn on active basename collisions', () => {
  const biberTex = '\\usepackage{biblatex}\\addbibresource{refs.bib}\\cite{k}\\printbibliography';
  const tree = {
    mainFile: 'paper/main.tex',
    files: [
      { path: 'paper/main.tex', kind: 'text', text: biberTex },
      { path: 'archive/refs.bib', kind: 'text', text: '@book{k, title={Archive}}\n' },
      { path: 'paper/refs.bib', kind: 'text', text: '@book{k, title={Paper}}\n' },
    ],
  };

  const resolved = resolveActiveBibPathsForTree(tree, biberTex);
  assert.equal(resolved.hasExplicitRefs, true);
  assert.deepEqual([...resolved.activePaths], ['paper/refs.bib']);

  // Both input orders must keep ONLY paper/refs.bib and drop archive/refs.bib
  const paperFirst = [
    { path: 'paper/fig.png', content: new Uint8Array([1, 2]) },
    { path: 'paper/refs.bib', content: '@book{k, title={Paper}}\n' },
    { path: 'archive/refs.bib', content: '@book{k, title={Archive}}\n' },
  ];
  const archiveFirst = [
    { path: 'archive/refs.bib', content: '@book{k, title={Archive}}\n' },
    { path: 'paper/refs.bib', content: '@book{k, title={Paper}}\n' },
    { path: 'paper/fig.png', content: new Uint8Array([1, 2]) },
  ];

  const f1 = filterAdditionalBibFiles(paperFirst, biberTex, 'paper/diff.tex');
  assert.deepEqual(
    f1.additionalFiles.map((f) => f.path),
    ['paper/fig.png', 'paper/refs.bib'],
  );
  assert.deepEqual(f1.basenameCollisions, []);

  const f2 = filterAdditionalBibFiles(archiveFirst, biberTex, 'paper/diff.tex');
  assert.deepEqual(
    f2.additionalFiles.map((f) => f.path),
    ['paper/refs.bib', 'paper/fig.png'],
  );
  assert.deepEqual(f2.basenameCollisions, []);

  // Two genuinely active .bib files sharing a basename -> kept, with collision warning reported
  const dualActiveTex =
    '\\usepackage{biblatex}\\addbibresource{a/refs.bib}\\addbibresource{b/refs.bib}\\cite{k}\\printbibliography';
  const dualFiles = [
    { path: 'a/refs.bib', content: '@book{a, title={A}}\n' },
    { path: 'b/refs.bib', content: '@book{b, title={B}}\n' },
    { path: 'unused/refs.bib', content: '@book{u, title={Unused}}\n' },
  ];
  const fDual = filterAdditionalBibFiles(dualFiles, dualActiveTex, 'diff.tex');
  assert.deepEqual(
    fDual.additionalFiles.map((f) => f.path),
    ['a/refs.bib', 'b/refs.bib'],
  );
  assert.equal(fDual.basenameCollisions.length, 1);
  assert.match(fDual.basenameCollisions[0], /refs\.bib.*a\/refs\.bib.*b\/refs\.bib/);
  assert.equal(formatBiberBasenameCollisionError([]), null);
  const collisionErr = formatBiberBasenameCollisionError(fDual.basenameCollisions);
  assert.ok(collisionErr !== null);
  assert.match(collisionErr, /a\/refs\.bib/);
  assert.match(collisionErr, /b\/refs\.bib/);
  assert.match(collisionErr, /basename/i);
});

test('Round 6 Biber/BibTeX: dynamic or ambiguous bibliography refs fall back safely without dropping .bib files', () => {
  const oldProj = {
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'a.bib', kind: 'text', text: '@book{k1, title={Old A}}\n' },
      { path: 'b.bib', kind: 'text', text: '@book{k2, title={Old B}}\n' },
    ],
  };
  const newProj = {
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'a.bib', kind: 'text', text: '@book{keep, title={Keep A}}\n' },
      { path: 'b.bib', kind: 'text', text: '@book{keep2, title={Keep B}}\n' },
    ],
  };
  const staged = [
    { path: 'a.bib', content: '@book{keep, title={Keep A}}\n' },
    { path: 'b.bib', content: '@book{keep2, title={Keep B}}\n' },
  ];

  for (const dynamicTex of [
    '\\cite{k1}\\cite{k2}\\bibliography{\\mydatabase}',
    '\\cite{k1}\\cite{k2}\\addbibresource{\\jobname.bib}',
    '\\cite{k1}\\cite{k2}\\bibliography\\mybib',
  ]) {
    const resolved = resolveActiveBibPathsForTree(newProj, dynamicTex);
    assert.equal(resolved.hasExplicitRefs, false);

    const filtered = filterAdditionalBibFiles(staged, dynamicTex, 'diff.tex');
    assert.deepEqual(
      filtered.additionalFiles.map((f) => f.path),
      ['a.bib', 'b.bib'],
    );

    const overrides = supplementBibFiles(oldProj, newProj, [dynamicTex]);
    assert.deepEqual(
      overrides.map((o) => o.path).sort(),
      ['a.bib', 'b.bib'],
    );
  }

  // Ambiguous basename-only match (root main.tex with \bibliography{refs}, only a/refs.bib and b/refs.bib exist)
  const ambigTree = {
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'a/refs.bib', kind: 'text', text: '@book{k1, title={A}}\n' },
      { path: 'b/refs.bib', kind: 'text', text: '@book{k2, title={B}}\n' },
    ],
  };
  const ambigResolved = resolveActiveBibPathsForTree(ambigTree, '\\bibliography{refs}');
  assert.equal(ambigResolved.hasExplicitRefs, false);
});

test('Round 7 Biber: case-only sibling .bib files (Refs.bib vs refs.bib) resolve exact matches and catch collisions', () => {
  const siblingTree = {
    mainFile: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'text', text: '' },
      { path: 'Refs.bib', kind: 'text', text: '@book{a, title={Upper}}\n' },
      { path: 'refs.bib', kind: 'text', text: '@book{b, title={Lower}}\n' },
    ],
  };
  const stagedSiblings = [
    { path: 'Refs.bib', content: '@book{a, title={Upper}}\n' },
    { path: 'refs.bib', content: '@book{b, title={Lower}}\n' },
  ];

  // 1. Both explicitly referenced -> both kept in activePaths and caught by basenameCollisions
  const bothTex = '\\addbibresource{Refs.bib}\\addbibresource{refs.bib}\\cite{a,b}';
  const bothRes = resolveActiveBibPathsForTree(siblingTree, bothTex);
  assert.equal(bothRes.hasExplicitRefs, true);
  assert.deepEqual([...bothRes.activePaths].sort(), ['Refs.bib', 'refs.bib']);
  const bothFiltered = filterAdditionalBibFiles(stagedSiblings, bothTex, 'diff.tex');
  assert.deepEqual(
    bothFiltered.additionalFiles.map((f) => f.path),
    ['Refs.bib', 'refs.bib'],
  );
  assert.deepEqual(bothFiltered.basenameCollisions, ['refs.bib (Refs.bib, refs.bib)']);
  const bothErr = formatBiberBasenameCollisionError(bothFiltered.basenameCollisions);
  assert.ok(bothErr !== null);
  assert.match(bothErr, /Refs\.bib.*refs\.bib/);

  // 2. Single exact-case reference -> resolves strictly to Refs.bib with zero collisions
  const oneTex = '\\addbibresource{Refs.bib}\\cite{a}';
  const oneRes = resolveActiveBibPathsForTree(siblingTree, oneTex);
  assert.equal(oneRes.hasExplicitRefs, true);
  assert.deepEqual([...oneRes.activePaths], ['Refs.bib']);
  const oneFiltered = filterAdditionalBibFiles(stagedSiblings, oneTex, 'diff.tex');
  assert.deepEqual(
    oneFiltered.additionalFiles.map((f) => f.path),
    ['Refs.bib'],
  );
  assert.deepEqual(oneFiltered.basenameCollisions, []);

  // 3. Ambiguous case-insensitive reference REFS.bib -> falls back to hasExplicitRefs: false and catches collision
  const ambigCaseTex = '\\addbibresource{REFS.bib}\\cite{a}';
  const ambigCaseRes = resolveActiveBibPathsForTree(siblingTree, ambigCaseTex);
  assert.equal(ambigCaseRes.hasExplicitRefs, false);
  const ambigCaseFiltered = filterAdditionalBibFiles(stagedSiblings, ambigCaseTex, 'diff.tex');
  assert.deepEqual(
    ambigCaseFiltered.additionalFiles.map((f) => f.path),
    ['Refs.bib', 'refs.bib'],
  );
  assert.deepEqual(ambigCaseFiltered.basenameCollisions, ['refs.bib (Refs.bib, refs.bib)']);
});
