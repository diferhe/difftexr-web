import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPdfMathTokens,
  buildPdfTextWords,
  extractDeclaredLengthMacros,
  extractProjectDeclaredLengthInfo,
  extractProjectDeclaredLengthMacros,
  filterDecorativePdfSpans,
  findEnclosingDisplayMathBlock,
  isPureMathDelimiterLine,
  normalizeMatchKey,
  refineForwardSyncTarget,
  refineInverseSyncTarget,
  tokenizeLatexLine,
} from '../../src/lib/synctex-text.ts';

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
    rithm.charXs[2],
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
  const sourceLines = [
    'We study $u(x,t) \\in H_0^1(\\Omega)$ on $\\Omega \\subset \\mathbb{R}^d$.', // 1
    '\\begin{equation}', // 2
    '  \\DIFdel{E}\\DIFadd{E_\\lambda}(t) = \\frac{1}{2}\\int_\\Omega |\\nabla \\DIFadd{\\alpha} u|^2\\,dx.', // 3
    '\\end{equation}', // 4
    'Taking inner products yields', // 5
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
      { str: 'We study ', left: 72, top: 120, width: 45, height: 10, baselineY: 128, hasEOL: false },
      { str: 'u(x, t)', left: 118, top: 120, width: 28, height: 10, baselineY: 128, hasEOL: false },
      { str: ' ∈ ', left: 147, top: 120, width: 12, height: 10, baselineY: 128, hasEOL: false },
      { str: 'H', left: 160, top: 120, width: 9, height: 10, baselineY: 128, hasEOL: false },
      { str: '1', left: 170, top: 117, width: 5, height: 7, baselineY: 123, hasEOL: false },
      { str: '0', left: 170, top: 124, width: 5, height: 7, baselineY: 129, hasEOL: false },
      { str: '(Ω) on Ω ⊂ R', left: 176, top: 120, width: 64, height: 10, baselineY: 128, hasEOL: false },
      { str: 'd.', left: 241, top: 117, width: 10, height: 8, baselineY: 124, hasEOL: true },
      { str: 'Taking inner products yields', left: 72, top: 144, width: 130, height: 10, baselineY: 152, hasEOL: true },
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

  // Whole-mode case: deleted align* stamped on \begin{align} (line 6) resolves inside block, while prose "yields" above stays on line 5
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
  // 1. Rotated pages (90, 180, 270) preserve letter progression & caret orientation
  const srcRot = 'alpha beta gamma';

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
  assert.ok(fwdAlpha180.viewportRect.left > fwdGamma180.viewportRect.left + 40);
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

  // 2. \verb delimiters/%, single-line $$...$$ with mathMode: true, comment-only lines
  const verbDoc = ['Intro \\verb|\\[| stays prose.', 'Normal trailing prose.'].join('\n');
  assert.equal(findEnclosingDisplayMathBlock(verbDoc, 1), null);
  assert.equal(findEnclosingDisplayMathBlock(verbDoc, 2), null);

  const verbPctTokens = tokenizeLatexLine('Before \\verb|5%| after', 1);
  assert.deepEqual(
    verbPctTokens.map((t) => t.norm),
    ['before', 'after'],
  );

  const singleLineDollar = tokenizeLatexLine('$$x+y=z$$', 1, { includeMathSymbols: true, mathMode: true });
  assert.deepEqual(singleLineDollar.map((t) => t.norm), ['x', '+', 'y', '=', 'z']);

  const commentOnlyMath = tokenizeLatexLine('  % comment inside align', 1, { includeMathSymbols: true, mathMode: true });
  assert.equal(commentOnlyMath.length, 0);

  // 3. Dual word / subAtom resolution (Let $xyz=uv$. & prose "is" in math context)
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

  const invY = refineInverseSyncTarget(xyzPage, 103.5, 105, xyzSrc, 1);
  assert.equal(invY.matchedWord, true);
  assert.equal(invY.matchQuality, 'exact');
  assert.equal(xyzSrc.slice(invY.fromCol, invY.toCol), 'y');

  const invIs = refineInverseSyncTarget(xyzPage, 211, 105, xyzSrc, 1);
  assert.equal(invIs.matchedWord, true);
  assert.equal(xyzSrc.slice(invIs.fromCol, invIs.toCol), 'is');

  // 4. Short neighboring align rows (x &= a / y &= b, 16pt apart) stay separate bands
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

  // 5. Deleted text anchors at base-line gap instead of jumping to unrelated next-line occurrence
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

  // 6. Rendered character boundary offsets for accents (caf\'{e}) & discretionary hyphens (algo\-rithm)
  const cafeLine = "caf\\'{e} next";
  const cafePage = {
    pageNum: 1,
    viewportWidth: 400,
    viewportHeight: 400,
    spans: [{ str: 'café next', left: 50, top: 50, width: 54, height: 10, baselineY: 58, hasEOL: true }],
  };
  const cafeWord = buildPdfTextWords(cafePage)[0];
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

  // 7. Legitimate math colons (f\colon X\to Y, a :: b) preserved while lasy/uwave artifacts stripped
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

test('synctex-text: extractProjectDeclaredLengthInfo & extractDeclaredLengthMacros scan \\newlength/\\newdimen/\\newskip and fleqn across project files', () => {
  const singleFile = [
    '% \\newlength{\\ignoredComment}',
    '\\newlength{\\rowgap}',
    '\\newlength\\mygap',
    '\\newdimen\\mydim',
    '\\newskip\\myskip',
    '\\begin{equation} x = 1 \\end{equation}',
  ].join('\n');
  const singleDeclared = extractDeclaredLengthMacros(singleFile);
  assert.equal(singleDeclared.has('rowgap'), true);
  assert.equal(singleDeclared.has('mygap'), true);
  assert.equal(singleDeclared.has('mydim'), true);
  assert.equal(singleDeclared.has('myskip'), true);
  assert.equal(singleDeclared.has('ignoredComment'), false);

  // Empty project returns empty sets and isFleqn: false
  const emptyInfo = extractProjectDeclaredLengthInfo([], 'main.tex', 'main.tex');
  assert.equal(emptyInfo.declaredLengthMacros.size, 0);
  assert.equal(emptyInfo.declaredGlueMacros.size, 0);
  assert.equal(emptyInfo.isFleqn, false);

  // Multi-file project scanning with \documentclass[fleqn]{article}, \input, and \usepackage
  const fleqnDocFiles = [
    {
      path: 'main.tex',
      text: '\\documentclass[fleqn]{article}\n\\input{preamble}\n\\usepackage{macros}\n\\input{chapters/sec1}\n',
    },
    { path: 'preamble.tex', text: '\\newlength{\\mygap}\n\\newskip\\myskip\n' },
    { path: 'macros.sty', text: '\\ProvidesPackage{macros}\n\\newdimen\\mydim\n' },
    { path: 'chapters/sec1.tex', text: '\\begin{equation}\n  E = mc^2\n\\end{equation}\n' },
  ];
  const fleqnInfo = extractProjectDeclaredLengthInfo(fleqnDocFiles, 'main.tex', 'chapters/sec1.tex');
  assert.equal(fleqnInfo.isFleqn, true);
  assert.equal(fleqnInfo.declaredLengthMacros.has('mygap'), true);
  assert.equal(fleqnInfo.declaredLengthMacros.has('myskip'), true);
  assert.equal(fleqnInfo.declaredLengthMacros.has('mydim'), true);
  assert.equal(fleqnInfo.declaredGlueMacros.has('mygap'), true);
  assert.equal(fleqnInfo.declaredGlueMacros.has('myskip'), true);
  assert.equal(fleqnInfo.declaredGlueMacros.has('mydim'), false);

  const legacyMacros = extractProjectDeclaredLengthMacros(fleqnDocFiles, 'main.tex', 'chapters/sec1.tex');
  assert.deepEqual([...legacyMacros].sort(), [...fleqnInfo.declaredLengthMacros].sort());

  // Package-level and internal fleqn via \usepackage[fleqn]{amsmath|mathtools} and \@fleqntrue, vs default centered
  const pkgOptFleqn = extractProjectDeclaredLengthInfo(
    [{ path: 'main.tex', text: '\\documentclass{article}\n\\usepackage[fleqn]{amsmath}\n\\begin{document}x\\end{document}\n' }],
    'main.tex',
    'main.tex',
  );
  assert.equal(pkgOptFleqn.isFleqn, true);

  const mathtoolsFleqn = extractProjectDeclaredLengthInfo(
    [{ path: 'main.tex', text: '\\documentclass{article}\n\\usepackage[fleqn]{mathtools}\n\\begin{document}x\\end{document}\n' }],
    'main.tex',
    'main.tex',
  );
  assert.equal(mathtoolsFleqn.isFleqn, true);

  const internalFleqn = extractProjectDeclaredLengthInfo(
    [{ path: 'main.tex', text: '\\documentclass{article}\n\\@fleqntrue\n\\begin{document}x\\end{document}\n' }],
    'main.tex',
    'main.tex',
  );
  assert.equal(internalFleqn.isFleqn, true);

  const defaultCentered = extractProjectDeclaredLengthInfo(
    [{ path: 'main.tex', text: '\\documentclass{article}\n% \\documentclass[fleqn]{article}\n\\begin{document}x\\end{document}\n' }],
    'main.tex',
    'main.tex',
  );
  assert.equal(defaultCentered.isFleqn, false);
});

test('synctex-text: refineInverseSyncTarget resolves prose adjacent to display math without leaking into opaque formulas', () => {
  const sharedDisplayProseSrc = '\\[\\opaqueMacro\\] See item 2.';
  const sharedDisplayProsePage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: '2', left: 240, top: 100, width: 8, height: 10, baselineY: 108, fontName: 'cmmi10', hasEOL: true },
      { str: 'See item 2.', left: 72, top: 130, width: 64, height: 10, baselineY: 138, fontName: 'cmr10', hasEOL: true },
    ],
  };

  // Clicking prose "item" and "2" next to \[ \opaqueMacro \] resolves to the prose span
  const invSharedItem = refineInverseSyncTarget(sharedDisplayProsePage, 102, 135, sharedDisplayProseSrc, 1);
  assert.equal(invSharedItem.line, 1);
  assert.equal(invSharedItem.fromCol, sharedDisplayProseSrc.indexOf('item'));
  assert.equal(sharedDisplayProseSrc.slice(invSharedItem.fromCol, invSharedItem.toCol), 'item');
  assert.equal(invSharedItem.matchedWord, true);
  assert.equal(invSharedItem.matchQuality, 'exact');

  const invSharedProseTwo = refineInverseSyncTarget(sharedDisplayProsePage, 126, 135, sharedDisplayProseSrc, 1);
  assert.equal(invSharedProseTwo.line, 1);
  assert.equal(invSharedProseTwo.fromCol, sharedDisplayProseSrc.indexOf('2'));
  assert.equal(invSharedProseTwo.matchedWord, true);
  assert.equal(invSharedProseTwo.matchQuality, 'exact');

  // Clicking math-font "2" inside the opaque display formula falls back rather than jumping into prose "2"
  const invSharedMathTwo = refineInverseSyncTarget(sharedDisplayProsePage, 244, 105, sharedDisplayProseSrc, 1);
  assert.equal(invSharedMathTwo.matchQuality, 'fallback');
  assert.equal(invSharedMathTwo.cursorCol, 0);

  // Prose before opener and after multiline \end{align}
  const preOpenerSrc = 'Before item 2. \\[\\opaqueMacro\\]';
  const preOpenerPage = {
    pageNum: 1,
    viewportWidth: 600,
    viewportHeight: 800,
    spans: [
      { str: 'Before item 2.', left: 72, top: 80, width: 78, height: 10, baselineY: 88, fontName: 'cmr10', hasEOL: true },
      { str: '2', left: 240, top: 110, width: 8, height: 10, baselineY: 118, fontName: 'cmmi10', hasEOL: true },
    ],
  };
  const invPreItem = refineInverseSyncTarget(preOpenerPage, 118, 85, preOpenerSrc, 1);
  assert.equal(invPreItem.line, 1);
  assert.equal(preOpenerSrc.slice(invPreItem.fromCol, invPreItem.toCol), 'item');
  assert.equal(invPreItem.matchedWord, true);
  assert.equal(invPreItem.matchQuality, 'exact');
  assert.equal(refineInverseSyncTarget(preOpenerPage, 244, 115, preOpenerSrc, 1).matchQuality, 'fallback');

  const endAlignProseSrc = ['\\begin{align}', '  \\opaqueMacro', '\\end{align} See item 2.'].join('\n');
  const invEndAlignItem = refineInverseSyncTarget(sharedDisplayProsePage, 102, 135, endAlignProseSrc, 3);
  assert.equal(invEndAlignItem.line, 3);
  assert.equal(endAlignProseSrc.split('\n')[2].slice(invEndAlignItem.fromCol, invEndAlignItem.toCol), 'item');
  assert.equal(invEndAlignItem.matchedWord, true);
  assert.equal(invEndAlignItem.matchQuality, 'exact');
  assert.equal(refineInverseSyncTarget(sharedDisplayProsePage, 244, 105, endAlignProseSrc, 2).matchQuality, 'fallback');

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
});
