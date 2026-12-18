import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync, zipSync } from 'fflate';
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
} from '../../src/lib/archive.ts';
import {
  concatBytes,
  encoder,
  finalizeTarHeader,
  makePaxEntry,
  makeTar,
  makeTarHeader,
  padBlock,
} from './helpers.mjs';

test('H1: TAR rejects invalid checksums and accepts valid unsigned & signed checksums', () => {
  const body = encoder.encode('\\documentclass{article}\\begin{document}ok\\end{document}\n');

  // Bad checksum -> rejected
  const badHeader = makeTarHeader({ name: 'main.tex', size: body.length, corruptChecksum: true });
  const badTar = makeTar([badHeader, padBlock(body)]);
  assert.throws(() => parseTar(badTar), /checksum/i);

  // Valid signed checksum with high bytes in filename -> accepted
  const signedHeader = makeTarHeader({
    name: 'résumé.tex',
    size: body.length,
    signedChecksum: true,
  });
  const signedTar = makeTar([signedHeader, padBlock(body)]);
  const entries = parseTar(signedTar);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].path, 'résumé.tex');
});

test('H1/M2: TAR rejects negative sizes, non-octal sizes, and partial trailing blocks', () => {
  // Negative ASCII octal size (-512 = -1000 octal) with valid checksum -> must throw immediately
  const negAsciiHeader = makeTarHeader({ name: 'main.tex', sizeOctal: '-0000001000\0' });
  const negAsciiTar = makeTar([negAsciiHeader]);
  assert.throws(() => parseTar(negAsciiTar), /octal|negative|invalid/i);

  // Negative GNU base-256 size (0xff...) with valid checksum -> must throw immediately
  const negBase256 = new Uint8Array(12).fill(0xff);
  const negBinHeader = makeTarHeader({ name: 'main.tex', rawSizeBytes: negBase256 });
  const negBinTar = makeTar([negBinHeader]);
  assert.throws(() => parseTar(negBinTar), /negative/i);

  // Invalid octal digits ('8' / '9') -> must NOT silently become 0
  const badOctalHeader = makeTarHeader({ name: 'main.tex', sizeOctal: '00000000089\0' });
  const badOctalTar = makeTar([badOctalHeader]);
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
    makePaxEntry('path', 'résumé.tex'),
    makePaxEntry('mtime', '1700000000.123456'),
    makePaxEntry('size', String(texBody.length)),
  ]);

  const parsedPax = parsePaxHeaders(paxPayload);
  assert.equal(parsedPax.path, 'résumé.tex');
  assert.equal(parsedPax.mtime, '1700000000.123456');
  assert.equal(parsedPax.size, String(texBody.length));

  // Build PAX .tar.gz where the regular header size is 0 (overridden by PAX size)
  const paxHeader = makeTarHeader({ name: 'PaxHeader/resume', size: paxPayload.length, typeFlag: 'x' });
  const fileHeader = makeTarHeader({ name: 'fallback.tex', size: 0, typeFlag: '0' });
  const tarBytes = makeTar([paxHeader, padBlock(paxPayload), fileHeader, padBlock(texBody)]);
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
  const gnuEntries = parseTar(makeTar([gnuHeader, padBlock(texBody)]));
  assert.equal(gnuEntries[0].path, 'main.tex');

  // POSIX ustar header ("ustar\0") MUST combine prefix + name
  const ustarHeader = makeTarHeader({
    name: 'main.tex',
    size: texBody.length,
    magic: 'ustar\0',
    version: '00',
    prefix: 'paper',
  });
  const ustarEntries = parseTar(makeTar([ustarHeader, padBlock(texBody)]));
  assert.equal(ustarEntries[0].path, 'paper/main.tex');

  // Global PAX header ('g') path is reachable when no per-entry 'x' overrides it
  const gPaxPayload = makePaxEntry('path', 'global-doc.tex');
  const gPaxHeader = makeTarHeader({ name: 'pax_global_header', size: gPaxPayload.length, typeFlag: 'g' });
  const gFileHeader = makeTarHeader({ name: 'ignored.tex', size: texBody.length, typeFlag: '0' });
  const gEntries = parseTar(makeTar([gPaxHeader, padBlock(gPaxPayload), gFileHeader, padBlock(texBody)]));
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

  const tarBytes = makeTar([longHeader, padBlock(fullNameBytes), fileHeader, padBlock(texBody)]);
  const report = unpackArchiveBytes(tarBytes, 'gnu-split-utf8.tar');
  assert.equal(report.tree.mainFile, fullName);
  assert.equal(report.tree.files[0].path, fullName);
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
