import type { ProjectDeclaredLengthInfo } from './types.ts';
import {
  ROW_SPACING_MACRO_DIMEN_RE,
  ROW_SPACING_NUMERIC_DIMEN_RE,
  VERBATIM_ENVS,
  isAsciiLetter,
} from './tables.ts';
import {
  dirnameOf,
  findMatchingDelim,
  findUnescapedCommentStart,
  normalizeTexRelPath,
  skipInlineVerbatim,
} from '../tex-scan.ts';

export const TEX_ROW_SPACING_LENGTH_MACROS = new Set([
  'jot', 'baselineskip', 'normalbaselineskip', 'lineskip', 'normallineskip',
  'parskip', 'bigskipamount', 'medskipamount', 'smallskipamount',
  'abovedisplayskip', 'belowdisplayskip', 'abovedisplayshortskip', 'belowdisplayshortskip',
  'arraycolsep', 'tabcolsep', 'z@', 'fill', 'smallskip', 'medskip', 'bigskip',
  'fboxsep', 'fboxrule', 'parindent', 'textwidth', 'linewidth', 'columnwidth',
  'hsize', 'vsize', 'quad', 'qquad', 'mathsurround', 'doublerulesep',
  'displaywidth', 'displayindent', 'topsep', 'partopsep', 'itemsep',
  'parsep', 'headsep', 'footskip', 'marginparsep',
]);

const ETEX_DIMEN_EXPR_RE = /^[+-]?\s*\\(?:dimexpr|glueexpr|muexpr)(?![a-zA-Z])/;
const REAL_UNIT_DIMEN_RE = /^(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|mu)$/i;

const LENGTH_DECL_CMDS = new Set(['newlength', 'newskip', 'newdimen', 'newmuskip']);
const GLUE_DECL_CMDS = new Set(['newlength', 'newskip', 'newmuskip']);
const LENGTH_ASSIGN_CMDS = new Set(['setlength', 'addtolength']);

const TEX_INCLUDE_EXTS = ['', '.tex', '.ltx'];
const STY_INCLUDE_EXTS = ['.sty', ''];
const CLS_INCLUDE_EXTS = ['.cls', ''];
const MAX_PROJECT_FILE_SCANS = 64;

/** Check whether `s` is a valid calc/e-TeX compound dimension expression. */
export function isCompoundCalcDimen(s: string, extraLengthMacros?: ReadonlySet<string>): boolean {
  let k = 0;
  const n = s.length;
  let parenDepth = 0;
  let sawDimenAtom = false;

  while (k < n) {
    const ch = s[k];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      k += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      k += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) return false;
      parenDepth -= 1;
      k += 1;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
      k += 1;
      continue;
    }
    if (ch === '\\') {
      const realMatch = /^\\real\s*\{([^}]*)\}/.exec(s.slice(k));
      if (realMatch) {
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(realMatch[1].trim())) {
          return false;
        }
        k += realMatch[0].length;
        continue;
      }
      const macroMatch = /^\\([a-zA-Z@]+)/.exec(s.slice(k));
      if (!macroMatch) return false;
      const cmd = macroMatch[1];
      k += macroMatch[0].length;
      if (cmd === 'relax') continue;
      if (TEX_ROW_SPACING_LENGTH_MACROS.has(cmd) || extraLengthMacros?.has(cmd)) {
        sawDimenAtom = true;
        continue;
      }
      return false;
    }
    const numMatch = /^(?:\d+(?:\.\d*)?|\.\d+)/.exec(s.slice(k));
    if (numMatch) {
      k += numMatch[0].length;
      const unitMatch =
        /^\s*(?:true\s*)?(pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|mu|fil{1,3})(?![a-zA-Z])/i.exec(
          s.slice(k),
        );
      if (unitMatch) {
        if (REAL_UNIT_DIMEN_RE.test(unitMatch[1])) {
          sawDimenAtom = true;
        }
        k += unitMatch[0].length;
      } else if (k < n && isAsciiLetter(s[k])) {
        return false;
      }
      continue;
    }
    const kwMatch = /^(?:plus|minus)(?![a-zA-Z])/i.exec(s.slice(k));
    if (kwMatch) {
      k += kwMatch[0].length;
      continue;
    }
    return false;
  }

  return sawDimenAtom && parenDepth === 0;
}

