import type {
  AnalyzedDisplayMathBlock,
  AnalyzedDisplayMathLine,
  DisplayMathBlock,
  DisplayMathLineSegment,
  DisplayMathLogicalRow,
  DisplayMathRowSegment,
} from './types.ts';
import {
  DISPLAY_MATH_ENVS,
  DISPLAY_MATH_ENV_REQUIRED_ARGS,
  DISPLAY_MATH_METADATA_SPECS,
  DISPLAY_MATH_METADATA_ZERO_ARG,
  LITERAL_PAREN_TAG_RE,
  MATH_COMMAND_TO_CANONICAL,
  MULTI_ROW_MATH_ENVS,
  SPACE_SKIPPING_ROW_BREAK_ENVS,
  STANDALONE_PAREN_TAG_RE,
  TAG_EXTRA_SYMBOL_MACROS,
  TAG_TEXT_WRAPPER_CMDS,
  VERBATIM_ENVS,
  isAsciiLetter,
  normalizeEquationTagText,
  readBracedEnvName,
  skipSpaces,
} from './tables.ts';
import { extractDeclaredLengthMacros, isRowSpacingDimen } from './tex-macros.ts';
import { tokenizeLatexLine } from './latex-tokenize.ts';
import {
  findMatchingDelim,
  findUnescapedCommentStart,
  skipInlineVerbatim,
} from '../tex-scan.ts';

/**
 * Collect all outermost display-math blocks across `lines`, ignoring `%` comments and verbatim blocks.
 */
export function collectAllDisplayMathBlocks(lines: ReadonlyArray<string>): DisplayMathBlock[] {
  const blocks: DisplayMathBlock[] = [];

  let activeVerbatimEnv: string | null = null;
  let activeBlock: { startLine: number; startCol: number; envName: string; sameEnvDepth: number } | null = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const ln = idx + 1;
    const rawLine = lines[idx] ?? '';

    let resumeCol = 0;
    if (activeVerbatimEnv !== null) {
      const endNeedle = `\\end{${activeVerbatimEnv}}`;
      const endIdx = rawLine.indexOf(endNeedle);
      if (endIdx === -1) continue;
      activeVerbatimEnv = null;
      resumeCol = endIdx + endNeedle.length;
    }

    const end = findUnescapedCommentStart(rawLine);
    let i = resumeCol;
    while (i < end) {
      const verbEnd = skipInlineVerbatim(rawLine, i, end);
      if (verbEnd !== null) {
        i = verbEnd;
        continue;
      }
      const ch = rawLine[i];
      if (ch === '\\') {
        if (i + 1 >= end) break;
        const nextCh = rawLine[i + 1];

        if (nextCh === '[') {
          if (activeBlock === null) {
            activeBlock = { startLine: ln, startCol: i, envName: '\\[', sameEnvDepth: 1 };
          }
          i += 2;
          continue;
        }
        if (nextCh === ']') {
          if (activeBlock !== null && activeBlock.envName === '\\[') {
            blocks.push({
              startLine: activeBlock.startLine,
              endLine: ln,
              envName: '\\[',
              isMultiRow: false,
            });
            activeBlock = null;
          }
          i += 2;
          continue;
        }

        if (!isAsciiLetter(nextCh)) {
          i += 2;
          continue;
        }

        let cmdEnd = i + 1;
        while (cmdEnd < end && isAsciiLetter(rawLine[cmdEnd])) {
          cmdEnd++;
        }
        const cmd = rawLine.slice(i + 1, cmdEnd);
        if (cmd === 'begin' || cmd === 'end') {
          const parsed = readBracedEnvName(rawLine, cmdEnd, end);
          if (parsed) {
            const { envName, nextPos } = parsed;
            if (cmd === 'begin' && activeBlock === null && VERBATIM_ENVS.has(envName)) {
              activeVerbatimEnv = envName;
              i = end;
              continue;
            }
            if (DISPLAY_MATH_ENVS.has(envName)) {
              if (cmd === 'begin') {
                if (activeBlock === null) {
                  activeBlock = { startLine: ln, startCol: i, envName, sameEnvDepth: 1 };
                } else if (activeBlock.envName === envName) {
                  activeBlock.sameEnvDepth += 1;
                }
              } else if (activeBlock !== null && activeBlock.envName === envName) {
                activeBlock.sameEnvDepth -= 1;
                if (activeBlock.sameEnvDepth <= 0) {
                  blocks.push({
                    startLine: activeBlock.startLine,
                    endLine: ln,
                    envName,
                    isMultiRow: MULTI_ROW_MATH_ENVS.has(envName),
                  });
                  activeBlock = null;
                }
              }
            }
            i = nextPos;
            continue;
          }
        }
        i = cmdEnd;
        continue;
      }

      if (ch === '$' && i + 1 < end && rawLine[i + 1] === '$') {
        if (activeBlock === null) {
          activeBlock = { startLine: ln, startCol: i, envName: '$$', sameEnvDepth: 1 };
        } else if (activeBlock.envName === '$$') {
          blocks.push({
            startLine: activeBlock.startLine,
            endLine: ln,
            envName: '$$',
            isMultiRow: false,
          });
          activeBlock = null;
        }
        i += 2;
        continue;
      }

      i++;
    }
  }

  if (activeBlock !== null) {
    blocks.push({
      startLine: activeBlock.startLine,
      endLine: lines.length,
      envName: activeBlock.envName,
      isMultiRow: MULTI_ROW_MATH_ENVS.has(activeBlock.envName),
    });
  }

  return blocks;
}

