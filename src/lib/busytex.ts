import {
  BusyTexRunner,
  PdfLatex,
  XeLatex,
  ensureCacheVersion,
  type CompileResult as BusyTexCompileResult,
  type LogEntry,
} from 'texlyre-busytex';
import { PROJECT_LIMITS } from './archive.ts';
import { filterAdditionalBibFiles } from './bib-merge.ts';
import {
  MAX_AUX_CACHE_FILES,
  MAX_AUX_CACHE_TOTAL_BYTES,
  extractCacheableAuxFiles,
  mergeCachedAuxFiles,
  type CachedAuxFile,
} from './live-preview.ts';
export { decodeSyncTexPayload } from './synctex.ts';
export const PRECOMPILED_FMT_DIR = '/tmp/difftexr_fmt';
import type { BibBackend, BusyTexStage, CompileResult, Diagnostic, EngineKind } from './types';

export interface EarlyPdfPayload {
  pdf: Uint8Array;
  rawSyncTexBytes: Uint8Array | null;
  compileMs: number;
  log: string;
  isDraft: boolean;
  usedCachedAux: boolean;
  usedPrecompiledPreamble: boolean;
}

export interface CompileTexOptions {
  engine: EngineKind;
  mainTexPath?: string;
  additionalFiles?: Array<{ path: string; content: string | Uint8Array }>;
  lineMapText?: string;
  rewriteLog?: (raw: string, map: string, signal?: AbortSignal) => Promise<string>;
  bibBackend?: BibBackend;
  timeoutMs?: number;
  draft?: boolean;
  cachedAuxFiles?: ReadonlyArray<CachedAuxFile>;
  captureAux?: boolean;
  accelerate?: boolean;
  onPdfReady?: (early: EarlyPdfPayload) => void;
}

export interface DiagnosticParseContext {
  mainDir?: string;
  knownFiles?: ReadonlySet<string>;
}

export interface TexCompilerOptions {
  auxCaptureTimeoutMs?: number;
  initTimeoutMs?: number;
  initRetries?: number;
  initRetryDelayMs?: number;
  createRunnerSession?: () => {
    runner: BusyTexRunner;
    pdflatex: PdfLatex;
    xelatex: XeLatex;
  };
}

interface PendingJob {
  texSource: string;
  opts: CompileTexOptions;
  resolve: (result: CompileResult) => void;
}

interface ParenFrame {
  isFile: boolean;
  projectFile: string | null;
}

const SUPPORTED_ENGINES: EngineKind[] = ['pdflatex', 'xelatex'];
const DEFAULT_COMPILE_TIMEOUT_MS = 90_000;
const AUX_CAPTURE_TIMEOUT_MS = 2_500;
const BUSYTEX_PROJECT_ROOT = '/home/web_user/project_dir/';
const FOOTER_REGEX = /^% difftexr log 1 [0-9a-fA-F]+\s*$/;
const INLINE_FOOTER_REGEX = /% difftexr log 1 [0-9a-fA-F]+\s*$/;
const FILE_EXT_REGEX =
  /\.(?:tex|ltx|bib|bst|sty|cls|clo|def|cfg|fd|aux|bbl|out|toc|lof|lot|nav|snm|idx|ind|png|jpe?g|pdf)$/i;

/**
 * Strip unescaped LaTeX `%` comments line-by-line while preserving escaped `\%`.
 */
export function stripTexComments(texSource: string): string {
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

function normalizeTexLookupPath(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack.join('/');
}

/**
 * Collect comment-stripped LaTeX source text for `texSource` plus all reachable
 * `\input`, `\include`, `\subfile`, and `\import`/`\subimport` files in `additionalFiles`.
 */
export function collectReachableTexSources(
  texSource: string,
  additionalFiles?: ReadonlyArray<{ path: string; content: string | Uint8Array }>,
  mainTexPath?: string,
): string[] {
  const cleanRoot = stripTexComments(texSource);
  if (!additionalFiles || additionalFiles.length === 0) {
    return [cleanRoot];
  }

  const textFiles = new Map<string, string>();
  for (const file of additionalFiles) {
    if (typeof file.content !== 'string') continue;
    const norm = normalizeTexLookupPath(file.path);
    if (norm) {
      textFiles.set(norm, file.content);
    }
  }

  if (textFiles.size === 0) {
    return [cleanRoot];
  }

  const normalizedMain = mainTexPath ? normalizeTexLookupPath(mainTexPath) : '';
  const mainDir = dirnameOf(mainTexPath ?? 'diff.tex');
  const visited = new Set<string>();
  if (normalizedMain) {
    visited.add(normalizedMain);
  }

  const collected: string[] = [cleanRoot];
  const queue: Array<{ dir: string; clean: string }> = [{ dir: mainDir, clean: cleanRoot }];

  const tryEnqueue = (rawTarget: string, currentDir: string) => {
    const trimmed = rawTarget.trim().replace(/^"+|"+$/g, '');
    if (!trimmed) return;

    const baseCandidates: string[] = [];
    if (mainDir) baseCandidates.push(`${mainDir}/${trimmed}`);
    if (currentDir && currentDir !== mainDir) baseCandidates.push(`${currentDir}/${trimmed}`);
    baseCandidates.push(trimmed);

    for (const candidate of baseCandidates) {
      const variants =
        candidate.endsWith('.tex') || candidate.endsWith('.ltx')
          ? [candidate]
          : [candidate, `${candidate}.tex`, `${candidate}.ltx`];
      for (const variant of variants) {
        const norm = normalizeTexLookupPath(variant);
        if (!norm) continue;
        // Stop on the first existing match (even if already visited) so a repeated
        // include never falls through to a lower-priority directory candidate.
        if (textFiles.has(norm) || (normalizedMain && norm === normalizedMain)) {
          if (visited.has(norm)) return;
          const content = textFiles.get(norm);
          if (content === undefined) return;
          visited.add(norm);
          const clean = stripTexComments(content);
          collected.push(clean);
          if (visited.size <= PROJECT_LIMITS.MAX_PROJECT_FILES) {
            queue.push({ dir: dirnameOf(norm), clean });
          }
          return;
        }
      }
    }
  };

  const includeRegex = /\\(?:input|include|subfile)\s*\{([^}]+)\}/g;
  const importRegex = /\\(?:sub)?import\*?\s*\{([^}]+)\}\s*\{([^}]+)\}/g;

  while (queue.length > 0) {
    const item = queue.shift()!;

    includeRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = includeRegex.exec(item.clean)) !== null) {
      tryEnqueue(match[1], item.dir);
    }

    importRegex.lastIndex = 0;
    while ((match = importRegex.exec(item.clean)) !== null) {
      const dirPart = match[1].trim().replace(/\/+$/, '');
      const filePart = match[2].trim().replace(/^\/+/, '');
      tryEnqueue(dirPart ? `${dirPart}/${filePart}` : filePart, item.dir);
    }
  }

  return collected;
}

/**
 * Choose explicit `{ bibtex, biber }` flags from `texSource`, any reachable `\input`,
 * `\include`, or `\subfile` files in `additionalFiles`, and an optional `bibBackend`
 * override. Comments are stripped first so that BusyTeX does not scan commented-out
 * commands or unrelated project files.
 */
