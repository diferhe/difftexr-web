import type { SourceToken } from './types.ts';
import {
  CITE_REF_MACROS,
  COMBINING_MARK_RE,
  DIGIT_RE,
  DISPLAY_MATH_ENVS,
  DISPLAY_MATH_ENV_REQUIRED_ARGS,
  ENV_WITH_OPT_OPTION,
  ENV_WITH_SECOND_ARG,
  GREEK_CHAR_RE,
  LETTER_ACCENTS,
  LETTER_RE,
  LOGO_MACROS,
  MATH_COMMAND_TO_CANONICAL,
  MATH_SYMBOL_CHARS,
  MATH_WORD_OPERATORS,
  SKIP_MACRO_SPECS,
  SPECIAL_CHAR_FOLD,
  SPECIAL_TEXT_LETTERS,
  STANDARD_NON_OPAQUE_MATH_MACROS,
  SYMBOL_ACCENTS,
  TEXT_IN_MATH_MACROS,
  WORD_CHAR_OR_MARK_RE,
  WRAP_MACRO_SPECS,
  ZERO_ARG_SKIP_MACROS,
  foldMathChar,
  isAsciiLetter,
  normalizeMatchKey,
  readBracedEnvName,
  skipSpaces,
} from './tables.ts';
import { isRowSpacingDimen } from './tex-macros.ts';
import {
  findMatchingDelim,
  findUnescapedCommentStart,
  parseInlineVerbatim,
  skipInlineVerbatim,
} from '../tex-scan.ts';

function parseAccentOrSpecialChar(
  text: string,
  pos: number,
  end: number,
  requireClosed: boolean,
): { folded: string; nextPos: number } | null {
  if (pos >= end || text[pos] !== '\\') return null;
  if (pos + 1 >= end) return null;

  const afterSlash = text[pos + 1];

  // Symbol accent: \'e, \"{o}, \"{\i}, \^a, \`e, \~n, \=a, \.z
  if (SYMBOL_ACCENTS.has(afterSlash)) {
    const cur = skipSpaces(text, pos + 2, end);
    if (cur >= end) return null;
    if (text[cur] === '{') {
      const close = findMatchingDelim(text, cur, end, '{', '}');
      if (close === -1) return null;
      const innerStart = skipSpaces(text, cur + 1, close);
      const inner = text.slice(innerStart, close).trim();
      if (inner === '\\i') return { folded: 'i', nextPos: close + 1 };
      if (inner === '\\j') return { folded: 'j', nextPos: close + 1 };
      const innerChars = Array.from(inner);
      if (innerChars.length === 1 && LETTER_RE.test(innerChars[0])) {
        return { folded: SPECIAL_CHAR_FOLD[innerChars[0]] ?? innerChars[0], nextPos: close + 1 };
      }
      return null;
    }
    if (text[cur] === '\\') {
      let cmdEnd = cur + 1;
      while (cmdEnd < end && isAsciiLetter(text[cmdEnd])) cmdEnd++;
      const cmd = text.slice(cur + 1, cmdEnd);
      if (cmd === 'i' || cmd === 'j') {
        let afterCmd = cmdEnd;
        if (afterCmd + 1 < end && text[afterCmd] === '{' && text[afterCmd + 1] === '}') {
          afterCmd += 2;
        } else {
          const sp = skipSpaces(text, afterCmd, end);
          if (sp > afterCmd && sp < end && (LETTER_RE.test(text[sp]) || text[sp] === '\\')) {
            afterCmd = sp;
          }
        }
        return { folded: cmd, nextPos: afterCmd };
      }
      return null;
    }
    const ch = text[cur];
    if (LETTER_RE.test(ch)) {
      return { folded: SPECIAL_CHAR_FOLD[ch] ?? ch, nextPos: cur + 1 };
    }
    return null;
  }

  // Control word
  if (isAsciiLetter(afterSlash)) {
    let cmdEnd = pos + 1;
    while (cmdEnd < end && isAsciiLetter(text[cmdEnd])) cmdEnd++;
    const cmd = text.slice(pos + 1, cmdEnd);

    if (LETTER_ACCENTS.has(cmd)) {
      const cur = skipSpaces(text, cmdEnd, end);
      if (cur >= end) return null;
      if (text[cur] === '{') {
        const close = findMatchingDelim(text, cur, end, '{', '}');
        if (close === -1) return null;
        const inner = text.slice(cur + 1, close).trim();
        if (inner === '\\i') return { folded: 'i', nextPos: close + 1 };
        if (inner === '\\j') return { folded: 'j', nextPos: close + 1 };
        if (inner.length > 0 && Array.from(inner).every((c) => LETTER_RE.test(c))) {
          return { folded: inner, nextPos: close + 1 };
        }
        return null;
      }
      if (cur > cmdEnd) {
        if (text.startsWith('\\i', cur) && (cur + 2 >= end || !isAsciiLetter(text[cur + 2]))) {
          return { folded: 'i', nextPos: cur + 2 };
        }
        if (text.startsWith('\\j', cur) && (cur + 2 >= end || !isAsciiLetter(text[cur + 2]))) {
          return { folded: 'j', nextPos: cur + 2 };
        }
        const ch = text[cur];
        if (LETTER_RE.test(ch)) {
          return { folded: SPECIAL_CHAR_FOLD[ch] ?? ch, nextPos: cur + 1 };
        }
      }
      return null;
    }

    const special = SPECIAL_TEXT_LETTERS[cmd];
    if (special) {
      let nextPos = cmdEnd;
      if (nextPos + 1 < end && text[nextPos] === '{' && text[nextPos + 1] === '}') {
        nextPos += 2;
      } else if (!requireClosed) {
        const sp = skipSpaces(text, nextPos, end);
        if (sp > nextPos && sp < end && LETTER_RE.test(text[sp])) {
          nextPos = sp;
        }
      }
      return { folded: special, nextPos };
    }
  }

  return null;
}