export function findDisplayMathBlockInList(
  blocks: ReadonlyArray<DisplayMathBlock>,
  lineNumber: number,
): DisplayMathBlock | null {
  if (!Number.isFinite(lineNumber) || lineNumber < 1 || blocks.length === 0) {
    return null;
  }
  const targetLine = Math.floor(lineNumber);
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (blocks[mid].endLine < targetLine) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const matching: DisplayMathBlock[] = [];
  for (let i = lo; i < blocks.length && blocks[i].startLine <= targetLine; i++) {
    const b = blocks[i];
    if (b.startLine <= targetLine && targetLine <= b.endLine) {
      matching.push(b);
    }
  }
  if (matching.length === 0) return null;
  if (matching.length === 1) return matching[0];

  const interior = matching.find((b) => targetLine > b.startLine && targetLine < b.endLine);
  if (interior) return interior;
  const multiLine = matching.find((b) => b.endLine > b.startLine);
  return multiLine ?? matching[matching.length - 1];
}

/**
 * Find the outermost display-math block (`equation`, `align`, `gather`, `\[...\]`, `$$...$$`, etc.)
 * enclosing `lineNumber` (1-based), ignoring `%` comments (including `%DIFDELCMD`) and verbatim blocks.
 */
export function findEnclosingDisplayMathBlock(
  sourceFileText: string,
  lineNumber: number,
): DisplayMathBlock | null {
  if (!sourceFileText || !Number.isFinite(lineNumber) || lineNumber < 1) {
    return null;
  }
  return findDisplayMathBlockInList(
    collectAllDisplayMathBlocks(sourceFileText.split(/\r\n|\r|\n/)),
    lineNumber,
  );
}

function parseNonBodyDisplayLine(lineText: string): 'blank' | 'delimiter' | 'metadata' | 'body' {
  const end = findUnescapedCommentStart(lineText);
  let i = 0;
  let sawDelimiter = false;
  let sawMetadata = false;
  let sawLineBreak = false;

  while (i < end) {
    if (skipInlineVerbatim(lineText, i, end) !== null) {
      return 'body';
    }
    const ch = lineText[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch !== '\\') {
      if (ch === '$' && i + 1 < end && lineText[i + 1] === '$') {
        sawDelimiter = true;
        i += 2;
        continue;
      }
      return 'body';
    }

    if (i + 1 >= end) return 'body';
    const nextCh = lineText[i + 1];
    if (nextCh === '[' || nextCh === ']') {
      sawDelimiter = true;
      i += 2;
      continue;
    }
    if (nextCh === '\\') {
      sawLineBreak = true;
      let cur = i + 2;
      if (cur < end && lineText[cur] === '*') cur++;
      if (cur < end && lineText[cur] === '[') {
        const close = findMatchingDelim(lineText, cur, end, '[', ']');
        if (close === -1) return 'body';
        const dimText = lineText.slice(cur + 1, close).trim();
        if (isRowSpacingDimen(dimText)) {
          cur = close + 1;
        }
      }
      i = cur;
      continue;
    }
    if (!isAsciiLetter(nextCh)) {
      return 'body';
    }

    let cmdEnd = i + 1;
    while (cmdEnd < end && isAsciiLetter(lineText[cmdEnd])) {
      cmdEnd++;
    }
    const cmd = lineText.slice(i + 1, cmdEnd);

    if (DISPLAY_MATH_METADATA_ZERO_ARG.has(cmd)) {
      sawMetadata = true;
      i = cmdEnd;
      continue;
    }

    const metaSpec = DISPLAY_MATH_METADATA_SPECS.get(cmd);
    if (metaSpec) {
      let cur = cmdEnd;
      if (metaSpec.allowStar && cur < end && lineText[cur] === '*') cur++;
      for (let opt = 0; opt < metaSpec.maxOptional; opt++) {
        const optSp = skipSpaces(lineText, cur, end);
        if (optSp >= end || lineText[optSp] !== '[') break;
        const optClose = findMatchingDelim(lineText, optSp, end, '[', ']');
        if (optClose === -1) return 'body';
        cur = optClose + 1;
      }
      for (let req = 0; req < metaSpec.required; req++) {
        const argSp = skipSpaces(lineText, cur, end);
        if (argSp >= end || lineText[argSp] !== '{') return 'body';
        const argClose = findMatchingDelim(lineText, argSp, end, '{', '}');
        if (argClose === -1) return 'body';
        cur = argClose + 1;
      }
      sawMetadata = true;
      i = cur;
      continue;
    }

    if (cmd === 'begin' || cmd === 'end') {
      const parsed = readBracedEnvName(lineText, cmdEnd, end);
      if (!parsed || !DISPLAY_MATH_ENVS.has(parsed.envName)) {
        return 'body';
      }
      sawDelimiter = true;
      let cur = parsed.nextPos;
      if (cmd === 'begin') {
        const reqArgs = DISPLAY_MATH_ENV_REQUIRED_ARGS.get(parsed.envName) ?? 0;
        for (let r = 0; r < reqArgs; r++) {
          const argSp = skipSpaces(lineText, cur, end);
          if (argSp >= end || lineText[argSp] !== '{') {
            return 'body';
          }
          const argClose = findMatchingDelim(lineText, argSp, end, '{', '}');
          if (argClose === -1) {
            return 'body';
          }
          cur = argClose + 1;
        }
      }
      i = cur;
      continue;
    }

    return 'body';
  }

  if (sawDelimiter && !sawLineBreak) return 'delimiter';
  if (sawMetadata || sawLineBreak || sawDelimiter) return 'metadata';
  return 'blank';
}

