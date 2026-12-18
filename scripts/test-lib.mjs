import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { gzipSync, zipSync, zlibSync } from 'fflate';
import {
  MAX_ARCHIVE_FILES,
  MAX_COMPRESSED_BYTES,
  MAX_EXPANDED_BYTES,
  PROJECT_LIMITS,
  createProjectFileFromBytes,
  normalizeProjectPath,
  parsePaxHeaders,
  parseTar,
  unpackArchiveBytes,
  validateProjectLimits,
} from '../src/lib/archive.ts';
import {
  extractCitedKeys,
  filterAdditionalBibFiles,
  parseBibEntries,
  resolveActiveBibPathsForTree,
  supplementBibFiles,
} from '../src/lib/bib-merge.ts';
import {
  TexCompiler,
  PRECOMPILED_FMT_DIR,
  collectReachableTexSources,
  decodeSyncTexPayload,
  detectBibBackend,
  formatBiberBasenameCollisionError,
  parseTeXDiagnostics,
  stripTexComments,
} from '../src/lib/busytex.ts';
import {
  extractPdfPageMediaBoxes,
  extractPdfPageMediaBoxesDetailed,
} from '../src/lib/pdf-boxes.ts';
import {
  LIVE_DIFF_DEBOUNCE_MS,
  LIVE_DRAFT_COMPILE_DEBOUNCE_MS,
  LIVE_SHARPEN_IDLE_MS,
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
} from '../src/lib/live-preview.ts';
import {
  forwardSync,
  forwardSyncLineRange,
  getFileLinesOnPage,
  getSyncTexLinePages,
  getSyncTexLineRectsOnPage,
  inverseSync,
  normalizeSyncTexInputPath,
  parseSyncTex,
  syncTexRectToViewportRect,
  viewportPointToSyncTexPoint,
} from '../src/lib/synctex.ts';
import {
  analyzeDisplayMathBlock,
  buildPdfMathTokens,
  buildPdfTextWords,
  collectDisplayMathBodyLines,
  collectDisplayMathLogicalRows,
  displayBlockCanHaveTags,
  extractDeclaredLengthMacros,
  extractProjectDeclaredLengthInfo,
  extractProjectDeclaredLengthMacros,
  filterDecorativePdfSpans,
  findEnclosingDisplayMathBlock,
  isNonBodyDisplayLine,
  isPureMathDelimiterLine,
  normalizeMatchKey,
  refineForwardSyncTarget,
  refineInverseSyncTarget,
  resolveDisplayMathRowOrdinal,
  tokenizeLatexLine,
} from '../src/lib/synctex-text.ts';
import { DEMO_PRESETS } from '../src/lib/examples.ts';
import {
  createPageTextExtractor,
  extractPageTextData,
  readCancellableTextContent,
  resolvePdfPageFontNames,
} from '../src/lib/pdf-text.ts';
import { AbortException, Util, getDocument } from '../node_modules/pdfjs-dist/legacy/build/pdf.mjs';

const encoder = new TextEncoder();

function writeAscii(buf, offset, str, maxLen) {
  const bytes = encoder.encode(str);
  const len = Math.min(bytes.length, maxLen);
  buf.set(bytes.subarray(0, len), offset);
}

function finalizeTarHeader(header, { signedChecksum = false } = {}) {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) {
    const b = header[i];
    sum += signedChecksum && b >= 128 ? b - 256 : b;
  }
  const oct = sum.toString(8).padStart(6, '0') + '\0 ';
  writeAscii(header, 148, oct, 8);
  return header;
}

function makeTarHeader({
  name = '',
  sizeOctal,
  size = 0,
  typeFlag = '0',
  magic = 'ustar\0',
  version = '00',
  prefix = '',
  rawPrefixBytes = null,
  rawSizeBytes = null,
  signedChecksum = false,
  corruptChecksum = false,
}) {
  const header = new Uint8Array(512);
  writeAscii(header, 0, name, 100);
  writeAscii(header, 100, '0000644\0', 8);
  writeAscii(header, 108, '0000000\0', 8);
  writeAscii(header, 116, '0000000\0', 8);
  if (rawSizeBytes) {
    header.set(rawSizeBytes, 124);
  } else {
    const sizeStr = sizeOctal ?? size.toString(8).padStart(11, '0') + '\0';
    writeAscii(header, 124, sizeStr, 12);
  }
  writeAscii(header, 136, '00000000000\0', 12);
  header[156] = typeFlag.charCodeAt(0);
  writeAscii(header, 257, magic, 6);
  writeAscii(header, 263, version, 2);
  if (rawPrefixBytes) {
    header.set(rawPrefixBytes, 345);
  } else if (prefix) {
    writeAscii(header, 345, prefix, 155);
  }

  finalizeTarHeader(header, { signedChecksum });
  if (corruptChecksum) {
    header[150] = header[150] === 0x30 ? 0x31 : 0x30;
  }
  return header;
}

function makePaxRecord(key, value) {
  const body = encoder.encode(` ${key}=${value}\n`);
  let len = body.length + 1;
  while (true) {
    const prefix = encoder.encode(String(len));
    const total = prefix.length + body.length;
    if (total === len) {
      const out = new Uint8Array(total);
      out.set(prefix, 0);
      out.set(body, prefix.length);
      return out;
    }
    len = total;
  }
}

function concatBytes(chunks) {
  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

function padBlock(bytes) {
  const rem = bytes.byteLength % 512;
  if (rem === 0) return bytes;
  const padded = new Uint8Array(bytes.byteLength + (512 - rem));
  padded.set(bytes, 0);
  return padded;
}

function makeTarArchive(blocks, { trailingZeros = 1024 } = {}) {
  const parts = [...blocks];
  if (trailingZeros > 0) {
    parts.push(new Uint8Array(trailingZeros));
  }
  return concatBytes(parts);
}

test('H1: TAR rejects invalid checksums and accepts valid unsigned & signed checksums', () => {
  const body = encoder.encode('\\documentclass{article}\\begin{document}ok\\end{document}\n');

  // Bad checksum -> rejected
  const badHeader = makeTarHeader({ name: 'main.tex', size: body.length, corruptChecksum: true });
  const badTar = makeTarArchive([badHeader, padBlock(body)]);
  assert.throws(() => parseTar(badTar), /checksum/i);

  // Valid signed checksum with high bytes in filename -> accepted
  const signedHeader = makeTarHeader({
    name: 'résumé.tex',
    size: body.length,
    signedChecksum: true,
  });
  const signedTar = makeTarArchive([signedHeader, padBlock(body)]);
  const entries = parseTar(signedTar);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].path, 'résumé.tex');
});

test('H1/M2: TAR rejects negative sizes, non-octal sizes, and partial trailing blocks', () => {
  // Negative ASCII octal size (-512 = -1000 octal) with valid checksum -> must throw immediately
  const negAsciiHeader = makeTarHeader({ name: 'main.tex', sizeOctal: '-0000001000\0' });
  const negAsciiTar = makeTarArchive([negAsciiHeader]);
  assert.throws(() => parseTar(negAsciiTar), /octal|negative|invalid/i);

  // Negative GNU base-256 size (0xff...) with valid checksum -> must throw immediately
  const negBase256 = new Uint8Array(12).fill(0xff);
  const negBinHeader = makeTarHeader({ name: 'main.tex', rawSizeBytes: negBase256 });
  const negBinTar = makeTarArchive([negBinHeader]);
  assert.throws(() => parseTar(negBinTar), /negative/i);

  // Invalid octal digits ('8' / '9') -> must NOT silently become 0
  const badOctalHeader = makeTarHeader({ name: 'main.tex', sizeOctal: '00000000089\0' });
  const badOctalTar = makeTarArchive([badOctalHeader]);
  assert.throws(() => parseTar(badOctalTar), /octal/i);

  // Partial trailing non-zero block (< 512 bytes) -> must throw
  const body = encoder.encode('hello');
  const okHeader = makeTarHeader({ name: 'main.tex', size: body.length });
  const partialTail = new Uint8Array(100);
  partialTail[0] = 0x41;
  const truncatedTar = concatBytes([okHeader, padBlock(body), partialTail]);
  assert.throws(() => parseTar(truncatedTar), /partial trailing/i);
});

test('M1/M2: TAR PAX parses Unicode filenames with trailing mtime, PAX size override, global PAX, and GNU vs POSIX prefix', () => {
  const texBody = encoder.encode(
    '\\documentclass{article}\\begin{document}Bonjour\\end{document}\n',
  );
  const paxPayload = concatBytes([
    makePaxRecord('path', 'résumé.tex'),
    makePaxRecord('mtime', '1700000000.123456'),
    makePaxRecord('size', String(texBody.length)),
  ]);

  const parsedPax = parsePaxHeaders(paxPayload);
  assert.equal(parsedPax.path, 'résumé.tex');
  assert.equal(parsedPax.mtime, '1700000000.123456');
  assert.equal(parsedPax.size, String(texBody.length));

  // Build PAX .tar.gz where the regular header size is 0 (overridden by PAX size)
  const paxHeader = makeTarHeader({ name: 'PaxHeader/resume', size: paxPayload.length, typeFlag: 'x' });
  const fileHeader = makeTarHeader({ name: 'fallback.tex', size: 0, typeFlag: '0' });
  const tarBytes = makeTarArchive([paxHeader, padBlock(paxPayload), fileHeader, padBlock(texBody)]);
  const tgzBytes = gzipSync(tarBytes);

  const report = unpackArchiveBytes(tgzBytes, 'unicode-pax.tar.gz');
  assert.equal(report.tree.mainFile, 'résumé.tex');
  assert.equal(report.tree.files.length, 1);
  assert.equal(report.tree.files[0].path, 'résumé.tex');
  assert.match(report.tree.files[0].text ?? '', /Bonjour/);

  // GNU tar header ("ustar ") must NOT treat offset 345 as POSIX prefix
  const gnuHeader = makeTarHeader({
    name: 'main.tex',
    size: texBody.length,
    magic: 'ustar ',
    version: ' \0',
    prefix: 'garbage-atime',
  });
  const gnuEntries = parseTar(makeTarArchive([gnuHeader, padBlock(texBody)]));
  assert.equal(gnuEntries[0].path, 'main.tex');

  // POSIX ustar header ("ustar\0") MUST combine prefix + name
  const ustarHeader = makeTarHeader({
    name: 'main.tex',
    size: texBody.length,
    magic: 'ustar\0',
    version: '00',
    prefix: 'paper',
  });
  const ustarEntries = parseTar(makeTarArchive([ustarHeader, padBlock(texBody)]));
  assert.equal(ustarEntries[0].path, 'paper/main.tex');

  // Global PAX header ('g') path is reachable when no per-entry 'x' overrides it
  const gPaxPayload = makePaxRecord('path', 'global-doc.tex');
  const gPaxHeader = makeTarHeader({ name: 'pax_global_header', size: gPaxPayload.length, typeFlag: 'g' });
  const gFileHeader = makeTarHeader({ name: 'ignored.tex', size: texBody.length, typeFlag: '0' });
  const gEntries = parseTar(makeTarArchive([gPaxHeader, padBlock(gPaxPayload), gFileHeader, padBlock(texBody)]));
  assert.equal(gEntries[0].path, 'global-doc.tex');
});

test('M3: Canonical path validation rejects absolute paths, drive prefixes, control chars, duplicates, and file/dir collisions', () => {
  assert.equal(normalizeProjectPath('./sections/intro.tex'), 'sections/intro.tex');
  assert.throws(() => normalizeProjectPath('/main.tex'), /Absolute path/i);
  assert.throws(() => normalizeProjectPath('\\main.tex'), /Absolute path/i);
  assert.throws(() => normalizeProjectPath('C:\\paper\\main.tex'), /Drive-qualified/i);
  assert.throws(() => normalizeProjectPath('C:/paper/main.tex'), /Drive-qualified/i);
  assert.throws(() => normalizeProjectPath('../escape.tex'), /parent traversal/i);
  assert.throws(() => normalizeProjectPath('bad\nname.tex'), /control characters/i);
  assert.throws(() => normalizeProjectPath('bad\x00name.tex'), /control characters/i);

  // ZIP containing main.tex and /main.tex -> throws instead of silently overwriting
  const absZip = zipSync({
    'main.tex': encoder.encode('\\begin{document}a\\end{document}'),
    '/main.tex': encoder.encode('\\begin{document}b\\end{document}'),
  });
  assert.throws(() => unpackArchiveBytes(absZip, 'abs.zip'), /Absolute path/i);

  // ZIP containing main.tex and ./main.tex -> throws duplicate path error
  const dupZip = zipSync({
    'main.tex': encoder.encode('\\begin{document}a\\end{document}'),
    './main.tex': encoder.encode('\\begin{document}b\\end{document}'),
  });
  assert.throws(() => unpackArchiveBytes(dupZip, 'dup.zip'), /Duplicate file path/i);

  // ZIP containing file/dir prefix collision (foo vs foo/bar.tex)
  const collideZip = zipSync({
    'main.tex': encoder.encode('\\begin{document}ok\\end{document}'),
    foo: encoder.encode('conflict'),
    'foo/bar.tex': encoder.encode('sub'),
  });
  assert.throws(() => unpackArchiveBytes(collideZip, 'collide.zip'), /Conflicting file and directory/i);

  // Ignored junk reported in skippedFiles
  const junkZip = zipSync({
    'main.tex': encoder.encode('\\begin{document}ok\\end{document}'),
    '__MACOSX/._main.tex': encoder.encode('junk'),
    'main.aux': encoder.encode('aux'),
  });
  const junkReport = unpackArchiveBytes(junkZip, 'junk.zip');
  assert.equal(junkReport.tree.files.length, 1);
  assert.deepEqual(junkReport.skippedFiles.sort(), ['__MACOSX/._main.tex', 'main.aux']);
});

test('M4: Strict UTF-8 & NUL byte validation rejects invalid .tex/.bib files', () => {
  // Invalid UTF-8 (Latin-1 é = 0xe9) in .tex -> throws naming the file
  const latin1Tex = new Uint8Array([0x72, 0xe9, 0x73, 0x75, 0x6d, 0xe9]);
  assert.throws(
    () => createProjectFileFromBytes('main.tex', latin1Tex),
    /main\.tex.*not valid UTF-8/i,
  );

  // Embedded NUL byte in .bib -> throws naming the file
  const nulBib = new Uint8Array([0x40, 0x62, 0x6f, 0x6f, 0x6b, 0x00, 0x7b, 0x7d]);
  assert.throws(
    () => createProjectFileFromBytes('refs.bib', nulBib),
    /refs\.bib.*NUL/i,
  );

  // Binary PNG with NUL bytes -> accepted as binary
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
  const pngFile = createProjectFileFromBytes('fig.png', pngBytes);
  assert.equal(pngFile.kind, 'binary');
});

test('M5: Preserves .bbl, sections/diff.tex, root diff.tex, and figures/diff.pdf', () => {
  const zip = zipSync({
    'main.tex': encoder.encode('\\documentclass{article}\\begin{document}\\input{sections/diff}\\end{document}'),
    'main.bbl': encoder.encode('\\begin{thebibliography}{1}\\bibitem{k}Ref\\end{thebibliography}'),
    'sections/diff.tex': encoder.encode('Included section named diff.'),
    'diff.tex': encoder.encode('Existing root diff.tex'),
    'figures/diff.pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]),
  });

  const report = unpackArchiveBytes(zip, 'preserve.zip');
  const paths = report.tree.files.map((f) => f.path).sort();
  assert.deepEqual(paths, ['diff.tex', 'figures/diff.pdf', 'main.bbl', 'main.tex', 'sections/diff.tex']);
  const bbl = report.tree.files.find((f) => f.path === 'main.bbl');
  assert.equal(bbl?.kind, 'text');
  assert.equal(report.skippedFiles.length, 0);
});

test('H2: Archive resource budgets enforce file count and compressed/expanded limits', () => {
  // Exceed MAX_ARCHIVE_FILES
  const manyFiles = {};
  for (let i = 0; i <= MAX_ARCHIVE_FILES; i++) {
    manyFiles[`f${i}.tex`] = encoder.encode('x');
  }
  const bigCountZip = zipSync(manyFiles);
  assert.throws(() => unpackArchiveBytes(bigCountZip, 'many.zip'), /maximum file count/i);

  // Exceed MAX_COMPRESSED_BYTES
  const oversizedRaw = new Uint8Array(MAX_COMPRESSED_BYTES + 1);
  assert.throws(() => unpackArchiveBytes(oversizedRaw, 'huge.tar'), /maximum compressed size/i);

  // Streaming gunzip bomb exceeding MAX_EXPANDED_BYTES (102 MiB of zeros compresses to ~100 KiB!)
  const bombPlain = new Uint8Array(MAX_EXPANDED_BYTES + 2 * 1024 * 1024);
  const bombGz = gzipSync(bombPlain, { level: 1 });
  assert.ok(bombGz.byteLength < 1024 * 1024, 'compressed bomb should be tiny');
  assert.throws(() => unpackArchiveBytes(bombGz, 'bomb.tar.gz'), /maximum expanded size/i);
});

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

test('Round 2 H2/M3: PROJECT_LIMITS and validateProjectLimits enforce 50 MiB, 500 files, 512 path len, and 32 depth', () => {
  assert.equal(PROJECT_LIMITS.MAX_PROJECT_BYTES, 50 * 1024 * 1024);
  assert.equal(PROJECT_LIMITS.MAX_PROJECT_FILES, 500);
  assert.equal(PROJECT_LIMITS.MAX_PATH_LEN, 512);
  assert.equal(PROJECT_LIMITS.MAX_PATH_DEPTH, 32);

  // Path depth > 32 rejected
  const deepPath = Array.from({ length: 33 }, (_, i) => `d${i}`).join('/') + '/main.tex';
  assert.throws(() => normalizeProjectPath(deepPath), /nesting depth/i);

  // Path length > 512 rejected
  const longPath = 'a'.repeat(509) + '.tex';
  assert.throws(() => normalizeProjectPath(longPath), /maximum length/i);

  // validateProjectLimits rejects > 50 MiB aggregate project
  const bigBin = new Uint8Array(20 * 1024 * 1024);
  assert.throws(
    () =>
      validateProjectLimits([
        { path: 'a.png', kind: 'binary', bytes: bigBin },
        { path: 'b.png', kind: 'binary', bytes: bigBin },
        { path: 'c.png', kind: 'binary', bytes: bigBin },
      ]),
    /maximum total size/i,
  );

  // validateProjectLimits rejects duplicate paths and file/dir conflicts
  assert.throws(
    () =>
      validateProjectLimits([
        { path: 'main.tex', kind: 'text', text: 'a' },
        { path: './main.tex', kind: 'text', text: 'b' },
      ]),
    /Duplicate file path/i,
  );
  assert.throws(
    () =>
      validateProjectLimits([
        { path: 'sections', kind: 'text', text: 'a' },
        { path: 'sections/intro.tex', kind: 'text', text: 'b' },
      ]),
    /Conflicting file and directory/i,
  );
});

test('Round 2 M2: GNU LongLink with 99 ASCII bytes + é.tex (split UTF-8 at byte 100) unpacks cleanly', () => {
  const fullName = 'a'.repeat(99) + 'é.tex';
  const fullNameBytes = concatBytes([encoder.encode(fullName), new Uint8Array([0])]);
  const texBody = encoder.encode('\\documentclass{article}\\begin{document}GNU UTF-8\\end{document}\n');

  const longHeader = makeTarHeader({
    name: '././@LongLink',
    size: fullNameBytes.length,
    typeFlag: 'L',
    magic: 'ustar ',
    version: ' \0',
  });

  // Fixed-width 100-byte name field truncates 'é' (0xc3 0xa9) right after 0xc3 at byte 99!
  const fileHeader = makeTarHeader({
    name: '',
    size: texBody.length,
    typeFlag: '0',
    magic: 'ustar ',
    version: ' \0',
  });
  fileHeader.set(encoder.encode(fullName).subarray(0, 100), 0);
  finalizeTarHeader(fileHeader);

  const tarBytes = makeTarArchive([longHeader, padBlock(fullNameBytes), fileHeader, padBlock(texBody)]);
  const report = unpackArchiveBytes(tarBytes, 'gnu-split-utf8.tar');
  assert.equal(report.tree.mainFile, fullName);
  assert.equal(report.tree.files[0].path, fullName);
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

test('Round 3 H2: ZIP rejects spoofed stored entry (compression 0, size != originalSize) and cumulative allocation budget', () => {
  // Build a stored (level 0) ZIP, then spoof originalSize in the Central Directory header
  const storedZip = new Uint8Array(
    zipSync({ 'main.tex': encoder.encode('\\begin{document}hello world\\end{document}') }, { level: 0 }),
  );
  let cdOffset = -1;
  for (let i = 0; i <= storedZip.length - 4; i++) {
    if (
      storedZip[i] === 0x50 &&
      storedZip[i + 1] === 0x4b &&
      storedZip[i + 2] === 0x01 &&
      storedZip[i + 3] === 0x02
    ) {
      cdOffset = i;
      break;
    }
  }
  assert.ok(cdOffset >= 0, 'central directory header must exist');
  // Patch uncompressed size (+24..+28) to 1 while compressed size (+20..+24) remains 41
  const view = new DataView(storedZip.buffer, storedZip.byteOffset, storedZip.byteLength);
  view.setUint32(cdOffset + 24, 1, true);

  assert.throws(
    () => unpackArchiveBytes(storedZip, 'spoofed-stored.zip'),
    /Invalid stored ZIP entry.*size.*does not match/i,
  );

  // Build a real deflated ZIP with 3 x 20 MiB entries (tiny compressed, 60 MiB > 50 MiB expanded):
  // filter(info) must reject the 3rd entry BEFORE allocating it.
  const twentyMiB = new Uint8Array(20 * 1024 * 1024);
  const multiZip = zipSync(
    {
      'main.tex': encoder.encode('\\begin{document}ok\\end{document}'),
      'a.bin': twentyMiB,
      'b.bin': twentyMiB,
      'c.bin': twentyMiB,
    },
    { level: 1 },
  );
  assert.ok(multiZip.byteLength < 1024 * 1024, 'compressed multiZip should be small');
  assert.throws(
    () => unpackArchiveBytes(multiZip, 'cumulative-budget.zip'),
    /exceeds maximum expanded size/i,
  );
});

test('Round 3 M3: normalizeProjectPath checks UTF-8 byte length (512 bytes) and mid-path drive prefixes', () => {
  // 255 'é' chars = 259 UTF-16 code units (<= 512), but 514 UTF-8 bytes (> 512) -> must reject
  const utf8Over512 = 'é'.repeat(255) + '.tex';
  assert.ok(utf8Over512.length < 512);
  assert.ok(encoder.encode(utf8Over512).byteLength > 512);
  assert.throws(() => normalizeProjectPath(utf8Over512), /maximum length/i);

  // Mid-path Windows drive prefix segment must be rejected just like Rust normalize_rel_path
  assert.throws(() => normalizeProjectPath('a/C:b.tex'), /Drive-qualified/i);
  assert.throws(() => normalizeProjectPath('sub/d:file.tex'), /Drive-qualified/i);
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

test('SyncTeX: decodeSyncTexPayload, path normalization, = coords, forward & inverse lookup', () => {
  const SP = 65781.76;
  const pt = (v) => Math.round(v * SP);

  const sample = [
    'SyncTeX Version:1',
    'Input:1:/home/web_user/project_dir/paper/./main.tex',
    'Input:2:/work/paper/sections/intro.tex',
    'Input:3:/texlive/texmf-dist/tex/latex/base/article.cls',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    `[1,1:${pt(72)},${pt(700)}:${pt(468)},${pt(640)},0`, // outer page vbox should be bypassed when finer hbox exists
    `(1,12,4:${pt(72)},${pt(120)}:${pt(180)},${pt(10)},${pt(2)}`,
    `x1,12:${pt(140)},=`, // vertical '=' reuses 120pt
    `k1,12:${pt(160)},=:${pt(20)}`, // vertical '=' reuses 120pt
    `x1,12:=,${pt(120)}`, // horizontal '=' reuses 160pt
    ')',
    `]`,
    `(2,5:${pt(72)},${pt(180)}:${pt(200)},${pt(11)},${pt(3)}`,
    `g2,5:${pt(280)},=`, // vertical '=' reuses 180pt
    ')',
    `h3,10:${pt(72)},${pt(150)}:${pt(300)},${pt(10)},0`, // TeX Live class record should be ignored
    '}1',
    '{2',
    `(2,18:${pt(72)},${pt(100)}:${pt(120)},${pt(10)},${pt(2)}`,
    `(2,18:${pt(200)},=:${pt(80)},${pt(10)},${pt(2)}`,
    ')',
    ')',
    '}2',
    'Postamble:',
    'Count:10',
  ].join('\n');

  // 1. Decompression handles plain text, gzipped .synctex.gz, strict SyncTeX Version:1, and byte budget
  const gzBytes = gzipSync(encoder.encode(sample));
  assert.equal(decodeSyncTexPayload(gzBytes), sample);
  assert.equal(decodeSyncTexPayload(encoder.encode(sample)), sample);
  assert.equal(decodeSyncTexPayload(new Uint8Array([1, 2, 3])), null);
  assert.equal(decodeSyncTexPayload(encoder.encode(sample.replace('SyncTeX Version:1', 'SyncTeX Version:2'))), null);
  assert.equal(decodeSyncTexPayload(gzBytes, 32), null);
  assert.equal(parseSyncTex(sample.replace('SyncTeX Version:1', 'SyncTeX Version:2'), 'paper'), null);
  assert.equal(parseSyncTex(sample, 'paper', 2), null);

  // 2. Path normalization rejects traversal above project root while keeping valid siblings
  assert.equal(normalizeSyncTexInputPath('/home/web_user/project_dir/paper/./diff.tex'), 'paper/diff.tex');
  assert.equal(normalizeSyncTexInputPath('/work/sections/../main.tex'), 'main.tex');
  assert.equal(normalizeSyncTexInputPath('/home/web_user/project_dir/paper/../sections/intro.tex'), 'sections/intro.tex');
  assert.equal(normalizeSyncTexInputPath('/home/web_user/project_dir/paper/../../shared/chapter.tex'), null);
  assert.equal(normalizeSyncTexInputPath('../shared/chapter.tex', 'paper'), 'shared/chapter.tex');
  assert.equal(normalizeSyncTexInputPath('../../shared/chapter.tex', 'paper'), null);
  assert.equal(normalizeSyncTexInputPath('/texlive/texmf-dist/tex/latex/base/article.cls'), null);

  // 3. Parse index & forwardSync
  const idx = parseSyncTex(sample, 'paper');
  assert.ok(idx !== null);
  assert.equal(idx.files.has('paper/main.tex'), true);
  assert.equal(idx.files.has('paper/sections/intro.tex'), true);

  const fwd1 = forwardSync(idx, 'paper/main.tex', 12);
  assert.ok(fwd1 !== null);
  assert.equal(fwd1.page, 1);
  assert.equal(fwd1.exact, true);
  assert.ok(fwd1.rects.length >= 1);
  assert.ok(Math.abs(fwd1.rects[0].left - 72) < 5);

  // Nearest-line fallback (+-12 lines) when exact line has no SyncTeX records
  const fwdNear = forwardSync(idx, 'paper/sections/intro.tex', 6);
  assert.ok(fwdNear !== null);
  assert.equal(fwdNear.exact, false);
  assert.equal(fwdNear.matchedLine, 5);
  assert.equal(fwdNear.page, 1);

  // Adjacent hboxes on line 18 of page 2 merge into one clean highlight strip
  const fwdMerge = forwardSync(idx, 'paper/sections/intro.tex', 18);
  assert.ok(fwdMerge !== null);
  assert.equal(fwdMerge.page, 2);
  assert.equal(fwdMerge.rects.length, 1);
  assert.ok(fwdMerge.rects[0].width >= 200);

  // 4. InverseSync: inside word/glue span (not outer page vbox), margin click fallback, system file ignored
  const invExact = inverseSync(idx, 1, 200, 178);
  assert.ok(invExact !== null);
  assert.equal(invExact.file, 'paper/sections/intro.tex');
  assert.equal(invExact.line, 5);

  // Click near the blank left margin along y=116 still hits main.tex:12
  const invMargin = inverseSync(idx, 1, 24, 116);
  assert.ok(invMargin !== null);
  assert.equal(invMargin.file, 'paper/main.tex');
  assert.equal(invMargin.line, 12);

  // Click strictly on TeX Live package record (y=146 where no user node hits) ignores system file
  const invSys = inverseSync(idx, 1, 150, 146);
  assert.ok(invSys === null || invSys.file !== 'article.cls');
});

test('SyncTeX: interleaved Input records between pages, XeLaTeX magnification offsets, and Post scriptum', () => {
  const SP = 65781.76;
  const pt = (v) => Math.round(v * SP);

  const sample = [
    'SyncTeX Version:1',
    'Input:1:/home/web_user/project_dir/paper/main.tex',
    'Output:xdv',
    // \mag=1200 applies only to body distances, NOT again to the 72pt true-inch offset
    'Magnification:1200',
    'Unit:1',
    `X Offset:${pt(72)}`,
    `Y Offset:${pt(72)}`,
    'Content:',
    '!1',
    '{1',
    `(1,3:${pt(60)},${pt(60)}:${pt(200)},${pt(10)},${pt(2)}`,
    `x1,3:${pt(120)},=`,
    ')',
    '}1',
    // Input declared between page 1 and page 2 (as emitted for unflattened \input after \newpage)
    'Input:2:/home/web_user/project_dir/paper/../sections/intro.tex',
    '{2',
    `(2,4:${pt(60)},${pt(80)}:${pt(180)},${pt(10)},${pt(2)}`,
    `x2,4:${pt(150)},=`,
    ')',
    '}2',
    'Postamble:',
    'Count:5',
    'Post scriptum:',
  ].join('\n');

  const idx = parseSyncTex(sample, 'paper');
  assert.ok(idx !== null);
  assert.equal(idx.files.has('sections/intro.tex'), true);

  // Page 2 node: left = 60 * 1.2 + 72 = 144pt, x = 150 * 1.2 + 72 = 252pt, baseline = 80 * 1.2 + 72 = 168pt
  const fwdIntro = forwardSync(idx, 'sections/intro.tex', 4);
  assert.ok(fwdIntro !== null);
  assert.equal(fwdIntro.page, 2);
  assert.ok(Math.abs(fwdIntro.rects[0].left - 144) < 4, `left=${fwdIntro.rects[0].left}`);
  assert.ok(Math.abs(fwdIntro.rects[0].width - (252 - 144)) < 10, `width=${fwdIntro.rects[0].width}`);

  const invIntro = inverseSync(idx, 2, 200, 162);
  assert.ok(invIntro !== null);
  assert.equal(invIntro.file, 'sections/intro.tex');
  assert.equal(invIntro.line, 4);
});

test('SyncTeX: real pdflatex paragraph spans avoid closing \\end{document} line and fill line highlights', () => {
  const sample = [
    'SyncTeX Version:1',
    'Input:1:/home/web_user/project_dir/doc.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '!1',
    '{1',
    '[1,4:4736286,46220574:26673152,41484288,0',
    '(1,4:8799518,8865054:22609920,455111,127431',
    'h1,2:8799518,8865054:983040,0,0',
    'x1,2:11162458,8865054',
    'g1,2:11380911,8865054',
    'x1,2:12400362,8865054',
    'g1,2:12618815,8865054',
    'x1,2:21717411,8865054',
    'g1,3:21935864,8865054',
    'x1,3:22955315,8865054',
    'g1,3:23173768,8865054',
    'x1,3:27586532,8865054',
    'k1,4:31409438,8865054:3822906',
    'g1,4:31409438,8865054',
    ')',
    ']',
    '}1',
    'Postamble:',
  ].join('\n');

  const idx = parseSyncTex(sample, '');
  assert.ok(idx !== null);

  // Midpoint inside "paragraph" word on line 2 (around x=250pt, y=132pt): must resolve to line 2, not line 4
  const clickWordLine2 = inverseSync(idx, 1, 250, 132);
  assert.ok(clickWordLine2 !== null);
  assert.equal(clickWordLine2.line, 2);

  // Midpoint inside line 3 words (around x=380pt, y=132pt): must resolve to line 3, not line 4
  const clickWordLine3 = inverseSync(idx, 1, 380, 132);
  assert.ok(clickWordLine3 !== null);
  assert.equal(clickWordLine3.line, 3);

  // Blank trailing right margin in \parfillskip (around x=445pt, y=132pt): must resolve to line 3 text margin, not line 4
  const clickTrailingMargin = inverseSync(idx, 1, 445, 132);
  assert.ok(clickTrailingMargin !== null);
  assert.equal(clickTrailingMargin.line, 3);

  // Forward sync on line 3 produces contiguous span without splitting words into tiny isolated stubs
  const fwdLine3 = forwardSync(idx, 'doc.tex', 3);
  assert.ok(fwdLine3 !== null);
  assert.equal(fwdLine3.rects.length, 1);
  assert.ok(fwdLine3.rects[0].width > 80, `expected full line 3 span, got width=${fwdLine3.rects[0].width}`);
});

test('SyncTeX: viewport coordinate transforms across all rotations and nonzero CropBox origins', () => {
  function makeTestViewport(viewBox, scale, rotation) {
    const cx = (viewBox[2] + viewBox[0]) / 2;
    const cy = (viewBox[3] + viewBox[1]) / 2;
    let a = 1;
    let b = 0;
    let c = 0;
    let d = -1;
    if (rotation === 90) {
      a = 0;
      b = 1;
      c = 1;
      d = 0;
    } else if (rotation === 180) {
      a = -1;
      b = 0;
      c = 0;
      d = 1;
    } else if (rotation === 270) {
      a = 0;
      b = -1;
      c = -1;
      d = 0;
    }
    const ox = (a === 0 ? Math.abs(cy - viewBox[1]) : Math.abs(cx - viewBox[0])) * scale;
    const oy = (a === 0 ? Math.abs(cx - viewBox[0]) : Math.abs(cy - viewBox[1])) * scale;
    const m = [
      a * scale,
      b * scale,
      c * scale,
      d * scale,
      ox - a * scale * cx - c * scale * cy,
      oy - b * scale * cx - d * scale * cy,
    ];
    const apply = (x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
    const det = m[0] * m[3] - m[1] * m[2];
    return {
      viewBox,
      convertToViewportRectangle([x1, y1, x2, y2]) {
        const [vx1, vy1] = apply(x1, y1);
        const [vx2, vy2] = apply(x2, y2);
        return [vx1, vy1, vx2, vy2];
      },
      convertToPdfPoint(vx, vy) {
        const dx = vx - m[4];
        const dy = vy - m[5];
        return [(dx * m[3] - dy * m[2]) / det, (dy * m[0] - dx * m[1]) / det];
      },
    };
  }

  const orig = { left: 160, top: 145, width: 92, height: 14 };
  const mediaBox = [0, 0, 595.276, 841.89];
  // Top-cropped page CropBox [50, 60, 550, 720] on an A4 MediaBox (841.89pt tall)
  for (const rotation of [0, 90, 180, 270]) {
    const vp = makeTestViewport([50, 60, 550, 720], 1.5, rotation);
    const vRect = syncTexRectToViewportRect(orig, vp, mediaBox);
    assert.ok(vRect.width > 0 && vRect.height > 0);
    const center = viewportPointToSyncTexPoint(
      vRect.left + vRect.width / 2,
      vRect.top + vRect.height / 2,
      vp,
      mediaBox,
    );
    assert.ok(Math.abs(center.xPt - (orig.left + orig.width / 2)) < 0.001);
    assert.ok(Math.abs(center.yPt - (orig.top + orig.height / 2)) < 0.001);
  }

  // extractPdfPageMediaBoxes supports plain objects, FlateDecode /ObjStm streams,
  // nested /PieceInfo sub-dicts, literal strings/comments, and streaming byte caps
  const plainPdf = encoder.encode(
    [
      '%PDF-1.4',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /MediaBox [0 0 595.276 841.89] /Kids [3 0 R 4 0 R] /Count 2 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /PieceInfo << /MyTool << /MediaBox [0 0 100 100] >> >> /Note (/MediaBox [0 0 50 50]) /CropBox [50 60 550 720] >> endobj',
      '% /MediaBox [0 0 99 99]',
      '4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj',
      'trailer << /Root 1 0 R >>',
    ].join('\n'),
  );
  assert.deepEqual(extractPdfPageMediaBoxes(plainPdf), [
    [0, 0, 595.276, 841.89],
    [0, 0, 612, 792],
  ]);

  const obj1Body = '<< /Type /Catalog /Pages 2 0 R >>';
  const obj2Body = '<< /Type /Pages /MediaBox [0 0 595.276 841.89] /Kids [3 0 R] /Count 1 >>';
  const obj3Body = '<< /Type /Page /Parent 2 0 R /CropBox [50 60 550 720] >>';
  const bodiesJoined = `${obj1Body}${obj2Body}${obj3Body}`;
  const headerStr = `1 0 2 ${obj1Body.length} 3 ${obj1Body.length + obj2Body.length} `;
  const stmBytes = zlibSync(encoder.encode(headerStr + bodiesJoined));
  const preObjStm = encoder.encode(
    `%PDF-1.5\n5 0 obj << /Type /ObjStm /N 3 /First ${headerStr.length} /Length ${stmBytes.length} /Filter [/FlateDecode] >> stream\n`,
  );
  const postObjStm = encoder.encode('\nendstream endobj\ntrailer << /Root 1 0 R >>\n');
  const objStmPdf = new Uint8Array(preObjStm.length + stmBytes.length + postObjStm.length);
  objStmPdf.set(preObjStm, 0);
  objStmPdf.set(stmBytes, preObjStm.length);
  objStmPdf.set(postObjStm, preObjStm.length + stmBytes.length);
  assert.deepEqual(extractPdfPageMediaBoxes(objStmPdf), [[0, 0, 595.276, 841.89]]);
  // Tight decompressed byte cap gracefully aborts inflation without throwing
  assert.deepEqual(
    extractPdfPageMediaBoxes(objStmPdf, { maxStreamDecompressedBytes: 32 }),
    [],
  );
  assert.deepEqual(
    extractPdfPageMediaBoxes(objStmPdf, { maxTotalDecompressedBytes: 32 }),
    [],
  );

  // Incremental update + indirect /MediaBox array
  const incPdf = encoder.encode(
    [
      '%PDF-1.5',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox 10 0 R >> endobj',
      '10 0 obj [0 0 612 792] endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R >> endobj',
      'trailer << /Root 1 0 R >>',
      '11 0 obj [0 0 500 700] endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox 11 0 R >> endobj',
      'trailer << /Root 1 0 R >>',
    ].join('\n'),
  );
  assert.deepEqual(extractPdfPageMediaBoxes(incPdf), [[0, 0, 500, 700]]);

  // Partial metadata (Page 1 in skipped /ObjStm, Page 2 top-level) discards shifted list & marks incomplete
  const p1Header = '3 0 ';
  const p1Body = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>';
  const p1Compressed = zlibSync(encoder.encode(p1Header + p1Body));
  const partialParts = [
    encoder.encode('%PDF-1.5\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n'),
    encoder.encode('2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj\n'),
    encoder.encode('4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 500 700] >> endobj\n'),
    encoder.encode(
      `5 0 obj << /Type /ObjStm /N 1 /First ${p1Header.length} /Length ${p1Compressed.length} /Filter /FlateDecode >> stream\n`,
    ),
    p1Compressed,
    encoder.encode('\nendstream endobj\ntrailer << /Root 1 0 R >>\n'),
  ];
  const partialPdf = new Uint8Array(partialParts.reduce((s, a) => s + a.length, 0));
  for (let i = 0, off = 0; i < partialParts.length; i++) {
    partialPdf.set(partialParts[i], off);
    off += partialParts[i].length;
  }
  assert.deepEqual(
    extractPdfPageMediaBoxesDetailed(partialPdf, { maxStreamDecompressedBytes: 16 }),
    { boxes: [], incomplete: true },
  );
  assert.deepEqual(extractPdfPageMediaBoxes(partialPdf, { maxStreamDecompressedBytes: 16 }), []);
  assert.deepEqual(extractPdfPageMediaBoxesDetailed(partialPdf), {
    boxes: [
      [0, 0, 612, 792],
      [0, 0, 500, 700],
    ],
    incomplete: false,
  });

  // Cumulative budget charges bytes already expanded before a stream exceeds per-stream cap
  const dummyHeader = '90 0 ';
  const dummyBody = `(${'x'.repeat(700)})`;
  const bigStm1 = zlibSync(encoder.encode(dummyHeader + dummyBody));
  const dummyHeader2 = '91 0 ';
  const bigStm2 = zlibSync(encoder.encode(dummyHeader2 + dummyBody));
  const smallPageHeader = '3 0 ';
  const smallPageBody = '<< /Type /Page /Parent 2 0 R >>';
  const smallStm3 = zlibSync(encoder.encode(smallPageHeader + smallPageBody));
  const budgetParts = [
    encoder.encode('%PDF-1.5\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n'),
    encoder.encode('2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >> endobj\n'),
    encoder.encode(
      `10 0 obj << /Type /ObjStm /N 1 /First ${dummyHeader.length} /Length ${bigStm1.length} /Filter /FlateDecode >> stream\n`,
    ),
    bigStm1,
    encoder.encode(
      `\nendstream endobj\n11 0 obj << /Type /ObjStm /N 1 /First ${dummyHeader2.length} /Length ${bigStm2.length} /Filter /FlateDecode >> stream\n`,
    ),
    bigStm2,
    encoder.encode(
      `\nendstream endobj\n12 0 obj << /Type /ObjStm /N 1 /First ${smallPageHeader.length} /Length ${smallStm3.length} /Filter /FlateDecode >> stream\n`,
    ),
    smallStm3,
    encoder.encode('\nendstream endobj\ntrailer << /Root 1 0 R >>\n'),
  ];
  const budgetPdf = new Uint8Array(budgetParts.reduce((s, a) => s + a.length, 0));
  for (let i = 0, off = 0; i < budgetParts.length; i++) {
    budgetPdf.set(budgetParts[i], off);
    off += budgetParts[i].length;
  }
  assert.deepEqual(
    extractPdfPageMediaBoxesDetailed(budgetPdf, {
      maxStreamDecompressedBytes: 400,
      maxTotalDecompressedBytes: 700,
    }),
    { boxes: [], incomplete: true },
  );
  assert.deepEqual(
    extractPdfPageMediaBoxesDetailed(budgetPdf, {
      maxStreamDecompressedBytes: 4000,
      maxTotalDecompressedBytes: 10000,
    }),
    { boxes: [[0, 0, 612, 792]], incomplete: false },
  );

  // Cropped page with matching /Count 1 but omitted own and inherited /MediaBox marks incomplete
  const missingMediaBoxPdf = encoder.encode(
    [
      '%PDF-1.4',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /CropBox [50 60 550 720] >> endobj',
      'trailer << /Root 1 0 R >>',
    ].join('\n'),
  );
  assert.deepEqual(extractPdfPageMediaBoxesDetailed(missingMediaBoxPdf), {
    boxes: [],
    incomplete: true,
  });
  assert.deepEqual(extractPdfPageMediaBoxes(missingMediaBoxPdf), []);
});

test('SyncTeX: real XeLaTeX paragraph spans ignore zero-height indent and recover trailing word before kern', () => {
  const sample = [
    'SyncTeX Version:1',
    'Input:1:/home/web_user/project_dir/x.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '!1',
    '{1',
    '[1,4:4736287,46220575:26673152,41484288,0',
    '(1,4:8799519,8865055:22609920,454820,135003',
    'h1,2:8799519,8865055:983040,0,0',
    'g1,2:11380982,8865055',
    'g1,2:12618957,8865055',
    'g1,2:14499185,8865055',
    'g1,2:15920661,8865055',
    'g1,2:16685466,8865055',
    'g1,2:19821364,8865055',
    'g1,3:21936211,8865055',
    'g1,3:23174186,8865055',
    'g1,3:25054414,8865055',
    'g1,3:26475890,8865055',
    'k1,4:31409439,8865055:3822714',
    'g1,4:31409439,8865055',
    ')',
    ']',
    '}1',
    'Postamble:',
  ].join('\n');

  const idx = parseSyncTex(sample, '');
  assert.ok(idx !== null);

  // Forward sync on line 2 must span words [148.7..301.3], NOT just the 15pt indent [133.7..148.7]
  const fwdLine2 = forwardSync(idx, 'x.tex', 2);
  assert.ok(fwdLine2 !== null);
  assert.equal(fwdLine2.rects.length, 1);
  assert.ok(fwdLine2.rects[0].left >= 145, `left=${fwdLine2.rects[0].left}`);
  assert.ok(fwdLine2.rects[0].width > 140, `width=${fwdLine2.rects[0].width}`);

  // Forward sync on line 3 covers from ~301pt through final word "too." (~419.4pt)
  const fwdLine3 = forwardSync(idx, 'x.tex', 3);
  assert.ok(fwdLine3 !== null);
  assert.equal(fwdLine3.rects.length, 1);
  assert.ok(fwdLine3.rects[0].width > 110, `width=${fwdLine3.rects[0].width}`);

  // Direct click on XeLaTeX g1,2 word reports exact: true
  const invLine2 = inverseSync(idx, 1, 200, 132);
  assert.ok(invLine2 !== null);
  assert.equal(invLine2.line, 2);
  assert.equal(invLine2.exact, true);

  // Inverse click inside untagged final word "too." (x=412pt, y=132pt) hits line 3 with exact: false
  const invLastWord = inverseSync(idx, 1, 412, 132);
  assert.ok(invLastWord !== null);
  assert.equal(invLastWord.line, 3);
  assert.equal(invLastWord.exact, false);

  // Inverse click near page bottom center with fallbackAnyOnPage resolves to line 3/2 with exact: false
  const invKeyboardSparse = inverseSync(idx, 1, 300, 600, undefined, { fallbackAnyOnPage: true });
  assert.ok(invKeyboardSparse !== null);
  assert.ok(invKeyboardSparse.line === 2 || invKeyboardSparse.line === 3);
  assert.equal(invKeyboardSparse.exact, false);
});

test('SyncTeX: PDF form translation (v5 & root height), template budget, Post scriptum replacement/sp, and multi-member gzip CRC', () => {
  const SP = 65781.76;
  const pt = (v) => Math.round(v * SP);

  // 1. Truncated trailer, corrupted CRC32, and corrupted first member in multi-member gzip rejected
  const minimalPart1 = 'SyncTeX Version:1\nInput:1:/work/a.tex\n';
  const minimalPart2 = 'Content:\nPostamble:\n';
  const minimalText = minimalPart1 + minimalPart2;
  const validGz = gzipSync(encoder.encode(minimalText));
  assert.equal(decodeSyncTexPayload(validGz), minimalText);
  assert.equal(decodeSyncTexPayload(validGz.subarray(0, validGz.length - 8)), null);
  const badCrcGz = new Uint8Array(validGz);
  badCrcGz[badCrcGz.length - 8] ^= 0xff;
  assert.equal(decodeSyncTexPayload(badCrcGz), null);

  const gz1 = gzipSync(encoder.encode(minimalPart1));
  const gz2 = gzipSync(encoder.encode(minimalPart2));
  const twoMemberGz = new Uint8Array(gz1.length + gz2.length);
  twoMemberGz.set(gz1, 0);
  twoMemberGz.set(gz2, gz1.length);
  assert.equal(decodeSyncTexPayload(twoMemberGz), minimalText);

  const badFirstMemberGz = new Uint8Array(twoMemberGz);
  badFirstMemberGz[gz1.length - 8] ^= 0xff;
  assert.equal(decodeSyncTexPayload(badFirstMemberGz), null);

  // 2. SyncTeX Version:5 forms (with rootHeightPt subtraction), orphan pdfxform filtering,
  //    and Post scriptum offset replacement (instead of adding to preamble) + suffixless sp units
  const formAndPost = [
    'SyncTeX Version:5',
    'Input:1:/home/web_user/project_dir/form.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    `X Offset:${pt(72)}`,
    `Y Offset:${pt(72)}`,
    'Content:',
    '!1',
    '<1',
    `[1,2:${pt(0)},${pt(24)}:${pt(100)},${pt(24)},0`,
    `(1,2:${pt(0)},${pt(12)}:${pt(100)},${pt(12)},0`,
    `x1,2:${pt(80)},=`,
    ')',
    `(1,3:${pt(0)},${pt(24)}:${pt(100)},${pt(12)},0`,
    `x1,3:${pt(80)},=`,
    ')',
    ']',
    '>',
    '{1',
    `[1,6:${pt(0)},${pt(700)}:${pt(500)},${pt(680)},0`,
    `f1:${pt(200)},${pt(300)}`,
    `(1,5:${pt(100)},${pt(400)}:${pt(200)},${pt(12)},0`,
    `x1,5:${pt(180)},=`,
    ')',
    ']',
    // Orphan form-local records outside any root vbox (BusyTeX default -synctex=1 behavior)
    `x1,9:${pt(10)},${pt(10)}`,
    `g1,9:${pt(20)},${pt(10)}`,
    '}1',
    'Postamble:',
    'Post scriptum:',
    'Magnification:0.5',
    'X Offset:1in',
    `Y Offset:${pt(10)}`,
  ].join('\n');

  const idx = parseSyncTex(formAndPost, '');
  assert.ok(idx !== null);

  // Line 9 was an orphan form-local emission outside any open box -> never indexed!
  assert.equal(idx.byFileLine.get('form.tex')?.has(9) ?? false, false);
  const invOrphan = inverseSync(idx, 1, 15, 10);
  assert.ok(invOrphan === null || invOrphan.line !== 9);

  // Form <1 has rootHeight = 24 * 0.5 = 12pt. Placement f1: (200 * 0.5 + 72 = 172, 300 * 0.5 + 10 = 160).
  // Line 2 sits near top of vbox form: yTop = 0 + 160 - 12 = 148..154.
  // Line 3 sits near bottom of vbox form: yTop = 6 + 160 - 12 = 154..160 (NOT double-counted 232pt!).
  const fwdForm2 = forwardSync(idx, 'form.tex', 2);
  assert.ok(fwdForm2 !== null);
  assert.equal(fwdForm2.page, 1);
  assert.ok(Math.abs(fwdForm2.rects[0].left - 172) < 5, `left=${fwdForm2.rects[0].left}`);
  assert.ok(Math.abs(fwdForm2.rects[0].top - 148) < 5, `top=${fwdForm2.rects[0].top}`);

  const fwdForm3 = forwardSync(idx, 'form.tex', 3);
  assert.ok(fwdForm3 !== null);
  assert.ok(Math.abs(fwdForm3.rects[0].top - 154) < 5, `top=${fwdForm3.rects[0].top}`);

  // Line 5 normal text at x=(100 * 0.5 + 72)=122..162 (preamble X Offset replaced, not doubled to 194!),
  // yBaseline=(400 * 0.5 + 10)=210 (suffixless Y Offset read as sp = 10bp, preamble Y Offset replaced)
  const invLine5 = inverseSync(idx, 1, 140, 206);
  assert.ok(invLine5 !== null);
  assert.equal(invLine5.line, 5);
  assert.equal(invLine5.exact, true);

  // Explicit Post scriptum `X Offset:0` replaces non-zero preamble X Offset completely
  const postZero = formAndPost.replace('X Offset:1in', 'X Offset:0');
  const idxZero = parseSyncTex(postZero, '');
  assert.ok(idxZero !== null);
  const fwdLine5Zero = forwardSync(idxZero, 'form.tex', 5);
  assert.ok(fwdLine5Zero !== null);
  assert.ok(Math.abs(fwdLine5Zero.rects[0].left - 50) < 6, `expected x=50pt, got ${fwdLine5Zero.rects[0].left}`);

  // 3. Unplaced form templates also count against MAX_SYNCTEX_NODES budget
  const budgetSample = [
    'SyncTeX Version:5',
    'Input:1:/home/web_user/project_dir/form.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '<1',
    `[1,2:0,${pt(12)}:${pt(100)},${pt(12)},0`,
    `x1,2:${pt(20)},=`,
    `x1,2:${pt(40)},=`,
    `x1,2:${pt(60)},=`,
    `x1,2:${pt(80)},=`,
    `x1,2:${pt(90)},=`,
    ']',
    '>',
    '{1',
    `(1,5:${pt(50)},${pt(100)}:${pt(100)},${pt(12)},0`,
    ')',
    '}1',
    'Postamble:',
  ].join('\n');
  assert.equal(parseSyncTex(budgetSample, '', 5), null);

  // 4. Nested SyncTeX Version:5 forms (BusyTeX output where <1 is nested inside <2) + cyclic safety
  const nestedV5 = [
    'SyncTeX Version:5',
    'Input:1:/home/web_user/project_dir/./main.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '!1',
    '{1',
    '[1,11:4736286,46220574:26673152,41484288,0',
    '[1,11:8799518,44254494:22609920,36044800,0',
    'f2:8799518,9451237',
    '(1,11:8799518,10106597:22609920,455111,0',
    'x1,10:15050934,10106597',
    ')',
    ']',
    '<2',
    '[1,6:0,1241543:4609375,1241543,0',
    '(1,6:0,455111:4261669,455111,127431',
    'x1,6:1676633,455111',
    'g1,6:1895086,455111',
    'x1,6:4261669,455111',
    ')',
    '(1,6:0,1241543:4609375,455111,0',
    'f1:0,1241543',
    ')',
    ']',
    '<1',
    '(1,3:0,455111:4609375,455111,0',
    'x1,3:1512792,455111',
    'g1,3:1731245,455111',
    'x1,3:4609375,455111',
    ')',
    '>',
    '>',
    '}1',
    'Postamble:',
  ].join('\n');

  const nestedIdx = parseSyncTex(nestedV5, '');
  assert.ok(nestedIdx !== null);

  const fwdOuter6 = forwardSync(nestedIdx, 'main.tex', 6);
  assert.ok(fwdOuter6 !== null);
  assert.equal(fwdOuter6.page, 1);
  assert.ok(
    Math.abs(fwdOuter6.rects[0].top - 124.8) < 3,
    `outer line 6 top=${fwdOuter6.rects[0].top}`,
  );

  const fwdInner3 = forwardSync(nestedIdx, 'main.tex', 3);
  assert.ok(fwdInner3 !== null);
  assert.equal(fwdInner3.page, 1);
  assert.ok(
    Math.abs(fwdInner3.rects[0].top - 136.8) < 3,
    `inner line 3 top=${fwdInner3.rects[0].top}`,
  );

  const invOuter = inverseSync(nestedIdx, 1, 158, 129);
  assert.ok(invOuter !== null);
  assert.equal(invOuter.line, 6);

  const invInner = inverseSync(nestedIdx, 1, 165, 141);
  assert.ok(invInner !== null);
  assert.equal(invInner.line, 3);
  assert.equal(invInner.exact, true);

  // Cyclic form placements terminate safely and respect node budget
  const cyclicV5 = [
    'SyncTeX Version:5',
    'Input:1:/home/web_user/project_dir/c.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '<1',
    `(1,2:0,${pt(12)}:${pt(100)},${pt(12)},0`,
    `x1,2:${pt(40)},=`,
    ')',
    'f2:0,0',
    '>',
    '<2',
    `(1,3:0,${pt(12)}:${pt(100)},${pt(12)},0`,
    `x1,3:${pt(40)},=`,
    ')',
    'f1:0,0',
    '>',
    '{1',
    `f1:${pt(50)},${pt(100)}`,
    '}1',
    'Postamble:',
  ].join('\n');
  const cycIdx = parseSyncTex(cyclicV5, '');
  assert.ok(cycIdx !== null);
  assert.ok(forwardSync(cycIdx, 'c.tex', 2) !== null);
  assert.ok(forwardSync(cycIdx, 'c.tex', 3) !== null);
  assert.equal(parseSyncTex(cyclicV5, '', 2), null);

  // Branching empty-form DAG charges placement visits to maxNodes (no exponential explosion)
  const dagLines = [
    'SyncTeX Version:5',
    'Input:1:/home/web_user/project_dir/dag.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
  ];
  for (let i = 0; i < 6; i++) {
    dagLines.push(`<${i}`);
    dagLines.push(`f${i + 1}:0,0`, `f${i + 1}:0,0`, `f${i + 1}:0,0`, `f${i + 1}:0,0`);
    dagLines.push('>');
  }
  dagLines.push('<6', '>');
  dagLines.push('{1', `(1,2:${pt(50)},${pt(100)}:${pt(100)},${pt(12)},0`, ')', 'f0:0,0', '}1', 'Postamble:');
  const dagSample = dagLines.join('\n');
  assert.equal(parseSyncTex(dagSample, '', 1), null);
  assert.equal(parseSyncTex(dagSample, '', 10), null);
  assert.equal(parseSyncTex(dagSample, '', 50), null);
});

test('Live Preview helpers: aux filtering/caps, user override, draft .bbl preservation, logs, and fingerprints', () => {
  // 1. Path filtering
  assert.equal(isCacheableAuxPath('diff.aux'), true);
  assert.equal(isCacheableAuxPath('./sections/ch1.aux'), true);
  assert.equal(isCacheableAuxPath('diff.bbl'), true);
  assert.equal(isCacheableAuxPath('diff.toc'), true);
  assert.equal(isCacheableAuxPath('diff.out'), true);
  assert.equal(isCacheableAuxPath('diff.lof'), true);
  assert.equal(isCacheableAuxPath('diff.lot'), true);
  assert.equal(isCacheableAuxPath('diff.nav'), true);
  assert.equal(isCacheableAuxPath('diff.snm'), true);
  assert.equal(isCacheableAuxPath('diff.vrb'), true);
  assert.equal(isCacheableAuxPath('main.tex'), false);
  assert.equal(isCacheableAuxPath('refs.bib'), false);
  assert.equal(isCacheableAuxPath('diff.pdf'), false);
  assert.equal(isCacheableAuxPath('diff.log'), false);
  assert.equal(isCacheableAuxPath('diff.bcf'), false);
  assert.equal(isCacheableAuxPath('diff.synctex.gz'), false);
  assert.equal(isCacheableAuxPath('/etc/diff.aux'), false);
  assert.equal(isCacheableAuxPath('../escape.aux'), false);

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
  const fp1 = computeBibFingerprint(
    [{ path: 'refs.bib', content: '@article{k1,title={One}}' }],
    '\\cite{k1}',
    'auto',
  );
  const fp2 = computeBibFingerprint(
    [{ path: 'refs.bib', content: '@article{k1,title={One}}' }],
    '\\cite{k2,k1}',
    'auto',
  );
  const fp3 = computeBibFingerprint(
    [{ path: 'refs.bib', content: '@article{k1,title={Two}}' }],
    '\\cite{k1}',
    'auto',
  );
  assert.notEqual(fp1, fp2);
  assert.notEqual(fp1, fp3);

  assert.equal(
    shouldPublishIntermediateLivePdf({
      targetRevision: 6,
      currentPdfRevision: 4,
      activeEngine: 'pdflatex',
      currentEngine: 'pdflatex',
      activeBibBackend: 'auto',
      currentBibBackend: 'auto',
      targetProjectGen: 2,
      currentProjectGen: 2,
    }),
    true,
  );
  assert.equal(
    shouldPublishIntermediateLivePdf({
      targetRevision: 4,
      currentPdfRevision: 4,
      activeEngine: 'pdflatex',
      currentEngine: 'pdflatex',
      activeBibBackend: 'auto',
      currentBibBackend: 'auto',
      targetProjectGen: 2,
      currentProjectGen: 2,
    }),
    false,
  );
  assert.equal(
    shouldPublishIntermediateLivePdf({
      targetRevision: 6,
      currentPdfRevision: 4,
      activeEngine: 'pdflatex',
      currentEngine: 'xelatex',
      activeBibBackend: 'auto',
      currentBibBackend: 'auto',
      targetProjectGen: 2,
      currentProjectGen: 2,
    }),
    false,
  );
  assert.equal(
    shouldPublishIntermediateLivePdf({
      targetRevision: 6,
      currentPdfRevision: 4,
      activeEngine: 'pdflatex',
      currentEngine: 'pdflatex',
      activeBibBackend: 'auto',
      currentBibBackend: 'auto',
      targetProjectGen: 2,
      currentProjectGen: 2,
      targetAuxGen: 1,
      currentAuxGen: 2,
    }),
    false,
  );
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
  const captureScriptPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../public/busytex-aux-capture.js',
  );
  const captureScriptSrc = readFileSync(captureScriptPath, 'utf8');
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
        PATH: {
          join: (a, b) => (a.endsWith('/') ? `${a}${b}` : `${a}/${b}`),
        },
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
  const captureScriptPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../public/busytex-aux-capture.js',
  );
  const captureScriptSrc = readFileSync(captureScriptPath, 'utf8');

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
          stat: (p) => mockA.pipeline.Module.then(() => null),
          isDir: (m) => (m & 0o170000) === 0o040000,
          isLink: () => false,
          isFile: (m) => (m & 0o170000) === 0o100000,
          readFile: (p) => encoder.encode(p.endsWith('.toc') ? 'toc!' : 'aux!'),
        },
        PATH: {
          join: (a, b) => (a.endsWith('/') ? `${a}${b}` : `${a}/${b}`),
        },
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
        PATH: {
          join: (a, b) => (a.endsWith('/') ? `${a}${b}` : `${a}/${b}`),
        },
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
  let readdirCallsC = 0;
  const memfsFiles = new Map();
  const rootNode = { name: '/', parent: null, mount: null, contents: {} };
  rootNode.parent = rootNode;
  const projMount = { mountpoint: '/proj', root: rootNode };
  rootNode.mount = projMount;
  const postedC = [];

  const MEMFS = {
    createNode(parent, name, mode) {
      const node = { name, parent, mode, mount: projMount };
      if (parent && parent.contents) {
        parent.contents[name] = node;
      }
      return node;
    },
    node_ops: {
      rename(oldNode, newDir, newName) {
        if (oldNode.parent && oldNode.parent.contents) {
          delete oldNode.parent.contents[oldNode.name];
        }
        if (newDir && newDir.contents) {
          newDir.contents[newName] = oldNode;
        }
        oldNode.name = newName;
        oldNode.parent = newDir;
      },
    },
    ops_table: {
      dir: {
        node: null,
      },
    },
  };
  MEMFS.ops_table.dir.node = { rename: MEMFS.node_ops.rename };

  const mockC = {
    pipeline: {
      project_dir: '/proj',
      Module: Promise.resolve({
        FS: {
          filesystems: { MEMFS },
          analyzePath: (p) => ({ exists: p === '/proj', object: p === '/proj' ? rootNode : null }),
          readdir: () => {
            readdirCallsC += 1;
            throw new Error('FS.readdir must not be called when MEMFS recorder is active');
          },
          lstat: (p) => {
            const rel = p.slice('/proj/'.length);
            const entry = memfsFiles.get(rel);
            if (!entry) throw new Error('ENOENT');
            return { mode: 0o100644, size: entry.byteLength };
          },
          isDir: (m) => (m & 0o170000) === 0o040000,
          isLink: () => false,
          isFile: (m) => (m & 0o170000) === 0o100000,
          readFile: (p) => memfsFiles.get(p.slice('/proj/'.length)),
        },
        PATH: {
          join: (a, b) => (a.endsWith('/') ? `${a}${b}` : `${a}/${b}`),
        },
      }),
      async compile() {
        const subDir = {
          name: 'sub',
          parent: rootNode,
          mode: 0o040755,
          mount: projMount,
          contents: {},
        };
        rootNode.contents.sub = subDir;
        const addFile = (parent, dirPrefix, name, contentStr) => {
          MEMFS.createNode(parent, name, 0o100644);
          const rel = dirPrefix ? `${dirPrefix}/${name}` : name;
          memfsFiles.set(rel, encoder.encode(contentStr));
        };
        addFile(rootNode, '', 'z_diff.aux', 'main-aux');
        addFile(rootNode, '', 'z_diff.toc', 'main-toc');
        const tmpNode = MEMFS.createNode(subDir, 'temp.txt', 0o100644);
        MEMFS.node_ops.rename(tmpNode, subDir, 'renamed.bbl');
        memfsFiles.set('sub/renamed.bbl', encoder.encode('bbl-bytes'));
        for (let i = 0; i < 20_000; i++) {
          const name = `z_flat_${String(i).padStart(5, '0')}.aux`;
          addFile(rootNode, '', name, 'flat');
        }
        return { success: true };
      },
    },
    onmessage: null,
    postMessage: (msg) => {
      postedC.push(msg);
    },
  };
  mockC.self = mockC;

  runInNewContext(captureScriptSrc, mockC);
  await mockC.pipeline.compile();
  await mockC.onmessage({
    data: {
      difftexr_read_aux_files: {
        requestId: 3,
        maxFiles: 32,
        maxTotalBytes: 4 * 1024 * 1024,
        mainTexPath: 'z_diff.tex',
      },
    },
  });

  assert.equal(readdirCallsC, 0);
  assert.equal(postedC.length, 1);
  assert.equal(postedC[0].truncated, true);
  assert.equal(postedC[0].difftexr_aux_files.length, 32);
  const pathsC = Array.from(postedC[0].difftexr_aux_files, (f) => String(f.path));
  assert.equal(pathsC.includes('z_diff.aux'), true);
  assert.equal(pathsC.includes('z_diff.toc'), true);
  assert.equal(pathsC.includes('sub/renamed.bbl'), true);
});

test('Live Preview turn-10 fixes: MEMFS directory rename tracking and TexCompiler aux-loader timeout recovery', async () => {
  // Part A: Directory renames, nested directory moves, unlinks, and overwrites in busytex-aux-capture.js
  const captureScriptPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../public/busytex-aux-capture.js',
  );
  const captureScriptSrc = readFileSync(captureScriptPath, 'utf8');

  let readdirCalls = 0;
  const rootNode = { name: '/', parent: null, mode: 0o040755, mount: null, contents: {} };
  rootNode.parent = rootNode;
  const projMount = { mountpoint: '/proj', root: rootNode };
  rootNode.mount = projMount;

  const MEMFS = {
    createNode(parent, name, mode) {
      const node = {
        name,
        parent,
        mode,
        mount: projMount,
        contents: (mode & 0o170000) === 0o040000 ? {} : new Uint8Array(0),
      };
      if (parent && parent.contents) {
        parent.contents[name] = node;
      }
      return node;
    },
    node_ops: {
      rename(oldNode, newDir, newName) {
        if (oldNode.parent && oldNode.parent.contents && oldNode.parent.contents[oldNode.name] === oldNode) {
          delete oldNode.parent.contents[oldNode.name];
        }
        newDir.contents[newName] = oldNode;
        oldNode.name = newName;
      },
    },
    ops_table: {
      dir: {
        node: null,
      },
    },
  };
  MEMFS.ops_table.dir.node = { rename: MEMFS.node_ops.rename };

  const fsRename = (oldNode, newDir, newName) => {
    MEMFS.node_ops.rename(oldNode, newDir, newName);
    oldNode.parent = newDir;
  };
  const fsUnlink = (parent, name) => {
    delete parent.contents[name];
  };
  const lookupRelNode = (full) => {
    const clean = full.replace(/^\/proj\/?/, '');
    if (!clean) return rootNode;
    let cur = rootNode;
    for (const seg of clean.split('/')) {
      if (!cur || !cur.contents || typeof cur.contents !== 'object') return null;
      cur = cur.contents[seg] ?? null;
    }
    return cur;
  };

  const posted = [];
  const decoder = new TextDecoder();
  const mockMemfsWorker = {
    pipeline: {
      project_dir: '/proj',
      Module: Promise.resolve({
        FS: {
          filesystems: { MEMFS },
          analyzePath: (p) => {
            const obj = lookupRelNode(p);
            return { exists: Boolean(obj), object: obj };
          },
          readdir: () => {
            readdirCalls += 1;
            throw new Error('FS.readdir must not be called when MEMFS recorder is active');
          },
          lstat: (p) => {
            const node = lookupRelNode(p);
            if (!node) throw new Error(`ENOENT: ${p}`);
            const size = node.contents instanceof Uint8Array ? node.contents.byteLength : 0;
            return { mode: node.mode, size };
          },
          isDir: (m) => (m & 0o170000) === 0o040000,
          isLink: (m) => (m & 0o170000) === 0o120000,
          isFile: (m) => (m & 0o170000) === 0o100000,
          readFile: (p) => {
            const node = lookupRelNode(p);
            if (!node || !(node.contents instanceof Uint8Array)) throw new Error(`ENOENT: ${p}`);
            return node.contents;
          },
        },
        PATH: {
          join: (a, b) => (a.endsWith('/') ? `${a}${b}` : `${a}/${b}`),
        },
      }),
      async compile() {
        // 1. Create old_dir/chapter.aux, rename old_dir -> new_dir, then move new_dir -> nested/moved_dir
        const oldDir = MEMFS.createNode(rootNode, 'old_dir', 0o040755);
        const chapterAux = MEMFS.createNode(oldDir, 'chapter.aux', 0o100644);
        chapterAux.contents = encoder.encode('chapter-aux');
        const nestedDir = MEMFS.createNode(rootNode, 'nested', 0o040755);
        const newDir = MEMFS.createNode(rootNode, 'new_dir', 0o040755);
        // Empty newDir doesn't exist for rename unless unlinked first; mimic fresh rename to unused name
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
    },
    onmessage: null,
    postMessage: (msg) => {
      posted.push(msg);
    },
  };
  mockMemfsWorker.self = mockMemfsWorker;

  runInNewContext(captureScriptSrc, mockMemfsWorker);
  await mockMemfsWorker.pipeline.compile();
  await mockMemfsWorker.onmessage({
    data: {
      difftexr_read_aux_files: {
        requestId: 101,
        maxFiles: 32,
        maxTotalBytes: 4 * 1024 * 1024,
        mainTexPath: 'main.tex',
      },
    },
  });

  assert.equal(readdirCalls, 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].truncated, false);
  const capturedMap = new Map(
    Array.from(posted[0].difftexr_aux_files, (f) => [String(f.path), decoder.decode(f.bytes)]),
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
      let initialized = false;
      let terminated = false;

      if (idx === 1) {
        const worker = {
          onmessage: null,
          postMessage: () => {
            // Hang past 30ms timeout, then emit a late untagged { exception } at 55ms
            const t = setTimeout(() => {
              worker.onmessage?.({ data: { exception: 'late importScripts failure' } });
            }, 55);
            lateTimers.push(t);
          },
        };
        const runner = {
          worker,
          isInitialized: () => initialized && !terminated,
          initialize: async () => {
            initialized = true;
          },
          terminate: () => {
            terminated = true;
            session1Terminated = true;
          },
        };
        const tool = {
          compile: async () => {
            tool1CompileCalls += 1;
            return { success: true, pdf: validPdf, logs: [], log: '', exitCode: 0 };
          },
        };
        return { runner, pdflatex: tool, xelatex: tool };
      }

      const worker = {
        onmessage: null,
        postMessage: () => {
          worker2PostCalls += 1;
        },
      };
      const runner = {
        worker,
        isInitialized: () => initialized && !terminated,
        initialize: async () => {
          await new Promise((r) => setTimeout(r, 45));
          if (!terminated) initialized = true;
        },
        terminate: () => {
          terminated = true;
        },
      };
      const tool = {
        compile: async () => {
          tool2CompileCalls += 1;
          await new Promise((r) => setTimeout(r, 45));
          return { success: true, pdf: validPdf, logs: [], log: '', exitCode: 0 };
        },
      };
      return { runner, pdflatex: tool, xelatex: tool };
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
    createRunnerSession: () => {
      let initialized = false;
      const worker = {
        onmessage: null,
        postMessage: () => {
          queueMicrotask(() => {
            worker.onmessage?.({ data: { exception: '404 Not Found' } });
          });
        },
      };
      const runner = {
        worker,
        isInitialized: () => initialized,
        initialize: async () => {
          initialized = true;
        },
        terminate: () => {
          nonTimeoutTerminated = true;
        },
      };
      const tool = {
        compile: async () => {
          nonTimeoutCompileCalls += 1;
          return { success: true, pdf: validPdf, logs: [], log: '', exitCode: 0 };
        },
      };
      return { runner, pdflatex: tool, xelatex: tool };
    },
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
      let initialized = false;
      let terminated = false;
      const worker = {
        onmessage: null,
        postMessage: () => {},
      };
      const runner = {
        worker,
        isInitialized: () => initialized && !terminated,
        initialize: async () => {
          if (idx === 1) {
            initialized = true;
            return;
          }
          await new Promise((r) => {
            cancelTimer = setTimeout(r, 200);
          });
          if (!terminated) initialized = true;
        },
        terminate: () => {
          terminated = true;
          if (idx === 2) cancelSession2Terminated = true;
        },
      };
      const tool = {
        compile: async () => ({ success: true, pdf: validPdf, logs: [], log: '', exitCode: 0 }),
      };
      return { runner, pdflatex: tool, xelatex: tool };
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
                      req.result = {
                        key,
                        continue: () => queueMicrotask(step),
                      };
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
              this.onmessage?.({
                data: { exit_code: 0, pdf: validPdf, log: '', logs: [] },
              });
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
    const compiler4 = new TexCompiler({
      initTimeoutMs: 40,
      initRetryDelayMs: 60,
      initRetries: 2,
    });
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
    const compiler5 = new TexCompiler({
      initTimeoutMs: 30,
      initRetryDelayMs: 15,
      initRetries: 1,
    });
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
    assert.deepEqual(deletedKeys.sort(), [
      'metadata/texlive-extra.data',
      'package/texlive-extra.data/a',
    ]);
    assert.deepEqual(metadataKeys, ['metadata/other.data']);
    assert.deepEqual(packageKeys, ['package/other.data/b']);
    compiler5.dispose();

    // Scenario 6: Denied browser storage access (SecurityError) is nonfatal during preflight
    resetCounters();
    scenario = 'denied-storage';
    const securityErr = Object.assign(new Error('Storage access is denied'), {
      name: 'SecurityError',
    });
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
  const captureScriptPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../public/busytex-aux-capture.js',
  );
  const captureScriptSrc = readFileSync(captureScriptPath, 'utf8');

  let readdirCalls = 0;
  const rootNode = { name: '/', parent: null, mode: 0o040755, mount: null, contents: {} };
  rootNode.parent = rootNode;
  const projMount = { mountpoint: '/proj', root: rootNode };
  rootNode.mount = projMount;

  const MEMFS = {
    createNode(parent, name, mode) {
      const node = {
        name,
        parent,
        mode,
        mount: projMount,
        contents: (mode & 0o170000) === 0o040000 ? {} : new Uint8Array(0),
      };
      if (parent && parent.contents) {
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

  const lookupRelNode = (full) => {
    const clean = full.replace(/^\/proj\/?/, '');
    if (!clean) return rootNode;
    let cur = rootNode;
    for (const seg of clean.split('/')) {
      if (!cur || !cur.contents || typeof cur.contents !== 'object') return null;
      cur = cur.contents[seg] ?? null;
    }
    return cur;
  };

  const posted = [];
  const mockWorker = {
    pipeline: {
      project_dir: '/proj',
      Module: Promise.resolve({
        FS: {
          filesystems: { MEMFS },
          analyzePath: (p) => {
            const obj = lookupRelNode(p);
            return { exists: Boolean(obj), object: obj };
          },
          readdir: () => {
            readdirCalls += 1;
            const out = [];
            for (const name of Object.keys(rootNode.contents)) {
              out.push(name);
            }
            return out;
          },
          lstat: (p) => {
            const node = lookupRelNode(p);
            if (!node) throw new Error(`ENOENT: ${p}`);
            return {
              mode: node.mode,
              size: node.contents instanceof Uint8Array ? node.contents.byteLength : 0,
            };
          },
          isDir: (m) => (m & 0o170000) === 0o040000,
          isLink: () => false,
          isFile: (m) => (m & 0o170000) === 0o100000,
          readFile: (p) => lookupRelNode(p).contents,
        },
        PATH: { join: (a, b) => (a.endsWith('/') ? `${a}${b}` : `${a}/${b}`) },
      }),
      async compile() {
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
    },
    onmessage: null,
    postMessage: (msg) => {
      posted.push(msg);
    },
  };
  mockWorker.self = mockWorker;
  runInNewContext(captureScriptSrc, mockWorker);

  await mockWorker.pipeline.compile();
  await mockWorker.onmessage({
    data: {
      difftexr_read_aux_files: {
        requestId: 1,
        maxFiles: 32,
        maxTotalBytes: 4 * 1024 * 1024,
        mainTexPath: 'main.tex',
      },
    },
  });
  assert.equal(readdirCalls, 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].truncated, false);
  assert.deepEqual(
    Array.from(posted[0].difftexr_aux_files, (f) => String(f.path)),
    ['kept.aux'],
  );

  // Second read without another compile falls back to walk() because lastCompileRecord was released
  await mockWorker.onmessage({
    data: {
      difftexr_read_aux_files: {
        requestId: 2,
        maxFiles: 32,
        maxTotalBytes: 4 * 1024 * 1024,
        mainTexPath: 'main.tex',
      },
    },
  });
  assert.equal(readdirCalls, 1);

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

  // Run GC probe in-process when --expose-gc is active; otherwise spawn a subprocess with --expose-gc.
  if (typeof globalThis.gc === 'function') {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const runProbe = new AsyncFunction('assert', 'runInNewContext', 'src', gcProbeBody);
    await runProbe(assert, runInNewContext, captureScriptSrc);
  } else {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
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

function loadWorkerPreambleTools() {
  const captureScriptPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../public/busytex-aux-capture.js',
  );
  const src = readFileSync(captureScriptPath, 'utf8');
  const sandbox = {
    TextEncoder,
    TextDecoder,
    Uint8Array,
    WeakMap,
    WeakSet,
    WeakRef,
    Map,
    Set,
    BigInt,
    postMessage() {},
  };
  sandbox.self = sandbox;
  runInNewContext(src, sandbox);
  return sandbox.__difftexrPreambleTools;
}

test('Precompiled preamble planning: TeX-aware split, safety checks, recorder parsing, and padding', () => {
  assert.equal(LIVE_DIFF_DEBOUNCE_MS, 50);
  assert.equal(LIVE_DRAFT_COMPILE_DEBOUNCE_MS, 0);
  assert.equal(LIVE_SHARPEN_IDLE_MS, 280);
  const tools = loadWorkerPreambleTools();
  assert.ok(tools);
  const {
    MAX_PREAMBLE_BYTES,
    stripTexLineComments,
    findDocumentBeginOffset,
    hasUnsafePreambleConstruct,
    isUnsafeLoadedDependencyContent,
    parseFlsRecorder,
    extractPreambleWarningLog,
    extractPrecompiledPreamblePlan,
  } = tools;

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
    'LaTeX Font Warning: Font shape `OT1/nosuchfont/m/n\' undefined',
    '(Font)              using `OT1/cmr/m/n\' instead on input line 2.',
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
  const captureScriptPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../public/busytex-aux-capture.js',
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

    const makeDirNode = (parent, name, mount) => ({
      name,
      parent,
      mode: 0o040755,
      mount,
      contents: {},
    });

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
        return {
          mode: rec.node.mode,
          size: rec.kind === 'file' ? rec.data.byteLength : 0,
        };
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
      data_package_resolver: {
        data_packages_js: [],
        async resolve() { return {}; },
      },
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

      if (docBehavior === 'ini-throw-exit') {
        throw new FakeExitStatus(1);
      }
      if (docBehavior === 'ini-throw-trap') {
        throw new WebAssembly.RuntimeError('Aborted(unreachable)');
      }
      if (docBehavior === 'dump-fail') {
        FS.writeFile(`${outDir}/${job}.log`, '! Emergency stop.');
        return { exit_code: 1, stdout: '! Emergency stop.', stderr: '' };
      }

      const flsLines = [
        `PWD ${cwd}`,
        `INPUT ${preFile}`,
        `OUTPUT ${outDir}/${job}.log`,
      ];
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
      flsLines.push(`OUTPUT ${outDir}/${job}.fmt`);
      flsLines.push(`OUTPUT ${outDir}/${job}.fls`);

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
      // Simulate creating 135 aux files (> MAX_RECORDED_AUX = 128) on pass 1 so rec.overflow triggers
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
  // 1st compile builds fmt + pass1 + pass2 = 3 cmds (-ini, pdflatex, pdflatex)
  assert.equal(observedCmds.filter((c) => c.startsWith('pdflatex ')).length, 2);
  // Heap restored & tail zeroed!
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
  // Preamble warning is preserved in final TeX log!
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
      let initialized = false;
      const worker = {
        onmessage: null,
        postMessage: (msg) => {
          workerMessages.push(msg);
          if (msg.load_shell_handler_script) {
            queueMicrotask(() => {
              worker.onmessage?.({ data: { shell_handler_script_loaded: msg.load_shell_handler_script } });
            });
          } else if (msg.difftexr_read_aux_files) {
            queueMicrotask(() => {
              worker.onmessage?.({
                data: {
                  requestId: msg.difftexr_read_aux_files.requestId,
                  difftexr_aux_files: [],
                  truncated: false,
                },
              });
            });
          }
        },
      };
      const runner = {
        worker,
        isInitialized: () => initialized,
        initialize: async () => { initialized = true; },
        terminate: () => {},
      };
      const tool = {
        compile: async () => ({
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
      };
      return { runner, pdflatex: tool, xelatex: tool };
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
    createRunnerSession: () => {
      let initialized = false;
      const worker = {
        onmessage: null,
        postMessage: (msg) => {
          fallbackWorkerMsgs.push(msg);
          if (msg.load_shell_handler_script) {
            queueMicrotask(() => {
              worker.onmessage?.({ data: { exception: 'hook load failed' } });
            });
          }
        },
      };
      const runner = {
        worker,
        isInitialized: () => initialized,
        initialize: async () => { initialized = true; },
        terminate: () => {},
      };
      const tool = {
        compile: async () => ({
          success: true,
          pdf: validPdf,
          log: '',
          exitCode: 0,
          logs: [{ cmd: 'pdflatex diff.tex', log: '', stdout: '', stderr: '', exit_code: 0 }],
        }),
      };
      return { runner, pdflatex: tool, xelatex: tool };
    },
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


test('synctex-text: normalizeMatchKey handles ligatures, quotes, diacritics, and special Latin letters', () => {
  assert.equal(normalizeMatchKey('\uFB00\uFB01\uFB02\uFB03\uFB04\uFB05\uFB06'), 'fffiflffifflstst');
  assert.equal(normalizeMatchKey('author\u2019s'), "author's");
  assert.equal(normalizeMatchKey("author's"), "author's");
  assert.equal(normalizeMatchKey("'quoted'"), 'quoted');
  assert.equal(normalizeMatchKey('caf\u00e9'), 'cafe');
  assert.equal(normalizeMatchKey('Erd\u0151s'), 'erdos');
  assert.equal(normalizeMatchKey('na\u00efve'), 'naive');
  assert.equal(normalizeMatchKey('Stra\u00dfe'), 'strasse');
  assert.equal(normalizeMatchKey('\u0141\u00f3d\u017a'), 'lodz');
  assert.equal(normalizeMatchKey('\u00e6ro-\u0153uvre'), 'aerooeuvre');
  assert.equal(normalizeMatchKey('difftexr!'), 'difftexr');
});

test('synctex-text: tokenizeLatexLine tracks exact columns, comments, accents, wrappers, logos, and cite/ref macros', () => {
  const line = 'Use \\DIFadd{caf\\\'e} and \\textbf{Erd\\H{o}s} in \\LaTeX{} \\cite[p.~5]{knuth1984} 50\\% faster % ignored';
  const toks = tokenizeLatexLine(line, 12);

  assert.deepEqual(
    toks.map((t) => ({
      text: t.text,
      norm: t.norm,
      slice: line.slice(t.startCol, t.endCol),
      kind: t.kind,
      line: t.line,
    })),
    [
      { text: 'Use', norm: 'use', slice: 'Use', kind: 'word', line: 12 },
      { text: "caf\\'e", norm: 'cafe', slice: "caf\\'e", kind: 'word', line: 12 },
      { text: 'and', norm: 'and', slice: 'and', kind: 'word', line: 12 },
      { text: 'Erd\\H{o}s', norm: 'erdos', slice: 'Erd\\H{o}s', kind: 'word', line: 12 },
      { text: 'in', norm: 'in', slice: 'in', kind: 'word', line: 12 },
      { text: 'LaTeX', norm: 'latex', slice: '\\LaTeX{}', kind: 'word', line: 12 },
      {
        text: '\\cite[p.~5]{knuth1984}',
        norm: '',
        slice: '\\cite[p.~5]{knuth1984}',
        kind: 'macro',
        line: 12,
      },
      { text: '50', norm: '50', slice: '50', kind: 'number', line: 12 },
      { text: 'faster', norm: 'faster', slice: 'faster', kind: 'word', line: 12 },
    ],
  );

  // Escaped backslash before % DOES start comment; escaped \% does NOT
  const commentToks = tokenizeLatexLine('one 100\\% two\\\\%comment here');
  assert.deepEqual(
    commentToks.map((t) => t.norm),
    ['one', '100', 'two'],
  );

  // Accents, discretionary hyphen, special letters, dashes, decimals, math
  const richLine =
    'Stra\\ss e na\\"\\i ve Gar\\c{c}on \\v{S}koda algo\\-rithm caf{\\\'e} syntax-aware milliseconds---fast 3.14 $x = \\frac{a + 1}{b}$';
  const richToks = tokenizeLatexLine(richLine);
  assert.deepEqual(
    richToks.map((t) => [t.norm, t.kind, richLine.slice(t.startCol, t.endCol)]),
    [
      ['strasse', 'word', 'Stra\\ss e'],
      ['naive', 'word', 'na\\"\\i ve'],
      ['garcon', 'word', 'Gar\\c{c}on'],
      ['skoda', 'word', '\\v{S}koda'],
      ['algorithm', 'word', 'algo\\-rithm'],
      ['cafe', 'word', "caf{\\'e}"],
      ['syntax', 'word', 'syntax'],
      ['aware', 'word', 'aware'],
      ['milliseconds', 'word', 'milliseconds'],
      ['fast', 'word', 'fast'],
      ['314', 'number', '3.14'],
      ['x', 'word', 'x'],
      ['a', 'word', 'a'],
      ['1', 'number', '1'],
      ['b', 'word', 'b'],
    ],
  );

  // Sectioning, wrappers, metadata skipping, item, DIFdel, unclosed brace
  const structural =
    '\\documentclass[11pt]{article}\\usepackage{amsmath}\\label{sec:a}\\section*[Short]{Full Title} \\DIFaddbegin\\DIFdel{old}\\DIFdelend \\textcolor{red}{warn} \\href{https://x.y}{link} \\url{https://a.b} \\fcolorbox{k}{y}{box} \\parbox[t]{2in}{inside} \\item[Note:] done \\begin{figure}[htbp]\\includegraphics[width=1in]{fig.png}\\end{figure}';
  assert.deepEqual(
    tokenizeLatexLine(structural).map((t) => t.norm),
    ['full', 'title', 'old', 'warn', 'link', 'https', 'a', 'b', 'box', 'inside', 'note', 'done'],
  );

  // Multiline unclosed wrapper brace still extracts line tokens
  const unclosed = tokenizeLatexLine('\\DIFadd{partial sentence continues');
  assert.deepEqual(
    unclosed.map((t) => [t.norm, t.startCol, t.endCol]),
    [
      ['partial', 8, 15],
      ['sentence', 16, 24],
      ['continues', 25, 34],
    ],
  );
});

test('synctex-text: buildPdfTextWords handles ligatures, LaTeX glyph baselines, gutters, punctuation splits, and hyphenation', () => {
  const pageData = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      // Line 0: "\uFB01le" + whitespace span + "author\u2019s" + "milliseconds\u2014fast" + "\LaTeX" + "algo-"
      { str: '\uFB01le', left: 50, top: 90, width: 16, height: 10, baselineY: 98, hasEOL: false },
      { str: ' ', left: 66, top: 90, width: 1.5, height: 10, baselineY: 98, hasEOL: false },
      { str: 'author\u2019s', left: 67.5, top: 90, width: 35, height: 10, baselineY: 98, hasEOL: false },
      { str: 'milliseconds\u2014fast', left: 108, top: 90, width: 70, height: 10, baselineY: 98, hasEOL: false },
      // \LaTeX with raised A and lowered E
      { str: 'L', left: 184, top: 90, width: 6, height: 10, baselineY: 98, hasEOL: false },
      { str: 'A', left: 188.5, top: 88.5, width: 5, height: 7, baselineY: 95.5, hasEOL: false },
      { str: 'T', left: 193, top: 90, width: 6, height: 10, baselineY: 98, hasEOL: false },
      { str: 'E', left: 198.5, top: 92, width: 6, height: 10, baselineY: 100.2, hasEOL: false },
      { str: 'X', left: 204, top: 90, width: 6, height: 10, baselineY: 98, hasEOL: false },
      // Hyphenated word at end of left column segment
      { str: 'algo-', left: 216, top: 90, width: 22, height: 10, baselineY: 98, hasEOL: false },
      // Large gutter gap to second column on same visual line
      { str: 'RightCol', left: 320, top: 90, width: 42, height: 10, baselineY: 98, hasEOL: true },
      // Line 1: continuation "rithm" + decimal "3.14" + "1." + citation "[1]"
      { str: 'rithm', left: 50, top: 102, width: 24, height: 10, baselineY: 110, hasEOL: false },
      { str: '3.14', left: 80, top: 102, width: 18, height: 10, baselineY: 110, hasEOL: false },
      { str: '1.', left: 104, top: 102, width: 8, height: 10, baselineY: 110, hasEOL: false },
      { str: '[1]', left: 118, top: 102, width: 12, height: 10, baselineY: 110, hasEOL: false },
      // Line 2: em-dash at line end MUST NOT hyphen-join next line
      { str: 'word\u2014', left: 50, top: 114, width: 25, height: 10, baselineY: 122, hasEOL: true },
      { str: 'next', left: 50, top: 126, width: 20, height: 10, baselineY: 134, hasEOL: true },
    ],
  };

  const words = buildPdfTextWords(pageData);
  assert.deepEqual(
    words.map((w) => [w.text, w.norm, w.lineIndex, w.gutterBefore]),
    [
      ['file', 'file', 0, false],
      ["author's", "author's", 0, false],
      ['milliseconds', 'milliseconds', 0, false],
      ['fast', 'fast', 0, false],
      ['LATEX', 'latex', 0, false],
      ['algo', 'algo', 0, false],
      ['RightCol', 'rightcol', 0, true],
      ['rithm', 'rithm', 1, false],
      ['3.14', '314', 1, false],
      ['1', '1', 1, false],
      ['1', '1', 1, false],
      ['word', 'word', 2, false],
      ['next', 'next', 3, false],
    ],
  );

  // Every word has charXs of length text.length + 1 and monotonic X bounds
  for (const w of words) {
    assert.equal(w.charXs.length, w.text.length + 1);
    for (let i = 1; i < w.charXs.length; i++) {
      assert.ok(w.charXs[i] >= w.charXs[i - 1]);
    }
  }

  // Ligature charXs subdivided cleanly across f, i, l, e
  const fileWord = words[0];
  assert.equal(fileWord.charXs[0], 50);
  assert.equal(fileWord.charXs[4], 66);
  assert.ok(fileWord.charXs[1] > 50 && fileWord.charXs[2] > fileWord.charXs[1]);

  // Cross-line hyphenation linked cleanly between algo (idx 5) and rithm (idx 7)
  const algoWord = words[5];
  const rithmWord = words[7];
  assert.equal(algoWord.endsWithHyphen, true);
  assert.equal(algoWord.splitPartnerIndex, rithmWord.wordIndex);
  assert.equal(algoWord.splitJoinedNorm, 'algorithm');
  assert.equal(algoWord.splitPrefixLen, 4);
  assert.equal(rithmWord.endsWithHyphen, undefined);
  assert.equal(rithmWord.splitPartnerIndex, algoWord.wordIndex);
  assert.equal(rithmWord.splitJoinedNorm, 'algorithm');
  assert.equal(rithmWord.splitPrefixLen, 4);

  // Em-dash line end NOT treated as hyphenated word split
  const dashWord = words[11];
  assert.equal(dashWord.endsWithHyphen, undefined);
  assert.equal(dashWord.splitJoinedNorm, undefined);
});

test('synctex-text: refineForwardSyncTarget handles exact words, duplicates, hyphenation, citations, and single-box fallback', () => {
  // Empty rects -> null
  assert.equal(refineForwardSyncTarget([], null, 'hello', 2), null);

  // Missing pageTextData -> single-box fallback picks one rect proportionally
  const multiRects = [
    { left: 50, top: 100, width: 200, height: 12 },
    { left: 50, top: 114, width: 100, height: 12 },
  ];
  const lineForFallback = 'a'.repeat(60);
  const fbLate = refineForwardSyncTarget(multiRects, null, lineForFallback, 50);
  assert.ok(fbLate);
  assert.equal(fbLate.matchedWord, false);
  assert.equal(fbLate.viewportRect.top, 114);
  assert.ok(fbLate.caret.x > 50 && fbLate.caret.x <= 150);

  // Duplicate word disambiguation, citation matching, and hyphenated caret positioning
  const pageData = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'We compare fast alignment and fast', left: 50, top: 100, width: 180, height: 10, baselineY: 108, hasEOL: false },
      { str: 'rendering [1] using algo-', left: 234, top: 100, width: 120, height: 10, baselineY: 108, hasEOL: true },
      { str: 'rithm design.', left: 50, top: 114, width: 65, height: 10, baselineY: 122, hasEOL: true },
    ],
  };
  const srcLine = 'We compare \\DIFadd{fast} alignment and fast rendering \\cite{knuth} using algorithm design.';
  const syncRects = [
    { left: 48, top: 98, width: 310, height: 14 },
    { left: 48, top: 112, width: 70, height: 14 },
  ];

  // First "fast" inside \DIFadd{fast}, caret at 's' (offset 2 inside "fast")
  const colFirstFast = srcLine.indexOf('fast') + 2;
  const fwdFirst = refineForwardSyncTarget(syncRects, pageData, srcLine, colFirstFast);
  assert.ok(fwdFirst);
  assert.equal(fwdFirst.matchedWord, true);
  assert.equal(fwdFirst.matchedText, 'fast');

  // Second "fast" (after "and") must land further right than first "fast"
  const colSecondFast = srcLine.lastIndexOf('fast') + 2;
  const fwdSecond = refineForwardSyncTarget(syncRects, pageData, srcLine, colSecondFast);
  assert.ok(fwdSecond);
  assert.equal(fwdSecond.matchedWord, true);
  assert.equal(fwdSecond.matchedText, 'fast');
  assert.ok(fwdSecond.viewportRect.left > fwdFirst.viewportRect.left + 40);
  assert.ok(fwdSecond.caret.x > fwdSecond.viewportRect.left && fwdSecond.caret.x < fwdSecond.viewportRect.left + fwdSecond.viewportRect.width);

  // Cursor inside \cite{knuth} highlights "1" from [1]
  const colCite = srcLine.indexOf('\\cite{knuth}') + 3;
  const fwdCite = refineForwardSyncTarget(syncRects, pageData, srcLine, colCite);
  assert.ok(fwdCite);
  assert.equal(fwdCite.matchedWord, true);
  assert.equal(fwdCite.matchedText, '1');

  // Cursor in second half of "algorithm" targets "rithm" on line 1
  const colAlgoSecond = srcLine.indexOf('algorithm') + 7;
  const fwdAlgo2 = refineForwardSyncTarget(syncRects, pageData, srcLine, colAlgoSecond);
  assert.ok(fwdAlgo2);
  assert.equal(fwdAlgo2.matchedWord, true);
  assert.equal(fwdAlgo2.matchedText, 'rithm');
  assert.ok(fwdAlgo2.viewportRect.top >= 112);

  // Cursor in first half of "algorithm" targets "algo" on line 0
  const colAlgoFirst = srcLine.indexOf('algorithm') + 1;
  const fwdAlgo1 = refineForwardSyncTarget(syncRects, pageData, srcLine, colAlgoFirst);
  assert.ok(fwdAlgo1);
  assert.equal(fwdAlgo1.matchedWord, true);
  assert.equal(fwdAlgo1.matchedText, 'algo');
  assert.ok(fwdAlgo1.viewportRect.top < 110);

  // Unmatched math line -> falls back cleanly to single box
  const mathFallback = refineForwardSyncTarget(syncRects, pageData, '$\\sum_{i=1}^n \\alpha_i$', 5);
  assert.ok(mathFallback);
  assert.equal(mathFallback.matchedWord, false);
});

test('synctex-text: refineInverseSyncTarget resolves words, accents, cross-line hyphenation, citations, DIFdel fallback, and keyboard/empty fallbacks', () => {
  const sourceFile = [
    '\\section{Results}',
    '  We cite \\cite[p.~5]{knuth1984} and analyze',
    '  Erd\\H{o}s algorithm with \\DIFadd{fast} alignment and fast rendering.',
    '   ',
  ].join('\n');

  const pageData = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'We cite [1] and analyze', left: 50, top: 100, width: 120, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Erd\u0151s algo-', left: 50, top: 114, width: 60, height: 10, baselineY: 122, hasEOL: true },
      { str: 'rithm with fast alignment and fast rendering.', left: 50, top: 128, width: 220, height: 10, baselineY: 136, hasEOL: true },
    ],
  };

  const words = buildPdfTextWords(pageData);
  const findWord = (norm, occurrence = 0) => {
    let seen = 0;
    for (const w of words) {
      if (w.norm === norm) {
        if (seen === occurrence) return w;
        seen++;
      }
    }
    throw new Error(`Missing word ${norm}#${occurrence}`);
  };

  // Click on "Erdős" when SyncTeX line is off by -1 (line 2 instead of 3)
  const erdos = findWord('erdos');
  const invErdos = refineInverseSyncTarget(
    pageData,
    erdos.left + erdos.width * 0.5,
    erdos.top + erdos.height * 0.5,
    sourceFile,
    2,
  );
  assert.equal(invErdos.matchedWord, true);
  assert.equal(invErdos.line, 3);
  assert.equal(sourceFile.split('\n')[2].slice(invErdos.fromCol, invErdos.toCol), 'Erd\\H{o}s');
  assert.ok(invErdos.clickedWordRect);
  assert.ok(invErdos.clickedCaret);

  // Click on second half "rithm" of cross-line hyphenated "algo-rithm"
  const rithm = findWord('rithm');
  const invRithm = refineInverseSyncTarget(
    pageData,
    rithm.charXs[2], // 't' inside "rithm" -> char index 6 in "algorithm"
    rithm.top + rithm.height * 0.5,
    sourceFile,
    3,
  );
  assert.equal(invRithm.matchedWord, true);
  assert.equal(invRithm.line, 3);
  assert.equal(sourceFile.split('\n')[2].slice(invRithm.fromCol, invRithm.toCol), 'algorithm');
  assert.ok(invRithm.cursorCol > invRithm.fromCol + 4 && invRithm.cursorCol < invRithm.toCol);

  // Click on second "fast" selects the second "fast", not the one inside \DIFadd{fast}
  const secondFast = findWord('fast', 1);
  const invFast2 = refineInverseSyncTarget(
    pageData,
    secondFast.left + secondFast.width * 0.5,
    secondFast.top + secondFast.height * 0.5,
    sourceFile,
    3,
  );
  assert.equal(invFast2.matchedWord, true);
  assert.equal(invFast2.line, 3);
  assert.equal(invFast2.fromCol, sourceFile.split('\n')[2].lastIndexOf('fast'));

  // Click on citation "1" inside [1] selects \cite[p.~5]{knuth1984}
  const citeNum = findWord('1');
  const invCite = refineInverseSyncTarget(
    pageData,
    citeNum.left + citeNum.width * 0.5,
    citeNum.top + citeNum.height * 0.5,
    sourceFile,
    2,
  );
  assert.equal(invCite.matchedWord, true);
  assert.equal(invCite.line, 2);
  assert.equal(sourceFile.split('\n')[1].slice(invCite.fromCol, invCite.toCol), '\\cite[p.~5]{knuth1984}');

  // \DIFdel absent-word context fallback: PDF shows "the deleted word" while source has "the word" or replacement
  const delPdf = {
    pageNum: 1,
    viewportWidth: 400,
    viewportHeight: 400,
    spans: [{ str: 'the deleted word', left: 50, top: 50, width: 100, height: 10, baselineY: 58, hasEOL: true }],
  };
  const deletedWord = buildPdfTextWords(delPdf)[1];
  const newTexDeleted = '  the word remains';
  const invDeleted = refineInverseSyncTarget(
    delPdf,
    deletedWord.left + deletedWord.width * 0.5,
    deletedWord.top + deletedWord.height * 0.5,
    newTexDeleted,
    1,
  );
  assert.equal(invDeleted.matchedWord, false);
  assert.equal(invDeleted.matchQuality, 'context');
  assert.equal(invDeleted.fromCol, invDeleted.toCol);
  assert.equal(invDeleted.cursorCol, 5); // right after "  the"

  const newTexReplaced = '  the replacement word remains';
  const invReplaced = refineInverseSyncTarget(
    delPdf,
    deletedWord.left + deletedWord.width * 0.5,
    deletedWord.top + deletedWord.height * 0.5,
    newTexReplaced,
    1,
  );
  assert.equal(invReplaced.matchedWord, true);
  assert.equal(invReplaced.matchQuality, 'context');
  assert.equal(newTexReplaced.slice(invReplaced.fromCol, invReplaced.toCol), 'replacement');

  // Empty pageTextData / whitespace click / fromKeyboard fallback -> collapsed at first non-ws column (or 0 for ws-only)
  const invNoText = refineInverseSyncTarget(null, 100, 100, sourceFile, 2);
  assert.deepEqual(invNoText, {
    line: 2,
    fromCol: 2,
    toCol: 2,
    cursorCol: 2,
    matchedWord: false,
    matchQuality: 'fallback',
  });

  const invWsLine = refineInverseSyncTarget(pageData, 500, 700, sourceFile, 4, { fromKeyboard: true });
  assert.deepEqual(invWsLine, {
    line: 4,
    fromCol: 0,
    toCol: 0,
    cursorCol: 0,
    matchedWord: false,
    matchQuality: 'fallback',
  });

  // Two-column gutter isolation & \LaTeX{} matching
  const twoColPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Left alpha', left: 40, top: 60, width: 55, height: 10, baselineY: 68, hasEOL: false },
      { str: 'L', left: 100, top: 60, width: 6, height: 10, baselineY: 68, hasEOL: false },
      { str: 'A', left: 104.5, top: 58.5, width: 5, height: 7, baselineY: 65.5, hasEOL: false },
      { str: 'T', left: 109, top: 60, width: 6, height: 10, baselineY: 68, hasEOL: false },
      { str: 'E', left: 114.5, top: 62, width: 6, height: 10, baselineY: 70.2, hasEOL: false },
      { str: 'X', left: 120, top: 60, width: 6, height: 10, baselineY: 68, hasEOL: false },
      { str: 'Right alpha', left: 320, top: 60, width: 60, height: 10, baselineY: 68, hasEOL: true },
    ],
  };
  const twoColSrc = 'Left alpha \\LaTeX{}\nRight alpha';
  const twoColWords = buildPdfTextWords(twoColPage);
  const latexPdfWord = twoColWords[2];
  assert.equal(latexPdfWord.text, 'LATEX');
  const invLatex = refineInverseSyncTarget(
    twoColPage,
    latexPdfWord.left + latexPdfWord.width * 0.5,
    latexPdfWord.top + latexPdfWord.height * 0.5,
    twoColSrc,
    1,
  );
  assert.equal(invLatex.matchedWord, true);
  assert.equal(invLatex.line, 1);
  assert.equal(twoColSrc.split('\n')[0].slice(invLatex.fromCol, invLatex.toCol), '\\LaTeX{}');

  // Forward sync from \LaTeX{} matches LATEX in PDF
  const fwdLatex = refineForwardSyncTarget(
    [{ left: 38, top: 58, width: 100, height: 14 }],
    twoColPage,
    twoColSrc.split('\n')[0],
    13,
  );
  assert.ok(fwdLatex);
  assert.equal(fwdLatex.matchedWord, true);
  assert.equal(fwdLatex.matchedText, 'LATEX');

  // Gutter prevents right-column "alpha" from picking left-column context
  const rightAlpha = twoColWords[4];
  assert.equal(rightAlpha.norm, 'alpha');
  const invRightAlpha = refineInverseSyncTarget(
    twoColPage,
    rightAlpha.left + rightAlpha.width * 0.5,
    rightAlpha.top + rightAlpha.height * 0.5,
    twoColSrc,
    2,
  );
  assert.equal(invRightAlpha.matchedWord, true);
  assert.equal(invRightAlpha.line, 2);
});

test('SyncTeX: forwardSyncLineRange handles align blocks, equation blocks, single-line blocks, and startLine fallback', () => {
  const SP = 65781.76;
  const pt = (v) => Math.round(v * SP);

  const sample = [
    'SyncTeX Version:1',
    'Input:1:/home/web_user/project_dir/paper/main.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    `[1,1:${pt(72)},${pt(700)}:${pt(468)},${pt(640)},0`,
    // Line 10 (\begin{align}): preceding paragraph's trailing prose stamped here
    `(1,10:${pt(72)},${pt(200)}:${pt(180)},${pt(10)},${pt(2)}`,
    ')',
    // Lines 11-12 (align body): zero SyncTeX nodes; all align rows stamped on line 13 (\end{align})
    `(1,13:${pt(110)},${pt(260)}:${pt(230)},${pt(14)},${pt(4)}`,
    ')',
    `(1,13:${pt(120)},${pt(288)}:${pt(240)},${pt(14)},${pt(4)}`,
    ')',
    // Line 21 (equation body): sparse glue/cancel node at x=300..330
    `(1,21:${pt(300)},${pt(340)}:${pt(30)},${pt(14)},${pt(4)}`,
    `g1,21:${pt(315)},=`,
    ')',
    // Line 22 (\end{equation}): main glyphs at x=140..300 on the same y=340 row
    `(1,22:${pt(140)},${pt(340)}:${pt(160)},${pt(14)},${pt(4)}`,
    `x1,22:${pt(150)},=`,
    `k1,22:${pt(290)},=`,
    ')',
    // Line 30: single-line display math \[ E = mc^2 \]
    `(1,30:${pt(180)},${pt(410)}:${pt(120)},${pt(12)},${pt(2)}`,
    ')',
    // Line 40: only startLine has a record (rest of block empty)
    `(1,40:${pt(150)},${pt(480)}:${pt(140)},${pt(12)},${pt(2)}`,
    ')',
    ']',
    '}1',
    'Postamble:',
    'Count:12',
  ].join('\n');

  const idx = parseSyncTex(sample, 'paper');
  assert.ok(idx !== null);

  // align body line 11 gathers both rows from \end{align} (line 13) and skips prose on line 10
  const alignMatch = forwardSyncLineRange(idx, 'paper/main.tex', 11, 10, 13);
  assert.ok(alignMatch !== null);
  assert.equal(alignMatch.page, 1);
  assert.equal(alignMatch.matchedLine, 13);
  assert.equal(alignMatch.exact, false);
  assert.equal(alignMatch.rects.length, 2);
  assert.ok(alignMatch.rects.every((r) => r.top >= 235));
  assert.ok(alignMatch.rects.some((r) => r.top < 265));
  assert.ok(alignMatch.rects.some((r) => r.top >= 265));

  // equation body merges sparse line-21 nodes with main line-22 nodes
  const eqMatch = forwardSyncLineRange(idx, 'paper/main.tex', 21, 20, 22);
  assert.ok(eqMatch !== null);
  assert.equal(eqMatch.matchedLine, 21);
  assert.equal(eqMatch.exact, true);
  assert.ok(eqMatch.rects.length >= 1);
  const eqMinLeft = Math.min(...eqMatch.rects.map((r) => r.left));
  const eqMaxRight = Math.max(...eqMatch.rects.map((r) => r.left + r.width));
  assert.ok(eqMinLeft <= 145);
  assert.ok(eqMaxRight >= 325);

  // Single-line display math (startLine === endLine)
  const singleMatch = forwardSyncLineRange(idx, 'paper/main.tex', 30, 30, 30);
  assert.ok(singleMatch !== null);
  assert.equal(singleMatch.exact, true);
  assert.equal(singleMatch.matchedLine, 30);
  assert.ok(singleMatch.rects[0].top > 390 && singleMatch.rects[0].top < 420);

  // Empty interior/end falls back to startLine (40), reporting matchedLine: 40 from surviving nodes
  const fallbackMatch = forwardSyncLineRange(idx, 'paper/main.tex', 41, 40, 41);
  assert.ok(fallbackMatch !== null);
  assert.equal(fallbackMatch.matchedLine, 40);
  assert.equal(fallbackMatch.exact, false);
  assert.ok(fallbackMatch.rects[0].top > 460 && fallbackMatch.rects[0].top < 490);

  // Split-page display math: page 1 has hbox on requested line 11, page 2 has text node on line 12 -> must prefer page 1 exact
  const splitPageSample = [
    'SyncTeX Version:1',
    'Input:1:/home/web_user/project_dir/paper/main.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    `[1,1:${pt(72)},${pt(700)}:${pt(468)},${pt(640)},0`,
    `(1,10:${pt(72)},${pt(160)}:${pt(200)},${pt(12)},${pt(2)}`,
    ')',
    `(1,11:${pt(120)},${pt(680)}:${pt(220)},${pt(14)},${pt(3)}`,
    ')',
    ']',
    '}1',
    '{2',
    `[1,1:${pt(72)},${pt(700)}:${pt(468)},${pt(640)},0`,
    `(1,12:${pt(120)},${pt(120)}:${pt(240)},${pt(14)},${pt(3)}`,
    `x1,12:${pt(130)},=`,
    ')',
    ']',
    '}2',
    'Postamble:',
    'Count:8',
  ].join('\n');
  const splitIdx = parseSyncTex(splitPageSample, 'paper');
  assert.ok(splitIdx !== null);

  const splitRow1 = forwardSyncLineRange(splitIdx, 'paper/main.tex', 11, 10, 12);
  assert.ok(splitRow1 !== null);
  assert.equal(splitRow1.page, 1);
  assert.equal(splitRow1.matchedLine, 11);
  assert.equal(splitRow1.exact, true);

  // When opening line has equation content (skipStartLine: false), include startLine nodes too
  const inclStart = forwardSyncLineRange(splitIdx, 'paper/main.tex', 10, 10, 12, { skipStartLine: false });
  assert.ok(inclStart !== null);
  assert.equal(inclStart.page, 1);
  assert.equal(inclStart.matchedLine, 10);
  assert.equal(inclStart.exact, true);
});

test('synctex-text: findEnclosingDisplayMathBlock & isPureMathDelimiterLine handle math environments, comments, verbatim, and non-math containers', () => {
  assert.equal(isPureMathDelimiterLine('\\begin{align}'), true);
  assert.equal(isPureMathDelimiterLine('  \\end{align*}  '), true);
  assert.equal(isPureMathDelimiterLine('\\begin{equation}\\label{eq:energy}'), true);
  assert.equal(isPureMathDelimiterLine('\\['), true);
  assert.equal(isPureMathDelimiterLine('  \\] '), true);
  assert.equal(isPureMathDelimiterLine('$$'), true);
  assert.equal(isPureMathDelimiterLine('\\begin{subequations}'), false);
  assert.equal(isPureMathDelimiterLine('\\begin{align} a &= b'), false);
  assert.equal(isPureMathDelimiterLine('Taking inner products yields'), false);

  const src = [
    '%DIFDELCMD < \\begin{align}', // 1: comment must not open a block
    'Intro prose before math.', // 2
    '\\begin{equation}\\label{eq:1}', // 3
    '  E_\\lambda = \\int_\\Omega |\\nabla u|^2\\,dx.', // 4
    '\\end{equation}', // 5
    '\\begin{align*}', // 6
    '  a &= b \\\\', // 7
    '  c &= d.', // 8
    '\\end{align*}', // 9
    '\\[ E = mc^2 \\]', // 10: single-line
    '$$', // 11
    '  f(x) = \\begin{cases} 1 & x > 0 \\\\ 0 & x \\le 0 \\end{cases}', // 12
    '$$', // 13
    '\\begin{equation}', // 14
    '\\begin{split}', // 15
    '  y &= z', // 16
    '\\end{split}', // 17
    '\\end{equation}', // 18
    '\\begin{verbatim}', // 19
    '\\begin{equation}', // 20
    '  ignored = 1', // 21
    '\\end{equation}', // 22
    '\\end{verbatim}', // 23
    '\\begin{subequations}', // 24
    'Prose inside subequations is not display math.', // 25
    '\\end{subequations}', // 26
  ].join('\n');

  assert.equal(findEnclosingDisplayMathBlock(src, 2), null);

  const eqBlock = findEnclosingDisplayMathBlock(src, 4);
  assert.deepEqual(eqBlock, { startLine: 3, endLine: 5, envName: 'equation', isMultiRow: false });
  assert.deepEqual(findEnclosingDisplayMathBlock(src, 3), eqBlock);
  assert.deepEqual(findEnclosingDisplayMathBlock(src, 5), eqBlock);

  const alignBlock = findEnclosingDisplayMathBlock(src, 7);
  assert.deepEqual(alignBlock, { startLine: 6, endLine: 9, envName: 'align*', isMultiRow: true });

  const singleBlock = findEnclosingDisplayMathBlock(src, 10);
  assert.deepEqual(singleBlock, { startLine: 10, endLine: 10, envName: '\\[', isMultiRow: false });

  const casesBlock = findEnclosingDisplayMathBlock(src, 12);
  assert.deepEqual(casesBlock, { startLine: 11, endLine: 13, envName: '$$', isMultiRow: false });

  const splitBlock = findEnclosingDisplayMathBlock(src, 16);
  assert.ok(splitBlock !== null);
  assert.equal(splitBlock.startLine, 14);
  assert.equal(splitBlock.endLine, 18);

  assert.equal(findEnclosingDisplayMathBlock(src, 21), null);
  assert.equal(findEnclosingDisplayMathBlock(src, 25), null);
});

test('synctex-text: tokenizeLatexLine mathMode emits Greek symbols, operators, atomic variables, and \\text words', () => {
  // Prose mode backward compatibility: skips backslash math macros and lowercases ASCII words/letters
  const proseDefault = tokenizeLatexLine('Suppose $u(x,t) \\in H_0^1(\\Omega)$ exists.', 1);
  assert.deepEqual(
    proseDefault.map((t) => t.norm),
    ['suppose', 'u', 'x', 't', 'h', '0', '1', 'exists'],
  );
  assert.ok(proseDefault.every((t) => t.kind !== 'math'));

  // Inline math mode: emits Greek/relation macros, preserves rawSym case, and marks inMath
  const inlineTokens = tokenizeLatexLine('Let $u(x,t) \\in H_0^1(\\Omega)$ hold.', 1, {
    includeMathSymbols: true,
  });
  const inlineNorms = inlineTokens.map((t) => t.norm);
  for (const sym of ['let', 'u', 'x', 't', '∈', 'h', '0', '1', 'ω', 'hold']) {
    assert.ok(inlineNorms.includes(sym), `expected ${sym} in ${JSON.stringify(inlineNorms)}`);
  }
  const hTok = inlineTokens.find((t) => t.rawSym === 'H');
  const omegaTok = inlineTokens.find((t) => t.text === '\\Omega');
  assert.ok(hTok && hTok.inMath === true);
  assert.ok(omegaTok && omegaTok.kind === 'math' && omegaTok.rawSym === 'Ω' && omegaTok.inMath === true);

  // Display math mode: Greek letters, upright word operators, relations, \text{} intact
  const mathLine =
    '\\lim_{n\\to\\infty} \\frac{d}{dt} E_\\lambda(t) = -\\int_\\Omega \\DIFdel{\\nu} |\\nabla u|^2 + \\text{energy}';
  const mathTokens = tokenizeLatexLine(mathLine, 2, { includeMathSymbols: true, mathMode: true });
  const mathSyms = mathTokens.map((t) => t.rawSym ?? t.norm);
  for (const expected of ['lim', 'n', '∞', 'd', 't', 'E', 'λ', '=', '-', '∫', 'Ω', 'ν', '|', '∇', 'u', '2', '+', 'energy']) {
    assert.ok(mathSyms.includes(expected), `expected ${expected} in ${JSON.stringify(mathSyms)}`);
  }
  const textWord = mathTokens.find((t) => t.norm === 'energy');
  assert.ok(textWord);
  assert.equal(textWord.kind, 'word');
});

test('synctex-text: filterDecorativePdfSpans & buildPdfMathTokens clean C0/uwave artifacts and isolate math atoms & tags', () => {
  const rawSpans = [
    // \cancel C0 control glyphs + cmex10 parens
    { str: '\u0000', left: 210, top: 300, width: 14, height: 18, baselineY: 315, hasEOL: false },
    { str: '\b', left: 225, top: 300, width: 12, height: 18, baselineY: 315, hasEOL: false },
    { str: '\u001a', left: 320, top: 430, width: 10, height: 16, baselineY: 444, hasEOL: false },
    { str: '\u0001', left: 340, top: 430, width: 8, height: 18, baselineY: 445, hasEOL: false },
    // \uwave colons (underline runs and short colon glyphs directly under underlined glyphs)
    { str: '::::', left: 198, top: 317, width: 22, height: 6, baselineY: 322, hasEOL: false },
    { str: ':', left: 208, top: 310, width: 4, height: 7, baselineY: 316, hasEOL: false },
    // Genuine math colon (not directly underneath another span) should remain intact
    { str: ':', left: 90, top: 200, width: 3, height: 8, baselineY: 208, hasEOL: false },
    // Genuine math spans
    { str: 'H', left: 100, top: 200, width: 9, height: 10, baselineY: 208, hasEOL: false },
    { str: '1', left: 110, top: 196, width: 5, height: 7, baselineY: 202, hasEOL: false },
    { str: '0', left: 110, top: 204, width: 5, height: 7, baselineY: 209, hasEOL: false },
    { str: 'EE', left: 140, top: 300, width: 16, height: 10, baselineY: 308, hasEOL: false },
    { str: 'λ', left: 157, top: 304, width: 6, height: 7, baselineY: 310, hasEOL: false },
    { str: 'Z', left: 180, top: 294, width: 11, height: 18, baselineY: 308, hasEOL: false },
    { str: '|∇', left: 205, top: 300, width: 14, height: 10, baselineY: 308, hasEOL: false },
    { str: 'νμ', left: 240, top: 435, width: 14, height: 10, baselineY: 443, hasEOL: false },
    { str: '∆', left: 262, top: 435, width: 9, height: 10, baselineY: 443, hasEOL: false },
    { str: 'u', left: 272, top: 435, width: 7, height: 10, baselineY: 443, hasEOL: false },
    { str: 'γEλ', left: 290, top: 466, width: 22, height: 10, baselineY: 474, hasEOL: false },
    { str: '(2)', left: 521, top: 435, width: 16, height: 10, baselineY: 443, hasEOL: true },
    { str: '(3)', left: 521, top: 466, width: 16, height: 10, baselineY: 474, hasEOL: true },
    // BusyTeX \frac{dE_{\lambda}}{dt} adjacent spans (gap -0.4) & single-span 'dEE' vs prose words
    { str: 'd', left: 241.6, top: 520, width: 6.7, height: 12.1, baselineY: 530, hasEOL: false },
    { str: 'EE', left: 247.9, top: 520, width: 18.6, height: 12.1, baselineY: 530, hasEOL: false },
    { str: 'dEE', left: 320, top: 520, width: 25, height: 12.1, baselineY: 530, hasEOL: true },
    { str: 'Dirichlet', left: 100, top: 550, width: 42, height: 12.1, baselineY: 560, hasEOL: false },
    { str: 'yields', left: 148, top: 550, width: 32, height: 12.1, baselineY: 560, hasEOL: true },
  ];

  const cleaned = filterDecorativePdfSpans(rawSpans);
  assert.ok(cleaned.every((s) => !/[\u0000-\u001f]/.test(s.str)));
  assert.ok(cleaned.every((s) => s.str !== '::::'));
  assert.ok(!cleaned.some((s) => s.str === ':' && s.left === 208));
  assert.ok(cleaned.some((s) => s.str === ':' && s.left === 90));

  const pageData = { pageNum: 1, viewportWidth: 600, viewportHeight: 800, spans: rawSpans };
  const mathTokens = buildPdfMathTokens(pageData, true);
  const norms = mathTokens.map((t) => t.norm);
  const expandedAtoms = mathTokens.flatMap((t) => t.subAtoms ?? [t]);
  const atomNorms = expandedAtoms.map((t) => t.norm);

  // Subscript/superscript and mixed-Greek glyphs must not fuse; multi-letter ASCII runs preserve whole + subAtoms
  for (const expected of ['h', '1', '0', 'd', 'λ', 'z', '|', '∇', 'ν', 'μ', 'δ', 'u', 'γ', 'dirichlet', 'yields']) {
    assert.ok(norms.includes(expected), `expected token ${expected} in ${JSON.stringify(norms)}`);
  }
  assert.ok(atomNorms.includes('e'));
  assert.ok(!norms.includes('h10'));
  assert.ok(norms.includes('ee'));
  assert.ok(norms.includes('dee'));
  assert.deepEqual(
    mathTokens.find((t) => t.top === 520 && t.norm === 'ee')?.subAtoms?.map((a) => a.norm),
    ['e', 'e'],
  );
  assert.deepEqual(
    mathTokens.find((t) => t.top === 520 && t.norm === 'dee')?.subAtoms?.map((a) => a.norm),
    ['d', 'e', 'e'],
  );
  assert.ok(!norms.includes('νμ'));
  assert.ok(!norms.includes('γeλ'));

  const dTokensAt520 = expandedAtoms.filter((t) => t.top === 520 && t.norm === 'd');
  const eTokensAt520 = expandedAtoms.filter((t) => t.top === 520 && t.norm === 'e');
  assert.equal(dTokensAt520.length, 2);
  assert.equal(eTokensAt520.length, 4);

  assert.ok(mathTokens.some((t) => t.isEquationTag && t.text === '(2)'));
  assert.ok(mathTokens.some((t) => t.isEquationTag && t.text === '(3)'));
});

test('synctex-text: math refineForwardSyncTarget & refineInverseSyncTarget resolve fine-math equation, align, whole-mode diff, inline math, and prose boundary', () => {
  // 1. Display equation + align block modeled directly on BusyTeX fine-math output
  const sourceLines = [
    'We study $u(x,t) \\in H_0^1(\\Omega)$ on $\\Omega \\subset \\mathbb{R}^d$.', // 1
    '\\begin{equation}', // 2
    '  \\DIFdel{E}\\DIFadd{E_\\lambda}(t) = \\frac{1}{2}\\int_\\Omega |\\nabla \\DIFadd{\\alpha} u|^2\\,dx.', // 3
    '\\end{equation}', // 4
    'Taking inner products yields', // 5 (directly above \begin{align}, as in fine-math)
    '\\begin{align}', // 6
    '  \\frac{d}{dt} E_\\lambda(t) &= -\\int_\\Omega \\DIFdel{\\nu} \\DIFadd{\\mu} |\\Delta u|^2\\,dx + \\int_\\Omega f u\\,dx \\\\', // 7
    '  &\\le \\frac{1}{2\\alpha} + 4\\mu \\|f\\|_{L^2(\\Omega)} + \\gamma E_\\lambda(t).', // 8
    '\\end{align}', // 9
  ];
  const srcText = sourceLines.join('\n');

  const pageData = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      // Line 1: inline math
      { str: 'We study ', left: 72, top: 120, width: 45, height: 10, baselineY: 128, hasEOL: false },
      { str: 'u(x, t)', left: 118, top: 120, width: 28, height: 10, baselineY: 128, hasEOL: false },
      { str: ' ∈ ', left: 147, top: 120, width: 12, height: 10, baselineY: 128, hasEOL: false },
      { str: 'H', left: 160, top: 120, width: 9, height: 10, baselineY: 128, hasEOL: false },
      { str: '1', left: 170, top: 117, width: 5, height: 7, baselineY: 123, hasEOL: false },
      { str: '0', left: 170, top: 124, width: 5, height: 7, baselineY: 129, hasEOL: false },
      { str: '(Ω) on Ω ⊂ R', left: 176, top: 120, width: 64, height: 10, baselineY: 128, hasEOL: false },
      { str: 'd.', left: 241, top: 117, width: 10, height: 8, baselineY: 124, hasEOL: true },

      // Line 2: prose ending right before \begin{align} / \begin{equation}
      { str: 'Taking inner products yields', left: 72, top: 144, width: 130, height: 10, baselineY: 152, hasEOL: true },

      // Lines 3-5: equation (y ~ 300), including \cancel C0 and \uwave colons
      { str: '\u0000', left: 150, top: 298, width: 9, height: 14, baselineY: 310, hasEOL: false },
      { str: 'EE', left: 150, top: 300, width: 18, height: 10, baselineY: 308, hasEOL: false },
      { str: 'λ', left: 169, top: 303, width: 6, height: 7, baselineY: 309, hasEOL: false },
      { str: '(t) =', left: 176, top: 300, width: 24, height: 10, baselineY: 308, hasEOL: false },
      { str: '1', left: 205, top: 293, width: 6, height: 8, baselineY: 299, hasEOL: false },
      { str: '2', left: 205, top: 306, width: 6, height: 8, baselineY: 312, hasEOL: false },
      { str: 'Z', left: 215, top: 294, width: 11, height: 18, baselineY: 308, hasEOL: false },
      { str: 'Ω', left: 227, top: 304, width: 7, height: 7, baselineY: 310, hasEOL: false },
      { str: '|∇', left: 236, top: 300, width: 13, height: 10, baselineY: 308, hasEOL: false },
      { str: '::::', left: 250, top: 311, width: 12, height: 6, baselineY: 316, hasEOL: false },
      { str: 'αu', left: 250, top: 300, width: 15, height: 10, baselineY: 308, hasEOL: false },
      { str: '|', left: 266, top: 300, width: 4, height: 10, baselineY: 308, hasEOL: false },
      { str: '2', left: 271, top: 296, width: 5, height: 7, baselineY: 302, hasEOL: false },
      { str: 'dx.', left: 280, top: 300, width: 16, height: 10, baselineY: 308, hasEOL: false },
      { str: '(1)', left: 521, top: 300, width: 16, height: 10, baselineY: 308, hasEOL: true },

      // Line 7: align row 1 (y ~ 435)
      { str: 'd', left: 110, top: 428, width: 6, height: 8, baselineY: 435, hasEOL: false },
      { str: 'dt', left: 108, top: 441, width: 10, height: 8, baselineY: 448, hasEOL: false },
      { str: 'EE', left: 124, top: 435, width: 18, height: 10, baselineY: 443, hasEOL: false },
      { str: 'λ', left: 143, top: 438, width: 6, height: 7, baselineY: 444, hasEOL: false },
      { str: '(t) = −', left: 150, top: 435, width: 32, height: 10, baselineY: 443, hasEOL: false },
      { str: 'Z', left: 186, top: 429, width: 11, height: 18, baselineY: 443, hasEOL: false },
      { str: 'Ω', left: 198, top: 439, width: 7, height: 7, baselineY: 445, hasEOL: false },
      { str: '\b', left: 208, top: 434, width: 7, height: 12, baselineY: 444, hasEOL: false },
      { str: 'νμ', left: 208, top: 435, width: 14, height: 10, baselineY: 443, hasEOL: false },
      { str: '|', left: 224, top: 435, width: 4, height: 10, baselineY: 443, hasEOL: false },
      { str: '∆', left: 229, top: 435, width: 9, height: 10, baselineY: 443, hasEOL: false },
      { str: 'u', left: 239, top: 435, width: 7, height: 10, baselineY: 443, hasEOL: false },
      { str: '|', left: 247, top: 435, width: 4, height: 10, baselineY: 443, hasEOL: false },
      { str: '2', left: 252, top: 431, width: 5, height: 7, baselineY: 437, hasEOL: false },
      { str: 'dx +', left: 260, top: 435, width: 22, height: 10, baselineY: 443, hasEOL: false },
      { str: 'Z', left: 286, top: 429, width: 11, height: 18, baselineY: 443, hasEOL: false },
      { str: 'Ω', left: 298, top: 439, width: 7, height: 7, baselineY: 445, hasEOL: false },
      { str: 'f u dx', left: 308, top: 435, width: 28, height: 10, baselineY: 443, hasEOL: false },
      { str: '(2)', left: 521, top: 435, width: 16, height: 10, baselineY: 443, hasEOL: true },

      // Line 8: align row 2 (y ~ 466)
      { str: '≤', left: 170, top: 466, width: 9, height: 10, baselineY: 474, hasEOL: false },
      { str: '1', left: 186, top: 459, width: 6, height: 8, baselineY: 465, hasEOL: false },
      { str: '2', left: 183, top: 472, width: 6, height: 8, baselineY: 478, hasEOL: false },
      { str: 'α', left: 190, top: 472, width: 7, height: 8, baselineY: 478, hasEOL: false },
      { str: '+ 4', left: 202, top: 466, width: 18, height: 10, baselineY: 474, hasEOL: false },
      { str: 'μ', left: 221, top: 466, width: 7, height: 10, baselineY: 474, hasEOL: false },
      { str: '∥f∥', left: 231, top: 466, width: 18, height: 10, baselineY: 474, hasEOL: false },
      { str: 'L2(Ω)', left: 250, top: 469, width: 22, height: 8, baselineY: 476, hasEOL: false },
      { str: '+ γE', left: 276, top: 466, width: 26, height: 10, baselineY: 474, hasEOL: false },
      { str: 'λ', left: 303, top: 469, width: 6, height: 7, baselineY: 475, hasEOL: false },
      { str: '(t).', left: 310, top: 466, width: 16, height: 10, baselineY: 474, hasEOL: false },
      { str: '(3)', left: 521, top: 466, width: 16, height: 10, baselineY: 474, hasEOL: true },
    ],
  };

  // Forward sync inside equation matches \nabla and \int ("Z")
  const eqRects = [{ left: 145, top: 290, width: 400, height: 28 }];
  const eqLine = sourceLines[2];
  const fwdNabla = refineForwardSyncTarget(eqRects, pageData, eqLine, eqLine.indexOf('\\nabla') + 2, {
    mathMode: true,
    blockLineIndex: 1,
    blockLineCount: 3,
  });
  assert.ok(fwdNabla && fwdNabla.matchedWord);
  assert.ok(fwdNabla.viewportRect.left >= 234 && fwdNabla.viewportRect.left <= 250);

  const fwdIntEq = refineForwardSyncTarget(eqRects, pageData, eqLine, eqLine.indexOf('\\int') + 2, {
    mathMode: true,
    blockLineIndex: 1,
    blockLineCount: 3,
  });
  assert.ok(fwdIntEq && fwdIntEq.matchedWord);
  assert.ok(fwdIntEq.viewportRect.left >= 212 && fwdIntEq.viewportRect.left <= 228);

  // Forward sync across both rows of align distinguishes row 1 vs row 2
  const alignRects = [
    { left: 105, top: 426, width: 435, height: 26 },
    { left: 165, top: 458, width: 375, height: 24 },
  ];
  const row1Line = sourceLines[6];
  const row2Line = sourceLines[7];

  const fwdRow1Delta = refineForwardSyncTarget(
    alignRects,
    pageData,
    row1Line,
    row1Line.indexOf('\\Delta') + 2,
    { mathMode: true, blockLineIndex: 1, blockLineCount: 4 },
  );
  assert.ok(fwdRow1Delta && fwdRow1Delta.matchedWord);
  assert.ok(fwdRow1Delta.viewportRect.top < 452);

  const fwdRow2Gamma = refineForwardSyncTarget(
    alignRects,
    pageData,
    row2Line,
    row2Line.indexOf('\\gamma') + 2,
    { mathMode: true, blockLineIndex: 2, blockLineCount: 4 },
  );
  assert.ok(fwdRow2Gamma && fwdRow2Gamma.matchedWord);
  assert.ok(fwdRow2Gamma.viewportRect.top >= 458);

  // Inverse sync from \end{align} (line 9) resolves row 1 symbols to line 7 and row 2 symbols to line 8
  const invDeltaRow1 = refineInverseSyncTarget(pageData, 233, 440, srcText, 9);
  assert.equal(invDeltaRow1.matchedWord, true);
  assert.equal(invDeltaRow1.line, 7);

  const invNuRow1 = refineInverseSyncTarget(pageData, 211, 440, srcText, 9);
  assert.equal(invNuRow1.matchedWord, true);
  assert.equal(invNuRow1.line, 7);

  const invTag2 = refineInverseSyncTarget(pageData, 528, 440, srcText, 9);
  assert.equal(invTag2.line, 7);

  const invGammaRow2 = refineInverseSyncTarget(pageData, 286, 471, srcText, 9);
  assert.equal(invGammaRow2.matchedWord, true);
  assert.equal(invGammaRow2.line, 8);

  const invTag3 = refineInverseSyncTarget(pageData, 528, 471, srcText, 9);
  assert.equal(invTag3.line, 8);

  // Whole-mode case: deleted align* stamped on \begin{align} (line 6) resolves inside block, while prose "yields" above stays on line 2
  const invWholeStart = refineInverseSyncTarget(pageData, 233, 440, srcText, 6);
  assert.equal(invWholeStart.matchedWord, true);
  assert.equal(invWholeStart.line, 7);

  const invProseAbove = refineInverseSyncTarget(pageData, 185, 149, srcText, 6);
  assert.equal(invProseAbove.matchedWord, true);
  assert.equal(invProseAbove.line, 5);
  assert.equal(sourceLines[4].slice(invProseAbove.fromCol, invProseAbove.toCol), 'yields');

  // Inline math inverse sync: ∈, first Ω vs second Ω, ⊂, and R
  const invIn = refineInverseSyncTarget(pageData, 153, 125, srcText, 1);
  assert.equal(invIn.matchedWord, true);
  assert.equal(invIn.line, 1);
  assert.ok(sourceLines[0].slice(invIn.fromCol, invIn.toCol).includes('\\in'));

  const firstOmegaIdx = sourceLines[0].indexOf('\\Omega');
  const secondOmegaIdx = sourceLines[0].lastIndexOf('\\Omega');
  const invOmega1 = refineInverseSyncTarget(pageData, 181, 125, srcText, 1);
  const invOmega2 = refineInverseSyncTarget(pageData, 212, 125, srcText, 1);
  assert.equal(invOmega1.matchedWord, true);
  assert.equal(invOmega2.matchedWord, true);
  assert.ok(invOmega1.fromCol <= firstOmegaIdx + 6);
  assert.ok(invOmega2.fromCol >= secondOmegaIdx - 1);

  const invSubset = refineInverseSyncTarget(pageData, 224, 125, srcText, 1);
  assert.equal(invSubset.matchedWord, true);
  assert.ok(sourceLines[0].slice(invSubset.fromCol, invSubset.toCol).includes('\\subset'));

  const invReal = refineInverseSyncTarget(pageData, 236, 125, srcText, 1);
  assert.equal(invReal.matchedWord, true);
  assert.ok(sourceLines[0].slice(invReal.fromCol, invReal.toCol).includes('R'));

  // BusyTeX fine-math \frac{dE_{\lambda}}{dt} align row 1 vs duplicate E_{\lambda} in row 2
  const realAlignLines = [
    '\\begin{align}', // 1
    '  \\frac{dE_{\\lambda}}{dt} &= -\\int_{\\Omega} \\mu |\\Delta u|^2 \\, dx + \\int_{\\Omega} f u \\, dx \\\\', // 2
    '                          &\\le \\frac{1}{4\\mu} \\|f\\|_{L^2(\\Omega)}^2 + \\gamma E_{\\lambda}(t).', // 3
    '\\end{align}', // 4
  ];
  const realAlignSrc = realAlignLines.join('\n');
  const realAlignPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'd', left: 241.6, top: 427, width: 6.7, height: 12.1, baselineY: 437, hasEOL: false },
      { str: 'EE', left: 247.9, top: 427, width: 18.6, height: 12.1, baselineY: 437, hasEOL: false },
      { str: 'λ', left: 266.5, top: 431.6, width: 4.4, height: 8.8, baselineY: 439, hasEOL: false },
      { str: 'dt', left: 251.7, top: 443.4, width: 10.7, height: 12.1, baselineY: 453, hasEOL: false },
      { str: '=', left: 277.2, top: 435.1, width: 7.1, height: 12.1, baselineY: 445, hasEOL: false },
      { str: '−', left: 289.9, top: 435.1, width: 7.1, height: 12.1, baselineY: 445, hasEOL: false },
      { str: 'Z', left: 301.4, top: 418.6, width: 7.4, height: 12.1, baselineY: 445, hasEOL: false },
      { str: 'Ω', left: 308.1, top: 448.7, width: 6.6, height: 8.8, baselineY: 456, hasEOL: false },
      { str: 'νμ', left: 317.4, top: 435.1, width: 14, height: 12.1, baselineY: 445, hasEOL: false },
      { str: '|', left: 331.4, top: 435.1, width: 3.1, height: 12.1, baselineY: 445, hasEOL: false },
      { str: '∆', left: 334.8, top: 435.1, width: 7.4, height: 12.1, baselineY: 445, hasEOL: false },
      { str: 'u', left: 344.8, top: 435.1, width: 6.7, height: 12.1, baselineY: 445, hasEOL: false },
      { str: '|', left: 351.7, top: 435.1, width: 3.1, height: 12.1, baselineY: 445, hasEOL: false },
      { str: '2', left: 355.1, top: 432.8, width: 4.9, height: 8.8, baselineY: 440, hasEOL: false },
      { str: 'dx +', left: 362.4, top: 435.1, width: 23, height: 12.1, baselineY: 445, hasEOL: false },
      { str: 'Z', left: 390.3, top: 418.6, width: 7.4, height: 12.1, baselineY: 445, hasEOL: false },
      { str: 'Ω', left: 397, top: 448.7, width: 6.6, height: 8.8, baselineY: 456, hasEOL: false },
      { str: 'f u dx', left: 406.4, top: 435.1, width: 29.4, height: 12.1, baselineY: 445, hasEOL: false },
      { str: '(2)', left: 521.2, top: 435.1, width: 15.5, height: 12.1, baselineY: 445, hasEOL: true },
      { str: '≤', left: 277.2, top: 466.5, width: 6.6, height: 12.1, baselineY: 476, hasEOL: false },
      { str: '1', left: 301.8, top: 458.3, width: 6.7, height: 12.1, baselineY: 468, hasEOL: false },
      { str: '4μ', left: 305.1, top: 474.8, width: 13.7, height: 12.1, baselineY: 484, hasEOL: false },
      { str: '∥f∥', left: 319.7, top: 466.5, width: 19.3, height: 12.1, baselineY: 476, hasEOL: false },
      { str: '+ γE', left: 367.3, top: 466.5, width: 28, height: 12.1, baselineY: 476, hasEOL: false },
      { str: 'λ', left: 395.3, top: 471.1, width: 4.4, height: 8.8, baselineY: 478, hasEOL: false },
      { str: '(t).', left: 401.2, top: 466.5, width: 17.2, height: 12.1, baselineY: 476, hasEOL: false },
      { str: '(3)', left: 521.2, top: 466.5, width: 15.5, height: 12.1, baselineY: 476, hasEOL: true },
    ],
  };
  const realAlignRects = [
    { left: 240, top: 418, width: 298, height: 39 },
    { left: 275, top: 458, width: 263, height: 29 },
  ];
  const realRow1 = realAlignLines[1];
  const fwdRealRow1E = refineForwardSyncTarget(
    realAlignRects,
    realAlignPage,
    realRow1,
    realRow1.indexOf('E_{\\lambda}'),
    { mathMode: true, blockLineIndex: 0, blockLineCount: 2 },
  );
  assert.ok(fwdRealRow1E && fwdRealRow1E.matchedWord);
  assert.ok(fwdRealRow1E.viewportRect.top < 452, `expected row 1 top < 452, got ${fwdRealRow1E.viewportRect.top}`);
  assert.ok(fwdRealRow1E.viewportRect.left < 270);

  const invRealD = refineInverseSyncTarget(realAlignPage, 245, 433, realAlignSrc, 4);
  assert.equal(invRealD.matchedWord, true);
  assert.equal(invRealD.line, 2);
  assert.equal(realRow1.slice(invRealD.fromCol, invRealD.toCol), 'd');

  const invRealE = refineInverseSyncTarget(realAlignPage, 253, 433, realAlignSrc, 4);
  assert.equal(invRealE.matchedWord, true);
  assert.equal(invRealE.line, 2);
  assert.equal(realRow1.slice(invRealE.fromCol, invRealE.toCol), 'E');
});

test('synctex-text: handles rotated pages (90, 180, 270), \\verb/single-line $$, dual atom/word, narrow align bands, deletion gaps, offsets, and colons', () => {
  // 1. Finding #5: Rotated pages (90, 180, 270) preserve letter progression & caret orientation
  const srcRot = 'alpha beta gamma';

  // 180° rotation: word reads right-to-left along -X
  const rot180Page = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    rotation: 180,
    spans: [
      { str: 'alpha beta gamma', left: 320, top: 688, width: 180, height: 12, baselineX: 500, baselineY: 690, hasEOL: true },
    ],
  };
  const rot180Rects = [{ left: 315, top: 685, width: 190, height: 18 }];
  const fwdAlpha180 = refineForwardSyncTarget(rot180Rects, rot180Page, srcRot, 1);
  const fwdGamma180 = refineForwardSyncTarget(rot180Rects, rot180Page, srcRot, srcRot.indexOf('gamma') + 2);
  assert.ok(fwdAlpha180?.matchedWord && fwdGamma180?.matchedWord);
  // On 180° page, alpha (first word in text) sits to the RIGHT of gamma
  assert.ok(fwdAlpha180.viewportRect.left > fwdGamma180.viewportRect.left + 40);
  // Caret on alpha at col 4 (near end of "alpha") is strictly to the LEFT of col 0 in 180° space
  const fwdAlpha180Start = refineForwardSyncTarget(rot180Rects, rot180Page, srcRot, 0);
  assert.ok(fwdAlpha180Start?.caret && fwdAlpha180.caret);
  assert.ok(fwdAlpha180.caret.x < fwdAlpha180Start.caret.x);

  const invAlpha180 = refineInverseSyncTarget(
    rot180Page,
    fwdAlpha180.viewportRect.left + fwdAlpha180.viewportRect.width * 0.5,
    fwdAlpha180.viewportRect.top + fwdAlpha180.viewportRect.height * 0.5,
    srcRot,
    1,
  );
  assert.equal(invAlpha180.matchedWord, true);
  assert.equal(srcRot.slice(invAlpha180.fromCol, invAlpha180.toCol), 'alpha');

  // 90° clockwise rotation: text reads downwards (+Y) and forward caret has width (horizontal line)
  const rot90Page = {
    pageNum: 1,
    viewportWidth: 800,
    viewportHeight: 600,
    rotation: 90,
    spans: [
      { str: 'alpha beta gamma', left: 688, top: 100, width: 12, height: 180, baselineX: 690, baselineY: 100, hasEOL: true },
    ],
  };
  const rot90Rects = [{ left: 685, top: 95, width: 18, height: 190 }];
  const fwdAlpha90 = refineForwardSyncTarget(rot90Rects, rot90Page, srcRot, 1);
  const fwdGamma90 = refineForwardSyncTarget(rot90Rects, rot90Page, srcRot, srcRot.indexOf('gamma') + 2);
  assert.ok(fwdAlpha90?.matchedWord && fwdGamma90?.matchedWord);
  assert.ok(fwdGamma90.viewportRect.top > fwdAlpha90.viewportRect.top + 40);
  assert.ok(fwdAlpha90.caret && fwdAlpha90.caret.width !== undefined && fwdAlpha90.caret.width >= 10);
  const invGamma90 = refineInverseSyncTarget(
    rot90Page,
    fwdGamma90.viewportRect.left + fwdGamma90.viewportRect.width * 0.5,
    fwdGamma90.viewportRect.top + fwdGamma90.viewportRect.height * 0.5,
    srcRot,
    1,
  );
  assert.equal(invGamma90.matchedWord, true);
  assert.equal(srcRot.slice(invGamma90.fromCol, invGamma90.toCol), 'gamma');

  // 270° clockwise rotation: text reads upwards (-Y) and caret is horizontal
  const rot270Page = {
    pageNum: 1,
    viewportWidth: 800,
    viewportHeight: 600,
    rotation: 270,
    spans: [
      { str: 'alpha beta gamma', left: 100, top: 320, width: 12, height: 180, baselineX: 110, baselineY: 500, hasEOL: true },
    ],
  };
  const rot270Rects = [{ left: 97, top: 315, width: 18, height: 190 }];
  const fwdAlpha270 = refineForwardSyncTarget(rot270Rects, rot270Page, srcRot, 1);
  const fwdGamma270 = refineForwardSyncTarget(rot270Rects, rot270Page, srcRot, srcRot.indexOf('gamma') + 2);
  assert.ok(fwdAlpha270?.matchedWord && fwdGamma270?.matchedWord);
  assert.ok(fwdAlpha270.viewportRect.top > fwdGamma270.viewportRect.top + 40);
  assert.ok(fwdAlpha270.caret && fwdAlpha270.caret.width !== undefined && fwdAlpha270.caret.width >= 10);

  // 2. Finding #6: \verb delimiters/%, single-line $$...$$ with mathMode: true, comment-only lines
  const verbDoc = ['Intro \\verb|\\[| stays prose.', 'Normal trailing prose.'].join('\n');
  assert.equal(findEnclosingDisplayMathBlock(verbDoc, 1), null);
  assert.equal(findEnclosingDisplayMathBlock(verbDoc, 2), null);

  const verbPctTokens = tokenizeLatexLine('Before \\verb|5%| after', 1);
  assert.deepEqual(
    verbPctTokens.map((t) => t.norm),
    ['before', 'after'],
  );

  const singleLineDollar = tokenizeLatexLine('$$x+y=z$$', 1, { includeMathSymbols: true, mathMode: true });
  const singleLineNorms = singleLineDollar.map((t) => t.norm);
  assert.deepEqual(singleLineNorms, ['x', '+', 'y', '=', 'z']);

  const commentOnlyMath = tokenizeLatexLine('  % comment inside align', 1, { includeMathSymbols: true, mathMode: true });
  assert.equal(commentOnlyMath.length, 0);

  // 3. Finding #7: Dual word / subAtom resolution (Let $xyz=uv$. & prose "is" in math context)
  const xyzSrc = 'Let $xyz=uv$. The value is clear.';
  const xyzPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Let ', left: 72, top: 100, width: 20, height: 10, baselineY: 108, hasEOL: false },
      { str: 'xyz', left: 93, top: 100, width: 21, height: 10, baselineY: 108, hasEOL: false },
      { str: ' = ', left: 115, top: 100, width: 14, height: 10, baselineY: 108, hasEOL: false },
      { str: 'uv', left: 130, top: 100, width: 14, height: 10, baselineY: 108, hasEOL: false },
      { str: '. The value is clear.', left: 144, top: 100, width: 105, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const xyzRect = [{ left: 70, top: 98, width: 185, height: 14 }];
  const fwdY = refineForwardSyncTarget(xyzRect, xyzPage, xyzSrc, xyzSrc.indexOf('y'));
  assert.ok(fwdY?.matchedWord);
  assert.equal(fwdY.matchedText, 'y');
  assert.ok(fwdY.viewportRect.left >= 97 && fwdY.viewportRect.left <= 106);

  const fwdV = refineForwardSyncTarget(xyzRect, xyzPage, xyzSrc, xyzSrc.indexOf('v'));
  assert.ok(fwdV?.matchedWord);
  assert.equal(fwdV.matchedText, 'v');

  // Inverse click on middle letter 'y' inside "xyz" resolves exact 'y' in $xyz=uv$
  const invY = refineInverseSyncTarget(xyzPage, 103.5, 105, xyzSrc, 1);
  assert.equal(invY.matchedWord, true);
  assert.equal(invY.matchQuality, 'exact');
  assert.equal(xyzSrc.slice(invY.fromCol, invY.toCol), 'y');

  // Adjacent prose "is" stays whole word "is" (not split into i, s) even when page has math context
  const invIs = refineInverseSyncTarget(xyzPage, 211, 105, xyzSrc, 1);
  assert.equal(invIs.matchedWord, true);
  assert.equal(xyzSrc.slice(invIs.fromCol, invIs.toCol), 'is');

  // 4. Finding #8: Short neighboring align rows (x &= a / y &= b, 16pt apart) stay separate bands
  const shortAlignSrc = ['\\begin{align}', '  x &= a \\\\', '  y &= b', '\\end{align}'].join('\n');
  const shortAlignPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x', left: 260, top: 200, width: 7, height: 10, baselineY: 208, hasEOL: false },
      { str: '= a', left: 270, top: 200, width: 18, height: 10, baselineY: 208, hasEOL: true },
      { str: 'y', left: 260, top: 216, width: 7, height: 10, baselineY: 224, hasEOL: false },
      { str: '= b', left: 270, top: 216, width: 18, height: 10, baselineY: 224, hasEOL: true },
    ],
  };
  const shortAlignMergedRect = [{ left: 256, top: 196, width: 36, height: 34 }];
  const fwdShortRow2 = refineForwardSyncTarget(
    shortAlignMergedRect,
    shortAlignPage,
    '  y &= b',
    2,
    { mathMode: true, blockLineIndex: 1, blockLineCount: 2 },
  );
  assert.ok(fwdShortRow2?.matchedWord);
  assert.ok(fwdShortRow2.viewportRect.top >= 214, `expected row 2 >= 214, got ${fwdShortRow2.viewportRect.top}`);

  const invShortRow1 = refineInverseSyncTarget(shortAlignPage, 285, 205, shortAlignSrc, 4);
  const invShortRow2 = refineInverseSyncTarget(shortAlignPage, 285, 221, shortAlignSrc, 4);
  assert.equal(invShortRow1.line, 2);
  assert.equal(invShortRow2.line, 3);

  // 5. Finding #9: Deleted text anchors at base-line gap instead of jumping to unrelated next-line occurrence
  const delDupSrc = ['keep next', 'unrelated deleted token'].join('\n');
  const delDupPage = {
    pageNum: 1,
    viewportWidth: 400,
    viewportHeight: 400,
    spans: [
      { str: 'keep deleted next', left: 50, top: 50, width: 110, height: 10, baselineY: 58, hasEOL: true },
      { str: 'unrelated deleted token', left: 50, top: 68, width: 130, height: 10, baselineY: 76, hasEOL: true },
    ],
  };
  const delTok = buildPdfTextWords(delDupPage)[1];
  assert.equal(delTok.norm, 'deleted');
  const invDelGap = refineInverseSyncTarget(
    delDupPage,
    delTok.left + delTok.width * 0.5,
    delTok.top + delTok.height * 0.5,
    delDupSrc,
    1,
  );
  assert.equal(invDelGap.line, 1);
  assert.equal(invDelGap.matchQuality, 'context');
  assert.equal(invDelGap.matchedWord, false);

  // 6. Finding #10: Rendered character boundary offsets for accents (caf\'{e}) & discretionary hyphens (algo\-rithm)
  const cafeLine = "caf\\'{e} next";
  const cafePage = {
    pageNum: 1,
    viewportWidth: 400,
    viewportHeight: 400,
    spans: [{ str: 'café next', left: 50, top: 50, width: 54, height: 10, baselineY: 58, hasEOL: true }],
  };
  const cafeWord = buildPdfTextWords(cafePage)[0];
  // Click right between 'f' (char 2) and 'é' (char 3) -> must map to col 3 before \'{e}, never col 6 inside \'{e}
  const invCafeBoundary = refineInverseSyncTarget(cafePage, cafeWord.charXs[3], 55, cafeLine, 1);
  assert.equal(invCafeBoundary.matchedWord, true);
  assert.equal(invCafeBoundary.cursorCol, 3);

  const discLine = 'algo\\-rithm';
  const discPage = {
    pageNum: 1,
    viewportWidth: 400,
    viewportHeight: 400,
    spans: [
      { str: 'algo-', left: 50, top: 50, width: 25, height: 10, baselineY: 58, hasEOL: true },
      { str: 'rithm', left: 50, top: 64, width: 25, height: 10, baselineY: 72, hasEOL: true },
    ],
  };
  const fwdAfterHyphen = refineForwardSyncTarget(
    [{ left: 48, top: 48, width: 32, height: 30 }],
    discPage,
    discLine,
    discLine.indexOf('rithm'),
  );
  assert.ok(fwdAfterHyphen?.matchedWord);
  assert.equal(fwdAfterHyphen.matchedText, 'rithm');

  // 7. Finding #12: Legitimate math colons (f\colon X\to Y, a :: b) preserved while lasy/uwave artifacts stripped
  const colonTokens = tokenizeLatexLine('f\\colon X \\to Y', 1, { includeMathSymbols: true, mathMode: true });
  assert.ok(colonTokens.some((t) => t.norm === ':' && t.kind === 'math'));

  const mixedColonSpans = [
    { str: 'f : X → Y', left: 100, top: 200, width: 50, height: 10, baselineY: 208, fontName: 'g_d0_f1', hasEOL: false },
    { str: '::', left: 180, top: 200, width: 10, height: 10, baselineY: 208, fontName: 'g_d0_f1', hasEOL: false },
    { str: 'added', left: 208, top: 200, width: 26, height: 10, baselineY: 208, fontName: 'g_d0_f1', hasEOL: false },
    { str: ':', left: 120, top: 210, width: 4, height: 6, baselineY: 215, fontName: 'lasy_10', hasEOL: false },
    { str: '::::', left: 210, top: 210, width: 20, height: 6, baselineY: 215, fontName: 'cmr10', hasEOL: false },
  ];
  const filteredColons = filterDecorativePdfSpans(mixedColonSpans);
  assert.ok(filteredColons.some((s) => s.str === 'f : X → Y'));
  assert.ok(filteredColons.some((s) => s.str === '::'));
  assert.ok(!filteredColons.some((s) => s.fontName === 'lasy_10'));
  assert.ok(!filteredColons.some((s) => s.str === '::::'));
});

test('synctex-text: Round-2 review fixes (#2, #6, #7, #8, #9, #10, #11)', () => {
  // #2: Deleted "cat" with "keep catalog next" in New must NOT report matchQuality: 'exact'
  const catNewSrc = 'keep catalog next';
  const catDiffSrc = 'keep \\DIFdel{cat}\\DIFadd{catalog} next';
  const catPage = {
    pageNum: 1,
    viewportWidth: 400,
    viewportHeight: 400,
    spans: [
      { str: 'keep cat next', left: 50, top: 50, width: 85, height: 10, baselineY: 58, hasEOL: true },
    ],
  };
  const invCatNew = refineInverseSyncTarget(catPage, 92, 55, catNewSrc, 1);
  assert.equal(invCatNew.matchQuality, 'context');
  const invCatDiff = refineInverseSyncTarget(catPage, 92, 55, catDiffSrc, 1);
  assert.equal(invCatDiff.matchQuality, 'exact');
  assert.equal(catDiffSrc.slice(invCatDiff.fromCol, invCatDiff.toCol), 'cat');

  // #6: Display env delimiter args, split-page opening row, and opening/closing $$ modes
  assert.equal(isPureMathDelimiterLine('\\begin{equation}{x+y=z}'), false);
  assert.equal(isPureMathDelimiterLine('\\begin{alignat}{2}'), true);

  const splitEqSyncTex = [
    'SyncTeX Version:1',
    'Input:1:main.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '!10',
    '{1',
    '[1,11:72,700:220,14:1,1',
    '(1,11:72,700:220,14:1,1',
    'x1,11:72,700',
    ']',
    '}',
    '!10',
    '{2',
    'x1,12:72,120',
    '}',
    'Postamble:',
  ].join('\n');
  const splitEqIdx = parseSyncTex(splitEqSyncTex);
  const splitRange = forwardSyncLineRange(splitEqIdx, 'main.tex', 11, 11, 12, {
    skipStartLine: false,
  });
  assert.ok(splitRange);
  assert.equal(splitRange.page, 1);

  const openTextBefore = tokenizeLatexLine('Text before $$ x+y=z', 1, {
    includeMathSymbols: true,
    mathMode: true,
    initialInMath: false,
  });
  assert.equal(openTextBefore.find((t) => t.norm === 'text')?.inMath, false);
  assert.equal(openTextBefore.find((t) => t.norm === 'before')?.inMath, false);
  assert.equal(openTextBefore.find((t) => t.norm === 'x')?.inMath, true);
  assert.equal(openTextBefore.find((t) => t.norm === 'z')?.inMath, true);

  const difOpen = tokenizeLatexLine('\\DIFaddbegin $$ x+y=z', 1, {
    includeMathSymbols: true,
    mathMode: true,
  });
  assert.deepEqual(difOpen.map((t) => t.norm), ['x', '+', 'y', '=', 'z']);
  assert.ok(difOpen.every((t) => t.inMath === true));

  const closingLine = tokenizeLatexLine('x + y $$', 2, {
    includeMathSymbols: true,
    mathMode: true,
    initialInMath: true,
  });
  assert.deepEqual(closingLine.map((t) => t.norm), ['x', '+', 'y']);
  assert.ok(closingLine.every((t) => t.inMath === true));

  // #7: x = \text{NO} whole word vs $abcdefg$ and $sin$ variable products vs $\sin(x)$ operator
  const textNoSrc = '\\begin{equation}\n  x = \\text{NO}\n\\end{equation}';
  const textNoPage = {
    pageNum: 1,
    viewportWidth: 500,
    viewportHeight: 400,
    spans: [
      { str: 'x = ', left: 180, top: 100, width: 20, height: 10, baselineY: 108, hasEOL: false },
      { str: 'NO', left: 202, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const fwdNo = refineForwardSyncTarget(
    [{ left: 175, top: 96, width: 50, height: 18 }],
    textNoPage,
    '  x = \\text{NO}',
    13,
    { mathMode: true, initialInMath: true },
  );
  assert.ok(fwdNo?.matchedWord);
  assert.equal(fwdNo.matchedText, 'NO');
  const invNo = refineInverseSyncTarget(textNoPage, 206, 105, textNoSrc, 2);
  assert.equal(invNo.matchedWord, true);
  assert.equal('  x = \\text{NO}'.slice(invNo.fromCol, invNo.toCol), 'NO');

  const longVarSrc = 'Consider $abcdefg$ and $sin$ versus $\\sin(t)$.';
  const longVarPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 400,
    spans: [
      { str: 'Consider ', left: 50, top: 100, width: 45, height: 10, baselineY: 108, hasEOL: false },
      { str: 'abcdefg', left: 96, top: 100, width: 42, height: 10, baselineY: 108, hasEOL: false },
      { str: ' and ', left: 138, top: 100, width: 22, height: 10, baselineY: 108, hasEOL: false },
      { str: 'sin', left: 161, top: 100, width: 18, height: 10, baselineY: 108, hasEOL: false },
      { str: ' versus ', left: 179, top: 100, width: 34, height: 10, baselineY: 108, hasEOL: false },
      { str: 'sin(t).', left: 214, top: 100, width: 35, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const longRect = [{ left: 48, top: 96, width: 210, height: 18 }];
  const fwdF = refineForwardSyncTarget(longRect, longVarPage, longVarSrc, longVarSrc.indexOf('f'));
  assert.ok(fwdF?.matchedWord);
  assert.equal(fwdF.matchedText, 'f');
  const invF = refineInverseSyncTarget(longVarPage, 96 + 42 * (5.5 / 7), 105, longVarSrc, 1);
  assert.equal(invF.matchedWord, true);
  assert.equal(longVarSrc.slice(invF.fromCol, invF.toCol), 'f');

  const fwdSinAtomI = refineForwardSyncTarget(
    longRect,
    longVarPage,
    longVarSrc,
    longVarSrc.indexOf('sin$'),
  );
  // Cursor on 's' in $sin$ jumps inside the first 'sin' span, not \sin(t)
  assert.ok(fwdSinAtomI?.matchedWord && fwdSinAtomI.viewportRect.left < 185);
  const invSinAtomI = refineInverseSyncTarget(longVarPage, 161 + 9, 105, longVarSrc, 1);
  assert.equal(longVarSrc.slice(invSinAtomI.fromCol, invSinAtomI.toCol), 'i');

  const invSinOp = refineInverseSyncTarget(longVarPage, 214 + 9, 105, longVarSrc, 1);
  assert.equal(longVarSrc.slice(invSinOp.fromCol, invSinOp.toCol), '\\sin');

  // #8: Identical align rows & equation tags disambiguate by band ordinal within display block
  const dupAlignSrc = ['\\begin{align}', '  x &= a \\\\', '  x &= a', '\\end{align}'].join('\n');
  const dupAlignPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 600,
    spans: [
      { str: 'x', left: 260, top: 200, width: 8, height: 10, baselineY: 208, hasEOL: false },
      { str: '= a', left: 270, top: 200, width: 18, height: 10, baselineY: 208, hasEOL: false },
      { str: '(1)', left: 520, top: 200, width: 16, height: 10, baselineY: 208, hasEOL: true },
      { str: 'x', left: 260, top: 224, width: 8, height: 10, baselineY: 232, hasEOL: false },
      { str: '= a', left: 270, top: 224, width: 18, height: 10, baselineY: 232, hasEOL: false },
      { str: '(2)', left: 520, top: 224, width: 16, height: 10, baselineY: 232, hasEOL: true },
    ],
  };
  assert.equal(refineInverseSyncTarget(dupAlignPage, 264, 205, dupAlignSrc, 4).line, 2);
  assert.equal(refineInverseSyncTarget(dupAlignPage, 264, 229, dupAlignSrc, 4).line, 3);
  assert.equal(refineInverseSyncTarget(dupAlignPage, 528, 205, dupAlignSrc, 4).line, 2);
  assert.equal(refineInverseSyncTarget(dupAlignPage, 528, 229, dupAlignSrc, 4).line, 3);

  // #9: Individually rotated text run (\rotatebox{90}{rotate}) computed with PDF.js Util.transform
  const vpTransform = [1, 0, 0, -1, 0, 800];
  const itemTransform = [0, 10, -10, 0, 120, 400];
  const t = Util.transform(vpTransform, itemTransform);
  const normX = Math.hypot(t[0], t[1]);
  const ux = t[0] / normX;
  const uy = t[1] / normX;
  const normY = Math.hypot(t[2], t[3]);
  const vx = t[2] / normY;
  const vy = t[3] / normY;
  const adv = 36;
  const asc = 0.85 * normY;
  const desc = 0.2 * normY;
  const bx = t[4];
  const by = t[5];
  const xs = [bx + vx * asc, bx + ux * adv + vx * asc, bx - vx * desc, bx + ux * adv - vx * desc];
  const ys = [by + uy * 0 + vy * asc, by + uy * adv + vy * asc, by - vy * desc, by + uy * adv - vy * desc];
  const rotBoxPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    rotation: 0,
    spans: [
      {
        str: 'rotate',
        left: Math.min(...xs),
        top: Math.min(...ys),
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys),
        baselineX: bx,
        baselineY: by,
        dirX: ux,
        dirY: uy,
        advance: adv,
        hasEOL: true,
      },
    ],
  };
  const rotBoxSrc = 'rotate';
  const span0 = rotBoxPage.spans[0];
  const invBot = refineInverseSyncTarget(rotBoxPage, bx + 4, span0.top + span0.height - 2, rotBoxSrc, 1);
  const invTop = refineInverseSyncTarget(rotBoxPage, bx + 4, span0.top + 2, rotBoxSrc, 1);
  assert.ok(invBot.cursorCol <= 1, `expected bottom start col <= 1, got ${invBot.cursorCol}`);
  assert.ok(invTop.cursorCol >= 5, `expected top end col >= 5, got ${invTop.cursorCol}`);
  const fwdRot = refineForwardSyncTarget(
    [{ left: span0.left - 2, top: span0.top - 2, width: span0.width + 4, height: span0.height + 4 }],
    rotBoxPage,
    rotBoxSrc,
    4,
  );
  assert.ok(fwdRot?.matchedWord && fwdRot.caret.width !== undefined && fwdRot.caret.width >= 6);

  // #10: Combining accent Cafe\u0301 never splits e from its combining mark
  const nfdLine = 'Cafe\u0301 next';
  const nfdPage = {
    pageNum: 1,
    viewportWidth: 400,
    viewportHeight: 400,
    spans: [{ str: 'Cafe\u0301 next', left: 50, top: 50, width: 56, height: 10, baselineY: 58, hasEOL: true }],
  };
  const nfdWord = buildPdfTextWords(nfdPage)[0];
  assert.equal(nfdWord.charXs.length, 5);
  const invRightNfd = refineInverseSyncTarget(nfdPage, nfdWord.left + nfdWord.width, 55, nfdLine, 1);
  assert.equal(invRightNfd.cursorCol, 5);
  const invBeforeAccent = refineInverseSyncTarget(nfdPage, nfdWord.charXs[3], 55, nfdLine, 1);
  assert.equal(invBeforeAccent.cursorCol, 3);
  const fwdAccent = refineForwardSyncTarget(
    [{ left: 48, top: 48, width: 62, height: 16 }],
    nfdPage,
    nfdLine,
    4,
  );
  assert.ok(fwdAccent?.matchedWord);
  assert.ok(Math.abs(fwdAccent.caret.x - nfdWord.charXs[3]) < 2 || Math.abs(fwdAccent.caret.x - nfdWord.charXs[4]) < 2);

  // #11: Colon filter preserves genuine colon under text in generated PDF.js font IDs while dropping \uwave font
  const genFontSpans = [
    { str: 'E', left: 100, top: 100, width: 8, height: 12, baselineY: 110, fontName: 'g_d0_f1', hasEOL: false },
    { str: ':', left: 101, top: 110, width: 3, height: 6, baselineY: 115, fontName: 'g_d0_f2', hasEOL: false },
    { str: 'Added', left: 200, top: 100, width: 35, height: 12, baselineY: 110, fontName: 'g_d0_f1', hasEOL: false },
    { str: '::::', left: 200, top: 111, width: 22, height: 6, baselineY: 116, fontName: 'g_d0_f7', hasEOL: false },
    { str: ':', left: 223, top: 111, width: 5, height: 6, baselineY: 116, fontName: 'g_d0_f7', hasEOL: true },
  ];
  const genFiltered = filterDecorativePdfSpans(genFontSpans);
  assert.ok(genFiltered.some((s) => s.fontName === 'g_d0_f2' && s.str === ':'));
  assert.ok(!genFiltered.some((s) => s.fontName === 'g_d0_f7'));
});

test('synctex-text: Round-3 review fixes (#1, #2, #3, #4, #9)', () => {
  // #1: Case-only math identifier change (x -> X, \delta -> \Delta) and literal Z vs \int cmex alias
  const caseNewSrc = 'Value $X + \\Delta$.';
  const caseDiffSrc = 'Value $\\DIFdel{x}\\DIFadd{X} + \\DIFdel{\\delta}\\DIFadd{\\Delta}$.';
  const casePage = {
    pageNum: 1,
    viewportWidth: 500,
    viewportHeight: 400,
    spans: [
      { str: 'Value ', left: 50, top: 100, width: 32, height: 10, baselineY: 108, hasEOL: false },
      { str: 'x + δ.', left: 84, top: 100, width: 38, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invCaseXNew = refineInverseSyncTarget(casePage, 87, 105, caseNewSrc, 1);
  assert.equal(invCaseXNew.matchQuality, 'context');
  const invCaseXDiff = refineInverseSyncTarget(casePage, 87, 105, caseDiffSrc, 1);
  assert.equal(invCaseXDiff.matchQuality, 'exact');
  assert.equal(caseDiffSrc.slice(invCaseXDiff.fromCol, invCaseXDiff.toCol), 'x');

  const invDeltaNew = refineInverseSyncTarget(casePage, 108, 105, caseNewSrc, 1);
  assert.equal(invDeltaNew.matchQuality, 'context');
  const invDeltaDiff = refineInverseSyncTarget(casePage, 108, 105, caseDiffSrc, 1);
  assert.equal(invDeltaDiff.matchQuality, 'exact');
  assert.equal(caseDiffSrc.slice(invDeltaDiff.fromCol, invDeltaDiff.toCol), '\\delta');

  // Prose word with different capitalization on the same inline-math line stays 'exact'
  const proseOnMathNew = 'value $X$.';
  const invProseCap = refineInverseSyncTarget(casePage, 62, 105, proseOnMathNew, 1);
  assert.equal(invProseCap.matchQuality, 'exact');
  assert.equal(proseOnMathNew.slice(invProseCap.fromCol, invProseCap.toCol), 'value');

  // Literal deleted Z vs new \int: non-cmex PDF glyph is 'context' against \int, 'exact' against Z
  const zNewSrc = '$\\int_\\Omega f$';
  const zDiffSrc = '$\\DIFdel{Z}\\DIFadd{\\int}_\\Omega f$';
  const literalZPage = {
    pageNum: 1,
    viewportWidth: 500,
    viewportHeight: 400,
    spans: [
      { str: 'Z', left: 100, top: 100, width: 10, height: 12, baselineY: 110, fontName: 'cmmi10', hasEOL: false },
      { str: 'Ω', left: 111, top: 106, width: 6, height: 7, baselineY: 112, fontName: 'cmr7', hasEOL: false },
      { str: 'f', left: 120, top: 100, width: 6, height: 10, baselineY: 108, fontName: 'cmmi10', hasEOL: true },
    ],
  };
  const invZNew = refineInverseSyncTarget(literalZPage, 105, 105, zNewSrc, 1);
  assert.equal(invZNew.matchQuality, 'context');
  const invZDiff = refineInverseSyncTarget(literalZPage, 105, 105, zDiffSrc, 1);
  assert.equal(invZDiff.matchQuality, 'exact');
  assert.equal(zDiffSrc.slice(invZDiff.fromCol, invZDiff.toCol), 'Z');

  // Confirmed cmex10 integral glyph matches \int directly as 'exact'
  const cmexIntPage = {
    pageNum: 1,
    viewportWidth: 500,
    viewportHeight: 400,
    spans: [
      { str: 'Z', left: 100, top: 100, width: 11, height: 18, baselineY: 114, fontName: 'cmex10', hasEOL: false },
      { str: 'Ω', left: 112, top: 106, width: 6, height: 7, baselineY: 112, fontName: 'cmr7', hasEOL: false },
      { str: 'f', left: 120, top: 100, width: 6, height: 10, baselineY: 108, fontName: 'cmmi10', hasEOL: true },
    ],
  };
  const invCmexInt = refineInverseSyncTarget(cmexIntPage, 105, 108, zNewSrc, 1);
  assert.equal(invCmexInt.matchQuality, 'exact');
  assert.equal(zNewSrc.slice(invCmexInt.fromCol, invCmexInt.toCol), '\\int');

  // #2: Prose lines after \end{equation} within the display-window must NOT inherit math mode
  const afterEqSrc = [
    '\\begin{equation}',
    '  y = x',
    '\\end{equation}',
    'The actual heading.',
  ].join('\n');
  const afterEqPage = {
    pageNum: 1,
    viewportWidth: 500,
    viewportHeight: 400,
    spans: [
      { str: 'y = x', left: 200, top: 120, width: 32, height: 10, baselineY: 128, hasEOL: true },
      { str: 'The actual heading.', left: 72, top: 155, width: 96, height: 10, baselineY: 163, hasEOL: true },
    ],
  };
  const invHeading = refineInverseSyncTarget(afterEqPage, 145, 160, afterEqSrc, 3);
  assert.equal(invHeading.line, 4);
  assert.equal(invHeading.matchQuality, 'exact');
  assert.equal('The actual heading.'.slice(invHeading.fromCol, invHeading.toCol), 'heading');

  // #3: Split 4-row align across pages: ambiguous identical rows downgrade without pageDisplayLines,
  // and map accurately with SyncTeX pageDisplayLines; distinct rows still map 'exact' without pageDisplayLines
  const split4DupSrc = [
    '\\begin{align}',
    '  x &= a \\\\',
    '  x &= a \\\\',
    '  x &= a \\\\',
    '  x &= a',
    '\\end{align}',
  ].join('\n');
  const split4Page2 = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x', left: 260, top: 120, width: 8, height: 10, baselineY: 128, hasEOL: false },
      { str: '= a', left: 270, top: 120, width: 18, height: 10, baselineY: 128, hasEOL: false },
      { str: '(3)', left: 520, top: 120, width: 16, height: 10, baselineY: 128, hasEOL: true },
      { str: 'x', left: 260, top: 144, width: 8, height: 10, baselineY: 152, hasEOL: false },
      { str: '= a', left: 270, top: 144, width: 18, height: 10, baselineY: 152, hasEOL: false },
      { str: '(4)', left: 520, top: 144, width: 16, height: 10, baselineY: 152, hasEOL: true },
    ],
  };
  const noHintRow3 = refineInverseSyncTarget(split4Page2, 264, 125, split4DupSrc, 6);
  assert.equal(noHintRow3.matchQuality, 'context');
  const noHintTag3 = refineInverseSyncTarget(split4Page2, 528, 125, split4DupSrc, 6);
  assert.equal(noHintTag3.matchQuality, 'context');

  const split4SyncTex = [
    'SyncTeX Version:1',
    'Input:1:main.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '!10',
    '{1',
    '[1,2:72,400:220,40:1,1',
    '(1,2:72,400:220,14:1,1',
    'x1,2:72,400',
    ')',
    '(1,3:72,424:220,14:1,1',
    'x1,3:72,424',
    ')',
    ']',
    '}',
    '!10',
    '{2',
    '[1,4:72,120:220,40:1,1',
    '(1,4:72,120:220,14:1,1',
    'x1,4:72,120',
    ')',
    '(1,5:72,144:220,14:1,1',
    'x1,5:72,144',
    ')',
    ']',
    '}',
    'Postamble:',
  ].join('\n');
  const split4Idx = parseSyncTex(split4SyncTex);
  const page2Lines = getFileLinesOnPage(split4Idx, 'main.tex', 2);
  assert.deepEqual(page2Lines, [4, 5]);
  const withHintRow3 = refineInverseSyncTarget(split4Page2, 264, 125, split4DupSrc, 6, {
    pageDisplayLines: page2Lines,
  });
  assert.equal(withHintRow3.line, 4);
  assert.equal(withHintRow3.matchQuality, 'exact');
  const withHintRow4 = refineInverseSyncTarget(split4Page2, 264, 149, split4DupSrc, 6, {
    pageDisplayLines: page2Lines,
  });
  assert.equal(withHintRow4.line, 5);
  assert.equal(withHintRow4.matchQuality, 'exact');

  const split4DistinctSrc = [
    '\\begin{align}',
    '  p &= q \\\\',
    '  r &= s \\\\',
    '  \\alpha &= \\beta \\\\',
    '  \\gamma &= \\delta',
    '\\end{align}',
  ].join('\n');
  const split4DistinctPage2 = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'α = β', left: 260, top: 120, width: 28, height: 10, baselineY: 128, hasEOL: false },
      { str: '(3)', left: 520, top: 120, width: 16, height: 10, baselineY: 128, hasEOL: true },
      { str: 'γ = δ', left: 260, top: 144, width: 28, height: 10, baselineY: 152, hasEOL: false },
      { str: '(4)', left: 520, top: 144, width: 16, height: 10, baselineY: 152, hasEOL: true },
    ],
  };
  const distinctRow3 = refineInverseSyncTarget(split4DistinctPage2, 264, 125, split4DistinctSrc, 6);
  assert.equal(distinctRow3.line, 4);
  assert.equal(distinctRow3.matchQuality, 'exact');
  const distinctRow4 = refineInverseSyncTarget(split4DistinctPage2, 284, 149, split4DistinctSrc, 6);
  assert.equal(distinctRow4.line, 5);
  assert.equal(distinctRow4.matchQuality, 'exact');

  // #4: Rotated vertical math subAtoms pick individual letters by advance-axis Y coordinate
  const rotMathSrc = 'Label $xyz$ end';
  const rVp = [1, 0, 0, -1, 0, 800];
  const rItem = [0, 10, -10, 0, 140, 400];
  const rm = Util.transform(rVp, rItem);
  const rmNx = Math.hypot(rm[0], rm[1]);
  const rux = rm[0] / rmNx;
  const ruy = rm[1] / rmNx;
  const rmNy = Math.hypot(rm[2], rm[3]);
  const rvx = rm[2] / rmNy;
  const rvy = rm[3] / rmNy;
  const rAdv = 24;
  const rAsc = 0.85 * rmNy;
  const rDesc = 0.2 * rmNy;
  const rbx = rm[4];
  const rby = rm[5];
  const rXs = [rbx + rvx * rAsc, rbx + rux * rAdv + rvx * rAsc, rbx - rvx * rDesc, rbx + rux * rAdv - rvx * rDesc];
  const rYs = [rby + rvy * rAsc, rby + ruy * rAdv + rvy * rAsc, rby - rvy * rDesc, rby + ruy * rAdv - rvy * rDesc];
  const rotMathPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      {
        str: 'xyz',
        left: Math.min(...rXs),
        top: Math.min(...rYs),
        width: Math.max(...rXs) - Math.min(...rXs),
        height: Math.max(...rYs) - Math.min(...rYs),
        baselineX: rbx,
        baselineY: rby,
        dirX: rux,
        dirY: ruy,
        advance: rAdv,
        hasEOL: true,
      },
    ],
  };
  const rmSpan = rotMathPage.spans[0];
  const invRotX = refineInverseSyncTarget(rotMathPage, rbx + 2, rmSpan.top + rmSpan.height - 2, rotMathSrc, 1);
  const invRotY = refineInverseSyncTarget(rotMathPage, rbx + 2, rmSpan.top + rmSpan.height * 0.5, rotMathSrc, 1);
  const invRotZ = refineInverseSyncTarget(rotMathPage, rbx + 2, rmSpan.top + 2, rotMathSrc, 1);
  assert.equal(rotMathSrc.slice(invRotX.fromCol, invRotX.toCol), 'x');
  assert.equal(rotMathSrc.slice(invRotY.fromCol, invRotY.toCol), 'y');
  assert.equal(rotMathSrc.slice(invRotZ.fromCol, invRotZ.toCol), 'z');

  // #9: Small inline and standalone 7pt ':::' colon runs are preserved while covered uwave '::::' is filtered
  const smallColonSpans = [
    { str: 'a', left: 50, top: 100, width: 6, height: 10, baselineY: 108, fontName: 'g_d0_f1', hasEOL: false },
    { str: ':::', left: 58, top: 101, width: 12, height: 7, baselineY: 108, fontName: 'g_d0_f3', hasEOL: false },
    { str: 'b', left: 72, top: 100, width: 6, height: 10, baselineY: 108, fontName: 'g_d0_f1', hasEOL: true },
    { str: ':::', left: 140, top: 140, width: 12, height: 7, baselineY: 147, fontName: 'g_d0_f4', hasEOL: true },
    { str: 'underlined', left: 200, top: 200, width: 48, height: 10, baselineY: 208, fontName: 'g_d0_f1', hasEOL: false },
    { str: '::::', left: 202, top: 211, width: 44, height: 6, baselineY: 216, fontName: 'g_d0_f7', hasEOL: true },
  ];
  const smallColonFiltered = filterDecorativePdfSpans(smallColonSpans);
  assert.ok(smallColonFiltered.some((s) => s.fontName === 'g_d0_f3' && s.str === ':::'));
  assert.ok(smallColonFiltered.some((s) => s.fontName === 'g_d0_f4' && s.str === ':::'));
  assert.ok(!smallColonFiltered.some((s) => s.fontName === 'g_d0_f7'));
});

test('synctex-text: Round-4 review fixes (#1, #2, #5, #6)', async () => {
  // #1: Split 4-row align on page 2 with matching neighbors above & below and with non-matching tagged neighbors
  const split4DupSrc = [
    '\\begin{align}',
    '  x &= a \\\\',
    '  x &= a \\\\',
    '  x &= a \\\\',
    '  x &= a',
    '\\end{align}',
  ].join('\n');
  const split4WithNeighborsPage2 = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = a', left: 260, top: 80, width: 28, height: 10, baselineY: 88, hasEOL: true },
      { str: 'x', left: 260, top: 120, width: 8, height: 10, baselineY: 128, hasEOL: false },
      { str: '= a', left: 270, top: 120, width: 18, height: 10, baselineY: 128, hasEOL: false },
      { str: '(3)', left: 520, top: 120, width: 16, height: 10, baselineY: 128, hasEOL: true },
      { str: 'x', left: 260, top: 144, width: 8, height: 10, baselineY: 152, hasEOL: false },
      { str: '= a', left: 270, top: 144, width: 18, height: 10, baselineY: 152, hasEOL: false },
      { str: '(4)', left: 520, top: 144, width: 16, height: 10, baselineY: 152, hasEOL: true },
      { str: 'x = a', left: 260, top: 184, width: 28, height: 10, baselineY: 192, hasEOL: true },
    ],
  };
  const invNeighborsRow3 = refineInverseSyncTarget(
    split4WithNeighborsPage2,
    264,
    125,
    split4DupSrc,
    6,
    { pageDisplayLines: [4, 5] },
  );
  assert.ok(invNeighborsRow3.line === 4 || invNeighborsRow3.line === 5);
  assert.equal(invNeighborsRow3.matchQuality, 'context');
  const invNeighborsRow4 = refineInverseSyncTarget(
    split4WithNeighborsPage2,
    264,
    149,
    split4DupSrc,
    6,
    { pageDisplayLines: [4, 5] },
  );
  assert.ok(invNeighborsRow4.line === 4 || invNeighborsRow4.line === 5);
  assert.equal(invNeighborsRow4.matchQuality, 'context');

  const split4TaggedNeighborsPage2 = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'p = q', left: 260, top: 80, width: 28, height: 10, baselineY: 88, hasEOL: false },
      { str: '(1)', left: 520, top: 80, width: 16, height: 10, baselineY: 88, hasEOL: true },
      { str: 'x', left: 260, top: 120, width: 8, height: 10, baselineY: 128, hasEOL: false },
      { str: '= a', left: 270, top: 120, width: 18, height: 10, baselineY: 128, hasEOL: false },
      { str: '(3)', left: 520, top: 120, width: 16, height: 10, baselineY: 128, hasEOL: true },
      { str: 'x', left: 260, top: 144, width: 8, height: 10, baselineY: 152, hasEOL: false },
      { str: '= a', left: 270, top: 144, width: 18, height: 10, baselineY: 152, hasEOL: false },
      { str: '(4)', left: 520, top: 144, width: 16, height: 10, baselineY: 152, hasEOL: true },
      { str: 'r = s', left: 260, top: 184, width: 28, height: 10, baselineY: 192, hasEOL: false },
      { str: '(5)', left: 520, top: 184, width: 16, height: 10, baselineY: 192, hasEOL: true },
    ],
  };
  const invUnmatchedTagRow3 = refineInverseSyncTarget(
    split4TaggedNeighborsPage2,
    264,
    125,
    split4DupSrc,
    6,
    { pageDisplayLines: [4, 5] },
  );
  const invUnmatchedTagRow4 = refineInverseSyncTarget(
    split4TaggedNeighborsPage2,
    264,
    149,
    split4DupSrc,
    6,
    { pageDisplayLines: [4, 5] },
  );
  assert.equal(invUnmatchedTagRow3.line, 4);
  assert.equal(invUnmatchedTagRow3.matchQuality, 'exact');
  assert.equal(invUnmatchedTagRow4.line, 5);
  assert.equal(invUnmatchedTagRow4.matchQuality, 'exact');

  const invUnmatchedNoHint = refineInverseSyncTarget(
    split4TaggedNeighborsPage2,
    264,
    125,
    split4DupSrc,
    6,
  );
  assert.equal(invUnmatchedNoHint.matchQuality, 'context');

  // #2: Compatibility NFKD (\ell vs l) stays 'context', while Unicode math italic 𝑥 (U+1D465) is 'exact'
  const ellNewSrc = '$\\ell$';
  const ellDiffSrc = '$\\DIFdel{l}\\DIFadd{\\ell}$';
  const ellPage = {
    pageNum: 1,
    viewportWidth: 400,
    viewportHeight: 400,
    spans: [{ str: 'l', left: 100, top: 100, width: 6, height: 10, baselineY: 108, hasEOL: true }],
  };
  const invEllNew = refineInverseSyncTarget(ellPage, 102, 105, ellNewSrc, 1);
  assert.equal(invEllNew.matchQuality, 'context');
  const invEllDiff = refineInverseSyncTarget(ellPage, 102, 105, ellDiffSrc, 1);
  assert.equal(invEllDiff.matchQuality, 'exact');
  assert.equal(ellDiffSrc.slice(invEllDiff.fromCol, invEllDiff.toCol), 'l');

  const mathItalicPage = {
    pageNum: 1,
    viewportWidth: 400,
    viewportHeight: 400,
    spans: [{ str: '\u{1D465}', left: 100, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true }],
  };
  const mathItalicLowerSrc = '$x$';
  const mathItalicUpperSrc = '$X$';
  assert.equal(refineInverseSyncTarget(mathItalicPage, 104, 105, mathItalicLowerSrc, 1).matchQuality, 'exact');
  assert.equal(refineInverseSyncTarget(mathItalicPage, 104, 105, mathItalicUpperSrc, 1).matchQuality, 'context');

  // #5: Real PDF.js extraction resolves /BaseFont /ABCDEF+CMEX10 vs /ABCDEF+CMMI10 on generated g_d0_f1 IDs
  const buildSingleGlyphPdf = (baseFont) => {
    const objs = [
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
      `4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /${baseFont} >> endobj`,
      '5 0 obj << /Length 31 >> stream\nBT /F1 12 Tf 50 100 Td (Z) Tj ET\nendstream endobj',
    ];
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
  };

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
  const invExtractedCmex = refineInverseSyncTarget(
    extractedCmexPage,
    cmexSpan.left + cmexSpan.width * 0.5,
    cmexSpan.top + cmexSpan.height * 0.5,
    '$\\int$',
    1,
  );
  assert.equal(invExtractedCmex.matchQuality, 'exact');
  assert.equal('$\\int$'.slice(invExtractedCmex.fromCol, invExtractedCmex.toCol), '\\int');

  const extractedCmmiPage = await extractSinglePageWithFonts('ABCDEF+CMMI10');
  const cmmiSpan = extractedCmmiPage.spans.find((s) => s.str === 'Z');
  assert.ok(cmmiSpan && /cmmi/i.test(cmmiSpan.fontName || ''), `expected resolved CMMI fontName, got ${cmmiSpan?.fontName}`);
  const invExtractedCmmiNew = refineInverseSyncTarget(
    extractedCmmiPage,
    cmmiSpan.left + cmmiSpan.width * 0.5,
    cmmiSpan.top + cmmiSpan.height * 0.5,
    '$\\int$',
    1,
  );
  assert.equal(invExtractedCmmiNew.matchQuality, 'context');
  const invExtractedCmmiDiff = refineInverseSyncTarget(
    extractedCmmiPage,
    cmmiSpan.left + cmmiSpan.width * 0.5,
    cmmiSpan.top + cmmiSpan.height * 0.5,
    '$\\DIFdel{Z}\\DIFadd{\\int}$',
    1,
  );
  assert.equal(invExtractedCmmiDiff.matchQuality, 'exact');
  assert.equal('$\\DIFdel{Z}\\DIFadd{\\int}$'.slice(invExtractedCmmiDiff.fromCol, invExtractedCmmiDiff.toCol), 'Z');

  // #6: Two-column opposite-baseline text does NOT preserve an underline \uwave run as inline
  const twoColWaveSpans = [
    { str: 'underlined', left: 60, top: 196, width: 48, height: 10, baselineY: 204, fontName: 'g_d0_f1', hasEOL: false },
    { str: '::::', left: 62, top: 207, width: 44, height: 6, baselineY: 212, fontName: 'g_d0_f7', hasEOL: false },
    { str: 'other column', left: 320, top: 204, width: 65, height: 10, baselineY: 212, fontName: 'g_d0_f1', hasEOL: true },
    { str: 'a', left: 60, top: 260, width: 6, height: 10, baselineY: 268, fontName: 'g_d0_f1', hasEOL: false },
    { str: ':::', left: 68, top: 261, width: 12, height: 7, baselineY: 268, fontName: 'g_d0_f3', hasEOL: false },
    { str: 'b', left: 82, top: 260, width: 6, height: 10, baselineY: 268, fontName: 'g_d0_f1', hasEOL: true },
  ];
  const twoColFiltered = filterDecorativePdfSpans(twoColWaveSpans);
  assert.ok(!twoColFiltered.some((s) => s.fontName === 'g_d0_f7'));
  assert.ok(twoColFiltered.some((s) => s.fontName === 'g_d0_f3' && s.str === ':::'));
});

test('synctex-text + pdf-text: Round-5 review fixes (#1, #2, #3, #4)', async () => {
  // #1a: Real multi-chunk PDF.js streamTextContent cancellation uses AbortException with zero stream errors
  const streamLines = [];
  for (let i = 0; i < 260; i++) {
    streamLines.push(`BT /F1 10 Tf 50 ${760 - (i % 70) * 10} Td (w${i}) Tj ET`);
  }
  const streamBody = streamLines.join('\n');
  const streamObjs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    `5 0 obj << /Length ${streamBody.length} >> stream\n${streamBody}\nendstream endobj`,
  ];
  let multiChunkPdf = '%PDF-1.4\n';
  const mcOffs = [0];
  for (const o of streamObjs) {
    mcOffs.push(multiChunkPdf.length);
    multiChunkPdf += `${o}\n`;
  }
  const mcXref = multiChunkPdf.length;
  multiChunkPdf += `xref\n0 ${streamObjs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= streamObjs.length; i++) {
    multiChunkPdf += `${String(mcOffs[i]).padStart(10, '0')} 00000 n \n`;
  }
  multiChunkPdf += `trailer << /Size ${streamObjs.length + 1} /Root 1 0 R >>\nstartxref\n${mcXref}\n%%EOF\n`;

  const mcDoc = await getDocument({
    data: encoder.encode(multiChunkPdf),
    useWorkerFetch: false,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;
  try {
    const mcPage = await mcDoc.getPage(1);
    const observedCancelReasons = [];
    const origStream = mcPage.streamTextContent.bind(mcPage);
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
    let cancelled = false;
    let cancelFn = null;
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

  // #1b: readCancellableTextContent waits for cancel acknowledgement before settling and releasing lock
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

  // #2: Authoritative pageDisplayLines enforce page-2 display rows even against reordered script context on page 1
  const splitXYSrc = [
    '\\begin{align}',
    '  x^{a}_{b}+z \\\\',
    '  x_{b}^{a}+z',
    '\\end{align}',
  ].join('\n');
  const splitXYPage2 = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x', left: 200, top: 100, width: 7, height: 10, baselineY: 108, hasEOL: false },
      { str: 'a', left: 208, top: 96, width: 6, height: 7, baselineY: 102, hasEOL: false },
      { str: 'b', left: 208, top: 105, width: 6, height: 7, baselineY: 110, hasEOL: false },
      { str: '+', left: 216, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: false },
      { str: 'z', left: 226, top: 100, width: 7, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invScriptA = refineInverseSyncTarget(splitXYPage2, 211, 99, splitXYSrc, 2, {
    pageDisplayLines: [3],
  });
  const invScriptB = refineInverseSyncTarget(splitXYPage2, 211, 108, splitXYSrc, 2, {
    pageDisplayLines: [3],
  });
  assert.equal(invScriptA.line, 3);
  assert.equal(invScriptA.matchQuality, 'exact');
  assert.equal(splitXYSrc.split('\n')[2].slice(invScriptA.fromCol, invScriptA.toCol), 'a');
  assert.equal(invScriptB.line, 3);
  assert.equal(invScriptB.matchQuality, 'exact');
  assert.equal(splitXYSrc.split('\n')[2].slice(invScriptB.fromCol, invScriptB.toCol), 'b');

  // Off-page fallback downgrades matchQuality from 'exact' to 'context' when matched outside authoritative pageDisplayLines
  const splitOffPageFallbackSrc = [
    '\\begin{align}',
    '  x + y = z + q \\\\',
    '  x + y = z + w',
    '\\end{align}',
  ].join('\n');
  const splitOffPageSpan = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x + y = z +', left: 200, top: 100, width: 62, height: 10, baselineY: 108, hasEOL: false },
      { str: 'q', left: 266, top: 100, width: 7, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invOffPageQ = refineInverseSyncTarget(splitOffPageSpan, 269, 105, splitOffPageFallbackSrc, 2, {
    pageDisplayLines: [3],
  });
  assert.equal(invOffPageQ.line, 2);
  assert.equal(invOffPageQ.matchQuality, 'context');

  // #3: Shared zoom-independent page text extractor deduplicates, enforces bounds, and holds settling slots until cancel ack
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
      let ctrl = {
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

  // #4: Narrow 10pt column gutter and multi-line 6.5pt column gutter do NOT preserve underline \uwave runs
  const narrow10PtSpans = [
    { str: 'underlined', left: 60, top: 196, width: 48, height: 10, baselineY: 204, fontName: 'g_d0_f1', hasEOL: false },
    { str: '::::', left: 62, top: 207, width: 44, height: 6, baselineY: 212, fontName: 'g_d0_f7', hasEOL: false },
    { str: 'next col', left: 116, top: 204, width: 44, height: 10, baselineY: 212, fontName: 'g_d0_f1', hasEOL: true },
    { str: 'a', left: 60, top: 260, width: 6, height: 10, baselineY: 268, fontName: 'g_d0_f1', hasEOL: false },
    { str: ':::', left: 68, top: 261, width: 12, height: 7, baselineY: 268, fontName: 'g_d0_f3', hasEOL: false },
    { str: 'b', left: 82, top: 260, width: 6, height: 10, baselineY: 268, fontName: 'g_d0_f1', hasEOL: true },
  ];
  const narrow10Filtered = filterDecorativePdfSpans(narrow10PtSpans);
  assert.ok(!narrow10Filtered.some((s) => s.fontName === 'g_d0_f7'));
  assert.ok(narrow10Filtered.some((s) => s.fontName === 'g_d0_f3' && s.str === ':::'));

  const multiLine65PtSpans = [
    { str: 'underlined', left: 60, top: 196, width: 48, height: 10, baselineY: 204, fontName: 'g_d0_f1', hasEOL: false },
    { str: '::::', left: 62, top: 207, width: 44, height: 6, baselineY: 212, fontName: 'g_d0_f7', hasEOL: false },
    { str: 'colB line1', left: 112.5, top: 204, width: 48, height: 10, baselineY: 212, fontName: 'g_d0_f1', hasEOL: true },
    { str: 'colB line2', left: 112.5, top: 216, width: 48, height: 10, baselineY: 224, fontName: 'g_d0_f1', hasEOL: true },
  ];
  const multiLine65Filtered = filterDecorativePdfSpans(multiLine65PtSpans);
  assert.ok(!multiLine65Filtered.some((s) => s.fontName === 'g_d0_f7'));
});

test('synctex-text + pdf-text: Round-6 review fixes (#1, #2, #3)', async () => {
  // #1a: Retiring/destroying a real PDF.js document during getOperatorList() unblocks all queued slots immediately
  const buildTwoPageFontPdf = (baseFont, t1, t2) => {
    const s1 = `BT /F1 12 Tf 50 100 Td (${t1}) Tj ET`;
    const s2 = `BT /F1 12 Tf 50 100 Td (${t2}) Tj ET`;
    const objs = [
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
      `4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /${baseFont} >> endobj`,
      `5 0 obj << /Length ${s1.length} >> stream\n${s1}\nendstream endobj`,
      '6 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >> endobj',
      `7 0 obj << /Length ${s2.length} >> stream\n${s2}\nendstream endobj`,
    ];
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

  // #1b: releaseDestroyedDocument unblocks a settling streamTextContent cancel immediately when worker dies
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

  // #2: Weak page hint retains page membership for exact hinted-page matches and marks off-page fallback as 'context'
  const macroDisplaySrc = [
    '\\begin{align}',
    '  x &= a+b+c+d+e+f+g \\\\',
    '  x &= \\longexpr',
    '\\end{align}',
  ].join('\n');
  const macroDisplayPage2 = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = a + b + c + d + e + f + g', left: 100, top: 100, width: 155, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invMacroX = refineInverseSyncTarget(macroDisplayPage2, 102, 105, macroDisplaySrc, 2, {
    pageDisplayLines: [3],
  });
  assert.equal(invMacroX.line, 3);
  assert.equal(invMacroX.matchQuality, 'exact');
  assert.equal(macroDisplaySrc.split('\n')[2].slice(invMacroX.fromCol, invMacroX.toCol), 'x');

  const invMacroEq = refineInverseSyncTarget(macroDisplayPage2, 114, 105, macroDisplaySrc, 2, {
    pageDisplayLines: [3],
  });
  assert.equal(invMacroEq.line, 3);
  assert.equal(invMacroEq.matchQuality, 'exact');
  assert.equal(macroDisplaySrc.split('\n')[2].slice(invMacroEq.fromCol, invMacroEq.toCol), '=');

  const invMacroA = refineInverseSyncTarget(macroDisplayPage2, 122, 105, macroDisplaySrc, 2, {
    pageDisplayLines: [3],
  });
  assert.equal(invMacroA.line, 2);
  assert.equal(invMacroA.matchQuality, 'context');

  const invMacroD = refineInverseSyncTarget(macroDisplayPage2, 174, 105, macroDisplaySrc, 2, {
    pageDisplayLines: [3],
  });
  assert.equal(invMacroD.line, 2);
  assert.equal(invMacroD.matchQuality, 'context');

  const macroAmbigSrc = [
    '\\begin{align}',
    '  x &= a+b+c+d+e+f+g \\\\',
    '  x &= \\longexpr \\\\',
    '  x &= \\otherexpr',
    '\\end{align}',
  ].join('\n');
  const invMacroAmbigX = refineInverseSyncTarget(macroDisplayPage2, 102, 105, macroAmbigSrc, 2, {
    pageDisplayLines: [3, 4],
  });
  assert.ok(invMacroAmbigX.line === 3 || invMacroAmbigX.line === 4);
  assert.equal(invMacroAmbigX.matchQuality, 'context');

  // #3: Cancelling high-priority SyncTeX lease reverts queued render job back to normal priority
  const prioStartOrder = [];
  const prioFinishMap = new Map();
  const prioDoc = {
    getPage: async (pageNum) => {
      prioStartOrder.push(pageNum);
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
            prioFinishMap.set(pageNum, () =>
              resolve({
                items: [
                  {
                    str: `p${pageNum}`,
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
  };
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
});

test('synctex-text + pdf-text: Round-7 review fixes (#1, #2)', async () => {
  // #1: Equation tag without nearby math row and whitespace fallback stay on hinted page and never falsely report 'exact'
  const splitTagSrc = [
    '\\begin{align}',
    '  x &= a + b \\\\',
    '  y &= c + d \\\\',
    '  z &= e + f \\\\',
    '  w &= g + h',
    '\\end{align}',
  ].join('\n');
  const isolatedTagPage = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Unrelated header', left: 100, top: 42, width: 80, height: 10, baselineY: 50, hasEOL: true },
      { str: '(3)', left: 520, top: 192, width: 16, height: 10, baselineY: 200, hasEOL: true },
    ],
  };
  const invIsolatedTag = refineInverseSyncTarget(isolatedTagPage, 526, 197, splitTagSrc, 1, {
    pageDisplayLines: [1, 4, 5],
  });
  assert.ok(invIsolatedTag.line === 4 || invIsolatedTag.line === 5);
  assert.equal(invIsolatedTag.matchQuality, 'context');

  const invWhitespace = refineInverseSyncTarget(isolatedTagPage, 300, 320, splitTagSrc, 1, {
    pageDisplayLines: [1, 4, 5],
  });
  assert.ok(invWhitespace.line === 4 || invWhitespace.line === 5);
  assert.equal(invWhitespace.matchQuality, 'fallback');

  const matchedTagPage = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'z = e + f', left: 240, top: 192, width: 52, height: 10, baselineY: 200, hasEOL: false },
      { str: '(3)', left: 520, top: 192, width: 16, height: 10, baselineY: 200, hasEOL: true },
    ],
  };
  const invMatchedTag = refineInverseSyncTarget(matchedTagPage, 526, 197, splitTagSrc, 1, {
    pageDisplayLines: [1, 4, 5],
  });
  assert.equal(invMatchedTag.line, 4);
  assert.equal(invMatchedTag.matchQuality, 'exact');

  // #2: Cancelling an earlier high-priority lease orders surviving normal leases on that job by their own seq
  const normalOrder = [];
  const normalFinish = new Map();
  const normalOrderDoc = {
    getPage: async (pageNum) => {
      normalOrder.push(pageNum);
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
            normalFinish.set(pageNum, () =>
              resolve({
                items: [
                  {
                    str: `n${pageNum}`,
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
  };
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

test('synctex-text: Round-8 review fixes (#1, #2, #3)', () => {
  // #1a: Equation tag beside -a=c does NOT pick -a=b as exact even with an ordinal map
  const abacSrc = [
    '\\begin{align}',
    '  -a &= b \\\\',
    '  -a &= c \\\\',
    '  y &= d',
    '\\end{align}',
  ].join('\n');
  const abacSwappedOrderPage = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '−a = c', left: 240, top: 100, width: 36, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 520, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: '−a = b', left: 240, top: 124, width: 36, height: 10, baselineY: 132, hasEOL: false },
      { str: '(2)', left: 520, top: 124, width: 16, height: 10, baselineY: 132, hasEOL: true },
    ],
  };
  const invAbacTag = refineInverseSyncTarget(abacSwappedOrderPage, 526, 105, abacSrc, 1, {
    pageDisplayLines: [1, 2, 3],
  });
  assert.equal(invAbacTag.line, 3);
  assert.equal(invAbacTag.matchQuality, 'exact');

  // #1b: Equation tag over a macro-heavy row where only '=' matches never reports 'exact'
  const macroTagSrc = [
    '\\begin{align}',
    '  \\firstMacro &= \\secondMacro \\\\',
    '  \\thirdMacro &= \\fourthMacro',
    '\\end{align}',
  ].join('\n');
  const macroTagPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'u = v + w', left: 240, top: 100, width: 52, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 520, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: 'p = q + r', left: 240, top: 124, width: 52, height: 10, baselineY: 132, hasEOL: false },
      { str: '(2)', left: 520, top: 124, width: 16, height: 10, baselineY: 132, hasEOL: true },
    ],
  };
  const invMacroTag = refineInverseSyncTarget(macroTagPage, 526, 105, macroTagSrc, 1);
  assert.equal(invMacroTag.matchQuality, 'context');

  // #2: Missing PDF text (null or empty spans) honors display page hints when falling back from delimiter line
  const splitHintSrc = [
    '\\begin{align}',
    '  x &= a + b \\\\',
    '  y &= c + d \\\\',
    '  z &= e + f \\\\',
    '  w &= g + h',
    '\\end{align}',
  ].join('\n');
  const nullFallback = refineInverseSyncTarget(null, 100, 100, splitHintSrc, 1, {
    pageDisplayLines: [1, 4, 5],
  });
  assert.equal(nullFallback.line, 4);
  assert.equal(nullFallback.matchQuality, 'fallback');

  const emptySpansFallback = refineInverseSyncTarget(
    { pageNum: 2, viewportWidth: 600, viewportHeight: 800, spans: [] },
    100,
    100,
    splitHintSrc,
    1,
    { pageDisplayLines: [1, 4, 5] },
  );
  assert.equal(emptySpansFallback.line, 4);
  assert.equal(emptySpansFallback.matchQuality, 'fallback');

  // #3: Hinted comment-only line (% page split) is excluded from page hints and fallbacks
  const commentSplitSrc = [
    '\\begin{align}',
    '  x &= a \\\\',
    '  % page split',
    '  y &= b \\\\',
    '  z &= c',
    '\\end{align}',
  ].join('\n');
  const commentTagPage = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Header', left: 100, top: 42, width: 40, height: 10, baselineY: 50, hasEOL: true },
      { str: '(2)', left: 520, top: 192, width: 16, height: 10, baselineY: 200, hasEOL: true },
    ],
  };
  const invCommentTag = refineInverseSyncTarget(commentTagPage, 526, 197, commentSplitSrc, 1, {
    pageDisplayLines: [1, 3, 4, 5],
  });
  assert.equal(invCommentTag.line, 4);
  assert.equal(invCommentTag.matchQuality, 'context');

  const invCommentWs = refineInverseSyncTarget(commentTagPage, 300, 320, commentSplitSrc, 1, {
    pageDisplayLines: [1, 3, 4, 5],
  });
  assert.equal(invCommentWs.line, 4);
  assert.equal(invCommentWs.matchQuality, 'fallback');

  const invCommentNull = refineInverseSyncTarget(null, 100, 100, commentSplitSrc, 1, {
    pageDisplayLines: [1, 3, 4, 5],
  });
  assert.equal(invCommentNull.line, 4);
  assert.equal(invCommentNull.matchQuality, 'fallback');
});

test('synctex-text: Round-9 review fixes (#1, #2, #3)', () => {
  // #1a: Glyphless tagged row 1 does NOT borrow evidence from adjacent row 16pt below
  const glyphlessTagSrc = [
    '\\begin{align}',
    '  \\firstGlyphless \\\\',
    '  c &= d',
    '\\end{align}',
  ].join('\n');
  const glyphlessTagPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '(1)', left: 520, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: 'c = d', left: 240, top: 116, width: 28, height: 10, baselineY: 124, hasEOL: false },
      { str: '(2)', left: 520, top: 116, width: 16, height: 10, baselineY: 124, hasEOL: true },
    ],
  };
  const invGlyphlessHitLine2 = refineInverseSyncTarget(glyphlessTagPage, 526, 105, glyphlessTagSrc, 2);
  assert.equal(invGlyphlessHitLine2.line, 2);
  assert.equal(invGlyphlessHitLine2.matchQuality, 'context');

  const invGlyphlessHitLine1 = refineInverseSyncTarget(glyphlessTagPage, 526, 105, glyphlessTagSrc, 1, {
    pageDisplayLines: [1, 2, 3],
  });
  assert.equal(invGlyphlessHitLine1.matchQuality, 'context');

  // #1b Positive control: tall fraction row (top=86..126, skewed baselineY=96) geometrically links centered tag (1) (top=101..111, baselineY=108)
  const tallFracSrc = [
    '\\begin{align}',
    '  a &= \\frac{u}{v} \\\\',
    '  b &= c',
    '\\end{align}',
  ].join('\n');
  const tallFracPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'u', left: 256, top: 86, width: 7, height: 10, baselineY: 94, hasEOL: false },
      { str: 'a =', left: 230, top: 101, width: 20, height: 10, baselineY: 109, hasEOL: false },
      { str: 'v', left: 256, top: 116, width: 7, height: 10, baselineY: 124, hasEOL: false },
      { str: '(1)', left: 520, top: 101, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: 'b = c', left: 230, top: 150, width: 28, height: 10, baselineY: 158, hasEOL: false },
      { str: '(2)', left: 520, top: 150, width: 16, height: 10, baselineY: 158, hasEOL: true },
    ],
  };
  const invTallFracTag = refineInverseSyncTarget(tallFracPage, 526, 106, tallFracSrc, 1);
  assert.equal(invTallFracTag.line, 2);
  assert.equal(invTallFracTag.matchQuality, 'exact');

  // #2a: Single matching visible token against multi-token PDF row (x = y) cannot report 'exact'
  const sparseMacroSrc = [
    '\\begin{align}',
    '  \\firstMacro \\\\',
    '  x \\secondMacro',
    '\\end{align}',
  ].join('\n');
  const sparseMacroPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = y', left: 240, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 520, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: 'z = w', left: 240, top: 124, width: 28, height: 10, baselineY: 132, hasEOL: false },
      { str: '(2)', left: 520, top: 124, width: 16, height: 10, baselineY: 132, hasEOL: true },
    ],
  };
  const invSparseSingleTok = refineInverseSyncTarget(sparseMacroPage, 526, 105, sparseMacroSrc, 1);
  assert.equal(invSparseSingleTok.matchQuality, 'context');

  // #2b: Unicode-operator-only overlap (× and +) cannot report 'exact'
  const unicodeOpOnlySrc = [
    '\\begin{align}',
    '  \\mA \\times \\mB + \\mC \\\\',
    '  \\mD &= \\mE',
    '\\end{align}',
  ].join('\n');
  const unicodeOpOnlyPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a × b + c', left: 240, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 520, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invUnicodeOpOnly = refineInverseSyncTarget(unicodeOpOnlyPage, 526, 105, unicodeOpOnlySrc, 1);
  assert.equal(invUnicodeOpOnly.matchQuality, 'context');

  // #2c: Sparse 2-token overlap on a long PDF row fails f1Score >= 0.45 gate
  const sparseLongRowSrc = [
    '\\begin{align}',
    '  x &= \\longOpaqueMacro \\\\',
    '  q &= r',
    '\\end{align}',
  ].join('\n');
  const sparseLongRowPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a + b + c + x = d + e + f', left: 200, top: 100, width: 130, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 520, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invSparseLongRow = refineInverseSyncTarget(sparseLongRowPage, 526, 105, sparseLongRowSrc, 1);
  assert.equal(invSparseLongRow.matchQuality, 'context');

  // #2d Positive controls: true single-token equation and full Unicode-operator equation stay 'exact'
  const singleTokSrc = ['\\begin{equation}', '  \\alpha', '\\end{equation}'].join('\n');
  const singleTokPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'α', left: 280, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 520, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invSingleTokExact = refineInverseSyncTarget(singleTokPage, 526, 105, singleTokSrc, 1);
  assert.equal(invSingleTokExact.line, 2);
  assert.equal(invSingleTokExact.matchQuality, 'exact');

  const fullUnicodeOpSrc = ['\\begin{align}', '  x \\times y &= z', '\\end{align}'].join('\n');
  const fullUnicodeOpPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x × y = z', left: 240, top: 100, width: 52, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 520, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invFullUnicodeOpExact = refineInverseSyncTarget(fullUnicodeOpPage, 526, 105, fullUnicodeOpSrc, 1);
  assert.equal(invFullUnicodeOpExact.line, 2);
  assert.equal(invFullUnicodeOpExact.matchQuality, 'exact');

  // #3: Standalone metadata lines (\label, \notag, \tag, \DIFaddbegin, \displaybreak[2]) are excluded from hints & fallbacks
  assert.equal(isPureMathDelimiterLine('\\label{eq:second}'), false);
  for (const metaLine of [
    '  \\label{eq:second}',
    '  \\notag',
    '  \\tag{2}',
    '  \\DIFaddbegin',
    '  \\displaybreak[2]',
  ]) {
    const metaSplitSrc = [
      '\\begin{align}',
      '  x &= a \\\\',
      metaLine,
      '  y &= b \\\\',
      '  z &= c',
      '\\end{align}',
    ].join('\n');
    const metaPage = {
      pageNum: 2,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Header', left: 100, top: 42, width: 40, height: 10, baselineY: 50, hasEOL: true },
        { str: '(2)', left: 520, top: 192, width: 16, height: 10, baselineY: 200, hasEOL: true },
      ],
    };
    const invNull = refineInverseSyncTarget(null, 100, 100, metaSplitSrc, 1, {
      pageDisplayLines: [1, 3, 4, 5],
    });
    assert.equal(invNull.line, 4);
    assert.equal(invNull.matchQuality, 'fallback');

    const invEmpty = refineInverseSyncTarget(
      { pageNum: 2, viewportWidth: 600, viewportHeight: 800, spans: [] },
      100,
      100,
      metaSplitSrc,
      1,
      { pageDisplayLines: [1, 3, 4, 5] },
    );
    assert.equal(invEmpty.line, 4);
    assert.equal(invEmpty.matchQuality, 'fallback');

    const invWs = refineInverseSyncTarget(metaPage, 300, 320, metaSplitSrc, 1, {
      pageDisplayLines: [1, 3, 4, 5],
    });
    assert.equal(invWs.line, 4);
    assert.equal(invWs.matchQuality, 'fallback');

    const invTag = refineInverseSyncTarget(metaPage, 526, 197, metaSplitSrc, 1, {
      pageDisplayLines: [1, 3, 4, 5],
    });
    assert.equal(invTag.line, 4);
    assert.equal(invTag.matchQuality, 'context');
  }

  // Coarse SyncTeX hit directly on standalone \label{eq:second} line falls back to body line 4
  const labelHitSrc = [
    '\\begin{align}',
    '  x &= a \\\\',
    '  \\label{eq:second}',
    '  y &= b \\\\',
    '  z &= c',
    '\\end{align}',
  ].join('\n');
  const invCoarseOnLabel = refineInverseSyncTarget(null, 100, 100, labelHitSrc, 3, {
    pageDisplayLines: [1, 3, 4, 5],
  });
  assert.equal(invCoarseOnLabel.line, 4);
  assert.equal(invCoarseOnLabel.matchQuality, 'fallback');

  // Unknown macro-only body line (\myFormulaMacro) is NOT treated as metadata-only
  const macroBodySrc = [
    '\\begin{align}',
    '  x &= a \\\\',
    '  \\myFormulaMacro \\\\',
    '  y &= b',
    '\\end{align}',
  ].join('\n');
  const invMacroBody = refineInverseSyncTarget(null, 100, 100, macroBodySrc, 1, {
    pageDisplayLines: [1, 3, 4],
  });
  assert.equal(invMacroBody.line, 3);
  assert.equal(invMacroBody.matchQuality, 'fallback');
});

test('synctex-text: Round-10 review fixes (#1, #2)', () => {
  // #1a: Isolated left-margin (leqno) equation tag on glyphless row recognizes isEquationTag and stays coarse/context
  const leqnoSrc = [
    '\\begin{align}',
    '  \\firstGlyphless \\\\',
    '  c &= d + 2',
    '\\end{align}',
  ].join('\n');
  const leqnoPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '(2)', left: 64, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: '(3)', left: 64, top: 116, width: 16, height: 10, baselineY: 124, hasEOL: false },
      { str: 'c = d + 2', left: 240, top: 116, width: 48, height: 10, baselineY: 124, hasEOL: true },
    ],
  };
  const leqnoTokens = buildPdfMathTokens(leqnoPage, true);
  assert.equal(
    leqnoTokens.some((t) => t.isEquationTag && t.text === '(2)'),
    true,
  );
  const invLeftTag = refineInverseSyncTarget(leqnoPage, 70, 105, leqnoSrc, 2);
  assert.equal(invLeftTag.line, 2);
  assert.equal(invLeftTag.matchQuality, 'context');

  // #1b: Two-column inner left-margin isolated (2) aligned with (3) at left=315 is also recognized; centered (2) is not
  const twoColLeftPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '(2)', left: 315, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: '(3)', left: 315, top: 124, width: 16, height: 10, baselineY: 132, hasEOL: false },
      { str: 'c = d + 2', left: 390, top: 124, width: 48, height: 10, baselineY: 132, hasEOL: true },
    ],
  };
  assert.equal(
    buildPdfMathTokens(twoColLeftPage, true).some((t) => t.isEquationTag && t.text === '(2)'),
    true,
  );
  const centeredParenPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '(2)', left: 292, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  assert.equal(
    buildPdfMathTokens(centeredParenPage, true).some((t) => t.isEquationTag),
    false,
  );

  // #2a: Display metadata arguments (\displaybreak[2], \tag{2}) never supply inverse tokens or emit '2'
  assert.equal(isNonBodyDisplayLine('  \\displaybreak[2]'), true);
  assert.equal(isNonBodyDisplayLine('  \\tag{2}'), true);
  assert.deepEqual(
    tokenizeLatexLine('  x &= a \\displaybreak[2]', 2, { includeMathSymbols: true, mathMode: true }).map(
      (t) => t.norm,
    ),
    ['x', '=', 'a'],
  );
  assert.deepEqual(
    tokenizeLatexLine('  x &= a \\tag{2}', 2, { includeMathSymbols: true, mathMode: true }).map(
      (t) => t.norm,
    ),
    ['x', '=', 'a'],
  );

  const metaTokenSrc = [
    '\\begin{align}',
    '  \\macroProducesTwo \\\\',
    '  \\displaybreak[2]',
    '  \\tag{2}',
    '  y &= b',
    '\\end{align}',
  ].join('\n');
  const metaTokenPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invMacroTwo = refineInverseSyncTarget(metaTokenPage, 244, 105, metaTokenSrc, 2);
  assert.notEqual(invMacroTwo.line, 3);
  assert.notEqual(invMacroTwo.line, 4);
  assert.notEqual(invMacroTwo.matchQuality, 'exact');

  // #2b: Forward row ordinals exclude standalone display metadata (\displaybreak[1], \tag{2})
  const fwdMetaLines = [
    '\\begin{align}',
    '  x &= a \\\\',
    '  \\displaybreak[1]',
    '  x &= a \\\\',
    '  \\tag{2}',
    '  x &= a',
    '\\end{align}',
  ];
  const bodyLines = collectDisplayMathBodyLines(fwdMetaLines, 1, fwdMetaLines.length);
  assert.deepEqual(bodyLines, [2, 4, 6]);
  const fwdPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = a', left: 240, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'x = a', left: 240, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
      { str: 'x = a', left: 240, top: 160, width: 28, height: 10, baselineY: 168, hasEOL: true },
    ],
  };
  const fwdRects = [
    { left: 235, top: 96, width: 40, height: 18 },
    { left: 235, top: 126, width: 40, height: 18 },
    { left: 235, top: 156, width: 40, height: 18 },
  ];
  const fwdFirstRow = refineForwardSyncTarget(
    fwdRects,
    fwdPage,
    fwdMetaLines[1],
    fwdMetaLines[1].indexOf('a'),
    {
      mathMode: true,
      blockLineIndex: bodyLines.indexOf(2),
      blockLineCount: bodyLines.length,
    },
  );
  assert.ok(fwdFirstRow && fwdFirstRow.matchedWord);
  assert.ok(
    fwdFirstRow.viewportRect.top < 115,
    `expected first PDF row top < 115, got ${fwdFirstRow.viewportRect.top}`,
  );
});

test('synctex-text: Round-11 review fixes (#1, #2, #3)', () => {
  // #1: Unnumbered flalign* left-aligned literal (2) vs numbered leqno left-margin (2)
  assert.equal(displayBlockCanHaveTags('flalign*', false), false);
  assert.equal(displayBlockCanHaveTags('flalign*', true), true);
  assert.equal(displayBlockCanHaveTags('align', false), true);

  const flalignSrcLines = [
    '\\begin{flalign*}',
    '  a &= b & \\\\',
    '  (2) &',
    '\\end{flalign*}',
  ];
  const flalignSrc = flalignSrcLines.join('\n');
  const flalignPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a = b', left: 72, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: '(2)', left: 72, top: 124, width: 16, height: 10, baselineY: 132, hasEOL: true },
    ],
  };
  const invFlalignTwo = refineInverseSyncTarget(flalignPage, 80, 129, flalignSrc, 2);
  assert.equal(invFlalignTwo.line, 3);
  assert.equal(flalignSrcLines[2].slice(invFlalignTwo.fromCol, invFlalignTwo.toCol), '2');
  assert.equal(invFlalignTwo.matchQuality, 'exact');

  const fwdFlalignTwo = refineForwardSyncTarget(
    [
      { left: 70, top: 96, width: 32, height: 16 },
      { left: 70, top: 120, width: 20, height: 16 },
    ],
    flalignPage,
    flalignSrcLines[2],
    flalignSrcLines[2].indexOf('2'),
    {
      mathMode: true,
      allowEquationTags: false,
      blockLineIndex: 1,
      blockLineCount: 2,
    },
  );
  assert.ok(fwdFlalignTwo && fwdFlalignTwo.matchedWord);
  assert.equal(fwdFlalignTwo.matchedText, '2');
  assert.ok(fwdFlalignTwo.viewportRect.top >= 120);

  // Even direct buildPdfMathTokens without source options keeps left-aligned (2) sharing formula left edge as non-tag
  const directFlalignTokens = buildPdfMathTokens(flalignPage, true);
  assert.equal(directFlalignTokens.some((t) => t.isEquationTag), false);
  assert.equal(directFlalignTokens.some((t) => !t.isEquationTag && t.norm === '2'), true);

  // Numbered align with leqno glyphless row 1 (2) + centered row 2 (no (3) on row 2) + wide prose line above STILL classifies (2) as tag
  const leqnoSoloSrc = [
    '\\begin{align}',
    '  \\firstGlyphless \\\\',
    '  c &= d + 2',
    '\\end{align}',
  ].join('\n');
  const leqnoSoloPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      {
        str: 'Taking inner products yields the standard energy identity below:',
        left: 60,
        top: 68,
        width: 480,
        height: 10,
        baselineY: 76,
        hasEOL: true,
      },
      { str: '(2)', left: 64, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: 'c = d + 2', left: 240, top: 124, width: 48, height: 10, baselineY: 132, hasEOL: true },
    ],
  };
  const leqnoSoloTokens = buildPdfMathTokens(leqnoSoloPage, true);
  assert.equal(
    leqnoSoloTokens.some((t) => t.isEquationTag && t.text === '(2)'),
    true,
  );
  const invLeqnoSolo = refineInverseSyncTarget(leqnoSoloPage, 72, 105, leqnoSoloSrc, 2);
  assert.equal(invLeqnoSolo.line, 2);
  assert.equal(invLeqnoSolo.matchQuality, 'context');

  // #2: Multi-line metadata continuations (\displaybreak\n[2], \tag\n{2}, \tag{\n  2\n}, [2] x &= a)
  const multiLineMetaSrc = [
    '\\begin{align}',
    '  \\macroProducesTwo \\\\',
    '  \\displaybreak',
    '  [2]',
    '  \\tag',
    '  {2}',
    '  \\tag{',
    '    2',
    '  }',
    '  y &= b',
    '\\end{align}',
  ].join('\n');
  const multiLineMetaPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invMultiMetaTwo = refineInverseSyncTarget(multiLineMetaPage, 244, 105, multiLineMetaSrc, 2);
  assert.equal(invMultiMetaTwo.line, 2);
  assert.notEqual(invMultiMetaTwo.matchQuality, 'exact');

  // Continuation [2] on same line as formula preserves exact source columns for following tokens
  const sameContSrcLines = [
    '\\begin{align}',
    '  \\displaybreak',
    '  [2] x &= a',
    '\\end{align}',
  ];
  const sameContAnalysis = analyzeDisplayMathBlock(sameContSrcLines, 1, sameContSrcLines.length);
  assert.equal(sameContAnalysis.byLine.get(2)?.isNonBody, true);
  assert.equal(sameContAnalysis.byLine.get(3)?.isNonBody, false);
  const maskedLine3 = sameContAnalysis.byLine.get(3)?.maskedText ?? '';
  assert.equal(maskedLine3.length, sameContSrcLines[2].length);
  assert.equal(maskedLine3.indexOf('a'), sameContSrcLines[2].indexOf('a'));

  const sameContPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = a', left: 240, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invSameContA = refineInverseSyncTarget(
    sameContPage,
    264,
    105,
    sameContSrcLines.join('\n'),
    3,
  );
  assert.equal(invSameContA.line, 3);
  assert.equal(sameContSrcLines[2].slice(invSameContA.fromCol, invSameContA.toCol), 'a');
  assert.equal(invSameContA.matchQuality, 'exact');

  // Forward row ordinals exclude multiline \displaybreak\n[1] and \tag\n{2}
  const fwdMultiMetaLines = [
    '\\begin{align}',
    '  x &= a \\\\',
    '  \\displaybreak',
    '  [1]',
    '  x &= a \\\\',
    '  \\tag',
    '  {2}',
    '  x &= a',
    '\\end{align}',
  ];
  const fwdMultiBodyLines = collectDisplayMathBodyLines(
    fwdMultiMetaLines,
    1,
    fwdMultiMetaLines.length,
  );
  assert.deepEqual(fwdMultiBodyLines, [2, 5, 8]);
  const fwdThreeSamePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = a', left: 240, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'x = a', left: 240, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
      { str: 'x = a', left: 240, top: 160, width: 28, height: 10, baselineY: 168, hasEOL: true },
    ],
  };
  const fwdThreeSameRects = [
    { left: 235, top: 96, width: 40, height: 18 },
    { left: 235, top: 126, width: 40, height: 18 },
    { left: 235, top: 156, width: 40, height: 18 },
  ];
  const fwdMultiMetaRow1 = refineForwardSyncTarget(
    fwdThreeSameRects,
    fwdThreeSamePage,
    fwdMultiMetaLines[1],
    fwdMultiMetaLines[1].indexOf('a'),
    {
      mathMode: true,
      blockLineIndex: fwdMultiBodyLines.indexOf(2),
      blockLineCount: fwdMultiBodyLines.length,
    },
  );
  assert.ok(fwdMultiMetaRow1 && fwdMultiMetaRow1.matchedWord);
  assert.ok(fwdMultiMetaRow1.viewportRect.top < 115);

  // #3: Opaque macro-only row \sameEquation \\ preserves 3 logical rows; \displaystyle without \\ does not inflate
  const macroRowLines = [
    '\\begin{align}',
    '  \\sameEquation \\\\',
    '  x &= a \\\\',
    '  x &= a',
    '\\end{align}',
  ];
  const macroBodyLines = collectDisplayMathBodyLines(macroRowLines, 1, macroRowLines.length);
  assert.deepEqual(macroBodyLines, [2, 3, 4]);
  const fwdMacroRow2 = refineForwardSyncTarget(
    fwdThreeSameRects,
    fwdThreeSamePage,
    macroRowLines[2],
    macroRowLines[2].indexOf('a'),
    {
      mathMode: true,
      blockLineIndex: macroBodyLines.indexOf(3),
      blockLineCount: macroBodyLines.length,
    },
  );
  assert.ok(fwdMacroRow2 && fwdMacroRow2.matchedWord);
  assert.ok(
    fwdMacroRow2.viewportRect.top >= 120 && fwdMacroRow2.viewportRect.top < 148,
    `expected second PDF row (120..148), got ${fwdMacroRow2.viewportRect.top}`,
  );

  const trailingMacroLines = [
    '\\begin{align}',
    '  x &= a \\\\',
    '  x &= a \\\\',
    '  \\sameEquation',
    '\\end{align}',
  ];
  assert.deepEqual(
    collectDisplayMathBodyLines(trailingMacroLines, 1, trailingMacroLines.length),
    [2, 3, 4],
  );

  const nonTermMacroLines = [
    '\\begin{align}',
    '  \\displaystyle',
    '  x &= a \\\\',
    '  x &= a',
    '\\end{align}',
  ];
  assert.deepEqual(
    collectDisplayMathBodyLines(nonTermMacroLines, 1, nonTermMacroLines.length),
    [3, 4],
  );
});

test('synctex-text: Round-12 review fixes (#1, #2, #3)', () => {
  // #1: Genuine margin tag (2) on glyphless row with x &= (2) on another row (or standalone (2) on another row)
  const crossRowLitSrc = [
    '\\begin{align}',
    '  \\glyphlessRow \\\\',
    '  x &= (2)',
    '\\end{align}',
  ].join('\n');

  const leqnoConfirmedCrossPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '(2)', left: 64, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: '(3)', left: 64, top: 124, width: 16, height: 10, baselineY: 132, hasEOL: false },
      { str: 'x = (2)', left: 240, top: 124, width: 34, height: 10, baselineY: 132, hasEOL: true },
    ],
  };
  const invLeqnoCross = refineInverseSyncTarget(leqnoConfirmedCrossPage, 72, 105, crossRowLitSrc, 2);
  assert.equal(invLeqnoCross.line, 2);
  assert.equal(invLeqnoCross.matchQuality, 'context');

  const reqnoUnconfirmedCrossPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '(2)', left: 520, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: 'x = (2)', left: 240, top: 124, width: 34, height: 10, baselineY: 132, hasEOL: true },
    ],
  };
  const invReqnoCrossLine2 = refineInverseSyncTarget(
    reqnoUnconfirmedCrossPage,
    528,
    105,
    crossRowLitSrc,
    2,
  );
  assert.equal(invReqnoCrossLine2.line, 2);
  assert.equal(invReqnoCrossLine2.matchQuality, 'context');

  const invReqnoCrossDelim = refineInverseSyncTarget(
    reqnoUnconfirmedCrossPage,
    528,
    105,
    crossRowLitSrc,
    1,
    { pageDisplayLines: [1, 2, 3] },
  );
  assert.equal(invReqnoCrossDelim.line, 2);
  assert.equal(invReqnoCrossDelim.matchQuality, 'context');

  // Row-scoped literal evidence: standalone (2) on row 2 does NOT disarm isolated (2) tag when coarse hit is row 1
  const rowScopedStandaloneSrc = [
    '\\begin{align}',
    '  \\glyphlessRow \\\\',
    '  (2) &',
    '\\end{align}',
  ].join('\n');
  const invRowScopedMargin = refineInverseSyncTarget(
    reqnoUnconfirmedCrossPage,
    528,
    105,
    rowScopedStandaloneSrc,
    2,
  );
  assert.equal(invRowScopedMargin.line, 2);
  assert.equal(invRowScopedMargin.matchQuality, 'context');

  // #2: Multi-line source equation gets 1 forward & inverse logical row ordinal across split lines
  const splitRowLines = [
    '\\begin{align}',
    '  x &=',
    '    y \\\\',
    '  x &= y \\\\',
    '  x &= y',
    '\\end{align}',
  ];
  const logicalRows = collectDisplayMathLogicalRows(splitRowLines, 1, splitRowLines.length);
  assert.equal(logicalRows.length, 3);
  assert.deepEqual(
    logicalRows.map((r) => r.lines),
    [[2, 3], [4], [5]],
  );
  assert.deepEqual(resolveDisplayMathRowOrdinal(logicalRows, 2), {
    blockLineIndex: 0,
    blockLineCount: 3,
  });
  assert.deepEqual(resolveDisplayMathRowOrdinal(logicalRows, 3), {
    blockLineIndex: 0,
    blockLineCount: 3,
  });
  assert.deepEqual(resolveDisplayMathRowOrdinal(logicalRows, 4), {
    blockLineIndex: 1,
    blockLineCount: 3,
  });
  assert.deepEqual(resolveDisplayMathRowOrdinal(logicalRows, 5), {
    blockLineIndex: 2,
    blockLineCount: 3,
  });

  const threeSplitPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = y', left: 240, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'x = y', left: 240, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
      { str: 'x = y', left: 240, top: 160, width: 28, height: 10, baselineY: 168, hasEOL: true },
    ],
  };
  const threeSplitRects = [
    { left: 235, top: 96, width: 40, height: 18 },
    { left: 235, top: 126, width: 40, height: 18 },
    { left: 235, top: 156, width: 40, height: 18 },
  ];
  const splitOrd = resolveDisplayMathRowOrdinal(logicalRows, 3);
  const fwdSplitY = refineForwardSyncTarget(
    threeSplitRects,
    threeSplitPage,
    splitRowLines[2],
    splitRowLines[2].indexOf('y'),
    {
      mathMode: true,
      initialInMath: true,
      blockLineIndex: splitOrd.blockLineIndex,
      blockLineCount: splitOrd.blockLineCount,
    },
  );
  assert.ok(fwdSplitY && fwdSplitY.matchedWord);
  assert.ok(fwdSplitY.viewportRect.top < 115);

  const invSplitY = refineInverseSyncTarget(
    threeSplitPage,
    264,
    105,
    splitRowLines.join('\n'),
    1,
  );
  assert.equal(invSplitY.line, 3);
  assert.equal(splitRowLines[2].slice(invSplitY.fromCol, invSplitY.toCol), 'y');
  assert.equal(invSplitY.matchQuality, 'exact');

  // #3: Row-spacing [2pt] carried across \\% and \\\n newline without swallowing non-dimen [a, b]
  const rowSpaceMetaSrc = [
    '\\begin{align}',
    '  \\macroProducesTwo \\\\% keep comment',
    '  [2pt]',
    '  y &= b',
    '\\end{align}',
  ].join('\n');
  const rowSpacePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invRowSpaceTwo = refineInverseSyncTarget(rowSpacePage, 244, 105, rowSpaceMetaSrc, 2);
  assert.equal(invRowSpaceTwo.line, 2);
  assert.notEqual(invRowSpaceTwo.matchQuality, 'exact');

  const rowSpaceInlineLines = [
    '\\begin{align}',
    '  \\macroProducesTwo \\\\%',
    '  [2pt] y &= b',
    '\\end{align}',
  ];
  const rowSpaceInlineAnalysis = analyzeDisplayMathBlock(
    rowSpaceInlineLines,
    1,
    rowSpaceInlineLines.length,
  );
  assert.equal(rowSpaceInlineAnalysis.byLine.get(3)?.isNonBody, false);
  assert.equal(
    rowSpaceInlineAnalysis.byLine.get(3)?.maskedText.indexOf('b'),
    rowSpaceInlineLines[2].indexOf('b'),
  );
  const invRowSpaceB = refineInverseSyncTarget(
    {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'y = b', left: 240, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
      ],
    },
    264,
    135,
    rowSpaceInlineLines.join('\n'),
    3,
  );
  assert.equal(invRowSpaceB.line, 3);
  assert.equal(rowSpaceInlineLines[2].slice(invRowSpaceB.fromCol, invRowSpaceB.toCol), 'b');
  assert.equal(invRowSpaceB.matchQuality, 'exact');

  const nonDimenBracketLines = [
    '\\begin{align}',
    '  x &= a \\\\',
    '  [a, b] &= c',
    '\\end{align}',
  ];
  const nonDimenAnalysis = analyzeDisplayMathBlock(
    nonDimenBracketLines,
    1,
    nonDimenBracketLines.length,
  );
  assert.equal(nonDimenAnalysis.byLine.get(3)?.isNonBody, false);
  assert.equal(
    nonDimenAnalysis.byLine.get(3)?.maskedText.includes('[a, b]'),
    true,
  );
});

test('synctex-text: Round-13 review fixes (#1, #2, #3)', () => {
  // #1: Split equation tag clicks use combined logical-row tokens for ranking and evidence check
  const splitTagLines = [
    '\\begin{align}',
    '  a + b',
    '  &= c + d \\\\',
    '  a + b &= c + e',
    '\\end{align}',
  ];
  const splitTagSrc = splitTagLines.join('\n');
  const twoBandSplitTagPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a + b = c + d', left: 220, top: 100, width: 70, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 500, top: 100, width: 14, height: 10, baselineY: 108, hasEOL: true },
      { str: 'a + b = c + e', left: 220, top: 130, width: 70, height: 10, baselineY: 138, hasEOL: false },
      { str: '(2)', left: 500, top: 130, width: 14, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  for (const coarseLine of [1, 4]) {
    const res2 = refineInverseSyncTarget(twoBandSplitTagPage, 507, 105, splitTagSrc, coarseLine);
    assert.equal(res2.line, 2);
    assert.equal(splitTagLines[1].slice(res2.fromCol, res2.toCol), 'a');
    assert.equal(res2.matchQuality, 'exact');
  }
  const oneBandSplitTagPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a + b = c + d', left: 220, top: 100, width: 70, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 500, top: 100, width: 14, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  for (const coarseLine of [1, 4]) {
    const res1 = refineInverseSyncTarget(oneBandSplitTagPage, 507, 105, splitTagSrc, coarseLine);
    assert.equal(res1.line, 2);
    assert.equal(splitTagLines[1].slice(res1.fromCol, res1.toCol), 'a');
    assert.equal(res1.matchQuality, 'exact');
  }

  const singleSplitTagLines = [
    '\\begin{equation}',
    '  a',
    '  = b + c + d',
    '\\end{equation}',
  ];
  const singleSplitTagPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a = b + c + d', left: 220, top: 100, width: 70, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 500, top: 100, width: 14, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invSingleSplitTag = refineInverseSyncTarget(
    singleSplitTagPage,
    507,
    105,
    singleSplitTagLines.join('\n'),
    1,
  );
  assert.equal(invSingleSplitTag.line, 2);
  assert.equal(invSingleSplitTag.matchQuality, 'exact');

  const sharedLineTagSrc = ['\\begin{align}', '  a &= b \\\\ c &= d', '\\end{align}'].join('\n');
  const sharedLineTagPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a = b', left: 240, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 500, top: 100, width: 14, height: 10, baselineY: 108, hasEOL: true },
      { str: 'c = d', left: 240, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: false },
      { str: '(2)', left: 500, top: 130, width: 14, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const sharedTag1 = refineInverseSyncTarget(sharedLineTagPage, 507, 105, sharedLineTagSrc, 2);
  assert.equal(sharedTag1.line, 2);
  assert.equal('  a &= b \\\\ c &= d'.slice(sharedTag1.fromCol, sharedTag1.toCol), 'a');
  assert.equal(sharedTag1.matchQuality, 'exact');
  const sharedTag2 = refineInverseSyncTarget(sharedLineTagPage, 507, 135, sharedLineTagSrc, 2);
  assert.equal(sharedTag2.line, 2);
  assert.equal('  a &= b \\\\ c &= d'.slice(sharedTag2.fromCol, sharedTag2.toCol), 'c');
  assert.equal(sharedTag2.matchQuality, 'exact');

  // #2: AMSMath row-spacing parser preserves [alpha] and non-% / non-contiguous [2pt]
  const ordinaryNewlineAlphaLines = [
    '\\begin{align}',
    '  x &= y \\\\',
    '  [\\alpha] &= z',
    '\\end{align}',
  ];
  const ordinaryAlphaAnalysis = analyzeDisplayMathBlock(
    ordinaryNewlineAlphaLines,
    1,
    ordinaryNewlineAlphaLines.length,
  );
  assert.equal(ordinaryAlphaAnalysis.byLine.get(3)?.isNonBody, false);
  assert.equal(
    ordinaryAlphaAnalysis.byLine.get(3)?.maskedText.includes('[\\alpha]'),
    true,
  );
  const alphaPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = y', left: 240, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: '[\u03B1] = z', left: 240, top: 130, width: 32, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invAlpha = refineInverseSyncTarget(
    alphaPage,
    247,
    135,
    ordinaryNewlineAlphaLines.join('\n'),
    3,
  );
  assert.equal(invAlpha.line, 3);
  assert.equal(ordinaryNewlineAlphaLines[2].slice(invAlpha.fromCol, invAlpha.toCol), '\\alpha');
  assert.equal(invAlpha.matchQuality, 'exact');

  const ordinaryNewlineDimenLines = [
    '\\begin{align}',
    '  x &= y \\\\',
    '  [2pt] y &= z',
    '\\end{align}',
  ];
  assert.equal(
    analyzeDisplayMathBlock(ordinaryNewlineDimenLines, 1, 4).byLine
      .get(3)
      ?.maskedText.includes('[2pt]'),
    true,
  );

  const spaceBeforeCommentLines = [
    '\\begin{align}',
    '  x &= y \\\\ % comment',
    '  [2pt] y &= z',
    '\\end{align}',
  ];
  assert.equal(
    analyzeDisplayMathBlock(spaceBeforeCommentLines, 1, 4).byLine
      .get(3)
      ?.maskedText.includes('[2pt]'),
    true,
  );

  const blankLineAfterPercentLines = [
    '\\begin{align}',
    '  x &= y \\\\%',
    '',
    '  [2pt] y &= z',
    '\\end{align}',
  ];
  assert.equal(
    analyzeDisplayMathBlock(blankLineAfterPercentLines, 1, 5).byLine
      .get(4)
      ?.maskedText.includes('[2pt]'),
    true,
  );

  const sameLineSpaceAlpha = ['\\begin{align}', '  x &= y \\\\ [\\alpha] &= z', '\\end{align}'];
  const sameLineSpaceMasked = analyzeDisplayMathBlock(sameLineSpaceAlpha, 1, 3).byLine.get(2)?.maskedText;
  assert.equal(sameLineSpaceMasked?.includes('[\\alpha]'), true);
  assert.equal(
    tokenizeLatexLine(sameLineSpaceAlpha[1], 2, { includeMathSymbols: true, mathMode: true }).some(
      (t) => t.norm === 'α',
    ),
    true,
  );

  const sameLineNoSpaceAlpha = ['\\begin{align}', '  x &= y \\\\[\\alpha] &= z', '\\end{align}'];
  const sameLineNoSpaceMasked = analyzeDisplayMathBlock(sameLineNoSpaceAlpha, 1, 3).byLine.get(2)?.maskedText;
  assert.equal(sameLineNoSpaceMasked?.includes('[\\alpha]'), true);
  assert.equal(
    tokenizeLatexLine(sameLineNoSpaceAlpha[1], 2, { includeMathSymbols: true, mathMode: true }).some(
      (t) => t.norm === 'α',
    ),
    true,
  );

  for (const validCase of [
    ['\\begin{align}', '  x &= y \\\\%', '  [2pt] y &= z', '\\end{align}'],
    ['\\begin{align}', '  x &= y \\\\%', '  % note', '  [2pt] y &= z', '\\end{align}'],
    ['\\begin{align}', '  x &= y \\\\*%', '  [2pt] y &= z', '\\end{align}'],
    ['\\begin{align}', '  x &= y \\\\%', '  *[2pt] y &= z', '\\end{align}'],
    ['\\begin{align}', '  x &= y \\\\[2pt] y &= z', '\\end{align}'],
  ]) {
    const an = analyzeDisplayMathBlock(validCase, 1, validCase.length);
    const yLineIdx = validCase.findIndex((l) => l.includes('y &= z'));
    const maskedYLine = an.byLine.get(yLineIdx + 1)?.maskedText;
    assert.ok(maskedYLine);
    assert.equal(maskedYLine.includes('[2pt]'), false);
    assert.equal(maskedYLine.indexOf('y &= z'), validCase[yLineIdx].indexOf('y &= z'));
  }

  // #3: Segment-level logical rows distinguish multiple equations sharing one physical line
  const twoOnOneLineSrc = ['\\begin{align}', '  x &= y \\\\ x &= y', '\\end{align}'];
  const twoOnOneRows = collectDisplayMathLogicalRows(twoOnOneLineSrc, 1, 3);
  assert.equal(twoOnOneRows.length, 2);
  assert.equal(twoOnOneRows[0].segments.length, 1);
  assert.equal(twoOnOneRows[1].segments.length, 1);
  assert.ok(twoOnOneRows[0].segments[0].endCol < twoOnOneRows[1].segments[0].startCol);

  const line2Text = twoOnOneLineSrc[1];
  const colFirstX = line2Text.indexOf('x');
  const colSecondX = line2Text.indexOf('x', colFirstX + 1);
  const ordFirst = resolveDisplayMathRowOrdinal(twoOnOneRows, 2, colFirstX);
  const ordSecond = resolveDisplayMathRowOrdinal(twoOnOneRows, 2, colSecondX);
  assert.deepEqual(ordFirst, { blockLineIndex: 0, blockLineCount: 2 });
  assert.deepEqual(ordSecond, { blockLineIndex: 1, blockLineCount: 2 });

  const twoEqualRowsPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = y', left: 240, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'x = y', left: 240, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const twoEqualSyncRects = [
    { left: 235, top: 96, width: 40, height: 18 },
    { left: 235, top: 126, width: 40, height: 18 },
  ];
  const fwdFirstX = refineForwardSyncTarget(twoEqualSyncRects, twoEqualRowsPage, line2Text, colFirstX, {
    mathMode: true,
    initialInMath: true,
    ...ordFirst,
  });
  const fwdSecondX = refineForwardSyncTarget(twoEqualSyncRects, twoEqualRowsPage, line2Text, colSecondX, {
    mathMode: true,
    initialInMath: true,
    ...ordSecond,
  });
  assert.ok(fwdFirstX && fwdFirstX.matchedWord && fwdFirstX.viewportRect.top < 115);
  assert.ok(fwdSecondX && fwdSecondX.matchedWord && fwdSecondX.viewportRect.top > 120);

  const seg0 = twoOnOneRows[0].segments[0];
  const seg1 = twoOnOneRows[1].segments[0];
  const fwdFirstSliced = refineForwardSyncTarget(
    twoEqualSyncRects,
    twoEqualRowsPage,
    line2Text.slice(seg0.startCol, seg0.endCol),
    colFirstX - seg0.startCol,
    { mathMode: true, initialInMath: true, ...ordFirst },
  );
  const fwdSecondSliced = refineForwardSyncTarget(
    twoEqualSyncRects,
    twoEqualRowsPage,
    line2Text.slice(seg1.startCol, seg1.endCol),
    colSecondX - seg1.startCol,
    { mathMode: true, initialInMath: true, ...ordSecond },
  );
  assert.ok(fwdFirstSliced && fwdFirstSliced.matchedWord && fwdFirstSliced.viewportRect.top < 115);
  assert.ok(fwdSecondSliced && fwdSecondSliced.matchedWord && fwdSecondSliced.viewportRect.top > 120);

  const invFirstX = refineInverseSyncTarget(
    twoEqualRowsPage,
    243,
    105,
    twoOnOneLineSrc.join('\n'),
    2,
  );
  const invSecondX = refineInverseSyncTarget(
    twoEqualRowsPage,
    243,
    135,
    twoOnOneLineSrc.join('\n'),
    2,
  );
  assert.equal(invFirstX.line, 2);
  assert.equal(invFirstX.fromCol, colFirstX);
  assert.equal(invFirstX.matchQuality, 'exact');
  assert.equal(invSecondX.line, 2);
  assert.equal(invSecondX.fromCol, colSecondX);
  assert.equal(invSecondX.matchQuality, 'exact');

  const mixedSplitSharedLines = [
    '\\begin{align}',
    '  a +',
    '  b &= c \\\\ x &= y',
    '\\end{align}',
  ];
  const mixedRows = collectDisplayMathLogicalRows(mixedSplitSharedLines, 1, 4);
  assert.equal(mixedRows.length, 2);
  assert.deepEqual(mixedRows[0].lines, [2, 3]);
  assert.deepEqual(mixedRows[1].lines, [3]);
  assert.deepEqual(resolveDisplayMathRowOrdinal(mixedRows, 2), {
    blockLineIndex: 0,
    blockLineCount: 2,
  });
  assert.deepEqual(
    resolveDisplayMathRowOrdinal(mixedRows, 3, mixedSplitSharedLines[2].indexOf('b')),
    { blockLineIndex: 0, blockLineCount: 2 },
  );
  assert.deepEqual(
    resolveDisplayMathRowOrdinal(mixedRows, 3, mixedSplitSharedLines[2].indexOf('x')),
    { blockLineIndex: 1, blockLineCount: 2 },
  );
});

test('synctex-text: Round-14 review fixes (#1, #2, #3)', () => {
  // #1: \\ inside braced \substack{...} does not split outer equation rows
  const substackSingleLine = [
    '\\begin{align}',
    '  \\sum_{\\substack{i \\ge 0 \\\\ j \\ge 0 \\\\ k \\ge 0}} x_{ijk} &= y \\\\',
    '  u &= y \\\\',
    '  v &= y',
    '\\end{align}',
  ];
  const substackRows = collectDisplayMathLogicalRows(
    substackSingleLine,
    1,
    substackSingleLine.length,
  );
  assert.equal(substackRows.length, 3);
  assert.deepEqual(
    substackRows.map((r) => r.lines),
    [[2], [3], [4]],
  );
  const subOrd = resolveDisplayMathRowOrdinal(substackRows, 2);
  assert.deepEqual(subOrd, { blockLineIndex: 0, blockLineCount: 3 });

  const substackPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '∑', left: 200, top: 100, width: 12, height: 14, baselineY: 110, hasEOL: false },
      { str: 'x', left: 222, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: false },
      { str: '= y', left: 234, top: 100, width: 20, height: 10, baselineY: 108, hasEOL: true },
      { str: 'u = y', left: 222, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
      { str: 'v = y', left: 222, top: 160, width: 28, height: 10, baselineY: 168, hasEOL: true },
    ],
  };
  const substackRects = [
    { left: 195, top: 96, width: 70, height: 18 },
    { left: 215, top: 126, width: 50, height: 18 },
    { left: 215, top: 156, width: 50, height: 18 },
  ];
  const fwdSubY = refineForwardSyncTarget(
    substackRects,
    substackPage,
    substackSingleLine[1],
    substackSingleLine[1].lastIndexOf('y'),
    {
      mathMode: true,
      initialInMath: true,
      ...subOrd,
    },
  );
  assert.ok(fwdSubY && fwdSubY.matchedWord && fwdSubY.viewportRect.top < 115);

  const substackMultiLine = [
    '\\begin{align}',
    '  \\sum_{\\substack{',
    '    i \\ge 0 \\\\',
    '    j \\ge 0',
    '  }} x_{ij} &= y \\\\',
    '  u &= y \\\\',
    '  v &= y',
    '\\end{align}',
  ];
  const subMultiRows = collectDisplayMathLogicalRows(
    substackMultiLine,
    1,
    substackMultiLine.length,
  );
  assert.equal(subMultiRows.length, 3);
  assert.deepEqual(
    subMultiRows.map((r) => r.lines),
    [[2, 3, 4, 5], [6], [7]],
  );
  for (const ln of [2, 3, 4, 5]) {
    assert.deepEqual(resolveDisplayMathRowOrdinal(subMultiRows, ln), {
      blockLineIndex: 0,
      blockLineCount: 3,
    });
  }

  // #2: Valid e-TeX / calc row-spacing expressions are masked while non-dimen brackets stay body
  const sameLineDimexprLines = [
    '\\begin{align}',
    '  \\macroProducesTwo \\\\[\\dimexpr 2pt+1pt\\relax]',
    '  y &= b',
    '\\end{align}',
  ];
  const dimexprPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invSameDimexpr = refineInverseSyncTarget(
    dimexprPage,
    244,
    105,
    sameLineDimexprLines.join('\n'),
    2,
  );
  assert.equal(invSameDimexpr.line, 2);
  assert.notEqual(invSameDimexpr.matchQuality, 'exact');

  const percentDimexprLines = [
    '\\begin{align}',
    '  \\macroProducesTwo \\\\%',
    '  [\\dimexpr 2pt+1pt\\relax]',
    '  y &= b',
    '\\end{align}',
  ];
  const percentDimexprAnalysis = analyzeDisplayMathBlock(
    percentDimexprLines,
    1,
    percentDimexprLines.length,
  );
  assert.equal(percentDimexprAnalysis.byLine.get(3)?.isNonBody, true);
  assert.equal(percentDimexprAnalysis.byLine.get(3)?.maskedText.trim(), '');
  const invPercentDimexpr = refineInverseSyncTarget(
    dimexprPage,
    244,
    105,
    percentDimexprLines.join('\n'),
    2,
  );
  assert.equal(invPercentDimexpr.line, 2);
  assert.notEqual(invPercentDimexpr.matchQuality, 'exact');

  for (const validExpr of [
    ['\\begin{align}', '  \\macroProducesTwo \\\\[\\glueexpr 2pt plus 1pt\\relax]', '  y &= b', '\\end{align}'],
    ['\\begin{align}', '  \\macroProducesTwo \\\\[2pt + 1pt]', '  y &= b', '\\end{align}'],
    ['\\begin{align}', '  \\macroProducesTwo \\\\[\\dimexpr 2pt +', '  1pt\\relax]', '  y &= b', '\\end{align}'],
  ]) {
    const an = analyzeDisplayMathBlock(validExpr, 1, validExpr.length);
    for (let ln = 2; ln <= validExpr.length - 2; ln++) {
      assert.equal(an.byLine.get(ln)?.maskedText.includes('2pt'), false);
    }
    const lastMetaLn = validExpr.length - 2;
    assert.equal(an.byLine.get(lastMetaLn)?.maskedText.includes('pt'), false);
    assert.equal(an.byLine.get(validExpr.length - 1)?.isNonBody, false);
  }

  for (const negCase of [
    ['\\begin{align}', '  x &= y \\\\[\\alpha]', '\\end{align}'],
    ['\\begin{align}', '  x &= y \\\\[a + b]', '\\end{align}'],
  ]) {
    const an = analyzeDisplayMathBlock(negCase, 1, negCase.length);
    assert.equal(an.byLine.get(2)?.maskedText.includes('['), true);
  }

  // #3: Deleted-text bestPair fallback cannot cross \\ equation boundaries, yet crosses within same logical row
  const sharedLineEqSrc = ['\\begin{align}', '  x &= a \\\\ b &= z', '\\end{align}'].join('\n');
  const colEndOfA = '  x &= a \\\\ b &= z'.indexOf('a') + 1;
  const crossEqPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = a', left: 200, top: 100, width: 32, height: 10, baselineY: 108, hasEOL: false },
      { str: 'd', left: 242, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: false },
      { str: 'b = z', left: 260, top: 100, width: 32, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invCrossShared = refineInverseSyncTarget(crossEqPage, 246, 105, sharedLineEqSrc, 2);
  assert.notEqual(invCrossShared.cursorCol, colEndOfA);

  const adjacentLineEqLines = [
    '\\begin{align}',
    '  x &= a \\\\',
    '  b &= z',
    '\\end{align}',
  ];
  const invCrossAdjacent = refineInverseSyncTarget(
    crossEqPage,
    246,
    105,
    adjacentLineEqLines.join('\n'),
    3,
  );
  assert.notEqual(invCrossAdjacent.line, 2);

  const sameLogicalSplitLines = [
    '\\begin{align}',
    '  x &= a',
    '  b &= z',
    '\\end{align}',
  ];
  const invSameLogicalSplit = refineInverseSyncTarget(
    crossEqPage,
    246,
    105,
    sameLogicalSplitLines.join('\n'),
    3,
  );
  assert.equal(invSameLogicalSplit.matchQuality, 'context');
  assert.equal(invSameLogicalSplit.matchedWord, false);
  assert.equal(invSameLogicalSplit.line, 3);
  assert.equal(invSameLogicalSplit.cursorCol, sameLogicalSplitLines[2].indexOf('b'));
});

test('synctex-text: Round-15 review fixes (#1, #2, #3)', () => {
  // #1: Grouping brace / \bgroup around entire display does not suppress inner top-level row breaks
  for (const [openGroup, closeGroup] of [
    ['{\\small\\begin{align}', '\\end{align}}'],
    ['\\bgroup\\small\\begin{align}', '\\end{align}\\egroup'],
  ]) {
    const groupedLines = [
      openGroup,
      '  x &= y \\\\',
      '  x &= y \\\\',
      '  x &= y',
      closeGroup,
    ];
    const groupedRows = collectDisplayMathLogicalRows(groupedLines, 1, groupedLines.length);
    assert.deepEqual(
      groupedRows.map((r) => r.lines),
      [[2], [3], [4]],
    );
    const ordRow2 = resolveDisplayMathRowOrdinal(groupedRows, 3);
    assert.deepEqual(ordRow2, { blockLineIndex: 1, blockLineCount: 3 });

    const groupedPage = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'x = y', left: 240, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
        { str: 'x = y', left: 240, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
        { str: 'x = y', left: 240, top: 160, width: 28, height: 10, baselineY: 168, hasEOL: true },
      ],
    };
    const groupedRects = [
      { left: 235, top: 96, width: 40, height: 18 },
      { left: 235, top: 126, width: 40, height: 18 },
      { left: 235, top: 156, width: 40, height: 18 },
    ];
    const fwdGrouped = refineForwardSyncTarget(
      groupedRects,
      groupedPage,
      groupedLines[2],
      groupedLines[2].indexOf('x'),
      { mathMode: true, initialInMath: true, ...ordRow2 },
    );
    assert.ok(fwdGrouped && fwdGrouped.matchedWord);
    assert.ok(fwdGrouped.viewportRect.top > 120 && fwdGrouped.viewportRect.top < 145);
  }

  const groupedWithSubstack = [
    '{\\small\\begin{align}',
    '  \\sum_{\\substack{i \\ge 0 \\\\ j \\ge 0}} x_{ij} &= y \\\\',
    '  u &= y',
    '\\end{align}}',
  ];
  const subGroupedRows = collectDisplayMathLogicalRows(
    groupedWithSubstack,
    1,
    groupedWithSubstack.length,
  );
  assert.deepEqual(
    subGroupedRows.map((r) => r.lines),
    [[2], [3]],
  );

  // #2: Custom \tag{A}, \tag*{A}, multi-span ( A ), and \tag{H1}
  const customTagSrc = [
    '\\begin{align}',
    '  x &= 1 \\tag{A} \\\\',
    '  A &= 2',
    '\\end{align}',
  ].join('\n');
  const customParenPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 220, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 500, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2', left: 220, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invCustomParenTag = refineInverseSyncTarget(customParenPage, 508, 105, customTagSrc, 1);
  assert.equal(invCustomParenTag.line, 2);
  assert.equal('  x &= 1 \\tag{A} \\\\'.slice(invCustomParenTag.fromCol, invCustomParenTag.toCol), 'x');
  assert.equal(invCustomParenTag.matchQuality, 'exact');

  const multiSpanTagPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 220, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: false },
      { str: '(', left: 500, top: 100, width: 4, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A', left: 504, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: false },
      { str: ')', left: 512, top: 100, width: 4, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2', left: 220, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invMultiSpanTag = refineInverseSyncTarget(multiSpanTagPage, 508, 105, customTagSrc, 1);
  assert.equal(invMultiSpanTag.line, 2);
  assert.equal('  x &= 1 \\tag{A} \\\\'.slice(invMultiSpanTag.fromCol, invMultiSpanTag.toCol), 'x');
  assert.equal(invMultiSpanTag.matchQuality, 'exact');

  const customStarTagSrc = [
    '\\begin{align}',
    '  x &= 1 \\tag*{A} \\\\',
    '  A &= 2',
    '\\end{align}',
  ].join('\n');
  const customBarePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 220, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A', left: 500, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2', left: 220, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invCustomStarTag = refineInverseSyncTarget(customBarePage, 504, 105, customStarTagSrc, 1);
  assert.equal(invCustomStarTag.line, 2);
  assert.equal('  x &= 1 \\tag*{A} \\\\'.slice(invCustomStarTag.fromCol, invCustomStarTag.toCol), 'x');
  assert.equal(invCustomStarTag.matchQuality, 'exact');

  const invFormulaBodyA = refineInverseSyncTarget(customBarePage, 223, 135, customStarTagSrc, 3);
  assert.equal(invFormulaBodyA.line, 3);
  assert.equal('  A &= 2'.slice(invFormulaBodyA.fromCol, invFormulaBodyA.toCol), 'A');
  assert.equal(invFormulaBodyA.matchQuality, 'exact');

  const fwdBodyA = refineForwardSyncTarget(
    [
      { left: 215, top: 96, width: 300, height: 18 },
      { left: 215, top: 126, width: 40, height: 18 },
    ],
    customBarePage,
    '  A &= 2',
    2,
    {
      mathMode: true,
      initialInMath: true,
      blockLineIndex: 1,
      blockLineCount: 2,
      allowEquationTags: true,
      explicitTagLabels: new Set(['a']),
    },
  );
  assert.ok(fwdBodyA && fwdBodyA.matchedWord);
  assert.ok(fwdBodyA.viewportRect.left < 300 && fwdBodyA.viewportRect.top > 120);

  // #3: eqnarray space-skipping + \newlength declared lengths
  for (const eqnBreakCase of [
    ['\\begin{eqnarray}', '  \\macroProducesTwo \\\\ [2pt]', '  y &=& b', '\\end{eqnarray}'],
    ['\\begin{eqnarray}', '  \\macroProducesTwo \\\\', '  [2pt]', '  y &=& b', '\\end{eqnarray}'],
    ['\\begin{eqnarray}', '  \\macroProducesTwo \\\\ * [2pt]', '  y &=& b', '\\end{eqnarray}'],
  ]) {
    const src = eqnBreakCase.join('\n');
    const twoPage = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true },
      ],
    };
    const invEqnTwo = refineInverseSyncTarget(twoPage, 244, 105, src, 2);
    assert.equal(invEqnTwo.line, 2);
    assert.notEqual(invEqnTwo.matchQuality, 'exact');
  }

  // AMSMath align still preserves \[2pt] and \[\alpha] after ordinary newline / space
  const alignOrdSpace = analyzeDisplayMathBlock(
    ['\\begin{align}', '  x &= y \\\\', '  [2pt] y &= z', '\\end{align}'],
    1,
    4,
    { envName: 'align' },
  );
  assert.equal(alignOrdSpace.byLine.get(3)?.maskedText.includes('[2pt]'), true);

  for (const newlenSrcLines of [
    [
      '\\newlength{\\rowgap}',
      '\\setlength{\\rowgap}{4pt}',
      '\\begin{align}',
      '  \\macroProducesTwo \\\\[2\\rowgap]',
      '  y &= b',
      '\\end{align}',
    ],
    [
      '\\newlength{\\rowgap}',
      '\\begin{align}',
      '  \\macroProducesTwo \\\\%',
      '  [2\\rowgap]',
      '  y &= b',
      '\\end{align}',
    ],
  ]) {
    const src = newlenSrcLines.join('\n');
    const decls = extractDeclaredLengthMacros(src);
    assert.equal(decls.has('rowgap'), true);
    const twoPage = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true },
      ],
    };
    const macroLn = newlenSrcLines.findIndex((l) => l.includes('\\macroProducesTwo')) + 1;
    const invNewLen = refineInverseSyncTarget(twoPage, 244, 105, src, macroLn);
    assert.equal(invNewLen.line, macroLn);
    assert.notEqual(invNewLen.matchQuality, 'exact');
  }

  const commentedDeclLines = [
    '% \\newlength{\\alpha}',
    '\\begin{align}',
    '  x &= y \\\\[\\alpha] &= z',
    '\\end{align}',
  ];
  assert.equal(extractDeclaredLengthMacros(commentedDeclLines).has('alpha'), false);
  const commentedDeclAnalysis = analyzeDisplayMathBlock(commentedDeclLines, 2, 4, {
    envName: 'align',
  });
  assert.equal(commentedDeclAnalysis.byLine.get(3)?.maskedText.includes('[\\alpha]'), true);
});

test('synctex-text: Round-16 review fixes (#1, #2, #3)', () => {
  // #1: Two-column inner-margin custom tags use local column bounds
  const twoColCustomSrc = [
    '\\begin{align}',
    '  x &= 1 \\tag{A} \\\\',
    '  A &= 2',
    '\\end{align}',
  ].join('\n');
  const twoColLeftOnlyPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 260, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2', left: 100, top: 130, width: 30, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invLeftInnerTag = refineInverseSyncTarget(
    twoColLeftOnlyPage,
    268,
    105,
    twoColCustomSrc,
    1,
  );
  assert.equal(invLeftInnerTag.line, 2);
  assert.equal('  x &= 1 \\tag{A} \\\\'.slice(invLeftInnerTag.fromCol, invLeftInnerTag.toCol), 'x');
  assert.equal(invLeftInnerTag.matchQuality, 'exact');

  const twoColWithRightProsePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 260, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'Right column prose text here', left: 320, top: 100, width: 220, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2', left: 100, top: 130, width: 30, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invWithRightProse = refineInverseSyncTarget(
    twoColWithRightProsePage,
    268,
    105,
    twoColCustomSrc,
    1,
  );
  assert.equal(invWithRightProse.line, 2);
  assert.equal('  x &= 1 \\tag{A} \\\\'.slice(invWithRightProse.fromCol, invWithRightProse.toCol), 'x');
  assert.equal(invWithRightProse.matchQuality, 'exact');

  const twoColMultiSpanPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(', left: 260, top: 100, width: 4, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A', left: 264, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: false },
      { str: ')', left: 272, top: 100, width: 4, height: 10, baselineY: 108, hasEOL: false },
      { str: 'Right column prose', left: 320, top: 100, width: 160, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2', left: 100, top: 130, width: 30, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invTwoColMultiSpan = refineInverseSyncTarget(
    twoColMultiSpanPage,
    268,
    105,
    twoColCustomSrc,
    1,
  );
  assert.equal(invTwoColMultiSpan.line, 2);
  assert.equal(invTwoColMultiSpan.matchQuality, 'exact');

  const twoColIsolatedSrc = [
    '\\begin{align}',
    '  x &= \\frac{1}{3} \\tag{A} \\\\',
    '  A &= 2',
    '\\end{align}',
  ].join('\n');
  const twoColIsolatedTagPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '1', left: 116, top: 96, width: 8, height: 10, baselineY: 104, hasEOL: true },
      { str: 'x =', left: 100, top: 106, width: 16, height: 10, baselineY: 114, hasEOL: true },
      { str: '3', left: 116, top: 118, width: 8, height: 10, baselineY: 126, hasEOL: false },
      { str: '(A)', left: 260, top: 109, width: 16, height: 10, baselineY: 117, hasEOL: true },
      { str: 'A = 2', left: 100, top: 148, width: 30, height: 10, baselineY: 156, hasEOL: true },
    ],
  };
  const invTwoColIsolatedTag = refineInverseSyncTarget(
    twoColIsolatedTagPage,
    268,
    114,
    twoColIsolatedSrc,
    1,
  );
  assert.equal(invTwoColIsolatedTag.line, 2);
  assert.equal(invTwoColIsolatedTag.matchQuality, 'exact');

  const twoColStarSrc = [
    '\\begin{align}',
    '  x &= 1 \\tag*{A} \\\\',
    '  A &= 2',
    '\\end{align}',
  ].join('\n');
  const twoColStarPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A', left: 264, top: 100, width: 10, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2', left: 100, top: 130, width: 30, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invStarInnerTag = refineInverseSyncTarget(twoColStarPage, 269, 105, twoColStarSrc, 1);
  assert.equal(invStarInnerTag.line, 2);
  assert.equal('  x &= 1 \\tag*{A} \\\\'.slice(invStarInnerTag.fromCol, invStarInnerTag.toCol), 'x');
  assert.equal(invStarInnerTag.matchQuality, 'exact');

  const invTwoColBodyA = refineInverseSyncTarget(twoColStarPage, 103, 135, twoColStarSrc, 3);
  assert.equal(invTwoColBodyA.line, 3);
  assert.equal('  A &= 2'.slice(invTwoColBodyA.fromCol, invTwoColBodyA.toCol), 'A');
  assert.equal(invTwoColBodyA.matchQuality, 'exact');

  const rightColLeqnoPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Left col prose words here', left: 40, top: 100, width: 236, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 320, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'x = 1', left: 390, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2', left: 390, top: 130, width: 30, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invRightColLeqno = refineInverseSyncTarget(rightColLeqnoPage, 328, 105, twoColCustomSrc, 1);
  assert.equal(invRightColLeqno.line, 2);
  assert.equal('  x &= 1 \\tag{A} \\\\'.slice(invRightColLeqno.fromCol, invRightColLeqno.toCol), 'x');
  assert.equal(invRightColLeqno.matchQuality, 'exact');

  // #2: Prose before opener or after closer on same line is excluded from formula matching
  const renderedTwoPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invPostCloser = refineInverseSyncTarget(
    renderedTwoPage,
    244,
    105,
    '\\[\\opaqueMacro\\] See item 2.',
    1,
  );
  assert.equal(invPostCloser.matchQuality, 'fallback');
  assert.equal(invPostCloser.cursorCol, 0);

  const invPreOpener = refineInverseSyncTarget(
    renderedTwoPage,
    244,
    105,
    'See item 2. \\[\\opaqueMacro\\]',
    1,
  );
  assert.equal(invPreOpener.matchQuality, 'fallback');
  assert.equal(invPreOpener.cursorCol, 0);

  const validMathPostProseSrc = '\\[ x + y \\] See item 2.';
  const validMathPostProsePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x + y', left: 240, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invValidDisplayX = refineInverseSyncTarget(
    validMathPostProsePage,
    242,
    105,
    validMathPostProseSrc,
    1,
  );
  assert.equal(invValidDisplayX.line, 1);
  assert.equal(validMathPostProseSrc.slice(invValidDisplayX.fromCol, invValidDisplayX.toCol), 'x');
  assert.equal(invValidDisplayX.matchQuality, 'exact');

  // #3: Multiline \newlength declarations across newlines/comments (while keeping comments/verbatim ignored)
  for (const multilineDeclLines of [
    [
      '\\newlength',
      '  {\\rowgap}',
      '\\begin{align}',
      '  \\macroProducesTwo \\\\[2\\rowgap]',
      '  y &= b',
      '\\end{align}',
    ],
    [
      '\\newlength % comment',
      '  % another comment',
      '  {\\rowgap}',
      '\\setlength',
      '  {\\rowgap}',
      '  {4pt}',
      '\\begin{align}',
      '  \\macroProducesTwo \\\\[2\\rowgap]',
      '  y &= b',
      '\\end{align}',
    ],
  ]) {
    assert.equal(extractDeclaredLengthMacros(multilineDeclLines).has('rowgap'), true);
    const macroLn = multilineDeclLines.findIndex((l) => l.includes('\\macroProducesTwo')) + 1;
    const invMultilineDecl = refineInverseSyncTarget(
      renderedTwoPage,
      244,
      105,
      multilineDeclLines.join('\n'),
      macroLn,
    );
    assert.equal(invMultilineDecl.line, macroLn);
    assert.notEqual(invMultilineDecl.matchQuality, 'exact');
  }

  for (const nonDeclLines of [
    ['% \\newlength', '  {\\alpha}'],
    ['\\verb|\\newlength|', '  {\\alpha}'],
    ['\\begin{verbatim}', '\\newlength', '  {\\alpha}', '\\end{verbatim}'],
  ]) {
    assert.equal(extractDeclaredLengthMacros(nonDeclLines).has('alpha'), false);
  }
});

test('synctex-text: Round-17 review fixes (#1, #2, #3)', () => {
  // #1a: Cross-column lexical stealing cannot misroute left-col or right-col tags
  const twoColStealSrc = [
    '\\begin{align}',
    '  x &= 1 \\tag{A} \\\\',
    '  A &= 2 + 3',
    '\\end{align}',
  ].join('\n');
  const twoColStealPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 260, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A = 2 + 3', left: 340, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invLeftColTagNoSteal = refineInverseSyncTarget(
    twoColStealPage,
    268,
    105,
    twoColStealSrc,
    1,
  );
  assert.equal(invLeftColTagNoSteal.line, 2);
  assert.equal(
    '  x &= 1 \\tag{A} \\\\'.slice(invLeftColTagNoSteal.fromCol, invLeftColTagNoSteal.toCol),
    'x',
  );
  assert.equal(invLeftColTagNoSteal.matchQuality, 'exact');

  // Even when row 1 is an opaque macro rendering y = 9, right-col `A = 2 + 3` cannot steal `(A)` onto row 2
  const twoColMacroStealSrc = [
    '\\begin{align}',
    '  \\opaqueMacro \\tag{A} \\\\',
    '  A &= 2 + 3',
    '\\end{align}',
  ].join('\n');
  const twoColMacroStealPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 260, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A = 2 + 3', left: 340, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invMacroTagNoSteal = refineInverseSyncTarget(
    twoColMacroStealPage,
    268,
    105,
    twoColMacroStealSrc,
    1,
  );
  assert.equal(invMacroTagNoSteal.line, 2);
  assert.equal(invMacroTagNoSteal.matchQuality, 'context');

  // Tight \columnsep = 16pt still separates left and right columns cleanly
  const tightSepPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 274, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A = 2 + 3', left: 306, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invTightSep = refineInverseSyncTarget(tightSepPage, 282, 105, twoColStealSrc, 1);
  assert.equal(invTightSep.line, 2);
  assert.equal(invTightSep.matchQuality, 'exact');

  // Mirror: right-column leqno (A) + x = 1 with left-column A = 2 + 3 on the same baseline
  const rightColLeqnoStealPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'A = 2 + 3', left: 100, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 320, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'x = 1', left: 390, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2 + 3', left: 390, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invRightLeqnoNoSteal = refineInverseSyncTarget(
    rightColLeqnoStealPage,
    328,
    105,
    twoColStealSrc,
    1,
  );
  assert.equal(invRightLeqnoNoSteal.line, 2);
  assert.equal(
    '  x &= 1 \\tag{A} \\\\'.slice(invRightLeqnoNoSteal.fromCol, invRightLeqnoNoSteal.toCol),
    'x',
  );
  assert.equal(invRightLeqnoNoSteal.matchQuality, 'exact');

  // #1b: Isolated (2) in right col (both outer margin x=530 and inner margin x=320, with/without right-col body)
  // never causes left-col leqno (A) to be suppressed to formula text
  const leftLeqnoSrc = [
    '\\begin{align}',
    '  x &= 1 \\tag{A} \\\\',
    '  A &= 2',
    '\\end{align}',
  ].join('\n');
  for (const rightColTagX of [530, 320]) {
    for (const includeRightBody of [false, true]) {
      const spans = [
        { str: '(A)', left: 40, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
        { str: 'x = 1', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
        { str: '(2)', left: rightColTagX, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
        { str: 'A = 2', left: 100, top: 130, width: 30, height: 10, baselineY: 138, hasEOL: true },
      ];
      if (includeRightBody) {
        spans.push({
          str: 'y = 3',
          left: 420,
          top: 130,
          width: 30,
          height: 10,
          baselineY: 138,
          hasEOL: true,
        });
      }
      const page = { pageNum: 1, viewportWidth: 600, viewportHeight: 800, spans };
      const toks = buildPdfMathTokens(page, true, {
        allowEquationTags: true,
        explicitTagLabels: new Set(['(a)']),
      });
      assert.equal(
        toks.some((t) => t.isEquationTag && t.text === '(A)'),
        true,
        `expected (A) tag at rightColTagX=${rightColTagX}, includeRightBody=${includeRightBody}`,
      );
      const inv = refineInverseSyncTarget(page, 48, 105, leftLeqnoSrc, 1);
      assert.equal(inv.line, 2);
      assert.equal('  x &= 1 \\tag{A} \\\\'.slice(inv.fromCol, inv.toCol), 'x');
      assert.equal(inv.matchQuality, 'exact');
    }
  }

  // Single-column flalign with literal left (2) aligned with body a = b and right tag (1) preserves literal (2)
  const flalignLitDualSrc = [
    '\\begin{flalign}',
    '  (2) \\quad a &= b & \\tag{1} \\\\',
    '  a &= b & \\\\',
    '\\end{flalign}',
  ].join('\n');
  const flalignLitDualPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '(2)', left: 72, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'a = b', left: 130, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 520, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: 'a = b', left: 72, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invFlalignLit = refineInverseSyncTarget(
    flalignLitDualPage,
    80,
    105,
    flalignLitDualSrc,
    2,
  );
  assert.equal(invFlalignLit.line, 2);
  assert.equal(invFlalignLit.fromCol, flalignLitDualSrc.split('\n')[1].indexOf('2'));
  assert.equal(invFlalignLit.matchQuality, 'exact');

  // #2: Prose sharing a source line with a display preserves precise inverse sync without leaking into display math
  const sharedDisplayProseSrc = '\\[\\opaqueMacro\\] See item 2.';
  const sharedDisplayProsePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true },
      { str: 'See item 2.', left: 72, top: 130, width: 64, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const proseItemOffset = sharedDisplayProseSrc.indexOf('item');
  const invSharedItem = refineInverseSyncTarget(sharedDisplayProsePage, 102, 135, sharedDisplayProseSrc, 1);
  assert.equal(invSharedItem.line, 1);
  assert.equal(invSharedItem.fromCol, proseItemOffset);
  assert.equal(sharedDisplayProseSrc.slice(invSharedItem.fromCol, invSharedItem.toCol), 'item');
  assert.equal(invSharedItem.matchQuality, 'context');

  const invSharedProseTwo = refineInverseSyncTarget(
    sharedDisplayProsePage,
    126,
    135,
    sharedDisplayProseSrc,
    1,
  );
  assert.equal(invSharedProseTwo.line, 1);
  assert.equal(invSharedProseTwo.fromCol, sharedDisplayProseSrc.indexOf('2'));
  assert.equal(invSharedProseTwo.matchQuality, 'context');

  const invSharedMathTwo = refineInverseSyncTarget(
    sharedDisplayProsePage,
    244,
    105,
    sharedDisplayProseSrc,
    1,
  );
  assert.equal(invSharedMathTwo.matchQuality, 'fallback');
  assert.equal(invSharedMathTwo.cursorCol, 0);

  // Prose before opener and after multiline \end{align}
  const preOpenerSrc = 'Before item 2. \\[\\opaqueMacro\\]';
  const preOpenerPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Before item 2.', left: 72, top: 80, width: 78, height: 10, baselineY: 88, hasEOL: true },
      { str: '2', left: 240, top: 110, width: 8, height: 10, baselineY: 118, hasEOL: true },
    ],
  };
  const invPreItem = refineInverseSyncTarget(preOpenerPage, 118, 85, preOpenerSrc, 1);
  assert.equal(invPreItem.line, 1);
  assert.equal(preOpenerSrc.slice(invPreItem.fromCol, invPreItem.toCol), 'item');
  assert.equal(invPreItem.matchQuality, 'context');
  const invPreMathTwo = refineInverseSyncTarget(preOpenerPage, 244, 115, preOpenerSrc, 1);
  assert.equal(invPreMathTwo.matchQuality, 'fallback');

  const endAlignProseSrc = [
    '\\begin{align}',
    '  \\opaqueMacro',
    '\\end{align} See item 2.',
  ].join('\n');
  const invEndAlignItem = refineInverseSyncTarget(sharedDisplayProsePage, 102, 135, endAlignProseSrc, 3);
  assert.equal(invEndAlignItem.line, 3);
  assert.equal(endAlignProseSrc.split('\n')[2].slice(invEndAlignItem.fromCol, invEndAlignItem.toCol), 'item');
  assert.equal(invEndAlignItem.matchQuality, 'context');
  const invEndAlignMathTwo = refineInverseSyncTarget(sharedDisplayProsePage, 244, 105, endAlignProseSrc, 2);
  assert.equal(invEndAlignMathTwo.matchQuality, 'fallback');

  // Formula x and prose x on the same line resolve cleanly to their respective occurrences
  const formulaAndProseXSrc = '\\[x = 1\\] See x and item 2.';
  const formulaAndProseXPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 240, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
      { str: 'See x and item 2.', left: 72, top: 130, width: 96, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invFormulaX = refineInverseSyncTarget(formulaAndProseXPage, 242, 105, formulaAndProseXSrc, 1);
  assert.equal(invFormulaX.fromCol, formulaAndProseXSrc.indexOf('x = 1'));
  assert.equal(invFormulaX.matchQuality, 'exact');

  const invProseX = refineInverseSyncTarget(formulaAndProseXPage, 97, 135, formulaAndProseXSrc, 1);
  assert.equal(invProseX.fromCol, formulaAndProseXSrc.indexOf('x and'));
  assert.equal(invProseX.matchQuality, 'exact');

  // #3: Project-wide declared length macros visible to included files without leaking post-include/commented ones
  const projectFiles = [
    {
      path: 'main.tex',
      text: [
        '\\documentclass{article}',
        '\\usepackage{defs}',
        '\\input{preamble}',
        '\\newlength{\\rowgap}',
        '% \\newlength{\\commentedlen}',
        '\\begin{document}',
        '\\input{sections/math}',
        '\\newlength{\\aftergap}',
        '\\end{document}',
      ].join('\n'),
    },
    {
      path: 'defs.sty',
      text: '\\newlength{\\stylegap}\n\\begin{verbatim}\n\\newlength{\\verbgap}\n\\end{verbatim}',
    },
    {
      path: 'preamble.tex',
      text: '\\input{sections/cycle}\n\\newdimen\\pregap',
    },
    {
      path: 'sections/cycle.tex',
      text: '\\input{../preamble}',
    },
    {
      path: 'sections/math.tex',
      text: [
        '\\begin{align}',
        '  \\macroProducesTwo \\\\[2\\rowgap]',
        '  \\macroProducesTwo \\\\[2\\stylegap]',
        '  y &= b',
        '\\end{align}',
      ].join('\n'),
    },
  ];
  const projectLengths = extractProjectDeclaredLengthMacros(
    projectFiles,
    'main.tex',
    'sections/math.tex',
    5,
  );
  assert.equal(projectLengths.has('rowgap'), true);
  assert.equal(projectLengths.has('stylegap'), true);
  assert.equal(projectLengths.has('pregap'), true);
  assert.equal(projectLengths.has('aftergap'), false);
  assert.equal(projectLengths.has('commentedlen'), false);
  assert.equal(projectLengths.has('verbgap'), false);

  const twoOnlyPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invIncludedRowgap = refineInverseSyncTarget(
    twoOnlyPage,
    244,
    105,
    projectFiles[4].text,
    2,
    { declaredLengthMacros: projectLengths },
  );
  assert.equal(invIncludedRowgap.line, 2);
  assert.notEqual(invIncludedRowgap.matchQuality, 'exact');

  const invIncludedStylegap = refineInverseSyncTarget(
    twoOnlyPage,
    244,
    105,
    projectFiles[4].text,
    3,
    { declaredLengthMacros: projectLengths },
  );
  assert.equal(invIncludedStylegap.line, 3);
  assert.notEqual(invIncludedStylegap.matchQuality, 'exact');
});

test('synctex-text: Round-18 review fixes (#1, #2, #3)', () => {
  // #1: Short centered title / page number across the gutter never hides two-column tag isolation
  const twoColTitleSrc = [
    '\\begin{align}',
    '  x &= 1 \\tag{A} \\\\',
    '  A &= 2 + 3',
    '\\end{align}',
  ].join('\n');
  const shortTitleTwoColPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Short Title', left: 250, top: 60, width: 100, height: 12, baselineY: 70, hasEOL: true },
      { str: 'x = 1', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 260, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A = 2 + 3', left: 340, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
      { str: '1', left: 296, top: 740, width: 8, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  const invTitleTwoCol = refineInverseSyncTarget(shortTitleTwoColPage, 268, 105, twoColTitleSrc, 1);
  assert.equal(invTitleTwoCol.line, 2);
  assert.equal('  x &= 1 \\tag{A} \\\\'.slice(invTitleTwoCol.fromCol, invTitleTwoCol.toCol), 'x');
  assert.equal(invTitleTwoCol.matchQuality, 'exact');

  const opaqueTitleSrc = [
    '\\begin{align}',
    '  \\opaqueMacro \\tag{A} \\\\',
    '  A &= 2 + 3',
    '\\end{align}',
  ].join('\n');
  const opaqueTitlePage = {
    ...shortTitleTwoColPage,
    spans: [
      { str: 'Short Title', left: 250, top: 60, width: 100, height: 12, baselineY: 70, hasEOL: true },
      { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 260, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A = 2 + 3', left: 340, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
      { str: '1', left: 296, top: 740, width: 8, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  const invOpaqueTitle = refineInverseSyncTarget(opaqueTitlePage, 268, 105, opaqueTitleSrc, 1);
  assert.equal(invOpaqueTitle.line, 2);
  assert.equal(invOpaqueTitle.matchQuality, 'context');

  // Single-column page with wide spanning prose + centered math + multi-column flalign must stay unsplit
  const singleColProseControlSrc = [
    '\\begin{flalign}',
    '  (2) \\quad a &= b & c &= d \\\\',
    '  e &= f & g &= h',
    '\\end{flalign}',
  ].join('\n');
  const singleColProseControlPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      {
        str: 'This is a wide full-width paragraph line spanning across the whole column.',
        left: 60,
        top: 60,
        width: 480,
        height: 10,
        baselineY: 68,
        hasEOL: true,
      },
      {
        str: 'And here is a second wide paragraph line introducing the equations.',
        left: 60,
        top: 76,
        width: 470,
        height: 10,
        baselineY: 84,
        hasEOL: true,
      },
      { str: '(2)', left: 72, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'a = b', left: 120, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: false },
      { str: 'c = d', left: 420, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'e = f', left: 120, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: false },
      { str: 'g = h', left: 420, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invSingleControl = refineInverseSyncTarget(
    singleColProseControlPage,
    444,
    105,
    singleColProseControlSrc,
    2,
  );
  assert.equal(invSingleControl.line, 2);
  assert.equal(
    singleColProseControlSrc.split('\n')[1].slice(invSingleControl.fromCol, invSingleControl.toCol),
    'd',
  );
  assert.equal(invSingleControl.matchQuality, 'exact');

  // #2: Formula click cannot hijack repeated adjacent prose via math neighbors, while prose click stays exact
  for (const repeatProseSrc of [
    '\\[\\opaqueMacro\\] For n = 2 this holds.',
    '\\[\\opaqueMacro\\] For $n = 2$ this holds.',
  ]) {
    const repeatProsePage = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'n = 2', left: 240, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
        {
          str: 'For n = 2 this holds.',
          left: 72,
          top: 130,
          width: 112,
          height: 10,
          baselineY: 138,
          hasEOL: true,
        },
      ],
    };
    const invFormulaTwo = refineInverseSyncTarget(repeatProsePage, 265, 105, repeatProseSrc, 1);
    assert.equal(invFormulaTwo.matchQuality, 'fallback');
    assert.equal(invFormulaTwo.cursorCol, 0);

    const invProseTwo = refineInverseSyncTarget(repeatProsePage, 117, 135, repeatProseSrc, 1);
    assert.equal(invProseTwo.line, 1);
    assert.equal(invProseTwo.fromCol, repeatProseSrc.indexOf('2'));
    assert.equal(invProseTwo.matchQuality, 'context');

    const invProseHolds = refineInverseSyncTarget(repeatProsePage, 165, 135, repeatProseSrc, 1);
    assert.equal(invProseHolds.line, 1);
    assert.equal(repeatProseSrc.slice(invProseHolds.fromCol, invProseHolds.toCol), 'holds');
    assert.equal(invProseHolds.matchQuality, 'context');
  }

  const itemFormulaVsProseSrc = '\\[\\opaqueMacro\\] See item 2.';
  const itemFormulaVsProsePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'item = 2', left: 240, top: 100, width: 44, height: 10, baselineY: 108, hasEOL: true },
      { str: 'See item 2.', left: 72, top: 130, width: 64, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invItemFormulaTwo = refineInverseSyncTarget(
    itemFormulaVsProsePage,
    280,
    105,
    itemFormulaVsProseSrc,
    1,
  );
  assert.equal(invItemFormulaTwo.matchQuality, 'fallback');

  const invItemProseWord = refineInverseSyncTarget(
    itemFormulaVsProsePage,
    102,
    135,
    itemFormulaVsProseSrc,
    1,
  );
  assert.equal(invItemProseWord.line, 1);
  assert.equal(itemFormulaVsProseSrc.slice(invItemProseWord.fromCol, invItemProseWord.toCol), 'item');
  assert.equal(invItemProseWord.matchQuality, 'context');

  // Two-column same-baseline: left-col math `n = 2` does not block right-col prose `See item 2.`
  const sameBaselineProsePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'n = 2', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: 'See item 2.', left: 320, top: 100, width: 64, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invSameBaselineProse = refineInverseSyncTarget(
    sameBaselineProsePage,
    350,
    105,
    itemFormulaVsProseSrc,
    1,
  );
  assert.equal(invSameBaselineProse.line, 1);
  assert.equal(
    itemFormulaVsProseSrc.slice(invSameBaselineProse.fromCol, invSameBaselineProse.toCol),
    'item',
  );
  assert.equal(invSameBaselineProse.matchQuality, 'context');

  // #3: Multiline \input / \usepackage / \import arguments & \iffalse branch skipping
  for (const multilineMainText of [
    '\\input\n  {preamble}\n\\input\n  {sections/math}',
    '\\input % comment\n  {preamble}\n\\input{sections/math}',
    '\\input\n  preamble\n\\input{sections/math}',
  ]) {
    const mlFiles = [
      { path: 'main.tex', text: multilineMainText },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      {
        path: 'sections/math.tex',
        text: ['\\begin{align}', '  \\macroProducesTwo \\\\[2\\rowgap]', '  y &= b', '\\end{align}'].join(
          '\n',
        ),
      },
    ];
    const mlDeclared = extractProjectDeclaredLengthMacros(mlFiles, 'main.tex', 'sections/math.tex', 4);
    assert.equal(mlDeclared.has('rowgap'), true);
    const twoPage = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [{ str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true }],
    };
    const invMl = refineInverseSyncTarget(twoPage, 244, 105, mlFiles[2].text, 2, {
      declaredLengthMacros: mlDeclared,
    });
    assert.equal(invMl.line, 2);
    assert.notEqual(invMl.matchQuality, 'exact');
  }

  const mlPkgImportFiles = [
    {
      path: 'main.tex',
      text: [
        '\\usepackage[',
        '  margin=1in',
        ']',
        '  {',
        '  defs',
        '}',
        '\\import',
        '  {sections/}',
        '  {math}',
      ].join('\n'),
    },
    { path: 'defs.sty', text: '\\newlength{\\stylegap}' },
    {
      path: 'sections/math.tex',
      text: ['\\begin{align}', '  \\macroProducesTwo \\\\[2\\stylegap]', '  y &= b', '\\end{align}'].join(
        '\n',
      ),
    },
  ];
  const mlPkgDeclared = extractProjectDeclaredLengthMacros(
    mlPkgImportFiles,
    'main.tex',
    'sections/math.tex',
    4,
  );
  assert.equal(mlPkgDeclared.has('stylegap'), true);

  const iffalseFiles = [
    {
      path: 'main.tex',
      text: [
        '\\iffalse',
        '  \\input{sections/math}',
        '  \\newlength{\\deadlen}',
        '\\fi',
        '\\newlength{\\rowgap}',
        '\\input{sections/math}',
      ].join('\n'),
    },
    {
      path: 'sections/math.tex',
      text: ['\\begin{align}', '  \\macroProducesTwo \\\\[2\\rowgap]', '\\end{align}'].join('\n'),
    },
  ];
  const iffalseDeclared = extractProjectDeclaredLengthMacros(
    iffalseFiles,
    'main.tex',
    'sections/math.tex',
    3,
  );
  assert.equal(iffalseDeclared.has('rowgap'), true);
  assert.equal(iffalseDeclared.has('deadlen'), false);
});

test('synctex-text: Round-19 review fixes (#1, #2, #3)', () => {
  // #1: Wide/math/spanning headings never break sparse two-column tag isolation
  const headingVariants = [
    { name: 'full-width heading', span: { str: 'Wide Section Heading Across The Whole Page', left: 60, top: 60, width: 480, height: 12, baselineY: 70, hasEOL: true } },
    { name: 'short math heading', span: { str: 'A = B', left: 240, top: 60, width: 120, height: 12, baselineY: 70, hasEOL: true } },
    { name: 'spanning display', span: { str: 'c = d', left: 160, top: 60, width: 280, height: 12, baselineY: 70, hasEOL: true } },
  ];

  const leftTagSrc = [
    '\\begin{align}',
    '  x &= 1 \\tag{A} \\\\',
    '  A &= 2 + 3',
    '\\end{align}',
  ].join('\n');
  const leftOpaqueTagSrc = [
    '\\begin{align}',
    '  \\opaqueMacro \\tag{A} \\\\',
    '  A &= 2 + 3',
    '\\end{align}',
  ].join('\n');
  const rightOpaqueTagSrc = [
    '\\begin{align}',
    '  \\opaqueMacro \\tag{B} \\\\',
    '  A &= 2 + 3',
    '\\end{align}',
  ].join('\n');

  for (const heading of headingVariants) {
    // 1a: Outer leqno (A) + outer reqno (B) with opaque and visible left row 2
    const outerBothVisiblePage = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        heading.span,
        { str: '(A)', left: 40, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
        { str: 'x = 1', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
        { str: 'A = 2 + 3', left: 340, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
        { str: '(B)', left: 530, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
        { str: 'A = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
      ],
    };
    const invOuterVis = refineInverseSyncTarget(outerBothVisiblePage, 48, 105, leftTagSrc, 1);
    assert.equal(invOuterVis.line, 2, `${heading.name} outer visible`);
    assert.equal(invOuterVis.matchQuality, 'exact', `${heading.name} outer visible exact`);

    const outerBothOpaquePage = {
      ...outerBothVisiblePage,
      spans: [
        heading.span,
        { str: '(A)', left: 40, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
        { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
        { str: 'A = 2 + 3', left: 340, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
        { str: '(B)', left: 530, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
        { str: 'A = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
      ],
    };
    const invOuterOpaque = refineInverseSyncTarget(
      outerBothOpaquePage,
      48,
      105,
      leftOpaqueTagSrc,
      1,
    );
    assert.equal(invOuterOpaque.line, 2, `${heading.name} outer opaque`);
    assert.equal(invOuterOpaque.matchQuality, 'context', `${heading.name} outer opaque context`);

    // 1b: Outer leqno (A) + unnumbered right column A = 2 + 3 with opaque left row 2
    const outerLeqnoRightUnnumPage = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        heading.span,
        { str: '(A)', left: 40, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
        { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
        { str: 'A = 2 + 3', left: 340, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: true },
        { str: 'A = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
      ],
    };
    const invOuterUnnum = refineInverseSyncTarget(
      outerLeqnoRightUnnumPage,
      48,
      105,
      leftOpaqueTagSrc,
      1,
    );
    assert.equal(invOuterUnnum.line, 2, `${heading.name} outer unnum`);
    assert.equal(invOuterUnnum.matchQuality, 'context', `${heading.name} outer unnum context`);

    // 1c: Right-column outer reqno (B) with opaque right row 2 and left A = 2 + 3
    const rightOuterOpaquePage = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        heading.span,
        { str: 'A = 2 + 3', left: 100, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
        { str: 'y = 9', left: 380, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
        { str: '(B)', left: 530, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
        { str: 'A = 2 + 3', left: 380, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
      ],
    };
    const invRightOuter = refineInverseSyncTarget(
      rightOuterOpaquePage,
      538,
      105,
      rightOpaqueTagSrc,
      1,
    );
    assert.equal(invRightOuter.line, 2, `${heading.name} right outer opaque`);
    assert.equal(
      invRightOuter.matchQuality,
      'context',
      `${heading.name} right outer opaque context`,
    );
  }

  // Tight \columnsep = 16pt inner-margin (A) under full-width heading (visible + opaque)
  const fullWidthHeadingSpan = headingVariants[0].span;
  const sharedTokOpaquePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      fullWidthHeadingSpan,
      { str: '(A)', left: 40, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A = 2 + 3', left: 340, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invSharedTokOpaque = refineInverseSyncTarget(
    sharedTokOpaquePage,
    48,
    105,
    leftOpaqueTagSrc,
    1,
  );
  assert.equal(invSharedTokOpaque.line, 2);
  assert.equal(invSharedTokOpaque.matchQuality, 'context');
  const tightSepHeadingVisPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      fullWidthHeadingSpan,
      { str: 'x = 1', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 274, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A = 2 + 3', left: 306, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invTightHeadingVis = refineInverseSyncTarget(
    tightSepHeadingVisPage,
    282,
    105,
    leftTagSrc,
    1,
  );
  assert.equal(invTightHeadingVis.line, 2);
  assert.equal('  x &= 1 \\tag{A} \\\\'.slice(invTightHeadingVis.fromCol, invTightHeadingVis.toCol), 'x');
  assert.equal(invTightHeadingVis.matchQuality, 'exact');

  const tightSepHeadingOpaquePage = {
    ...tightSepHeadingVisPage,
    spans: [
      fullWidthHeadingSpan,
      { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 274, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'A = 2 + 3', left: 306, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invTightHeadingOpaque = refineInverseSyncTarget(
    tightSepHeadingOpaquePage,
    282,
    105,
    leftOpaqueTagSrc,
    1,
  );
  assert.equal(invTightHeadingOpaque.line, 2);
  assert.equal(invTightHeadingOpaque.matchQuality, 'context');

  // Single-column fleqn + flalign controls under full-width heading remain exact
  const fleqnControlSrc = [
    '\\begin{align}',
    '  x &= 1 \\tag{1} \\\\',
    '  A &= 2',
    '\\end{align}',
  ].join('\n');
  const fleqnControlPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      fullWidthHeadingSpan,
      { str: 'x = 1', left: 72, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 530, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: 'A = 2', left: 72, top: 130, width: 30, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invFleqnCtrl = refineInverseSyncTarget(fleqnControlPage, 538, 105, fleqnControlSrc, 1);
  assert.equal(invFleqnCtrl.line, 2);
  assert.equal(invFleqnCtrl.matchQuality, 'exact');

  const flalignHeadingCtrlSrc = [
    '\\begin{flalign}',
    '  a &= b & c &= d \\tag{1} \\\\',
    '  e &= f & c &= d',
    '\\end{flalign}',
  ].join('\n');
  const flalignHeadingCtrlPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      fullWidthHeadingSpan,
      { str: 'a = b', left: 72, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: false },
      { str: 'c = d', left: 400, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 530, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      { str: 'e = f', left: 72, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: false },
      { str: 'c = d', left: 400, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invFlalignCtrl = refineInverseSyncTarget(
    flalignHeadingCtrlPage,
    538,
    105,
    flalignHeadingCtrlSrc,
    1,
  );
  assert.equal(invFlalignCtrl.line, 2);
  assert.equal(invFlalignCtrl.matchQuality, 'exact');

  // #2: Letter-only / single-word opaque formula cannot hijack adjacent prose
  const abProseSrc = '\\[\\opaqueMacro\\] AB denotes the matrix product.';
  const abProsePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'AB', left: 240, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true },
      {
        str: 'AB denotes the matrix product.',
        left: 72,
        top: 130,
        width: 150,
        height: 10,
        baselineY: 138,
        hasEOL: true,
      },
    ],
  };
  const invAbFormula = refineInverseSyncTarget(abProsePage, 248, 105, abProseSrc, 1);
  assert.equal(invAbFormula.matchQuality, 'fallback');
  assert.equal(invAbFormula.cursorCol, 0);

  const invAbProse = refineInverseSyncTarget(abProsePage, 77, 135, abProseSrc, 1);
  assert.equal(invAbProse.line, 1);
  assert.equal(abProseSrc.slice(invAbProse.fromCol, invAbProse.toCol), 'AB');
  assert.equal(invAbProse.matchQuality, 'context');

  const abFormulaAlonePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [{ str: 'AB', left: 240, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true }],
  };
  const invAbAlone = refineInverseSyncTarget(abFormulaAlonePage, 248, 105, abProseSrc, 1);
  assert.equal(invAbAlone.matchQuality, 'fallback');
  assert.equal(invAbAlone.cursorCol, 0);

  const abEqCdSrc = '\\[\\opaqueMacro\\] For AB = CD this holds.';
  const abEqCdPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'AB = CD', left: 240, top: 100, width: 35, height: 10, baselineY: 108, hasEOL: true },
      {
        str: 'For AB = CD this holds.',
        left: 72,
        top: 130,
        width: 115,
        height: 10,
        baselineY: 138,
        hasEOL: true,
      },
    ],
  };
  const invAbEqCdFormula = refineInverseSyncTarget(abEqCdPage, 245, 105, abEqCdSrc, 1);
  assert.equal(invAbEqCdFormula.matchQuality, 'fallback');
  assert.equal(invAbEqCdFormula.cursorCol, 0);

  const invAbEqCdProse = refineInverseSyncTarget(abEqCdPage, 97, 135, abEqCdSrc, 1);
  assert.equal(invAbEqCdProse.line, 1);
  assert.equal(abEqCdSrc.slice(invAbEqCdProse.fromCol, invAbEqCdProse.toCol), 'AB');
  assert.equal(invAbEqCdProse.matchQuality, 'context');

  const doneSrc = '\\[\\opaqueMacro\\] Done.';
  const donePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Done', left: 240, top: 100, width: 24, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Done.', left: 72, top: 130, width: 26, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invDoneFormula = refineInverseSyncTarget(donePage, 252, 105, doneSrc, 1);
  assert.equal(invDoneFormula.matchQuality, 'fallback');
  assert.equal(invDoneFormula.cursorCol, 0);

  const invDoneProse = refineInverseSyncTarget(donePage, 85, 135, doneSrc, 1);
  assert.equal(invDoneProse.line, 1);
  assert.equal(doneSrc.slice(invDoneProse.fromCol, invDoneProse.toCol), 'Done');
  assert.equal(invDoneProse.matchQuality, 'context');

  // Control: unrelated formula above single-word prose Done.
  const doneControlPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 240, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Done.', left: 72, top: 130, width: 26, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invDoneControl = refineInverseSyncTarget(doneControlPage, 85, 135, doneSrc, 1);
  assert.equal(invDoneControl.line, 1);
  assert.equal(doneSrc.slice(invDoneControl.fromCol, invDoneControl.toCol), 'Done');
  assert.equal(invDoneControl.matchQuality, 'context');

  // #3: Track known TeX conditionals (\newif / \let) without treating \newif\ifdiscarded inside \iffalse as nested
  const mathTargetFile = {
    path: 'sections/math.tex',
    text: ['\\begin{align}', '  \\macroProducesTwo \\\\[2\\rowgap]', '\\end{align}'].join('\n'),
  };
  const twoOnlySpanPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [{ str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true }],
  };

  for (const newifInsideFalse of [
    ['\\iffalse', '  \\newif\\ifdiscarded', '\\fi', '\\input{preamble}', '\\input{sections/math}'],
    ['\\iffalse', '  \\newif\\if@discarded', '\\fi', '\\input{preamble}', '\\input{sections/math}'],
  ]) {
    const condFiles = [
      { path: 'main.tex', text: newifInsideFalse.join('\n') },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      mathTargetFile,
    ];
    const condDeclared = extractProjectDeclaredLengthMacros(
      condFiles,
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(condDeclared.has('rowgap'), true);
    const invRowgap = refineInverseSyncTarget(twoOnlySpanPage, 244, 105, mathTargetFile.text, 2, {
      declaredLengthMacros: condDeclared,
    });
    assert.notEqual(invRowgap.matchQuality, 'exact');
  }

  for (const activeCondMain of [
    [
      '\\newif\\ifmyflag',
      '\\iffalse',
      '  \\ifmyflag',
      '    \\newlength{\\dead}',
      '  \\fi',
      '\\fi',
      '\\input{preamble}',
      '\\input{sections/math}',
    ],
    [
      '\\newif',
      '  % comment',
      '  \\ifmyflag',
      '\\iffalse',
      '  \\ifmyflag',
      '    \\newlength{\\dead}',
      '  \\fi',
      '\\fi',
      '\\input{preamble}',
      '\\input{sections/math}',
    ],
  ]) {
    const activeDeclared = extractProjectDeclaredLengthMacros(
      [
        { path: 'main.tex', text: activeCondMain.join('\n') },
        { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
        mathTargetFile,
      ],
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(activeDeclared.has('dead'), false);
    assert.equal(activeDeclared.has('rowgap'), true);
  }

  for (const letAliasLine of ['\\let\\ifmyalias\\iffalse', '\\let\\ifmyalias=\\iffalse']) {
    const letDeclared = extractProjectDeclaredLengthMacros(
      [
        {
          path: 'main.tex',
          text: [
            letAliasLine,
            '\\iffalse',
            '  \\ifmyalias',
            '    \\newlength{\\deadlet}',
            '  \\fi',
            '\\fi',
            '\\input{preamble}',
            '\\input{sections/math}',
          ].join('\n'),
        },
        { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
        mathTargetFile,
      ],
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(letDeclared.has('deadlet'), false);
    assert.equal(letDeclared.has('rowgap'), true);
  }
});

test('synctex-text: Round-20 review fixes (#1, #2, #3)', () => {
  // #1: Inner-margin tag column ownership + contested downgrade
  const innerOwnerSrc = [
    '\\begin{align}',
    '  x &= 1 \\tag{A} \\\\',
    '  c &= 2 + 3',
    '\\end{align}',
  ].join('\n');
  const innerAutoSrc = [
    '\\begin{align}',
    '  x &= 1 \\\\',
    '  c &= 2 + 3',
    '\\end{align}',
  ].join('\n');
  const wideHeading = {
    str: 'Wide Section Heading Across Both Columns Here',
    left: 60,
    top: 60,
    width: 480,
    height: 12,
    baselineY: 70,
    hasEOL: true,
  };

  for (const withHeading of [false, true]) {
    // Right-col leqno (A) just left of midpoint (270..286, center 278):
    // (a) with left-col outer leqno (1) at x=40, and (b) with unnumbered left-col formula
    const rightColTag278OppTagPage = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        ...(withHeading ? [wideHeading] : []),
        { str: '(1)', left: 40, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
        { str: 'c = 2 + 3', left: 100, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
        { str: '(A)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
        { str: 'x = 1', left: 340, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
        { str: 'c = 2 + 3', left: 340, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
      ],
    };
    const rightColTag278NoOppTagPage = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        ...(withHeading ? [wideHeading] : []),
        { str: 'c = 2 + 3', left: 100, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
        { str: '(A)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
        { str: 'x = 1', left: 340, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
        { str: 'c = 2 + 3', left: 340, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
      ],
    };
    for (const pg of [rightColTag278OppTagPage, rightColTag278NoOppTagPage]) {
      const inv = refineInverseSyncTarget(pg, 278, 105, innerOwnerSrc, 1);
      assert.equal(inv.line, 2, `278 right-col tag withHeading=${withHeading}`);
      assert.equal('  x &= 1 \\tag{A} \\\\'.slice(inv.fromCol, inv.toCol), 'x');
      assert.equal(inv.matchQuality, 'exact');
    }

    // Same with (A) just right of midpoint (298..314, center 306)
    const rightColTag306Page = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        ...(withHeading ? [wideHeading] : []),
        { str: 'c = 2 + 3', left: 100, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
        { str: '(A)', left: 298, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
        { str: 'x = 1', left: 340, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
        { str: 'c = 2 + 3', left: 340, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
      ],
    };
    const inv306 = refineInverseSyncTarget(rightColTag306Page, 306, 105, innerOwnerSrc, 1);
    assert.equal(inv306.line, 2);
    assert.equal('  x &= 1 \\tag{A} \\\\'.slice(inv306.fromCol, inv306.toCol), 'x');
    assert.equal(inv306.matchQuality, 'exact');
  }

  // Mirror: left-col reqno (A) at 306 (with/without right-col outer reqno (1) at x=530)
  for (const oppTag of [false, true]) {
    const leftColReqno306Page = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        wideHeading,
        { str: 'x = 1', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
        { str: '(A)', left: 298, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
        { str: 'c = 2 + 3', left: 340, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
        ...(oppTag
          ? [{ str: '(1)', left: 530, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: true }]
          : []),
        { str: 'c = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
      ],
    };
    const invLeftMirror = refineInverseSyncTarget(leftColReqno306Page, 306, 105, innerOwnerSrc, 1);
    assert.equal(invLeftMirror.line, 2);
    assert.equal('  x &= 1 \\tag{A} \\\\'.slice(invLeftMirror.fromCol, invLeftMirror.toCol), 'x');
    assert.equal(invLeftMirror.matchQuality, 'exact');
  }

  // Auto-numbered (1) at 278 with right-column 2-row stack vs left-column 1-row c = 2 + 3
  const autoRightStackPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      wideHeading,
      { str: 'c = 2 + 3', left: 100, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'x = 1', left: 340, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: 'c = 2 + 3', left: 340, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invAutoStack = refineInverseSyncTarget(autoRightStackPage, 278, 105, innerAutoSrc, 1);
  assert.equal(invAutoStack.line, 2);
  assert.equal('  x &= 1 \\\\'.slice(invAutoStack.fromCol, invAutoStack.toCol), 'x');
  assert.equal(invAutoStack.matchQuality, 'exact');

  // Truly contested auto-numbered (1) at 278 (1 band on each side, no y=138 row) downgrades to context
  const contestedAutoPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'c = 2 + 3', left: 100, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'x = 1', left: 340, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invContested = refineInverseSyncTarget(contestedAutoPage, 278, 105, innerAutoSrc, 1);
  assert.notEqual(invContested.matchQuality, 'exact');

  // Tight 16pt columnsep without heading (c=2+3 at 100..254, (A) at 270..286, x=1 at 340..370)
  const tight16SepPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'c = 2 + 3', left: 100, top: 100, width: 154, height: 10, baselineY: 108, hasEOL: false },
      { str: '(A)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'x = 1', left: 340, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
      { str: 'c = 2 + 3', left: 340, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const tight16Toks = buildPdfMathTokens(tight16SepPage, true, {
    allowEquationTags: true,
    explicitTagLabels: new Set(['(a)']),
  });
  assert.equal(tight16Toks.some((t) => t.isEquationTag && t.text === '(A)'), true);
  const invTight16 = refineInverseSyncTarget(tight16SepPage, 278, 105, innerOwnerSrc, 1);
  assert.equal(invTight16.line, 2);
  assert.equal('  x &= 1 \\tag{A} \\\\'.slice(invTight16.fromCol, invTight16.toCol), 'x');
  assert.equal(invTight16.matchQuality, 'exact');

  // #2: Repeated prose word farther down column does not suppress valid prose click
  const doneSrc = '\\[\\opaqueMacro\\] Done.';
  const doneWithLaterProsePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 240, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Done.', left: 72, top: 130, width: 26, height: 10, baselineY: 138, hasEOL: true },
      { str: 'Done.', left: 72, top: 192, width: 26, height: 10, baselineY: 200, hasEOL: true },
    ],
  };
  const invDoneValid = refineInverseSyncTarget(doneWithLaterProsePage, 85, 135, doneSrc, 1);
  assert.equal(invDoneValid.line, 1);
  assert.equal(doneSrc.slice(invDoneValid.fromCol, invDoneValid.toCol), 'Done');
  assert.equal(invDoneValid.matchQuality, 'context');

  const doneOpaqueWithLaterPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Done', left: 240, top: 100, width: 24, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Done.', left: 72, top: 130, width: 26, height: 10, baselineY: 138, hasEOL: true },
      { str: 'Done.', left: 72, top: 192, width: 26, height: 10, baselineY: 200, hasEOL: true },
    ],
  };
  const invDoneOpaqueFormula = refineInverseSyncTarget(doneOpaqueWithLaterPage, 252, 105, doneSrc, 1);
  assert.equal(invDoneOpaqueFormula.matchQuality, 'fallback');
  assert.equal(invDoneOpaqueFormula.cursorCol, 0);

  const invDoneOpaqueProse = refineInverseSyncTarget(doneOpaqueWithLaterPage, 85, 135, doneSrc, 1);
  assert.equal(invDoneOpaqueProse.line, 1);
  assert.equal(doneSrc.slice(invDoneOpaqueProse.fromCol, invDoneOpaqueProse.toCol), 'Done');
  assert.equal(invDoneOpaqueProse.matchQuality, 'context');

  const fleqnDonePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Done', left: 72, top: 100, width: 24, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Done.', left: 72, top: 130, width: 26, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invFleqnDoneFormula = refineInverseSyncTarget(fleqnDonePage, 84, 105, doneSrc, 1);
  assert.equal(invFleqnDoneFormula.matchQuality, 'fallback');
  assert.equal(invFleqnDoneFormula.cursorCol, 0);

  const invFleqnDoneProse = refineInverseSyncTarget(fleqnDonePage, 85, 135, doneSrc, 1);
  assert.equal(invFleqnDoneProse.line, 1);
  assert.equal(doneSrc.slice(invFleqnDoneProse.fromCol, invFleqnDoneProse.toCol), 'Done');
  assert.equal(invFleqnDoneProse.matchQuality, 'context');

  // #3: Track truth values for \newif / \footrue / \foofalse / \let aliases
  const mathTarget = {
    path: 'sections/math.tex',
    text: ['\\begin{align}', '  \\macroProducesTwo \\\\[2\\rowgap]', '\\end{align}'].join('\n'),
  };
  const equationsFile = {
    path: 'sections/equations.tex',
    text: '\\input{sections/math}',
  };
  const twoOnlyPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [{ str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true }],
  };

  // \newif\ifskip defaults to false, so \ifskip...\fi skips dead first visit to sections/math
  const newifDefaultFalseDeclared = extractProjectDeclaredLengthMacros(
    [
      {
        path: 'main.tex',
        text: [
          '\\newif\\ifskip',
          '\\ifskip',
          '  \\input{sections/math}',
          '\\fi',
          '\\input{preamble}',
          '\\input{sections/math}',
        ].join('\n'),
      },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      mathTarget,
    ],
    'main.tex',
    'sections/math.tex',
    3,
  );
  assert.equal(newifDefaultFalseDeclared.has('rowgap'), true);
  assert.notEqual(
    refineInverseSyncTarget(twoOnlyPage, 244, 105, mathTarget.text, 2, {
      declaredLengthMacros: newifDefaultFalseDeclared,
    }).matchQuality,
    'exact',
  );

  // \let\ifskip\iffalse skips \ifskip branch and takes \else branch
  const letFalseElseDeclared = extractProjectDeclaredLengthMacros(
    [
      {
        path: 'main.tex',
        text: [
          '\\let\\ifskip\\iffalse',
          '\\ifskip',
          '  \\newlength{\\dead}',
          '  \\input{sections/equations}',
          '\\else',
          '  \\input{preamble}',
          '\\fi',
          '\\input{sections/math}',
        ].join('\n'),
      },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      equationsFile,
      mathTarget,
    ],
    'main.tex',
    'sections/math.tex',
    3,
  );
  assert.equal(letFalseElseDeclared.has('dead'), false);
  assert.equal(letFalseElseDeclared.has('rowgap'), true);
  assert.notEqual(
    refineInverseSyncTarget(twoOnlyPage, 244, 105, mathTarget.text, 2, {
      declaredLengthMacros: letFalseElseDeclared,
    }).matchQuality,
    'exact',
  );

  // \let\ifon\iftrue takes \ifon branch and skips \else branch
  const letTrueDeclared = extractProjectDeclaredLengthMacros(
    [
      {
        path: 'main.tex',
        text: [
          '\\let\\ifon\\iftrue',
          '\\ifon',
          '  \\input{preamble}',
          '\\else',
          '  \\newlength{\\dead}',
          '\\fi',
          '\\input{sections/math}',
        ].join('\n'),
      },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      mathTarget,
    ],
    'main.tex',
    'sections/math.tex',
    3,
  );
  assert.equal(letTrueDeclared.has('dead'), false);
  assert.equal(letTrueDeclared.has('rowgap'), true);

  // \myflagtrue and \myflagfalse toggle truth state
  const toggleFlagDeclared = extractProjectDeclaredLengthMacros(
    [
      {
        path: 'main.tex',
        text: [
          '\\newif\\ifmyflag',
          '\\myflagtrue',
          '\\ifmyflag',
          '  \\input{preamble}',
          '\\else',
          '  \\newlength{\\dead}',
          '\\fi',
          '\\myflagfalse',
          '\\ifmyflag',
          '  \\newlength{\\deadtwo}',
          '\\fi',
          '\\input{sections/math}',
        ].join('\n'),
      },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      mathTarget,
    ],
    'main.tex',
    'sections/math.tex',
    3,
  );
  assert.equal(toggleFlagDeclared.has('dead'), false);
  assert.equal(toggleFlagDeclared.has('deadtwo'), false);
  assert.equal(toggleFlagDeclared.has('rowgap'), true);

  // Setter inside unknown \ifnum upgrades flag to unknown so both branches remain reachable
  const dynFlagDeclared = extractProjectDeclaredLengthMacros(
    [
      {
        path: 'main.tex',
        text: [
          '\\newif\\ifdyn',
          '\\ifnum 1=1',
          '  \\dyntrue',
          '\\fi',
          '\\ifdyn',
          '  \\input{preamble}',
          '\\fi',
          '\\input{sections/math}',
        ].join('\n'),
      },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      mathTarget,
    ],
    'main.tex',
    'sections/math.tex',
    3,
  );
  assert.equal(dynFlagDeclared.has('rowgap'), true);
});

test('synctex-text: Round-21 review fixes (#1, #2, #3, #4)', () => {
  // #1: Medium heading on another baseline never overrides tag column ownership;
  // conflicting body overlap downgrades confidence to context
  const innerTagSrc = [
    '\\begin{align}',
    '  x &= 1 \\tag{A} \\\\',
    '  c &= 2 + 3',
    '\\end{align}',
  ].join('\n');
  const medLeftHeading = {
    str: 'Medium Left Heading Overlapping Tag',
    left: 60,
    top: 60,
    width: 250,
    height: 12,
    baselineY: 70,
    hasEOL: true,
  };
  const medRightHeading = {
    str: 'Medium Right Heading Overlapping Tag',
    left: 260,
    top: 60,
    width: 260,
    height: 12,
    baselineY: 70,
    hasEOL: true,
  };

  const rightCol278BaseSpans = [
    { str: 'c = 2 + 3', left: 100, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
    { str: '(A)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
    { str: 'x = 1', left: 340, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
    { str: 'c = 2 + 3', left: 340, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
  ];
  const invRightWithMedHeading = refineInverseSyncTarget(
    { pageNum: 1, viewportWidth: 600, viewportHeight: 800, spans: [medLeftHeading, ...rightCol278BaseSpans] },
    278,
    105,
    innerTagSrc,
    1,
  );
  assert.equal(invRightWithMedHeading.line, 2);
  assert.equal(
    '  x &= 1 \\tag{A} \\\\'.slice(invRightWithMedHeading.fromCol, invRightWithMedHeading.toCol),
    'x',
  );
  assert.equal(invRightWithMedHeading.matchQuality, 'context');

  const invRightNoHeading = refineInverseSyncTarget(
    { pageNum: 1, viewportWidth: 600, viewportHeight: 800, spans: rightCol278BaseSpans },
    278,
    105,
    innerTagSrc,
    1,
  );
  assert.equal(invRightNoHeading.line, 2);
  assert.equal(invRightNoHeading.matchQuality, 'exact');

  // Mirror: left-column (A) at 306 with right-aligned medium heading
  const leftCol306BaseSpans = [
    { str: 'x = 1', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
    { str: '(A)', left: 298, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
    { str: 'c = 2 + 3', left: 340, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: true },
    { str: 'c = 2 + 3', left: 100, top: 130, width: 54, height: 10, baselineY: 138, hasEOL: true },
  ];
  const invLeftMirrorWithMedHeading = refineInverseSyncTarget(
    { pageNum: 1, viewportWidth: 600, viewportHeight: 800, spans: [medRightHeading, ...leftCol306BaseSpans] },
    306,
    105,
    innerTagSrc,
    1,
  );
  assert.equal(invLeftMirrorWithMedHeading.line, 2);
  assert.equal(
    '  x &= 1 \\tag{A} \\\\'.slice(
      invLeftMirrorWithMedHeading.fromCol,
      invLeftMirrorWithMedHeading.toCol,
    ),
    'x',
  );
  assert.equal(invLeftMirrorWithMedHeading.matchQuality, 'context');

  // Control: heading overlapping (A) at 306 does NOT upgrade weak cross-midpoint left match to exact
  const weakAutoSrc = [
    '\\begin{align}',
    '  x &= 1 \\\\',
    '  c &= 2 + 3',
    '\\end{align}',
  ].join('\n');
  const weakCrossMidpointWithHeadingPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      medLeftHeading,
      { str: 'c = 2 + 3', left: 100, top: 100, width: 54, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 298, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'y = 9', left: 340, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invWeakCrossHeading = refineInverseSyncTarget(
    weakCrossMidpointWithHeadingPage,
    306,
    105,
    weakAutoSrc,
    1,
  );
  assert.notEqual(invWeakCrossHeading.matchQuality, 'exact');

  // #2: Single opposite-column PDF band c = d cannot satisfy 2-row check against c &= d \\ c &= e
  const twoRowCdCeSrc = [
    '\\begin{align}',
    '  c &= d \\\\',
    '  c &= e',
    '\\end{align}',
  ].join('\n');
  const singleBandOppositePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'c = d', left: 340, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
    ],
  };
  const invSingleBandOpp = refineInverseSyncTarget(
    singleBandOppositePage,
    278,
    105,
    twoRowCdCeSrc,
    1,
  );
  assert.notEqual(invSingleBandOpp.matchQuality, 'exact');

  const twoDistinctBandsOppPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'c = d', left: 340, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'c = e', left: 340, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invTwoDistinctOpp = refineInverseSyncTarget(
    twoDistinctBandsOppPage,
    278,
    105,
    twoRowCdCeSrc,
    1,
  );
  assert.equal(invTwoDistinctOpp.line, 2);
  assert.equal(invTwoDistinctOpp.matchQuality, 'exact');

  const reversedBandsOppPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'c = e', left: 340, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'c = d', left: 340, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invReversedOpp = refineInverseSyncTarget(
    reversedBandsOppPage,
    278,
    105,
    twoRowCdCeSrc,
    1,
  );
  assert.notEqual(invReversedOpp.matchQuality, 'exact');

  const unrelatedRhsBandsOppPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'c = f', left: 340, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'c = g', left: 340, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invUnrelatedRhsOpp = refineInverseSyncTarget(
    unrelatedRhsBandsOppPage,
    278,
    105,
    twoRowCdCeSrc,
    1,
  );
  assert.notEqual(invUnrelatedRhsOpp.matchQuality, 'exact');

  const abCdSrc = ['\\begin{align}', '  a &= b \\\\', '  c &= d', '\\end{align}'].join('\n');
  const reversedDistinctOppPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'c = d', left: 340, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'a = b', left: 340, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invReversedDistinctOpp = refineInverseSyncTarget(
    reversedDistinctOppPage,
    278,
    105,
    abCdSrc,
    1,
  );
  assert.notEqual(invReversedDistinctOpp.matchQuality, 'exact');

  // #3: Genuine indented prose Done. is not displaced by a later unindented Done.
  const doneSrc = '\\[\\opaqueMacro\\] Done.';
  const indentedDonePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 240, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Done.', left: 108, top: 130, width: 26, height: 10, baselineY: 138, hasEOL: true },
      { str: 'Done.', left: 72, top: 192, width: 26, height: 10, baselineY: 200, hasEOL: true },
    ],
  };
  const invIndentedDone = refineInverseSyncTarget(indentedDonePage, 121, 135, doneSrc, 1);
  assert.equal(invIndentedDone.line, 1);
  assert.equal(doneSrc.slice(invIndentedDone.fromCol, invIndentedDone.toCol), 'Done');
  assert.equal(invIndentedDone.matchQuality, 'context');

  const twoColIndentedDonePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 140, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: 'Right column text here.', left: 340, top: 100, width: 120, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Done.', left: 90, top: 130, width: 26, height: 10, baselineY: 138, hasEOL: false },
      { str: 'More right column prose.', left: 340, top: 130, width: 125, height: 10, baselineY: 138, hasEOL: true },
      { str: 'Done.', left: 72, top: 192, width: 26, height: 10, baselineY: 200, hasEOL: false },
      { str: 'Third right column line.', left: 340, top: 192, width: 120, height: 10, baselineY: 200, hasEOL: true },
    ],
  };
  const invTwoColIndentedDone = refineInverseSyncTarget(
    twoColIndentedDonePage,
    103,
    135,
    doneSrc,
    1,
  );
  assert.equal(invTwoColIndentedDone.line, 1);
  assert.equal(doneSrc.slice(invTwoColIndentedDone.fromCol, invTwoColIndentedDone.toCol), 'Done');
  assert.equal(invTwoColIndentedDone.matchQuality, 'context');

  // Control: indented fleqn display Done (no trailing period) above Done. still falls back on formula click
  const fleqnIndentedDonePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Done', left: 108, top: 100, width: 24, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Done.', left: 72, top: 130, width: 26, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invFleqnIndentedFormula = refineInverseSyncTarget(
    fleqnIndentedDonePage,
    120,
    105,
    doneSrc,
    1,
  );
  assert.equal(invFleqnIndentedFormula.matchQuality, 'fallback');
  assert.equal(invFleqnIndentedFormula.cursorCol, 0);
  const invFleqnIndentedProse = refineInverseSyncTarget(
    fleqnIndentedDonePage,
    85,
    135,
    doneSrc,
    1,
  );
  assert.equal(invFleqnIndentedProse.line, 1);
  assert.equal(invFleqnIndentedProse.matchQuality, 'context');

  // #4: Local TeX flag and \let assignments restore on group close while \global persists
  const mathTargetR21 = {
    path: 'sections/math.tex',
    text: ['\\begin{align}', '  \\macroProducesTwo \\\\[2\\rowgap]', '\\end{align}'].join('\n'),
  };
  const twoOnlyPageR21 = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [{ str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true }],
  };

  for (const scopedEnable of [
    '{\\drafttrue}',
    '{\n  \\drafttrue\n}',
    '\\begingroup\\drafttrue\\endgroup',
    '\\bgroup\\drafttrue\\egroup',
    '\\begin{center}\\drafttrue\\end{center}',
    '{\\input{enable_draft}}',
  ]) {
    const scopedDeclared = extractProjectDeclaredLengthMacros(
      [
        {
          path: 'main.tex',
          text: [
            '\\newif\\ifdraft',
            scopedEnable,
            '\\ifdraft',
            '  \\input{sections/math}',
            '\\fi',
            '\\input{preamble}',
            '\\input{sections/math}',
          ].join('\n'),
        },
        { path: 'enable_draft.tex', text: '\\drafttrue' },
        { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
        mathTargetR21,
      ],
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(scopedDeclared.has('rowgap'), true, `scopedEnable=${scopedEnable}`);
    assert.notEqual(
      refineInverseSyncTarget(twoOnlyPageR21, 244, 105, mathTargetR21.text, 2, {
        declaredLengthMacros: scopedDeclared,
      }).matchQuality,
      'exact',
      `scopedEnable=${scopedEnable}`,
    );
  }

  // Local {\let\ifskip\iftrue} restores prior value (undefined or \iffalse) on group close
  const localLetUndefDeclared = extractDeclaredLengthMacros(
    ['{\\let\\ifskip\\iftrue}', '\\ifskip', '\\else', '  \\newlength{\\rowgap}', '\\fi'].join(
      '\n',
    ),
  );
  assert.equal(localLetUndefDeclared.has('rowgap'), true);

  const localLetFalseDeclared = extractProjectDeclaredLengthMacros(
    [
      {
        path: 'main.tex',
        text: [
          '\\let\\ifskip\\iffalse',
          '{\\let\\ifskip\\iftrue}',
          '\\ifskip',
          '  \\input{sections/math}',
          '\\fi',
          '\\input{preamble}',
          '\\input{sections/math}',
        ].join('\n'),
      },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      mathTargetR21,
    ],
    'main.tex',
    'sections/math.tex',
    3,
  );
  assert.equal(localLetFalseDeclared.has('rowgap'), true);
  assert.notEqual(
    refineInverseSyncTarget(twoOnlyPageR21, 244, 105, mathTargetR21.text, 2, {
      declaredLengthMacros: localLetFalseDeclared,
    }).matchQuality,
    'exact',
  );

  // Controls: \global\drafttrue, \global\let\ifon\iftrue, and enclosing group after \newlength{\firstgap}
  const globalDraftDeclared = extractProjectDeclaredLengthMacros(
    [
      {
        path: 'main.tex',
        text: [
          '\\newif\\ifdraft',
          '{\\global\\drafttrue}',
          '\\ifdraft',
          '  \\input{preamble}',
          '\\fi',
          '\\input{sections/math}',
        ].join('\n'),
      },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      mathTargetR21,
    ],
    'main.tex',
    'sections/math.tex',
    3,
  );
  assert.equal(globalDraftDeclared.has('rowgap'), true);

  const globalLetDeclared = extractProjectDeclaredLengthMacros(
    [
      {
        path: 'main.tex',
        text: [
          '{\\global\\let\\ifon\\iftrue}',
          '\\ifon',
          '  \\input{preamble}',
          '\\else',
          '  \\newlength{\\dead}',
          '\\fi',
          '\\input{sections/math}',
        ].join('\n'),
      },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      mathTargetR21,
    ],
    'main.tex',
    'sections/math.tex',
    3,
  );
  assert.equal(globalLetDeclared.has('dead'), false);
  assert.equal(globalLetDeclared.has('rowgap'), true);

  const enclosingGroupDeclared = extractProjectDeclaredLengthMacros(
    [
      {
        path: 'main.tex',
        text: [
          '\\newif\\ifdraft',
          '{',
          '  \\drafttrue',
          '  \\newlength{\\firstgap}',
          '  \\ifdraft',
          '    \\input{preamble}',
          '  \\fi',
          '}',
          '\\ifdraft',
          '  \\newlength{\\aftergap}',
          '\\fi',
        ].join('\n'),
      },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
    ],
    'main.tex',
    'main.tex',
  );
  assert.equal(enclosingGroupDeclared.has('firstgap'), true);
  assert.equal(enclosingGroupDeclared.has('rowgap'), true);
  assert.equal(enclosingGroupDeclared.has('aftergap'), false);
});

test('synctex-text: Round-22 review fixes (#1, #2, #3, #4)', () => {
  // #1: Nearby tag on another baseline is supporting evidence, never overrides explicit-tag/formula match
  const r22TagSrc = [
    '\\begin{align}',
    '  x &= y \\tag{A} \\\\',
    '  c &= d',
    '\\end{align}',
  ].join('\n');

  const baseRightTagSpans = [
    { str: 'c = d', left: 100, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: false },
    { str: '(A)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
    { str: 'x = y', left: 340, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
  ];
  const otherBaselineLeftTagSpans = [
    { str: 'z = 0', left: 100, top: 142, width: 28, height: 10, baselineY: 150, hasEOL: false },
    { str: '(3)', left: 264, top: 142, width: 16, height: 10, baselineY: 150, hasEOL: true },
  ];
  const invNearbyOppTag = refineInverseSyncTarget(
    {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [...baseRightTagSpans, ...otherBaselineLeftTagSpans],
    },
    278,
    105,
    r22TagSrc,
    1,
  );
  assert.equal(invNearbyOppTag.line, 2);
  assert.equal('  x &= y \\tag{A} \\\\'.slice(invNearbyOppTag.fromCol, invNearbyOppTag.toCol), 'x');
  assert.equal(invNearbyOppTag.matchQuality, 'context');

  const invWithoutNearbyTag = refineInverseSyncTarget(
    { pageNum: 1, viewportWidth: 600, viewportHeight: 800, spans: baseRightTagSpans },
    278,
    105,
    r22TagSrc,
    1,
  );
  assert.equal(invWithoutNearbyTag.line, 2);
  assert.equal(invWithoutNearbyTag.matchQuality, 'exact');

  // Mirror: left-column (A) at 306 with opposite-column (3) 6pt away on another baseline
  const baseLeftTagSpans = [
    { str: 'x = y', left: 100, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: false },
    { str: '(A)', left: 298, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
    { str: 'c = d', left: 340, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
  ];
  const otherBaselineRightTagSpans = [
    { str: '(3)', left: 304, top: 142, width: 16, height: 10, baselineY: 150, hasEOL: false },
    { str: 'z = 0', left: 350, top: 142, width: 28, height: 10, baselineY: 150, hasEOL: true },
  ];
  const invMirrorNearbyOppTag = refineInverseSyncTarget(
    {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [...baseLeftTagSpans, ...otherBaselineRightTagSpans],
    },
    306,
    105,
    r22TagSrc,
    1,
  );
  assert.equal(invMirrorNearbyOppTag.line, 2);
  assert.equal(
    '  x &= y \\tag{A} \\\\'.slice(invMirrorNearbyOppTag.fromCol, invMirrorNearbyOppTag.toCol),
    'x',
  );
  assert.equal(invMirrorNearbyOppTag.matchQuality, 'context');

  const invMirrorWithoutNearbyTag = refineInverseSyncTarget(
    { pageNum: 1, viewportWidth: 600, viewportHeight: 800, spans: baseLeftTagSpans },
    306,
    105,
    r22TagSrc,
    1,
  );
  assert.equal(invMirrorWithoutNearbyTag.line, 2);
  assert.equal(invMirrorWithoutNearbyTag.matchQuality, 'exact');

  // #2: Partial opposite-column stack (2 of 3 source rows) cannot certify exact cross-midpoint result
  const threeRowPartialSrc = [
    '\\begin{align}',
    '  \\opaqueMacro \\\\',
    '  c &= d \\\\',
    '  c &= e',
    '\\end{align}',
  ].join('\n');
  const partialOppositeStackPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'c = d', left: 340, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'c = e', left: 340, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invPartialOpp = refineInverseSyncTarget(
    partialOppositeStackPage,
    278,
    105,
    threeRowPartialSrc,
    1,
  );
  assert.equal(invPartialOpp.matchQuality, 'context');

  // Control: all 3 opposite-column bands present -> full stack confirmed exact
  const threeRowFullSrc = [
    '\\begin{align}',
    '  a &= b \\\\',
    '  c &= d \\\\',
    '  c &= e',
    '\\end{align}',
  ].join('\n');
  const fullThreeBandsOppPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'a = b', left: 340, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'c = d', left: 340, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
      { str: 'c = e', left: 340, top: 160, width: 28, height: 10, baselineY: 168, hasEOL: true },
    ],
  };
  const invFullThreeOpp = refineInverseSyncTarget(
    fullThreeBandsOppPage,
    278,
    105,
    threeRowFullSrc,
    1,
  );
  assert.equal(invFullThreeOpp.line, 2);
  assert.equal(invFullThreeOpp.matchQuality, 'exact');

  // #3: fleqn opaque \text{Done.} vs prose Done. + getSyncTexLineRectsOnPage
  const fleqnMacroDoneSrc = '\\[\\opaqueMacro\\] Done.';
  const fleqnMacroDonePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Done.', left: 72, top: 100, width: 26, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Done.', left: 72, top: 130, width: 26, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invFleqnMacroFormula = refineInverseSyncTarget(
    fleqnMacroDonePage,
    85,
    105,
    fleqnMacroDoneSrc,
    1,
  );
  assert.equal(invFleqnMacroFormula.matchQuality, 'fallback');
  assert.equal(invFleqnMacroFormula.cursorCol, 0);

  const invFleqnMacroProse = refineInverseSyncTarget(
    fleqnMacroDonePage,
    85,
    135,
    fleqnMacroDoneSrc,
    1,
  );
  assert.equal(invFleqnMacroProse.line, 1);
  assert.equal(fleqnMacroDoneSrc.slice(invFleqnMacroProse.fromCol, invFleqnMacroProse.toCol), 'Done');
  assert.equal(invFleqnMacroProse.matchQuality, 'context');

  // Preceding math line above fleqn Done. (without vs with syncTexLineRects)
  const fleqnAboveMathDonePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a = b', left: 72, top: 70, width: 28, height: 10, baselineY: 78, hasEOL: true },
      { str: 'Done.', left: 72, top: 100, width: 26, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Done.', left: 72, top: 130, width: 26, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invAmbigNoRects = refineInverseSyncTarget(
    fleqnAboveMathDonePage,
    85,
    105,
    fleqnMacroDoneSrc,
    1,
  );
  assert.equal(invAmbigNoRects.matchQuality, 'context');

  const lineRectsBoth = [
    { left: 70, top: 99, width: 30, height: 12 },
    { left: 70, top: 129, width: 30, height: 12 },
  ];
  const invWithLineRectsFormula = refineInverseSyncTarget(
    fleqnAboveMathDonePage,
    85,
    105,
    fleqnMacroDoneSrc,
    1,
    { syncTexLineRects: lineRectsBoth },
  );
  assert.equal(invWithLineRectsFormula.matchQuality, 'fallback');
  assert.equal(invWithLineRectsFormula.cursorCol, 0);

  const invWithLineRectsProse = refineInverseSyncTarget(
    fleqnAboveMathDonePage,
    85,
    135,
    fleqnMacroDoneSrc,
    1,
    { syncTexLineRects: lineRectsBoth },
  );
  assert.equal(invWithLineRectsProse.line, 1);
  assert.equal(invWithLineRectsProse.matchQuality, 'context');

  // Indented prose Done. above an adjacent unrelated Done. stays exact with syncTexLineRects
  const indentedAdjacentPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 240, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Done.', left: 108, top: 130, width: 26, height: 10, baselineY: 138, hasEOL: true },
      { str: 'Done.', left: 72, top: 152, width: 26, height: 10, baselineY: 160, hasEOL: true },
    ],
  };
  const invIndentedAdjWithRects = refineInverseSyncTarget(
    indentedAdjacentPage,
    121,
    135,
    fleqnMacroDoneSrc,
    1,
    {
      syncTexLineRects: [
        { left: 238, top: 99, width: 34, height: 12 },
        { left: 106, top: 129, width: 30, height: 12 },
      ],
    },
  );
  assert.equal(invIndentedAdjWithRects.line, 1);
  assert.equal(fleqnMacroDoneSrc.slice(invIndentedAdjWithRects.fromCol, invIndentedAdjWithRects.toCol), 'Done');
  assert.equal(invIndentedAdjWithRects.matchQuality, 'context');

  const multiLineDoneSrc = ['\\[\\opaqueMacro\\] Done.', 'Done.'].join('\n');
  const invMultiLineIndentedWithRects = refineInverseSyncTarget(
    indentedAdjacentPage,
    121,
    135,
    multiLineDoneSrc,
    1,
    {
      syncTexLineRects: [
        { left: 238, top: 99, width: 34, height: 12 },
        { left: 106, top: 129, width: 30, height: 12 },
      ],
    },
  );
  assert.equal(invMultiLineIndentedWithRects.line, 1);
  assert.equal(
    multiLineDoneSrc.slice(
      invMultiLineIndentedWithRects.fromCol,
      invMultiLineIndentedWithRects.toCol,
    ),
    'Done',
  );
  assert.equal(invMultiLineIndentedWithRects.matchQuality, 'context');

  const invMultiLineFormulaRejected = refineInverseSyncTarget(
    fleqnMacroDonePage,
    85,
    105,
    multiLineDoneSrc,
    1,
  );
  assert.equal(invMultiLineFormulaRejected.line, 1);
  assert.equal(invMultiLineFormulaRejected.cursorCol, 0);
  assert.equal(invMultiLineFormulaRejected.matchQuality, 'fallback');

  // Unit test getSyncTexLineRectsOnPage returns exact line rects on requested page only
  const sp = (pts) => Math.round(pts * 65781.76);
  const synctexSample = [
    'SyncTeX Version:1',
    'Input:1:/work/main.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    `(1,10:${sp(72)},${sp(100)}:${sp(40)},${sp(10)},0`,
    ')',
    `(1,14:${sp(72)},${sp(140)}:${sp(50)},${sp(10)},0`,
    ')',
    '}1',
    '{2',
    `(1,10:${sp(80)},${sp(100)}:${sp(40)},${sp(10)},0`,
    ')',
    '}2',
    'Postamble:',
    'Count:3',
  ].join('\n');
  const synIdx = parseSyncTex(synctexSample, '');
  assert.ok(synIdx !== null);
  const l10p1Rects = getSyncTexLineRectsOnPage(synIdx, 'main.tex', 10, 1);
  assert.equal(l10p1Rects.length, 1);
  assert.ok(Math.abs(l10p1Rects[0].left - 72) < 5);
  const l10p2Rects = getSyncTexLineRectsOnPage(synIdx, 'main.tex', 10, 2);
  assert.equal(l10p2Rects.length, 1);
  assert.ok(Math.abs(l10p2Rects[0].left - 80) < 5);
  assert.deepEqual(getSyncTexLineRectsOnPage(synIdx, 'main.tex', 12, 1), []);

  // #4: Literal brace on RHS of \let & backtick brace constants do not corrupt groupStack
  const mathTargetR22 = {
    path: 'sections/math.tex',
    text: ['\\begin{align}', '  \\macroProducesTwo \\\\[2\\rowgap]', '\\end{align}'].join('\n'),
  };
  const twoOnlyPageR22 = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [{ str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true }],
  };

  for (const braceAssign of [
    '\\let\\leftbrace={',
    '\\let\\leftbrace {',
    '\\let\\rightbrace=}',
    '\\let\\lbr=\\{',
    '\\catcode`{=1',
  ]) {
    const begGroupDeclared = extractProjectDeclaredLengthMacros(
      [
        {
          path: 'main.tex',
          text: [
            '\\newif\\ifdraft',
            '\\begingroup',
            `  ${braceAssign}`,
            '  \\drafttrue',
            '\\endgroup',
            '\\ifdraft',
            '  \\input{sections/math}',
            '\\fi',
            '\\input{preamble}',
            '\\input{sections/math}',
          ].join('\n'),
        },
        { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
        mathTargetR22,
      ],
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(begGroupDeclared.has('rowgap'), true, `braceAssign=${braceAssign}`);
    assert.notEqual(
      refineInverseSyncTarget(twoOnlyPageR22, 244, 105, mathTargetR22.text, 2, {
        declaredLengthMacros: begGroupDeclared,
      }).matchQuality,
      'exact',
      `braceAssign=${braceAssign}`,
    );
  }

  const nestedBraceLetDeclared = extractProjectDeclaredLengthMacros(
    [
      {
        path: 'main.tex',
        text: [
          '\\newif\\ifdraft',
          '{',
          '  \\let\\leftbrace={',
          '  \\drafttrue',
          '}',
          '\\ifdraft',
          '  \\input{sections/math}',
          '\\fi',
          '\\input{preamble}',
          '\\input{sections/math}',
        ].join('\n'),
      },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      mathTargetR22,
    ],
    'main.tex',
    'sections/math.tex',
    3,
  );
  assert.equal(nestedBraceLetDeclared.has('rowgap'), true);

  const globalWithBraceLetDeclared = extractProjectDeclaredLengthMacros(
    [
      {
        path: 'main.tex',
        text: [
          '\\newif\\ifdraft',
          '\\begingroup',
          '  \\let\\leftbrace={',
          '  \\global\\drafttrue',
          '\\endgroup',
          '\\ifdraft',
          '  \\input{preamble}',
          '\\fi',
          '\\input{sections/math}',
        ].join('\n'),
      },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      mathTargetR22,
    ],
    'main.tex',
    'sections/math.tex',
    3,
  );
  assert.equal(globalWithBraceLetDeclared.has('rowgap'), true);
});

test('synctex-text: Round-23 review fixes (#1, #2, #3, #4)', () => {
  // #1: Off-page row (line 4) cannot count toward page-constrained [2, 3] threshold
  const threeRowPartialSrcR23 = [
    '\\begin{align}',
    '  \\opaqueMacro \\\\',
    '  c &= d \\\\',
    '  c &= e',
    '\\end{align}',
  ].join('\n');
  const partialOppPageR23 = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'c = d', left: 340, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'c = e', left: 340, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invPartialConstrained = refineInverseSyncTarget(
    partialOppPageR23,
    278,
    105,
    threeRowPartialSrcR23,
    2,
    { pageDisplayLines: [2, 3] },
  );
  assert.equal(invPartialConstrained.matchQuality, 'context');

  const threeRowFullSrcR23 = [
    '\\begin{align}',
    '  a &= b \\\\',
    '  c &= d \\\\',
    '  c &= e',
    '\\end{align}',
  ].join('\n');
  const onPageTwoConstrainedPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'y = 9', left: 100, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: false },
      { str: '(1)', left: 270, top: 100, width: 16, height: 10, baselineY: 108, hasEOL: false },
      { str: 'a = b', left: 340, top: 100, width: 28, height: 10, baselineY: 108, hasEOL: true },
      { str: 'c = d', left: 340, top: 130, width: 28, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invConstrainedFullExact = refineInverseSyncTarget(
    onPageTwoConstrainedPage,
    278,
    105,
    threeRowFullSrcR23,
    2,
    { pageDisplayLines: [2, 3] },
  );
  assert.equal(invConstrainedFullExact.line, 2);
  assert.equal(invConstrainedFullExact.matchQuality, 'exact');

  // #2: getSyncTexLineRectsOnPage filters by page before selectHighlightNodes
  const sp = (pts) => Math.round(pts * 65781.76);
  const mixedNodeSample = [
    'SyncTeX Version:1',
    'Input:1:/work/main.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    `(1,10:${sp(72)},${sp(100)}:${sp(40)},${sp(10)},0`,
    `x1,10:${sp(72)},=`,
    ')',
    '}1',
    '{2',
    `(1,10:${sp(80)},${sp(100)}:${sp(40)},${sp(10)},0`,
    ')',
    '}2',
    'Postamble:',
    'Count:3',
  ].join('\n');
  const mixedIdx = parseSyncTex(mixedNodeSample, '');
  assert.ok(mixedIdx !== null);
  const p1Rects = getSyncTexLineRectsOnPage(mixedIdx, 'main.tex', 10, 1);
  const p2Rects = getSyncTexLineRectsOnPage(mixedIdx, 'main.tex', 10, 2);
  assert.equal(p1Rects.length, 1);
  assert.equal(p2Rects.length, 1);
  assert.ok(Math.abs(p1Rects[0].left - 72) < 5);
  assert.ok(Math.abs(p2Rects[0].left - 80) < 5);

  // #3: Opaque fleqn \text{Done.} at bottom of page when prose wraps to next page downgrades to context
  const opaqueFleqnWrapSrc = '\\[\\opaqueMacro\\] Done.';
  const bottomFormulaOnlyPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [{ str: 'Done.', left: 72, top: 740, width: 26, height: 10, baselineY: 748, hasEOL: true }],
  };
  const invBottomNoRects = refineInverseSyncTarget(
    bottomFormulaOnlyPage,
    85,
    745,
    opaqueFleqnWrapSrc,
    1,
  );
  assert.notEqual(invBottomNoRects.matchQuality, 'exact');

  const invBottomWithRects = refineInverseSyncTarget(
    bottomFormulaOnlyPage,
    85,
    745,
    opaqueFleqnWrapSrc,
    1,
    { syncTexLineRects: [{ left: 70, top: 739, width: 30, height: 12 }] },
  );
  assert.notEqual(invBottomWithRects.matchQuality, 'exact');

  const bottomWithEarlierEqPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a = b', left: 72, top: 710, width: 28, height: 10, baselineY: 718, hasEOL: true },
      { str: 'Done.', left: 72, top: 740, width: 26, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  const invBottomEarlierEqOnlyRect = refineInverseSyncTarget(
    bottomWithEarlierEqPage,
    85,
    745,
    opaqueFleqnWrapSrc,
    1,
    { syncTexLineRects: [{ left: 70, top: 739, width: 30, height: 12 }] },
  );
  assert.notEqual(invBottomEarlierEqOnlyRect.matchQuality, 'exact');

  // Control: non-opaque display split across page break stays exact for single prose Done.
  const nonOpaqueWrapSrc = '\\[x = 1\\] Done.';
  const invNonOpaqueSplit = refineInverseSyncTarget(
    {
      pageNum: 2,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [{ str: 'Done.', left: 72, top: 72, width: 26, height: 10, baselineY: 80, hasEOL: true }],
    },
    85,
    77,
    nonOpaqueWrapSrc,
    1,
  );
  assert.equal(invNonOpaqueSplit.line, 1);
  assert.equal(nonOpaqueWrapSrc.slice(invNonOpaqueSplit.fromCol, invNonOpaqueSplit.toCol), 'Done');
  assert.equal(invNonOpaqueSplit.matchQuality, 'exact');

  // #4: TeX opening quotes (`{quoted}' / ``{quoted}'') do not skip group brace,
  // while character-code contexts (\catcode`{=1 / \chardef\lb=`{ / \ifnum`{=123) still skip `{
  const mathTargetR23 = {
    path: 'sections/math.tex',
    text: ['\\begin{align}', '  \\macroProducesTwo \\\\[2\\rowgap]', '\\end{align}'].join('\n'),
  };
  const twoOnlyPageR23 = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [{ str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true }],
  };

  for (const quotePrefix of ["`{quoted}'", "``{quoted}''"]) {
    const quotedGroupDeclared = extractProjectDeclaredLengthMacros(
      [
        {
          path: 'main.tex',
          text: [
            '\\newif\\ifdraft',
            `{ ${quotePrefix} \\drafttrue }`,
            '\\ifdraft',
            '  \\input{sections/math}',
            '\\fi',
            '\\input{preamble}',
            '\\input{sections/math}',
          ].join('\n'),
        },
        { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
        mathTargetR23,
      ],
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(quotedGroupDeclared.has('rowgap'), true, `quotePrefix=${quotePrefix}`);
    assert.notEqual(
      refineInverseSyncTarget(twoOnlyPageR23, 244, 105, mathTargetR23.text, 2, {
        declaredLengthMacros: quotedGroupDeclared,
      }).matchQuality,
      'exact',
      `quotePrefix=${quotePrefix}`,
    );
  }

  for (const charcodeExpr of [
    '\\begingroup \\catcode`{=1 \\drafttrue \\endgroup',
    '\\begingroup \\chardef\\lb=`{ \\drafttrue \\endgroup',
    '\\begingroup \\ifnum`{=123 \\drafttrue \\fi \\endgroup',
  ]) {
    const charcodeDeclared = extractProjectDeclaredLengthMacros(
      [
        {
          path: 'main.tex',
          text: [
            '\\newif\\ifdraft',
            charcodeExpr,
            '\\ifdraft',
            '  \\input{sections/math}',
            '\\fi',
            '\\input{preamble}',
            '\\input{sections/math}',
          ].join('\n'),
        },
        { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
        mathTargetR23,
      ],
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(charcodeDeclared.has('rowgap'), true, `charcodeExpr=${charcodeExpr}`);
  }
});

test('synctex-text: Round-24 review fixes (#1, #2, #3)', () => {
  // #1: Multiword opaque formulas cannot be certified as exact prose matches
  const multiWordOpaqueSrc = '\\[\\opaqueMacro\\] Proof complete.';
  const bottomMultiWordFleqnPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 740, width: 70, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  const invMultiWordNoRects = refineInverseSyncTarget(
    bottomMultiWordFleqnPage,
    85,
    745,
    multiWordOpaqueSrc,
    1,
  );
  assert.notEqual(invMultiWordNoRects.matchQuality, 'exact');

  const invMultiWordWithRects = refineInverseSyncTarget(
    bottomMultiWordFleqnPage,
    85,
    745,
    multiWordOpaqueSrc,
    1,
    { syncTexLineRects: [{ left: 70, top: 739, width: 74, height: 12 }] },
  );
  assert.notEqual(invMultiWordWithRects.matchQuality, 'exact');

  const bottomCenteredMultiWordPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 265, top: 740, width: 70, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  const invCenteredMultiWord = refineInverseSyncTarget(
    bottomCenteredMultiWordPage,
    275,
    745,
    multiWordOpaqueSrc,
    1,
  );
  assert.equal(invCenteredMultiWord.line, 1);
  assert.equal(
    multiWordOpaqueSrc.slice(invCenteredMultiWord.fromCol, invCenteredMultiWord.toCol),
    'Proof',
  );
  assert.equal(invCenteredMultiWord.matchedWord, true);
  assert.equal(invCenteredMultiWord.matchQuality, 'context');

  const fleqnMultiWordAboveProsePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 100, width: 70, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 130, width: 70, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invFleqnMultiWordFormula = refineInverseSyncTarget(
    fleqnMultiWordAboveProsePage,
    85,
    105,
    multiWordOpaqueSrc,
    1,
  );
  assert.equal(invFleqnMultiWordFormula.matchQuality, 'fallback');
  assert.equal(invFleqnMultiWordFormula.cursorCol, 0);

  const invFleqnMultiWordProse = refineInverseSyncTarget(
    fleqnMultiWordAboveProsePage,
    85,
    135,
    multiWordOpaqueSrc,
    1,
  );
  assert.equal(invFleqnMultiWordProse.line, 1);
  assert.equal(
    multiWordOpaqueSrc.slice(invFleqnMultiWordProse.fromCol, invFleqnMultiWordProse.toCol),
    'Proof',
  );
  assert.equal(invFleqnMultiWordProse.matchQuality, 'context');

  const fleqnMathRowAboveMultiWordPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof = 1', left: 72, top: 710, width: 42, height: 10, baselineY: 718, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 740, width: 70, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  const invFleqnProofMathAbove = refineInverseSyncTarget(
    fleqnMathRowAboveMultiWordPage,
    85,
    745,
    multiWordOpaqueSrc,
    1,
  );
  assert.notEqual(invFleqnProofMathAbove.matchQuality, 'exact');

  // Controls: centered formula above multiword prose & non-opaque wrapped multiword prose stay exact
  const centeredFormulaAboveMultiWordPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 240, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 130, width: 70, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invMultiWordAfterCentered = refineInverseSyncTarget(
    centeredFormulaAboveMultiWordPage,
    85,
    135,
    multiWordOpaqueSrc,
    1,
  );
  assert.equal(invMultiWordAfterCentered.line, 1);
  assert.equal(
    multiWordOpaqueSrc.slice(invMultiWordAfterCentered.fromCol, invMultiWordAfterCentered.toCol),
    'Proof',
  );
  assert.equal(invMultiWordAfterCentered.matchQuality, 'context');

  const nonOpaqueMultiWordSrc = '\\[x = 1\\] Proof complete.';
  const invNonOpaqueMultiWordWrap = refineInverseSyncTarget(
    {
      pageNum: 2,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [{ str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true }],
    },
    85,
    77,
    nonOpaqueMultiWordSrc,
    1,
  );
  assert.equal(invNonOpaqueMultiWordWrap.line, 1);
  assert.equal(
    nonOpaqueMultiWordSrc.slice(invNonOpaqueMultiWordWrap.fromCol, invNonOpaqueMultiWordWrap.toCol),
    'Proof',
  );
  assert.equal(invNonOpaqueMultiWordWrap.matchQuality, 'exact');

  // #2: Earlier row of the same opaque formula sharing SyncTeX line rects stays non-exact
  const opaqueDoneSrc = '\\[\\opaqueMacro\\] Done.';
  const fleqnTwoRowOpaqueDonePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a = b', left: 72, top: 710, width: 28, height: 10, baselineY: 718, hasEOL: true },
      { str: 'Done.', left: 72, top: 740, width: 26, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  const sharedTwoRowRects = [
    { left: 70, top: 709, width: 32, height: 12 },
    { left: 70, top: 739, width: 30, height: 12 },
  ];
  assert.notEqual(
    refineInverseSyncTarget(fleqnTwoRowOpaqueDonePage, 85, 745, opaqueDoneSrc, 1, {
      syncTexLineRects: sharedTwoRowRects,
    }).matchQuality,
    'exact',
  );
  assert.notEqual(
    refineInverseSyncTarget(fleqnTwoRowOpaqueDonePage, 85, 745, opaqueDoneSrc, 1).matchQuality,
    'exact',
  );

  const fleqnTwoRowMultiWordPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a = b', left: 72, top: 710, width: 28, height: 10, baselineY: 718, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 740, width: 70, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  assert.notEqual(
    refineInverseSyncTarget(fleqnTwoRowMultiWordPage, 85, 745, multiWordOpaqueSrc, 1, {
      syncTexLineRects: [
        { left: 70, top: 709, width: 32, height: 12 },
        { left: 70, top: 739, width: 74, height: 12 },
      ],
    }).matchQuality,
    'exact',
  );

  const earlierUnrelatedDoneNotInRectsPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Done.', left: 72, top: 710, width: 26, height: 10, baselineY: 718, hasEOL: true },
      { str: 'Done.', left: 72, top: 740, width: 26, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  assert.notEqual(
    refineInverseSyncTarget(earlierUnrelatedDoneNotInRectsPage, 85, 745, opaqueDoneSrc, 1, {
      syncTexLineRects: [{ left: 70, top: 739, width: 30, height: 12 }],
    }).matchQuality,
    'exact',
  );

  // Control: centered x = 1 + left-aligned Done. both in syncTexLineRects stays exact
  const centeredAndLeftDonePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 240, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Done.', left: 72, top: 130, width: 26, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invCenteredAndLeftWithRects = refineInverseSyncTarget(
    centeredAndLeftDonePage,
    85,
    135,
    opaqueDoneSrc,
    1,
    {
      syncTexLineRects: [
        { left: 238, top: 99, width: 34, height: 12 },
        { left: 70, top: 129, width: 30, height: 12 },
      ],
    },
  );
  assert.equal(invCenteredAndLeftWithRects.line, 1);
  assert.equal(invCenteredAndLeftWithRects.matchQuality, 'context');

  // #3: Second-operand char-code constants, signs, nested rvalues, \numexpr, and quotes
  const mathTargetR24 = {
    path: 'sections/math.tex',
    text: ['\\begin{align}', '  \\macroProducesTwo \\\\[2\\rowgap]', '\\end{align}'].join('\n'),
  };
  const twoOnlyPageR24 = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [{ str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true }],
  };

  for (const twoOperandGroupExpr of [
    '{\\lccode65=`} \\drafttrue}',
    '{ \\lccode 65 = +`} \\drafttrue }',
    '{ \\lccode +65 = -`} \\drafttrue }',
    '{ \\lccode 65 `} \\drafttrue }',
    '{ \\lccode`A=`} \\drafttrue }',
    "{ \\lccode'101=`} \\drafttrue }",
    '{ \\lccode"41=`} \\drafttrue }',
    '{ \\catcode123=`} \\drafttrue }',
    '{ \\uccode65=`} \\drafttrue }',
    '{ \\sfcode65=`} \\drafttrue }',
    '{ \\mathcode65=`} \\drafttrue }',
    '{ \\delcode65=`} \\drafttrue }',
    '{ \\count0=`} \\drafttrue }',
    '{ \\dimendef\\myreg=`} \\drafttrue }',
    '{ \\ifnum 1<`{ \\relax\\fi \\drafttrue }',
    '{ \\ifnum -65 < +`} \\relax\\fi \\drafttrue }',
    '{ \\ifnum\\catcode`{<`} \\relax\\fi \\drafttrue }',
    '{ \\lccode65=\\lccode`} \\drafttrue }',
    '{ \\numexpr 1 + `} \\relax \\drafttrue }',
    '{\\lccode65=\n  `} \\drafttrue}',
  ]) {
    const twoOpDeclared = extractProjectDeclaredLengthMacros(
      [
        {
          path: 'main.tex',
          text: [
            '\\newif\\ifdraft',
            twoOperandGroupExpr,
            '\\ifdraft',
            '  \\input{sections/math}',
            '\\fi',
            '\\input{preamble}',
            '\\input{sections/math}',
          ].join('\n'),
        },
        { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
        mathTargetR24,
      ],
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(twoOpDeclared.has('rowgap'), true, `expr=${twoOperandGroupExpr}`);
    assert.notEqual(
      refineInverseSyncTarget(twoOnlyPageR24, 244, 105, mathTargetR24.text, 2, {
        declaredLengthMacros: twoOpDeclared,
      }).matchQuality,
      'exact',
      `expr=${twoOperandGroupExpr}`,
    );
  }

  for (const quoteAfterNumExpr of [
    "{ \\lccode65=97 `{quoted}' \\drafttrue }",
    "{ \\ifnum 1=1 `{quoted}' \\drafttrue \\fi }",
    "{ \\numexpr 1+2 `{quoted}' \\drafttrue }",
  ]) {
    const quoteAfterNumDeclared = extractProjectDeclaredLengthMacros(
      [
        {
          path: 'main.tex',
          text: [
            '\\newif\\ifdraft',
            quoteAfterNumExpr,
            '\\ifdraft',
            '  \\input{sections/math}',
            '\\fi',
            '\\input{preamble}',
            '\\input{sections/math}',
          ].join('\n'),
        },
        { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
        mathTargetR24,
      ],
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(quoteAfterNumDeclared.has('rowgap'), true, `quoteAfter=${quoteAfterNumExpr}`);
    assert.notEqual(
      refineInverseSyncTarget(twoOnlyPageR24, 244, 105, mathTargetR24.text, 2, {
        declaredLengthMacros: quoteAfterNumDeclared,
      }).matchQuality,
      'exact',
      `quoteAfter=${quoteAfterNumExpr}`,
    );
  }
});

test('synctex-text: Round-25 review fixes (#1, #2, #3, #4)', () => {
  // #1: Centered prose after opaque display preserves word-level target instead of collapsing to col 0
  const centerEnvSrc = ['\\begin{center}', '\\[\\opaqueMacro\\] Proof complete.', '\\end{center}'].join('\n');
  const centerFormulaAndProsePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 285, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Proof complete.', left: 265, top: 130, width: 70, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  for (const rectOpts of [
    undefined,
    {
      syncTexLineRects: [
        { left: 283, top: 99, width: 34, height: 12 },
        { left: 263, top: 129, width: 74, height: 12 },
      ],
    },
  ]) {
    const invCenteredProse = refineInverseSyncTarget(
      centerFormulaAndProsePage,
      275,
      135,
      centerEnvSrc,
      2,
      rectOpts,
    );
    assert.equal(invCenteredProse.line, 2);
    assert.equal(
      centerEnvSrc.split('\n')[1].slice(invCenteredProse.fromCol, invCenteredProse.toCol),
      'Proof',
    );
    assert.equal(invCenteredProse.matchedWord, true);
    assert.equal(invCenteredProse.matchQuality, 'context');
  }

  const opaqueProofSrc = '\\[\\opaqueMacro\\] Proof complete.';
  const centeredFormulaAboveLeftProsePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 265, top: 100, width: 70, height: 10, baselineY: 108, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 130, width: 70, height: 10, baselineY: 138, hasEOL: true },
    ],
  };
  const invCenteredFormulaRejected = refineInverseSyncTarget(
    centeredFormulaAboveLeftProsePage,
    275,
    105,
    opaqueProofSrc,
    1,
  );
  assert.equal(invCenteredFormulaRejected.matchQuality, 'fallback');
  assert.equal(invCenteredFormulaRejected.cursorCol, 0);

  const invLeftProseKeptExact = refineInverseSyncTarget(
    centeredFormulaAboveLeftProsePage,
    85,
    135,
    opaqueProofSrc,
    1,
  );
  assert.equal(invLeftProseKeptExact.line, 1);
  assert.equal(opaqueProofSrc.slice(invLeftProseKeptExact.fromCol, invLeftProseKeptExact.toCol), 'Proof');
  assert.equal(invLeftProseKeptExact.matchQuality, 'context');

  // #2: Repeated rows inside one left-aligned opaque display cannot certify exact on row 2
  const fleqnRepeatedProofPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 710, width: 70, height: 10, baselineY: 718, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 740, width: 70, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  for (const rOpts of [
    undefined,
    {
      syncTexLineRects: [
        { left: 70, top: 709, width: 74, height: 12 },
        { left: 70, top: 739, width: 74, height: 12 },
      ],
    },
  ]) {
    const invRow1 = refineInverseSyncTarget(fleqnRepeatedProofPage, 85, 715, opaqueProofSrc, 1, rOpts);
    assert.equal(invRow1.matchQuality, 'fallback');
    assert.equal(invRow1.cursorCol, 0);

    const invRow2 = refineInverseSyncTarget(fleqnRepeatedProofPage, 85, 745, opaqueProofSrc, 1, rOpts);
    assert.equal(invRow2.line, 1);
    assert.equal(invRow2.matchedWord, true);
    assert.equal(invRow2.matchQuality, 'context');
  }

  const opaqueDoneSrcR25 = '\\[\\opaqueMacro\\] Done.';
  const fleqnRepeatedDonePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Done.', left: 72, top: 710, width: 26, height: 10, baselineY: 718, hasEOL: true },
      { str: 'Done.', left: 72, top: 740, width: 26, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  for (const rOpts of [
    undefined,
    {
      syncTexLineRects: [
        { left: 70, top: 709, width: 30, height: 12 },
        { left: 70, top: 739, width: 30, height: 12 },
      ],
    },
  ]) {
    const invDoneRow1 = refineInverseSyncTarget(fleqnRepeatedDonePage, 85, 715, opaqueDoneSrcR25, 1, rOpts);
    assert.equal(invDoneRow1.matchQuality, 'fallback');

    const invDoneRow2 = refineInverseSyncTarget(fleqnRepeatedDonePage, 85, 745, opaqueDoneSrcR25, 1, rOpts);
    assert.equal(invDoneRow2.line, 1);
    assert.equal(invDoneRow2.matchedWord, true);
    assert.equal(invDoneRow2.matchQuality, 'context');
  }

  // #3 & #4: Register reads through \the/\showthe, nested \numexpr stack resumption, and \Umathcode/\Udelcode arity
  const mathTargetR25 = {
    path: 'sections/math.tex',
    text: ['\\begin{align}', '  \\macroProducesTwo \\\\[2\\rowgap]', '\\end{align}'].join('\n'),
  };
  const twoOnlyPageR25 = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [{ str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true }],
  };

  for (const registerReadAndQuoteExpr of [
    "{ \\the\\count0 `{quoted}' \\drafttrue }",
    "{ \\the\\dimen0 `{quoted}' \\drafttrue }",
    "{ \\the\\skip0 `{quoted}' \\drafttrue }",
    "{ \\the\\toks0 `{quoted}' \\drafttrue }",
    "{ \\the\\catcode`{ `{quoted}' \\drafttrue }",
    "{ \\the\\lccode65 `{quoted}' \\drafttrue }",
    "{ \\the\\parindent `{quoted}' \\drafttrue }",
    "{ \\showthe\\count0 `{quoted}' \\drafttrue }",
    "{ \\lccode65=\\the\\count0 `{quoted}' \\drafttrue }",
    "{ \\the\\numexpr64+1\\relax `{quoted}' \\drafttrue }",
  ]) {
    const regDeclared = extractProjectDeclaredLengthMacros(
      [
        {
          path: 'main.tex',
          text: [
            '\\newif\\ifdraft',
            registerReadAndQuoteExpr,
            '\\ifdraft',
            '  \\input{sections/math}',
            '\\fi',
            '\\input{preamble}',
            '\\input{sections/math}',
          ].join('\n'),
        },
        { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
        mathTargetR25,
      ],
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(regDeclared.has('rowgap'), true, `expr=${registerReadAndQuoteExpr}`);
    assert.notEqual(
      refineInverseSyncTarget(twoOnlyPageR25, 244, 105, mathTargetR25.text, 2, {
        declaredLengthMacros: regDeclared,
      }).matchQuality,
      'exact',
      `expr=${registerReadAndQuoteExpr}`,
    );
  }

  for (const nestedNumexprOrMultiOpExpr of [
    '{ \\lccode\\numexpr64+1\\relax=`} \\drafttrue }',
    '{ \\lccode\\numexpr64+1=`} \\drafttrue }',
    '{ \\ifnum\\numexpr64+1<`} \\relax\\fi \\drafttrue }',
    '{ \\ifnum\\numexpr64+1\\relax<`} \\relax\\fi \\drafttrue }',
    '{ \\lccode\\numexpr\\catcode`{+1\\relax=`} \\drafttrue }',
    '{ \\lccode\\numexpr\\numexpr60+4\\relax+1\\relax=`} \\drafttrue }',
    '{ \\lccode\\the\\count0=`} \\drafttrue }',
    '{ \\Umathcode65=0 0 `} \\drafttrue }',
    '{ \\Udelcode65=0 `} \\drafttrue }',
    "{ \\Umathcode65=0 0 65 `{quoted}' \\drafttrue }",
  ]) {
    const nestedDeclared = extractProjectDeclaredLengthMacros(
      [
        {
          path: 'main.tex',
          text: [
            '\\newif\\ifdraft',
            nestedNumexprOrMultiOpExpr,
            '\\ifdraft',
            '  \\input{sections/math}',
            '\\fi',
            '\\input{preamble}',
            '\\input{sections/math}',
          ].join('\n'),
        },
        { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
        mathTargetR25,
      ],
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(nestedDeclared.has('rowgap'), true, `expr=${nestedNumexprOrMultiOpExpr}`);
    assert.notEqual(
      refineInverseSyncTarget(twoOnlyPageR25, 244, 105, mathTargetR25.text, 2, {
        declaredLengthMacros: nestedDeclared,
      }).matchQuality,
      'exact',
      `expr=${nestedNumexprOrMultiOpExpr}`,
    );
  }
});

test('synctex-text: Round-26 review fixes (#1, #2, #3, #4, #5)', () => {
  // #1: Explicit page breaks between display block and prose prevent page-1 formula clicks from matching next-page prose
  for (const sep of ['\\newpage', '\\clearpage', '\\pagebreak', '\\pagebreak[4]', '\\eject']) {
    const src = `\\[\\opaqueMacro\\]${sep} Proof complete.`;
    const centeredP1 = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Proof complete.', left: 265, top: 200, width: 70, height: 10, baselineY: 208, hasEOL: true },
      ],
    };
    const invCenteredP1 = refineInverseSyncTarget(centeredP1, 275, 205, src, 1);
    assert.equal(invCenteredP1.matchQuality, 'fallback', `centered P1 sep=${sep}`);
    assert.equal(invCenteredP1.cursorCol, 0);

    const fleqnP1 = {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Proof complete.', left: 72, top: 740, width: 70, height: 10, baselineY: 748, hasEOL: true },
      ],
    };
    const invFleqnP1 = refineInverseSyncTarget(fleqnP1, 85, 745, src, 1);
    assert.equal(invFleqnP1.matchQuality, 'fallback', `fleqn P1 sep=${sep}`);
    assert.equal(invFleqnP1.cursorCol, 0);

    // Later page (page 5) centered formula outside \begin{center} or fleqn with preceding line still falls back
    const centeredP5 = { ...centeredP1, pageNum: 5 };
    const invCenteredP5 = refineInverseSyncTarget(centeredP5, 275, 205, src, 1);
    assert.equal(invCenteredP5.matchQuality, 'fallback', `centered P5 sep=${sep}`);

    const fleqnWithBodyAboveP5 = {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Intro text above.', left: 72, top: 680, width: 90, height: 10, baselineY: 688, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 740, width: 70, height: 10, baselineY: 748, hasEOL: true },
      ],
    };
    const invFleqnP5 = refineInverseSyncTarget(fleqnWithBodyAboveP5, 85, 745, src, 1);
    assert.equal(invFleqnP5.matchQuality, 'fallback', `fleqn P5 sep=${sep}`);
  }

  // Multi-line page break with pageDisplayLines containing preceding line on page 5 falls back cleanly
  const multiLinePageBreakSrc = [
    'Leading body text.',
    '\\[\\opaqueMacro\\]',
    '\\newpage',
    'Proof complete.',
  ].join('\n');
  const fleqnMultiLineP5 = {
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 740, width: 70, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  const invMultiLineP5 = refineInverseSyncTarget(fleqnMultiLineP5, 85, 745, multiLinePageBreakSrc, 2, {
    pageDisplayLines: [1, 2],
  });
  assert.equal(invMultiLineP5.matchQuality, 'fallback');
  assert.equal(invMultiLineP5.cursorCol, 0);

  // Genuine prose click on page 2 (top of page) still matches word cleanly
  const invGenuineP2Opaque = refineInverseSyncTarget(
    {
      pageNum: 2,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [{ str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true }],
    },
    85,
    77,
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    1,
  );
  assert.equal(invGenuineP2Opaque.line, 1);
  assert.equal(invGenuineP2Opaque.matchedWord, true);
  assert.equal(invGenuineP2Opaque.matchQuality, 'context');

  const nonOpaquePageBreakSrc = '\\[x = 1\\]\\newpage Proof complete.';
  const invGenuineP2NonOpaque = refineInverseSyncTarget(
    {
      pageNum: 2,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [{ str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true }],
    },
    85,
    77,
    nonOpaquePageBreakSrc,
    1,
  );
  assert.equal(invGenuineP2NonOpaque.line, 1);
  assert.equal(
    nonOpaquePageBreakSrc.slice(invGenuineP2NonOpaque.fromCol, invGenuineP2NonOpaque.toCol),
    'Proof',
  );
  assert.equal(invGenuineP2NonOpaque.matchQuality, 'exact');

  // \pagebreak[2] (weak penalty) does NOT block page-1 prose
  const weakPagebreakSrc = '\\[x = 1\\]\\pagebreak[2] Proof complete.';
  const invWeakPagebreakP1 = refineInverseSyncTarget(
    {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'x = 1', left: 240, top: 100, width: 30, height: 10, baselineY: 108, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 130, width: 70, height: 10, baselineY: 138, hasEOL: true },
      ],
    },
    85,
    135,
    weakPagebreakSrc,
    1,
  );
  assert.equal(weakPagebreakSrc.slice(invWeakPagebreakP1.fromCol, invWeakPagebreakP1.toCol), 'Proof');
  assert.equal(invWeakPagebreakP1.matchQuality, 'exact');

  // Before-display page break: prose before \newpage on P1 resolves, P2 centered formula falls back
  const preBreakSrc = 'Proof complete.\\newpage\\[\\opaqueMacro\\]';
  const invPreBreakProseP1 = refineInverseSyncTarget(
    {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [{ str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true }],
    },
    85,
    77,
    preBreakSrc,
    1,
  );
  assert.equal(invPreBreakProseP1.line, 1);
  assert.equal(preBreakSrc.slice(invPreBreakProseP1.fromCol, invPreBreakProseP1.toCol), 'Proof');
  assert.equal(invPreBreakProseP1.matchQuality, 'context');

  const invPreBreakFormulaP2 = refineInverseSyncTarget(
    {
      pageNum: 2,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Proof complete.', left: 265, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
      ],
    },
    275,
    77,
    preBreakSrc,
    1,
  );
  assert.equal(invPreBreakFormulaP2.matchQuality, 'fallback');

  // \begin{center} preserves centered prose word match at top of page 2 after \newpage
  const centeredEnvBreakSrc = [
    '\\begin{center}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{center}',
  ].join('\n');
  const invCenteredBreakP2 = refineInverseSyncTarget(
    {
      pageNum: 2,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [{ str: 'Proof complete.', left: 265, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true }],
    },
    275,
    77,
    centeredEnvBreakSrc,
    2,
  );
  assert.equal(invCenteredBreakP2.line, 2);
  assert.equal(invCenteredBreakP2.matchedWord, true);
  assert.equal(invCenteredBreakP2.matchQuality, 'context');

  // #2: Centered a = b above left-aligned Done. inside one opaque display stays context (never exact)
  const opaqueDoneR26 = '\\[\\opaqueMacro\\] Done.';
  const centeredAboveLeftInSameDisplayPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a = b', left: 240, top: 710, width: 28, height: 10, baselineY: 718, hasEOL: true },
      { str: 'Done.', left: 72, top: 740, width: 26, height: 10, baselineY: 748, hasEOL: true },
    ],
  };
  const invLowerOpaqueRow = refineInverseSyncTarget(
    centeredAboveLeftInSameDisplayPage,
    85,
    745,
    opaqueDoneR26,
    1,
    {
      syncTexLineRects: [
        { left: 238, top: 709, width: 32, height: 12 },
        { left: 70, top: 739, width: 30, height: 12 },
      ],
    },
  );
  assert.equal(invLowerOpaqueRow.line, 1);
  assert.equal(invLowerOpaqueRow.matchedWord, true);
  assert.equal(invLowerOpaqueRow.matchQuality, 'context');

  const invNonOpaqueControlR26 = refineInverseSyncTarget(
    centeredAboveLeftInSameDisplayPage,
    85,
    745,
    '\\[x = 1\\] Done.',
    1,
    {
      syncTexLineRects: [
        { left: 238, top: 709, width: 32, height: 12 },
        { left: 70, top: 739, width: 30, height: 12 },
      ],
    },
  );
  assert.equal(invNonOpaqueControlR26.line, 1);
  assert.equal(invNonOpaqueControlR26.matchQuality, 'exact');

  // #3, #4, #5: % continuations, conditionals inside numeric operands, and \advance/\multiply/\divide by
  const mathTargetR26 = {
    path: 'sections/math.tex',
    text: ['\\begin{align}', '  \\macroProducesTwo \\\\[2\\rowgap]', '\\end{align}'].join('\n'),
  };
  const twoOnlyPageR26 = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [{ str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true }],
  };

  for (const scannerCase of [
    // #3: %-suppressed newline continuations
    '{\\lccode6%\n5=`} \\drafttrue}',
    '{\\lccode6%\n% inner comment\n  5=`} \\drafttrue}',
    '{\\lccode65%\n=`} \\drafttrue}',
    "{\\lccode65=9%\n7 `{quoted}' \\drafttrue}",
    // #4: Conditionals inside numeric operands (and skipped false branches)
    '{\\lccode\\iftrue 65\\else 66\\fi=`} \\drafttrue}',
    '{\\lccode\\iffalse 66\\else 65\\fi=`} \\drafttrue}',
    '{\\lccode6\\iftrue 5\\fi=`} \\drafttrue}',
    '{\\lccode\\ifnum1=1 65\\else 66\\fi=`} \\drafttrue}',
    '{\\lccode\\ifnum`{=123 65\\fi=`} \\drafttrue}',
    "{\\lccode65=\\iftrue 97\\else 98\\fi `{quoted}' \\drafttrue}",
    '{\\lccode65=\\iftrue`}\\else`{\\fi \\drafttrue}',
    // #5: Register arithmetic with optional by keyword
    '{\\advance\\count0 by `} \\drafttrue}',
    '{\\advance\\count0 BY -`} \\drafttrue}',
    '{\\advance\\count0 `} \\drafttrue}',
    '{\\multiply\\count0 by `} \\drafttrue}',
    '{\\divide\\count0 by `} \\drafttrue}',
    '{\\advance\\mycount by `} \\drafttrue}',
    '{\\advance\\count0 by \\numexpr 1+`}\\relax \\drafttrue}',
    '{\\advance\\count\\numexpr0+1\\relax by `} \\drafttrue}',
    "{\\advance\\count0 by 1 `{quoted}' \\drafttrue}",
    "{\\advance\\mycount by 10pt `{quoted}' \\drafttrue}",
  ]) {
    const decls = extractProjectDeclaredLengthMacros(
      [
        {
          path: 'main.tex',
          text: [
            '\\newif\\ifdraft',
            scannerCase,
            '\\ifdraft',
            '  \\input{sections/math}',
            '\\fi',
            '\\input{preamble}',
            '\\input{sections/math}',
          ].join('\n'),
        },
        { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
        mathTargetR26,
      ],
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(decls.has('rowgap'), true, `scannerCase=${scannerCase}`);
    assert.notEqual(
      refineInverseSyncTarget(twoOnlyPageR26, 244, 105, mathTargetR26.text, 2, {
        declaredLengthMacros: decls,
      }).matchQuality,
      'exact',
      `scannerCase=${scannerCase}`,
    );
  }
});

test('synctex-text: Round-27 review fixes (#1, #2, #3, #4, #5)', () => {
  // #1a: Genuine prose after \newpage with preceding same-side paragraph resolves cleanly on page 2 (with and without getSyncTexLinePages)
  const postBreakIntroSrc = '\\[x=1\\]\\newpage An introductory paragraph.\\par Proof complete.';
  const postBreakIntroPage2 = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      {
        str: 'An introductory paragraph.',
        left: 72,
        top: 72,
        width: 140,
        height: 10,
        baselineY: 80,
        hasEOL: true,
      },
      {
        str: 'Proof complete.',
        left: 72,
        top: 100,
        width: 70,
        height: 10,
        baselineY: 108,
        hasEOL: true,
      },
    ],
  };
  const invPostBreakNoPages = refineInverseSyncTarget(
    postBreakIntroPage2,
    85,
    105,
    postBreakIntroSrc,
    1,
    {
      syncTexLineRects: [
        { left: 70, top: 71, width: 144, height: 12 },
        { left: 70, top: 99, width: 74, height: 12 },
      ],
    },
  );
  assert.equal(invPostBreakNoPages.line, 1);
  assert.equal(
    postBreakIntroSrc.slice(invPostBreakNoPages.fromCol, invPostBreakNoPages.toCol),
    'Proof',
  );
  assert.equal(invPostBreakNoPages.matchQuality, 'exact');

  const invPostBreakWithPages = refineInverseSyncTarget(
    postBreakIntroPage2,
    85,
    105,
    postBreakIntroSrc,
    1,
    {
      syncTexLineRects: [
        { left: 70, top: 71, width: 144, height: 12 },
        { left: 70, top: 99, width: 74, height: 12 },
      ],
      getSyncTexLinePages: () => [1, 2],
      syncTexLinePages: [1, 2],
    },
  );
  assert.equal(invPostBreakWithPages.line, 1);
  assert.equal(
    postBreakIntroSrc.slice(invPostBreakWithPages.fromCol, invPostBreakWithPages.toCol),
    'Proof',
  );
  assert.equal(invPostBreakWithPages.matchQuality, 'exact');

  // Symmetric pre-break with following same-side paragraph resolves cleanly on page 1
  const preBreakFollowingSrc = 'Proof complete.\\par Following paragraph.\\newpage \\[x=1\\]';
  const preBreakFollowingPage1 = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      {
        str: 'Proof complete.',
        left: 72,
        top: 72,
        width: 70,
        height: 10,
        baselineY: 80,
        hasEOL: true,
      },
      {
        str: 'Following paragraph.',
        left: 72,
        top: 100,
        width: 110,
        height: 10,
        baselineY: 108,
        hasEOL: true,
      },
    ],
  };
  const invPreBreakFollowing = refineInverseSyncTarget(
    preBreakFollowingPage1,
    85,
    77,
    preBreakFollowingSrc,
    1,
    {
      syncTexLineRects: [
        { left: 70, top: 71, width: 74, height: 12 },
        { left: 70, top: 99, width: 114, height: 12 },
      ],
      getSyncTexLinePages: () => [1, 2],
    },
  );
  assert.equal(invPreBreakFollowing.line, 1);
  assert.equal(
    preBreakFollowingSrc.slice(invPreBreakFollowing.fromCol, invPreBreakFollowing.toCol),
    'Proof',
  );
  assert.equal(invPreBreakFollowing.matchQuality, 'exact');

  // #1b: Opaque formula as first visible line on page 5 falls back when compiled pages show prose on page 6; getSyncTexLinePages helper test
  const opaqueP5P6SyncTex = [
    'SyncTeX Version:1',
    'Input:1:main.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '!10',
    '{5',
    '[1,1:72,72:100,14:1,1',
    'x1,1:72,72',
    ']',
    '}',
    '!10',
    '{6',
    '[1,1:72,72:100,14:1,1',
    'x1,1:72,72',
    ']',
    '}',
    'Postamble:',
  ].join('\n');
  const opaqueP5P6Idx = parseSyncTex(opaqueP5P6SyncTex);
  assert.deepEqual(getSyncTexLinePages(opaqueP5P6Idx, 'main.tex', 1), [5, 6]);
  assert.deepEqual(getSyncTexLinePages(opaqueP5P6Idx, 'main.tex', 99), []);
  assert.deepEqual(getSyncTexLinePages(null, 'main.tex', 1), []);

  const opaquePageBreakSrc = '\\[\\opaqueMacro\\]\\newpage Proof complete.';
  const firstVisibleP5 = {
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      {
        str: 'Proof complete.',
        left: 72,
        top: 72,
        width: 70,
        height: 10,
        baselineY: 80,
        hasEOL: true,
      },
    ],
  };
  const invOpaqueFirstLineP5 = refineInverseSyncTarget(
    firstVisibleP5,
    85,
    77,
    opaquePageBreakSrc,
    1,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => getSyncTexLinePages(opaqueP5P6Idx, 'main.tex', ln),
    },
  );
  assert.equal(invOpaqueFirstLineP5.matchQuality, 'fallback');
  assert.equal(invOpaqueFirstLineP5.cursorCol, 0);

  const firstVisibleP6 = { ...firstVisibleP5, pageNum: 6 };
  const invOpaqueFirstLineP6 = refineInverseSyncTarget(
    firstVisibleP6,
    85,
    77,
    opaquePageBreakSrc,
    1,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => getSyncTexLinePages(opaqueP5P6Idx, 'main.tex', ln),
    },
  );
  assert.equal(invOpaqueFirstLineP6.line, 1);
  assert.equal(invOpaqueFirstLineP6.matchedWord, true);
  assert.equal(invOpaqueFirstLineP6.matchQuality, 'context');

  // #2: Inactive conditionals and non-executing control sequences do NOT suppress genuine page-1 prose
  const page1StackedProse = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
      {
        str: 'Proof complete.',
        left: 72,
        top: 102,
        width: 70,
        height: 10,
        baselineY: 110,
        hasEOL: true,
      },
    ],
  };
  for (const [label, inactiveSrc, targetLine] of [
    ['iffalse', '\\[x=1\\]\\iffalse\\newpage\\fi Proof complete.', 1],
    ['string', '\\[x=1\\]\\texttt{\\string\\newpage} Proof complete.', 1],
    ['detokenize', '\\[x=1\\]\\detokenize{\\newpage} Proof complete.', 1],
    ['newif-false', '\\newif\\ifbrk\\brkfalse\n\\[x=1\\]\\ifbrk\\newpage\\fi Proof complete.', 2],
    ['let', '\\[x=1\\]\\let\\mybrk\\newpage Proof complete.', 1],
    ['def', '\\[x=1\\]\\def\\mybrk{\\newpage} Proof complete.', 1],
    ['newcommand', '\\[x=1\\]\\newcommand{\\mybrk}{\\newpage} Proof complete.', 1],
  ]) {
    const invInactive = refineInverseSyncTarget(
      page1StackedProse,
      85,
      107,
      inactiveSrc,
      targetLine,
    );
    assert.equal(invInactive.line, targetLine, label);
    assert.equal(invInactive.matchedWord, true, label);
    assert.equal(invInactive.matchQuality, 'exact', label);
    const matchedLineStr = inactiveSrc.split('\n')[targetLine - 1] ?? '';
    assert.equal(matchedLineStr.slice(invInactive.fromCol, invInactive.toCol), 'Proof', label);
  }

  // Control: active \iftrue\newpage\fi STILL filters page-1 opaque formula
  const activeCondSrc = '\\[\\opaqueMacro\\]\\iftrue\\newpage\\fi Proof complete.';
  const invActiveCond = refineInverseSyncTarget(
    {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        {
          str: 'Proof complete.',
          left: 72,
          top: 740,
          width: 70,
          height: 10,
          baselineY: 748,
          hasEOL: true,
        },
      ],
    },
    85,
    745,
    activeCondSrc,
    1,
  );
  assert.equal(invActiveCond.matchQuality, 'fallback');

  // #3: Two-column \newpage continues at top of right column on page 1 (preamble & staggered geometric columns)
  const twoColPreambleSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    'Intro text.',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  const twoColStaggeredPage1 = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Intro text.', left: 72, top: 72, width: 60, height: 10, baselineY: 80, hasEOL: true },
      { str: 'x = 1', left: 120, top: 102, width: 30, height: 10, baselineY: 110, hasEOL: true },
      {
        str: 'Proof complete.',
        left: 320,
        top: 77,
        width: 70,
        height: 10,
        baselineY: 85,
        hasEOL: true,
      },
    ],
  };
  const invTwoColRightPreamble = refineInverseSyncTarget(
    twoColStaggeredPage1,
    330,
    82,
    twoColPreambleSrc,
    4,
  );
  assert.equal(invTwoColRightPreamble.line, 4);
  assert.equal(
    twoColPreambleSrc.split('\n')[3].slice(
      invTwoColRightPreamble.fromCol,
      invTwoColRightPreamble.toCol,
    ),
    'Proof',
  );
  assert.equal(invTwoColRightPreamble.matchQuality, 'exact');

  const twoColSnippetSrc = '\\[x=1\\]\\newpage Proof complete.';
  const invTwoColRightSnippet = refineInverseSyncTarget(
    {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'x = 1', left: 120, top: 102, width: 30, height: 10, baselineY: 110, hasEOL: true },
        {
          str: 'Proof complete.',
          left: 320,
          top: 77,
          width: 70,
          height: 10,
          baselineY: 85,
          hasEOL: true,
        },
      ],
    },
    330,
    82,
    twoColSnippetSrc,
    1,
  );
  assert.equal(invTwoColRightSnippet.line, 1);
  assert.equal(
    twoColSnippetSrc.slice(invTwoColRightSnippet.fromCol, invTwoColRightSnippet.toCol),
    'Proof',
  );
  assert.equal(invTwoColRightSnippet.matchQuality, 'exact');

  // Left-column opaque formula in two-column \newpage STILL falls back; \clearpage / \cleardoublepage in twocolumn still falls back
  const twoColOpaqueLeftSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  const invTwoColLeftClick = refineInverseSyncTarget(
    {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        {
          str: 'Proof complete.',
          left: 120,
          top: 102,
          width: 70,
          height: 10,
          baselineY: 110,
          hasEOL: true,
        },
        {
          str: 'Proof complete.',
          left: 320,
          top: 77,
          width: 70,
          height: 10,
          baselineY: 85,
          hasEOL: true,
        },
      ],
    },
    130,
    107,
    twoColOpaqueLeftSrc,
    3,
  );
  assert.equal(invTwoColLeftClick.matchQuality, 'fallback');

  for (const hardBrk of ['\\clearpage', '\\cleardoublepage']) {
    const hardBrkSrc = `\\documentclass[twocolumn]{article}\n\\begin{document}\n\\[\\opaqueMacro\\]${hardBrk} Proof complete.\n\\end{document}`;
    const invHardBrk = refineInverseSyncTarget(
      {
        pageNum: 1,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          {
            str: 'Proof complete.',
            left: 320,
            top: 77,
            width: 70,
            height: 10,
            baselineY: 85,
            hasEOL: true,
          },
        ],
      },
      330,
      82,
      hardBrkSrc,
      3,
    );
    assert.equal(invHardBrk.matchQuality, 'fallback', hardBrk);
  }

  // Control: single-column left-aligned intro line above a page-centered opaque display does NOT trigger two-column fallback
  const singleColCenteredSrc = 'Intro text.\n\\[\\opaqueMacro\\]\\newpage Proof complete.';
  const invSingleColCenteredBelowIntro = refineInverseSyncTarget(
    {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Intro text.', left: 72, top: 72, width: 170, height: 10, baselineY: 80, hasEOL: true },
        {
          str: 'Proof complete.',
          left: 265,
          top: 110,
          width: 70,
          height: 10,
          baselineY: 118,
          hasEOL: true,
        },
      ],
    },
    275,
    115,
    singleColCenteredSrc,
    2,
  );
  assert.equal(invSingleColCenteredBelowIntro.matchQuality, 'fallback');

  // #4 & #5: Control-word newline suppression inside numbers and cross-line optional `by` keyword
  const mathTargetR27 = {
    path: 'sections/math.tex',
    text: ['\\begin{align}', '  \\macroProducesTwo \\\\[2\\rowgap]', '\\end{align}'].join('\n'),
  };
  const twoOnlyPageR27 = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [{ str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, hasEOL: true }],
  };

  for (const scannerCase of [
    // #4: Newlines after conditional control words (TeX State S suppresses EOL space)
    '{\\lccode6\\iftrue\n5\\fi=`} \\drafttrue}',
    '{\\lccode6\\iftrue   \n  5\\fi=`} \\drafttrue}',
    '{\\lccode6\\iffalse\n9\\else\n5\\fi=`} \\drafttrue}',
    '{\\lccode6\\iftrue\n% comment\n5\\fi=`} \\drafttrue}',
    // #5: Optional `by` keyword across % continuation and conditionals
    '{\\advance\\count0 b%\ny `} \\drafttrue}',
    '{\\advance\\count0 b%\n% comment\n  y `} \\drafttrue}',
    '{\\advance\\count0 b\\iftrue\ny\\fi `} \\drafttrue}',
    '{\\advance\\count0 \\iftrue b\\fi\\iftrue y\\fi `} \\drafttrue}',
    '{\\multiply\\count0 b%\ny `} \\drafttrue}',
    '{\\divide\\count0 b%\ny `} \\drafttrue}',
  ]) {
    const decls = extractProjectDeclaredLengthMacros(
      [
        {
          path: 'main.tex',
          text: [
            '\\newif\\ifdraft',
            scannerCase,
            '\\ifdraft',
            '  \\input{sections/math}',
            '\\fi',
            '\\input{preamble}',
            '\\input{sections/math}',
          ].join('\n'),
        },
        { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
        mathTargetR27,
      ],
      'main.tex',
      'sections/math.tex',
      3,
    );
    assert.equal(decls.has('rowgap'), true, `scannerCase=${scannerCase}`);
    assert.notEqual(
      refineInverseSyncTarget(twoOnlyPageR27, 244, 105, mathTargetR27.text, 2, {
        declaredLengthMacros: decls,
      }).matchQuality,
      'exact',
      `scannerCase=${scannerCase}`,
    );
  }

  // Control: blank line (\n\n) after \iftrue emits \par, splitting `6` from `5`, so group closes on `}` and leaks \drafttrue -> unknown conditional -> \rowgap skipped
  const blankLineSplitDecls = extractProjectDeclaredLengthMacros(
    [
      {
        path: 'main.tex',
        text: [
          '\\newif\\ifdraft',
          '{\\lccode6\\iftrue\n\n5\\fi=`} \\drafttrue}',
          '\\ifdraft',
          '  \\input{sections/math}',
          '\\fi',
          '\\input{preamble}',
          '\\input{sections/math}',
        ].join('\n'),
      },
      { path: 'preamble.tex', text: '\\newlength{\\rowgap}' },
      mathTargetR27,
    ],
    'main.tex',
    'sections/math.tex',
    3,
  );
  assert.equal(blankLineSplitDecls.has('rowgap'), false);
});

test('synctex-text: Round-28 review fixes (#1, #2, #3, #4)', () => {
  // #1: Multiple page breaks on one source line select the exact ordered segment when compiled pages pin it,
  // and stay approximate ('context') when indistinguishable
  const multiBreakPostSrc = '\\[x=1\\]\\newpage Proof complete.\\newpage Proof complete.';
  const firstProofCol = multiBreakPostSrc.indexOf('Proof');
  const secondProofCol = multiBreakPostSrc.indexOf('Proof', firstProofCol + 1);
  const singleProofPage = (pageNum) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  });

  const invMBP5 = refineInverseSyncTarget(
    singleProofPage(5),
    85,
    77,
    multiBreakPostSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(invMBP5.matchQuality, 'fallback');

  const invMBP6 = refineInverseSyncTarget(
    singleProofPage(6),
    85,
    77,
    multiBreakPostSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(invMBP6.line, 1);
  assert.equal(invMBP6.fromCol, firstProofCol);
  assert.equal(invMBP6.matchQuality, 'exact');

  const invMBP7 = refineInverseSyncTarget(
    singleProofPage(7),
    85,
    77,
    multiBreakPostSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(invMBP7.line, 1);
  assert.equal(invMBP7.fromCol, secondProofCol);
  assert.equal(invMBP7.matchQuality, 'exact');

  // Ambiguous [5, 6, 7, 8] or without syncTexLinePages on page 7 stays 'context'
  const invMBAmbig5678 = refineInverseSyncTarget(
    singleProofPage(7),
    85,
    77,
    multiBreakPostSrc,
    1,
    { syncTexLinePages: [5, 6, 7, 8], getSyncTexLinePages: () => [5, 6, 7, 8] },
  );
  assert.equal(invMBAmbig5678.matchedWord, true);
  assert.equal(invMBAmbig5678.matchQuality, 'context');

  const invMBNoPages7 = refineInverseSyncTarget(singleProofPage(7), 85, 77, multiBreakPostSrc, 1);
  assert.equal(invMBNoPages7.matchedWord, true);
  assert.equal(invMBNoPages7.matchQuality, 'context');

  // Symmetric pre-break multi-occurrence: Proof complete.\newpage Proof complete.\newpage \[x=1\] on [5, 6, 7]
  const multiBreakPreSrc = 'Proof complete.\\newpage Proof complete.\\newpage \\[x=1\\]';
  const preCol1 = multiBreakPreSrc.indexOf('Proof');
  const preCol2 = multiBreakPreSrc.indexOf('Proof', preCol1 + 1);
  const invMBPre5 = refineInverseSyncTarget(
    singleProofPage(5),
    85,
    77,
    multiBreakPreSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(invMBPre5.fromCol, preCol1);
  assert.equal(invMBPre5.matchQuality, 'exact');

  const invMBPre6 = refineInverseSyncTarget(
    singleProofPage(6),
    85,
    77,
    multiBreakPreSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(invMBPre6.fromCol, preCol2);
  assert.equal(invMBPre6.matchQuality, 'exact');

  const invMBPre7 = refineInverseSyncTarget(
    singleProofPage(7),
    85,
    77,
    multiBreakPreSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(invMBPre7.matchQuality, 'fallback');

  // Control: consecutive empty breaks \[x=1\]\newpage\newpage Proof complete. count as 1 visible step
  const consecBreakSrc = '\\[x=1\\]\\newpage\\newpage Proof complete.';
  const invConsecP6 = refineInverseSyncTarget(
    singleProofPage(6),
    85,
    77,
    consecBreakSrc,
    1,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(consecBreakSrc.slice(invConsecP6.fromCol, invConsecP6.toCol), 'Proof');
  assert.equal(invConsecP6.matchQuality, 'exact');

  // #2: Unrelated matching word in opposite column does not veto genuine page-2 left-column prose
  const twoColPage2Src = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  const twoColPage2OppositeUnrelated = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      {
        str: 'Proof complete.',
        left: 72,
        top: 72,
        width: 70,
        height: 10,
        baselineY: 80,
        hasEOL: false,
      },
      {
        str: 'Proof of another claim.',
        left: 320,
        top: 72,
        width: 110,
        height: 10,
        baselineY: 80,
        hasEOL: true,
      },
    ],
  };
  for (const extraOpts of [
    {
      syncTexLineRects: [{ left: 70, top: 71, width: 74, height: 12 }],
      syncTexLinePages: [1, 2],
      getSyncTexLinePages: () => [1, 2],
    },
    { syncTexLineRects: [{ left: 70, top: 71, width: 74, height: 12 }] },
    {},
  ]) {
    const invTwoColP2 = refineInverseSyncTarget(
      twoColPage2OppositeUnrelated,
      85,
      77,
      twoColPage2Src,
      3,
      extraOpts,
    );
    assert.equal(invTwoColP2.line, 3);
    assert.equal(
      twoColPage2Src.split('\n')[2].slice(invTwoColP2.fromCol, invTwoColP2.toCol),
      'Proof',
    );
    assert.equal(invTwoColP2.matchQuality, 'exact');
  }

  // Non-opaque page 2 left col even when opposite column literally has "Proof complete." stays 'exact'
  const twoColPage2OppositeIdentical = {
    pageNum: 2,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
      { str: 'Proof complete.', left: 320, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  };
  const invTwoColNonOpaqueOppSame = refineInverseSyncTarget(
    twoColPage2OppositeIdentical,
    85,
    77,
    twoColPage2Src,
    3,
  );
  assert.equal(invTwoColNonOpaqueOppSame.line, 3);
  assert.equal(invTwoColNonOpaqueOppSame.matchQuality, 'exact');

  // Control: opaque display on page 5 left column + genuine "Proof complete." in right column -> left click falls back, right click resolves context
  const twoColOpaquePage5Src = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  const twoColPage5BothCols = {
    ...twoColPage2OppositeIdentical,
    pageNum: 5,
  };
  const invTwoColOpaqueLeft = refineInverseSyncTarget(
    twoColPage5BothCols,
    85,
    77,
    twoColOpaquePage5Src,
    3,
    { syncTexLinePages: [5], getSyncTexLinePages: () => [5] },
  );
  assert.equal(invTwoColOpaqueLeft.matchQuality, 'fallback');

  const invTwoColOpaqueRight = refineInverseSyncTarget(
    twoColPage5BothCols,
    330,
    77,
    twoColOpaquePage5Src,
    3,
    { syncTexLinePages: [5], getSyncTexLinePages: () => [5] },
  );
  assert.equal(invTwoColOpaqueRight.line, 3);
  assert.equal(invTwoColOpaqueRight.matchedWord, true);
  assert.equal(invTwoColOpaqueRight.matchQuality, 'context');

  // #3: Literal true/false numeric conditionals & uncertain conditionals with compiled-page evidence
  const litTrueOpaqueSrc = '\\[\\opaqueMacro\\]\\ifnum1=1\\newpage\\fi Proof complete.';
  assert.equal(
    refineInverseSyncTarget(
      singleProofPage(1),
      85,
      77,
      litTrueOpaqueSrc,
      1,
      { syncTexLinePages: [1, 2], getSyncTexLinePages: () => [1, 2] },
    ).matchQuality,
    'fallback',
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(1), 85, 77, litTrueOpaqueSrc, 1).matchQuality,
    'fallback',
  );
  assert.equal(
    refineInverseSyncTarget(
      singleProofPage(5),
      85,
      77,
      litTrueOpaqueSrc,
      1,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );
  const invLitTrueP6 = refineInverseSyncTarget(
    singleProofPage(6),
    85,
    77,
    litTrueOpaqueSrc,
    1,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invLitTrueP6.matchedWord, true);
  assert.equal(invLitTrueP6.matchQuality, 'context');

  // Literal false \ifnum1=2\newpage\fi does not suppress genuine page-1 prose
  const litFalseSrc = '\\[x=1\\]\\ifnum1=2\\newpage\\fi Proof complete.';
  const invLitFalseP1 = refineInverseSyncTarget(
    {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    litFalseSrc,
    1,
  );
  assert.equal(invLitFalseP1.line, 1);
  assert.equal(litFalseSrc.slice(invLitFalseP1.fromCol, invLitFalseP1.toCol), 'Proof');
  assert.equal(invLitFalseP1.matchQuality, 'exact');

  // Non-literal uncertain conditional \ifnum\count0=1\newpage\fi uses compiled-page evidence when present, and does not falsely suppress without split
  const dynNumCondOpaqueSrc = '\\[\\opaqueMacro\\]\\ifnum\\count0=1\\newpage\\fi Proof complete.';
  assert.equal(
    refineInverseSyncTarget(
      singleProofPage(5),
      85,
      77,
      dynNumCondOpaqueSrc,
      1,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );
  const invDynP6 = refineInverseSyncTarget(
    singleProofPage(6),
    85,
    77,
    dynNumCondOpaqueSrc,
    1,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invDynP6.matchedWord, true);
  assert.equal(invDynP6.matchQuality, 'context');

  const dynNumCondNonOpaqueSrc = '\\[x=1\\]\\ifnum\\count0=1\\newpage\\fi Proof complete.';
  const invDynNoSplit = refineInverseSyncTarget(
    singleProofPage(1),
    85,
    77,
    dynNumCondNonOpaqueSrc,
    1,
    { syncTexLinePages: [1], getSyncTexLinePages: () => [1] },
  );
  assert.equal(dynNumCondNonOpaqueSrc.slice(invDynNoSplit.fromCol, invDynNoSplit.toCol), 'Proof');
  assert.equal(invDynNoSplit.matchQuality, 'exact');

  // #4: Multiline \pagebreak optional [n] penalty parsing
  for (const [label, pbLines, proofLine] of [
    ['newline-opt', ['\\[x=1\\]\\pagebreak', '[2] Proof complete.'], 2],
    ['pct-newline-opt', ['\\[x=1\\]\\pagebreak%', '[2] Proof complete.'], 2],
    ['comment-line-opt', ['\\[x=1\\]\\pagebreak', '% comment', '[2] Proof complete.'], 3],
    ['multiline-opt-body', ['\\[x=1\\]\\pagebreak', '[ 2', '] Proof complete.'], 3],
  ]) {
    const src = pbLines.join('\n');
    const invWeakMulti = refineInverseSyncTarget(
      {
        pageNum: 1,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      107,
      src,
      1,
    );
    assert.equal(invWeakMulti.line, proofLine, label);
    assert.equal(pbLines[proofLine - 1].slice(invWeakMulti.fromCol, invWeakMulti.toCol), 'Proof', label);
    assert.equal(invWeakMulti.matchQuality, 'exact', label);
  }

  for (const [label, pbForcedSrc] of [
    ['forced-4-multiline', '\\[\\opaqueMacro\\]\\pagebreak\n[4] Proof complete.'],
    ['blank-line-breaks-opt', '\\[\\opaqueMacro\\]\\pagebreak\n\n[2] Proof complete.'],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(1), 85, 77, pbForcedSrc, 1).matchQuality,
      'fallback',
      label,
    );
  }
});

test('synctex-text: Round-29 review fixes (#1, #2, #3, #4, #5)', () => {
  const singleProofPage = (pageNum) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  });

  // #1 (M1): Two-column right-column centering bounds preserve genuine flush-left right-column prose
  const twoColRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, xPos, extraSpans] of [
    ['right-col-x342', 342, []],
    ['right-col-x365', 365, []],
    [
      'right-col-x375-with-peer',
      375,
      [{ str: 'Another longer right column line.', left: 375, top: 92, width: 150, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'right-col-x375-with-narrower-peer',
      375,
      [{ str: 'End.', left: 375, top: 92, width: 35, height: 10, baselineY: 100, hasEOL: true }],
    ],
  ]) {
    const invRight = refineInverseSyncTarget(
      {
        pageNum: 2,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: xPos, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ...extraSpans,
        ],
      },
      xPos + 12,
      77,
      twoColRightSrc,
      3,
    );
    assert.equal(invRight.line, 3, label);
    assert.equal(
      twoColRightSrc.split('\n')[2].slice(invRight.fromCol, invRight.toCol),
      'Proof',
      label,
    );
    assert.equal(invRight.matchQuality, 'exact', label);
  }

  // Controls for #1: centered opaque display in right or left col still falls back; left-col x=72 stays exact
  const twoColOpaqueRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 1,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
        ],
      },
      405,
      77,
      twoColOpaqueRightSrc,
      3,
    ).matchQuality,
    'fallback',
  );
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 1,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Proof complete.', left: 120, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Right col note.', left: 342, top: 72, width: 68, height: 10, baselineY: 80, hasEOL: true },
        ],
      },
      130,
      77,
      twoColOpaqueRightSrc,
      3,
    ).matchQuality,
    'fallback',
  );
  const invLeftFlushP2 = refineInverseSyncTarget(
    {
      pageNum: 2,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
        { str: 'Right col note.', left: 342, top: 72, width: 68, height: 10, baselineY: 80, hasEOL: true },
      ],
    },
    85,
    77,
    twoColRightSrc,
    3,
  );
  assert.equal(invLeftFlushP2.line, 3);
  assert.equal(invLeftFlushP2.matchQuality, 'exact');

  // #2 (M2): Inactive or uncertain text between consecutive breaks does not inflate certainStrictSteps
  for (const [label, hiddenBetweenSrc] of [
    ['iffalse', '\\[x=1\\]\\newpage\\iffalse Hidden text.\\fi\\newpage Proof complete.'],
    ['ifnum-false', '\\[x=1\\]\\newpage\\ifnum1=2 Hidden text.\\fi\\newpage Proof complete.'],
    ['ifnum-unknown', '\\[x=1\\]\\newpage\\ifnum\\flag=1 Hidden text.\\fi\\newpage Proof complete.'],
    ['def-macro', '\\[x=1\\]\\newpage\\def\\foo{Hidden text.}\\newpage Proof complete.'],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        singleProofPage(5),
        85,
        77,
        hiddenBetweenSrc,
        1,
        { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
      ).matchQuality,
      'fallback',
      `${label}-p5`,
    );
    const invP6 = refineInverseSyncTarget(
      singleProofPage(6),
      85,
      77,
      hiddenBetweenSrc,
      1,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    );
    assert.equal(invP6.line, 1, `${label}-p6`);
    assert.equal(
      hiddenBetweenSrc.slice(invP6.fromCol, invP6.toCol),
      'Proof',
      `${label}-p6-word`,
    );
    assert.equal(invP6.matchQuality, 'exact', `${label}-p6-exact`);
  }

  // Control for #2: \iftrue Visible text.\fi between consecutive breaks DOES count as a page step
  const visibleBetweenSrc = '\\[x=1\\]\\newpage\\iftrue Visible text.\\fi\\newpage Proof complete.';
  assert.equal(
    refineInverseSyncTarget(
      singleProofPage(6),
      85,
      77,
      visibleBetweenSrc,
      1,
      { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
    ).matchQuality,
    'fallback',
  );
  const invVisP7 = refineInverseSyncTarget(
    singleProofPage(7),
    85,
    77,
    visibleBetweenSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(visibleBetweenSrc.slice(invVisP7.fromCol, invVisP7.toCol), 'Proof');
  assert.equal(invVisP7.matchQuality, 'exact');

  // #3 (M3): Far-side breaks explain later/earlier compiled pages on lines with uncertain conditionals
  const uncertBeforeTailSrc = '\\[x=1\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\newpage Tail text.';
  const invUncertP5 = refineInverseSyncTarget(
    singleProofPage(5),
    85,
    77,
    uncertBeforeTailSrc,
    1,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(uncertBeforeTailSrc.slice(invUncertP5.fromCol, invUncertP5.toCol), 'Proof');
  assert.equal(invUncertP5.matchQuality, 'exact');
  assert.equal(
    refineInverseSyncTarget(
      singleProofPage(6),
      85,
      77,
      uncertBeforeTailSrc,
      1,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );

  // When flag=1 gives [5, 6, 7], uncertain break DID execute -> p5 fallback, p6 exact, p7 fallback
  assert.equal(
    refineInverseSyncTarget(
      singleProofPage(5),
      85,
      77,
      uncertBeforeTailSrc,
      1,
      { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
    ).matchQuality,
    'fallback',
  );
  const invUncertFlag1P6 = refineInverseSyncTarget(
    singleProofPage(6),
    85,
    77,
    uncertBeforeTailSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(uncertBeforeTailSrc.slice(invUncertFlag1P6.fromCol, invUncertFlag1P6.toCol), 'Proof');
  assert.equal(invUncertFlag1P6.matchQuality, 'exact');
  assert.equal(
    refineInverseSyncTarget(
      singleProofPage(7),
      85,
      77,
      uncertBeforeTailSrc,
      1,
      { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
    ).matchQuality,
    'fallback',
  );

  // Uncertain far break also prevents false rejection on [5, 6]
  const uncertBothSidesSrc =
    '\\[x=1\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\other=1\\newpage\\fi Tail text.';
  const invUncertBothP5 = refineInverseSyncTarget(
    singleProofPage(5),
    85,
    77,
    uncertBothSidesSrc,
    1,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(uncertBothSidesSrc.slice(invUncertBothP5.fromCol, invUncertBothP5.toCol), 'Proof');
  assert.equal(invUncertBothP5.matchQuality, 'exact');

  // Symmetric pre-break with uncertain break before display
  const uncertPreBreakSrc = 'Lead text.\\newpage Proof complete.\\ifnum\\flag=1\\newpage\\fi \\[x=1\\]';
  const invUncertPreP6 = refineInverseSyncTarget(
    singleProofPage(6),
    85,
    77,
    uncertPreBreakSrc,
    1,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(uncertPreBreakSrc.slice(invUncertPreP6.fromCol, invUncertPreP6.toCol), 'Proof');
  assert.equal(invUncertPreP6.matchQuality, 'exact');
  assert.equal(
    refineInverseSyncTarget(
      singleProofPage(5),
      85,
      77,
      uncertPreBreakSrc,
      1,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );

  // #4 (M4): Allowlist numeric terminator leaves \ifnum1=1\more\relax unknown so \more=2 does not suppress same-page prose
  const macroDigitTermSrc = '\\def\\more{2}\n\\[x=1\\]\\ifnum1=1\\more\\relax\\newpage\\fi Proof complete.';
  const invMacroTermP1 = refineInverseSyncTarget(
    {
      pageNum: 1,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    macroDigitTermSrc,
    2,
    { syncTexLinePages: [1], getSyncTexLinePages: () => [1] },
  );
  assert.equal(invMacroTermP1.line, 2);
  assert.equal(
    macroDigitTermSrc.split('\n')[1].slice(invMacroTermP1.fromCol, invMacroTermP1.toCol),
    'Proof',
  );
  assert.equal(invMacroTermP1.matchQuality, 'exact');

  // Controls for #4: safe literal terminators (\newpage, space before \more, \relax before \more) stay certain
  for (const [label, safeSrc] of [
    ['direct-newpage', '\\[\\opaqueMacro\\]\\ifnum1=1\\newpage\\fi Proof complete.'],
    ['space-before-macro', '\\[\\opaqueMacro\\]\\ifnum1=1 \\more\\newpage\\fi Proof complete.'],
    ['relax-before-macro', '\\[\\opaqueMacro\\]\\ifnum1=1\\relax\\more\\newpage\\fi Proof complete.'],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        singleProofPage(5),
        85,
        77,
        safeSrc,
        1,
        { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
      ).matchQuality,
      'fallback',
      label,
    );
  }

  // #5 (L5): Signed/radix \pagebreak[...] penalty parsing + uncertain expression fallback
  for (const [label, optText] of [
    ['plus-4', '+4'],
    ['plus-space-4', '+ 4'],
    ['double-minus-4', '--4'],
    ['neg-1', '-1'],
    ['octal-4', "'4"],
    ['hex-4', '"4'],
    ['multiline-plus-4', '\n+4'],
    ['pct-plus-4', '+%\n4'],
  ]) {
    const src = `\\[\\opaqueMacro\\]\\pagebreak[${optText}] Proof complete.`;
    assert.equal(
      refineInverseSyncTarget(singleProofPage(1), 85, 77, src, 1).matchQuality,
      'fallback',
      label,
    );
  }

  for (const [label, optText] of [
    ['plus-2', '+2'],
    ['plus-3', '+3'],
    ['neg-0', '-0'],
    ['octal-3', "'3"],
  ]) {
    const src = `\\[x=1\\]\\pagebreak[${optText}] Proof complete.`;
    const invWeakSigned = refineInverseSyncTarget(
      {
        pageNum: 1,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      107,
      src,
      1,
    );
    assert.equal(invWeakSigned.line, 1, label);
    assert.equal(src.slice(invWeakSigned.fromCol, invWeakSigned.toCol), 'Proof', label);
    assert.equal(invWeakSigned.matchQuality, 'exact', label);
  }

  // Non-literal \pagebreak[\myPen] falls back with [5, 6] on page 5, context on page 6; non-split [1] stays exact
  const dynPenOpaqueSrc = '\\[\\opaqueMacro\\]\\pagebreak[\\myPen] Proof complete.';
  assert.equal(
    refineInverseSyncTarget(
      singleProofPage(5),
      85,
      77,
      dynPenOpaqueSrc,
      1,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );
  const invDynPenP6 = refineInverseSyncTarget(
    singleProofPage(6),
    85,
    77,
    dynPenOpaqueSrc,
    1,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invDynPenP6.matchedWord, true);
  assert.equal(invDynPenP6.matchQuality, 'context');

  for (const [label, nonSplitSrc] of [
    ['macro-pen-no-split', '\\[x=1\\]\\pagebreak[\\myPen] Proof complete.'],
    ['space-split-1-2', '\\[x=1\\]\\pagebreak[1\n2] Proof complete.'],
    ['lowercase-hex-a-uncertain', '\\[x=1\\]\\pagebreak["a] Proof complete.'],
  ]) {
    const proofLine = nonSplitSrc.split('\n').length;
    const invNonSplit = refineInverseSyncTarget(
      {
        pageNum: 1,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      107,
      nonSplitSrc,
      1,
      { syncTexLinePages: [1], getSyncTexLinePages: () => [1] },
    );
    assert.equal(invNonSplit.line, proofLine, label);
    assert.equal(
      nonSplitSrc.split('\n')[proofLine - 1].slice(invNonSplit.fromCol, invNonSplit.toCol),
      'Proof',
      label,
    );
    assert.equal(invNonSplit.matchQuality, 'exact', label);
  }
});

test('synctex-text: Round-30 review fixes (#1, #2, #3, #4)', () => {
  const singleProofPage = (pageNum) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  });

  // #1 (M1): Same-width non-math flush-left peer in right column preserves 'exact', while math peers do not unmask centering
  const twoColRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  const invRightSameWidthPeer = refineInverseSyncTarget(
    {
      pageNum: 2,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
        { str: 'Proof complete.', left: 375, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Other heading..', left: 375, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true },
      ],
    },
    385,
    77,
    twoColRightSrc,
    3,
  );
  assert.equal(invRightSameWidthPeer.line, 3);
  assert.equal(
    twoColRightSrc.split('\n')[2].slice(invRightSameWidthPeer.fromCol, invRightSameWidthPeer.toCol),
    'Proof',
  );
  assert.equal(invRightSameWidthPeer.matchQuality, 'exact');

  const twoColOpaqueRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, extraPeerSpans] of [
    ['centered-alone', []],
    [
      'centered-with-math-peer',
      [{ str: 'x = 1', left: 395, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'centered-with-cmmi-peer',
      [
        {
          str: 'foo bar',
          left: 395,
          top: 92,
          width: 70,
          height: 10,
          baselineY: 100,
          fontName: 'cmmi10',
          hasEOL: true,
        },
      ],
    ],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        {
          pageNum: 1,
          viewportWidth: 600,
          viewportHeight: 800,
          spans: [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
            ...extraPeerSpans,
          ],
        },
        405,
        77,
        twoColOpaqueRightSrc,
        3,
      ).matchQuality,
      'fallback',
      label,
    );
  }

  // Stacked centered opaque lines with left-margin body prose (and without body prose) must not act as flush-left peers
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 1,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Body intro text.', left: 72, top: 72, width: 85, height: 10, baselineY: 80, hasEOL: true },
          { str: 'a = b', left: 280, top: 92, width: 30, height: 10, baselineY: 100, hasEOL: true },
          { str: 'Proof complete.', left: 265, top: 112, width: 70, height: 10, baselineY: 120, hasEOL: true },
          { str: 'Second display..', left: 265, top: 132, width: 70, height: 10, baselineY: 140, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 152, width: 70, height: 10, baselineY: 160, hasEOL: true },
        ],
      },
      275,
      117,
      'Body intro text.\n\\[\\opaqueMacro\\] Proof complete.',
      2,
    ).matchQuality,
    'fallback',
    'single-col-stacked-centered-opaque',
  );
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Proof complete.', left: 265, top: 112, width: 70, height: 10, baselineY: 120, hasEOL: true },
          { str: 'Second display..', left: 265, top: 132, width: 70, height: 10, baselineY: 140, hasEOL: true },
        ],
      },
      275,
      117,
      '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.',
      1,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
    'single-col-stacked-centered-only-uncertain-break',
  );

  // #2 (M2): Complete non-rendering assignments between consecutive breaks do not count as a visible page step
  for (const [label, assignBetweenSrc] of [
    ['setlength-braced', '\\[x=1\\]\\newpage\\setlength{\\parindent}{2pt}\\newpage Proof complete.'],
    ['setlength-unbraced', '\\[x=1\\]\\newpage\\setlength\\parindent{2pt}\\newpage Proof complete.'],
    ['count255', '\\[x=1\\]\\newpage\\count255=1\\newpage Proof complete.'],
    ['dimen0', '\\[x=1\\]\\newpage\\dimen0=10pt\\newpage Proof complete.'],
    ['parindent-eq', '\\[x=1\\]\\newpage\\parindent=2pt\\newpage Proof complete.'],
    ['parindent-neg-ref', '\\[x=1\\]\\newpage\\parindent=-\\parskip\\newpage Proof complete.'],
    ['parindent-dimen0', '\\[x=1\\]\\newpage\\parindent=\\dimen0\\newpage Proof complete.'],
    ['parindent-factor-textwidth', '\\[x=1\\]\\newpage\\parindent=0.5\\textwidth\\newpage Proof complete.'],
    ['setcounter', '\\[x=1\\]\\newpage\\setcounter{secnumdepth}{2}\\newpage Proof complete.'],
    ['toks0', '\\[x=1\\]\\newpage\\toks0={Hidden text.}\\newpage Proof complete.'],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        singleProofPage(5),
        85,
        77,
        assignBetweenSrc,
        1,
        { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
      ).matchQuality,
      'fallback',
      `${label}-p5`,
    );
    const invAssignP6 = refineInverseSyncTarget(
      singleProofPage(6),
      85,
      77,
      assignBetweenSrc,
      1,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    );
    assert.equal(invAssignP6.line, 1, `${label}-p6`);
    assert.equal(
      assignBetweenSrc.slice(invAssignP6.fromCol, invAssignP6.toCol),
      'Proof',
      `${label}-p6-word`,
    );
    assert.equal(invAssignP6.matchQuality, 'exact', `${label}-p6-exact`);
  }

  for (const [label, visibleAfterAssignSrc] of [
    [
      'setlength-then-visible',
      '\\[x=1\\]\\newpage\\setlength{\\parindent}{2pt} Visible.\\newpage Proof complete.',
    ],
    ['char65', '\\[x=1\\]\\newpage\\char65\\newpage Proof complete.'],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        singleProofPage(6),
        85,
        77,
        visibleAfterAssignSrc,
        1,
        { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
      ).matchQuality,
      'fallback',
      `${label}-p6`,
    );
    const invVis7 = refineInverseSyncTarget(
      singleProofPage(7),
      85,
      77,
      visibleAfterAssignSrc,
      1,
      { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
    );
    assert.equal(
      visibleAfterAssignSrc.slice(invVis7.fromCol, invVis7.toCol),
      'Proof',
      `${label}-p7-word`,
    );
    assert.equal(invVis7.matchQuality, 'exact', `${label}-p7-exact`);
  }

  // #3 (M3): Uncertain earlier break + uncertain later break resolves via click/segment evidence
  const uncertBothOpaqueSrc =
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.';
  assert.equal(
    refineInverseSyncTarget(
      singleProofPage(5),
      85,
      77,
      uncertBothOpaqueSrc,
      1,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Proof complete.', left: 265, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
        ],
      },
      275,
      77,
      uncertBothOpaqueSrc,
      1,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );
  const invUncertBothP6 = refineInverseSyncTarget(
    singleProofPage(6),
    85,
    77,
    uncertBothOpaqueSrc,
    1,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invUncertBothP6.matchedWord, true);
  assert.equal(invUncertBothP6.matchQuality, 'context');

  const invUncertBothP5WithFormula = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'a = b', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    uncertBothOpaqueSrc,
    1,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invUncertBothP5WithFormula.matchedWord, true);
  assert.equal(invUncertBothP5WithFormula.matchQuality, 'context');

  const nonOpaqueUncertBothSrc =
    '\\[x=1\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\other=1\\newpage\\fi Tail text.';
  const invNonOpaqueUncertP5 = refineInverseSyncTarget(
    singleProofPage(5),
    85,
    77,
    nonOpaqueUncertBothSrc,
    1,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(nonOpaqueUncertBothSrc.slice(invNonOpaqueUncertP5.fromCol, invNonOpaqueUncertP5.toCol), 'Proof');
  assert.equal(invNonOpaqueUncertP5.matchQuality, 'exact');

  const uncertBothPreOpaqueSrc =
    'Tail text.\\ifnum\\flag=0\\newpage\\fi Proof complete.\\ifnum\\flag=1\\newpage\\fi \\[\\opaqueMacro\\]';
  assert.equal(
    refineInverseSyncTarget(
      singleProofPage(6),
      85,
      77,
      uncertBothPreOpaqueSrc,
      1,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );
  const invUncertPreP5 = refineInverseSyncTarget(
    singleProofPage(5),
    85,
    77,
    uncertBothPreOpaqueSrc,
    1,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invUncertPreP5.matchedWord, true);
  assert.equal(invUncertPreP5.matchQuality, 'context');

  // #4 (M4): Two-column break accounting distinguishes \newpage column advances from \clearpage full-page advances
  const twoColNewpageTailSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.\\newpage End note.',
    '\\end{document}',
  ].join('\n');
  for (const xPos of [342, 365]) {
    assert.equal(
      refineInverseSyncTarget(
        {
          pageNum: 5,
          viewportWidth: 600,
          viewportHeight: 800,
          spans: [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: xPos, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ],
        },
        xPos + 12,
        77,
        twoColNewpageTailSrc,
        3,
        { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
      ).matchQuality,
      'fallback',
      `twoCol-newpage-right-x${xPos}`,
    );
  }

  const twoColClearpageTailSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.\\clearpage End note.',
    '\\end{document}',
  ].join('\n');
  const twoColP5RightPage = {
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
      { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  };
  const invClearTailP56 = refineInverseSyncTarget(
    twoColP5RightPage,
    354,
    77,
    twoColClearpageTailSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invClearTailP56.matchedWord, true);
  assert.equal(invClearTailP56.matchQuality, 'context');
  assert.equal(
    refineInverseSyncTarget(
      twoColP5RightPage,
      354,
      77,
      twoColClearpageTailSrc,
      3,
      { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
    ).matchQuality,
    'fallback',
  );

  // Symmetric pre-break two-column controls
  const twoColPreNewpageSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    'End note.\\newpage Proof complete.\\newpage \\[\\opaqueMacro\\]',
    '\\end{document}',
  ].join('\n');
  const twoColP6LeftPage = {
    pageNum: 6,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
      { str: 'Right col note.', left: 342, top: 72, width: 68, height: 10, baselineY: 80, hasEOL: true },
    ],
  };
  assert.equal(
    refineInverseSyncTarget(
      twoColP6LeftPage,
      85,
      77,
      twoColPreNewpageSrc,
      3,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );

  const twoColPreClearpageSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    'End note.\\clearpage Proof complete.\\newpage \\[\\opaqueMacro\\]',
    '\\end{document}',
  ].join('\n');
  const invPreClearP56 = refineInverseSyncTarget(
    twoColP6LeftPage,
    85,
    77,
    twoColPreClearpageSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invPreClearP56.matchedWord, true);
  assert.equal(invPreClearP56.matchQuality, 'context');
  assert.equal(
    refineInverseSyncTarget(
      twoColP6LeftPage,
      85,
      77,
      twoColPreClearpageSrc,
      3,
      { syncTexLinePages: [4, 5, 6], getSyncTexLinePages: () => [4, 5, 6] },
    ).matchQuality,
    'fallback',
  );

  // Non-opaque two-column positive controls stay 'exact'
  const twoColNonOpaqueRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.\\newpage End note.',
    '\\end{document}',
  ].join('\n');
  const invNonOpaqueTwoColRight = refineInverseSyncTarget(
    twoColP5RightPage,
    354,
    77,
    twoColNonOpaqueRightSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(
    twoColNonOpaqueRightSrc.split('\n')[2].slice(invNonOpaqueTwoColRight.fromCol, invNonOpaqueTwoColRight.toCol),
    'Proof',
  );
  assert.equal(invNonOpaqueTwoColRight.matchQuality, 'exact');

  const twoColNonOpaqueLeftSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    'End note.\\newpage Proof complete.\\newpage \\[x=1\\]',
    '\\end{document}',
  ].join('\n');
  const invNonOpaqueTwoColLeft = refineInverseSyncTarget(
    twoColP6LeftPage,
    85,
    77,
    twoColNonOpaqueLeftSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(
    twoColNonOpaqueLeftSrc.split('\n')[2].slice(invNonOpaqueTwoColLeft.fromCol, invNonOpaqueTwoColLeft.toCol),
    'Proof',
  );
  assert.equal(invNonOpaqueTwoColLeft.matchQuality, 'exact');

  // Double-\newpage forces Proof complete. onto page >= 6 even when syncTexLineRects cover both columns
  const twoColDoubleNewpageSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof hint.\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      twoColP5RightPage,
      354,
      77,
      twoColDoubleNewpageSrc,
      3,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [
          { left: 70, top: 71, width: 70, height: 12 },
          { left: 340, top: 71, width: 74, height: 12 },
        ],
      },
    ).matchQuality,
    'fallback',
  );
});

test('synctex-text: Round-31 review fixes (#1, #2, #3, #4, #5)', () => {
  const twoColPage = (pageNum, colSide) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans:
      colSide === 'right'
        ? [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ]
        : [
            { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Right col note.', left: 342, top: 72, width: 68, height: 10, baselineY: 80, hasEOL: true },
          ],
  });
  const clickX = (colSide) => (colSide === 'right' ? 354 : 85);

  // #1 (M1): Repeated phrase after two-column \newpage filters column-ineligible occurrence BEFORE ranking
  const twoColRepeatPostSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  const firstProofPostStart = twoColRepeatPostSrc.split('\n')[2].indexOf('Proof');
  const secondProofPostStart = twoColRepeatPostSrc.split('\n')[2].lastIndexOf('Proof');
  const invRepeatPostP6R = refineInverseSyncTarget(
    twoColPage(6, 'right'),
    clickX('right'),
    77,
    twoColRepeatPostSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invRepeatPostP6R.fromCol, secondProofPostStart);
  assert.equal(invRepeatPostP6R.matchQuality, 'exact');

  const invRepeatPostP5R = refineInverseSyncTarget(
    twoColPage(5, 'right'),
    clickX('right'),
    77,
    twoColRepeatPostSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invRepeatPostP5R.fromCol, firstProofPostStart);
  assert.equal(invRepeatPostP5R.matchQuality, 'exact');

  const twoColRepeatPreSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    'Proof complete.\\newpage Proof complete.\\newpage \\[x=1\\]',
    '\\end{document}',
  ].join('\n');
  const firstProofPreStart = twoColRepeatPreSrc.split('\n')[2].indexOf('Proof');
  const secondProofPreStart = twoColRepeatPreSrc.split('\n')[2].lastIndexOf('Proof');
  const invRepeatPreP5L = refineInverseSyncTarget(
    twoColPage(5, 'left'),
    clickX('left'),
    77,
    twoColRepeatPreSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invRepeatPreP5L.fromCol, firstProofPreStart);
  assert.equal(invRepeatPreP5L.matchQuality, 'exact');

  const invRepeatPreP6L = refineInverseSyncTarget(
    twoColPage(6, 'left'),
    clickX('left'),
    77,
    twoColRepeatPreSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invRepeatPreP6L.fromCol, secondProofPreStart);
  assert.equal(invRepeatPreP6L.matchQuality, 'exact');

  // #2 (M2): Mixed \clearpage + \newpage break sequences apply two-column solver with \clearpage resetting column
  const twoColMixedPostSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\clearpage Proof complete.\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  const firstMixedPostStart = twoColMixedPostSrc.split('\n')[2].indexOf('Proof');
  const secondMixedPostStart = twoColMixedPostSrc.split('\n')[2].lastIndexOf('Proof');
  const invMixedPostP6L = refineInverseSyncTarget(
    twoColPage(6, 'left'),
    clickX('left'),
    77,
    twoColMixedPostSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invMixedPostP6L.fromCol, firstMixedPostStart);
  assert.equal(invMixedPostP6L.matchQuality, 'exact');

  const invMixedPostP6R = refineInverseSyncTarget(
    twoColPage(6, 'right'),
    clickX('right'),
    77,
    twoColMixedPostSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invMixedPostP6R.fromCol, secondMixedPostStart);
  assert.equal(invMixedPostP6R.matchQuality, 'exact');

  for (const colSide of ['left', 'right']) {
    assert.equal(
      refineInverseSyncTarget(
        twoColPage(5, colSide),
        clickX(colSide),
        77,
        twoColMixedPostSrc,
        3,
        { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
      ).matchQuality,
      'fallback',
      `mixed-post-p5-${colSide}`,
    );
  }

  const twoColMixedPreSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    'Proof complete.\\newpage Proof complete.\\clearpage \\[x=1\\]',
    '\\end{document}',
  ].join('\n');
  const firstMixedPreStart = twoColMixedPreSrc.split('\n')[2].indexOf('Proof');
  const secondMixedPreStart = twoColMixedPreSrc.split('\n')[2].lastIndexOf('Proof');
  const invMixedPreP5L = refineInverseSyncTarget(
    twoColPage(5, 'left'),
    clickX('left'),
    77,
    twoColMixedPreSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invMixedPreP5L.fromCol, firstMixedPreStart);
  assert.equal(invMixedPreP5L.matchQuality, 'exact');

  const invMixedPreP5R = refineInverseSyncTarget(
    twoColPage(5, 'right'),
    clickX('right'),
    77,
    twoColMixedPreSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invMixedPreP5R.fromCol, secondMixedPreStart);
  assert.equal(invMixedPreP5R.matchQuality, 'exact');

  // #3 (M3): Flush-left prose with inline math in right column still anchors text margin, while pure math peers stay excluded
  const twoColRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, peerSpans] of [
    [
      'inline-single-span',
      [{ str: 'Assume n = 2.', left: 375, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'inline-split-cmmi10',
      [
        { str: 'Assume ', left: 375, top: 92, width: 35, height: 10, baselineY: 100, hasEOL: false },
        { str: 'n', left: 411, top: 92, width: 7, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 2.', left: 419, top: 92, width: 26, height: 10, baselineY: 100, hasEOL: true },
      ],
    ],
    [
      'inline-math-first-holds',
      [
        { str: 'n', left: 375, top: 92, width: 7, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 2', left: 383, top: 92, width: 20, height: 10, baselineY: 100, hasEOL: false },
        { str: ' holds.', left: 404, top: 92, width: 41, height: 10, baselineY: 100, hasEOL: true },
      ],
    ],
  ]) {
    const invInlinePeer = refineInverseSyncTarget(
      {
        pageNum: 2,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 375, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ...peerSpans,
        ],
      },
      385,
      77,
      twoColRightSrc,
      3,
    );
    assert.equal(invInlinePeer.line, 3, label);
    assert.equal(
      twoColRightSrc.split('\n')[2].slice(invInlinePeer.fromCol, invInlinePeer.toCol),
      'Proof',
      label,
    );
    assert.equal(invInlinePeer.matchQuality, 'exact', label);
  }

  const twoColOpaqueRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, mathPeerSpans] of [
    ['pure-math-x-eq-1', [{ str: 'x = 1', left: 395, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true }]],
    [
      'pure-cmmi10-foo-bar',
      [
        {
          str: 'foo bar',
          left: 395,
          top: 92,
          width: 70,
          height: 10,
          baselineY: 100,
          fontName: 'cmmi10',
          hasEOL: true,
        },
      ],
    ],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        {
          pageNum: 1,
          viewportWidth: 600,
          viewportHeight: 800,
          spans: [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
            ...mathPeerSpans,
          ],
        },
        405,
        77,
        twoColOpaqueRightSrc,
        3,
      ).matchQuality,
      'fallback',
      label,
    );
  }

  // #4 (M4): \dimexpr, \glueexpr, and \numexpr assignments between breaks produce zero visible output
  const singleProofPage = (pageNum) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  });
  for (const [label, exprSrc] of [
    ['parindent-dimexpr', '\\[x=1\\]\\newpage\\parindent=\\dimexpr1pt+2pt\\relax\\newpage Proof complete.'],
    [
      'parindent-dimexpr-textwidth',
      '\\[x=1\\]\\newpage\\parindent=\\dimexpr 0.5\\textwidth + 2pt\\relax\\newpage Proof complete.',
    ],
    ['dimen0-dimexpr-paren', '\\[x=1\\]\\newpage\\dimen0=\\dimexpr(1pt+2pt)*2\\relax\\newpage Proof complete.'],
    [
      'skip0-glueexpr',
      '\\[x=1\\]\\newpage\\skip0=\\glueexpr 1pt plus 2pt minus 1pt\\relax\\newpage Proof complete.',
    ],
    ['tolerance-numexpr', '\\[x=1\\]\\newpage\\tolerance=\\numexpr 100+200\\relax\\newpage Proof complete.'],
    ['dimexpr-no-relax', '\\[x=1\\]\\newpage\\parindent=\\dimexpr 1pt+2pt\\newpage Proof complete.'],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(5), 85, 77, exprSrc, 1, {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      }).matchQuality,
      'fallback',
      `${label}-p5`,
    );
    const invExprP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, exprSrc, 1, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    });
    assert.equal(exprSrc.slice(invExprP6.fromCol, invExprP6.toCol), 'Proof', `${label}-p6-word`);
    assert.equal(invExprP6.matchQuality, 'exact', `${label}-p6-exact`);
  }

  const dimexprVisibleAfterSrc =
    '\\[x=1\\]\\newpage\\parindent=\\dimexpr1pt+2pt\\relax Visible.\\newpage Proof complete.';
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, dimexprVisibleAfterSrc, 1, {
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'fallback',
  );
  const invDimexprVisP7 = refineInverseSyncTarget(
    singleProofPage(7),
    85,
    77,
    dimexprVisibleAfterSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(
    dimexprVisibleAfterSrc.slice(invDimexprVisP7.fromCol, invDimexprVisP7.toCol),
    'Proof',
  );
  assert.equal(invDimexprVisP7.matchQuality, 'exact');

  // #5 (M5): Unrelated x=1 display or inline-math prose does not forge same-page evidence for \opaqueMacro
  const twoLineUncertSrc = [
    '\\[x = 1\\]',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const p5WithXEq1 = {
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
    ],
  };
  assert.equal(
    refineInverseSyncTarget(p5WithXEq1, 85, 107, twoLineUncertSrc, 2, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
      syncTexLineRects: [{ left: 70, top: 100, width: 74, height: 14 }],
    }).matchQuality,
    'fallback',
  );
  assert.equal(
    refineInverseSyncTarget(p5WithXEq1, 85, 107, twoLineUncertSrc, 2, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
  );

  const p5WithXEq1AndAEqB = {
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 260, top: 42, width: 30, height: 10, baselineY: 50, hasEOL: true },
      { str: 'a = b', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
    ],
  };
  const invPosRects = refineInverseSyncTarget(p5WithXEq1AndAEqB, 85, 107, twoLineUncertSrc, 2, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
    syncTexLineRects: [
      { left: 258, top: 70, width: 34, height: 14 },
      { left: 70, top: 100, width: 74, height: 14 },
    ],
  });
  assert.equal(invPosRects.matchedWord, true);
  assert.equal(invPosRects.matchQuality, 'context');

  const invPosNoRects = refineInverseSyncTarget(p5WithXEq1AndAEqB, 85, 107, twoLineUncertSrc, 2, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
  });
  assert.equal(invPosNoRects.matchedWord, true);
  assert.equal(invPosNoRects.matchQuality, 'context');

  const oneLineUncertSrc =
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.';
  const invOneLinePartialRect = refineInverseSyncTarget(p5WithXEq1, 85, 107, oneLineUncertSrc, 1, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
    syncTexLineRects: [{ left: 70, top: 100, width: 74, height: 14 }],
  });
  assert.equal(invOneLinePartialRect.matchedWord, true);
  assert.equal(invOneLinePartialRect.matchQuality, 'context');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Consider x = 1.', left: 72, top: 72, width: 75, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      107,
      oneLineUncertSrc,
      1,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );
});

test('synctex-text: Round-32 review fixes (#1, #2, #3, #4, #5, #6)', () => {
  // #1 (M1): Single-pass display-block index keeps 5,000-line inverse lookup with 50 mapped displays fast
  const bigLines = [];
  const mappedDisplayLines = [];
  for (let i = 1; i <= 4990; i++) {
    if (i % 90 === 0 && mappedDisplayLines.length < 50) {
      bigLines.push(
        mappedDisplayLines.length === 0
          ? '\\[w = z\\]'
          : `\\[u_${mappedDisplayLines.length} = v_${mappedDisplayLines.length}\\]`,
      );
      mappedDisplayLines.push(i);
    } else if (i >= 4965) {
      bigLines.push(`\\[w_${i} = z_${i}\\]`);
    } else {
      bigLines.push(`Paragraph line ${i}.`);
    }
  }
  while (bigLines.length < 4999) {
    bigLines.push('Filler prose.');
  }
  const targetLine = bigLines.length + 1;
  bigLines.push(
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  );
  mappedDisplayLines.push(targetLine);
  const bigSrc = bigLines.join('\n');
  const p5PerfPage = {
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'w = z', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
    ],
  };
  const tPerf0 = performance.now();
  const invBigPerf = refineInverseSyncTarget(p5PerfPage, 85, 107, bigSrc, targetLine, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
    pageDisplayLines: mappedDisplayLines,
  });
  const elapsedMs = performance.now() - tPerf0;
  assert.equal(invBigPerf.matchQuality, 'fallback');
  assert.equal(elapsedMs < 250, true, `expected fast indexed lookup (<250ms), took ${elapsedMs.toFixed(1)}ms`);
  const invBigPerfNonMatch = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'a = b', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    bigSrc,
    targetLine,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
      pageDisplayLines: mappedDisplayLines,
    },
  );
  assert.equal(invBigPerfNonMatch.matchedWord, true);
  assert.equal(invBigPerfNonMatch.matchQuality, 'context');

  // #2 (M2): Partial SyncTeX rectangle (prose only) preserves corroborated same-page visual evidence
  const oneLineUncertSrc =
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.';
  const p5AEqB = {
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a = b', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
    ],
  };
  const invPartialRectCtx = refineInverseSyncTarget(p5AEqB, 85, 107, oneLineUncertSrc, 1, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
    syncTexLineRects: [{ left: 70, top: 100, width: 74, height: 14 }],
  });
  assert.equal(invPartialRectCtx.matchedWord, true);
  assert.equal(invPartialRectCtx.matchQuality, 'context');

  // #3 (M3): Unrelated multi-row gather* above opaque formula explains both rows and stays 'fallback'
  const gatherAboveOpaqueSrc = [
    '\\begin{gather*}',
    'x = 1 \\\\',
    'y = 2',
    '\\end{gather*}',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'x = 1', left: 260, top: 52, width: 30, height: 10, baselineY: 60, hasEOL: true },
          { str: 'y = 2', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      107,
      gatherAboveOpaqueSrc,
      5,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );
  const invGatherPlusExtraRow = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'x = 1', left: 260, top: 47, width: 30, height: 10, baselineY: 55, hasEOL: true },
        { str: 'y = 2', left: 260, top: 62, width: 30, height: 10, baselineY: 70, hasEOL: true },
        { str: 'a = b', left: 260, top: 80, width: 30, height: 10, baselineY: 88, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    gatherAboveOpaqueSrc,
    5,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invGatherPlusExtraRow.matchedWord, true);
  assert.equal(invGatherPlusExtraRow.matchQuality, 'context');

  // #4 (M4): Short prose connectors (e.g. "or", "and") in multi-equation lines still establish flush-left peers
  const twoColRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, peerSpans] of [
    [
      'connector-or-single-span',
      [{ str: 'n = 2 or m = 3.', left: 375, top: 92, width: 75, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'connector-or-split-cmmi10',
      [
        { str: 'n', left: 375, top: 92, width: 7, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 2 or ', left: 382, top: 92, width: 32, height: 10, baselineY: 100, hasEOL: false },
        { str: 'm', left: 414, top: 92, width: 9, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 3.', left: 423, top: 92, width: 22, height: 10, baselineY: 100, hasEOL: true },
      ],
    ],
    [
      'connector-and-split-cmmi10',
      [
        { str: 'x', left: 375, top: 92, width: 7, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 1 and ', left: 382, top: 92, width: 38, height: 10, baselineY: 100, hasEOL: false },
        { str: 'y', left: 420, top: 92, width: 7, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 2.', left: 427, top: 92, width: 22, height: 10, baselineY: 100, hasEOL: true },
      ],
    ],
  ]) {
    const invConnectorPeer = refineInverseSyncTarget(
      {
        pageNum: 2,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 375, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ...peerSpans,
        ],
      },
      385,
      77,
      twoColRightSrc,
      3,
    );
    assert.equal(invConnectorPeer.line, 3, label);
    assert.equal(
      twoColRightSrc.split('\n')[2].slice(invConnectorPeer.fromCol, invConnectorPeer.toCol),
      'Proof',
      label,
    );
    assert.equal(invConnectorPeer.matchQuality, 'exact', label);
  }

  const twoColOpaqueRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, pureMathSpans] of [
    ['neg-x-eq-1', [{ str: 'x = 1', left: 395, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-dx-eq-0', [{ str: 'dx = 0', left: 395, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true }]],
    [
      'neg-cmmi10-foo-bar',
      [
        {
          str: 'foo bar',
          left: 395,
          top: 92,
          width: 70,
          height: 10,
          baselineY: 100,
          fontName: 'cmmi10',
          hasEOL: true,
        },
      ],
    ],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        {
          pageNum: 1,
          viewportWidth: 600,
          viewportHeight: 800,
          spans: [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
            ...pureMathSpans,
          ],
        },
        405,
        77,
        twoColOpaqueRightSrc,
        3,
      ).matchQuality,
      'fallback',
      label,
    );
  }

  // #5 (M5): Octal, uppercase-hex, and backtick dimension operands inside \dimexpr and direct assignments emit zero visible tokens
  const singleProofPage = (pageNum) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  });
  for (const [label, radixDimenSrc] of [
    ['dimexpr-hex-pt', '\\[x=1\\]\\newpage\\parindent=\\dimexpr"10pt+2pt\\relax\\newpage Proof complete.'],
    ['dimexpr-hex-em', '\\[x=1\\]\\newpage\\parindent=\\dimexpr"10em+2pt\\relax\\newpage Proof complete.'],
    ['dimexpr-hex-cm-oct', '\\[x=1\\]\\newpage\\parindent=\\dimexpr"10cm+\'20pt\\relax\\newpage Proof complete.'],
    ['dimexpr-backtick-pt', '\\[x=1\\]\\newpage\\parindent=\\dimexpr`Apt+2pt\\relax\\newpage Proof complete.'],
    ['direct-hex-pt', '\\[x=1\\]\\newpage\\parindent="10pt\\newpage Proof complete.'],
    ['direct-oct-cm', '\\[x=1\\]\\newpage\\parindent=\'20cm\\newpage Proof complete.'],
    ['dimen0-hex-em', '\\[x=1\\]\\newpage\\dimen0="10em\\newpage Proof complete.'],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(5), 85, 77, radixDimenSrc, 1, {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      }).matchQuality,
      'fallback',
      `${label}-p5`,
    );
    const invRadixP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, radixDimenSrc, 1, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    });
    assert.equal(radixDimenSrc.slice(invRadixP6.fromCol, invRadixP6.toCol), 'Proof', `${label}-p6-word`);
    assert.equal(invRadixP6.matchQuality, 'exact', `${label}-p6-exact`);
  }

  // #6 (M6): \onecolumn and \twocolumn record forced 'page' breaks and preserve display column mode
  const onecolOpaqueSrc = '\\[\\opaqueMacro\\]\\onecolumn Proof complete.';
  assert.equal(
    refineInverseSyncTarget(singleProofPage(5), 85, 77, onecolOpaqueSrc, 1, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
  );
  const invOnecolOpaqueP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, onecolOpaqueSrc, 1, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
  });
  assert.equal(invOnecolOpaqueP6.matchedWord, true);
  assert.equal(invOnecolOpaqueP6.matchQuality, 'context');

  const twocolOpaqueSrc = '\\[\\opaqueMacro\\]\\twocolumn Proof complete.';
  assert.equal(
    refineInverseSyncTarget(singleProofPage(5), 85, 77, twocolOpaqueSrc, 1, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
  );
  const invTwocolOpaqueP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, twocolOpaqueSrc, 1, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
  });
  assert.equal(invTwocolOpaqueP6.matchedWord, true);
  assert.equal(invTwocolOpaqueP6.matchQuality, 'context');

  const docTwocolToOnecolSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\onecolumn Proof complete.',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(singleProofPage(5), 85, 77, docTwocolToOnecolSrc, 3, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
  );
  const invDocOnecolP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, docTwocolToOnecolSrc, 3, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
  });
  assert.equal(
    docTwocolToOnecolSrc.split('\n')[2].slice(invDocOnecolP6.fromCol, invDocOnecolP6.toCol),
    'Proof',
  );
  assert.equal(invDocOnecolP6.matchQuality, 'exact');

  const twoColBeforeLaterOnecolSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.\\onecolumn Later.',
    '\\end{document}',
  ].join('\n');
  const invTwoColPreservedP5R = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
        { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
      ],
    },
    354,
    77,
    twoColBeforeLaterOnecolSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(
    twoColBeforeLaterOnecolSrc.split('\n')[2].slice(
      invTwoColPreservedP5R.fromCol,
      invTwoColPreservedP5R.toCol,
    ),
    'Proof',
  );
  assert.equal(invTwoColPreservedP5R.matchQuality, 'exact');

  const oneColBeforeLaterTwocolSrc = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.\\twocolumn Later.',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(singleProofPage(5), 85, 77, oneColBeforeLaterTwocolSrc, 3, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
  );
  const invOneColLaterTwocolP6 = refineInverseSyncTarget(
    singleProofPage(6),
    85,
    77,
    oneColBeforeLaterTwocolSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(
    oneColBeforeLaterTwocolSrc
      .split('\n')[2]
      .slice(invOneColLaterTwocolP6.fromCol, invOneColLaterTwocolP6.toCol),
    'Proof',
  );
  assert.equal(invOneColLaterTwocolP6.matchQuality, 'exact');

  const twocolBeforeDisplaySrc = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\twocolumn\\[x=1\\]\\newpage Proof complete.\\newpage Later.',
    '\\end{document}',
  ].join('\n');
  const rightColOnlyP5 = {
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  };
  assert.equal(
    refineInverseSyncTarget(rightColOnlyP5, 354, 77, oneColBeforeLaterTwocolSrc, 3, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
  );
  const invTwocolBeforeDisplayP5R = refineInverseSyncTarget(
    rightColOnlyP5,
    354,
    77,
    twocolBeforeDisplaySrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(
    twocolBeforeDisplaySrc
      .split('\n')[2]
      .slice(invTwocolBeforeDisplayP5R.fromCol, invTwocolBeforeDisplayP5R.toCol),
    'Proof',
  );
  assert.equal(invTwocolBeforeDisplayP5R.matchQuality, 'exact');
});

test('synctex-text: Round-33 review fixes (#1, #2, #3, #4)', () => {
  const singleProofPage = (pageNum) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  });
  const twoColPage = (pageNum, colSide) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans:
      colSide === 'right'
        ? [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ]
        : [
            { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Right col note.', left: 342, top: 72, width: 68, height: 10, baselineY: 80, hasEOL: true },
          ],
  });
  const rightColOnlyP = (pageNum) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  });

  // #1 (M1): Per-break layout tracking updates break semantics across \onecolumn / \twocolumn
  const twocolToOnecolRepeatSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\onecolumn Proof complete.\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  const t2oLine3 = twocolToOnecolRepeatSrc.split('\n')[2];
  const t2oFirstProof = t2oLine3.indexOf('Proof');
  const t2oSecondProof = t2oLine3.lastIndexOf('Proof');
  assert.equal(
    refineInverseSyncTarget(singleProofPage(5), 85, 77, twocolToOnecolRepeatSrc, 3, {
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'fallback',
  );
  const invT2oP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, twocolToOnecolRepeatSrc, 3, {
    syncTexLinePages: [5, 6, 7],
    getSyncTexLinePages: () => [5, 6, 7],
  });
  assert.equal(invT2oP6.fromCol, t2oFirstProof);
  assert.equal(invT2oP6.matchQuality, 'exact');
  const invT2oP7 = refineInverseSyncTarget(singleProofPage(7), 85, 77, twocolToOnecolRepeatSrc, 3, {
    syncTexLinePages: [5, 6, 7],
    getSyncTexLinePages: () => [5, 6, 7],
  });
  assert.equal(invT2oP7.fromCol, t2oSecondProof);
  assert.equal(invT2oP7.matchQuality, 'exact');

  const onecolToTwocolRepeatSrc = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\[x=1\\]\\twocolumn Proof complete.\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  const o2tLine3 = onecolToTwocolRepeatSrc.split('\n')[2];
  const o2tFirstProof = o2tLine3.indexOf('Proof');
  const o2tSecondProof = o2tLine3.lastIndexOf('Proof');
  assert.equal(
    refineInverseSyncTarget(singleProofPage(5), 85, 77, onecolToTwocolRepeatSrc, 3, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
  );
  const invO2tP6L = refineInverseSyncTarget(
    twoColPage(6, 'left'),
    85,
    77,
    onecolToTwocolRepeatSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invO2tP6L.fromCol, o2tFirstProof);
  assert.equal(invO2tP6L.matchQuality, 'exact');
  const invO2tP6R = refineInverseSyncTarget(
    twoColPage(6, 'right'),
    354,
    77,
    onecolToTwocolRepeatSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invO2tP6R.fromCol, o2tSecondProof);
  assert.equal(invO2tP6R.matchQuality, 'exact');
  const invO2tP6ROnly = refineInverseSyncTarget(
    rightColOnlyP(6),
    354,
    77,
    onecolToTwocolRepeatSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invO2tP6ROnly.fromCol, o2tSecondProof);
  assert.equal(invO2tP6ROnly.matchQuality, 'exact');

  const twoColPreSwitchSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    'Proof complete.\\newpage Proof complete.\\onecolumn\\[x=1\\]',
    '\\end{document}',
  ].join('\n');
  const preLine3 = twoColPreSwitchSrc.split('\n')[2];
  const preFirstProof = preLine3.indexOf('Proof');
  const preSecondProof = preLine3.lastIndexOf('Proof');
  const invPreP5L = refineInverseSyncTarget(twoColPage(5, 'left'), 85, 77, twoColPreSwitchSrc, 3, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
  });
  assert.equal(invPreP5L.fromCol, preFirstProof);
  assert.equal(invPreP5L.matchQuality, 'exact');
  const invPreP5R = refineInverseSyncTarget(twoColPage(5, 'right'), 354, 77, twoColPreSwitchSrc, 3, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
  });
  assert.equal(invPreP5R.fromCol, preSecondProof);
  assert.equal(invPreP5R.matchQuality, 'exact');
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, twoColPreSwitchSrc, 3, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
  );

  // #2 (M2): Unrelated opaque display or mapped prose line does not erase genuine formula-side evidence
  const otherMacroAboveOpaqueSrc = [
    '\\[\\otherMacro\\]',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const invOtherMacroInactive = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'x = 1', left: 260, top: 42, width: 30, height: 10, baselineY: 50, hasEOL: true },
        { str: 'a = b', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    otherMacroAboveOpaqueSrc,
    2,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invOtherMacroInactive.matchedWord, true);
  assert.equal(invOtherMacroInactive.matchQuality, 'context');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      107,
      otherMacroAboveOpaqueSrc,
      2,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );

  const proseMappedAboveOpaqueSrc = [
    'Body lead.',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const invMappedProseAbove = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'a = b', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    proseMappedAboveOpaqueSrc,
    2,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
      pageDisplayLines: [1, 2],
    },
  );
  assert.equal(invMappedProseAbove.matchedWord, true);
  assert.equal(invMappedProseAbove.matchQuality, 'context');

  const singleXAboveOpaqueSrc = [
    '\\[x = 1\\]',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const invDupXRowCtx = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'x = 1', left: 260, top: 47, width: 30, height: 10, baselineY: 55, hasEOL: true },
        { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    singleXAboveOpaqueSrc,
    2,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invDupXRowCtx.matchedWord, true);
  assert.equal(invDupXRowCtx.matchQuality, 'context');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      107,
      singleXAboveOpaqueSrc,
      2,
      { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
    ).matchQuality,
    'fallback',
  );

  // #3 (M3): Language-agnostic inline-math prose connectors anchor flush-left margin
  const twoColRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, peerSpans] of [
    [
      'fr-ou-single',
      [{ str: 'n = 2 ou m = 3.', left: 375, top: 92, width: 75, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'fr-ou-split-cmmi10',
      [
        { str: 'n', left: 375, top: 92, width: 7, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 2 ou ', left: 382, top: 92, width: 32, height: 10, baselineY: 100, hasEOL: false },
        { str: 'm', left: 414, top: 92, width: 9, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 3.', left: 423, top: 92, width: 22, height: 10, baselineY: 100, hasEOL: true },
      ],
    ],
    [
      'fr-et-single',
      [{ str: 'n = 2 et m = 3.', left: 375, top: 92, width: 75, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'de-und-single',
      [{ str: 'n = 2 und m = 3.', left: 375, top: 92, width: 78, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'fr-ou-accent-single',
      [{ str: 'n = 2 o\u00f9 m = 3.', left: 375, top: 92, width: 75, height: 10, baselineY: 100, hasEOL: true }],
    ],
  ]) {
    const invLang = refineInverseSyncTarget(
      {
        pageNum: 2,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 375, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ...peerSpans,
        ],
      },
      385,
      77,
      twoColRightSrc,
      3,
    );
    assert.equal(invLang.line, 3, label);
    assert.equal(twoColRightSrc.split('\n')[2].slice(invLang.fromCol, invLang.toCol), 'Proof', label);
    assert.equal(invLang.matchQuality, 'exact', label);
  }

  const twoColOpaqueRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, pureMathSpans] of [
    ['neg-dx-eq-0', [{ str: 'dx = 0', left: 395, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-au-eq-0', [{ str: 'au = 0', left: 395, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-L-eq-10cm', [{ str: 'L = 10 cm', left: 395, top: 92, width: 75, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-x-eq-1', [{ str: 'x = 1', left: 395, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true }]],
    [
      'neg-cmmi10-foo-bar',
      [
        {
          str: 'foo bar',
          left: 395,
          top: 92,
          width: 70,
          height: 10,
          baselineY: 100,
          fontName: 'cmmi10',
          hasEOL: true,
        },
      ],
    ],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        {
          pageNum: 1,
          viewportWidth: 600,
          viewportHeight: 800,
          spans: [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
            ...pureMathSpans,
          ],
        },
        405,
        77,
        twoColOpaqueRightSrc,
        3,
      ).matchQuality,
      'fallback',
      label,
    );
  }

  // #4 (M4): Glue expressions and assignments with register/internal/expression operands produce zero visible output
  for (const [label, glueSrc] of [
    ['glueexpr-plus-parindent', '\\[x=1\\]\\newpage\\parskip=\\glueexpr0pt plus \\parindent\\relax\\newpage Proof complete.'],
    [
      'glueexpr-reg-plus-reg-minus-pt',
      '\\[x=1\\]\\newpage\\parskip=\\glueexpr\\parindent plus \\textwidth minus 2pt\\relax\\newpage Proof complete.',
    ],
    [
      'glueexpr-nested-dimexpr-the',
      '\\[x=1\\]\\newpage\\parskip=\\glueexpr0pt plus \\dimexpr 1pt+2pt\\relax minus \\the\\parindent\\relax\\newpage Proof complete.',
    ],
    ['direct-glue-plus-parindent', '\\[x=1\\]\\newpage\\parskip=0pt plus \\parindent\\newpage Proof complete.'],
    [
      'direct-reg-plus-reg-minus-scaled',
      '\\[x=1\\]\\newpage\\parskip=\\parindent plus \\textwidth minus 0.5\\dimen0\\newpage Proof complete.',
    ],
    ['skip0-plus-2wd0', '\\[x=1\\]\\newpage\\skip0=0pt plus 2\\wd0\\newpage Proof complete.'],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(5), 85, 77, glueSrc, 1, {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      }).matchQuality,
      'fallback',
      `${label}-p5`,
    );
    const invGlueP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, glueSrc, 1, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    });
    assert.equal(glueSrc.slice(invGlueP6.fromCol, invGlueP6.toCol), 'Proof', `${label}-p6-word`);
    assert.equal(invGlueP6.matchQuality, 'exact', `${label}-p6-exact`);
  }
});

test('synctex-text: Round-34 review fixes (#1, #2, #3, #4)', () => {
  const singleProofPage = (pageNum) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  });
  const twoColPage = (pageNum, colSide) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans:
      colSide === 'right'
        ? [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ]
        : [
            { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Right col note.', left: 342, top: 72, width: 68, height: 10, baselineY: 80, hasEOL: true },
          ],
  });

  // #1 (M1): Unresolved conditional layout branches stay ambiguous until resolved by compiled/PDF evidence
  const condLayoutSrc = [
    '\\documentclass{article}',
    '\\newcount\\flag \\flag=0',
    '\\ifnum\\flag=1\\twocolumn\\else\\onecolumn\\fi',
    '\\[x=1\\]\\newpage Proof complete.\\newpage Proof complete.',
  ].join('\n');
  const condLine4 = condLayoutSrc.split('\n')[3];
  const condFirstProof = condLine4.indexOf('Proof');
  const condSecondProof = condLine4.lastIndexOf('Proof');

  const invCondOneColP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, condLayoutSrc, 4, {
    syncTexLinePages: [5, 6, 7],
    getSyncTexLinePages: () => [5, 6, 7],
  });
  assert.equal(invCondOneColP6.line, 4);
  assert.equal(invCondOneColP6.fromCol, condFirstProof);
  assert.equal(invCondOneColP6.matchQuality, 'exact');

  const invCondOneColP7 = refineInverseSyncTarget(singleProofPage(7), 85, 77, condLayoutSrc, 4, {
    syncTexLinePages: [5, 6, 7],
    getSyncTexLinePages: () => [5, 6, 7],
  });
  assert.equal(invCondOneColP7.line, 4);
  assert.equal(invCondOneColP7.fromCol, condSecondProof);
  assert.equal(invCondOneColP7.matchQuality, 'exact');

  const invCondTwoColP5R = refineInverseSyncTarget(twoColPage(5, 'right'), 354, 77, condLayoutSrc, 4, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
  });
  assert.equal(invCondTwoColP5R.line, 4);
  assert.equal(invCondTwoColP5R.fromCol, condFirstProof);
  assert.equal(invCondTwoColP5R.matchQuality, 'exact');

  const invCondTwoColP6R = refineInverseSyncTarget(twoColPage(6, 'right'), 354, 77, condLayoutSrc, 4, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
  });
  assert.equal(invCondTwoColP6R.line, 4);
  assert.equal(invCondTwoColP6R.fromCol, condSecondProof);
  assert.equal(invCondTwoColP6R.matchQuality, 'exact');

  const singleBranchLayoutSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\newcount\\flag \\flag=0',
    '\\ifnum\\flag=1\\onecolumn\\fi',
    '\\[x=1\\]\\newpage Proof complete.\\newpage Proof complete.',
  ].join('\n');
  const sbLine4 = singleBranchLayoutSrc.split('\n')[3];
  const invSbOneColP7 = refineInverseSyncTarget(singleProofPage(7), 85, 77, singleBranchLayoutSrc, 4, {
    syncTexLinePages: [5, 6, 7],
    getSyncTexLinePages: () => [5, 6, 7],
  });
  assert.equal(invSbOneColP7.fromCol, sbLine4.lastIndexOf('Proof'));
  assert.equal(invSbOneColP7.matchQuality, 'exact');

  const invSbTwoColP5R = refineInverseSyncTarget(
    twoColPage(5, 'right'),
    354,
    77,
    singleBranchLayoutSrc,
    4,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invSbTwoColP5R.fromCol, sbLine4.indexOf('Proof'));
  assert.equal(invSbTwoColP5R.matchQuality, 'exact');

  const multilineCondLayoutSrc = [
    '\\documentclass{article}',
    '\\newcount\\flag \\flag=0',
    '\\ifnum\\flag=1\\twocolumn\\else\\onecolumn\\fi',
    '\\[x=1\\]',
    '\\newpage Proof complete.',
    '\\newpage Proof complete.',
  ].join('\n');
  const invMultiOneColP7 = refineInverseSyncTarget(
    singleProofPage(7),
    85,
    77,
    multilineCondLayoutSrc,
    4,
    { getSyncTexLinePages: (ln) => (ln === 4 ? [5] : ln === 5 ? [6] : [7]) },
  );
  assert.equal(invMultiOneColP7.line, 6);
  assert.equal(invMultiOneColP7.matchQuality, 'exact');

  const invMultiTwoColP5R = refineInverseSyncTarget(
    twoColPage(5, 'right'),
    354,
    77,
    multilineCondLayoutSrc,
    4,
    { getSyncTexLinePages: (ln) => (ln === 4 ? [5] : ln === 5 ? [5] : [6]) },
  );
  assert.equal(invMultiTwoColP5R.line, 5);
  assert.equal(invMultiTwoColP5R.matchQuality, 'exact');

  // #2 (M2): Off-page rows in a multi-row display block do not consume visual rows on the clicked page
  const splitAlignAboveOpaqueSrc = [
    '\\begin{align*}',
    '  a &= b \\\\',
    '  x &= 1',
    '\\end{align*}',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const page5WithTwoFormulaRows = {
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 260, top: 42, width: 30, height: 10, baselineY: 50, hasEOL: true },
      { str: 'a = b', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
    ],
  };
  const invSplitAlignByLinePages = refineInverseSyncTarget(
    page5WithTwoFormulaRows,
    85,
    107,
    splitAlignAboveOpaqueSrc,
    5,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 2 ? [4] : ln === 3 ? [5] : [5, 6]),
    },
  );
  assert.equal(invSplitAlignByLinePages.line, 5);
  assert.equal(invSplitAlignByLinePages.matchedWord, true);
  assert.equal(invSplitAlignByLinePages.matchQuality, 'context');

  const invSplitAlignByPageDisplayLines = refineInverseSyncTarget(
    page5WithTwoFormulaRows,
    85,
    107,
    splitAlignAboveOpaqueSrc,
    5,
    {
      syncTexLinePages: [5, 6],
      pageDisplayLines: [1, 3, 4, 5],
    },
  );
  assert.equal(invSplitAlignByPageDisplayLines.line, 5);
  assert.equal(invSplitAlignByPageDisplayLines.matchedWord, true);
  assert.equal(invSplitAlignByPageDisplayLines.matchQuality, 'context');

  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      107,
      splitAlignAboveOpaqueSrc,
      5,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: (ln) => (ln === 2 ? [4] : ln === 3 ? [5] : [5, 6]),
      },
    ).matchQuality,
    'fallback',
  );

  const splitOpaqueOffPageSrc = [
    '\\begin{align*}',
    '  \\otherMacro \\\\',
    '  x &= 1',
    '\\end{align*}',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const invSplitOpaqueOffPage = refineInverseSyncTarget(
    page5WithTwoFormulaRows,
    85,
    107,
    splitOpaqueOffPageSrc,
    5,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 2 ? [4] : ln === 3 ? [5] : [5, 6]),
    },
  );
  assert.equal(invSplitOpaqueOffPage.matchedWord, true);
  assert.equal(invSplitOpaqueOffPage.matchQuality, 'context');

  // #3 (M3): Unicode-aware inline-math prose peer classification
  const twoColRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, peerSpans] of [
    [
      'ru-ili-single',
      [{ str: 'n = 2 \u0438\u043b\u0438 m = 3.', left: 375, top: 92, width: 78, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'ru-ili-split-cmmi10',
      [
        { str: 'n', left: 375, top: 92, width: 7, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 2 \u0438\u043b\u0438 ', left: 382, top: 92, width: 36, height: 10, baselineY: 100, hasEOL: false },
        { str: 'm', left: 418, top: 92, width: 9, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 3.', left: 427, top: 92, width: 22, height: 10, baselineY: 100, hasEOL: true },
      ],
    ],
    [
      'ru-i-single',
      [{ str: 'n = 2 \u0438 m = 3.', left: 375, top: 92, width: 72, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'el-kai-single',
      [{ str: 'n = 2 \u03ba\u03b1\u03b9 m = 3.', left: 375, top: 92, width: 78, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'ja-matawa-single',
      [{ str: 'n = 2 \u307e\u305f\u306f m = 3.', left: 375, top: 92, width: 84, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'zh-huo-single',
      [{ str: 'n = 2 \u6216 m = 3.', left: 375, top: 92, width: 72, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'ko-ttoneun-single',
      [{ str: 'n = 2 \ub610\ub294 m = 3.', left: 375, top: 92, width: 78, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'ar-aw-single',
      [{ str: 'n = 2 \u0623\u0648 m = 3.', left: 375, top: 92, width: 74, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'he-o-single',
      [{ str: 'n = 2 \u05d0\u05d5 m = 3.', left: 375, top: 92, width: 74, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'es-y-contrast-cmr10',
      [
        { str: 'n', left: 375, top: 92, width: 7, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 2 y ', left: 382, top: 92, width: 30, height: 10, baselineY: 100, fontName: 'cmr10', hasEOL: false },
        { str: 'm', left: 412, top: 92, width: 9, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 3.', left: 421, top: 92, width: 22, height: 10, baselineY: 100, fontName: 'cmr10', hasEOL: true },
      ],
    ],
  ]) {
    const invUnicode = refineInverseSyncTarget(
      {
        pageNum: 2,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 375, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ...peerSpans,
        ],
      },
      385,
      77,
      twoColRightSrc,
      3,
    );
    assert.equal(invUnicode.line, 3, label);
    assert.equal(twoColRightSrc.split('\n')[2].slice(invUnicode.fromCol, invUnicode.toCol), 'Proof', label);
    assert.equal(invUnicode.matchQuality, 'exact', label);
  }

  const twoColOpaqueRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, pureMathSpans] of [
    ['neg-greek-ab-eq-0', [{ str: '\u03b1\u03b2 = 0', left: 395, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-x-eq-ab', [{ str: 'x = \u03b1\u03b2', left: 395, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-L-eq-10-ru-sm', [{ str: 'L = 10 \u0441\u043c', left: 395, top: 92, width: 75, height: 10, baselineY: 100, hasEOL: true }]],
    [
      'neg-call-f-y',
      [
        { str: 'x', left: 395, top: 92, width: 7, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ' = 2 ', left: 402, top: 92, width: 20, height: 10, baselineY: 100, fontName: 'cmr10', hasEOL: false },
        { str: 'f', left: 422, top: 92, width: 6, height: 10, baselineY: 100, fontName: 'cmr10', hasEOL: false },
        { str: '(', left: 428, top: 92, width: 5, height: 10, baselineY: 100, fontName: 'cmr10', hasEOL: false },
        { str: 'y', left: 433, top: 92, width: 6, height: 10, baselineY: 100, fontName: 'cmmi10', hasEOL: false },
        { str: ')', left: 439, top: 92, width: 5, height: 10, baselineY: 100, fontName: 'cmr10', hasEOL: true },
      ],
    ],
    ['neg-dx-eq-0', [{ str: 'dx = 0', left: 395, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-au-eq-0', [{ str: 'au = 0', left: 395, top: 92, width: 70, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-L-eq-10cm', [{ str: 'L = 10 cm', left: 395, top: 92, width: 75, height: 10, baselineY: 100, hasEOL: true }]],
    [
      'neg-cmmi10-foo-bar',
      [
        {
          str: 'foo bar',
          left: 395,
          top: 92,
          width: 70,
          height: 10,
          baselineY: 100,
          fontName: 'cmmi10',
          hasEOL: true,
        },
      ],
    ],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        {
          pageNum: 1,
          viewportWidth: 600,
          viewportHeight: 800,
          spans: [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
            ...pureMathSpans,
          ],
        },
        405,
        77,
        twoColOpaqueRightSrc,
        3,
      ).matchQuality,
      'fallback',
      label,
    );
  }

  // #4 (M4): Direct glue assignments with expression / \the stretch & shrink operands produce zero visible output
  for (const [label, directGlueSrc] of [
    ['direct-0pt-plus-dimexpr', '\\[x=1\\]\\newpage\\parskip=0pt plus \\dimexpr1pt+2pt\\relax\\newpage Proof complete.'],
    [
      'direct-0pt-plus-dimexpr-minus-dimexpr',
      '\\[x=1\\]\\newpage\\parskip=0pt plus \\dimexpr1pt+2pt\\relax minus \\dimexpr3pt+4pt\\relax\\newpage Proof complete.',
    ],
    [
      'direct-0pt-plus-1pt-minus-dimexpr',
      '\\[x=1\\]\\newpage\\parskip=0pt plus 1pt minus \\dimexpr2pt+3pt\\relax\\newpage Proof complete.',
    ],
    [
      'direct-0pt-plus-the-minus-the',
      '\\[x=1\\]\\newpage\\parskip=0pt plus \\the\\parindent minus \\the\\dimen0\\newpage Proof complete.',
    ],
    [
      'direct-parindent-plus-dimexpr',
      '\\[x=1\\]\\newpage\\parskip=\\parindent plus \\dimexpr1pt+2pt\\relax\\newpage Proof complete.',
    ],
    [
      'direct-dimexpr-plus-dimexpr',
      '\\[x=1\\]\\newpage\\parskip=\\dimexpr1pt+2pt\\relax plus \\dimexpr3pt\\relax\\newpage Proof complete.',
    ],
    [
      'direct-skip0-plus-dimexpr',
      '\\[x=1\\]\\newpage\\skip0=0pt plus \\dimexpr1pt+2pt\\relax\\newpage Proof complete.',
    ],
    [
      'direct-advance-plus-dimexpr',
      '\\[x=1\\]\\newpage\\advance\\parskip by 0pt plus \\dimexpr1pt+2pt\\relax\\newpage Proof complete.',
    ],
    [
      'direct-0pt-plus-dimexpr-norelax',
      '\\[x=1\\]\\newpage\\parskip=0pt plus \\dimexpr1pt+2pt\\newpage Proof complete.',
    ],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(5), 85, 77, directGlueSrc, 1, {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      }).matchQuality,
      'fallback',
      `${label}-p5`,
    );
    const invDirectGlueP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, directGlueSrc, 1, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    });
    assert.equal(
      directGlueSrc.slice(invDirectGlueP6.fromCol, invDirectGlueP6.toCol),
      'Proof',
      `${label}-p6-word`,
    );
    assert.equal(invDirectGlueP6.matchQuality, 'exact', `${label}-p6-exact`);
  }

  const visibleTwoAfterGlueSrc =
    '\\[x=1\\]\\newpage\\parskip=0pt plus 1pt plus two\\newpage Proof complete.';
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, visibleTwoAfterGlueSrc, 1, {
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'fallback',
  );
  const invVisibleTwoP7 = refineInverseSyncTarget(
    singleProofPage(7),
    85,
    77,
    visibleTwoAfterGlueSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(
    visibleTwoAfterGlueSrc.slice(invVisibleTwoP7.fromCol, invVisibleTwoP7.toCol),
    'Proof',
  );
  assert.equal(invVisibleTwoP7.matchQuality, 'exact');
});

test('synctex-text: Round-35 review fixes (#1, #2, #3, #4)', () => {
  const singleProofPage = (pageNum) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  });
  const twoColPage = (pageNum, colSide) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans:
      colSide === 'right'
        ? [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ]
        : [
            { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Right col note.', left: 342, top: 72, width: 68, height: 10, baselineY: 80, hasEOL: true },
          ],
  });

  // #1 (M1): Wrapping two-column non-opaque prose keeps clicked-page exact word match
  const wrapTwoColSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete. Continuation onto page 6.',
    '\\end{document}',
  ].join('\n');
  const invWrapP5R = refineInverseSyncTarget(twoColPage(5, 'right'), 354, 77, wrapTwoColSrc, 3, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: () => [5, 6],
  });
  assert.equal(invWrapP5R.line, 3);
  assert.equal(wrapTwoColSrc.split('\n')[2].slice(invWrapP5R.fromCol, invWrapP5R.toCol), 'Proof');
  assert.equal(invWrapP5R.matchQuality, 'exact');

  const wrapCondTwoColSrc = [
    '\\documentclass{article}',
    '\\newcount\\flag \\flag=1',
    '\\ifnum\\flag=1\\twocolumn\\else\\onecolumn\\fi',
    '\\[x=1\\]\\newpage Proof complete. Continuation onto page 6.',
  ].join('\n');
  const invWrapCondP5R = refineInverseSyncTarget(
    twoColPage(5, 'right'),
    354,
    77,
    wrapCondTwoColSrc,
    4,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invWrapCondP5R.line, 4);
  assert.equal(
    wrapCondTwoColSrc.split('\n')[3].slice(invWrapCondP5R.fromCol, invWrapCondP5R.toCol),
    'Proof',
  );
  assert.equal(invWrapCondP5R.matchQuality, 'exact');

  const wrapBeforeTwoColSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    'Continuation from page 5. Proof complete.\\newpage \\[x=1\\]',
    '\\end{document}',
  ].join('\n');
  const invWrapBeforeP6L = refineInverseSyncTarget(
    twoColPage(6, 'left'),
    85,
    77,
    wrapBeforeTwoColSrc,
    3,
    { syncTexLinePages: [5, 6], getSyncTexLinePages: () => [5, 6] },
  );
  assert.equal(invWrapBeforeP6L.line, 3);
  assert.equal(
    wrapBeforeTwoColSrc.split('\n')[2].slice(invWrapBeforeP6L.fromCol, invWrapBeforeP6L.toCol),
    'Proof',
  );
  assert.equal(invWrapBeforeP6L.matchQuality, 'exact');

  const opaqueTwoColSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(twoColPage(5, 'right'), 354, 77, opaqueTwoColSrc, 3, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
  );

  // #2 (M2): Shared-line multi-row display splits + monotonic source-order row matching
  const sharedTwoRowSrc = [
    '\\begin{align*}',
    '  a &= b \\\\ x &= 1',
    '\\end{align*}',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const invSharedTwoBoth = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'x = 1', left: 260, top: 42, width: 30, height: 10, baselineY: 50, hasEOL: true },
        { str: 'a = b', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    sharedTwoRowSrc,
    4,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 2 ? [4, 5] : [5, 6]),
    },
  );
  assert.equal(invSharedTwoBoth.line, 4);
  assert.equal(invSharedTwoBoth.matchedWord, true);
  assert.equal(invSharedTwoBoth.matchQuality, 'context');

  const invSharedTwoAbOnly = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'a = b', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    sharedTwoRowSrc,
    4,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 2 ? [4, 5] : [5, 6]),
    },
  );
  assert.equal(invSharedTwoAbOnly.line, 4);
  assert.equal(invSharedTwoAbOnly.matchedWord, true);
  assert.equal(invSharedTwoAbOnly.matchQuality, 'context');

  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      107,
      sharedTwoRowSrc,
      4,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: (ln) => (ln === 2 ? [4, 5] : [5, 6]),
      },
    ).matchQuality,
    'fallback',
  );

  const sharedThreeRowSrc = [
    '\\begin{align*}',
    '  a &= b \\\\ c &= d \\\\ x &= 1',
    '\\end{align*}',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const invSharedThreeOutOfOrder = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'x = 1', left: 260, top: 42, width: 30, height: 10, baselineY: 50, hasEOL: true },
        { str: 'c = d', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    sharedThreeRowSrc,
    4,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 2 ? [4, 5] : [5, 6]),
    },
  );
  assert.equal(invSharedThreeOutOfOrder.matchedWord, true);
  assert.equal(invSharedThreeOutOfOrder.matchQuality, 'context');

  const invSharedThreeMissingTail = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'c = d', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    sharedThreeRowSrc,
    4,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 2 ? [4, 5] : [5, 6]),
    },
  );
  assert.equal(invSharedThreeMissingTail.matchedWord, true);
  assert.equal(invSharedThreeMissingTail.matchQuality, 'context');

  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'c = d', left: 260, top: 42, width: 30, height: 10, baselineY: 50, hasEOL: true },
          { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      107,
      sharedThreeRowSrc,
      4,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: (ln) => (ln === 2 ? [4, 5] : [5, 6]),
      },
    ).matchQuality,
    'fallback',
  );

  // #3 (M3): Mixed-script and number-unit math expressions stay math-only
  const twoColOpaqueRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, unitSpanStr] of [
    ['neg-unit-um', 'L = 10 \u03bcm'],
    ['neg-unit-micro', 'L = 10 \u00b5m'],
    ['neg-unit-multi', 'L = 10 \u03bcm, W = 20 \u03bcm'],
    ['neg-unit-kohm', 'R = 5 k\u03a9'],
    ['neg-unit-eV', 'E = 5 eV'],
    ['neg-unit-Pa', 'P = 100 Pa'],
    ['neg-unit-MeV', 'E = 10 MeV'],
    ['neg-unit-au', 'L = 10 au'],
    ['neg-unit-cyr-mkm', 'L = 10 \u043c\u043a\u043c'],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        {
          pageNum: 1,
          viewportWidth: 600,
          viewportHeight: 800,
          spans: [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
            { str: unitSpanStr, left: 395, top: 92, width: 85, height: 10, baselineY: 100, hasEOL: true },
          ],
        },
        405,
        77,
        twoColOpaqueRightSrc,
        3,
      ).matchQuality,
      'fallback',
      label,
    );
  }

  const twoColRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, proseSpanStr] of [
    ['pos-ru-ili', 'n = 2 \u0438\u043b\u0438 m = 3.'],
    ['pos-fr-ou', 'n = 2 ou m = 3.'],
    ['pos-el-kai', 'n = 2 \u03ba\u03b1\u03b9 m = 3.'],
    ['pos-ja-matawa', 'n = 2 \u307e\u305f\u306f m = 3.'],
    ['pos-zh-huo', 'n = 2 \u6216 m = 3.'],
    ['pos-ru-pust', '\u041f\u0443\u0441\u0442\u044c n = 2.'],
  ]) {
    const invPos = refineInverseSyncTarget(
      {
        pageNum: 2,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 375, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str: proseSpanStr, left: 375, top: 92, width: 85, height: 10, baselineY: 100, hasEOL: true },
        ],
      },
      385,
      77,
      twoColRightSrc,
      3,
    );
    assert.equal(invPos.line, 3, label);
    assert.equal(invPos.matchQuality, 'exact', label);
  }

  // #4 (M4): Rigid dimen assignments render trailing plus/minus text while glue assignments consume it
  const rigidParindentPlusSrc =
    '\\[x=1\\]\\newpage\\parindent=0pt plus \\the\\dimen0\\newpage Plus';
  const invRigidPlusP6 = refineInverseSyncTarget(
    {
      pageNum: 6,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'plus 10pt', left: 72, top: 72, width: 42, height: 10, baselineY: 80, hasEOL: true },
      ],
    },
    82,
    77,
    rigidParindentPlusSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(
    rigidParindentPlusSrc.slice(invRigidPlusP6.fromCol, invRigidPlusP6.toCol),
    'plus',
  );
  assert.equal(invRigidPlusP6.fromCol, rigidParindentPlusSrc.indexOf('plus'));
  assert.equal(invRigidPlusP6.matchQuality, 'exact');

  const invRigidPlusP7 = refineInverseSyncTarget(
    {
      pageNum: 7,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Plus', left: 72, top: 72, width: 22, height: 10, baselineY: 80, hasEOL: true },
      ],
    },
    82,
    77,
    rigidParindentPlusSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(invRigidPlusP7.fromCol, rigidParindentPlusSrc.lastIndexOf('Plus'));
  assert.equal(invRigidPlusP7.matchQuality, 'exact');

  for (const [label, rigidSrc, clickLine] of [
    ['rigid-parindent-0pt-plus-1pt', '\\[x=1\\]\\newpage\\parindent=0pt plus 1pt\\newpage Proof complete.', 1],
    ['rigid-dimen0-0pt-plus-1pt', '\\[x=1\\]\\newpage\\dimen0=0pt plus 1pt\\newpage Proof complete.', 1],
    [
      'rigid-advance-parindent-the',
      '\\[x=1\\]\\newpage\\advance\\parindent by 0pt plus \\the\\dimen0\\newpage Proof complete.',
      1,
    ],
    [
      'rigid-newdimen-plus-the',
      '\\newdimen\\mydim\n\\[x=1\\]\\newpage\\mydim=0pt plus \\the\\dimen0\\newpage Proof complete.',
      2,
    ],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(6), 85, 77, rigidSrc, clickLine, {
        syncTexLinePages: [5, 6, 7],
        getSyncTexLinePages: () => [5, 6, 7],
      }).matchQuality,
      'fallback',
      `${label}-p6`,
    );
    const invRigidP7 = refineInverseSyncTarget(
      singleProofPage(7),
      85,
      77,
      rigidSrc,
      clickLine,
      { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
    );
    const rigidLineText = rigidSrc.split('\n')[clickLine - 1];
    assert.equal(
      rigidLineText.slice(invRigidP7.fromCol, invRigidP7.toCol),
      'Proof',
      `${label}-p7-word`,
    );
    assert.equal(invRigidP7.matchQuality, 'exact', `${label}-p7-exact`);
  }

  for (const [label, glueSrc, clickLine] of [
    ['glue-parskip-the-dimen0', '\\[x=1\\]\\newpage\\parskip=0pt plus \\the\\dimen0\\newpage Proof complete.', 1],
    [
      'glue-newlength-dimexpr',
      '\\newlength\\mylen\n\\[x=1\\]\\newpage\\mylen=0pt plus \\dimexpr1pt+2pt\\relax\\newpage Proof complete.',
      2,
    ],
    [
      'glue-advance-parskip-dimexpr',
      '\\[x=1\\]\\newpage\\advance\\parskip by 0pt plus \\dimexpr1pt+2pt\\relax\\newpage Proof complete.',
      1,
    ],
    [
      'glue-skip0-dimexpr',
      '\\[x=1\\]\\newpage\\skip0=0pt plus \\dimexpr1pt+2pt\\relax\\newpage Proof complete.',
      1,
    ],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(5), 85, 77, glueSrc, clickLine, {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      }).matchQuality,
      'fallback',
      `${label}-p5`,
    );
    const invGlueP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, glueSrc, clickLine, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    });
    const glueLineText = glueSrc.split('\n')[clickLine - 1];
    assert.equal(
      glueLineText.slice(invGlueP6.fromCol, invGlueP6.toCol),
      'Proof',
      `${label}-p6-word`,
    );
    assert.equal(invGlueP6.matchQuality, 'exact', `${label}-p6-exact`);
  }
});

test('synctex-text: Round-36 review fixes (#1, #2, #3, #4, #5)', () => {
  const singleProofPage = (pageNum) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  });
  const twoColPage = (pageNum, colSide) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans:
      colSide === 'right'
        ? [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ]
        : [
            { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Right col note.', left: 342, top: 72, width: 68, height: 10, baselineY: 80, hasEOL: true },
          ],
  });

  // #1 (M1): Wrapped prose connectors after numbers stay prose peers while true units stay math-only
  const twoColRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, peerSpans] of [
    ['wrap-fr-ou-only', [{ str: 'n = 2 ou', left: 375, top: 92, width: 42, height: 10, baselineY: 100, hasEOL: true }]],
    [
      'wrap-fr-ou-next',
      [
        { str: 'n = 2 ou', left: 375, top: 92, width: 42, height: 10, baselineY: 100, hasEOL: true },
        { str: 'm = 3.', left: 375, top: 104, width: 32, height: 10, baselineY: 112, hasEOL: true },
      ],
    ],
    ['wrap-de-und-only', [{ str: 'n = 2 und', left: 375, top: 92, width: 46, height: 10, baselineY: 100, hasEOL: true }]],
    [
      'wrap-de-und-next',
      [
        { str: 'n = 2 und', left: 375, top: 92, width: 46, height: 10, baselineY: 100, hasEOL: true },
        { str: 'm = 3.', left: 375, top: 104, width: 32, height: 10, baselineY: 112, hasEOL: true },
      ],
    ],
    ['wrap-ja-matawa-only', [{ str: 'n = 2 \u307e\u305f\u306f', left: 375, top: 92, width: 58, height: 10, baselineY: 100, hasEOL: true }]],
    [
      'wrap-ja-matawa-next',
      [
        { str: 'n = 2 \u307e\u305f\u306f', left: 375, top: 92, width: 58, height: 10, baselineY: 100, hasEOL: true },
        { str: 'm = 3.', left: 375, top: 104, width: 32, height: 10, baselineY: 112, hasEOL: true },
      ],
    ],
    ['wrap-ru-ili-only', [{ str: 'n = 2 \u0438\u043b\u0438', left: 375, top: 92, width: 46, height: 10, baselineY: 100, hasEOL: true }]],
    [
      'wrap-el-kai-only',
      [{ str: 'n = 2 \u03ba\u03b1\u03b9', left: 375, top: 92, width: 46, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'wrap-fr-au-next-prose',
      [
        { str: 'n = 2 au', left: 375, top: 92, width: 42, height: 10, baselineY: 100, hasEOL: true },
        { str: 'cas o\u00f9 m = 3.', left: 375, top: 104, width: 65, height: 10, baselineY: 112, hasEOL: true },
      ],
    ],
    [
      'sentence-break-Let',
      [{ str: 'n = 2. Let x = 1.', left: 375, top: 92, width: 78, height: 10, baselineY: 100, hasEOL: true }],
    ],
  ]) {
    const invWrappedConn = refineInverseSyncTarget(
      {
        pageNum: 2,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 375, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ...peerSpans,
        ],
      },
      385,
      77,
      twoColRightSrc,
      3,
    );
    assert.equal(invWrappedConn.line, 3, label);
    assert.equal(
      twoColRightSrc.split('\n')[2].slice(invWrappedConn.fromCol, invWrappedConn.toCol),
      'Proof',
      label,
    );
    assert.equal(invWrappedConn.matchQuality, 'exact', label);
  }

  const twoColOpaqueRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, unitPeerSpans] of [
    ['neg-unit-au', [{ str: 'L = 10 au', left: 395, top: 92, width: 55, height: 10, baselineY: 100, hasEOL: true }]],
    [
      'neg-unit-multi-au',
      [{ str: 'L = 10 au, W = 20 au', left: 395, top: 92, width: 95, height: 10, baselineY: 100, hasEOL: true }],
    ],
    [
      'neg-unit-stacked-au',
      [
        { str: 'L = 10 au', left: 395, top: 92, width: 55, height: 10, baselineY: 100, hasEOL: true },
        { str: 'W = 20 au', left: 395, top: 104, width: 58, height: 10, baselineY: 112, hasEOL: true },
      ],
    ],
    ['neg-unit-eV', [{ str: 'E = 5 eV', left: 395, top: 92, width: 50, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-unit-Pa', [{ str: 'P = 100 Pa', left: 395, top: 92, width: 58, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-unit-MeV', [{ str: 'E = 10 MeV', left: 395, top: 92, width: 62, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-unit-kohm', [{ str: 'R = 5 k\u03a9', left: 395, top: 92, width: 50, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-unit-um', [{ str: 'L = 10 \u03bcm', left: 395, top: 92, width: 55, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-unit-cyr-mkm', [{ str: 'L = 10 \u043c\u043a\u043c', left: 395, top: 92, width: 60, height: 10, baselineY: 100, hasEOL: true }]],
    ['neg-unit-rad-per-s', [{ str: 'v = 10 rad/s', left: 395, top: 92, width: 65, height: 10, baselineY: 100, hasEOL: true }]],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        {
          pageNum: 1,
          viewportWidth: 600,
          viewportHeight: 800,
          spans: [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
            ...unitPeerSpans,
          ],
        },
        405,
        77,
        twoColOpaqueRightSrc,
        3,
      ).matchQuality,
      'fallback',
      label,
    );
  }

  // #2 (M2): Complete internal glue RHS ends glue assignment while dimen/scaled-glue RHS still scans plus/minus
  const copyGluePlusSrc =
    '\\[x=1\\]\\newpage\\parskip=\\baselineskip plus \\the\\dimen0\\newpage Plus';
  const invCopyGlueP6 = refineInverseSyncTarget(
    {
      pageNum: 6,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [{ str: 'plus 10pt', left: 72, top: 72, width: 42, height: 10, baselineY: 80, hasEOL: true }],
    },
    82,
    77,
    copyGluePlusSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(invCopyGlueP6.fromCol, copyGluePlusSrc.indexOf('plus'));
  assert.equal(copyGluePlusSrc.slice(invCopyGlueP6.fromCol, invCopyGlueP6.toCol), 'plus');
  assert.equal(invCopyGlueP6.matchQuality, 'exact');
  const invCopyGlueP7 = refineInverseSyncTarget(
    {
      pageNum: 7,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [{ str: 'Plus', left: 72, top: 72, width: 22, height: 10, baselineY: 80, hasEOL: true }],
    },
    82,
    77,
    copyGluePlusSrc,
    1,
    { syncTexLinePages: [5, 6, 7], getSyncTexLinePages: () => [5, 6, 7] },
  );
  assert.equal(invCopyGlueP7.fromCol, copyGluePlusSrc.lastIndexOf('Plus'));
  assert.equal(invCopyGlueP7.matchQuality, 'exact');

  for (const [label, visPlusSrc, clickLine] of [
    ['parskip-noeq-baselineskip', '\\[x=1\\]\\newpage\\parskip \\baselineskip plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['parskip-eq-skip1', '\\[x=1\\]\\newpage\\parskip=\\skip1 plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['skip0-eq-baselineskip', '\\[x=1\\]\\newpage\\skip0=\\baselineskip plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['skip0-eq-skip1', '\\[x=1\\]\\newpage\\skip0=\\skip1 plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['advance-parskip-baselineskip', '\\[x=1\\]\\newpage\\advance\\parskip by \\baselineskip plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['advance-parskip-skip1', '\\[x=1\\]\\newpage\\advance\\parskip by \\skip1 plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['parskip-glueexpr', '\\[x=1\\]\\newpage\\parskip=\\glueexpr 1pt plus 2pt\\relax plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['parskip-myglue', '\\newlength\\myglue\n\\[x=1\\]\\newpage\\parskip=\\myglue plus \\the\\dimen0\\newpage Proof complete.', 2],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(6), 85, 77, visPlusSrc, clickLine, {
        syncTexLinePages: [5, 6, 7],
        getSyncTexLinePages: () => [5, 6, 7],
      }).matchQuality,
      'fallback',
      `${label}-p6`,
    );
    const invP7 = refineInverseSyncTarget(singleProofPage(7), 85, 77, visPlusSrc, clickLine, {
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    });
    const lineTxt = visPlusSrc.split('\n')[clickLine - 1];
    assert.equal(lineTxt.slice(invP7.fromCol, invP7.toCol), 'Proof', `${label}-p7-word`);
    assert.equal(invP7.matchQuality, 'exact', `${label}-p7-exact`);
  }

  for (const [label, consumedGlueSrc, clickLine] of [
    ['parskip-eq-parindent', '\\[x=1\\]\\newpage\\parskip=\\parindent plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['parskip-eq-dimen1', '\\[x=1\\]\\newpage\\parskip=\\dimen1 plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['parskip-2baselineskip', '\\[x=1\\]\\newpage\\parskip=2\\baselineskip plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['skip0-2skip1', '\\[x=1\\]\\newpage\\skip0=2\\skip1 plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['skip0-eq-dimen1', '\\[x=1\\]\\newpage\\skip0=\\dimen1 plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['advance-parskip-parindent', '\\[x=1\\]\\newpage\\advance\\parskip by \\parindent plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['parskip-dimexpr-plus', '\\[x=1\\]\\newpage\\parskip=\\dimexpr 1pt+2pt\\relax plus \\the\\dimen0\\newpage Proof complete.', 1],
    ['parskip-0pt-plus-baselineskip-minus', '\\[x=1\\]\\newpage\\parskip=0pt plus \\baselineskip minus \\the\\dimen0\\newpage Proof complete.', 1],
    ['parskip-mydim', '\\newdimen\\mydim\n\\[x=1\\]\\newpage\\parskip=\\mydim plus \\the\\dimen0\\newpage Proof complete.', 2],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(5), 85, 77, consumedGlueSrc, clickLine, {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      }).matchQuality,
      'fallback',
      `${label}-p5`,
    );
    const invP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, consumedGlueSrc, clickLine, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    });
    const lineTxt = consumedGlueSrc.split('\n')[clickLine - 1];
    assert.equal(lineTxt.slice(invP6.fromCol, invP6.toCol), 'Proof', `${label}-p6-word`);
    assert.equal(invP6.matchQuality, 'exact', `${label}-p6-exact`);
  }

  // #3 (M3): Project-wide declarations preserve glue vs dimen type across files
  const crossGlueChap = '\\[x=1\\]\\newpage\\mygap=0pt plus \\dimexpr1pt+2pt\\relax\\newpage Proof complete.';
  const crossGlueFiles = [
    { path: 'main.tex', text: '\\newlength\\mygap\n\\input{chapter}' },
    { path: 'chapter.tex', text: crossGlueChap },
  ];
  const projLegacyMacros = extractProjectDeclaredLengthMacros(
    crossGlueFiles,
    'main.tex',
    'chapter.tex',
    1,
  );
  const projGlueInfo = extractProjectDeclaredLengthInfo(
    crossGlueFiles,
    'main.tex',
    'chapter.tex',
    1,
  );
  for (const [modeLabel, declOpts] of [
    ['legacy-set', { declaredLengthMacros: projLegacyMacros }],
    [
      'explicit-info',
      {
        declaredLengthMacros: projGlueInfo.declaredLengthMacros,
        declaredGlueMacros: projGlueInfo.declaredGlueMacros,
      },
    ],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(5), 85, 77, crossGlueChap, 1, {
        ...declOpts,
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      }).matchQuality,
      'fallback',
      `cross-glue-${modeLabel}-p5`,
    );
    const invCrossP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, crossGlueChap, 1, {
      ...declOpts,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    });
    assert.equal(
      crossGlueChap.slice(invCrossP6.fromCol, invCrossP6.toCol),
      'Proof',
      `cross-glue-${modeLabel}-p6-word`,
    );
    assert.equal(invCrossP6.matchQuality, 'exact', `cross-glue-${modeLabel}-p6-exact`);
  }

  const crossDimenChap = '\\[x=1\\]\\newpage\\mydim=0pt plus \\the\\dimen0\\newpage Proof complete.';
  const crossDimenInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: '\\newdimen\\mydim\n\\input{chapter}' },
      { path: 'chapter.tex', text: crossDimenChap },
    ],
    'main.tex',
    'chapter.tex',
    1,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, crossDimenChap, 1, {
      declaredLengthMacros: crossDimenInfo.declaredLengthMacros,
      declaredGlueMacros: crossDimenInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'fallback',
  );
  const invCrossDimenP7 = refineInverseSyncTarget(singleProofPage(7), 85, 77, crossDimenChap, 1, {
    declaredLengthMacros: crossDimenInfo.declaredLengthMacros,
    declaredGlueMacros: crossDimenInfo.declaredGlueMacros,
    syncTexLinePages: [5, 6, 7],
    getSyncTexLinePages: () => [5, 6, 7],
  });
  assert.equal(crossDimenChap.slice(invCrossDimenP7.fromCol, invCrossDimenP7.toCol), 'Proof');
  assert.equal(invCrossDimenP7.matchQuality, 'exact');

  const crossRhsGlueChap = '\\[x=1\\]\\newpage\\parskip=\\mygap plus \\the\\dimen0\\newpage Proof complete.';
  const crossRhsGlueInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: '\\newlength\\mygap\n\\input{chapter}' },
      { path: 'chapter.tex', text: crossRhsGlueChap },
    ],
    'main.tex',
    'chapter.tex',
    1,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, crossRhsGlueChap, 1, {
      declaredLengthMacros: crossRhsGlueInfo.declaredLengthMacros,
      declaredGlueMacros: crossRhsGlueInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'fallback',
  );
  const invCrossRhsP7 = refineInverseSyncTarget(singleProofPage(7), 85, 77, crossRhsGlueChap, 1, {
    declaredLengthMacros: crossRhsGlueInfo.declaredLengthMacros,
    declaredGlueMacros: crossRhsGlueInfo.declaredGlueMacros,
    syncTexLinePages: [5, 6, 7],
    getSyncTexLinePages: () => [5, 6, 7],
  });
  assert.equal(crossRhsGlueChap.slice(invCrossRhsP7.fromCol, invCrossRhsP7.toCol), 'Proof');
  assert.equal(invCrossRhsP7.matchQuality, 'exact');

  const crossOverrideChap = [
    '\\newdimen\\mygap',
    '\\[x=1\\]\\newpage\\mygap=0pt plus \\the\\dimen0\\newpage Proof complete.',
  ].join('\n');
  const crossOverrideInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: '\\newlength\\mygap\n\\input{chapter}' },
      { path: 'chapter.tex', text: crossOverrideChap },
    ],
    'main.tex',
    'chapter.tex',
    2,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, crossOverrideChap, 2, {
      declaredLengthMacros: crossOverrideInfo.declaredLengthMacros,
      declaredGlueMacros: crossOverrideInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'fallback',
  );
  const invCrossOverrideP7 = refineInverseSyncTarget(singleProofPage(7), 85, 77, crossOverrideChap, 2, {
    declaredLengthMacros: crossOverrideInfo.declaredLengthMacros,
    declaredGlueMacros: crossOverrideInfo.declaredGlueMacros,
    syncTexLinePages: [5, 6, 7],
    getSyncTexLinePages: () => [5, 6, 7],
  });
  assert.equal(
    crossOverrideChap.split('\n')[1].slice(invCrossOverrideP7.fromCol, invCrossOverrideP7.toCol),
    'Proof',
  );
  assert.equal(invCrossOverrideP7.matchQuality, 'exact');

  // #4 (M4): Multi-line shared-line display rows track all touching lines
  const multiLineSharedSrc = [
    '\\begin{align*}',
    '  a &=',
    '  b \\displaybreak[4]\\\\ x &= 1',
    '\\end{align*}',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const p5OpaqueAb = {
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a = b', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
    ],
  };
  const p5ActualX1 = {
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
    ],
  };
  for (const [mapLabel, pageFn] of [
    ['l2-4-l3-45', (ln) => (ln === 2 ? [4] : ln === 3 ? [4, 5] : [5, 6])],
    ['l2-4-l3-5', (ln) => (ln === 2 ? [4] : ln === 3 ? [5] : [5, 6])],
    ['l2-empty-l3-45', (ln) => (ln === 2 ? [] : ln === 3 ? [4, 5] : [5, 6])],
  ]) {
    const invAbCtx = refineInverseSyncTarget(p5OpaqueAb, 85, 107, multiLineSharedSrc, 5, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: pageFn,
    });
    assert.equal(invAbCtx.matchedWord, true, `${mapLabel}-pos`);
    assert.equal(invAbCtx.matchQuality, 'context', `${mapLabel}-pos`);
    assert.equal(
      refineInverseSyncTarget(p5ActualX1, 85, 107, multiLineSharedSrc, 5, {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: pageFn,
      }).matchQuality,
      'fallback',
      `${mapLabel}-neg`,
    );
  }

  const threeRowMultiSharedSrc = [
    '\\begin{align*}',
    '  a &=',
    '  b \\\\ c &= d \\displaybreak[4]\\\\ x &= 1',
    '\\end{align*}',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const invCdOnlyCtx = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'c = d', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    threeRowMultiSharedSrc,
    5,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 2 ? [4] : ln === 3 ? [4, 5] : [5, 6]),
    },
  );
  assert.equal(invCdOnlyCtx.matchedWord, true);
  assert.equal(invCdOnlyCtx.matchQuality, 'context');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'c = d', left: 260, top: 42, width: 30, height: 10, baselineY: 50, hasEOL: true },
          { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      107,
      threeRowMultiSharedSrc,
      5,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: (ln) => (ln === 2 ? [4] : ln === 3 ? [4, 5] : [5, 6]),
      },
    ).matchQuality,
    'fallback',
  );

  const laterSpanningSrc = [
    '\\begin{align*}',
    '  a &= b \\displaybreak[4]\\\\ x &=',
    '  1',
    '\\end{align*}',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const invLaterAbCtx = refineInverseSyncTarget(p5OpaqueAb, 85, 107, laterSpanningSrc, 5, {
    syncTexLinePages: [5, 6],
    getSyncTexLinePages: (ln) => (ln === 2 ? [4, 5] : ln === 3 ? [5] : [5, 6]),
  });
  assert.equal(invLaterAbCtx.matchedWord, true);
  assert.equal(invLaterAbCtx.matchQuality, 'context');
  assert.equal(
    refineInverseSyncTarget(p5ActualX1, 85, 107, laterSpanningSrc, 5, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 2 ? [4, 5] : ln === 3 ? [5] : [5, 6]),
    }).matchQuality,
    'fallback',
  );

  const beforeMultiLineSharedSrc = [
    'Tail text.\\ifnum\\flag=0\\newpage\\fi Proof complete.\\ifnum\\flag=1\\newpage\\fi \\[\\opaqueMacro\\]',
    '\\begin{align*}',
    '  a &=',
    '  b \\displaybreak[4]\\\\ x &= 1',
    '\\end{align*}',
  ].join('\n');
  const invBeforeMultiSharedCtx = refineInverseSyncTarget(
    {
      pageNum: 6,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
        { str: 'a = b', left: 260, top: 102, width: 30, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    77,
    beforeMultiLineSharedSrc,
    1,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 3 ? [5] : ln === 4 ? [5, 6] : [5, 6]),
    },
  );
  assert.equal(invBeforeMultiSharedCtx.matchedWord, true);
  assert.equal(invBeforeMultiSharedCtx.matchQuality, 'context');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 6,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str: 'x = 1', left: 260, top: 102, width: 30, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      77,
      beforeMultiLineSharedSrc,
      1,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: (ln) => (ln === 3 ? [5] : ln === 4 ? [5, 6] : [5, 6]),
      },
    ).matchQuality,
    'fallback',
  );

  const beforeLaterSpanningSrc = [
    'Tail text.\\ifnum\\flag=0\\newpage\\fi Proof complete.\\ifnum\\flag=1\\newpage\\fi \\[\\opaqueMacro\\]',
    '\\begin{align*}',
    '  a &= b \\displaybreak[4]\\\\ x &=',
    '  1',
    '\\end{align*}',
  ].join('\n');
  const invBeforeSpanCtx = refineInverseSyncTarget(
    {
      pageNum: 6,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
        { str: 'x = 1', left: 260, top: 102, width: 30, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    77,
    beforeLaterSpanningSrc,
    1,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 3 ? [6, 7] : ln === 4 ? [7] : [5, 6]),
    },
  );
  assert.equal(invBeforeSpanCtx.matchedWord, true);
  assert.equal(invBeforeSpanCtx.matchQuality, 'context');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 6,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str: 'a = b', left: 260, top: 102, width: 30, height: 10, baselineY: 110, hasEOL: true },
        ],
      },
      85,
      77,
      beforeLaterSpanningSrc,
      1,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: (ln) => (ln === 3 ? [6, 7] : ln === 4 ? [7] : [5, 6]),
      },
    ).matchQuality,
    'fallback',
  );

  // #5 (M5): Opaque wrapped two-column prose preserves context target even with partial SyncTeX rects
  const opaqueWrapTwoColAfterSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete. Continuation onto page 6.',
    '\\end{document}',
  ].join('\n');
  const opaqueWrapAfterLine = opaqueWrapTwoColAfterSrc.split('\n')[2];
  for (const [label, extraOpts] of [
    [
      'partial-right-rect-p56',
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
      },
    ],
    [
      'no-rects-p56',
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      },
    ],
    [
      'partial-right-rect-p5-only',
      {
        syncTexLinePages: [5],
        getSyncTexLinePages: () => [5],
        syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
      },
    ],
  ]) {
    const invWrapAfter = refineInverseSyncTarget(
      twoColPage(5, 'right'),
      354,
      77,
      opaqueWrapTwoColAfterSrc,
      3,
      extraOpts,
    );
    assert.equal(invWrapAfter.line, 3, label);
    assert.equal(opaqueWrapAfterLine.slice(invWrapAfter.fromCol, invWrapAfter.toCol), 'Proof', label);
    assert.equal(invWrapAfter.matchedWord, true, label);
    assert.equal(invWrapAfter.matchQuality, 'context', label);
  }

  const opaqueWrapTwoColBeforeSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    'Continuation from page 5. Proof complete.\\newpage \\[\\opaqueMacro\\]',
    '\\end{document}',
  ].join('\n');
  const invWrapBeforeLeft = refineInverseSyncTarget(
    twoColPage(6, 'left'),
    85,
    77,
    opaqueWrapTwoColBeforeSrc,
    3,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
      syncTexLineRects: [{ left: 70, top: 71, width: 74, height: 12 }],
    },
  );
  assert.equal(invWrapBeforeLeft.line, 3);
  assert.equal(
    opaqueWrapTwoColBeforeSrc.split('\n')[2].slice(invWrapBeforeLeft.fromCol, invWrapBeforeLeft.toCol),
    'Proof',
  );
  assert.equal(invWrapBeforeLeft.matchedWord, true);
  assert.equal(invWrapBeforeLeft.matchQuality, 'context');

  // Negative controls for M5 stay 'fallback'
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
        ],
      },
      405,
      77,
      opaqueWrapTwoColAfterSrc,
      3,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 393, top: 71, width: 74, height: 12 }],
      },
    ).matchQuality,
    'fallback',
    'neg-centered-right',
  );
  assert.equal(
    refineInverseSyncTarget(twoColPage(5, 'right'), 354, 77, opaqueWrapTwoColAfterSrc, 3, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
      syncTexLineRects: [{ left: 342, top: 400, width: 40, height: 12 }],
    }).matchQuality,
    'fallback',
    'neg-non-covering-rect',
  );
  assert.equal(
    refineInverseSyncTarget(twoColPage(5, 'right'), 354, 77, opaqueWrapTwoColAfterSrc, 3, {
      syncTexLinePages: [5, 7],
      getSyncTexLinePages: () => [5, 7],
      syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
    }).matchQuality,
    'fallback',
    'neg-non-contiguous-pages',
  );
  const opaqueInactiveTrailSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete. \\iffalse Continuation onto page 6.\\fi',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(twoColPage(5, 'right'), 354, 77, opaqueInactiveTrailSrc, 3, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
      syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
    }).matchQuality,
    'fallback',
    'neg-inactive-continuation',
  );
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof', left: 342, top: 72, width: 28, height: 10, baselineY: 80, hasEOL: true },
        ],
      },
      354,
      77,
      opaqueWrapTwoColAfterSrc,
      3,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 32, height: 12 }],
      },
    ).matchQuality,
    'fallback',
    'neg-single-word-no-context',
  );
  const opaqueNoContSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(twoColPage(5, 'right'), 354, 77, opaqueNoContSrc, 3, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
      syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
    }).matchQuality,
    'fallback',
    'neg-no-continuation-text',
  );
});

test('synctex-text: Round-37 review fixes (#1, #2, #3, #4, #5)', () => {
  const singleProofPage = (pageNum) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  });
  const twoColRightSpans = (rightSpans) => ({
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
      ...rightSpans,
    ],
  });

  // #1 (M1): Flush-left fleqn opaque formula cannot masquerade as wrapped prose without positive multi-line wrap
  const fleqnLine3 = '\\[\\opaqueMacro\\]\\newpage Proof complete. The last part is on page six.';
  for (const [label, preamble] of [
    ['docclass-fleqn', ['\\documentclass[twocolumn,fleqn]{article}', '\\setlength{\\mathindent}{0pt}', '\\begin{document}']],
    ['usepackage-amsmath-fleqn', ['\\documentclass[twocolumn]{article}', '\\usepackage[fleqn]{amsmath}', '\\begin{document}']],
    ['passoptions-fleqn', ['\\documentclass[twocolumn]{article}', '\\PassOptionsToClass{fleqn}{article}', '\\begin{document}']],
    ['env-fleqn', ['\\documentclass[twocolumn]{article}', '\\begin{document}', '\\begin{fleqn}']],
  ]) {
    const src = [...preamble, fleqnLine3, '\\end{document}'].join('\n');
    const lineNo = preamble.length + 1;
    assert.equal(
      refineInverseSyncTarget(
        twoColRightSpans([
          { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
        ]),
        354,
        77,
        src,
        lineNo,
        {
          syncTexLinePages: [5, 6],
          getSyncTexLinePages: () => [5, 6],
          syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
        },
      ).matchQuality,
      'fallback',
      `${label}-single-line-formula`,
    );

    assert.equal(
      refineInverseSyncTarget(
        twoColRightSpans([
          { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str: 'The theorem holds.', left: 342, top: 84, width: 88, height: 10, baselineY: 92, hasEOL: true },
        ]),
        354,
        77,
        src,
        lineNo,
        {
          syncTexLinePages: [5, 6],
          getSyncTexLinePages: () => [5, 6],
          syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
        },
      ).matchQuality,
      'fallback',
      `${label}-unrelated-next-para`,
    );

    const wrappedPos = refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete. The last', left: 342, top: 72, width: 120, height: 10, baselineY: 80, hasEOL: true },
          { str: 'part is on', left: 342, top: 84, width: 52, height: 10, baselineY: 92, hasEOL: true },
          { str: 'x = 1', left: 72, top: 720, width: 30, height: 10, baselineY: 728, hasEOL: true },
        ],
      },
      354,
      77,
      src,
      lineNo,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 124, height: 24 }],
      },
    );
    assert.equal(wrappedPos.line, lineNo, `${label}-wrapped-pos`);
    assert.equal(fleqnLine3.slice(wrappedPos.fromCol, wrappedPos.toCol), 'Proof', `${label}-wrapped-pos`);
    assert.equal(wrappedPos.matchQuality, 'context', `${label}-wrapped-pos`);
  }

  // Cross-file main.tex [fleqn] + chapter.tex without any \newlength declarations
  const crossFleqnChapter = '\\[\\opaqueMacro\\]\\newpage Proof complete. The last part is on page six.';
  const crossFleqnInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: '\\documentclass[twocolumn,fleqn]{article}\n\\input{chapter}' },
      { path: 'chapter.tex', text: crossFleqnChapter },
    ],
    'main.tex',
    'chapter.tex',
    1,
  );
  assert.equal(crossFleqnInfo.isFleqn, true);
  assert.equal(
    refineInverseSyncTarget(
      twoColRightSpans([
        { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
      ]),
      354,
      77,
      crossFleqnChapter,
      1,
      {
        declaredLengthMacros: crossFleqnInfo.declaredLengthMacros,
        declaredGlueMacros: crossFleqnInfo.declaredGlueMacros,
        isFleqn: crossFleqnInfo.isFleqn,
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
      },
    ).matchQuality,
    'fallback',
  );

  // Equation tag on the clicked baseline rejects natural wrap even in non-fleqn
  for (const [tagLabel, tagSrc] of [
    ['bracket-tag', ['\\documentclass[twocolumn]{article}', '\\begin{document}', fleqnLine3, '\\end{document}'].join('\n')],
    [
      'equation-tag',
      [
        '\\documentclass[twocolumn]{article}',
        '\\begin{document}',
        '\\begin{equation}\\opaqueMacro\\end{equation}\\newpage Proof complete. The last part is on page six.',
        '\\end{document}',
      ].join('\n'),
    ],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        twoColRightSpans([
          { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
          { str: '(1)', left: 530, top: 72, width: 16, height: 10, baselineY: 80, hasEOL: true },
        ]),
        354,
        77,
        tagSrc,
        3,
        {
          syncTexLinePages: [5, 6],
          getSyncTexLinePages: () => [5, 6],
          syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
        },
      ).matchQuality,
      'fallback',
      tagLabel,
    );
  }

  // flalign*, wide single-line non-fleqn formula, and \usepackage[draft]{fleqn}
  assert.equal(
    refineInverseSyncTarget(
      twoColRightSpans([
        { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
      ]),
      354,
      77,
      [
        '\\documentclass[twocolumn]{article}',
        '\\begin{document}',
        '\\begin{flalign*}\\opaqueMacro\\end{flalign*}\\newpage Proof complete. The last part is on page six.',
        '\\end{document}',
      ].join('\n'),
      3,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
      },
    ).matchQuality,
    'fallback',
    'flalign-flush-left',
  );
  assert.equal(
    refineInverseSyncTarget(
      twoColRightSpans([
        { str: 'Proof complete. Wide formula padding here.', left: 342, top: 72, width: 175, height: 10, baselineY: 80, hasEOL: true },
      ]),
      354,
      77,
      ['\\documentclass[twocolumn]{article}', '\\begin{document}', fleqnLine3, '\\end{document}'].join('\n'),
      3,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 180, height: 12 }],
      },
    ).matchQuality,
    'fallback',
    'wide-non-fleqn-single-line',
  );
  assert.equal(
    refineInverseSyncTarget(
      twoColRightSpans([
        { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
      ]),
      354,
      77,
      ['\\documentclass[twocolumn]{article}', '\\usepackage[draft]{fleqn}', '\\begin{document}', fleqnLine3, '\\end{document}'].join('\n'),
      4,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
      },
    ).matchQuality,
    'fallback',
    'usepackage-draft-fleqn',
  );

  // Symmetric side === 'before' under fleqn
  const fleqnBeforeSrc = [
    '\\documentclass[twocolumn,fleqn]{article}',
    '\\setlength{\\mathindent}{0pt}',
    '\\begin{document}',
    'Continuation from page 5. Proof complete. The final check.\\newpage \\[\\opaqueMacro\\]',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 6,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Right col note.', left: 342, top: 72, width: 68, height: 10, baselineY: 80, hasEOL: true },
        ],
      },
      85,
      77,
      fleqnBeforeSrc,
      4,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 70, top: 71, width: 74, height: 12 }],
      },
    ).matchQuality,
    'fallback',
  );
  const fleqnBeforeWrapPos = refineInverseSyncTarget(
    {
      pageNum: 6,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Proof complete. The', left: 72, top: 72, width: 92, height: 10, baselineY: 80, hasEOL: false },
        { str: 'x = 1', left: 342, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'final check.', left: 72, top: 84, width: 58, height: 10, baselineY: 92, hasEOL: true },
        { str: 'Right col note.', left: 342, top: 102, width: 68, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    77,
    fleqnBeforeSrc,
    4,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
      syncTexLineRects: [{ left: 70, top: 71, width: 96, height: 24 }],
    },
  );
  assert.equal(fleqnBeforeWrapPos.line, 4);
  assert.equal(fleqnBeforeWrapPos.matchQuality, 'context');

  // #2 (M2): Read-only dimension operands (e.g. \lastkern) consume plus/minus stretch instead of early termination
  for (const [label, dimenRhsSrc] of [
    ['parskip-eq-lastkern', '\\[x=1\\]\\newpage\\parskip=\\lastkern plus 1pt\\newpage Proof complete.'],
    ['parskip-noeq-lastkern', '\\[x=1\\]\\newpage\\parskip \\lastkern plus 1pt\\newpage Proof complete.'],
    ['parskip-eq-pagetotal', '\\[x=1\\]\\newpage\\parskip=\\pagetotal plus 1pt\\newpage Proof complete.'],
    ['parskip-eq-prevdepth', '\\[x=1\\]\\newpage\\parskip=\\prevdepth plus 1pt\\newpage Proof complete.'],
    ['parskip-eq-maxdepth', '\\[x=1\\]\\newpage\\parskip=\\maxdepth plus 1pt\\newpage Proof complete.'],
    ['parskip-2lastkern', '\\[x=1\\]\\newpage\\parskip=2\\lastkern plus 1pt\\newpage Proof complete.'],
    ['parskip-lastkern-thedim', '\\[x=1\\]\\newpage\\parskip=\\lastkern plus \\the\\dimen0\\newpage Proof complete.'],
    ['advance-parskip-lastkern', '\\[x=1\\]\\newpage\\advance\\parskip by \\lastkern plus 1pt\\newpage Proof complete.'],
    ['skip0-eq-lastkern', '\\[x=1\\]\\newpage\\skip0=\\lastkern plus 1pt\\newpage Proof complete.'],
    ['parskip-0pt-plus-lastkern-minus', '\\[x=1\\]\\newpage\\parskip=0pt plus \\lastkern minus \\pagedepth\\newpage Proof complete.'],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(5), 85, 77, dimenRhsSrc, 1, {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      }).matchQuality,
      'fallback',
      `${label}-p5`,
    );
    const invP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, dimenRhsSrc, 1, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    });
    assert.equal(dimenRhsSrc.slice(invP6.fromCol, invP6.toCol), 'Proof', `${label}-p6`);
    assert.equal(invP6.matchQuality, 'exact', `${label}-p6`);
  }

  for (const [label, glueRhsSrc] of [
    ['parskip-eq-lastskip', '\\[x=1\\]\\newpage\\parskip=\\lastskip plus \\the\\dimen0\\newpage Proof complete.'],
    ['parskip-eq-baselineskip', '\\[x=1\\]\\newpage\\parskip=\\baselineskip plus \\the\\dimen0\\newpage Proof complete.'],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(6), 85, 77, glueRhsSrc, 1, {
        syncTexLinePages: [5, 6, 7],
        getSyncTexLinePages: () => [5, 6, 7],
      }).matchQuality,
      'fallback',
      `${label}-p6`,
    );
    const invP7 = refineInverseSyncTarget(singleProofPage(7), 85, 77, glueRhsSrc, 1, {
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    });
    assert.equal(glueRhsSrc.slice(invP7.fromCol, invP7.toCol), 'Proof', `${label}-p7`);
    assert.equal(invP7.matchQuality, 'exact', `${label}-p7`);
  }

  // #3 (M3): Group-local register redefinitions restore length types at group exit across project traversal
  const grpRestoreChap = '\\[x=1\\]\\newpage\\mygap=0pt plus 1pt\\newpage Proof complete.';
  for (const [label, mainText] of [
    ['brace-dimendef', '\\newlength\\mygap\n{\\dimendef\\mygap=0}\n\\input{chapter}'],
    ['begingroup-dimendef', '\\newlength\\mygap\n\\begingroup\\dimendef\\mygap=0\\endgroup\n\\input{chapter}'],
    ['bgroup-dimendef', '\\newlength\\mygap\n\\bgroup\\dimendef\\mygap=0\\egroup\n\\input{chapter}'],
    ['env-dimendef', '\\newlength\\mygap\n\\begin{quote}\\dimendef\\mygap=0\\end{quote}\n\\input{chapter}'],
    ['brace-let-parindent', '\\newlength\\mygap\n{\\let\\mygap\\parindent}\n\\input{chapter}'],
    ['brace-countdef', '\\newlength\\mygap\n{\\countdef\\mygap=0}\n\\input{chapter}'],
  ]) {
    const files = [
      { path: 'main.tex', text: mainText },
      { path: 'chapter.tex', text: grpRestoreChap },
    ];
    const leg = extractProjectDeclaredLengthMacros(files, 'main.tex', 'chapter.tex', 1);
    const info = extractProjectDeclaredLengthInfo(files, 'main.tex', 'chapter.tex', 1);
    for (const [optName, optObj] of [
      ['legacy', { declaredLengthMacros: leg }],
      ['explicit', { declaredLengthMacros: info.declaredLengthMacros, declaredGlueMacros: info.declaredGlueMacros }],
    ]) {
      assert.equal(
        refineInverseSyncTarget(singleProofPage(5), 85, 77, grpRestoreChap, 1, {
          ...optObj,
          syncTexLinePages: [5, 6],
          getSyncTexLinePages: () => [5, 6],
        }).matchQuality,
        'fallback',
        `${label}-${optName}-p5`,
      );
      const invP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, grpRestoreChap, 1, {
        ...optObj,
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      });
      assert.equal(invP6.matchQuality, 'exact', `${label}-${optName}-p6`);
      assert.equal(grpRestoreChap.slice(invP6.fromCol, invP6.toCol), 'Proof', `${label}-${optName}-p6`);
    }
  }

  // Single-file local group restoration
  const singleFileGrpSrc = '\\newlength\\mygap\n{\\dimendef\\mygap=0}\n' + grpRestoreChap;
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, singleFileGrpSrc, 3, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'exact',
  );

  // Restoring dimen after temporary \skipdef
  const restoreDimenChap = '\\[x=1\\]\\newpage\\mydim=0pt plus \\the\\dimen0\\newpage Proof complete.';
  const restoreDimenInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: '\\newdimen\\mydim\n{\\skipdef\\mydim=0}\n\\input{chapter}' },
      { path: 'chapter.tex', text: restoreDimenChap },
    ],
    'main.tex',
    'chapter.tex',
    1,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, restoreDimenChap, 1, {
      declaredLengthMacros: restoreDimenInfo.declaredLengthMacros,
      declaredGlueMacros: restoreDimenInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'fallback',
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(7), 85, 77, restoreDimenChap, 1, {
      declaredLengthMacros: restoreDimenInfo.declaredLengthMacros,
      declaredGlueMacros: restoreDimenInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'exact',
  );

  // Open group or \global redefinition DOES change target type to dimen
  const activeDimenChap = '\\[x=1\\]\\newpage\\mygap=0pt plus \\the\\dimen0\\newpage Proof complete.';
  for (const [label, mainText] of [
    ['open-group', '\\newlength\\mygap\n{\\dimendef\\mygap=0\n\\input{chapter}\n}'],
    ['global-dimendef', '\\newlength\\mygap\n{\\global\\dimendef\\mygap=0}\n\\input{chapter}'],
  ]) {
    const activeInfo = extractProjectDeclaredLengthInfo(
      [
        { path: 'main.tex', text: mainText },
        { path: 'chapter.tex', text: activeDimenChap },
      ],
      'main.tex',
      'chapter.tex',
      1,
    );
    assert.equal(
      refineInverseSyncTarget(singleProofPage(6), 85, 77, activeDimenChap, 1, {
        declaredLengthMacros: activeInfo.declaredLengthMacros,
        declaredGlueMacros: activeInfo.declaredGlueMacros,
        syncTexLinePages: [5, 6, 7],
        getSyncTexLinePages: () => [5, 6, 7],
      }).matchQuality,
      'fallback',
      `${label}-p6`,
    );
    assert.equal(
      refineInverseSyncTarget(singleProofPage(7), 85, 77, activeDimenChap, 1, {
        declaredLengthMacros: activeInfo.declaredLengthMacros,
        declaredGlueMacros: activeInfo.declaredGlueMacros,
        syncTexLinePages: [5, 6, 7],
        getSyncTexLinePages: () => [5, 6, 7],
      }).matchQuality,
      'exact',
      `${label}-p7`,
    );
  }

  // #4 (M4): Off-page mappings attributable to pre-opener or post-closer external prose do not evict genuine equation rows
  const preProseSharedSrc = [
    'Earlier prose ending on page 4. \\begin{align*} a &= b \\\\ x &= 1 \\end{align*}',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const p5BothEqPage = {
    pageNum: 5,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'a = b', left: 260, top: 42, width: 30, height: 10, baselineY: 50, hasEOL: true },
      { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
      { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
    ],
  };
  assert.equal(
    refineInverseSyncTarget(p5BothEqPage, 85, 107, preProseSharedSrc, 2, {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 1 ? [4, 5] : [5, 6]),
    }).matchQuality,
    'fallback',
    'pre-opener-prose-p45',
  );

  // Symmetric post-closer prose on same line
  const postProseSharedSrc = [
    'Tail text.\\ifnum\\flag=0\\newpage\\fi Proof complete.\\ifnum\\flag=1\\newpage\\fi \\[\\opaqueMacro\\]',
    '\\begin{align*} a &= b \\\\ x &= 1 \\end{align*} Later prose on page 6.',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str: 'a = b', left: 260, top: 102, width: 30, height: 10, baselineY: 110, hasEOL: true },
          { str: 'x = 1', left: 260, top: 132, width: 30, height: 10, baselineY: 140, hasEOL: true },
        ],
      },
      85,
      77,
      postProseSharedSrc,
      1,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: (ln) => (ln === 2 ? [5, 6] : [4, 5]),
      },
    ).matchQuality,
    'fallback',
    'post-closer-prose-p56',
  );

  // Non-renderable formatting wrapper {\small ...} STILL excludes off-page row
  const smallWrapSrc = [
    '{\\small \\begin{align*} a &= b \\displaybreak[4]\\\\ x &= 1 \\end{align*}}',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const invSmallWrap = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'a = b', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    smallWrapSrc,
    2,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 1 ? [4, 5] : [5, 6]),
    },
  );
  assert.equal(invSmallWrap.matchQuality, 'context');

  // Partial attribution: ext.before explains p.4 while p.6 still forces later row exclusion
  const partialAttrSrc = [
    'Earlier prose. \\begin{align*} a &= b \\\\ c &= d \\displaybreak[4]\\\\ x &= 1 \\end{align*}',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  const invPartialAttr = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    107,
    partialAttrSrc,
    2,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: (ln) => (ln === 1 ? [4, 5, 6] : [5, 6]),
    },
  );
  assert.equal(invPartialAttr.matchQuality, 'context');

  // #5 (M5): Lowercase inch abbreviation in number-unit context is treated as math-only while wrapped/prose 'in' stays prose
  const twoColOpaqueRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, unitSpans] of [
    ['unit-in-bare', [{ str: 'L = 10 in', left: 395, top: 92, width: 52, height: 10, baselineY: 100, hasEOL: true }]],
    ['unit-in-period', [{ str: 'L = 10 in.', left: 395, top: 92, width: 55, height: 10, baselineY: 100, hasEOL: true }]],
    ['unit-in-comma', [{ str: 'L = 10 in, W = 20 in', left: 395, top: 92, width: 92, height: 10, baselineY: 100, hasEOL: true }]],
    [
      'unit-in-stacked',
      [
        { str: 'L = 10 in', left: 395, top: 92, width: 52, height: 10, baselineY: 100, hasEOL: true },
        { str: 'W = 20 in', left: 395, top: 104, width: 55, height: 10, baselineY: 112, hasEOL: true },
      ],
    ],
    ['unit-in-per-s', [{ str: 'v = 10 in/s', left: 395, top: 92, width: 60, height: 10, baselineY: 100, hasEOL: true }]],
    ['unit-in-sq', [{ str: 'A = 10 in\u00b2', left: 395, top: 92, width: 58, height: 10, baselineY: 100, hasEOL: true }]],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        {
          pageNum: 1,
          viewportWidth: 600,
          viewportHeight: 800,
          spans: [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
            ...unitSpans,
          ],
        },
        405,
        77,
        twoColOpaqueRightSrc,
        3,
      ).matchQuality,
      'fallback',
      label,
    );
  }

  const twoColRealRightSrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, proseSpans] of [
    [
      'prose-in-wrapped',
      [
        { str: 'n = 2 in', left: 375, top: 92, width: 42, height: 10, baselineY: 100, hasEOL: true },
        { str: 'the limit.', left: 375, top: 104, width: 48, height: 10, baselineY: 112, hasEOL: true },
      ],
    ],
    ['prose-in-R', [{ str: 'n = 2 in R', left: 375, top: 92, width: 52, height: 10, baselineY: 100, hasEOL: true }]],
    ['prose-in-interval', [{ str: 'n = 2 in [0, 1]', left: 375, top: 92, width: 68, height: 10, baselineY: 100, hasEOL: true }]],
    ['prose-in-sentence', [{ str: 'n = 2 in the case.', left: 375, top: 92, width: 82, height: 10, baselineY: 100, hasEOL: true }]],
  ]) {
    const invProse = refineInverseSyncTarget(
      {
        pageNum: 2,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 375, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          ...proseSpans,
        ],
      },
      385,
      77,
      twoColRealRightSrc,
      3,
    );
    assert.equal(invProse.line, 3, label);
    assert.equal(twoColRealRightSrc.split('\n')[2].slice(invProse.fromCol, invProse.toCol), 'Proof', label);
    assert.equal(invProse.matchQuality, 'exact', label);
  }
});

test('synctex-text: Round-38 review fixes (#1, #2, #3, #4, #5, #6, #7)', () => {
  const singleProofPage = (pageNum) => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
    ],
  });

  // #1 (M1): Two-row aligned fleqn opaque display cannot masquerade as wrapped prose when opposite column lacks formula;
  // genuine 1-line wrapped prose succeeds when opposite column displays the unexplained formula
  const alignFleqnSrc = [
    '\\documentclass[twocolumn,fleqn]{article}',
    '\\setlength{\\mathindent}{0pt}',
    '\\begin{document}',
    '\\begin{align*}\\opaqueMacro\\end{align*}\\newpage Proof complete. Continuation onto page six.',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Continuation onto', left: 342, top: 84, width: 78, height: 10, baselineY: 92, hasEOL: true },
        ],
      },
      354,
      77,
      alignFleqnSrc,
      4,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 84, height: 24 }],
      },
    ).matchQuality,
    'fallback',
    'fleqn-two-row-align-prose-only-left',
  );

  // Earlier explained display in left column does not supply false opposite-column evidence
  const earlierExplainedFleqnSrc = [
    '\\documentclass[twocolumn,fleqn]{article}',
    '\\setlength{\\mathindent}{0pt}',
    '\\begin{document}',
    '\\[y = 2\\]',
    '\\begin{align*}\\opaqueMacro\\end{align*}\\newpage Proof complete. Continuation onto page six.',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Continuation onto', left: 342, top: 84, width: 78, height: 10, baselineY: 92, hasEOL: true },
          { str: 'y = 2', left: 72, top: 720, width: 30, height: 10, baselineY: 728, hasEOL: true },
        ],
      },
      354,
      77,
      earlierExplainedFleqnSrc,
      5,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 84, height: 24 }],
      },
    ).matchQuality,
    'fallback',
    'fleqn-earlier-display-explained-in-left',
  );

  // Genuine 1-line wrapped prose in fleqn right column with visible formula at bottom of left column
  const oneLineFleqnWrap = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
        { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
        { str: 'x = 1', left: 72, top: 720, width: 30, height: 10, baselineY: 728, hasEOL: true },
      ],
    },
    354,
    77,
    alignFleqnSrc,
    4,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
      syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
    },
  );
  assert.equal(oneLineFleqnWrap.line, 4);
  assert.equal(alignFleqnSrc.split('\n')[3].slice(oneLineFleqnWrap.fromCol, oneLineFleqnWrap.toCol), 'Proof');
  assert.equal(oneLineFleqnWrap.matchQuality, 'context');

  // Symmetric side === 'before' under fleqn
  const alignFleqnBeforeSrc = [
    '\\documentclass[twocolumn,fleqn]{article}',
    '\\setlength{\\mathindent}{0pt}',
    '\\begin{document}',
    'Earlier prose. Proof complete. Final note.\\newpage \\begin{align*}\\opaqueMacro\\end{align*}',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 6,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Right col note.', left: 342, top: 72, width: 68, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Final note.', left: 72, top: 84, width: 52, height: 10, baselineY: 92, hasEOL: true },
        ],
      },
      85,
      77,
      alignFleqnBeforeSrc,
      4,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 70, top: 71, width: 74, height: 24 }],
      },
    ).matchQuality,
    'fallback',
    'fleqn-before-two-row-align-prose-only-right',
  );
  const oneLineBeforeWrap = refineInverseSyncTarget(
    {
      pageNum: 6,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: false },
        { str: 'x = 1', left: 342, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Right col note.', left: 342, top: 102, width: 68, height: 10, baselineY: 110, hasEOL: true },
      ],
    },
    85,
    77,
    alignFleqnBeforeSrc,
    4,
    {
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
      syncTexLineRects: [{ left: 70, top: 71, width: 74, height: 12 }],
    },
  );
  assert.equal(oneLineBeforeWrap.matchQuality, 'context');

  // #2 (M2): Mid-file \input updating register type replays in place at source position
  const mainWithMidInput = [
    '\\newdimen\\mygap',
    '\\input{defs}',
    '\\[x=1\\]\\newpage\\mygap=0pt plus 1pt\\newpage Proof complete.',
  ].join('\n');
  const midInputFiles = [
    { path: 'main.tex', text: mainWithMidInput },
    { path: 'defs.tex', text: '\\global\\let\\mygap\\parskip' },
  ];
  const midInputInfo = extractProjectDeclaredLengthInfo(midInputFiles, 'main.tex', 'main.tex', 3);
  const midInputLegacy = extractProjectDeclaredLengthMacros(midInputFiles, 'main.tex', 'main.tex', 3);
  for (const [optName, optObj] of [
    ['info', { declaredLengthMacros: midInputInfo.declaredLengthMacros, declaredGlueMacros: midInputInfo.declaredGlueMacros }],
    ['legacy', { declaredLengthMacros: midInputLegacy }],
  ]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(5), 85, 77, mainWithMidInput, 3, {
        ...optObj,
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      }).matchQuality,
      'fallback',
      `mid-input-glue-${optName}-p5`,
    );
    const invP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, mainWithMidInput, 3, {
      ...optObj,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    });
    assert.equal(invP6.matchQuality, 'exact', `mid-input-glue-${optName}-p6`);
    assert.equal(mainWithMidInput.split('\n')[2].slice(invP6.fromCol, invP6.toCol), 'Proof', `mid-input-glue-${optName}-p6`);
  }

  // Group-local \input without \global restores original dimen type after }
  const scopedMidInputMain = [
    '\\newdimen\\mygap',
    '{\\input{defs_local}}',
    '\\[x=1\\]\\newpage\\mygap=0pt plus 1pt\\newpage Proof complete.',
  ].join('\n');
  const scopedMidInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: scopedMidInputMain },
      { path: 'defs_local.tex', text: '\\let\\mygap\\parskip' },
    ],
    'main.tex',
    'main.tex',
    3,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, scopedMidInputMain, 3, {
      declaredLengthMacros: scopedMidInfo.declaredLengthMacros,
      declaredGlueMacros: scopedMidInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'fallback',
    'scoped-mid-input-p6',
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(7), 85, 77, scopedMidInputMain, 3, {
      declaredLengthMacros: scopedMidInfo.declaredLengthMacros,
      declaredGlueMacros: scopedMidInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'exact',
    'scoped-mid-input-p7',
  );

  // \global\let inside braced \input persists; glue->dimen \input reveals plus 1pt
  const reverseMidInputMain = [
    '\\newlength\\mygap',
    '\\input{make_dimen}',
    '\\[x=1\\]\\newpage\\mygap=0pt plus 1pt\\newpage Proof complete.',
  ].join('\n');
  const reverseMidInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: reverseMidInputMain },
      { path: 'make_dimen.tex', text: '\\global\\let\\mygap\\parindent' },
    ],
    'main.tex',
    'main.tex',
    3,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, reverseMidInputMain, 3, {
      declaredLengthMacros: reverseMidInfo.declaredLengthMacros,
      declaredGlueMacros: reverseMidInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'fallback',
    'reverse-mid-input-p6',
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(7), 85, 77, reverseMidInputMain, 3, {
      declaredLengthMacros: reverseMidInfo.declaredLengthMacros,
      declaredGlueMacros: reverseMidInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'exact',
    'reverse-mid-input-p7',
  );

  // #3 (M3): Local fleqn flag inside a group containing \input does not leak after group closes
  const scopedFleqnMain = [
    '\\documentclass[twocolumn]{article}',
    '\\usepackage{amsmath}',
    '\\makeatletter',
    '{\\@fleqntrue\\input{settings}}',
    '\\makeatother',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete. Continuation onto page six.',
    '\\end{document}',
  ].join('\n');
  const scopedFleqnInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: scopedFleqnMain },
      { path: 'settings.tex', text: '\\relax' },
    ],
    'main.tex',
    'main.tex',
    7,
  );
  assert.equal(scopedFleqnInfo.isFleqn, false);
  const scopedFleqnRes = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
        { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
      ],
    },
    354,
    77,
    scopedFleqnMain,
    7,
    {
      declaredLengthMacros: scopedFleqnInfo.declaredLengthMacros,
      declaredGlueMacros: scopedFleqnInfo.declaredGlueMacros,
      isFleqn: scopedFleqnInfo.isFleqn,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
      syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
    },
  );
  assert.equal(scopedFleqnRes.line, 7);
  assert.equal(scopedFleqnRes.matchQuality, 'context');

  // Control: \global\@fleqntrue in settings.tex DOES persist
  const globalFleqnInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: scopedFleqnMain },
      { path: 'settings.tex', text: '\\global\\@fleqntrue' },
    ],
    'main.tex',
    'main.tex',
    7,
  );
  assert.equal(globalFleqnInfo.isFleqn, true);
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
        ],
      },
      354,
      77,
      scopedFleqnMain,
      7,
      {
        declaredLengthMacros: globalFleqnInfo.declaredLengthMacros,
        declaredGlueMacros: globalFleqnInfo.declaredGlueMacros,
        isFleqn: globalFleqnInfo.isFleqn,
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
      },
    ).matchQuality,
    'fallback',
  );

  // Control: {\@fleqntrue\input{chapter}} DOES apply isFleqn inside chapter.tex itself
  const insideGroupFleqnMain = [
    '\\documentclass[twocolumn]{article}',
    '\\usepackage{amsmath}',
    '\\makeatletter',
    '{\\@fleqntrue\\input{chapter}}',
    '\\makeatother',
    '\\begin{document}',
    '\\end{document}',
  ].join('\n');
  const insideGroupChapter = '\\[\\opaqueMacro\\]\\newpage Proof complete. Continuation onto page six.';
  const insideGroupFleqnInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: insideGroupFleqnMain },
      { path: 'chapter.tex', text: insideGroupChapter },
    ],
    'main.tex',
    'chapter.tex',
    1,
  );
  assert.equal(insideGroupFleqnInfo.isFleqn, true);
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
        ],
      },
      354,
      77,
      insideGroupChapter,
      1,
      {
        declaredLengthMacros: insideGroupFleqnInfo.declaredLengthMacros,
        declaredGlueMacros: insideGroupFleqnInfo.declaredGlueMacros,
        isFleqn: insideGroupFleqnInfo.isFleqn,
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
      },
    ).matchQuality,
    'fallback',
  );

  // #4 (M4): Live \let bindings take precedence over built-in glue/dimen tables
  for (const [label, src, expectPlusConsumed] of [
    ['let-baselineskip-parindent', '\\let\\baselineskip\\parindent\n\\[x=1\\]\\newpage\\parskip=\\baselineskip plus 1pt\\newpage Proof complete.', true],
    ['advance-baselineskip-parindent', '\\let\\baselineskip\\parindent\n\\[x=1\\]\\newpage\\advance\\parskip by \\baselineskip plus 1pt\\newpage Proof complete.', true],
    ['let-parindent-parskip', '\\let\\parindent\\parskip\n\\[x=1\\]\\newpage\\parindent=0pt plus 1pt\\newpage Proof complete.', true],
    ['let-parskip-parindent', '\\let\\parskip\\parindent\n\\[x=1\\]\\newpage\\parskip=0pt plus 1pt\\newpage Proof complete.', false],
    ['scoped-let-baselineskip-restores', '{\\let\\baselineskip\\parindent}\n\\[x=1\\]\\newpage\\parskip=\\baselineskip plus 1pt\\newpage Proof complete.', false],
  ]) {
    const lineNo = 2;
    const lineText = src.split('\n')[1];
    if (expectPlusConsumed) {
      assert.equal(
        refineInverseSyncTarget(singleProofPage(5), 85, 77, src, lineNo, {
          syncTexLinePages: [5, 6],
          getSyncTexLinePages: () => [5, 6],
        }).matchQuality,
        'fallback',
        `${label}-p5`,
      );
      const invP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, src, lineNo, {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      });
      assert.equal(invP6.matchQuality, 'exact', `${label}-p6`);
      assert.equal(lineText.slice(invP6.fromCol, invP6.toCol), 'Proof', `${label}-p6`);
    } else {
      assert.equal(
        refineInverseSyncTarget(singleProofPage(6), 85, 77, src, lineNo, {
          syncTexLinePages: [5, 6, 7],
          getSyncTexLinePages: () => [5, 6, 7],
        }).matchQuality,
        'fallback',
        `${label}-p6`,
      );
      const invP7 = refineInverseSyncTarget(singleProofPage(7), 85, 77, src, lineNo, {
        syncTexLinePages: [5, 6, 7],
        getSyncTexLinePages: () => [5, 6, 7],
      });
      assert.equal(invP7.matchQuality, 'exact', `${label}-p7`);
      assert.equal(lineText.slice(invP7.fromCol, invP7.toCol), 'Proof', `${label}-p7`);
    }
  }

  // \let\parskip\relax clears register behavior cleanly without hiding =0pt
  const letRelaxSrc = '\\let\\parskip\\relax\n\\[x=1\\]\\newpage\\parskip=0pt\\newpage Proof complete.';
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, letRelaxSrc, 2, {
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'fallback',
    'let-parskip-relax-p6',
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(7), 85, 77, letRelaxSrc, 2, {
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'exact',
    'let-parskip-relax-p7',
  );

  // Cross-file \let override propagates into chapter.tex
  const crossLetChap = '\\[x=1\\]\\newpage\\parskip=\\baselineskip plus 1pt\\newpage Proof complete.';
  const crossLetInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: '\\let\\baselineskip\\parindent\n\\input{chapter}' },
      { path: 'chapter.tex', text: crossLetChap },
    ],
    'main.tex',
    'chapter.tex',
    1,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, crossLetChap, 1, {
      declaredLengthMacros: crossLetInfo.declaredLengthMacros,
      declaredGlueMacros: crossLetInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'exact',
    'cross-let-baselineskip-parindent',
  );

  // #5 (M5): Glue scanner consumes \fontdimen and e-TeX multi-operand dimen RHS before stretch/shrink
  for (const [label, fontdimenSrc, expectConsumed] of [
    ['parskip-eq-fontdimen', '\\[x=1\\]\\newpage\\parskip=\\fontdimen2\\font plus 1pt\\newpage Proof complete.', true],
    ['parskip-noeq-fontdimen', '\\[x=1\\]\\newpage\\parskip \\fontdimen2\\font plus 1pt\\newpage Proof complete.', true],
    ['spaceskip-full-fontdimen', '\\[x=1\\]\\newpage\\spaceskip=\\fontdimen2\\font plus \\fontdimen3\\font minus \\fontdimen4\\font\\newpage Proof complete.', true],
    ['parskip-fontdimen-textfont', '\\[x=1\\]\\newpage\\parskip=\\fontdimen2\\textfont0 plus 1pt\\newpage Proof complete.', true],
    ['parskip-2fontdimen', '\\[x=1\\]\\newpage\\parskip=2\\fontdimen2\\font plus 1pt\\newpage Proof complete.', true],
    ['advance-parskip-fontdimen', '\\[x=1\\]\\newpage\\advance\\parskip by \\fontdimen2\\font plus 1pt\\newpage Proof complete.', true],
    ['skip0-fontdimen', '\\[x=1\\]\\newpage\\skip0=\\fontdimen2\\font plus 1pt\\newpage Proof complete.', true],
    ['dimexpr-fontdimen', '\\[x=1\\]\\newpage\\parskip=\\dimexpr\\fontdimen2\\font\\relax plus 1pt\\newpage Proof complete.', true],
    ['fontcharwd-backtick', '\\[x=1\\]\\newpage\\parskip=\\fontcharwd\\font`a plus 1pt\\newpage Proof complete.', true],
    ['gluestretch-baselineskip', '\\[x=1\\]\\newpage\\parskip=\\gluestretch\\baselineskip plus 1pt\\newpage Proof complete.', true],
    ['parindent-fontdimen-neg', '\\[x=1\\]\\newpage\\parindent=\\fontdimen2\\font plus 1pt\\newpage Proof complete.', false],
    ['mutoglue-complete-neg', '\\[x=1\\]\\newpage\\parskip=\\mutoglue\\thinmuskip plus 1pt\\newpage Proof complete.', false],
  ]) {
    if (expectConsumed) {
      assert.equal(
        refineInverseSyncTarget(singleProofPage(5), 85, 77, fontdimenSrc, 1, {
          syncTexLinePages: [5, 6],
          getSyncTexLinePages: () => [5, 6],
        }).matchQuality,
        'fallback',
        `${label}-p5`,
      );
      const invP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, fontdimenSrc, 1, {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      });
      assert.equal(invP6.matchQuality, 'exact', `${label}-p6`);
      assert.equal(fontdimenSrc.slice(invP6.fromCol, invP6.toCol), 'Proof', `${label}-p6`);
    } else {
      assert.equal(
        refineInverseSyncTarget(singleProofPage(6), 85, 77, fontdimenSrc, 1, {
          syncTexLinePages: [5, 6, 7],
          getSyncTexLinePages: () => [5, 6, 7],
        }).matchQuality,
        'fallback',
        `${label}-p6`,
      );
      const invP7 = refineInverseSyncTarget(singleProofPage(7), 85, 77, fontdimenSrc, 1, {
        syncTexLinePages: [5, 6, 7],
        getSyncTexLinePages: () => [5, 6, 7],
      });
      assert.equal(invP7.matchQuality, 'exact', `${label}-p7`);
      assert.equal(fontdimenSrc.slice(invP7.fromCol, invP7.toCol), 'Proof', `${label}-p7`);
    }
  }

  // #6 (M6): Uncertain opaque row on shared line cannot consume ordered/uncorroborated current-page display
  const preludeOpaqueRowSrc = [
    'Prelude. \\begin{align*} \\otherMacro &= b \\displaybreak[4]\\\\ x &= 1\\end{align*}',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  for (const [label, spans, expected] of [
    [
      'x1-above-y2',
      [
        { str: 'x = 1', left: 260, top: 42, width: 30, height: 10, baselineY: 50, hasEOL: true },
        { str: 'y = 2', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
      'context',
    ],
    [
      'x1-above-ab-order-violation',
      [
        { str: 'x = 1', left: 260, top: 42, width: 30, height: 10, baselineY: 50, hasEOL: true },
        { str: 'a = b', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
      'context',
    ],
    [
      'unmatched-later-row-no-x1',
      [
        { str: 'y = 2', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
      'context',
    ],
    [
      'both-rows-legitimately-on-p5-neg',
      [
        { str: 'c = d', left: 260, top: 42, width: 30, height: 10, baselineY: 50, hasEOL: true },
        { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
        { str: 'Proof complete.', left: 72, top: 102, width: 70, height: 10, baselineY: 110, hasEOL: true },
      ],
      'fallback',
    ],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        { pageNum: 5, viewportWidth: 600, viewportHeight: 800, spans },
        85,
        107,
        preludeOpaqueRowSrc,
        2,
        {
          syncTexLinePages: [5, 6],
          getSyncTexLinePages: (ln) => (ln === 1 ? [4, 5] : [5, 6]),
        },
      ).matchQuality,
      expected,
      label,
    );
  }

  // Symmetric side === 'before' with Postlude. and [5, 6]
  const postludeOpaqueRowSrc = [
    'Tail text.\\ifnum\\flag=0\\newpage\\fi Proof complete.\\ifnum\\flag=1\\newpage\\fi \\[\\opaqueMacro\\]',
    '\\begin{align*} x &= 1 \\displaybreak[4]\\\\ \\otherMacro &= b \\end{align*} Postlude.',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str: 'y = 2', left: 260, top: 102, width: 30, height: 10, baselineY: 110, hasEOL: true },
          { str: 'x = 1', left: 260, top: 132, width: 30, height: 10, baselineY: 140, hasEOL: true },
        ],
      },
      85,
      77,
      postludeOpaqueRowSrc,
      1,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: (ln) => (ln === 2 ? [5, 6] : [4, 5]),
      },
    ).matchQuality,
    'context',
    'postlude-before-order-preserved',
  );
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Proof complete.', left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str: 'x = 1', left: 260, top: 102, width: 30, height: 10, baselineY: 110, hasEOL: true },
          { str: 'c = d', left: 260, top: 132, width: 30, height: 10, baselineY: 140, hasEOL: true },
        ],
      },
      85,
      77,
      postludeOpaqueRowSrc,
      1,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: (ln) => (ln === 2 ? [5, 6] : [4, 5]),
      },
    ).matchQuality,
    'fallback',
    'postlude-before-both-on-p5-neg',
  );

  // #7 (M7): Page-boundary lowercase 'in' / 'au' preserves ambiguity as wrapped prose unless independent unit evidence exists
  const realBoundarySrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, str, top] of [
    ['real-in-last-line-mid', 'n = 2 in', 92],
    ['real-in-last-line-bottom', 'n = 2 in', 760],
    ['real-au-last-line-bottom', 'n = 2 au', 760],
  ]) {
    const inv = refineInverseSyncTarget(
      {
        pageNum: 2,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 375, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str, left: 375, top, width: 42, height: 10, baselineY: top + 8, hasEOL: true },
        ],
      },
      385,
      77,
      realBoundarySrc,
      3,
    );
    assert.equal(inv.line, 3, label);
    assert.equal(realBoundarySrc.split('\n')[2].slice(inv.fromCol, inv.toCol), 'Proof', label);
    assert.equal(inv.matchQuality, 'exact', label);
  }

  const opaqueBoundarySrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 2,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str: 'n = 2 in', left: 395, top: 760, width: 42, height: 10, baselineY: 768, hasEOL: true },
        ],
      },
      405,
      77,
      opaqueBoundarySrc,
      3,
    ).matchQuality,
    'fallback',
    'opaque-bottom-boundary-in-fallback',
  );
  for (const [label, extraSpans] of [
    ['opaque-bottom-period', [{ str: 'L = 10 in.', left: 395, top: 760, width: 55, height: 10, baselineY: 768, hasEOL: true }]],
    ['opaque-bottom-per-s', [{ str: 'v = 10 in/s', left: 395, top: 760, width: 60, height: 10, baselineY: 768, hasEOL: true }]],
    [
      'opaque-bottom-stacked',
      [
        { str: 'L = 10 in', left: 395, top: 748, width: 52, height: 10, baselineY: 756, hasEOL: true },
        { str: 'W = 20 in', left: 395, top: 760, width: 55, height: 10, baselineY: 768, hasEOL: true },
      ],
    ],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        {
          pageNum: 2,
          viewportWidth: 600,
          viewportHeight: 800,
          spans: [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
            ...extraSpans,
          ],
        },
        405,
        77,
        opaqueBoundarySrc,
        3,
      ).matchQuality,
      'fallback',
      label,
    );
  }
});

test('synctex-text: Round-39 review fixes (#1, #2, #3, #4, #5, #6, #7)', () => {
  const singleProofPage = (pageNum, text = 'Proof complete.') => ({
    pageNum,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [{ str: text, left: 72, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true }],
  });

  // #1 (M1): Repeated \usepackage/\RequirePackage does not reload already-loaded package, whereas \input still repeats
  const pkgOnceSty = '\\let\\mygap\\parskip';
  const pkgOnceMain = [
    '\\newdimen\\mygap',
    '\\usepackage{settings}',
    '\\let\\mygap\\parindent',
    '\\usepackage{settings}',
    '\\[x=1\\]\\newpage\\mygap=0pt plus 1pt\\newpage Plus complete.',
  ].join('\n');
  const pkgOnceInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: pkgOnceMain },
      { path: 'settings.sty', text: pkgOnceSty },
    ],
    'main.tex',
    'main.tex',
    5,
  );
  const pkgOncePlusP6 = refineInverseSyncTarget(
    singleProofPage(6, 'plus 1pt'),
    80,
    77,
    pkgOnceMain,
    5,
    {
      declaredLengthMacros: pkgOnceInfo.declaredLengthMacros,
      declaredGlueMacros: pkgOnceInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    },
  );
  assert.equal(pkgOncePlusP6.line, 5);
  assert.equal(pkgOncePlusP6.matchQuality, 'exact', 'pkg-once-plus-on-p6');
  assert.equal(pkgOnceMain.split('\n')[4].slice(pkgOncePlusP6.fromCol, pkgOncePlusP6.toCol), 'plus');

  const pkgOnceCrossChapter = [
    '\\RequirePackage{settings}',
    '\\[x=1\\]\\newpage\\mygap=0pt plus 1pt\\newpage Proof plus complete.',
  ].join('\n');
  const pkgOnceCrossMain = [
    '\\newdimen\\mygap',
    '\\usepackage{settings}',
    '\\let\\mygap\\parindent',
    '\\input{chapter}',
  ].join('\n');
  const pkgOnceCrossInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: pkgOnceCrossMain },
      { path: 'settings.sty', text: pkgOnceSty },
      { path: 'chapter.tex', text: pkgOnceCrossChapter },
    ],
    'main.tex',
    'chapter.tex',
    2,
  );
  const pkgOnceCrossP6 = refineInverseSyncTarget(
    singleProofPage(6, 'plus 1pt'),
    80,
    77,
    pkgOnceCrossChapter,
    2,
    {
      declaredLengthMacros: pkgOnceCrossInfo.declaredLengthMacros,
      declaredGlueMacros: pkgOnceCrossInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    },
  );
  assert.equal(pkgOnceCrossP6.matchQuality, 'exact', 'requirepkg-cross-file-plus-on-p6');
  assert.equal(
    pkgOnceCrossChapter.split('\n')[1].slice(pkgOnceCrossP6.fromCol, pkgOnceCrossP6.toCol),
    'plus',
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, pkgOnceCrossChapter, 2, {
      declaredLengthMacros: pkgOnceCrossInfo.declaredLengthMacros,
      declaredGlueMacros: pkgOnceCrossInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'fallback',
    'requirepkg-proof-blocked-p6',
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(7), 85, 77, pkgOnceCrossChapter, 2, {
      declaredLengthMacros: pkgOnceCrossInfo.declaredLengthMacros,
      declaredGlueMacros: pkgOnceCrossInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6, 7],
      getSyncTexLinePages: () => [5, 6, 7],
    }).matchQuality,
    'exact',
    'requirepkg-proof-exact-p7',
  );

  // Control: repeated \input{settings.sty} DOES reload and restore glue
  const inputRepeatMain = [
    '\\newdimen\\mygap',
    '\\input{settings.sty}',
    '\\let\\mygap\\parindent',
    '\\input{settings.sty}',
    '\\[x=1\\]\\newpage\\mygap=0pt plus 1pt\\newpage Proof complete.',
  ].join('\n');
  const inputRepeatInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: inputRepeatMain },
      { path: 'settings.sty', text: pkgOnceSty },
    ],
    'main.tex',
    'main.tex',
    5,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(5), 85, 77, inputRepeatMain, 5, {
      declaredLengthMacros: inputRepeatInfo.declaredLengthMacros,
      declaredGlueMacros: inputRepeatInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
    'input-repeat-p5',
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, inputRepeatMain, 5, {
      declaredLengthMacros: inputRepeatInfo.declaredLengthMacros,
      declaredGlueMacros: inputRepeatInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'exact',
    'input-repeat-p6',
  );

  // #2 (M2): Corroborated text-only opposite-column display under fleqn preserves genuine wrapped prose
  const textOppAfterSrc = [
    '\\documentclass[twocolumn,fleqn]{article}',
    '\\begin{document}',
    'Left col note.',
    '\\[\\opaqueMacro\\]\\newpage Proof complete. The last part is on page six.',
    '\\end{document}',
  ].join('\n');
  for (const [label, leftSpans, opts] of [
    [
      'text-opp-separated',
      [
        { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
        { str: 'Equation suppressed', left: 72, top: 720, width: 95, height: 10, baselineY: 728, hasEOL: false },
      ],
      {},
    ],
    [
      'text-opp-close-with-source-match',
      [
        { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
        { str: 'Equation suppressed', left: 72, top: 84, width: 95, height: 10, baselineY: 92, hasEOL: false },
      ],
      {},
    ],
    [
      'text-opp-mathindent',
      [
        { str: 'Unrelated col header.', left: 72, top: 72, width: 92, height: 10, baselineY: 80, hasEOL: false },
        { str: 'Equation suppressed', left: 102, top: 88, width: 95, height: 10, baselineY: 96, hasEOL: false },
      ],
      {},
    ],
    [
      'text-opp-page-display-lines',
      [{ str: 'Equation suppressed', left: 72, top: 72, width: 95, height: 10, baselineY: 80, hasEOL: false }],
      { pageDisplayLines: [4] },
    ],
  ]) {
    const res = refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          ...leftSpans,
          { str: 'Proof complete. The last', left: 342, top: 72, width: 120, height: 10, baselineY: 80, hasEOL: true },
          { str: 'part is on', left: 342, top: 84, width: 52, height: 10, baselineY: 92, hasEOL: true },
        ],
      },
      354,
      77,
      textOppAfterSrc,
      4,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 124, height: 24 }],
        ...opts,
      },
    );
    assert.equal(res.line, 4, label);
    assert.equal(res.matchQuality, 'context', label);
  }

  // Case 5: multi-line displayBlock with baseLine SyncTeX rect in opposite column
  const multiAlignTextOppSrc = [
    '\\documentclass[twocolumn,fleqn]{article}',
    '\\begin{document}',
    '\\begin{align*}',
    '\\opaqueMacro',
    '\\end{align*}\\newpage Proof complete. The last part is on page six.',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Equation suppressed', left: 72, top: 72, width: 95, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete. The last', left: 342, top: 72, width: 120, height: 10, baselineY: 80, hasEOL: true },
          { str: 'part is on', left: 342, top: 84, width: 52, height: 10, baselineY: 92, hasEOL: true },
        ],
      },
      354,
      77,
      multiAlignTextOppSrc,
      4,
      {
        syncTexLinePages: [5],
        getSyncTexLinePages: (ln) => (ln === 5 ? [5, 6] : [5]),
        syncTexLineRects: [{ left: 70, top: 71, width: 100, height: 12 }],
      },
    ).matchQuality,
    'context',
    'text-opp-baseline-rect-in-opp-col',
  );

  // Case 6: Symmetric side === 'before'
  const textOppBeforeSrc = [
    '\\documentclass[twocolumn,fleqn]{article}',
    '\\begin{document}',
    'Continuation from page five. Proof complete. The final check.\\newpage \\[\\opaqueMacro\\]',
    'Tail note.',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 6,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Proof complete. The final', left: 72, top: 72, width: 164, height: 10, baselineY: 80, hasEOL: false },
          { str: 'check.', left: 72, top: 84, width: 32, height: 10, baselineY: 92, hasEOL: false },
          { str: 'Equation suppressed', left: 342, top: 72, width: 95, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Tail note.', left: 342, top: 720, width: 48, height: 10, baselineY: 728, hasEOL: true },
        ],
      },
      85,
      77,
      textOppBeforeSrc,
      3,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 70, top: 71, width: 168, height: 24 }],
      },
    ).matchQuality,
    'context',
    'text-opp-symmetric-before',
  );

  // Negative control: real earlier prose paragraphs in opposite column still block 2-row opaque align*
  const twoParaNegSrc = [
    '\\documentclass[twocolumn,fleqn]{article}',
    '\\begin{document}',
    'First paragraph text.',
    '',
    'Second paragraph text.',
    '\\begin{align*}\\opaqueMacro\\end{align*}\\newpage Proof complete. Continuation onto page six.',
    '\\end{document}',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'First paragraph text.', left: 72, top: 72, width: 98, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Second paragraph text.', left: 72, top: 102, width: 108, height: 10, baselineY: 110, hasEOL: false },
          { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str: 'Continuation onto', left: 342, top: 84, width: 78, height: 10, baselineY: 92, hasEOL: true },
        ],
      },
      354,
      77,
      twoParaNegSrc,
      6,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
        syncTexLineRects: [{ left: 340, top: 71, width: 84, height: 24 }],
      },
    ).matchQuality,
    'fallback',
    'text-opp-two-earlier-prose-paras-neg',
  );

  // #3 (M3): Open parent groups (\begingroup / { ... }) carried into target replay and closed in target file
  const crossEndgroupChapter = [
    '\\endgroup',
    '\\[x=1\\]\\newpage\\mygap=0pt plus 1pt\\newpage Proof complete.',
  ].join('\n');
  const crossBegingroupInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: '\\newlength\\mygap\n\\begingroup\\dimendef\\mygap=0\n\\input{chapter}' },
      { path: 'chapter.tex', text: crossEndgroupChapter },
    ],
    'main.tex',
    'chapter.tex',
    2,
  );
  for (const rep of [1, 2]) {
    assert.equal(
      refineInverseSyncTarget(singleProofPage(5), 85, 77, crossEndgroupChapter, 2, {
        declaredLengthMacros: crossBegingroupInfo.declaredLengthMacros,
        declaredGlueMacros: crossBegingroupInfo.declaredGlueMacros,
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: () => [5, 6],
      }).matchQuality,
      'fallback',
      `cross-begingroup-p5-run${rep}`,
    );
    const invP6 = refineInverseSyncTarget(singleProofPage(6), 85, 77, crossEndgroupChapter, 2, {
      declaredLengthMacros: crossBegingroupInfo.declaredLengthMacros,
      declaredGlueMacros: crossBegingroupInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    });
    assert.equal(invP6.matchQuality, 'exact', `cross-begingroup-p6-run${rep}`);
    assert.equal(crossEndgroupChapter.split('\n')[1].slice(invP6.fromCol, invP6.toCol), 'Proof');
  }

  const braceClosedChapter = '}\n\\[\\opaqueMacro\\]\\newpage Proof complete. The last part is on page six.';
  const braceClosedMain = [
    '\\documentclass[twocolumn]{article}',
    '\\usepackage{amsmath}',
    '\\makeatletter',
    '{\\@fleqntrue\\input{chapter}',
    '\\makeatother',
    '\\begin{document}',
    '\\end{document}',
  ].join('\n');
  const braceClosedInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: braceClosedMain },
      { path: 'chapter.tex', text: braceClosedChapter },
    ],
    'main.tex',
    'chapter.tex',
    2,
  );
  assert.equal(braceClosedInfo.isFleqn, false);
  const braceClosedRes = refineInverseSyncTarget(
    {
      pageNum: 5,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
        { str: 'Proof complete.', left: 342, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
      ],
    },
    354,
    77,
    braceClosedChapter,
    2,
    {
      declaredLengthMacros: braceClosedInfo.declaredLengthMacros,
      declaredGlueMacros: braceClosedInfo.declaredGlueMacros,
      isFleqn: braceClosedInfo.isFleqn,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
      syncTexLineRects: [{ left: 340, top: 71, width: 74, height: 12 }],
    },
  );
  assert.equal(braceClosedRes.matchQuality, 'context', 'cross-brace-closed-fleqn-restored');

  // #4 (M4): Included page breaks project onto the include's source position
  const incBreakSrc = '\\[\\opaqueMacro\\]\\input{settings} Proof complete.';
  const incBreakInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: incBreakSrc },
      { path: 'settings.tex', text: '\\newpage' },
    ],
    'main.tex',
    'main.tex',
    1,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(5), 85, 77, incBreakSrc, 1, {
      declaredLengthMacros: incBreakInfo.declaredLengthMacros,
      declaredGlueMacros: incBreakInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
    'included-newpage-p5-fallback',
  );

  // Nested \input{a} -> \input{b} -> \newpage
  const nestedIncBreakSrc = '\\[\\opaqueMacro\\]\\input{a} Proof complete.';
  const nestedIncBreakInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: nestedIncBreakSrc },
      { path: 'a.tex', text: '\\input{b}' },
      { path: 'b.tex', text: '\\newpage' },
    ],
    'main.tex',
    'main.tex',
    1,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(5), 85, 77, nestedIncBreakSrc, 1, {
      declaredLengthMacros: nestedIncBreakInfo.declaredLengthMacros,
      declaredGlueMacros: nestedIncBreakInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
    'nested-included-newpage-p5-fallback',
  );

  // Two separated breaks inside settings.tex (\newpage Hello\newpage) require P + 2 -> p.6 is also fallback
  const twoIncBreaksInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: incBreakSrc },
      { path: 'settings.tex', text: '\\newpage Hello\\newpage' },
    ],
    'main.tex',
    'main.tex',
    1,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(6), 85, 77, incBreakSrc, 1, {
      declaredLengthMacros: twoIncBreaksInfo.declaredLengthMacros,
      declaredGlueMacros: twoIncBreaksInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
    'included-two-separated-breaks-p6-fallback',
  );

  // Inactive \iffalse\newpage\fi inside settings.tex does NOT emit a break
  const inactiveIncInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: incBreakSrc },
      { path: 'settings.tex', text: '\\iffalse\\newpage\\fi' },
    ],
    'main.tex',
    'main.tex',
    1,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(5), 85, 77, incBreakSrc, 1, {
      declaredLengthMacros: inactiveIncInfo.declaredLengthMacros,
      declaredGlueMacros: inactiveIncInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'context',
    'included-iffalse-no-break',
  );

  // Uncertain \iffoo\input{settings}\fi projects uncertain break
  const uncertainIncSrc = '\\[\\opaqueMacro\\]\\iffoo\\input{settings}\\fi Proof complete.';
  const uncertainIncInfo = extractProjectDeclaredLengthInfo(
    [
      { path: 'main.tex', text: uncertainIncSrc },
      { path: 'settings.tex', text: '\\newpage' },
    ],
    'main.tex',
    'main.tex',
    1,
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(5), 85, 77, uncertainIncSrc, 1, {
      declaredLengthMacros: uncertainIncInfo.declaredLengthMacros,
      declaredGlueMacros: uncertainIncInfo.declaredGlueMacros,
      syncTexLinePages: [5, 6],
      getSyncTexLinePages: () => [5, 6],
    }).matchQuality,
    'fallback',
    'included-uncertain-iffoo-blocks-p5-of-5-6',
  );
  assert.equal(
    refineInverseSyncTarget(singleProofPage(5), 85, 77, uncertainIncSrc, 1, {
      declaredLengthMacros: uncertainIncInfo.declaredLengthMacros,
      declaredGlueMacros: uncertainIncInfo.declaredGlueMacros,
      syncTexLinePages: [5],
      getSyncTexLinePages: () => [5],
    }).matchQuality,
    'context',
    'included-uncertain-iffoo-allows-single-page-5',
  );

  // #5 (M5): Nesting-aware \numexpr scanning for \fontdimen and numbered registers
  for (const [label, src, expectPlusConsumed] of [
    ['fontdimen-nested-numexpr', '\\[x=1\\]\\newpage\\parskip=\\fontdimen\\numexpr2+\\numexpr1+1\\relax\\relax\\font plus 1pt\\newpage Proof complete.', true],
    ['fontdimen-paren-nested-numexpr', '\\[x=1\\]\\newpage\\parskip=\\fontdimen\\numexpr(\\numexpr1+1\\relax)+1\\relax\\font plus 1pt\\newpage Proof complete.', true],
    ['fontdimen-numexpr-no-relax', '\\[x=1\\]\\newpage\\parskip=\\fontdimen\\numexpr2\\font plus 1pt\\newpage Proof complete.', true],
    ['fontdimen-nested-lhs-dimen', '\\[x=1\\]\\newpage\\fontdimen\\numexpr2+\\numexpr1+1\\relax\\relax\\font=0pt plus 1pt\\newpage Proof complete.', false],
    ['dimen-nested-numexpr-rhs', '\\[x=1\\]\\newpage\\parskip=\\dimen\\numexpr1+\\numexpr0+1\\relax\\relax plus 1pt\\newpage Proof complete.', true],
  ]) {
    const pages = expectPlusConsumed ? [5, 6] : [5, 6, 7];
    const failPage = expectPlusConsumed ? 5 : 6;
    const passPage = expectPlusConsumed ? 6 : 7;
    assert.equal(
      refineInverseSyncTarget(singleProofPage(failPage), 85, 77, src, 1, {
        syncTexLinePages: pages,
        getSyncTexLinePages: () => pages,
      }).matchQuality,
      'fallback',
      `${label}-fail-p${failPage}`,
    );
    const passRes = refineInverseSyncTarget(singleProofPage(passPage), 85, 77, src, 1, {
      syncTexLinePages: pages,
      getSyncTexLinePages: () => pages,
    });
    assert.equal(passRes.matchQuality, 'exact', `${label}-pass-p${passPage}`);
    assert.equal(src.slice(passRes.fromCol, passRes.toCol), 'Proof', `${label}-pass-p${passPage}`);
  }

  // #6 (M6): Multiset budget + geometry + SyncTeX ownership prevent nearby identical equation from absorbing separate display
  const nearbyIdenticalEqSrc = [
    '\\[x=1\\]',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  for (const [label, eq2Top, eq2BaseY, extraOpts] of [
    ['nearby-eq-14pt', 86, 94, {}],
    ['nearby-eq-22pt', 94, 102, {}],
    [
      'nearby-eq-14pt-with-rect',
      86,
      94,
      { syncTexLineRects: [{ left: 258, top: 85, width: 34, height: 12 }] },
    ],
  ]) {
    const res = refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'x = 1', left: 260, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
          { str: 'x = 1', left: 260, top: eq2Top, width: 30, height: 10, baselineY: eq2BaseY, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 120, width: 70, height: 10, baselineY: 128, hasEOL: true },
        ],
      },
      85,
      125,
      nearbyIdenticalEqSrc,
      2,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: (ln) => (ln === 2 ? [5, 6] : [5]),
        ...extraOpts,
      },
    );
    assert.equal(res.line, 2, label);
    assert.equal(nearbyIdenticalEqSrc.split('\n')[1].slice(res.fromCol, res.toCol), 'Proof', label);
    assert.equal(res.matchQuality, 'context', label);
  }

  // Control: split-fraction display still merges all visual sub-lines into its single row
  const splitFracControlSrc = [
    '\\[\\frac{a+b}{c+d}=e\\]',
    '\\[\\opaqueMacro\\]\\ifnum\\flag=1\\newpage\\fi Proof complete.\\ifnum\\flag=0\\newpage\\fi Tail text.',
  ].join('\n');
  assert.equal(
    refineInverseSyncTarget(
      {
        pageNum: 5,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'a + b', left: 250, top: 72, width: 30, height: 10, baselineY: 80, hasEOL: true },
          { str: '= e', left: 282, top: 80, width: 20, height: 10, baselineY: 88, hasEOL: true },
          { str: 'c + d', left: 250, top: 88, width: 30, height: 10, baselineY: 96, hasEOL: true },
          { str: 'Proof complete.', left: 72, top: 112, width: 70, height: 10, baselineY: 120, hasEOL: true },
        ],
      },
      85,
      117,
      splitFracControlSrc,
      2,
      {
        syncTexLinePages: [5, 6],
        getSyncTexLinePages: (ln) => (ln === 2 ? [5, 6] : [5]),
      },
    ).matchQuality,
    'fallback',
    'split-fraction-single-row-still-absorbed',
  );

  // #7 (M7): Lone bottom-of-page unit does not act as false prose anchor; genuine prose peer preserves match
  const opaqueBoundarySrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[\\opaqueMacro\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  const realBoundarySrc = [
    '\\documentclass[twocolumn]{article}',
    '\\begin{document}',
    '\\[x=1\\]\\newpage Proof complete.',
    '\\end{document}',
  ].join('\n');
  for (const [label, str] of [
    ['real-bottom-n-2-in', 'n = 2 in'],
    ['real-bottom-n-2-au', 'n = 2 au'],
  ]) {
    const resReal = refineInverseSyncTarget(
      {
        pageNum: 2,
        viewportWidth: 600,
        viewportHeight: 800,
        spans: [
          { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
          { str: 'Proof complete.', left: 375, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
          { str, left: 375, top: 760, width: 42, height: 10, baselineY: 768, hasEOL: true },
        ],
      },
      385,
      77,
      realBoundarySrc,
      3,
    );
    assert.equal(resReal.line, 3, label);
    assert.equal(realBoundarySrc.split('\n')[2].slice(resReal.fromCol, resReal.toCol), 'Proof', label);
    assert.equal(resReal.matchQuality, 'exact', label);
  }
  for (const [label, str] of [
    ['opaque-bottom-L-10-in', 'L = 10 in'],
    ['opaque-bottom-L-10-au', 'L = 10 au'],
    ['opaque-bottom-n-2-in', 'n = 2 in'],
  ]) {
    assert.equal(
      refineInverseSyncTarget(
        {
          pageNum: 2,
          viewportWidth: 600,
          viewportHeight: 800,
          spans: [
            { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
            { str: 'Proof complete.', left: 395, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
            { str, left: 395, top: 760, width: 52, height: 10, baselineY: 768, hasEOL: true },
          ],
        },
        405,
        77,
        opaqueBoundarySrc,
        3,
      ).matchQuality,
      'fallback',
      label,
    );
  }
  const bottomWithProsePeer = refineInverseSyncTarget(
    {
      pageNum: 2,
      viewportWidth: 600,
      viewportHeight: 800,
      spans: [
        { str: 'Left col note.', left: 72, top: 72, width: 65, height: 10, baselineY: 80, hasEOL: false },
        { str: 'Proof complete.', left: 375, top: 72, width: 70, height: 10, baselineY: 80, hasEOL: true },
        { str: 'The bound holds', left: 375, top: 748, width: 72, height: 10, baselineY: 756, hasEOL: true },
        { str: 'n = 2 in', left: 375, top: 760, width: 42, height: 10, baselineY: 768, hasEOL: true },
      ],
    },
    385,
    77,
    opaqueBoundarySrc,
    3,
  );
  assert.equal(bottomWithProsePeer.line, 3);
  assert.equal(opaqueBoundarySrc.split('\n')[2].slice(bottomWithProsePeer.fromCol, bottomWithProsePeer.toCol), 'Proof');
  assert.equal(bottomWithProsePeer.matchQuality, 'context', 'opaque-bottom-with-real-prose-peer');
});

test('Live Preview speedup: onPdfReady parallel post-compile & cleanupPage option', async () => {
  const createDeferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const withTimeout = (promise, ms, label) => {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  };
  const createMockSession = ({ onAuxRead, compileFn }) => {
    let initialized = false;
    const worker = {
      onmessage: null,
      postMessage: (msg) => {
        if (msg && typeof msg === 'object' && msg.load_shell_handler_script) {
          queueMicrotask(() => {
            worker.onmessage?.({
              data: { shell_handler_script_loaded: msg.load_shell_handler_script },
            });
          });
          return;
        }
        if (msg && typeof msg === 'object' && msg.difftexr_read_aux_files) {
          onAuxRead?.(msg.difftexr_read_aux_files, worker);
        }
      },
    };
    const runner = {
      worker,
      isInitialized: () => initialized,
      initialize: async () => {
        initialized = true;
      },
      terminate: () => {
        initialized = false;
      },
    };
    const tool = { compile: compileFn };
    return { runner, pdflatex: tool, xelatex: tool };
  };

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
      createMockSession({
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
      createMockSession({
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

  // Case 3: createPageTextExtractor({ cleanupPage: false }) vs default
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