function parseBracedAccent(
  text: string,
  openIdx: number,
  end: number,
): { folded: string; nextPos: number } | null {
  if (openIdx >= end || text[openIdx] !== '{') return null;
  const close = findMatchingDelim(text, openIdx, end, '{', '}');
  if (close === -1) return null;
  const innerStart = skipSpaces(text, openIdx + 1, close);
  const parsed = parseAccentOrSpecialChar(text, innerStart, close, true);
  if (!parsed) return null;
  const trailing = skipSpaces(text, parsed.nextPos, close);
  if (trailing !== close) return null;
  return { folded: parsed.folded, nextPos: close + 1 };
}

const GRAPHEME_SEGMENTER =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

function splitGraphemes(s: string): string[] {
  if (!s) return [];
  if (GRAPHEME_SEGMENTER) {
    const segments: string[] = [];
    for (const seg of GRAPHEME_SEGMENTER.segment(s)) {
      segments.push(seg.segment);
    }
    return segments;
  }
  const graphemes: string[] = [];
  for (const cp of s) {
    if (COMBINING_MARK_RE.test(cp) && graphemes.length > 0) {
      graphemes[graphemes.length - 1] += cp;
    } else {
      graphemes.push(cp);
    }
  }
  return graphemes;
}

/**
 * Tokenize a single line of LaTeX source into word, number, macro, and optional math tokens
 * with exact 0-based raw `[startCol, endCol]` character offsets.
 */