export function detectBibBackend(
  texSource: string,
  bibBackend: BibBackend = 'auto',
  additionalFiles?: ReadonlyArray<{ path: string; content: string | Uint8Array }>,
  mainTexPath?: string,
): { bibtex: boolean; biber: boolean } {
  if (bibBackend === 'none') {
    return { bibtex: false, biber: false };
  }
  if (bibBackend === 'bibtex8') {
    return { bibtex: true, biber: false };
  }
  if (bibBackend === 'biber') {
    return { bibtex: true, biber: true };
  }

  const clean = collectReachableTexSources(texSource, additionalFiles, mainTexPath).join('\n');

  // Check BibLaTeX first: \usepackage[...]{biblatex}, \RequirePackage[...]{biblatex}, or \printbibliography
  const biblatexPkgMatch = /\\(?:usepackage|RequirePackage)\s*(?:\[([^\]]*)\])?\s*\{biblatex\}/.exec(
    clean,
  );
  const hasPrintBib = /\\printbibliography\b/.test(clean);

  if (biblatexPkgMatch || hasPrintBib) {
    const pkgOpts = biblatexPkgMatch?.[1] ?? '';
    if (/\bbackend\s*=\s*(?:bibtex8?|bibtexu)\b/i.test(pkgOpts)) {
      return { bibtex: true, biber: false };
    }
    // BibLaTeX defaults to biber unless explicitly configured for bibtex/bibtex8
    return { bibtex: true, biber: true };
  }

  // Classic BibTeX (\bibliography{...}): only run bibtex8 if at least one citation command exists,
  // because bibtex8 exits with code 2 when there are zero \citation commands in the .aux file.
  if (/\\bibliography\s*\{/.test(clean)) {
    const hasCitation = /\\(?:[A-Za-z]*[Cc]ite[A-Za-z*]*|nocite)\s*(?:\[[^\]]*\]\s*)*\{/.test(
      clean,
    );
    if (hasCitation) {
      return { bibtex: true, biber: false };
    }
  }

  return { bibtex: false, biber: false };
}

/**
 * Resolve the absolute URL for `<BASE_URL>/core/busytex` without a trailing slash,
 * so that Web Workers find assets under relative base paths (`base: './'`).
 */
function resolveBusyTexBaseUrl(): string {
  const base = (import.meta.env?.BASE_URL as string | undefined) || './';
  const href = typeof window !== 'undefined' ? window.location.href : 'http://localhost/';
  const baseUrl = new URL(base, href);
  return new URL('core/busytex', baseUrl).href.replace(/\/+$/, '');
}

function resolveAuxCaptureScriptUrl(): string {
  const base = (import.meta.env?.BASE_URL as string | undefined) || './';
  const href = typeof window !== 'undefined' ? window.location.href : 'http://localhost/';
  const baseUrl = new URL(base, href);
  return new URL('busytex-aux-capture.js', baseUrl).href;
}

function dirnameOf(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '');
  const idx = normalized.lastIndexOf('/');
  return idx === -1 ? '' : normalized.slice(0, idx);
}

function normalizeRelativeLogFile(
  raw: string,
  context?: DiagnosticParseContext,
  preferMainDir = false,
): string | null {
  const trimmed = raw.trim().replace(/^"+|"+$/g, '').replace(/\\/g, '/');
  if (!trimmed) return null;

  let rel: string | null = null;
  let wasAbsoluteRoot = false;

  if (trimmed.startsWith('/work/')) {
    rel = trimmed.slice('/work/'.length).replace(/^\/+/, '');
    wasAbsoluteRoot = true;
  } else if (trimmed.startsWith(BUSYTEX_PROJECT_ROOT)) {
    rel = trimmed.slice(BUSYTEX_PROJECT_ROOT.length).replace(/^\/+/, '');
    wasAbsoluteRoot = true;
  } else if (
    trimmed.startsWith('/texlive/') ||
    trimmed.startsWith('/texmf/') ||
    trimmed.startsWith('/home/') ||
    trimmed.startsWith('/tmp/') ||
    trimmed.startsWith('/')
  ) {
    return null;
  } else {
    rel = trimmed.replace(/^\.\//, '');
  }

  if (!rel) return null;

  const mainDir = context?.mainDir?.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') ?? '';
  const knownFiles = context?.knownFiles;

  if (knownFiles) {
    if (!wasAbsoluteRoot && mainDir) {
      const joined = `${mainDir}/${rel}`;
      if (knownFiles.has(joined)) return joined;
    }
    if (knownFiles.has(rel)) return rel;
    return null;
  }

  if (!wasAbsoluteRoot && mainDir && preferMainDir && !rel.startsWith(`${mainDir}/`)) {
    return `${mainDir}/${rel}`;
  }

  return rel;
}

function scanFileOpenMarkers(
  line: string,
  stack: ParenFrame[],
  context?: DiagnosticParseContext,
): void {
  // Scan TeX `(file ...)` open/close markers while avoiding false positives on ordinary text parens.
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '(') {
      const rest = line.slice(i + 1);
      let token = '';
      let consumed = 1;

      if (rest.startsWith('"')) {
        const endQuote = rest.indexOf('"', 1);
        if (endQuote > 1) {
          token = rest.slice(1, endQuote);
          consumed = endQuote + 2;
        }
      } else {
        const m = /^([^\s()]+)/.exec(rest);
        if (m) {
          token = m[1];
          consumed = 1 + token.length;
        }
      }

      const looksLikeFile =
        token.startsWith('/work/') ||
        token.startsWith(BUSYTEX_PROJECT_ROOT) ||
        token.startsWith('/texlive/') ||
        token.startsWith('/texmf/') ||
        token.startsWith('/home/') ||
        token.startsWith('./') ||
        token.startsWith('../') ||
        FILE_EXT_REGEX.test(token);

      if (looksLikeFile) {
        stack.push({
          isFile: true,
          projectFile: normalizeRelativeLogFile(token, context),
        });
        i += consumed;
        continue;
      }

      stack.push({ isFile: false, projectFile: null });
      i += 1;
      continue;
    }

    if (ch === ')') {
      if (stack.length > 0) {
        stack.pop();
      }
      i += 1;
      continue;
    }

    i += 1;
  }
}

function currentProjectFile(stack: ParenFrame[]): string | null {
  for (let idx = stack.length - 1; idx >= 0; idx--) {
    if (stack[idx].isFile && stack[idx].projectFile) {
      return stack[idx].projectFile;
    }
  }
  return null;
}

/**
 * Parse a (possibly rewritten) TeX log into structured error and warning diagnostics,
 * resolving project-relative file paths from both `file:line:` headers and `(file ...)` stacks.
 */