export function isPureMathDelimiterLine(lineText: string): boolean {
  return parseNonBodyDisplayLine(lineText) === 'delimiter';
}

export function isNonBodyDisplayLine(lineText: string): boolean {
  return parseNonBodyDisplayLine(lineText) !== 'body';
}

function extractLiteralParenTags(maskedText: string, out: Set<string>): void {
  if (!maskedText || !maskedText.includes('(')) return;
  LITERAL_PAREN_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LITERAL_PAREN_TAG_RE.exec(maskedText)) !== null) {
    out.add(`(${m[1].toLowerCase()})`);
  }
}

function stripDisplayWrappersForStandaloneCell(cell: string): string {
  let s = cell.trim();
  let changed = true;
  while (changed && s.length > 0) {
    changed = false;
    if (s.startsWith('\\[') || s.startsWith('\\]') || s.startsWith('$$')) {
      s = s.slice(2).trim();
      changed = true;
      continue;
    }
    if (s.endsWith('\\[') || s.endsWith('\\]') || s.endsWith('$$')) {
      s = s.slice(0, -2).trim();
      changed = true;
      continue;
    }
    if (s.endsWith('\\\\*')) {
      s = s.slice(0, -3).trim();
      changed = true;
      continue;
    }
    if (s.endsWith('\\\\')) {
      s = s.slice(0, -2).trim();
      changed = true;
      continue;
    }
    if (s.startsWith('\\begin') || s.startsWith('\\end')) {
      const cmdLen = s.startsWith('\\begin') ? 6 : 4;
      const parsed = readBracedEnvName(s, cmdLen, s.length);
      if (parsed && DISPLAY_MATH_ENVS.has(parsed.envName)) {
        let cur = parsed.nextPos;
        if (cmdLen === 6) {
          let req = DISPLAY_MATH_ENV_REQUIRED_ARGS.get(parsed.envName) ?? 0;
          while (req > 0) {
            const sp = skipSpaces(s, cur, s.length);
            if (sp >= s.length || s[sp] !== '{') break;
            const close = findMatchingDelim(s, sp, s.length, '{', '}');
            if (close === -1) break;
            cur = close + 1;
            req -= 1;
          }
        }
        s = s.slice(cur).trim();
        changed = true;
        continue;
      }
    }
    const endIdx = s.lastIndexOf('\\end');
    if (endIdx !== -1 && endIdx > 0) {
      const parsed = readBracedEnvName(s, endIdx + 4, s.length);
      if (
        parsed &&
        DISPLAY_MATH_ENVS.has(parsed.envName) &&
        s.slice(parsed.nextPos).trim().length === 0
      ) {
        s = s.slice(0, endIdx).trim();
        changed = true;
      }
    }
  }
  return s;
}

function extractStandaloneLiteralParenTags(maskedText: string, out: Set<string>): void {
  if (!maskedText || !maskedText.includes('(')) return;
  const cells: string[] = [];
  let cellStart = 0;
  let braceDepth = 0;
  let i = 0;
  while (i < maskedText.length) {
    const verbEnd = skipInlineVerbatim(maskedText, i, maskedText.length);
    if (verbEnd !== null) {
      i = verbEnd;
      continue;
    }
    const ch = maskedText[i];
    if (ch === '\\' && i + 1 < maskedText.length) {
      i += 2;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth -= 1;
    } else if (ch === '&' && braceDepth === 0) {
      cells.push(maskedText.slice(cellStart, i));
      cellStart = i + 1;
    }
    i += 1;
  }
  cells.push(maskedText.slice(cellStart));

  for (const rawCell of cells) {
    const stripped = stripDisplayWrappersForStandaloneCell(rawCell);
    if (!stripped) continue;
    const m = STANDALONE_PAREN_TAG_RE.exec(stripped);
    if (m) {
      out.add(`(${m[1].toLowerCase()})`);
    }
  }
}

function unwrapExplicitTagBody(rawTagBody: string): string {
  let s = rawTagBody;
  for (let pass = 0; pass < 4; pass++) {
    let out = '';
    let changed = false;
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '$') {
        i += 1;
        changed = true;
        continue;
      }
      if (ch === '\\') {
        if (i + 1 >= s.length) {
          i += 1;
          continue;
        }
        const nc = s[i + 1];
        if (!isAsciiLetter(nc)) {
          if (nc === ' ' || nc === ',' || nc === ';' || nc === ':' || nc === '!') {
            changed = true;
          } else {
            out += nc;
          }
          i += 2;
          continue;
        }
        let cmdEnd = i + 1;
        while (cmdEnd < s.length && isAsciiLetter(s[cmdEnd])) {
          cmdEnd++;
        }
        const cmd = s.slice(i + 1, cmdEnd);
        if (cmd === 'quad' || cmd === 'qquad') {
          changed = true;
          i = cmdEnd;
          continue;
        }
        if (TAG_TEXT_WRAPPER_CMDS.has(cmd)) {
          const sp = skipSpaces(s, cmdEnd, s.length);
          if (sp < s.length && s[sp] === '{') {
            const close = findMatchingDelim(s, sp, s.length, '{', '}');
            if (close !== -1) {
              out += s.slice(sp + 1, close);
              changed = true;
              i = close + 1;
              continue;
            }
          }
          changed = true;
          i = cmdEnd;
          continue;
        }
        const sym = TAG_EXTRA_SYMBOL_MACROS[cmd] ?? MATH_COMMAND_TO_CANONICAL[cmd];
        if (sym !== undefined) {
          out += sym;
          changed = true;
          i = cmdEnd;
          continue;
        }
        out += cmd;
        i = cmdEnd;
        continue;
      }
      if (ch === '{' || ch === '}') {
        changed = true;
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
    }
    s = out;
    if (!changed) break;
  }
  return s;
}

