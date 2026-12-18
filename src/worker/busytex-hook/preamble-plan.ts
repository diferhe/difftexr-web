import { dirnameOf } from '../../lib/tex-scan.ts';
import { fnv1a64Hex, normalizeLookupRelPath, utf8ByteLength } from './memfs-aux.ts';
import type { PrecompiledPreamblePlan } from './types.ts';

export const MAX_PREAMBLE_BYTES = 512 * 1024;
export const SAFE_JOB_STEM_RE = /^[A-Za-z0-9._-]{1,120}$/;

const NON_CONDITIONAL_IF_MACROS = new Set([
  'iff',
  'ifthenelse',
  'iflanguage',
  'ifpdfstringunicode',
  'ifdef',
  'ifundef',
  'ifstrequal',
  'ifstrempty',
  'ifblank',
  'ifcsdef',
  'ifcsundef',
  'ifcsvoid',
  'ifnumcomp',
  'ifnumequal',
  'ifnumgreater',
  'ifnumless',
  'ifdimcomp',
  'ifdimequal',
  'ifdimgreater',
  'ifdimless',
  'ifboolexpr',
  'ifbool',
  'iftoggle',
  'ifpatchable',
  'ifempty',
  'ifnotempty',
  'ifnotblank',
  'ifdefvoid',
  'ifdefmacro',
  'ifdefstring',
  'ifdefequal',
  'ifdefstrequal',
  'ifcsequal',
  'ifcsstring',
  'ifpackagewith',
  'ifclasswith',
  'ifclassloaded',
  'ifpackageloaded',
]);

const SKIP1_DEF_MACROS = new Set([
  'newif',
  'def',
  'edef',
  'gdef',
  'xdef',
  'newcommand',
  'renewcommand',
  'providecommand',
  'DeclareRobustCommand',
  'DeclareDocumentCommand',
  'ProvideDocumentCommand',
  'RenewDocumentCommand',
]);

const SKIP2_DEF_MACROS = new Set(['let', 'futurelet']);

const DEPTH0_FORBIDDEN_MACROS = new Set([
  'includegraphics',
  'pgfdeclareimage',
  'sbox',
  'savebox',
  'setbox',
  'special',
]);

export const UNSAFE_SHARED_PATTERNS: readonly RegExp[] = [
  /\^\^/,
  /\\catcode(?![A-Za-z])/,
  /\\begin\s*\{filecontents\*?\}/,
  /\\(?:immediate|write|openout|closeout|dump|DocumentMetadata|nofiles|makeindex|makeglossary|makenomenclature)(?![A-Za-z])/,
  /\\(?:IfFileExists|InputIfFileExists|openin|closein|ifeof|read|readline|@input@?)(?![A-Za-z])/,
  /\\(?:file|ior|iow|sys|pdf)_[A-Za-z0-9_]+:[A-Za-z]*/,
  /\\(?:pdfinfo|pdfcatalog|pdfnames|pdftrailer|pdftrailerid|pdfoutput|pdfpageattr|pdfpagesattr|pdfpageresources|pdfobj|pdfxform|pdfximage|pdfliteral|pdfdest|pdfannot|pdfstartlink|pdfendlink|pdfoutline|pdfthread|pdfstartthread|pdfendthread|pdfmapfile|pdfmapline|pdfglyphtounicode|pdfgentounicode|pdffontattr|pdfincludechars|pdfnoligatures|pdfcopyfont|pdfpkmode|pdfcolorstackinit|pdfcolorstack|pdfsetmatrix|pdfsave|pdfrestore|pdfextension|pdfvariable|pdfprimitive|pdffilesize|pdffilemoddate|pdffiledump|pdfmdfivesum|pdfsetrandomseed|pdfrandomseed|pdfuniformdeviate|pdfnormaldeviate|pdfcreationdate|pdfelapsedtime|pdfresettimer)(?![A-Za-z])/,
  /\\(?:MakeOther|MakePercentIgnore|MakePercentComment|MakeActive|MakeShortVerb|DefineShortVerb|DeclareActiveCharacter|@sanitize|obeylines|obeyspaces)(?![A-Za-z])/,
];

export const UNSAFE_COMPUTED_PATTERNS: readonly RegExp[] = [
  /\\(?:csname|UseName|ExpandArgs|csuse|csletcs|letcs|nameuse|@nameuse|scantokens|everyeof)(?![A-Za-z])/,
  /\\DIF@linkcolor@(?:flag|bool)(?![A-Za-z])/,
  /\\(?:ExplSyntaxOn|ProvidesExplPackage|ProvidesExplClass|ProvidesExplFile)(?![A-Za-z])/,
  /\\(?:exp_args|exp_not|cs_[A-Za-z0-9_]+|use(?:_[A-Za-z0-9_]+)?|tl_rescan|char_set_catcode[A-Za-z0-9_]*|cctab_[A-Za-z0-9_]+):[A-Za-z]*/,
];