export function parseTeXDiagnostics(log: string, context?: DiagnosticParseContext): Diagnostic[] {
  if (!log) return [];

  const rawLines = log.split(/\r?\n/);
  const lines: string[] = [];
  for (const rawLine of rawLines) {
    if (FOOTER_REGEX.test(rawLine)) continue;
    lines.push(rawLine.replace(INLINE_FOOTER_REGEX, ''));
  }

  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  const fileStack: ParenFrame[] = [];

  const pushUnique = (diag: Diagnostic) => {
    const key = `${diag.severity}|${diag.file ?? ''}|${diag.line ?? ''}|${diag.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(diag);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 1. File-line-error style (supports quoted or unquoted paths with spaces):
    //    `/work/sections/results.tex:12: Undefined control sequence.`
    const fileLineMatch =
      /^(?:"([^"]+)"|(\/work\/[^:()]+|\.?\/?[^:()]+\.(?:tex|ltx|bib|bbl|sty|cls))):(\d+)(?::\d+)?:\s*(.+)$/.exec(
        line,
      );
    if (fileLineMatch) {
      const rawFile = fileLineMatch[1] ?? fileLineMatch[2];
      const file = normalizeRelativeLogFile(rawFile, context);
      const lineNum = Number.parseInt(fileLineMatch[3], 10);
      const message = fileLineMatch[4].trim();
      pushUnique({
        severity: 'error',
        message,
        file,
        line: Number.isFinite(lineNum) ? lineNum : null,
        rawLine: line,
      });
      continue;
    }

    // 2. Classic TeX error: `! Undefined control sequence.` followed by `l.12 ...`
    if (line.startsWith('! ')) {
      const activeFile = currentProjectFile(fileStack);
      const messageParts = [line.slice(2).trim()];
      let errLine: number | null = null;
      let rawSnippet = line;

      for (let j = i + 1; j < Math.min(lines.length, i + 15); j++) {
        const next = lines[j];
        if (!next.trim() && errLine !== null) break;
        if (next.startsWith('! ')) break;

        const lMatch = /^l\.(\d+)\b(.*)$/.exec(next);
        if (lMatch) {
          const parsed = Number.parseInt(lMatch[1], 10);
          if (Number.isFinite(parsed)) {
            errLine = parsed;
          }
          const snippetCtx = lMatch[2].trim();
          if (snippetCtx) {
            rawSnippet = `${line} (${next.trim()})`;
          }
          i = j;
          break;
        }

        if (
          messageParts.length < 2 &&
          next.trim().length > 0 &&
          !next.startsWith('See the LaTeX manual') &&
          !next.startsWith('Type  H <return>') &&
          !next.startsWith(' ...')
        ) {
          messageParts.push(next.trim());
        }
      }

      pushUnique({
        severity: 'error',
        message: messageParts.join(' '),
        file: activeFile,
        line: errLine,
        rawLine: rawSnippet,
      });
      continue;
    }

    // 3. LaTeX / Font / Package / Class warnings
    const warnMatch = /^(LaTeX(?:\s+Font)?|Package\s+\S+|Class\s+\S+)\s+Warning:\s*(.+)$/.exec(
      line,
    );
    if (warnMatch) {
      const activeFile = currentProjectFile(fileStack);
      let fullText = `${warnMatch[1]} Warning: ${warnMatch[2].trim()}`;
      for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
        const next = lines[j];
        if (/^\([a-zA-Z0-9_-]+\)\s+/.test(next) || /^\s{4,}\S/.test(next)) {
          fullText += ' ' + next.replace(/^\([a-zA-Z0-9_-]+\)\s+/, '').trim();
          i = j;
        } else {
          break;
        }
      }

      const lineRef = /on input line (\d+)/.exec(fullText);
      const parsedLine = lineRef ? Number.parseInt(lineRef[1], 10) : null;

      pushUnique({
        severity: 'warning',
        message: fullText,
        file: activeFile,
        line: parsedLine !== null && Number.isFinite(parsedLine) ? parsedLine : null,
        rawLine: line,
      });
      continue;
    }

    // 4. Update `(file ...)` stack for ordinary log lines
    if (line.includes('(') || line.includes(')')) {
      scanFileOpenMarkers(line, fileStack, context);
    }
  }

  return diagnostics;
}

function parseBibDiagnostics(
  logs: LogEntry[] | undefined,
  compileSucceeded: boolean,
  context?: DiagnosticParseContext,
): Diagnostic[] {
  if (!Array.isArray(logs) || logs.length === 0) return [];

  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();

  const pushUnique = (diag: Diagnostic) => {
    const key = `${diag.severity}|${diag.file ?? ''}|${diag.line ?? ''}|${diag.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(diag);
  };

  for (const entry of logs) {
    const isBibtex = entry.cmd.startsWith('bibtex');
    const isBiber = entry.cmd.startsWith('biber');
    if (!isBibtex && !isBiber) continue;

    const text = [entry.log, entry.stdout, entry.stderr]
      .filter((part) => part && part.trim().length > 0)
      .join('\n');
    if (!text) continue;

    const lines = text.split(/\r?\n/);
    let currentBibFile: string | null = null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;

      if (isBibtex) {
        const dbMatch = /^Database file #\d+:\s*(.+)$/.exec(line);
        if (dbMatch) {
          currentBibFile = normalizeRelativeLogFile(dbMatch[1], context, true);
          continue;
        }

        if (line.startsWith('Warning--')) {
          const msg = `BibTeX Warning: ${line.slice('Warning--'.length).trim()}`;
          let bibFile = currentBibFile;
          let bibLine: number | null = null;
          const next = lines[i + 1]?.trim() ?? '';
          const locMatch = /--line (\d+) of file (.+?)\s*$/.exec(next);
          if (locMatch) {
            bibLine = Number.parseInt(locMatch[1], 10);
            bibFile = normalizeRelativeLogFile(locMatch[2], context, true);
            i += 1;
          }
          pushUnique({
            severity: 'warning',
            message: msg,
            file: bibFile,
            line: bibLine,
            rawLine: line,
          });
          continue;
        }

        const inlineLoc = /^(.+?)---line (\d+) of file (.+?)\s*$/.exec(line);
        if (inlineLoc) {
          const bibLine = Number.parseInt(inlineLoc[2], 10);
          const bibFile = normalizeRelativeLogFile(inlineLoc[3], context, true);
          pushUnique({
            severity: 'error',
            message: `BibTeX Error: ${inlineLoc[1].trim()}`,
            file: bibFile,
            line: Number.isFinite(bibLine) ? bibLine : null,
            rawLine: line,
          });
          continue;
        }

        if (
          line.startsWith("I couldn't open database file") ||
          line.startsWith("I couldn't open style file") ||
          line.startsWith('Illegal, another ') ||
          line.startsWith('Repeated entry')
        ) {
          pushUnique({
            severity: 'error',
            message: `BibTeX Error: ${line}`,
            file: currentBibFile,
            line: null,
            rawLine: line,
          });
          continue;
        }

        if (!compileSucceeded && line.startsWith('I found no ')) {
          pushUnique({
            severity: 'warning',
            message: `BibTeX: ${line}`,
            file: currentBibFile,
            line: null,
            rawLine: line,
          });
        }
      } else if (isBiber) {
        const biberErr = /ERROR\s*-\s*(.+)$/.exec(line);
        if (biberErr) {
          pushUnique({
            severity: 'error',
            message: `Biber Error: ${biberErr[1].trim()}`,
            file: currentBibFile,
            line: null,
            rawLine: line,
          });
          continue;
        }
        const biberWarn = /WARN\s*-\s*(.+)$/.exec(line);
        if (biberWarn) {
          pushUnique({
            severity: 'warning',
            message: `Biber Warning: ${biberWarn[1].trim()}`,
            file: currentBibFile,
            line: null,
            rawLine: line,
          });
        }
      }
    }
  }

  return diagnostics;
}

function selectFinalTexLog(result: BusyTexCompileResult): string {
  if (Array.isArray(result.logs) && result.logs.length > 0) {
    // Prefer the last TeX engine pass `.log` (BusyTeX clears earlier passes' `.log`
    // and keeps the final pass's `.log`, which preserves `(./diff.tex` for difftexr log rewriting).
    for (let i = result.logs.length - 1; i >= 0; i--) {
      const entry = result.logs[i];
      const isAuxTool =
        entry.cmd.startsWith('bibtex') ||
        entry.cmd.startsWith('biber') ||
        entry.cmd.startsWith('makeindex') ||
        entry.cmd.startsWith('xdvipdfmx');
      if (!isAuxTool && entry.log && entry.log.trim().length > 0) {
        return entry.log;
      }
    }
    for (let i = result.logs.length - 1; i >= 0; i--) {
      const entry = result.logs[i];
      if (entry.log && entry.log.trim().length > 0) {
        return entry.log;
      }
      if (entry.stdout && entry.stdout.trim().length > 0) {
        return entry.stdout;
      }
    }
  }
  return result.log || '';
}

function normalizeAdditionalFiles(
  mainTexPath: string,
  additionalFiles?: Array<{ path: string; content: string | Uint8Array }>,
): Array<{ path: string; content: string | Uint8Array }> {
  if (!additionalFiles || additionalFiles.length === 0) return [];
  const normalizedMain = mainTexPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const deduped = new Map<string, { path: string; content: string | Uint8Array }>();

  for (const file of additionalFiles) {
    const cleanPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleanPath || cleanPath.startsWith('/') || cleanPath === normalizedMain) continue;
    deduped.set(cleanPath, {
      path: cleanPath,
      // Clone binary arrays so that posting to the BusyTeX worker never detaches the caller's buffers.
      content: file.content instanceof Uint8Array ? new Uint8Array(file.content) : file.content,
    });
  }

  return Array.from(deduped.values());
}

/**
 * Format an actionable error message when multiple active `.bib` files share a
 * basename under Biber (which BusyTeX stages by basename, causing silent overwrites).
 */
export function formatBiberBasenameCollisionError(
  collisions: ReadonlyArray<string>,
): string | null {
  if (collisions.length === 0) return null;
  return `Cannot compile with Biber: BusyTeX's Biber worker stages .bib inputs by basename, so active databases sharing a filename would overwrite each other (${collisions.join('; ')}). Rename one of the .bib files or switch the Bib backend.`;
}

function makeAbortResult(message: string, compileMs = 0): CompileResult {
  return {
    success: false,
    pdf: null,
    log: '',
    rewrittenLog: '',
    rawSyncTexBytes: null,
    rawSyncTex: null,
    synctex: null,
    diagnostics: [],
    compileMs,
    errorMessage: message,
    usedPrecompiledPreamble: false,
    failureKind: 'cancelled',
  };
}