function extractExplicitTagNormalizedLabels(
  rawTagBody: string,
  starred: boolean,
  out: Set<string>,
): void {
  const cleaned = unwrapExplicitTagBody(rawTagBody);
  const norm = normalizeEquationTagText(cleaned);
  if (!norm) return;
  const label = starred ? norm : `(${norm})`;
  out.add(label);
  if (label.includes('⋆')) {
    out.add(label.replace(/⋆/g, '*'));
  }
}

/**
 * Analyze a display-math block across lines, tracking multi-line metadata continuations,
 * explicit `\tag`, row terminators (`\\` outside nested sub-environments), multi-line
 * row spacing dimensions (`\\%\n[2pt]`), and literal `(n)` body expressions while
 * preserving exact character column offsets in `maskedText`.
 */
export function analyzeDisplayMathBlock(
  lines: ReadonlyArray<string>,
  startLine: number,
  endLine: number,
  opts?: { envName?: string; declaredLengthMacros?: ReadonlySet<string> },
): AnalyzedDisplayMathBlock {
  const declaredLengths = opts?.declaredLengthMacros ?? extractDeclaredLengthMacros(lines, endLine);
  const byLine = new Map<number, AnalyzedDisplayMathLine>();
  const explicitTagLabels = new Set<string>();
  const literalParenTags = new Set<string>();
  const standaloneLiteralParenTags = new Set<string>();
  let blockHasExplicitTag = false;

  interface PendingMetaState {
    allowStar: boolean;
    remainingOptional: number;
    remainingRequired: number;
    inDelim: { open: '[' | '{'; close: ']' | '}'; depth: number } | null;
    optionalDimenOnly?: boolean;
    allowSpaceSkip?: boolean;
    captureTag?: { starred: boolean; rawChars: string[] };
  }

  let pending: PendingMetaState | null = null;
  const innerEnvStack: string[] = [];
  let braceDepth = 0;
  let displayBaseBraceDepth = 0;
  let sawDisplayOpener = false;
  let activeDisplayEnv: string | null = opts?.envName ?? null;
  const allowSpaceBeforeRowSpacing = (): boolean => {
    const curEnv =
      innerEnvStack.length > 0 ? innerEnvStack[innerEnvStack.length - 1] : activeDisplayEnv;
    return Boolean(curEnv && SPACE_SKIPPING_ROW_BREAK_ENVS.has(curEnv));
  };

  for (let ln = startLine; ln <= endLine; ln++) {
    const rawLine = lines[ln - 1] ?? '';
    const end = findUnescapedCommentStart(rawLine);
    const maskedChars = rawLine.slice(0, end).split('');
    const maskRange = (from: number, to: number): void => {
      const lo = Math.max(0, from);
      const hi = Math.min(end, to);
      for (let k = lo; k < hi; k++) {
        maskedChars[k] = ' ';
      }
    };

    let sawBody = false;
    let sawDelimiter = false;
    let sawMetadata = false;
    let sawLineBreak = false;
    let sawDisplayCloser = false;
    let endsRow = false;
    let lineHasExplicitTag = false;
    const lineExplicitTagLabels = new Set<string>();
    let segStart = 0;
    let segSawBody = false;
    let segExplicitTags = new Set<string>();
    const lineSegments: DisplayMathLineSegment[] = [];
    const lineProseRanges: Array<{ startCol: number; endCol: number }> = [];
    const recordPreOpenerProse = (openerCol: number): void => {
      if (openerCol > 0 && rawLine.slice(0, openerCol).trim().length > 0) {
        lineProseRanges.push({ startCol: 0, endCol: openerCol });
      }
    };
    const recordPostCloserProse = (closerEndCol: number): void => {
      if (closerEndCol < end && rawLine.slice(closerEndCol, end).trim().length > 0) {
        lineProseRanges.push({ startCol: closerEndCol, endCol: end });
      }
    };
    let justSetOptionalDimenPending = false;
    const tryMatchRowSpacingBracket = (openCol: number): number | null => {
      if (openCol >= end || rawLine[openCol] !== '[') return null;
      const close = findMatchingDelim(rawLine, openCol, end, '[', ']');
      if (close !== -1) {
        const dimText = rawLine.slice(openCol + 1, close).trim();
        if (!isRowSpacingDimen(dimText, declaredLengths)) return null;
        sawMetadata = true;
        maskRange(openCol, close + 1);
        pending = null;
        return close + 1;
      }

      const scanBracketSegment = (
        text: string,
        from: number,
        to: number,
        initDepth: number,
      ): { depth: number; closeIdx: number } => {
        let d = initDepth;
        for (let k = from; k < to; k++) {
          if (text[k] === '\\' && k + 1 < to) {
            k += 1;
            continue;
          }
          if (text[k] === '[') {
            d += 1;
          } else if (text[k] === ']') {
            d -= 1;
            if (d <= 0) {
              return { depth: 0, closeIdx: k };
            }
          }
        }
        return { depth: d, closeIdx: -1 };
      };

      const firstRes = scanBracketSegment(rawLine, openCol + 1, end, 1);
      if (firstRes.depth <= 0) return null;
      const parts: string[] = [rawLine.slice(openCol + 1, end).trim()];
      let curDepth = firstRes.depth;
      const maxLookLn = Math.min(endLine, ln + 4);
      for (let lookLn = ln + 1; lookLn <= maxLookLn; lookLn++) {
        const lookRaw = lines[lookLn - 1] ?? '';
        const lookEnd = findUnescapedCommentStart(lookRaw);
        const stepRes = scanBracketSegment(lookRaw, 0, lookEnd, curDepth);
        if (stepRes.closeIdx !== -1) {
          parts.push(lookRaw.slice(0, stepRes.closeIdx).trim());
          const joined = parts.filter(Boolean).join(' ').trim();
          if (!isRowSpacingDimen(joined, declaredLengths)) return null;
          sawMetadata = true;
          maskRange(openCol, end);
          pending = {
            allowStar: false,
            remainingOptional: 1,
            remainingRequired: 0,
            inDelim: { open: '[', close: ']', depth: firstRes.depth },
          };
          return end;
        }
        parts.push(lookRaw.slice(0, lookEnd).trim());
        curDepth = stepRes.depth;
      }
      return null;
    };
    let i = 0;

    while (i < end) {
      if (pending !== null) {
        if (pending.inDelim !== null) {
          sawMetadata = true;
          if (rawLine[i] === '\\' && i + 1 < end) {
            if (pending.captureTag) {
              pending.captureTag.rawChars.push(rawLine.slice(i, i + 2));
            }
            maskRange(i, i + 2);
            i += 2;
            continue;
          }
          const ch = rawLine[i];
          maskRange(i, i + 1);
          if (ch === pending.inDelim.open) {
            pending.inDelim.depth += 1;
            if (pending.captureTag) {
              pending.captureTag.rawChars.push(ch);
            }
          } else if (ch === pending.inDelim.close) {
            pending.inDelim.depth -= 1;
            if (pending.inDelim.depth <= 0) {
              if (pending.captureTag) {
                const capturedTags = new Set<string>();
                extractExplicitTagNormalizedLabels(
                  pending.captureTag.rawChars.join(''),
                  pending.captureTag.starred,
                  capturedTags,
                );
                for (const label of capturedTags) {
                  lineExplicitTagLabels.add(label);
                  segExplicitTags.add(label);
                  explicitTagLabels.add(label);
                }
              }
              if (pending.inDelim.open === '[') {
                pending.remainingOptional = Math.max(0, pending.remainingOptional - 1);
              } else {
                pending.remainingRequired = Math.max(0, pending.remainingRequired - 1);
              }
              pending.inDelim = null;
              if (
                pending.remainingOptional === 0 &&
                pending.remainingRequired === 0 &&
                !pending.allowStar
              ) {
                pending = null;
              }
            } else if (pending.captureTag) {
              pending.captureTag.rawChars.push(ch);
            }
          } else if (pending.captureTag) {
            pending.captureTag.rawChars.push(ch);
          }
          i += 1;
          continue;
        }

        const ch = rawLine[i];
        if (ch === ' ' || ch === '\t' || ch === '\r') {
          i += 1;
          continue;
        }

        if (pending.optionalDimenOnly) {
          if (pending.allowStar && ch === '*') {
            sawMetadata = true;
            maskRange(i, i + 1);
            pending.allowStar = false;
            i = pending.allowSpaceSkip ? skipSpaces(rawLine, i + 1, end) : i + 1;
            if (i < end && rawLine[i] === '[') {
              const nextCol = tryMatchRowSpacingBracket(i);
              if (nextCol !== null) {
                i = nextCol;
                continue;
              }
            } else if (i === end && (pending.allowSpaceSkip || end < rawLine.length)) {
              justSetOptionalDimenPending = true;
              continue;
            }
            pending = null;
            continue;
          } else if (ch === '[') {
            const nextCol = tryMatchRowSpacingBracket(i);
            if (nextCol !== null) {
              i = nextCol;
              continue;
            }
          }
          pending = null;
          continue;
        }

        if (pending.allowStar && ch === '*') {
          sawMetadata = true;
          maskRange(i, i + 1);
          pending.allowStar = false;
          if (pending.captureTag) {
            pending.captureTag.starred = true;
          }
          if (pending.remainingOptional === 0 && pending.remainingRequired === 0) {
            pending = null;
          }
          i += 1;
          continue;
        }
        if (pending.remainingOptional > 0) {
          if (ch === '[') {
            sawMetadata = true;
            maskRange(i, i + 1);
            pending.allowStar = false;
            pending.inDelim = { open: '[', close: ']', depth: 1 };
            i += 1;
            continue;
          }
          pending.remainingOptional = 0;
          if (pending.remainingRequired === 0) {
            pending = null;
          }
          continue;
        }
        if (pending.remainingRequired > 0) {
          if (ch === '{') {
            sawMetadata = true;
            maskRange(i, i + 1);
            pending.allowStar = false;
            pending.inDelim = { open: '{', close: '}', depth: 1 };
            i += 1;
            continue;
          }
          pending = null;
          continue;
        }
        pending = null;
        continue;
      }

      const verbEnd = skipInlineVerbatim(rawLine, i, end);
      if (verbEnd !== null) {
        sawBody = true;
        segSawBody = true;
        i = verbEnd;
        continue;
      }

      const ch = rawLine[i];
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        i += 1;
        continue;
      }

      if (ch === '$' && i + 1 < end && rawLine[i + 1] === '$') {
        sawDelimiter = true;
        if (!sawDisplayOpener) {
          recordPreOpenerProse(i);
          sawDisplayOpener = true;
          activeDisplayEnv = '$$';
          displayBaseBraceDepth = braceDepth;
          sawBody = false;
          segSawBody = false;
          lineSegments.length = 0;
          segExplicitTags = new Set();
          segStart = i + 2;
          i += 2;
          continue;
        }
        if (innerEnvStack.length === 0 && activeDisplayEnv === '$$') {
          sawDisplayCloser = true;
          recordPostCloserProse(i + 2);
          if (segSawBody || segExplicitTags.size > 0) {
            lineSegments.push({
              startCol: segStart,
              endCol: i,
              hasBody: segSawBody,
              endedByBreak: false,
              explicitTagLabels: segExplicitTags,
            });
            segSawBody = false;
            segExplicitTags = new Set();
          }
          break;
        }
        i += 2;
        continue;
      }

      if (ch !== '\\') {
        if (ch === '{') {
          braceDepth += 1;
        } else if (ch === '}' && braceDepth > 0) {
          braceDepth -= 1;
        }
        sawBody = true;
        segSawBody = true;
        i += 1;
        continue;
      }

      if (i + 1 >= end) {
        sawBody = true;
        segSawBody = true;
        i += 1;
        continue;
      }

      const nextCh = rawLine[i + 1];
      if (nextCh === '[') {
        sawDelimiter = true;
        if (!sawDisplayOpener) {
          recordPreOpenerProse(i);
          sawDisplayOpener = true;
          activeDisplayEnv = '\\[';
          displayBaseBraceDepth = braceDepth;
          sawBody = false;
          segSawBody = false;
          lineSegments.length = 0;
          segExplicitTags = new Set();
          segStart = i + 2;
        }
        i += 2;
        continue;
      }
      if (nextCh === ']') {
        sawDelimiter = true;
        if (
          sawDisplayOpener &&
          innerEnvStack.length === 0 &&
          (activeDisplayEnv === '\\[' || activeDisplayEnv === null)
        ) {
          sawDisplayCloser = true;
          recordPostCloserProse(i + 2);
          if (segSawBody || segExplicitTags.size > 0) {
            lineSegments.push({
              startCol: segStart,
              endCol: i,
              hasBody: segSawBody,
              endedByBreak: false,
              explicitTagLabels: segExplicitTags,
            });
            segSawBody = false;
            segExplicitTags = new Set();
          }
          break;
        }
        i += 2;
        continue;
      }

      if (nextCh === '\\') {
        const breakStart = i;
        sawLineBreak = true;
        let cur = i + 2;
        let sawStar = false;
        const spaceSkip = allowSpaceBeforeRowSpacing();
        if (spaceSkip) {
          let scan = skipSpaces(rawLine, cur, end);
          if (scan < end && rawLine[scan] === '*') {
            sawStar = true;
            cur = scan + 1;
            scan = skipSpaces(rawLine, cur, end);
          }
          if (scan < end && rawLine[scan] === '[') {
            const matchedNext = tryMatchRowSpacingBracket(scan);
            if (matchedNext !== null) {
              cur = matchedNext;
            }
          } else if (scan >= end) {
            pending = {
              allowStar: !sawStar,
              remainingOptional: 1,
              remainingRequired: 0,
              inDelim: null,
              optionalDimenOnly: true,
              allowSpaceSkip: true,
            };
            justSetOptionalDimenPending = true;
            cur = scan;
          }
        } else {
          if (cur < end && rawLine[cur] === '*') {
            cur++;
            sawStar = true;
          }
          if (cur < end && rawLine[cur] === '[') {
            const matchedNext = tryMatchRowSpacingBracket(cur);
            if (matchedNext !== null) {
              cur = matchedNext;
            }
          } else if (cur === end && end < rawLine.length) {
            pending = {
              allowStar: !sawStar,
              remainingOptional: 1,
              remainingRequired: 0,
              inDelim: null,
              optionalDimenOnly: true,
            };
            justSetOptionalDimenPending = true;
          }
        }
        if (innerEnvStack.length === 0 && braceDepth <= displayBaseBraceDepth) {
          endsRow = true;
          lineSegments.push({
            startCol: segStart,
            endCol: breakStart,
            hasBody: segSawBody,
            endedByBreak: true,
            explicitTagLabels: segExplicitTags,
          });
          segStart = cur;
          segSawBody = false;
          segExplicitTags = new Set();
        }
        i = cur;
        continue;
      }

      if (!isAsciiLetter(nextCh)) {
        sawBody = true;
        segSawBody = true;
        i += 2;
        continue;
      }

      let cmdEnd = i + 1;
      while (cmdEnd < end && isAsciiLetter(rawLine[cmdEnd])) {
        cmdEnd++;
      }
      const cmd = rawLine.slice(i + 1, cmdEnd);

      if (DISPLAY_MATH_METADATA_ZERO_ARG.has(cmd)) {
        sawMetadata = true;
        maskRange(i, cmdEnd);
        i = cmdEnd;
        continue;
      }

      const metaSpec = DISPLAY_MATH_METADATA_SPECS.get(cmd);
      if (metaSpec) {
        if (cmd === 'tag') {
          lineHasExplicitTag = true;
        }
        sawMetadata = true;
        maskRange(i, cmdEnd);
        if (metaSpec.allowStar || metaSpec.maxOptional > 0 || metaSpec.required > 0) {
          pending = {
            allowStar: metaSpec.allowStar,
            remainingOptional: metaSpec.maxOptional,
            remainingRequired: metaSpec.required,
            inDelim: null,
            captureTag: cmd === 'tag' ? { starred: false, rawChars: [] } : undefined,
          };
        }
        i = cmdEnd;
        continue;
      }

      if (cmd === 'begin' || cmd === 'end') {
        const parsed = readBracedEnvName(rawLine, cmdEnd, end);
        if (parsed && DISPLAY_MATH_ENVS.has(parsed.envName)) {
          sawDelimiter = true;
          let cur = parsed.nextPos;
          if (cmd === 'begin') {
            let remainingReq = DISPLAY_MATH_ENV_REQUIRED_ARGS.get(parsed.envName) ?? 0;
            while (remainingReq > 0) {
              const argSp = skipSpaces(rawLine, cur, end);
              if (argSp >= end || rawLine[argSp] !== '{') break;
              const argClose = findMatchingDelim(rawLine, argSp, end, '{', '}');
              if (argClose === -1) break;
              cur = argClose + 1;
              remainingReq -= 1;
            }
            if (!sawDisplayOpener) {
              recordPreOpenerProse(i);
              sawDisplayOpener = true;
              activeDisplayEnv = parsed.envName;
              displayBaseBraceDepth = braceDepth;
              sawBody = false;
              segSawBody = false;
              lineSegments.length = 0;
              segExplicitTags = new Set();
              segStart = cur;
            }
            if (remainingReq > 0) {
              pending = {
                allowStar: false,
                remainingOptional: 0,
                remainingRequired: remainingReq,
                inDelim: null,
              };
            }
            i = cur;
            continue;
          }
          if (sawDisplayOpener && innerEnvStack.length === 0) {
            sawDisplayCloser = true;
            recordPostCloserProse(cur);
            if (segSawBody || segExplicitTags.size > 0) {
              lineSegments.push({
                startCol: segStart,
                endCol: i,
                hasBody: segSawBody,
                endedByBreak: false,
                explicitTagLabels: segExplicitTags,
              });
              segSawBody = false;
              segExplicitTags = new Set();
            }
            break;
          }
          i = cur;
          continue;
        }
        if (parsed) {
          if (cmd === 'begin') {
            innerEnvStack.push(parsed.envName);
          } else if (innerEnvStack.length > 0) {
            innerEnvStack.pop();
          }
          sawBody = true;
          segSawBody = true;
          i = parsed.nextPos;
          continue;
        }
      }

      if (cmd === 'bgroup') {
        braceDepth += 1;
      } else if (cmd === 'egroup' && braceDepth > 0) {
        braceDepth -= 1;
      }
      sawBody = true;
      segSawBody = true;
      i = cmdEnd;
    }

    if (pending?.inDelim !== null && pending?.captureTag) {
      pending.captureTag.rawChars.push(' ');
    }
    if (pending?.optionalDimenOnly && !justSetOptionalDimenPending && end === rawLine.length) {
      pending = null;
    }
    if (
      (!sawDisplayCloser && (segStart < end || segSawBody || segExplicitTags.size > 0)) ||
      lineSegments.length === 0
    ) {
      lineSegments.push({
        startCol: segStart,
        endCol: end,
        hasBody: segSawBody,
        endedByBreak: false,
        explicitTagLabels: segExplicitTags,
      });
    }

    const kind: AnalyzedDisplayMathLine['kind'] = sawBody
      ? 'body'
      : sawDelimiter && !sawLineBreak
        ? 'delimiter'
        : sawMetadata || sawLineBreak || sawDelimiter
          ? 'metadata'
          : 'blank';
    const isNonBody = kind !== 'body';
    const maskedText = maskedChars.join('');
    const lineLiteralTags = new Set<string>();
    const lineStandaloneTags = new Set<string>();
    if (!isNonBody) {
      for (const seg of lineSegments) {
        if (!seg.hasBody) continue;
        const segSlice = maskedText.slice(seg.startCol, seg.endCol);
        extractLiteralParenTags(segSlice, lineLiteralTags);
        extractStandaloneLiteralParenTags(segSlice, lineStandaloneTags);
      }
      for (const t of lineLiteralTags) literalParenTags.add(t);
      for (const t of lineStandaloneTags) standaloneLiteralParenTags.add(t);
    }
    if (lineHasExplicitTag) {
      blockHasExplicitTag = true;
    }
    byLine.set(ln, {
      lineNumber: ln,
      kind,
      isNonBody,
      maskedText,
      endsRow,
      hasExplicitTag: lineHasExplicitTag,
      explicitTagLabels: lineExplicitTagLabels,
      literalParenTags: lineLiteralTags,
      standaloneLiteralParenTags: lineStandaloneTags,
      segments: lineSegments,
      proseRanges: lineProseRanges,
    });
  }

  return {
    byLine,
    hasExplicitTag: blockHasExplicitTag,
    explicitTagLabels,
    literalParenTags,
    standaloneLiteralParenTags,
  };
}

