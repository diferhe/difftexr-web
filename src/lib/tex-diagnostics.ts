import type { CompileResult as BusyTexCompileResult, LogEntry } from 'texlyre-busytex';
import type { Diagnostic } from './types.ts';

export interface DiagnosticParseContext {
  mainDir?: string;
  knownFiles?: ReadonlySet<string>;
}

interface ParenFrame {
  isFile: boolean;
  projectFile: string | null;
}

const BUSYTEX_PROJECT_ROOT = '/home/web_user/project_dir/';
const FOOTER_REGEX = /^% difftexr log 1 [0-9a-fA-F]+\s*$/;
const INLINE_FOOTER_REGEX = /% difftexr log 1 [0-9a-fA-F]+\s*$/;
const FILE_EXT_REGEX =
  /\.(?:tex|ltx|bib|bst|sty|cls|clo|def|cfg|fd|aux|bbl|out|toc|lof|lot|nav|snm|idx|ind|png|jpe?g|pdf)$/i;

function createUniqueDiagnosticAdder(diagnostics: Diagnostic[]): (diag: Diagnostic) => void {
  const seen = new Set<string>();
  return (diag: Diagnostic) => {
    const key = `${diag.severity}|${diag.file ?? ''}|${diag.line ?? ''}|${diag.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(diag);
  };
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
  const pushUnique = createUniqueDiagnosticAdder(diagnostics);
  const fileStack: ParenFrame[] = [];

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

/**
 * Parse BibTeX and Biber log entries emitted by BusyTeX into structured diagnostics.
 */
export function parseBibDiagnostics(
  logs: LogEntry[] | undefined,
  compileSucceeded: boolean,
  context?: DiagnosticParseContext,
): Diagnostic[] {
  if (!Array.isArray(logs) || logs.length === 0) return [];

  const diagnostics: Diagnostic[] = [];
  const pushUnique = createUniqueDiagnosticAdder(diagnostics);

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

/**
 * Select the final TeX engine `.log` text from a BusyTeX compilation result,
 * falling back to auxiliary tool logs or stdout when no primary engine log is present.
 */
export function selectFinalTexLog(result: BusyTexCompileResult): string {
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