/** Check whether `dimText` inside `\\[...] ` represents a TeX row-spacing dimension. */
export function isRowSpacingDimen(dimText: string, extraLengthMacros?: ReadonlySet<string>): boolean {
  if (!dimText) return false;
  if (ROW_SPACING_NUMERIC_DIMEN_RE.test(dimText)) return true;
  const macroMatch = ROW_SPACING_MACRO_DIMEN_RE.exec(dimText);
  if (
    macroMatch !== null &&
    (TEX_ROW_SPACING_LENGTH_MACROS.has(macroMatch[1]) || extraLengthMacros?.has(macroMatch[1]))
  ) {
    return true;
  }
  if (ETEX_DIMEN_EXPR_RE.test(dimText)) {
    const body = dimText
      .replace(ETEX_DIMEN_EXPR_RE, '')
      .replace(/(?:\s*\\relax)+\s*$/, '')
      .trim();
    if (!body) return false;
    let pDepth = 0;
    let bDepth = 0;
    for (let k = 0; k < body.length; k++) {
      const ch = body[k];
      if (ch === '\\' && k + 1 < body.length) {
        k += 1;
        continue;
      }
      if (ch === '(') pDepth += 1;
      else if (ch === ')') {
        if (pDepth === 0) return false;
        pDepth -= 1;
      } else if (ch === '{') bDepth += 1;
      else if (ch === '}') {
        if (bDepth === 0) return false;
        bDepth -= 1;
      }
    }
    return pDepth === 0 && bDepth === 0;
  }
  return isCompoundCalcDimen(dimText, extraLengthMacros);
}

function isCmdChar(ch: string): boolean {
  return isAsciiLetter(ch) || ch === '@';
}

function skipWs(text: string, pos: number, end: number): number {
  let i = pos;
  while (i < end && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')) {
    i += 1;
  }
  return i;
}

/** Strip comments, verbatim environments, and inline `\verb` spans up to `maxLine`. */
function preprocessLinesForDecls(
  linesOrText: string | ReadonlyArray<string>,
  maxLine?: number,
): string {
  const lines = typeof linesOrText === 'string' ? linesOrText.split(/\r\n|\r|\n/) : linesOrText;
  const limit =
    maxLine !== undefined && Number.isFinite(maxLine)
      ? Math.min(lines.length, Math.max(0, Math.floor(maxLine)))
      : lines.length;

  let activeVerbEnv: string | null = null;
  const out: string[] = [];

  for (let lnIdx = 0; lnIdx < limit; lnIdx++) {
    const rawLine = lines[lnIdx] ?? '';
    let pos = 0;
    if (activeVerbEnv !== null) {
      const endNeedle = `\\end{${activeVerbEnv}}`;
      const endIdx = rawLine.indexOf(endNeedle);
      if (endIdx === -1) continue;
      activeVerbEnv = null;
      pos = endIdx + endNeedle.length;
    }

    let cleaned = '';
    while (pos < rawLine.length) {
      const commentEnd = pos + findUnescapedCommentStart(rawLine.slice(pos));
      let enteredVerb = false;
      while (pos < commentEnd) {
        const verbEnd = skipInlineVerbatim(rawLine, pos, commentEnd);
        if (verbEnd !== null) {
          cleaned += ' ';
          pos = verbEnd;
          continue;
        }
        if (rawLine[pos] === '\\' && rawLine.startsWith('\\begin', pos)) {
          const afterBegin = skipWs(rawLine, pos + 6, commentEnd);
          if (afterBegin < commentEnd && rawLine[afterBegin] === '{') {
            const close = findMatchingDelim(rawLine, afterBegin, commentEnd, '{', '}');
            if (close !== -1) {
              const envName = rawLine.slice(afterBegin + 1, close).trim();
              if (VERBATIM_ENVS.has(envName)) {
                const endNeedle = `\\end{${envName}}`;
                const sameEnd = rawLine.indexOf(endNeedle, close + 1);
                if (sameEnd !== -1) {
                  cleaned += ' ';
                  pos = sameEnd + endNeedle.length;
                  enteredVerb = true;
                  break;
                }
                activeVerbEnv = envName;
                pos = rawLine.length;
                break;
              }
            }
          }
        }
        cleaned += rawLine[pos];
        pos += 1;
      }
      if (!enteredVerb) break;
    }
    out.push(cleaned);
  }
  return out.join('\n');
}