/**
 * Group non-metadata lines in a display-math block into `\\`-delimited logical equation rows.
 */
export function collectDisplayMathLogicalRows(
  lines: ReadonlyArray<string>,
  startLine: number,
  endLine: number,
  analysis?: AnalyzedDisplayMathBlock,
): DisplayMathLogicalRow[] {
  const block = analysis ?? analyzeDisplayMathBlock(lines, startLine, endLine);
  interface RowAccum {
    bodyLines: number[];
    tokenizedLines: number[];
    segments: DisplayMathRowSegment[];
    explicitTagLabels: Set<string>;
  }
  const rows: RowAccum[] = [];
  let currentRow: RowAccum = {
    bodyLines: [],
    tokenizedLines: [],
    segments: [],
    explicitTagLabels: new Set(),
  };

  for (let ln = startLine; ln <= endLine; ln++) {
    const info = block.byLine.get(ln);
    const masked = info ? info.maskedText : (lines[ln - 1] ?? '');
    const isNonBody = info ? info.isNonBody : isNonBodyDisplayLine(masked);
    const segments: ReadonlyArray<DisplayMathLineSegment> =
      info?.segments && info.segments.length > 0
        ? info.segments
        : [
            {
              startCol: 0,
              endCol: masked.length,
              hasBody: !isNonBody,
              endedByBreak: Boolean(info?.endsRow),
              explicitTagLabels: new Set(info?.explicitTagLabels),
            },
          ];
    const lineTokens = segments.some((s) => s.hasBody)
      ? tokenizeLatexLine(masked, ln, {
          includeMathSymbols: true,
          mathMode: true,
          initialInMath: ln > startLine,
        })
      : [];

    for (let sIdx = 0; sIdx < segments.length; sIdx++) {
      const seg = segments[sIdx];
      if (seg.explicitTagLabels) {
        for (const label of seg.explicitTagLabels) {
          currentRow.explicitTagLabels.add(label);
        }
      } else if (sIdx === 0 && info?.explicitTagLabels) {
        for (const label of info.explicitTagLabels) {
          currentRow.explicitTagLabels.add(label);
        }
      }
      if (seg.hasBody) {
        currentRow.segments.push({
          line: ln,
          startCol: seg.startCol,
          endCol: seg.endCol,
        });
        if (!currentRow.bodyLines.includes(ln)) {
          currentRow.bodyLines.push(ln);
        }
        if (
          lineTokens.some((tok) => tok.startCol >= seg.startCol && tok.startCol < seg.endCol) &&
          !currentRow.tokenizedLines.includes(ln)
        ) {
          currentRow.tokenizedLines.push(ln);
        }
      }
      if (seg.endedByBreak) {
        if (currentRow.segments.length > 0) {
          rows.push(currentRow);
        }
        currentRow = {
          bodyLines: [],
          tokenizedLines: [],
          segments: [],
          explicitTagLabels: new Set(),
        };
      }
    }
  }
  if (currentRow.segments.length > 0) {
    rows.push(currentRow);
  }

  if (rows.length > 0) {
    return rows.map((r, rowIndex) => ({
      rowIndex,
      lines: r.bodyLines,
      segments: r.segments,
      representativeLine: r.tokenizedLines[0] ?? r.bodyLines[0],
      explicitTagLabels: r.explicitTagLabels,
    }));
  }

  const fallback: DisplayMathLogicalRow[] = [];
  for (let ln = startLine; ln <= endLine; ln++) {
    const info = block.byLine.get(ln);
    fallback.push({
      rowIndex: fallback.length,
      lines: [ln],
      segments: [{ line: ln, startCol: 0, endCol: (lines[ln - 1] ?? '').length }],
      representativeLine: ln,
      explicitTagLabels: new Set(info?.explicitTagLabels),
    });
  }
  return fallback;
}