class CompileAbortedError extends Error {
  readonly isCancellation: boolean;

  constructor(message: string, isCancellation: boolean) {
    super(message);
    this.name = 'CompileAbortedError';
    this.isCancellation = isCancellation;
  }
}

const DEFAULT_BUSY_INIT_TIMEOUT_MS = 120_000;
const EM_CACHE_DB = 'EM_PRELOAD_CACHE';
const PACKAGES_STORE = 'PACKAGES';
const METADATA_STORE = 'METADATA';
const DOWNLOAD_PROGRESS_REGEX = /^(?:Preparing|Downloading data)\.\.\. \((\d+)\/(\d+)\)$/;

function parseBusyTexDownloadProgress(
  message: string,
): { loaded: number; total: number; percent: number } | null {
  if (message === 'All downloads complete.') {
    return { loaded: 1, total: 1, percent: 100 };
  }
  const match = DOWNLOAD_PROGRESS_REGEX.exec(message);
  if (!match) return null;
  const loaded = Number(match[1]);
  const total = Number(match[2]);
  return {
    loaded,
    total,
    percent: total > 0 ? Math.round((loaded / total) * 100) : 0,
  };
}

type BusyTexRunnerInternals = {
  initialized: boolean;
  worker: Worker | null;
  getBiberAssetPaths: () => { biberJs: string; biberWasm: string; biberData: string };
  getEngineAssetNames: () => { jsFile: string; wasmFile: string };
};

/**
 * BusyTexRunner subclass whose worker initialization timer, retry loop, and shared
 * preload cache invalidation halt immediately when `terminate()` is called.
 */
class CancellableBusyTexRunner extends BusyTexRunner {
  private disposed = false;
  private activeInitAbort: (() => void) | null = null;
  private readonly initTimeoutMs: number;

  constructor(config: ConstructorParameters<typeof BusyTexRunner>[0], initTimeoutMs?: number) {
    super(config);
    this.initTimeoutMs = initTimeoutMs ?? DEFAULT_BUSY_INIT_TIMEOUT_MS;
  }

  terminate(): void {
    this.disposed = true;
    const abortInit = this.activeInitAbort;
    this.activeInitAbort = null;
    if (abortInit) {
      abortInit();
    }
    super.terminate();
  }

  async initialize(useWorker = true): Promise<void> {
    if (this.disposed) {
      throw new CompileAbortedError('TeX initialization cancelled', true);
    }
    if (this.isInitialized()) {
      return;
    }
    if (!useWorker) {
      return super.initialize(false);
    }

    const config = this.getConfig();
    const internals = this as unknown as BusyTexRunnerInternals;

    // Match BusyTexRunner startup by running ensureCacheVersion() directly, bounded by initTimeoutMs and Cancel.
    await this.runWithInitGuard(
      Promise.resolve()
        .then(() => ensureCacheVersion())
        .catch(() => {
          // Restricted browser contexts (e.g. sandboxed iframes or blocked storage) can throw
          // SecurityError on localStorage/indexedDB access; treat cache version checks as nonfatal
          // while still enforcing initTimeoutMs and Cancel via runWithInitGuard.
        }),
      'Timeout waiting for BusyTeX cache initialization',
    );
    if (this.disposed) {
      throw new CompileAbortedError('TeX initialization cancelled', true);
    }

    const maxAttempts = config.initRetries + 1;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.disposed) {
        throw new CompileAbortedError('TeX initialization cancelled', true);
      }

      try {
        await this.initializeWorkerCancellable(config, internals);
        if (this.disposed) {
          super.terminate();
          throw new CompileAbortedError('TeX initialization cancelled', true);
        }
        internals.initialized = true;
        return;
      } catch (error) {
        if (this.disposed || error instanceof CompileAbortedError) {
          super.terminate();
          throw new CompileAbortedError('TeX initialization cancelled', true);
        }
        lastError = error;
        super.terminate();
        if (attempt === maxAttempts) {
          break;
        }
      }

      for (const packageUrl of config.preloadDataPackages) {
        if (this.disposed) {
          throw new CompileAbortedError('TeX initialization cancelled', true);
        }
        try {
          await this.deletePackageCacheCancellable(packageUrl);
        } catch (cacheErr) {
          if (this.disposed || cacheErr instanceof CompileAbortedError) {
            throw new CompileAbortedError('TeX initialization cancelled', true);
          }
          // Ignore non-cancellation cache cleanup errors during retry preparation
        }
      }