function readMacroNameArg(
  text: string,
  pos: number,
  end: number,
): { name: string | null; nextPos: number } {
  const cur = skipWs(text, pos, end);
  if (cur >= end) return { name: null, nextPos: cur };

  if (text[cur] === '{') {
    const close = findMatchingDelim(text, cur, end, '{', '}');
    if (close === -1) return { name: null, nextPos: end };
    const inner = text.slice(cur + 1, close).trim();
    const m = /^\\([a-zA-Z@]+)$/.exec(inner);
    return { name: m ? m[1] : null, nextPos: close + 1 };
  }

  if (text[cur] === '\\' && cur + 1 < end && isCmdChar(text[cur + 1])) {
    let cmdEnd = cur + 2;
    while (cmdEnd < end && isCmdChar(text[cmdEnd])) cmdEnd += 1;
    return { name: text.slice(cur + 1, cmdEnd), nextPos: cmdEnd };
  }

  return { name: null, nextPos: cur };
}

function readOptionalBracketList(
  text: string,
  pos: number,
  end: number,
): { opt: string; nextPos: number } {
  const cur = skipWs(text, pos, end);
  if (cur < end && text[cur] === '[') {
    const close = findMatchingDelim(text, cur, end, '[', ']');
    if (close !== -1) {
      return { opt: text.slice(cur + 1, close), nextPos: close + 1 };
    }
  }
  return { opt: '', nextPos: pos };
}

function readRequiredOrTokenArg(
  text: string,
  pos: number,
  end: number,
): { arg: string | null; nextPos: number } {
  const cur = skipWs(text, pos, end);
  if (cur >= end) return { arg: null, nextPos: cur };
  if (text[cur] === '{') {
    const close = findMatchingDelim(text, cur, end, '{', '}');
    if (close === -1) return { arg: null, nextPos: end };
    return { arg: text.slice(cur + 1, close).trim(), nextPos: close + 1 };
  }
  let tokEnd = cur;
  while (
    tokEnd < end &&
    text[tokEnd] !== ' ' &&
    text[tokEnd] !== '\t' &&
    text[tokEnd] !== '\r' &&
    text[tokEnd] !== '\n' &&
    text[tokEnd] !== '{' &&
    text[tokEnd] !== '}'
  ) {
    tokEnd += 1;
  }
  return tokEnd > cur ? { arg: text.slice(cur, tokEnd), nextPos: tokEnd } : { arg: null, nextPos: cur };
}

function optListHasFleqn(rawOpt: string): boolean {
  if (!rawOpt) return false;
  return rawOpt.split(',').some((item) => item.trim() === 'fleqn');
}