/**
 * Resolve the 0-based logical row ordinal and total row count for `lineNumber` (and optional column) in a display block.
 */
export function resolveDisplayMathRowOrdinal(
  rows: ReadonlyArray<DisplayMathLogicalRow>,
  lineNumber: number,
  column?: number,
): { blockLineIndex: number; blockLineCount: number } {
  const blockLineCount = Math.max(1, rows.length);
  if (rows.length === 0) {
    return { blockLineIndex: 0, blockLineCount: 1 };
  }
  const clamped = Math.max(1, Math.floor(lineNumber));
  const exactRows = rows.filter((r) => r.lines.includes(clamped));
  if (exactRows.length === 1) {
    return { blockLineIndex: exactRows[0].rowIndex, blockLineCount };
  }
  if (exactRows.length > 1) {
    if (column !== undefined && Number.isFinite(column)) {
      const col = Math.max(0, Math.floor(column));
      for (const r of exactRows) {
        if (
          r.segments.some(
            (seg) => seg.line === clamped && col >= seg.startCol && col <= seg.endCol,
          )
        ) {
          return { blockLineIndex: r.rowIndex, blockLineCount };
        }
      }
      let bestRowIndex = exactRows[0].rowIndex;
      let bestSegDist = Number.POSITIVE_INFINITY;
      for (const r of exactRows) {
        for (const seg of r.segments) {
          if (seg.line !== clamped) continue;
          const d = Math.min(Math.abs(col - seg.startCol), Math.abs(col - seg.endCol));
          if (d < bestSegDist) {
            bestSegDist = d;
            bestRowIndex = r.rowIndex;
          }
        }
      }
      return { blockLineIndex: bestRowIndex, blockLineCount };
    }
    return { blockLineIndex: exactRows[0].rowIndex, blockLineCount };
  }
  let bestRowIndex = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const r of rows) {
    for (const ln of r.lines) {
      const d = Math.abs(ln - clamped);
      if (d < bestDist) {
        bestDist = d;
        bestRowIndex = r.rowIndex;
      }
    }
  }
  return { blockLineIndex: bestRowIndex, blockLineCount };
}

export function collectDisplayMathBodyLines(
  lines: ReadonlyArray<string>,
  startLine: number,
  endLine: number,
  analysis?: AnalyzedDisplayMathBlock,
): number[] {
  return collectDisplayMathLogicalRows(lines, startLine, endLine, analysis).map(
    (r) => r.representativeLine,
  );
}