      if (this.disposed) {
        throw new CompileAbortedError('TeX initialization cancelled', true);
      }
      await this.cancellableDelay(config.initRetryDelayMs * attempt);
    }

    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`Failed to initialize BusyTeX: ${detail}`);
  }

  private runWithInitGuard<T>(task: Promise<T>, timeoutMessage: string): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new CompileAbortedError('TeX initialization cancelled', true));
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.activeInitAbort === abortGuard) {
          this.activeInitAbort = null;
        }
      };

      const abortGuard = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new CompileAbortedError('TeX initialization cancelled', true));
      };

      this.activeInitAbort = abortGuard;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(timeoutMessage));
      }, this.initTimeoutMs);

      task.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (this.disposed) {
            reject(new CompileAbortedError('TeX initialization cancelled', true));
          } else {
            resolve(value);
          }
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (this.disposed) {
            reject(new CompileAbortedError('TeX initialization cancelled', true));
          } else {
            reject(err);
          }
        },
      );
    });
  }

  private async deletePackageCacheCancellable(packageJsUrl: string): Promise<void> {
    if (this.disposed) {
      throw new CompileAbortedError('TeX initialization cancelled', true);
    }
    const db = await this.openEmCacheCancellable();
    if (!db) return;

    try {
      if (this.disposed) {
        throw new CompileAbortedError('TeX initialization cancelled', true);
      }
      const fileName = packageJsUrl.split('/').pop() || '';
      const dataFile = fileName.replace(/\.js$/, '.data');
      const metadataKey = await this.findMetadataKeyCancellable(db, dataFile);
      if (this.disposed) {
        throw new CompileAbortedError('TeX initialization cancelled', true);
      }
      if (!metadataKey) return;

      const stores = [METADATA_STORE];
      if (db.objectStoreNames.contains(PACKAGES_STORE)) {
        stores.push(PACKAGES_STORE);
      }
      await this.deleteMetadataAndPackagesCancellable(db, stores, metadataKey);
    } finally {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }

  private openEmCacheCancellable(): Promise<IDBDatabase | null> {
    if (this.disposed) {
      return Promise.reject(new CompileAbortedError('TeX initialization cancelled', true));
    }
    let idb: IDBFactory | null = null;
    try {
      idb = typeof indexedDB === 'undefined' ? null : indexedDB;
    } catch {
      return Promise.resolve(null);
    }
    if (!idb) {
      return Promise.resolve(null);
    }

    let request: IDBOpenDBRequest;
    try {
      request = idb.open(EM_CACHE_DB);
    } catch {
      return Promise.resolve(null);
    }

    return new Promise<IDBDatabase | null>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.activeInitAbort === abortOpen) {
          this.activeInitAbort = null;
        }
      };

      const abortOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new CompileAbortedError('TeX initialization cancelled', true));
      };

      this.activeInitAbort = abortOpen;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(null);
      }, this.initTimeoutMs);

      request.onsuccess = () => {
        const db = request.result;
        if (settled || this.disposed) {
          try {
            db?.close?.();
          } catch {
            // ignore
          }
          if (!settled) {
            settled = true;
            cleanup();
            reject(new CompileAbortedError('TeX initialization cancelled', true));
          }
          return;
        }
        settled = true;
        cleanup();
        resolve(db);
      };

      request.onerror = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.disposed) {
          reject(new CompileAbortedError('TeX initialization cancelled', true));
        } else {
          resolve(null);
        }
      };

      request.onblocked = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.disposed) {
          reject(new CompileAbortedError('TeX initialization cancelled', true));
        } else {
          resolve(null);
        }
      };

      request.onupgradeneeded = () => {
        try {
          request.transaction?.abort();
        } catch {
          // ignore
        }
        if (settled) return;
        settled = true;
        cleanup();
        if (this.disposed) {
          reject(new CompileAbortedError('TeX initialization cancelled', true));
        } else {
          resolve(null);
        }
      };
    });
  }

  private findMetadataKeyCancellable(
    db: IDBDatabase,
    dataFile: string,
  ): Promise<IDBValidKey | null> {
    if (this.disposed) {
      return Promise.reject(new CompileAbortedError('TeX initialization cancelled', true));
    }
    if (!db.objectStoreNames.contains(METADATA_STORE)) {
      return Promise.resolve(null);
    }

    return new Promise<IDBValidKey | null>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const tx = db.transaction(METADATA_STORE, 'readonly');
      const req = tx.objectStore(METADATA_STORE).getAllKeys();

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.activeInitAbort === abortLookup) {
          this.activeInitAbort = null;
        }
      };

      const abortLookup = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          tx.abort?.();
        } catch {
          // ignore
        }
        reject(new CompileAbortedError('TeX initialization cancelled', true));
      };

      this.activeInitAbort = abortLookup;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          tx.abort?.();
        } catch {
          // ignore
        }
        resolve(null);
      }, this.initTimeoutMs);

      req.onsuccess = () => {
        if (settled || this.disposed) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(new CompileAbortedError('TeX initialization cancelled', true));
          }
          return;
        }
        settled = true;
        cleanup();
        const keys = Array.isArray(req.result) ? req.result : [];
        const match = keys.find((k) => String(k).endsWith(`/${dataFile}`));
        resolve(match ?? null);
      };

      const finishNull = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.disposed) {
          reject(new CompileAbortedError('TeX initialization cancelled', true));
        } else {
          resolve(null);
        }
      };

      req.onerror = finishNull;
      tx.onerror = finishNull;
      tx.onabort = finishNull;
    });
  }

  private deleteMetadataAndPackagesCancellable(
    db: IDBDatabase,
    stores: string[],
    metadataKey: IDBValidKey,
  ): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new CompileAbortedError('TeX initialization cancelled', true));
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const tx = db.transaction(stores, 'readwrite');

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.activeInitAbort === abortDelete) {
          this.activeInitAbort = null;
        }
      };

      const abortDelete = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          tx.abort?.();
        } catch {
          // ignore
        }
        reject(new CompileAbortedError('TeX initialization cancelled', true));
      };

      this.activeInitAbort = abortDelete;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          tx.abort?.();
        } catch {
          // ignore
        }
        resolve();
      }, this.initTimeoutMs);

      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.disposed) {
          reject(new CompileAbortedError('TeX initialization cancelled', true));
        } else {
          resolve();
        }
      };

      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;

      tx.objectStore(METADATA_STORE).delete(metadataKey);
      if (stores.includes(PACKAGES_STORE)) {
        const pkgPrefix = String(metadataKey).replace(/^metadata\//, 'package/');
        const store = tx.objectStore(PACKAGES_STORE);
        const cursorReq = store.openKeyCursor();
        cursorReq.onsuccess = () => {
          if (settled || this.disposed) {
            try {
              tx.abort?.();
            } catch {
              // ignore
            }
            return;
          }
          const cursor = cursorReq.result;
          if (!cursor) return;
          const k = String(cursor.key);
          if (k.startsWith(pkgPrefix + '/')) {
            store.delete(cursor.key);
          }
          cursor.continue();
        };
      }
    });
  }

  private cancellableDelay(ms: number): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new CompileAbortedError('TeX initialization cancelled', true));
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const abortDelay = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.activeInitAbort === abortDelay) {
          this.activeInitAbort = null;
        }
        reject(new CompileAbortedError('TeX initialization cancelled', true));
      };

      this.activeInitAbort = abortDelay;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timer = null;
        if (this.activeInitAbort === abortDelay) {
          this.activeInitAbort = null;
        }
        if (this.disposed) {
          reject(new CompileAbortedError('TeX initialization cancelled', true));
        } else {
          resolve();
        }
      }, ms);
    });
  }

  private initializeWorkerCancellable(
    config: ReturnType<BusyTexRunner['getConfig']>,
    internals: BusyTexRunnerInternals,
  ): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new CompileAbortedError('TeX initialization cancelled', true));
    }

    return new Promise<void>((resolve, reject) => {
      const workerPath = `${config.busytexBasePath}/busytex_worker.js`;
      const worker = new Worker(workerPath);
      internals.worker = worker;

      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | null = null;

      const cleanupListenersAndTimer = () => {
        if (timeout !== null) {
          clearTimeout(timeout);
          timeout = null;
        }
        if (this.activeInitAbort === abortAttempt) {
          this.activeInitAbort = null;
        }
        if (worker.onmessage === onMessage) {
          worker.onmessage = null;
        }
        if (worker.onerror === onError) {
          worker.onerror = null;
        }
      };

      const abortAttempt = () => {
        if (settled) return;
        settled = true;
        cleanupListenersAndTimer();
        try {
          worker.terminate();
        } catch {
          // ignore
        }
        if (internals.worker === worker) {
          internals.worker = null;
        }
        reject(new CompileAbortedError('TeX initialization cancelled', true));
      };

      const settleSuccess = () => {
        if (settled) return;
        settled = true;
        cleanupListenersAndTimer();
        if (this.disposed) {
          try {
            worker.terminate();
          } catch {
            // ignore
          }
          if (internals.worker === worker) {
            internals.worker = null;
          }
          reject(new CompileAbortedError('TeX initialization cancelled', true));
          return;
        }
        resolve();
      };

      const settleError = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanupListenersAndTimer();
        reject(err);
      };

      const resetTimeout = () => {
        if (timeout !== null) {
          clearTimeout(timeout);
        }
        timeout = setTimeout(() => {
          settleError(new Error('Timeout waiting for BusyTeX worker to initialize'));
        }, this.initTimeoutMs);
      };

      const onMessage = ({ data }: MessageEvent<Record<string, unknown>>) => {
        if (settled) return;
        if (this.disposed) {
          abortAttempt();
          return;
        }
        if (data?.initialized) {
          settleSuccess();
        } else if (data?.exception !== undefined) {
          settleError(
            new Error(
              typeof data.exception === 'string' ? data.exception : String(data.exception),
            ),
          );
        } else if (typeof data?.print === 'string') {
          const progress = parseBusyTexDownloadProgress(data.print);
          if (progress) {
            config.onDownloadProgress(progress);
            resetTimeout();
          }
        }
      };

      const onError = (error: Event) => {
        if (typeof error?.preventDefault === 'function') {
          error.preventDefault();
        }
        if (this.disposed) {
          abortAttempt();
          return;
        }
        settleError(new Error('BusyTeX worker failed to initialize'));
      };

      this.activeInitAbort = abortAttempt;
      resetTimeout();
      worker.onmessage = onMessage;
      worker.onerror = onError;

      if (this.disposed) {
        abortAttempt();
        return;
      }

      const { jsFile, wasmFile } = internals.getEngineAssetNames();
      const { biberJs, biberWasm, biberData } = internals.getBiberAssetPaths();
      try {
        worker.postMessage({
          busytex_js: `${config.busytexBasePath}/${jsFile}`,
          busytex_wasm: `${config.busytexBasePath}/${wasmFile}`,
          biber_js: biberJs,
          biber_wasm: biberWasm,
          biber_data: biberData,
          preload_data_packages_js: config.preloadDataPackages,
          data_packages_js: config.catalogDataPackages,
          texmf_local: [],
          preload: true,
        });
      } catch (postErr) {
        settleError(postErr);
      }
    });
  }
}

export class TexCompiler {
  private runner: BusyTexRunner | null = null;
  private pdflatex: PdfLatex | null = null;
  private xelatex: XeLatex | null = null;
  private initPromise: Promise<void> | null = null;
  private statusCallback: ((stage: BusyTexStage, detail: string) => void) | null = null;

  private readonly auxCaptureTimeoutMs: number;
  private readonly initTimeoutMs?: number;
  private readonly initRetries?: number;
  private readonly initRetryDelayMs?: number;
  private readonly createRunnerSession?: TexCompilerOptions['createRunnerSession'];