function scanMacroDeclarations(
  linesOrText: string | ReadonlyArray<string>,
  maxLine: number | undefined,
  declaredLengths: Set<string>,
  declaredGlues: Set<string>,
  state: { isFleqn: boolean },
  onInclude?: (cmd: string, args: string[]) => boolean,
): void {
  const text = preprocessLinesForDecls(linesOrText, maxLine);
  const end = text.length;
  let i = 0;

  while (i < end) {
    if (text[i] !== '\\') {
      i += 1;
      continue;
    }
    if (i + 1 >= end) break;
    if (!isCmdChar(text[i + 1])) {
      i += 2;
      continue;
    }

    let cmdEnd = i + 2;
    while (cmdEnd < end && isCmdChar(text[cmdEnd])) cmdEnd += 1;
    const cmd = text.slice(i + 1, cmdEnd);

    if (LENGTH_DECL_CMDS.has(cmd) || LENGTH_ASSIGN_CMDS.has(cmd)) {
      const { name, nextPos } = readMacroNameArg(text, cmdEnd, end);
      if (name) {
        declaredLengths.add(name);
        if (GLUE_DECL_CMDS.has(cmd)) {
          declaredGlues.add(name);
        }
      }
      i = nextPos;
      continue;
    }

    if (cmd === '@fleqntrue') {
      state.isFleqn = true;
      i = cmdEnd;
      continue;
    }

    if (cmd === 'DeclareMathOperator') {
      let cur = skipWs(text, cmdEnd, end);
      if (cur < end && text[cur] === '*') cur += 1;
      cur = readMacroNameArg(text, cur, end).nextPos;
      const body = readRequiredOrTokenArg(text, cur, end);
      i = body.nextPos;
      continue;
    }

    if (
      cmd === 'documentclass' ||
      cmd === 'LoadClass' ||
      cmd === 'LoadClassWithOptions' ||
      cmd === 'usepackage' ||
      cmd === 'RequirePackage' ||
      cmd === 'RequirePackageWithOptions'
    ) {
      const { opt, nextPos: afterOpt } = readOptionalBracketList(text, cmdEnd, end);
      const { arg, nextPos } = readRequiredOrTokenArg(text, afterOpt, end);
      if (optListHasFleqn(opt)) {
        const isClass = cmd === 'documentclass' || cmd === 'LoadClass' || cmd === 'LoadClassWithOptions';
        const hasMathPkg =
          !isClass &&
          Boolean(
            arg &&
              arg
                .split(',')
                .some((p) => {
                  const name = p.trim().replace(/\.sty$/i, '');
                  return name === 'amsmath' || name === 'mathtools';
                }),
          );
        if (isClass || hasMathPkg) {
          state.isFleqn = true;
        }
      }
      if (arg && onInclude && onInclude(cmd, [arg])) {
        return;
      }
      i = nextPos;
      continue;
    }

    if (cmd === 'input' || cmd === 'include' || cmd === 'subfile') {
      const { arg, nextPos } = readRequiredOrTokenArg(text, cmdEnd, end);
      if (arg && onInclude && onInclude(cmd, [arg])) {
        return;
      }
      i = nextPos;
      continue;
    }

    if (cmd === 'import' || cmd === 'subimport') {
      const first = readRequiredOrTokenArg(text, cmdEnd, end);
      const second = first.arg !== null ? readRequiredOrTokenArg(text, first.nextPos, end) : first;
      if (first.arg !== null && second.arg !== null && onInclude && onInclude(cmd, [first.arg, second.arg])) {
        return;
      }
      i = second.nextPos;
      continue;
    }

    i = cmdEnd;
  }
}

/**
 * Scan LaTeX lines up to `maxLine` for length/glue declarations (`\newlength`, `\newskip`,
 * `\newdimen`, `\newmuskip`, `\setlength`, `\addtolength`), returning macro names without `\`.
 */
export function extractDeclaredLengthMacros(
  linesOrText: string | ReadonlyArray<string>,
  maxLine?: number,
): Set<string> {
  const out = new Set<string>();
  const glues = new Set<string>();
  scanMacroDeclarations(linesOrText, maxLine, out, glues, { isFleqn: false });
  return out;
}