export const UNSAFE_PREAMBLE_EXTRA_PATTERNS: readonly RegExp[] = [
  /\\endinput(?![A-Za-z])/,
  /\\end\s*\{document\}/,
];

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isHorizontalWhitespace(code: number): boolean {
  return code === 32 || code === 9;
}

function readControlSequenceEnd(src: string, cmdStart: number, atLetter: boolean): number {
  let cmdEnd = cmdStart;
  while (cmdEnd < src.length) {
    const c = src.charCodeAt(cmdEnd);
    if (!isAsciiLetter(c) && !(atLetter && c === 64 /* '@' */)) break;
    cmdEnd += 1;
  }
  return cmdEnd;
}

export function stripTexLineComments(texSource: string): string {
  const lines = String(texSource || '').split(/\r\n|\r|\n/);
  const stripped: string[] = [];
  for (const line of lines) {
    let commentIdx = -1;
    for (let i = 0; i < line.length; i++) {
      if (line.charCodeAt(i) === 37 /* '%' */) {
        let backslashes = 0;
        let j = i - 1;
        while (j >= 0 && line.charCodeAt(j) === 92 /* '\\' */) {
          backslashes += 1;
          j -= 1;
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

function isLineAnchoredEndComment(
  src: string,
  endIdx: number,
  afterBraceIdx: number,
): number | null {
  let p = endIdx - 1;
  while (p >= 0) {
    const c = src.charCodeAt(p);
    if (c === 10 || c === 13) break;
    if (!isHorizontalWhitespace(c)) return null;
    p -= 1;
  }
  let q = afterBraceIdx;
  while (q < src.length) {
    const c = src.charCodeAt(q);
    if (c === 10 || c === 13) {
      if (c === 13 && q + 1 < src.length && src.charCodeAt(q + 1) === 10) {
        return q + 2;
      }
      return q + 1;
    }
    if (!isHorizontalWhitespace(c)) return null;
    q += 1;
  }
  return q;
}

function findMatchingEndEnv(
  src: string,
  fromIdx: number,
  envName: string,
  maxScanOffset = Infinity,
): number {
  let pos = fromIdx;
  const limit = Math.min(src.length, maxScanOffset);
  while (pos < limit) {
    const idx = src.indexOf('\\end', pos);
    if (idx === -1 || idx >= limit) {
      return maxScanOffset < src.length && src.length > maxScanOffset ? limit + 1 : src.length;
    }

    if (envName === 'comment') {
      const afterCmd = idx + 4;
      if (afterCmd < src.length && isAsciiLetter(src.charCodeAt(afterCmd))) {
        pos = afterCmd;
        continue;
      }
      const parsed = parseBracedGroupWord(src, afterCmd);
      if (parsed && parsed.name === 'comment') {
        const anchoredEnd = isLineAnchoredEndComment(src, idx, parsed.end);
        if (anchoredEnd !== null) {
          return anchoredEnd;
        }
      }
      pos = afterCmd;
      continue;
    }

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
  return maxScanOffset < src.length && src.length > maxScanOffset ? limit + 1 : src.length;
}

export function findDocumentBeginOffset(texSource: string, maxScanOffset = Infinity): number {
  if (!texSource) return -1;

  let depth = 0;
  let ifDepth = 0;
  let atLetter = false;
  let skipTokens = 0;
  let skipEquals = false;
  let i = 0;
  const len = texSource.length;
  const scanLimit = Number.isFinite(maxScanOffset) ? Math.min(len, maxScanOffset) : len;

  while (i < len) {
    if (i > scanLimit) {
      return -1;
    }
    const ch = texSource.charCodeAt(i);

    if (ch === 37 /* '%' */) {
      while (i < len && texSource.charCodeAt(i) !== 10 && texSource.charCodeAt(i) !== 13) {
        i += 1;
      }
      continue;
    }

    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    if (ch === 123 /* '{' */) {
      skipTokens = 0;
      skipEquals = false;
      depth += 1;
      i += 1;
      continue;
    }

    if (ch === 125 /* '}' */) {
      skipTokens = 0;
      skipEquals = false;
      if (depth > 0) depth -= 1;
      i += 1;
      continue;
    }

    if (ch === 92 /* '\\' */) {
      if (i + 1 >= len) break;
      const next = texSource.charCodeAt(i + 1);
      const isCmdStart = isAsciiLetter(next) || (atLetter && next === 64 /* '@' */);

      if (!isCmdStart) {
        if (depth === 0 && skipTokens > 0) {
          skipTokens -= 1;
          skipEquals = skipTokens === 1 && skipEquals;
        }
        i += 2;
        continue;
      }

      const cmdStart = i + 1;
      const cmdEnd = readControlSequenceEnd(texSource, cmdStart, atLetter);
      const cmd = texSource.slice(cmdStart, cmdEnd);

      if (cmd === 'verb') {
        skipTokens = 0;
        skipEquals = false;
        i = skipVerbSpan(texSource, cmdEnd);
        continue;
      }

      if (depth === 0 && skipTokens > 0) {
        skipTokens -= 1;
        if (skipTokens === 0) skipEquals = false;
        i = cmdEnd;
        continue;
      }

      if (cmd === 'begin') {
        const env = parseBracedGroupWord(texSource, cmdEnd);
        if (env) {
          if (env.name === 'document' && depth === 0) {
            if (ifDepth === 0) {
              return i;
            }
            i = env.end;
            continue;
          }
          if (
            depth === 0 &&
            (env.name === 'comment' || env.name === 'verbatim' || env.name === 'verbatim*')
          ) {
            i = findMatchingEndEnv(texSource, env.end, env.name, maxScanOffset);
            continue;
          }
        }
      }

      if (depth === 0) {
        if (cmd === 'makeatletter') {
          atLetter = true;
        } else if (cmd === 'makeatother') {
          atLetter = false;
        } else if (SKIP2_DEF_MACROS.has(cmd)) {
          skipTokens = 2;
          skipEquals = true;
        } else if (SKIP1_DEF_MACROS.has(cmd)) {
          skipTokens = 1;
          skipEquals = false;
        } else if (cmd === 'fi') {
          if (ifDepth === 0) return -1;
          ifDepth -= 1;
        } else if (cmd === 'else' || cmd === 'or') {
          if (ifDepth === 0) return -1;
        } else if (cmd.startsWith('if') && !NON_CONDITIONAL_IF_MACROS.has(cmd)) {
          ifDepth += 1;
          if (cmd === 'ifdefined') {
            skipTokens = 1;
          } else if (cmd === 'ifx') {
            skipTokens = 2;
          }
        }
      }

      i = cmdEnd;
      continue;
    }

    if (depth === 0 && skipTokens > 0) {
      if (skipEquals && ch === 61 /* '=' */) {
        skipEquals = false;
      } else {
        skipTokens -= 1;
        if (skipTokens === 0) skipEquals = false;
      }
    }

    i += 1;
  }

  return -1;
}

function hasForbiddenDepth0Construct(
  cleanText: string,
  checkBracesAndExplSyntax: boolean,
  initialAtLetter = false,
): boolean {
  let depth = 0;
  let explSyntaxDepth = 0;
  let atLetter = Boolean(initialAtLetter);
  let i = 0;
  const len = cleanText.length;

  while (i < len) {
    const ch = cleanText.charCodeAt(i);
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
      const next = cleanText.charCodeAt(i + 1);
      if (!isAsciiLetter(next) && !(atLetter && next === 64 /* '@' */)) {
        i += 2;
        continue;
      }
      const cmdStart = i + 1;
      const cmdEnd = readControlSequenceEnd(cleanText, cmdStart, atLetter);
      const cmd = cleanText.slice(cmdStart, cmdEnd);
      if (cmd === 'makeatletter') {
        atLetter = true;
        i = cmdEnd;
        continue;
      }
      if (cmd === 'makeatother') {
        atLetter = false;
        i = cmdEnd;
        continue;
      }
      if (cmd === 'verb') {
        i = skipVerbSpan(cleanText, cmdEnd);
        continue;
      }
      if (cmd === 'begin') {
        const env = parseBracedGroupWord(cleanText, cmdEnd);
        if (env && (env.name === 'comment' || env.name === 'verbatim' || env.name === 'verbatim*')) {
          i = findMatchingEndEnv(cleanText, env.end, env.name);
          continue;
        }
      }
      if (depth === 0) {
        if (DEPTH0_FORBIDDEN_MACROS.has(cmd)) {
          return true;
        }
        if (checkBracesAndExplSyntax) {
          if (cmd === 'ExplSyntaxOn') {
            explSyntaxDepth += 1;
          } else if (cmd === 'ExplSyntaxOff' && explSyntaxDepth > 0) {
            explSyntaxDepth -= 1;
          }
        }
      }
      i = cmdEnd;
      continue;
    }
    i += 1;
  }

  if (checkBracesAndExplSyntax && (depth !== 0 || explSyntaxDepth !== 0)) {
    return true;
  }
  return false;
}

function stripKnownDifftexrCsnameDefs(cleanText: string): string {
  return cleanText
    .replace(
      /\\def\\DIF@linkcolor@set#1\{\\hypersetup\{allcolors=#1\}\\ifcsname\s+color_if_exist:nT\\endcsname\s*\\csname\s+color_if_exist:nT\\endcsname\{hyp\/color\/cite\}\{\\hypersetup\{citecolor=#1\}\}\\fi\}/g,
      '',
    )
    .replace(
      /\\def\\DIF@linkcolor@flag#1\{\\@ifundefined\{#1\}\{\}\{\\csname\s+#1\\endcsname\\@tempswatrue\\fi\}\}/g,
      '',
    )
    .replace(
      /\\def\\DIF@linkcolor@bool#1\{\\@ifundefined\{#1\}\{\}\{\\ifnum\\csname\s+#1\\endcsname=1\s*\\@tempswatrue\\fi\}\}/g,
      '',
    )
    .replace(
      /\\def\\DIF@linkcolor@generic#1\{\\@tempswafalse\s*\\@for\\DIF@type:=url,link,file,menu,run\\do\{\s*\\DIF@linkcolor@bool\{l_hyp_annot_color\\DIF@type\s*_bool\}\s*\\DIF@linkcolor@bool\{l_hyp_annot_ocgcolor\\DIF@type\s*_bool\}\}\s*\\if@tempswa\\DIF@linkcolor@set\{#1\}\\fi\}/g,
      '',
    )
    .replace(
      /\\AtBeginDocument\{\\ifdefined\\hypersetup\s*\\@ifundefined\{l_hyp_annot_colorlink_bool\}\{\\@tempswafalse\s*\\DIF@linkcolor@flag\{ifHy@colorlinks\}\\DIF@linkcolor@flag\{ifHy@ocgcolorlinks\}\s*\\if@tempswa\\let\\DIF@linkcolor\\DIF@linkcolor@set\\fi\}\{\s*\\let\\DIF@linkcolor\\DIF@linkcolor@generic\}\\fi\}/g,
      '',
    );
}

export function hasUnsafePreambleConstruct(preambleText: string): boolean {
  if (!preambleText || preambleText.length > MAX_PREAMBLE_BYTES) {
    return true;
  }
  if (utf8ByteLength(preambleText) > MAX_PREAMBLE_BYTES) {
    return true;
  }

  const clean = stripTexLineComments(preambleText);
  if (!/\\document(?:class|style)\b/.test(clean)) {
    return true;
  }

  for (const re of UNSAFE_SHARED_PATTERNS) {
    if (re.test(clean)) return true;
  }
  for (const re of UNSAFE_PREAMBLE_EXTRA_PATTERNS) {
    if (re.test(clean)) return true;
  }
  const cleanForComputed = stripKnownDifftexrCsnameDefs(clean);
  for (const re of UNSAFE_COMPUTED_PATTERNS) {
    if (re.test(cleanForComputed)) return true;
  }

  return hasForbiddenDepth0Construct(clean, true, false);
}

export function isUnsafeLoadedDependencyContent(text: string, relPath = ''): boolean {
  if (typeof text !== 'string') return false;
  const clean = stripTexLineComments(text);
  for (const re of UNSAFE_SHARED_PATTERNS) {
    if (re.test(clean)) return true;
  }
  for (const re of UNSAFE_COMPUTED_PATTERNS) {
    if (re.test(clean)) return true;
  }
  const initialAtLetter = /\.(?:sty|cls|clo|def)$/i.test(String(relPath || ''));
  return hasForbiddenDepth0Construct(clean, false, initialAtLetter);
}

export function extractPrecompiledPreamblePlan(
  texSource: string,
  mainTexPath = 'diff.tex',
  driver = 'pdftex_bibtex8',
): PrecompiledPreamblePlan | null {
  if (driver !== 'pdftex_bibtex8' || typeof texSource !== 'string' || !texSource) {
    return null;
  }

  const normMain = normalizeLookupRelPath(mainTexPath) || 'diff.tex';
  const mainDir = dirnameOf(normMain);
  const baseName = normMain.slice(normMain.lastIndexOf('/') + 1);
  const jobStem = baseName.replace(/\.(?:tex|ltx)$/i, '');
  if (!SAFE_JOB_STEM_RE.test(jobStem)) {
    return null;
  }

  const beginOffset = findDocumentBeginOffset(texSource, MAX_PREAMBLE_BYTES);
  if (beginOffset <= 0) {
    return null;
  }

  const preambleText = texSource.slice(0, beginOffset);
  if (hasUnsafePreambleConstruct(preambleText)) {
    return null;
  }

  const prefixNewlines = (preambleText.match(/\r\n|\r|\n/g) || []).length;
  const paddedBody = '%\n'.repeat(prefixNewlines) + texSource.slice(beginOffset);
  const preamblePayload = [
    'v2',
    driver,
    mainDir,
    jobStem,
    String(preambleText.length),
    preambleText,
  ].join('\0');

  return {
    preambleHash: fnv1a64Hex(preamblePayload),
    preambleText,
    paddedBody,
    jobStem,
    prefixNewlines,
    normMain,
  };
}
