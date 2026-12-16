import { PROJECT_LIMITS } from './archive.ts';
import type { EngineKind } from './types';

function stripTexLineComments(texSource: string): string {
  const lines = texSource.split(/\r?\n/);
  const stripped: string[] = [];

  for (const line of lines) {
    let commentIdx = -1;
    for (let i = 0; i < line.length; i++) {
      if (line.charCodeAt(i) === 37 /* '%' */) {
        let backslashes = 0;
        let j = i - 1;
        while (j >= 0 && line.charCodeAt(j) === 92 /* '\\' */) {
          backslashes++;
          j--;
        }
        if ((backslashes & 1) === 0) {
          commentIdx = i;
          break;
        }
      }
    }
    stripped.push(commentIdx === -1 ? line : line.slice(0, commentIdx));
  }

  return stripped.join('\n');
}

export const PRECOMPILED_FMT_DIR = '/tmp/difftexr_fmt';
export const MAX_PREAMBLE_BYTES = 512 * 1024;

const FNV1A_64_OFFSET = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const FNV1A_64_MASK = 0xffffffffffffffffn;

const SAFE_JOB_STEM_RE = /^[A-Za-z0-9._-]{1,120}$/;
const PREAMBLE_EXT_ALWAYS_RE = /\.(?:cls|sty|clo|def|cfg|fd|enc|ldf|bbx|cbx|dbx|lbx)$/i;
const KNOWN_DEP_EXT_RE = /\.(?:tex|ltx|sty|cls|def|cfg|clo|fd)$/i;
const UNSAFE_TEX_CATCODE_RE = /\\catcode\s*(?:`\\?%|37(?![0-9])|"25(?![0-9A-Fa-f])|'45(?![0-7]))/;
const DEPTH0_FORBIDDEN_MACROS = new Set([
  'includegraphics',
  'pgfdeclareimage',
  'sbox',
  'savebox',
  'setbox',
]);

const utf8Encoder = new TextEncoder();

export interface PrecompiledPreamblePlan {
  key: string;
  preambleText: string;
  paddedBody: string;
  jobStem: string;
  prefixNewlines: number;
  sourceHash: string;
}

export interface PreambleDependencyDigest {
  path: string;
  byteLength: number;
  hash: string;
}

/**
 * Compute a 16-char lowercase hexadecimal 64-bit FNV-1a digest over UTF-8 string or raw bytes.
 */
export function fnv1a64Hex(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? utf8Encoder.encode(input) : input;
  let hash = FNV1A_64_OFFSET;
  for (let i = 0; i < bytes.byteLength; i++) {
    hash ^= BigInt(bytes[i]);
    hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
  }
  return hash.toString(16).padStart(16, '0');
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isHorizontalWhitespace(code: number): boolean {
  return code === 32 || code === 9;
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function skipWhitespaceAndComments(src: string, idx: number): number {
  let pos = idx;
  while (pos < src.length) {
    const ch = src.charCodeAt(pos);
    if (isWhitespace(ch)) {
      pos += 1;
      continue;
    }
    if (ch === 37 /* '%' */) {
      while (pos < src.length) {
        const c = src.charCodeAt(pos);
        pos += 1;
        if (c === 10 /* '\n' */) break;
        if (c === 13 /* '\r' */) {
          if (pos < src.length && src.charCodeAt(pos) === 10) pos += 1;
          break;
        }
      }
      continue;
    }
    break;
  }
  return pos;
}

function skipVerbSpan(src: string, afterVerb: number): number {
  let pos = afterVerb;
  if (pos < src.length && src.charCodeAt(pos) === 42 /* '*' */) {
    pos += 1;
  }
  if (pos >= src.length) return pos;
  const delim = src.charCodeAt(pos);
  if (delim === 10 || delim === 13) return pos;
  pos += 1;
  while (pos < src.length) {
    const c = src.charCodeAt(pos);
    if (c === delim) {
      return pos + 1;
    }
    if (c === 10 || c === 13) {
      return pos;
    }
    pos += 1;
  }
  return pos;
}

function parseBracedGroupWord(src: string, idx: number): { name: string; end: number } | null {
  let pos = skipWhitespaceAndComments(src, idx);
  if (pos >= src.length || src.charCodeAt(pos) !== 123 /* '{' */) {
    return null;
  }
  pos = skipWhitespaceAndComments(src, pos + 1);
  const nameStart = pos;
  while (pos < src.length) {
    const c = src.charCodeAt(pos);
    if (isWhitespace(c) || c === 125 /* '}' */ || c === 37 /* '%' */) break;
    pos += 1;
  }
  const name = src.slice(nameStart, pos);
  if (!name) return null;
  pos = skipWhitespaceAndComments(src, pos);
  if (pos >= src.length || src.charCodeAt(pos) !== 125 /* '}' */) {
    return null;
  }
  return { name, end: pos + 1 };
}

function findMatchingEndEnv(src: string, fromIdx: number, envName: string): number {
  let pos = fromIdx;
  while (pos < src.length) {
    const idx = src.indexOf('\\end', pos);
    if (idx === -1) return src.length;

    // Count preceding backslashes so `\\end{comment}` is not misread as `\end{comment}`
    let backslashes = 0;
    let b = idx - 1;
    while (b >= 0 && src.charCodeAt(b) === 92 /* '\\' */) {
      backslashes += 1;
      b -= 1;
    }
    if ((backslashes & 1) === 1) {
      pos = idx + 4;
      continue;
    }

    const afterCmd = idx + 4;
    if (afterCmd < src.length && isAsciiLetter(src.charCodeAt(afterCmd))) {
      pos = afterCmd;
      continue;
    }

    const parsed = parseBracedGroupWord(src, afterCmd);
    if (parsed && parsed.name === envName) {
      return parsed.end;
    }
    pos = afterCmd;
  }
  return src.length;
}

/**
 * Locate the character offset of the real top-level `\begin{document}` in `texSource`,
 * ignoring `%` comments, escaped sequences (`\\begin{document}`), brace groups
 * (`\newcommand{\foo}{\begin{document}}`), `\verb|...|`, and `comment`/`verbatim` blocks.
 */
export function findDocumentBeginOffset(texSource: string): number {
  if (!texSource) return -1;

  let depth = 0;
  let i = 0;
  const len = texSource.length;

  while (i < len) {
    const ch = texSource.charCodeAt(i);

    if (ch === 37 /* '%' */) {
      while (i < len && texSource.charCodeAt(i) !== 10 && texSource.charCodeAt(i) !== 13) {
        i += 1;
      }
      continue;
    }

    if (ch === 123 /* '{' */) {
      depth += 1;
      i += 1;
      continue;
    }

    if (ch === 125 /* '}' */) {
      if (depth > 0) depth -= 1;
      i += 1;
      continue;
    }

    if (ch === 92 /* '\\' */) {
      if (i + 1 >= len) break;
      const next = texSource.charCodeAt(i + 1);

      // Control symbol (e.g. `\\`, `\%`, `\{`, `\}`): consume both characters cleanly
      if (!isAsciiLetter(next)) {
        i += 2;
        continue;
      }

      const cmdStart = i + 1;
      let cmdEnd = cmdStart;
      while (cmdEnd < len && isAsciiLetter(texSource.charCodeAt(cmdEnd))) {
        cmdEnd += 1;
      }
      const cmd = texSource.slice(cmdStart, cmdEnd);

      if (cmd === 'verb') {
        i = skipVerbSpan(texSource, cmdEnd);
        continue;
      }

      if (cmd === 'begin') {
        const env = parseBracedGroupWord(texSource, cmdEnd);
        if (env) {
          if (env.name === 'document' && depth === 0) {
            return i;
          }
          if (
            depth === 0 &&
            (env.name === 'comment' || env.name === 'verbatim' || env.name === 'verbatim*')
          ) {
            i = findMatchingEndEnv(texSource, env.end, env.name);
            continue;
          }
        }
      }

      i = cmdEnd;
      continue;
    }

    i += 1;
  }

  return -1;
}

function hasForbiddenDepth0Macro(cleanPreamble: string): boolean {
  let depth = 0;
  let i = 0;
  const len = cleanPreamble.length;

  while (i < len) {
    const ch = cleanPreamble.charCodeAt(i);
    if (ch === 123 /* '{' */) {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === 125 /* '}' */) {
      if (depth > 0) depth -= 1;
      i += 1;
      continue;
    }
    if (ch === 92 /* '\\' */) {
      if (i + 1 >= len) break;
      const next = cleanPreamble.charCodeAt(i + 1);
      if (!isAsciiLetter(next) && next !== 64 /* '@' */) {
        i += 2;
        continue;
      }
      const cmdStart = i + 1;
      let cmdEnd = cmdStart;
      while (cmdEnd < len) {
        const c = cleanPreamble.charCodeAt(cmdEnd);
        if (!isAsciiLetter(c) && c !== 64 /* '@' */) break;
        cmdEnd += 1;
      }
      const cmd = cleanPreamble.slice(cmdStart, cmdEnd);
      if (cmd === 'verb') {
        i = skipVerbSpan(cleanPreamble, cmdEnd);
        continue;
      }
      if (cmd === 'begin') {
        const env = parseBracedGroupWord(cleanPreamble, cmdEnd);
        if (env && (env.name === 'comment' || env.name === 'verbatim' || env.name === 'verbatim*')) {
          i = findMatchingEndEnv(cleanPreamble, env.end, env.name);
          continue;
        }
      }
      if (depth === 0 && DEPTH0_FORBIDDEN_MACROS.has(cmd)) {
        return true;
      }
      i = cmdEnd;
      continue;
    }
    i += 1;
  }

  return false;
}

/**
 * Check whether `preambleText` contains constructs unsafe or unsupported in an initex `.fmt` dump.
 */
export function hasUnsafePreambleConstruct(preambleText: string): boolean {
  if (!preambleText || preambleText.length > MAX_PREAMBLE_BYTES) {
    return true;
  }
  if (utf8Encoder.encode(preambleText).byteLength > MAX_PREAMBLE_BYTES) {
    return true;
  }

  const clean = stripTexLineComments(preambleText);
  if (!/\\document(?:class|style)\b/.test(clean)) {
    return true;
  }

  if (
    /\\begin\s*\{filecontents\*?\}/.test(clean) ||
    /\\(?:openout|closeout|write18)\b/.test(clean) ||
    /\\immediate\s*\\write\b/.test(clean) ||
    /\\dump\b/.test(clean) ||
    /\\endinput\b/.test(clean) ||
    /\\DocumentMetadata\b/.test(clean) ||
    /\\end\s*\{document\}/.test(clean) ||
    UNSAFE_TEX_CATCODE_RE.test(clean)
  ) {
    return true;
  }

  return hasForbiddenDepth0Macro(clean);
}

function normalizeLookupPath(rawPath: string): string | null {
  const parts = rawPath.replace(/\\/g, '/').split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack.length > 0 ? stack.join('/') : null;
}

function dirnameOf(normPath: string): string {
  const idx = normPath.lastIndexOf('/');
  return idx === -1 ? '' : normPath.slice(0, idx);
}

/**
 * Collect sorted digests of project files that affect preamble compilation (`.sty`/`.cls`/etc.
 * plus files reachable from `preambleText` via `\input`, `\documentclass`, `\usepackage`, etc.).
 */
export function collectPreambleDependencies(
  preambleText: string,
  additionalFiles?: ReadonlyArray<{ path: string; content: string | Uint8Array }>,
  mainTexPath?: string,
): PreambleDependencyDigest[] {
  if (!additionalFiles || additionalFiles.length === 0) {
    return [];
  }

  const allFiles = new Map<string, string | Uint8Array>();
  for (const file of additionalFiles) {
    const norm = normalizeLookupPath(file.path);
    if (!norm) continue;
    allFiles.set(norm, file.content);
  }
  if (allFiles.size === 0) {
    return [];
  }

  const normalizedMain = mainTexPath ? (normalizeLookupPath(mainTexPath) ?? '') : '';
  const mainDir = normalizedMain ? dirnameOf(normalizedMain) : '';

  const collected = new Map<string, PreambleDependencyDigest>();
  const visitedText = new Set<string>();
  const queue: Array<{ dir: string; clean: string }> = [];

  const recordDependency = (normPath: string, enqueueText: boolean) => {
    const content = allFiles.get(normPath);
    if (content === undefined) return;
    if (!collected.has(normPath)) {
      const bytes = typeof content === 'string' ? utf8Encoder.encode(content) : content;
      collected.set(normPath, {
        path: normPath,
        byteLength: bytes.byteLength,
        hash: fnv1a64Hex(bytes),
      });
    }
    if (
      enqueueText &&
      typeof content === 'string' &&
      !visitedText.has(normPath) &&
      visitedText.size < PROJECT_LIMITS.MAX_PROJECT_FILES
    ) {
      visitedText.add(normPath);
      queue.push({
        dir: dirnameOf(normPath),
        clean: stripTexLineComments(content),
      });
    }
  };

  for (const norm of allFiles.keys()) {
    if (PREAMBLE_EXT_ALWAYS_RE.test(norm)) {
      recordDependency(norm, true);
    }
  }

  const tryResolve = (rawTarget: string, currentDir: string) => {
    const trimmed = rawTarget.trim().replace(/^"+|"+$/g, '');
    if (!trimmed) return;

    const baseCandidates: string[] = [];
    if (mainDir) baseCandidates.push(`${mainDir}/${trimmed}`);
    if (currentDir && currentDir !== mainDir) baseCandidates.push(`${currentDir}/${trimmed}`);
    baseCandidates.push(trimmed);

    for (const candidate of baseCandidates) {
      const variants = KNOWN_DEP_EXT_RE.test(candidate)
        ? [candidate]
        : [
            candidate,
            `${candidate}.tex`,
            `${candidate}.ltx`,
            `${candidate}.sty`,
            `${candidate}.cls`,
            `${candidate}.def`,
            `${candidate}.cfg`,
          ];
      for (const variant of variants) {
        const norm = normalizeLookupPath(variant);
        if (!norm) continue;
        if (allFiles.has(norm) || (normalizedMain && norm === normalizedMain)) {
          recordDependency(norm, true);
          return;
        }
      }
    }
  };

  queue.push({ dir: mainDir, clean: stripTexLineComments(preambleText) });

  const bracedRe =
    /\\(input|include|subfile|documentclass|LoadClass|LoadClassWithOptions|usepackage|RequirePackage|RequirePackageWithOptions)\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\}/g;
  const importRe = /\\(?:sub)?import\*?\s*\{([^}]+)\}\s*\{([^}]+)\}/g;
  const bareInputRe = /\\input([ \t]+)([^\s{}%\\]+)/g;

  while (queue.length > 0) {
    const item = queue.shift()!;

    bracedRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = bracedRe.exec(item.clean)) !== null) {
      const cmd = m[1];
      const rawArg = m[2];
      if (
        cmd === 'usepackage' ||
        cmd === 'RequirePackage' ||
        cmd === 'RequirePackageWithOptions'
      ) {
        for (const part of rawArg.split(',')) {
          tryResolve(part, item.dir);
        }
      } else {
        tryResolve(rawArg, item.dir);
      }
    }

    importRe.lastIndex = 0;
    while ((m = importRe.exec(item.clean)) !== null) {
      const dirPart = m[1].trim().replace(/\/+$/, '');
      const filePart = m[2].trim().replace(/^\/+/, '');
      tryResolve(dirPart ? `${dirPart}/${filePart}` : filePart, item.dir);
    }

    bareInputRe.lastIndex = 0;
    while ((m = bareInputRe.exec(item.clean)) !== null) {
      if (isHorizontalWhitespace(m[1].charCodeAt(0))) {
        tryResolve(m[2], item.dir);
      }
    }
  }

  return Array.from(collected.values()).sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Extract a deterministic precompiled-preamble plan for `pdflatex` builds, returning `null`
 * whenever precompilation is unsupported (`xelatex`, fragment without `\begin{document}`,
 * unsafe preamble constructs, or invalid job stem).
 */
export function extractPrecompiledPreamblePlan(
  texSource: string,
  additionalFiles?: ReadonlyArray<{ path: string; content: string | Uint8Array }>,
  mainTexPath = 'diff.tex',
  engine: EngineKind = 'pdflatex',
): PrecompiledPreamblePlan | null {
  if (engine !== 'pdflatex' || !texSource) {
    return null;
  }

  const normMain = normalizeLookupPath(mainTexPath) ?? 'diff.tex';
  const mainDir = dirnameOf(normMain);
  const baseName = normMain.slice(normMain.lastIndexOf('/') + 1);
  const jobStem = baseName.replace(/\.(?:tex|ltx)$/i, '');
  if (!SAFE_JOB_STEM_RE.test(jobStem)) {
    return null;
  }

  const beginOffset = findDocumentBeginOffset(texSource);
  if (beginOffset <= 0) {
    return null;
  }

  const preambleText = texSource.slice(0, beginOffset);
  if (hasUnsafePreambleConstruct(preambleText)) {
    return null;
  }

  const prefixNewlines = (preambleText.match(/\r\n|\r|\n/g) ?? []).length;
  const paddedBody = '%\n'.repeat(prefixNewlines) + texSource.slice(beginOffset);
  const deps = collectPreambleDependencies(preambleText, additionalFiles, normMain);

  const keyPayload = [
    'v1',
    engine,
    mainDir,
    jobStem,
    String(preambleText.length),
    preambleText,
    ...deps.map((d) => `${d.path}:${d.byteLength}:${d.hash}`),
  ].join('\0');

  return {
    key: `v1_${fnv1a64Hex(keyPayload)}`,
    preambleText,
    paddedBody,
    jobStem,
    prefixNewlines,
    sourceHash: fnv1a64Hex(texSource),
  };
}