function resolveProjectIncludePath(
  fileMap: ReadonlyMap<string, string>,
  mainDir: string,
  rawSpec: string,
  currentDir: string,
  exts: ReadonlyArray<string>,
): string | null {
  const cleaned = rawSpec.trim().replace(/^"+|"+$/g, '');
  if (!cleaned) return null;
  const baseCandidates: string[] = [];
  if (mainDir) baseCandidates.push(`${mainDir}/${cleaned}`);
  if (currentDir && currentDir !== mainDir) baseCandidates.push(`${currentDir}/${cleaned}`);
  baseCandidates.push(cleaned);

  for (const base of baseCandidates) {
    for (const ext of exts) {
      const candidate =
        ext === '' || base.toLowerCase().endsWith(ext)
          ? normalizeTexRelPath(base)
          : normalizeTexRelPath(`${base}${ext}`);
      if (candidate && fileMap.has(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Walk local project files from `mainFile` through `\input`/`\include`/`\usepackage`/`\documentclass`
 * up to `targetFile`/`targetMaxLine`, collecting declared length macros, glue macros, and `fleqn` state.
 */
export function extractProjectDeclaredLengthInfo(
  files: ReadonlyArray<{ path: string; text: string }>,
  mainFile: string,
  targetFile: string,
  targetMaxLine?: number,
): ProjectDeclaredLengthInfo {
  const declaredLengthMacros = new Set<string>();
  const declaredGlueMacros = new Set<string>();
  const state = { isFleqn: false };

  if (!files || files.length === 0) {
    return { declaredLengthMacros, declaredGlueMacros, isFleqn: false };
  }

  const fileMap = new Map<string, string>();
  for (const file of files) {
    const norm = normalizeTexRelPath(file.path);
    if (norm) {
      fileMap.set(norm, file.text);
    }
  }

  const normMain = normalizeTexRelPath(mainFile);
  const normTarget = normalizeTexRelPath(targetFile);
  const mainDir = dirnameOf(normMain);
  const activeFiles = new Set<string>();
  const loadedPackages = new Set<string>();
  let reachedTarget = false;
  let totalScans = 0;

  const scanFile = (normPath: string): void => {
    if (reachedTarget || !normPath || activeFiles.has(normPath) || totalScans >= MAX_PROJECT_FILE_SCANS) {
      return;
    }
    const text = fileMap.get(normPath);
    if (text === undefined) return;
    activeFiles.add(normPath);
    totalScans += 1;

    try {
      const isTarget = normPath === normTarget;
      const curDir = dirnameOf(normPath);
      const limit = isTarget ? targetMaxLine : undefined;

      scanMacroDeclarations(
        text,
        limit,
        declaredLengthMacros,
        declaredGlueMacros,
        state,
        (cmd, args) => {
          if (cmd === 'input' || cmd === 'include' || cmd === 'subfile') {
            const child = resolveProjectIncludePath(fileMap, mainDir, args[0] ?? '', curDir, TEX_INCLUDE_EXTS);
            if (child) scanFile(child);
          } else if (cmd === 'import' || cmd === 'subimport') {
            const dirPart = (args[0] ?? '').replace(/\/+$/, '');
            const filePart = (args[1] ?? '').replace(/^\/+/, '');
            const joined = dirPart ? `${dirPart}/${filePart}` : filePart;
            const child = resolveProjectIncludePath(fileMap, mainDir, joined, curDir, TEX_INCLUDE_EXTS);
            if (child) scanFile(child);
          } else {
            const isClass = cmd === 'documentclass' || cmd === 'LoadClass' || cmd === 'LoadClassWithOptions';
            const exts = isClass ? CLS_INCLUDE_EXTS : STY_INCLUDE_EXTS;
            for (const entry of (args[0] ?? '').split(',')) {
              const child = resolveProjectIncludePath(fileMap, mainDir, entry, curDir, exts);
              if (child && !loadedPackages.has(child)) {
                loadedPackages.add(child);
                scanFile(child);
                if (reachedTarget) break;
              }
            }
          }
          return reachedTarget;
        },
      );

      if (isTarget) {
        reachedTarget = true;
      }
    } finally {
      activeFiles.delete(normPath);
    }
  };

  if (normMain && fileMap.has(normMain)) {
    scanFile(normMain);
  }
  if (!reachedTarget && normTarget && fileMap.has(normTarget)) {
    scanFile(normTarget);
  }

  return {
    declaredLengthMacros,
    declaredGlueMacros,
    isFleqn: state.isFleqn,
  };
}

/**
 * Convenience wrapper returning `declaredLengthMacros` from `extractProjectDeclaredLengthInfo`.
 */
export function extractProjectDeclaredLengthMacros(
  files: ReadonlyArray<{ path: string; text: string }>,
  mainFile: string,
  targetFile: string,
  targetMaxLine?: number,
): Set<string> {
  return extractProjectDeclaredLengthInfo(files, mainFile, targetFile, targetMaxLine)
    .declaredLengthMacros;
}