export function tokenizeLatexLine(
  lineText: string,
  lineNumber?: number,
  opts?: {
    includeMathSymbols?: boolean;
    mathMode?: boolean;
    initialInMath?: boolean;
    allowSpaceBeforeRowSpacing?: boolean;
    declaredLengthMacros?: ReadonlySet<string>;
    onUnknownMathMacro?: (cmd: string) => void;
  },
): SourceToken[] {
  const tokens: SourceToken[] = [];
  const visibleEnd = findUnescapedCommentStart(lineText);
  const includeMath = Boolean(opts?.includeMathSymbols);
  let inMath =
    opts?.initialInMath !== undefined ? Boolean(opts.initialInMath) : Boolean(opts?.mathMode);

  // Single-line / opening display math delimiters (\[...\], \begin{eq}...\end{eq}, $$...$$)
  // start outside math mode when initialInMath was not explicitly supplied.
  if (includeMath && inMath && opts?.initialInMath === undefined) {
    let firstOpenBracket = -1;
    let firstCloseBracket = -1;
    let firstBeginMathEnv = -1;
    let firstEndMathEnv = -1;
    let dollarDollarCount = 0;
    let firstDollarDollarPos = -1;
    let k = 0;
    while (k < visibleEnd) {
      const verbEnd = skipInlineVerbatim(lineText, k, visibleEnd);
      if (verbEnd !== null) {
        k = verbEnd;
        continue;
      }
      const c = lineText[k];
      if (c === '\\') {
        if (k + 1 < visibleEnd) {
          const nc = lineText[k + 1];
          if (nc === '[' && firstOpenBracket === -1) firstOpenBracket = k;
          else if (nc === ']' && firstCloseBracket === -1) firstCloseBracket = k;
          if (isAsciiLetter(nc)) {
            let cEnd = k + 2;
            while (cEnd < visibleEnd && isAsciiLetter(lineText[cEnd])) cEnd++;
            const envCmd = lineText.slice(k + 1, cEnd);
            if (envCmd === 'begin' || envCmd === 'end') {
              const parsed = readBracedEnvName(lineText, cEnd, visibleEnd);
              if (parsed && DISPLAY_MATH_ENVS.has(parsed.envName)) {
                if (envCmd === 'begin' && firstBeginMathEnv === -1) {
                  firstBeginMathEnv = k;
                } else if (envCmd === 'end' && firstEndMathEnv === -1) {
                  firstEndMathEnv = k;
                }
                k = parsed.nextPos;
                continue;
              }
            }
            k = cEnd;
            continue;
          }
        }
        k += 2;
        continue;
      }
      if (c === '$' && k + 1 < visibleEnd && lineText[k + 1] === '$') {
        if (firstDollarDollarPos === -1) firstDollarDollarPos = k;
        dollarDollarCount++;
        k += 2;
        continue;
      }
      k++;
    }

    const hasMathLikeSyntax = (s: string): boolean => {
      if (!s) return false;
      if (/[=+*^_<>|∫∑∏∇∂≤≥≠≈≡∼→⇒∈⊂∪∩]|(?:^|\s)[+\-](?:\s|\d|[A-Za-z])|\\[A-Za-z]+/.test(s)) {
        return true;
      }
      return /^(?:[A-Za-z]|\d+(?:\.\d+)?)$/.test(s);
    };

    if (
      firstBeginMathEnv !== -1 &&
      (firstEndMathEnv === -1 || firstBeginMathEnv < firstEndMathEnv)
    ) {
      inMath = false;
    } else if (
      firstOpenBracket !== -1 &&
      (firstCloseBracket === -1 || firstOpenBracket < firstCloseBracket)
    ) {
      inMath = false;
    } else if (dollarDollarCount >= 2) {
      inMath = false;
    } else if (dollarDollarCount === 1) {
      const beforeDollar = lineText
        .slice(0, firstDollarDollarPos)
        .replace(/\\DIF(?:add|del)(?:begin|end)(?:FL)?\b/g, '')
        .trim();
      const afterDollar = lineText
        .slice(firstDollarDollarPos + 2, visibleEnd)
        .replace(/\\DIF(?:add|del)(?:begin|end)(?:FL)?\b/g, '')
        .trim();
      const beforeOutsideInline = beforeDollar.replace(/\$[^$]*\$/g, '').trim();
      if (
        beforeDollar.length === 0 ||
        (afterDollar.length > 0 &&
          hasMathLikeSyntax(afterDollar) &&
          !hasMathLikeSyntax(beforeOutsideInline))
      ) {
        inMath = false;
      }
    }
  }

  let tokStart: number | null = null;
  let tokEnd = 0;
  let foldedChars = '';
  let foldedCharStarts: number[] = [];
  let foldedCharEnds: number[] = [];
  let hasLetter = false;
  let hasDigit = false;

  const pushDirectToken = (
    startCol: number,
    endCol: number,
    text: string,
    norm: string,
    kind: SourceToken['kind'],
    rawSym?: string,
    tokInMath?: boolean,
    charStarts?: number[],
    charEnds?: number[],
  ): void => {
    const token: SourceToken = {
      text,
      norm,
      startCol,
      endCol,
      kind,
    };
    if (lineNumber !== undefined) {
      token.line = lineNumber;
    }
    if (includeMath) {
      if (rawSym !== undefined) token.rawSym = rawSym;
      if (tokInMath !== undefined) token.inMath = tokInMath;
    }
    if (charStarts && charEnds && charStarts.length > 0 && charStarts.length === charEnds.length) {
      token.charStarts = charStarts;
      token.charEnds = charEnds;
    }
    tokens.push(token);
  };

  const flushToken = (): void => {
    if (tokStart === null) return;
    const norm = normalizeMatchKey(foldedChars);
    if (norm.length > 0) {
      const kind: SourceToken['kind'] = !hasLetter && hasDigit ? 'number' : 'word';
      const hasCharOffsets =
        foldedCharStarts.length > 0 &&
        foldedCharStarts.length === foldedCharEnds.length;
      pushDirectToken(
        tokStart,
        tokEnd,
        lineText.slice(tokStart, tokEnd),
        norm,
        kind,
        includeMath ? foldedChars : undefined,
        includeMath ? inMath : undefined,
        hasCharOffsets ? foldedCharStarts : undefined,
        hasCharOffsets ? foldedCharEnds : undefined,
      );
    }
    tokStart = null;
    tokEnd = 0;
    foldedChars = '';
    foldedCharStarts = [];
    foldedCharEnds = [];
    hasLetter = false;
    hasDigit = false;
  };

  const appendFolded = (
    start: number,
    end: number,
    folded: string,
    letter: boolean,
    digit: boolean,
  ): void => {
    if (tokStart === null) {
      tokStart = start;
    }
    tokEnd = end;
    foldedChars += folded;
    const codePoints = Array.from(folded);
    const isCombiningOnly =
      codePoints.length > 0 && codePoints.every((cp) => COMBINING_MARK_RE.test(cp));
    if (
      isCombiningOnly &&
      foldedCharStarts.length > 0 &&
      foldedCharEnds[foldedCharEnds.length - 1] === start
    ) {
      foldedCharEnds[foldedCharEnds.length - 1] = end;
    } else {
      const graphemes = splitGraphemes(folded);
      for (let k = 0; k < graphemes.length; k++) {
        foldedCharStarts.push(start);
        foldedCharEnds.push(end);
      }
    }
    if (letter) hasLetter = true;
    if (digit) hasDigit = true;
  };

  const scanVerbatimLiteral = (start: number, vEnd: number): void => {
    const savedInMath = inMath;
    inMath = false;
    try {
      let j = start;
      while (j < vEnd) {
        const c = lineText[j];
        if (LETTER_RE.test(c) || COMBINING_MARK_RE.test(c)) {
          const cp = lineText.codePointAt(j);
          const fullChar = cp !== undefined && cp > 0xffff ? String.fromCodePoint(cp) : c;
          const step = fullChar.length > 0 ? fullChar.length : 1;
          appendFolded(j, j + step, fullChar, LETTER_RE.test(fullChar), false);
          j += step;
          continue;
        }
        if (DIGIT_RE.test(c)) {
          appendFolded(j, j + 1, c, false, true);
          j++;
          continue;
        }
        if (
          c === '.' &&
          tokStart !== null &&
          !hasLetter &&
          hasDigit &&
          j + 1 < vEnd &&
          DIGIT_RE.test(lineText[j + 1])
        ) {
          appendFolded(j, j + 1, '.', false, true);
          j++;
          continue;
        }
        flushToken();
        j++;
      }
      flushToken();
    } finally {
      inMath = savedInMath;
    }
  };

  const isWordContinueAt = (idx: number, end: number): boolean => {
    if (idx >= end) return false;
    const ch = lineText[idx];
    if (WORD_CHAR_OR_MARK_RE.test(ch)) return true;
    if (ch === '\\' && parseAccentOrSpecialChar(lineText, idx, end, false) !== null) return true;
    if (ch === '{' && parseBracedAccent(lineText, idx, end) !== null) return true;
    return false;
  };

  const skipOptionalBracket = (pos: number, end: number): number => {
    const sp = skipSpaces(lineText, pos, end);
    if (sp < end && lineText[sp] === '[') {
      const close = findMatchingDelim(lineText, sp, end, '[', ']');
      return close !== -1 ? close + 1 : end;
    }
    return pos;
  };

  const skipRequiredBrace = (pos: number, end: number): number => {
    const sp = skipSpaces(lineText, pos, end);
    if (sp < end && lineText[sp] === '{') {
      const close = findMatchingDelim(lineText, sp, end, '{', '}');
      return close !== -1 ? close + 1 : end;
    }
    return pos;
  };

  const scanRange = (start: number, end: number): void => {
    let i = start;
    while (i < end) {
      const ch = lineText[i];

      if (ch === '\\') {
        const verb = parseInlineVerbatim(lineText, i, end);
        if (verb !== null) {
          flushToken();
          if (!verb.isVerb && verb.bodyStart < verb.bodyEnd) {
            scanVerbatimLiteral(verb.bodyStart, verb.bodyEnd);
          }
          i = verb.nextPos;
          continue;
        }

        if (!(includeMath && inMath)) {
          const accent = parseAccentOrSpecialChar(lineText, i, end, false);
          if (accent) {
            appendFolded(i, accent.nextPos, accent.folded, true, false);
            i = accent.nextPos;
            continue;
          }
        }

        if (includeMath && i + 1 < end) {
          const nextCh = lineText[i + 1];
          if (nextCh === '(' || nextCh === '[') {
            flushToken();
            inMath = true;
            i += 2;
            continue;
          }
          if (nextCh === ')' || nextCh === ']') {
            flushToken();
            inMath = false;
            i += 2;
            continue;
          }
          if (inMath && nextCh === '|') {
            flushToken();
            pushDirectToken(i, i + 2, '\\|', '∥', 'math', '∥', true);
            i += 2;
            continue;
          }
        }

        if (i + 1 < end && lineText[i + 1] === '-') {
          if (tokStart !== null && isWordContinueAt(i + 2, end)) {
            tokEnd = i + 2;
            i += 2;
            continue;
          }
          flushToken();
          i += 2;
          continue;
        }

        if (i + 1 < end && lineText[i + 1] === '\\') {
          flushToken();
          i += 2;
          if (i < end && lineText[i] === '*') i++;
          const bracketPos =
            includeMath && inMath && !opts?.allowSpaceBeforeRowSpacing
              ? i
              : skipSpaces(lineText, i, end);
          if (bracketPos < end && lineText[bracketPos] === '[') {
            const close = findMatchingDelim(lineText, bracketPos, end, '[', ']');
            if (close !== -1) {
              const dimText = lineText.slice(bracketPos + 1, close).trim();
              if (isRowSpacingDimen(dimText, opts?.declaredLengthMacros)) {
                i = close + 1;
              }
            }
          }
          continue;
        }

        if (i + 1 < end && !isAsciiLetter(lineText[i + 1])) {
          flushToken();
          i += 2;
          continue;
        }

        let cmdEnd = i + 1;
        while (cmdEnd < end && isAsciiLetter(lineText[cmdEnd])) {
          cmdEnd++;
        }
        const cmd = lineText.slice(i + 1, cmdEnd);
        flushToken();

        if (includeMath && inMath) {
          if (Object.prototype.hasOwnProperty.call(MATH_COMMAND_TO_CANONICAL, cmd)) {
            const sym = MATH_COMMAND_TO_CANONICAL[cmd];
            pushDirectToken(i, cmdEnd, lineText.slice(i, cmdEnd), sym.toLowerCase(), 'math', sym, true);
            i = cmdEnd;
            continue;
          }
          if (MATH_WORD_OPERATORS.has(cmd)) {
            pushDirectToken(i, cmdEnd, lineText.slice(i, cmdEnd), cmd.toLowerCase(), 'word', cmd, true);
            i = cmdEnd;
            continue;
          }
        }

        if (LOGO_MACROS[cmd]) {
          let logoEnd = cmdEnd;
          if (logoEnd < end && lineText[logoEnd] === '{') {
            const close = findMatchingDelim(lineText, logoEnd, end, '{', '}');
            if (close !== -1 && lineText.slice(logoEnd + 1, close).trim() === '') {
              logoEnd = close + 1;
            }
          }
          const logoText = LOGO_MACROS[cmd];
          pushDirectToken(i, logoEnd, logoText, normalizeMatchKey(logoText), 'word', logoText, false);
          i = logoEnd;
          continue;
        }

        if (CITE_REF_MACROS.has(cmd)) {
          let cur = cmdEnd;
          if (cur < end && lineText[cur] === '*') cur++;
          for (let opt = 0; opt < 2; opt++) {
            const nextCur = skipOptionalBracket(cur, end);
            if (nextCur === cur) break;
            cur = nextCur;
          }
          const braceCur = skipSpaces(lineText, cur, end);
          if (braceCur < end && lineText[braceCur] === '{') {
            const close = findMatchingDelim(lineText, braceCur, end, '{', '}');
            cur = close !== -1 ? close + 1 : end;
          }
          pushDirectToken(i, cur, lineText.slice(i, cur), '', 'macro', undefined, false);
          i = cur;
          continue;
        }

        if (cmd === 'item') {
          const cur = skipSpaces(lineText, cmdEnd, end);
          if (cur < end && lineText[cur] === '[') {
            const close = findMatchingDelim(lineText, cur, end, '[', ']');
            if (close !== -1) {
              scanRange(cur + 1, close);
              flushToken();
              i = close + 1;
            } else {
              scanRange(cur + 1, end);
              flushToken();
              i = end;
            }
          } else {
            i = cmdEnd;
          }
          continue;
        }

        if (cmd === 'begin' || cmd === 'end') {
          let cur = cmdEnd;
          if (cur < end && lineText[cur] === '*') cur++;
          const braceStart = skipSpaces(lineText, cur, end);
          if (braceStart < end && lineText[braceStart] === '{') {
            const close = findMatchingDelim(lineText, braceStart, end, '{', '}');
            if (close === -1) {
              i = end;
              continue;
            }
            const envName = lineText.slice(braceStart + 1, close).trim();
            cur = close + 1;
            if (includeMath && DISPLAY_MATH_ENVS.has(envName)) {
              if (cmd === 'begin') {
                const reqArgs = DISPLAY_MATH_ENV_REQUIRED_ARGS.get(envName) ?? 0;
                for (let r = 0; r < reqArgs; r++) {
                  cur = skipRequiredBrace(cur, end);
                }
              }
              flushToken();
              inMath = cmd === 'begin';
              i = cur;
              continue;
            }
            if (cmd === 'begin') {
              if (ENV_WITH_OPT_OPTION.has(envName)) {
                cur = skipOptionalBracket(cur, end);
              }
              if (ENV_WITH_SECOND_ARG.has(envName)) {
                cur = skipRequiredBrace(cur, end);
              }
            }
            i = cur;
          } else {
            i = cmdEnd;
          }
          continue;
        }

        if (cmd === 'vskip' || cmd === 'hskip') {
          let cur = skipSpaces(lineText, cmdEnd, end);
          const rest = lineText.slice(cur, end);
          const m = rest.match(
            /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp)(?:\s+(?:plus|minus)\s+[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|fil{1,3}))*/i,
          );
          if (m) {
            cur += m[0].length;
          }
          i = cur;
          continue;
        }

        if (ZERO_ARG_SKIP_MACROS.has(cmd)) {
          i = cmdEnd;
          continue;
        }

        const skipSpec = SKIP_MACRO_SPECS.get(cmd);
        if (skipSpec) {
          let cur = cmdEnd;
          if (skipSpec.allowStar && cur < end && lineText[cur] === '*') cur++;
          if (skipSpec.optionalCmdFirst) {
            const sp = skipSpaces(lineText, cur, end);
            if (sp < end && lineText[sp] === '\\') {
              let cEnd = sp + 1;
              while (cEnd < end && isAsciiLetter(lineText[cEnd])) cEnd++;
              cur = cEnd;
            } else {
              cur = skipRequiredBrace(cur, end);
            }
          }
          for (let opt = 0; opt < skipSpec.maxOptional; opt++) {
            const nextCur = skipOptionalBracket(cur, end);
            if (nextCur === cur) break;
            cur = nextCur;
          }
          for (let req = 0; req < skipSpec.required; req++) {
            cur = skipRequiredBrace(cur, end);
          }
          i = cur;
          continue;
        }

        const wrapSpec = WRAP_MACRO_SPECS.get(cmd);
        if (wrapSpec) {
          let cur = cmdEnd;
          if (wrapSpec.allowStar && cur < end && lineText[cur] === '*') cur++;
          for (let opt = 0; opt < wrapSpec.maxOptional; opt++) {
            const nextCur = skipOptionalBracket(cur, end);
            if (nextCur === cur) break;
            cur = nextCur;
          }
          for (let req = 0; req < wrapSpec.skipRequired; req++) {
            cur = skipRequiredBrace(cur, end);
          }
          const argStart = skipSpaces(lineText, cur, end);
          if (argStart < end && lineText[argStart] === '{') {
            const close = findMatchingDelim(lineText, argStart, end, '{', '}');
            const isTextInMath = includeMath && TEXT_IN_MATH_MACROS.has(cmd);
            const savedInMath = inMath;
            if (isTextInMath) {
              inMath = false;
            }
            try {
              if (close !== -1) {
                scanRange(argStart + 1, close);
                flushToken();
                i = close + 1;
              } else {
                scanRange(argStart + 1, end);
                flushToken();
                i = end;
              }
            } finally {
              if (isTextInMath) {
                inMath = savedInMath;
              }
            }
          } else {
            i = cur;
          }
          continue;
        }

        if (
          includeMath &&
          inMath &&
          opts?.onUnknownMathMacro &&
          !STANDARD_NON_OPAQUE_MATH_MACROS.has(cmd)
        ) {
          opts.onUnknownMathMacro(cmd);
        }
        i = cmdEnd;
        if (i < end && lineText[i] === '*') i++;
        continue;
      }

      if (includeMath && ch === '$') {
        flushToken();
        if (i + 1 < end && lineText[i + 1] === '$') {
          inMath = !inMath;
          i += 2;
        } else {
          inMath = !inMath;
          i += 1;
        }
        continue;
      }

      if (ch === '{') {
        if (!(includeMath && inMath)) {
          const bracedAccent = parseBracedAccent(lineText, i, end);
          if (bracedAccent) {
            appendFolded(i, bracedAccent.nextPos, bracedAccent.folded, true, false);
            i = bracedAccent.nextPos;
            continue;
          }
        }
        flushToken();
        const close = findMatchingDelim(lineText, i, end, '{', '}');
        if (close !== -1) {
          scanRange(i + 1, close);
          flushToken();
          i = close + 1;
        } else {
          scanRange(i + 1, end);
          flushToken();
          i = end;
        }
        continue;
      }

      if (ch === '}') {
        flushToken();
        i++;
        continue;
      }

      if (LETTER_RE.test(ch) || COMBINING_MARK_RE.test(ch)) {
        const cpLen = ch.length;
        const cp = lineText.codePointAt(i);
        const fullChar = cp !== undefined && cp > 0xffff ? String.fromCodePoint(cp) : ch;
        const step = fullChar.length;
        if (includeMath && inMath) {
          flushToken();
          const sym = foldMathChar(fullChar);
          const norm = normalizeMatchKey(sym) || (GREEK_CHAR_RE.test(sym) ? sym.toLowerCase() : '');
          if (norm.length > 0) {
            pushDirectToken(i, i + step, fullChar, norm, 'word', sym, true);
          }
          i += step > 0 ? step : cpLen;
          continue;
        }
        appendFolded(i, i + step, fullChar, LETTER_RE.test(fullChar), false);
        i += step > 0 ? step : cpLen;
        continue;
      }

      if (DIGIT_RE.test(ch)) {
        appendFolded(i, i + 1, ch, false, true);
        i++;
        continue;
      }

      if (includeMath && inMath) {
        const sym = foldMathChar(ch);
        if (MATH_SYMBOL_CHARS.has(sym)) {
          flushToken();
          pushDirectToken(i, i + 1, ch, sym.toLowerCase(), 'math', sym, true);
          i++;
          continue;
        }
      }

      if (ch === "'" || ch === '\u2019' || ch === '\u2018') {
        if (tokStart !== null && isWordContinueAt(i + 1, end)) {
          appendFolded(i, i + 1, "'", hasLetter, hasDigit);
          i++;
          continue;
        }
        flushToken();
        i++;
        continue;
      }

      if (ch === '.') {
        if (tokStart !== null && !hasLetter && hasDigit && i + 1 < end && DIGIT_RE.test(lineText[i + 1])) {
          appendFolded(i, i + 1, '.', false, true);
          i++;
          continue;
        }
        flushToken();
        i++;
        continue;
      }

      flushToken();
      i++;
    }
    flushToken();
  };

  scanRange(0, visibleEnd);
  return tokens;
}
