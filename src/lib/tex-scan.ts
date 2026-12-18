const ALNUM_RE = /[\p{L}0-9]/u;

function isAsciiLetter(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function skipHorizontalSpaces(text: string, pos: number, end: number): number {
  let i = pos;
  while (i < end && (text[i] === ' ' || text[i] === '\t')) {
    i++;
  }
  return i;
}

/**
 * Find the matching closing delimiter (`}`, `]`, `)`) starting at `openIdx`,
 * skipping backslash-escaped delimiters. Returns `-1` if unbalanced.
 */
export function findMatchingDelim(
  text: string,
  openIdx: number,
  end: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  let i = openIdx;
  while (i < end) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/**
 * Parse `\verb`/`\verb*` or `\url`/`\path` spans starting at `pos`.
 */
export function parseInlineVerbatim(
  text: string,
  pos: number,
  end: number,
): { bodyStart: number; bodyEnd: number; nextPos: number; isVerb: boolean } | null {
  if (pos >= end || text[pos] !== '\\') return null;

  if (text.startsWith('\\verb', pos) && (pos + 5 >= end || !isAsciiLetter(text[pos + 5]))) {
    let cur = pos + 5;
    if (cur < end && text[cur] === '*') cur++;
    if (cur >= end) {
      return { bodyStart: cur, bodyEnd: cur, nextPos: end, isVerb: true };
    }
    const delim = text[cur];
    const delimClose = text.indexOf(delim, cur + 1);
    if (delimClose !== -1 && delimClose < end) {
      return { bodyStart: cur + 1, bodyEnd: delimClose, nextPos: delimClose + 1, isVerb: true };
    }
    return { bodyStart: cur + 1, bodyEnd: end, nextPos: end, isVerb: true };
  }

  const isUrl = text.startsWith('\\url', pos) && (pos + 4 >= end || !isAsciiLetter(text[pos + 4]));
  const isPath =
    text.startsWith('\\path', pos) && (pos + 5 >= end || !isAsciiLetter(text[pos + 5]));

  if (isUrl || isPath) {
    let cur = pos + (isUrl ? 4 : 5);
    if (cur < end && text[cur] === '*') cur++;
    cur = skipHorizontalSpaces(text, cur, end);
    if (cur >= end) return null;
    if (text[cur] === '{') {
      const close = findMatchingDelim(text, cur, end, '{', '}');
      if (close !== -1) {
        return { bodyStart: cur + 1, bodyEnd: close, nextPos: close + 1, isVerb: false };
      }
      return { bodyStart: cur + 1, bodyEnd: end, nextPos: end, isVerb: false };
    }
    const delim = text[cur];
    if (
      delim === '}' ||
      delim === ']' ||
      delim === ')' ||
      delim === '\\' ||
      ALNUM_RE.test(delim)
    ) {
      return null;
    }
    const delimClose = text.indexOf(delim, cur + 1);
    if (delimClose !== -1 && delimClose < end) {
      return { bodyStart: cur + 1, bodyEnd: delimClose, nextPos: delimClose + 1, isVerb: false };
    }
    return { bodyStart: cur + 1, bodyEnd: end, nextPos: end, isVerb: false };
  }

  return null;
}

/**
 * Skip `\verb`, `\verb*`, `\url`, or `\path` starting at `pos`, returning the next index.
 */
export function skipInlineVerbatim(text: string, pos: number, end: number): number | null {
  return parseInlineVerbatim(text, pos, end)?.nextPos ?? null;
}

/**
 * Locate the index of the first unescaped `%` comment on a single LaTeX line,
 * respecting inline `\verb` spans and backslash escapes. Returns `lineText.length` if none.
 */
export function findUnescapedCommentStart(lineText: string): number {
  let i = 0;
  while (i < lineText.length) {
    const verbEnd = skipInlineVerbatim(lineText, i, lineText.length);
    if (verbEnd !== null) {
      i = verbEnd;
      continue;
    }
    const ch = lineText[i];
    if (ch === '\\') {
      if (i + 1 < lineText.length && isAsciiLetter(lineText[i + 1])) {
        i += 2;
        while (i < lineText.length && isAsciiLetter(lineText[i])) {
          i++;
        }
      } else {
        i += 2;
      }
      continue;
    }
    if (ch === '%') {
      return i;
    }
    i++;
  }
  return lineText.length;
}

/**
 * Strip unescaped LaTeX `%` comments line-by-line while preserving escaped `\%` and `\verb`.
 */
export function stripTexComments(texSource: string): string {
  const lines = texSource.split(/\r?\n/);
  const stripped: string[] = [];
  for (const line of lines) {
    const end = findUnescapedCommentStart(line);
    stripped.push(end === line.length ? line : line.slice(0, end));
  }
  return stripped.join('\n');
}

/**
 * Normalize a relative TeX project path using forward slashes and collapsing `.`/`..`.
 * Rejects control characters, leading `/`, or `..` escaping above the project root with `''`.
 */
export function normalizeTexRelPath(raw: string): string {
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return '';
  const slashNorm = raw.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!slashNorm || slashNorm.startsWith('/')) return '';

  const stack: string[] = [];
  for (const part of slashNorm.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return '';
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack.join('/');
}

/**
 * Return the parent directory of a normalized forward-slash path, or `''` at root.
 */
export function dirnameOf(normPath: string): string {
  const normalized = normPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const idx = normalized.lastIndexOf('/');
  return idx === -1 ? '' : normalized.slice(0, idx);
}
