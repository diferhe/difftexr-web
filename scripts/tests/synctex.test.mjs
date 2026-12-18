import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync, zlibSync } from 'fflate';
import {
  extractPdfPageMediaBoxes,
  extractPdfPageMediaBoxesDetailed,
} from '../../src/lib/pdf-boxes.ts';
import {
  decodeSyncTexPayload,
  forwardSync,
  forwardSyncLineRange,
  inverseSync,
  normalizeSyncTexInputPath,
  parseSyncTex,
  syncTexRectToViewportRect,
  viewportPointToSyncTexPoint,
} from '../../src/lib/synctex.ts';
import { encoder } from './helpers.mjs';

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