  private runnerGeneration = 0;
  private auxCaptureInstalledGen = -1;
  private auxCaptureRequestSeq = 0;
  private running = false;
  private queued: PendingJob | null = null;
  private activeAbort: ((err: CompileAbortedError) => void) | null = null;

  constructor(options: TexCompilerOptions = {}) {
    this.auxCaptureTimeoutMs = options.auxCaptureTimeoutMs ?? AUX_CAPTURE_TIMEOUT_MS;
    this.initTimeoutMs = options.initTimeoutMs;
    this.initRetries = options.initRetries;
    this.initRetryDelayMs = options.initRetryDelayMs;
    this.createRunnerSession = options.createRunnerSession;
  }

  supportedEngines(): EngineKind[] {
    return [...SUPPORTED_ENGINES];
  }

  private emitStatus(stage: BusyTexStage, detail: string): void {
    this.statusCallback?.(stage, detail);
  }

  private terminateRunner(): void {
    this.runnerGeneration++;
    this.auxCaptureInstalledGen = -1;
    const runner = this.runner;
    this.runner = null;
    this.pdflatex = null;
    this.xelatex = null;
    this.initPromise = null;
    if (runner) {
      try {
        runner.terminate();
      } catch {
        // Ignore cleanup errors during worker termination
      }
    }
  }

  async init(onStatus?: (stage: BusyTexStage, detail: string) => void): Promise<void> {
    if (onStatus) {
      this.statusCallback = onStatus;
    }

    if (this.runner?.isInitialized()) {
      this.emitStatus('ready', 'TeX engine ready');
      return;
    }

    if (this.initPromise) {
      return this.initPromise;
    }

    this.emitStatus('loading', 'Downloading TeX Live WebAssembly runtime...');

    const generation = ++this.runnerGeneration;
    let runner: BusyTexRunner;
    let pdflatex: PdfLatex;
    let xelatex: XeLatex;
    if (this.createRunnerSession) {
      const session = this.createRunnerSession();
      runner = session.runner;
      pdflatex = session.pdflatex;
      xelatex = session.xelatex;
    } else {
      const basePath = resolveBusyTexBaseUrl();
      // Empirically verified: `texlive-extra.js` is a full superset of `texlive-basic` and
      // `texlive-recommended` and includes ulem, cancel, xcolor, amsmath, amssymb, booktabs,
      // hyperref, graphicx, natbib, plainnat.bst, T1 fontenc, and pdflatex/xelatex formats.
      const preloadPackages = [`${basePath}/texlive-extra.js`];

      runner = new CancellableBusyTexRunner(
        {
          busytexBasePath: basePath,
          engineMode: 'combined',
          preloadDataPackages: preloadPackages,
          catalogDataPackages: [],
          initRetries: this.initRetries,
          initRetryDelayMs: this.initRetryDelayMs,
          verbose: false,
          onDownloadProgress: (progress) => {
            if (generation !== this.runnerGeneration) return;
            if (progress.percent < 100) {
              this.emitStatus('loading', `Downloading TeX Live assets (${progress.percent}%)...`);
            } else {
              this.emitStatus('loading', 'Initializing TeX Live filesystem...');
            }
          },
        },
        this.initTimeoutMs,
      );
      pdflatex = new PdfLatex(runner, false);
      xelatex = new XeLatex(runner, false);
    }

    this.runner = runner;
    this.pdflatex = pdflatex;
    this.xelatex = xelatex;

    this.initPromise = runner
      .initialize(true)
      .then(() => {
        if (generation !== this.runnerGeneration) {
          // Terminated while initializing; discard late init completion
          try {
            runner.terminate();
          } catch {
            // ignore
          }
          throw new CompileAbortedError('TeX initialization cancelled', true);
        }
        this.emitStatus('ready', 'TeX engine ready');
      })
      .catch((err: unknown) => {
        if (generation === this.runnerGeneration) {
          this.terminateRunner();
          const msg = err instanceof Error ? err.message : String(err);
          this.emitStatus('error', msg);
        }
        throw err;
      });

    return this.initPromise;
  }

  compile(texSource: string, opts: CompileTexOptions): Promise<CompileResult> {
    return new Promise<CompileResult>((resolve) => {
      if (this.queued) {
        this.queued.resolve(makeAbortResult('Superseded by a newer compilation request'));
      }
      this.queued = { texSource, opts, resolve };
      void this.drainQueue();
    });
  }

  /**
   * Cancel any active or queued compilation, terminating and discarding the BusyTeX
   * worker so the next compilation starts with a clean worker instance.
   */
  cancel(): void {
    if (this.queued) {
      const pending = this.queued;
      this.queued = null;
      pending.resolve(makeAbortResult('Compilation cancelled'));
    }

    const abortActive = this.activeAbort;
    this.activeAbort = null;
    this.terminateRunner();

    if (abortActive) {
      abortActive(new CompileAbortedError('Compilation cancelled', true));
    }

    this.emitStatus('idle', 'Compilation cancelled (will reinitialize on next compile)');
  }

  private async ensureAuxCaptureInstalled(
    worker: Worker,
    gen: number,
    abortPromise: Promise<never>,
  ): Promise<{ ok: boolean; timedOut: boolean }> {
    if (this.auxCaptureInstalledGen === gen) {
      return { ok: true, timedOut: false };
    }
    if (gen !== this.runnerGeneration) {
      return { ok: false, timedOut: false };
    }

    const scriptUrl = resolveAuxCaptureScriptUrl();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onMessage: ((ev: MessageEvent<Record<string, unknown>>) => void) | null = null;

    const installPromise = new Promise<{ ok: boolean; timedOut: boolean }>((resolve) => {
      let settled = false;

      const settle = (res: { ok: boolean; timedOut: boolean }) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (onMessage && worker.onmessage === onMessage) {
          worker.onmessage = null;
        }
        resolve(res);
      };

      onMessage = ({ data }: MessageEvent<Record<string, unknown>>) => {
        if (!data) return;
        if (data.shell_handler_script_loaded === scriptUrl) {
          settle({ ok: true, timedOut: false });
        } else if (data.exception !== undefined) {
          settle({ ok: false, timedOut: false });
        }
      };

      timer = setTimeout(() => settle({ ok: false, timedOut: true }), this.auxCaptureTimeoutMs);
      worker.onmessage = onMessage;
      try {
        worker.postMessage({ load_shell_handler_script: scriptUrl });
      } catch {
        settle({ ok: false, timedOut: false });
      }
    });

    try {
      const res = await Promise.race([installPromise, abortPromise]);
      if (res.ok && gen === this.runnerGeneration) {
        this.auxCaptureInstalledGen = gen;
        return { ok: true, timedOut: false };
      }
      return res;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (onMessage && worker.onmessage === onMessage) {
        worker.onmessage = null;
      }
    }
  }

  private async captureBoundedAuxFiles(
    gen: number,
    mainTexPath: string,
    abortPromise: Promise<never>,
  ): Promise<{ files?: CachedAuxFile[]; truncated: boolean; timedOut: boolean }> {
    const worker =
      (this.runner as unknown as { worker?: Worker | null } | null)?.worker ?? null;
    if (!worker || gen !== this.runnerGeneration) {
      return { truncated: true, timedOut: false };
    }

    const installRes = await this.ensureAuxCaptureInstalled(worker, gen, abortPromise);
    if (!installRes.ok || gen !== this.runnerGeneration) {
      return { truncated: true, timedOut: installRes.timedOut };
    }

    const requestId = ++this.auxCaptureRequestSeq;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onMessage: ((ev: MessageEvent<Record<string, unknown>>) => void) | null = null;

    const readPromise = new Promise<{
      files?: Array<{ path: string; bytes: Uint8Array }>;
      truncated: boolean;
      timedOut: boolean;
    }>((resolve) => {
      let settled = false;

      const settle = (res: {
        files?: Array<{ path: string; bytes: Uint8Array }>;
        truncated: boolean;
        timedOut: boolean;
      }) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (onMessage && worker.onmessage === onMessage) {
          worker.onmessage = null;
        }
        resolve(res);
      };

      onMessage = ({ data }: MessageEvent<Record<string, unknown>>) => {
        if (!data || data.requestId !== requestId) return;
        if (Array.isArray(data.difftexr_aux_files)) {
          settle({
            files: data.difftexr_aux_files as Array<{ path: string; bytes: Uint8Array }>,
            truncated: Boolean(data.truncated),
            timedOut: false,
          });
        } else if (data.difftexr_aux_error !== undefined || data.exception !== undefined) {
          settle({ truncated: true, timedOut: false });
        }
      };

      timer = setTimeout(() => settle({ truncated: true, timedOut: true }), this.auxCaptureTimeoutMs);
      worker.onmessage = onMessage;
      try {
        worker.postMessage({
          difftexr_read_aux_files: {
            requestId,
            maxFiles: MAX_AUX_CACHE_FILES,
            maxTotalBytes: MAX_AUX_CACHE_TOTAL_BYTES,
            mainTexPath,
          },
        });
      } catch {
        settle({ truncated: true, timedOut: false });
      }
    });

    let readRes: {
      files?: Array<{ path: string; bytes: Uint8Array }>;
      truncated: boolean;
      timedOut: boolean;
    };
    try {
      readRes = await Promise.race([readPromise, abortPromise]);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (onMessage && worker.onmessage === onMessage) {
        worker.onmessage = null;
      }
    }
    if (gen !== this.runnerGeneration) {
      return { truncated: true, timedOut: readRes.timedOut };
    }
    if (readRes.timedOut || !readRes.files) {
      return { truncated: true, timedOut: readRes.timedOut };
    }

    const validated = extractCacheableAuxFiles(
      readRes.files.map((f) => ({ path: f.path, content: f.bytes })),
      MAX_AUX_CACHE_FILES,
      MAX_AUX_CACHE_TOTAL_BYTES,
      mainTexPath,
    );
    return {
      files: validated,
      truncated: Boolean(readRes.truncated) || validated.length < readRes.files.length,
      timedOut: false,
    };
  }

  private async drainQueue(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      while (this.queued) {
        const job = this.queued;
        this.queued = null;
        const result = await this.executeCompile(job.texSource, job.opts);
        job.resolve(result);
      }
    } finally {
      this.running = false;
    }
  }

  private async executeCompile(
    texSource: string,
    opts: CompileTexOptions,
  ): Promise<CompileResult> {
    const start = performance.now();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const rewriteAc = new AbortController();

    const abortPromise = new Promise<never>((_resolve, reject) => {
      this.activeAbort = (err) => {
        rewriteAc.abort(err);
        reject(err);
      };
    });
    abortPromise.catch(() => {});

    try {
      const initPromise = this.init();
      initPromise.catch(() => {});
      await Promise.race([initPromise, abortPromise]);

      let gen = this.runnerGeneration;
      let tool = opts.engine === 'xelatex' ? this.xelatex : this.pdflatex;
      if (!tool || !this.runner?.isInitialized()) {
        throw new Error('BusyTeX compiler is not initialized');
      }

      const isDraft = Boolean(opts.draft);
      this.emitStatus(
        'compiling',
        isDraft ? `Updating preview with ${opts.engine}...` : `Compiling with ${opts.engine}...`,
      );

      const mainTexPath = opts.mainTexPath || 'diff.tex';
      const rawAdditionalFiles = normalizeAdditionalFiles(mainTexPath, opts.additionalFiles);
      const { bibtex, biber } = isDraft
        ? { bibtex: false, biber: false }
        : detectBibBackend(
            texSource,
            opts.bibBackend ?? 'auto',
            rawAdditionalFiles,
            mainTexPath,
          );

      let additionalFiles = rawAdditionalFiles;
      if (!isDraft && biber) {
        const reachableSources = collectReachableTexSources(
          texSource,
          rawAdditionalFiles,
          mainTexPath,
        );
        const filtered = filterAdditionalBibFiles(
          rawAdditionalFiles,
          reachableSources,
          mainTexPath,
        );
        const collisionError = formatBiberBasenameCollisionError(filtered.basenameCollisions);
        if (collisionError) {
          const compileMs = performance.now() - start;
          this.emitStatus('ready', 'TeX engine ready');
          return {
            success: false,
            pdf: null,
            log: collisionError,
            rewrittenLog: collisionError,
            rawSyncTexBytes: null,
            rawSyncTex: null,
            synctex: null,
            diagnostics: [
              {
                severity: 'error',
                message: collisionError,
                file: null,
                line: null,
                rawLine: collisionError,
              },
            ],
            compileMs,
            errorMessage: collisionError,
            isDraft: false,
            usedCachedAux: false,
            usedPrecompiledPreamble: false,
            failureKind: 'bib',
          };
        }
        additionalFiles = filtered.additionalFiles;
      }

      const compileAdditionalFiles = isDraft
        ? mergeCachedAuxFiles(additionalFiles, opts.cachedAuxFiles ?? [])
        : additionalFiles;
      const usedCachedAux = isDraft && compileAdditionalFiles.length > additionalFiles.length;

      const needWorkerHook = Boolean(opts.captureAux || opts.accelerate);
      let workerHookArmed = false;
      if (needWorkerHook && this.runner?.isInitialized()) {
        const worker =
          (this.runner as unknown as { worker?: Worker | null } | null)?.worker ?? null;
        if (worker) {
          let installTimedOut = false;
          try {
            const installRes = await this.ensureAuxCaptureInstalled(worker, gen, abortPromise);
            workerHookArmed = installRes.ok;
            installTimedOut = installRes.timedOut;
          } catch (installErr) {
            if (installErr instanceof CompileAbortedError && installErr.isCancellation) {
              throw installErr;
            }
            workerHookArmed = false;
          }

          if (installTimedOut && gen === this.runnerGeneration) {
            // Retire immediately so a late untagged `{ exception }` from the pending
            // `importScripts` on the timed-out worker cannot reject `tool.compile(...)`.
            this.terminateRunner();
            const reinitPromise = this.init();
            reinitPromise.catch(() => {});
            await Promise.race([reinitPromise, abortPromise]);

            gen = this.runnerGeneration;
            tool = opts.engine === 'xelatex' ? this.xelatex : this.pdflatex;
            if (!tool || !this.runner?.isInitialized()) {
              throw new Error('BusyTeX compiler is not initialized');
            }
            workerHookArmed = false;
            this.emitStatus(
              'compiling',
              isDraft
                ? `Updating preview with ${opts.engine}...`
                : `Compiling with ${opts.engine}...`,
            );
          }
        }
      }

      if (gen !== this.runnerGeneration) {
        return makeAbortResult('Compilation cancelled', performance.now() - start);
      }

      if (workerHookArmed && this.runner?.isInitialized()) {
        const activeWorker =
          (this.runner as unknown as { worker?: Worker | null } | null)?.worker ?? null;
        if (activeWorker) {
          const compilePlanPayload = {
            accelerate: Boolean(opts.accelerate),
            allowBuildFmt: Boolean(opts.accelerate && (isDraft || opts.captureAux || bibtex || biber)),
            expectedMainTexPath: mainTexPath,
            expectedDriver: opts.engine === 'xelatex' ? 'xetex_bibtex8_dvipdfmx' : 'pdftex_bibtex8',
          };
          try {
            activeWorker.postMessage({ difftexr_compile_plan: compilePlanPayload });
          } catch {
            // Ignore pre-compile plan delivery failures; BusyTeX still compiles normally.
          }
        }
      }

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => {
          const timeoutErr = new CompileAbortedError(
            `TeX compilation timed out after ${Math.round(timeoutMs / 1000)} s; worker reset`,
            false,
          );
          rewriteAc.abort(timeoutErr);
          if (gen === this.runnerGeneration) {
            this.terminateRunner();
          }
          reject(timeoutErr);
        }, timeoutMs);
      });
      timeoutPromise.catch(() => {});

      const compilePromise = tool.compile({
        input: texSource,
        mainTexPath,
        additionalFiles: compileAdditionalFiles,
        rerun: !isDraft,
        bibtex,
        biber,
        makeindex: false,
        shellEscape: false,
        verbose: 'silent',
      });
      compilePromise.catch(() => {});

      const rawResult = await Promise.race([compilePromise, timeoutPromise, abortPromise]);

      if (gen !== this.runnerGeneration) {
        return makeAbortResult('Compilation cancelled', performance.now() - start);
      }

      const pdfBytes = rawResult.pdf && rawResult.pdf.byteLength > 0 ? rawResult.pdf : null;
      const success = Boolean(rawResult.success && pdfBytes);
      const fmtArgPrefix = `--fmt ${PRECOMPILED_FMT_DIR}/`;
      const usedPrecompiledPreamble = Boolean(
        Array.isArray(rawResult.logs) &&
          rawResult.logs.some(
            (entry) => typeof entry.cmd === 'string' && entry.cmd.includes(fmtArgPrefix),
          ),
      );

      const compileMs = performance.now() - start;
      const rawLog = selectFinalTexLog(rawResult);
      const rawSyncTexBytes =
        success && rawResult.synctex && rawResult.synctex.byteLength > 0
          ? new Uint8Array(rawResult.synctex)
          : null;

      if (success && pdfBytes) {
        // PDF compilation succeeded; disarm the compile deadline and notify early consumers
        // before running log rewriting and MEMFS aux capture concurrently.
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        try {
          opts.onPdfReady?.({
            pdf: pdfBytes,
            rawSyncTexBytes,
            compileMs,
            log: rawLog,
            isDraft,
            usedCachedAux,
            usedPrecompiledPreamble,
          });
        } catch {
          // Ignore synchronous callback errors so log rewriting and aux capture complete cleanly.
        }
        if (gen !== this.runnerGeneration) {
          return makeAbortResult('Compilation cancelled', performance.now() - start);
        }
      }

      let rewrittenLog = rawLog;
      let auxFiles: CachedAuxFile[] | undefined;
      let auxTruncated = false;
      let retiredForAuxTimeout = false;

      const rewriteTask = (async () => {
        if (!(opts.lineMapText && opts.rewriteLog && rawLog)) {
          return;
        }
        if (success) {
          let rewriteTimer: ReturnType<typeof setTimeout> | null = null;
          let rewriteTimedOut = false;
          const rewriteTimeoutPromise = new Promise<string>((resolve) => {
            rewriteTimer = setTimeout(() => {
              rewriteTimedOut = true;
              rewriteAc.abort();
              resolve(rawLog);
            }, 5_000);
          });
          const rewritePromise = opts
            .rewriteLog(rawLog, opts.lineMapText, rewriteAc.signal)
            .catch((err) => {
              if (rewriteTimedOut) {
                return rawLog;
              }
              if (err instanceof CompileAbortedError && err.isCancellation) {
                throw err;
              }
              if (
                rewriteAc.signal.aborted &&
                rewriteAc.signal.reason instanceof CompileAbortedError &&
                rewriteAc.signal.reason.isCancellation
              ) {
                throw rewriteAc.signal.reason;
              }
              if (!retiredForAuxTimeout && gen !== this.runnerGeneration) {
                throw err instanceof CompileAbortedError
                  ? err
                  : new CompileAbortedError('Compilation cancelled', true);
              }
              return rawLog;
            });
          try {
            rewrittenLog = await Promise.race([
              rewritePromise,
              rewriteTimeoutPromise,
              abortPromise,
            ]);
          } finally {
            if (rewriteTimer !== null) {
              clearTimeout(rewriteTimer);
              rewriteTimer = null;
            }
          }
          return;
        }

        const rewritePromise = opts
          .rewriteLog(rawLog, opts.lineMapText, rewriteAc.signal)
          .catch((err) => {
            if (rewriteAc.signal.aborted || gen !== this.runnerGeneration) {
              throw err;
            }
            return rawLog;
          });
        rewrittenLog = await Promise.race([rewritePromise, timeoutPromise, abortPromise]);
      })();

      const auxTask = (async () => {
        if (!(success && opts.captureAux)) {
          return;
        }
        if (!workerHookArmed || !this.runner?.isInitialized()) {
          auxTruncated = true;
          return;
        }
        try {
          const captureRes = await this.captureBoundedAuxFiles(gen, mainTexPath, abortPromise);
          if (captureRes.timedOut) {
            retiredForAuxTimeout = true;
            auxFiles = undefined;
            auxTruncated = true;
            if (gen === this.runnerGeneration) {
              this.terminateRunner();
              this.emitStatus(
                'idle',
                'TeX engine reset after aux capture timeout (will reinitialize on next compile)',
              );
            }
          } else {
            auxFiles = captureRes.files;
            auxTruncated = captureRes.truncated;
          }
        } catch (auxErr) {
          if (auxErr instanceof CompileAbortedError && auxErr.isCancellation) {
            throw auxErr;
          }
          auxFiles = undefined;
          auxTruncated = true;
        }
      })();

      await Promise.all([rewriteTask, auxTask]);

      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }

      if (!retiredForAuxTimeout && gen !== this.runnerGeneration) {
        return makeAbortResult('Compilation cancelled', performance.now() - start);
      }

      const knownFiles = new Set<string>([
        mainTexPath.replace(/\\/g, '/').replace(/^\.\//, ''),
        ...additionalFiles.map((f) => f.path),
      ]);
      const diagContext: DiagnosticParseContext = {
        mainDir: dirnameOf(mainTexPath),
        knownFiles,
      };

      const texDiagnostics = parseTeXDiagnostics(rewrittenLog, diagContext);
      const bibDiagnostics = parseBibDiagnostics(rawResult.logs, success, diagContext);
      const diagnostics = [...texDiagnostics, ...bibDiagnostics];

      if (!retiredForAuxTimeout) {
        this.emitStatus('ready', 'TeX engine ready');
      }

      const firstError = diagnostics.find((d) => d.severity === 'error')?.message;
      const hasBibErr = bibDiagnostics.some((d) => d.severity === 'error');
      const hasTexErr = texDiagnostics.some((d) => d.severity === 'error') || /^!\s+/m.test(rawLog);
      const failureKind: CompileResult['failureKind'] = success
        ? undefined
        : hasBibErr
          ? 'bib'
          : hasTexErr
            ? 'tex'
            : 'worker';

      return {
        success,
        pdf: pdfBytes,
        log: rawLog,
        rewrittenLog,
        rawSyncTexBytes,
        diagnostics,
        compileMs,
        errorMessage: success
          ? undefined
          : firstError || `Compilation failed (exit code ${rawResult.exitCode})`,
        isDraft,
        usedCachedAux,
        usedPrecompiledPreamble,
        auxFiles,
        auxTruncated: opts.captureAux ? auxTruncated : false,
        failureKind,
      };
    } catch (err) {
      const compileMs = performance.now() - start;

      if (err instanceof CompileAbortedError && err.isCancellation) {
        return makeAbortResult(err.message, compileMs);
      }

      const msg = err instanceof Error ? err.message : String(err);
      const failureKind: CompileResult['failureKind'] =
        (err instanceof CompileAbortedError && !err.isCancellation) || /\btim(?:ed out|eout)\b/i.test(msg)
          ? 'timeout'
          : 'worker';

      // Any timeout or unexpected worker exception leaves the worker in an unknown state;
      // terminate and discard it so the next compilation recovers cleanly.
      this.terminateRunner();
      this.emitStatus('error', msg);

      return {
        success: false,
        pdf: null,
        log: msg,
        rewrittenLog: msg,
        rawSyncTexBytes: null,
        diagnostics: [
          {
            severity: 'error',
            message: msg,
            file: null,
            line: null,
            rawLine: msg,
          },
        ],
        compileMs,
        errorMessage: msg,
        usedPrecompiledPreamble: false,
        failureKind,
      };
    } finally {
      rewriteAc.abort();
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      this.activeAbort = null;
    }
  }

  dispose(): void {
    if (this.queued) {
      const pending = this.queued;
      this.queued = null;
      pending.resolve(makeAbortResult('Compiler disposed'));
    }
    const abortActive = this.activeAbort;
    this.activeAbort = null;
    this.terminateRunner();
    if (abortActive) {
      abortActive(new CompileAbortedError('Compiler disposed', true));
    }
  }
}
