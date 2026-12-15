import {
  BusyTexRunner,
  PdfLatex,
  XeLatex,
  type CompileResult as BusyTexCompileResult,
  type LogEntry,
} from 'texlyre-busytex';
import type { BusyTexStage, CompileResult, Diagnostic, EngineKind } from './types';

export interface CompileTexOptions {
  engine: EngineKind;
  mainTexPath?: string;
  additionalFiles?: Array<{ path: string; content: string | Uint8Array }>;
  lineMapText?: string;
  rewriteLog?: (raw: string, map: string) => Promise<string>;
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
const FOOTER_REGEX = /^% difftexr log 1 [0-9a-fA-F]+\s*$/;
const INLINE_FOOTER_REGEX = /% difftexr log 1 [0-9a-fA-F]+\s*$/;
const FILE_EXT_REGEX =
  /\.(?:tex|ltx|bib|bst|sty|cls|clo|def|cfg|fd|aux|bbl|out|toc|lof|lot|nav|snm|idx|ind|png|jpe?g|pdf)$/i;

/**
 * Resolve the absolute URL to `<BASE_URL>/core/busytex` without a trailing slash,
 * so Web Workers and relative subpaths (`base: './'`) resolve assets reliably.
 */
function resolveBusyTexBaseUrl(): string {
  const base = import.meta.env.BASE_URL || './';
  const baseUrl = new URL(base, window.location.href);
  return new URL('core/busytex', baseUrl).href.replace(/\/+$/, '');
}

function normalizeRelativeLogFile(raw: string): string | null {
  const trimmed = raw.trim().replace(/^"+|"+$/g, '').replace(/\\/g, '/');
  if (!trimmed) return null;

  if (trimmed.startsWith('/work/')) {
    const rel = trimmed.slice('/work/'.length).replace(/^\/+/, '');
    return rel || null;
  }

  if (
    trimmed.startsWith('/texlive/') ||
    trimmed.startsWith('/texmf/') ||
    trimmed.startsWith('/home/') ||
    trimmed.startsWith('/tmp/') ||
    trimmed.startsWith('/')
  ) {
    return null;
  }

  const withoutDotSlash = trimmed.replace(/^\.\//, '');
  return withoutDotSlash || null;
}

function scanFileOpenMarkers(line: string, stack: ParenFrame[]): void {
  // Scan TeX `(file ...)` open/close markers while avoiding false positives on ordinary text parens.
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '(') {
      // Extract the token right after `(`
      let rest = line.slice(i + 1);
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
        token.startsWith('/texlive/') ||
        token.startsWith('/texmf/') ||
        token.startsWith('/home/') ||
        token.startsWith('./') ||
        token.startsWith('../') ||
        FILE_EXT_REGEX.test(token);

      if (looksLikeFile) {
        stack.push({
          isFile: true,
          projectFile: normalizeRelativeLogFile(token),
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
export function parseTeXDiagnostics(log: string): Diagnostic[] {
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

    // 1. File-line-error style: `/work/sections/results.tex:12: Undefined control sequence.`
    const fileLineMatch =
      /^(\/work\/[^:\s()]+|\.?\/?[^:\s()]+\.(?:tex|ltx|bib|sty|cls)):(\d+)(?::\d+)?:\s*(.+)$/.exec(
        line,
      );
    if (fileLineMatch) {
      const file = normalizeRelativeLogFile(fileLineMatch[1]) ?? currentProjectFile(fileStack);
      const lineNum = Number.parseInt(fileLineMatch[2], 10);
      const message = fileLineMatch[3].trim();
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
          const context = lMatch[2].trim();
          if (context) {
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

    // 3. LaTeX / Package / Class warnings
    const warnMatch = /^(LaTeX|Package\s+\S+|Class\s+\S+)\s+Warning:\s*(.+)$/.exec(line);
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
      scanFileOpenMarkers(line, fileStack);
    }
  }

  return diagnostics;
}

function parseBibDiagnostics(logs: LogEntry[] | undefined, compileSucceeded: boolean): Diagnostic[] {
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
          currentBibFile = normalizeRelativeLogFile(dbMatch[1]);
          continue;
        }

        if (line.startsWith('Warning--')) {
          const msg = `BibTeX Warning: ${line.slice('Warning--'.length).trim()}`;
          let bibFile = currentBibFile;
          let bibLine: number | null = null;
          const next = lines[i + 1]?.trim() ?? '';
          const locMatch = /--line (\d+) of file (\S+)/.exec(next);
          if (locMatch) {
            bibLine = Number.parseInt(locMatch[1], 10);
            bibFile = normalizeRelativeLogFile(locMatch[2]) ?? bibFile;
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

        const inlineLoc = /^(.+?)---line (\d+) of file (\S+)/.exec(line);
        if (inlineLoc) {
          const bibLine = Number.parseInt(inlineLoc[2], 10);
          const bibFile = normalizeRelativeLogFile(inlineLoc[3]) ?? currentBibFile;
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
  const normalizedMain = mainTexPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const deduped = new Map<string, { path: string; content: string | Uint8Array }>();

  for (const file of additionalFiles) {
    const cleanPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!cleanPath || cleanPath === normalizedMain) continue;
    deduped.set(cleanPath, {
      path: cleanPath,
      // Clone binary arrays so posting to the BusyTeX worker never neuters caller buffers.
      content: file.content instanceof Uint8Array ? new Uint8Array(file.content) : file.content,
    });
  }

  return Array.from(deduped.values());
}

export class TexCompiler {
  private runner: BusyTexRunner | null = null;
  private pdflatex: PdfLatex | null = null;
  private xelatex: XeLatex | null = null;
  private initPromise: Promise<void> | null = null;
  private statusCallback: ((stage: BusyTexStage, detail: string) => void) | null = null;

  private running = false;
  private queued: PendingJob | null = null;

  supportedEngines(): EngineKind[] {
    return [...SUPPORTED_ENGINES];
  }

  private emitStatus(stage: BusyTexStage, detail: string): void {
    this.statusCallback?.(stage, detail);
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

    const basePath = resolveBusyTexBaseUrl();
    // Empirically verified: `texlive-extra.js` is a full superset of `texlive-basic` and
    // `texlive-recommended` and includes ulem, cancel, xcolor, amsmath, amssymb, booktabs,
    // hyperref, graphicx, natbib, plainnat.bst, T1 fontenc, and pdflatex/xelatex formats.
    const preloadPackages = [`${basePath}/texlive-extra.js`];

    const runner = new BusyTexRunner({
      busytexBasePath: basePath,
      engineMode: 'combined',
      preloadDataPackages: preloadPackages,
      catalogDataPackages: [],
      verbose: false,
      onDownloadProgress: (progress) => {
        if (progress.percent < 100) {
          this.emitStatus('loading', `Downloading TeX Live assets (${progress.percent}%)...`);
        } else {
          this.emitStatus('loading', 'Initializing TeX Live filesystem...');
        }
      },
    });

    this.runner = runner;
    this.pdflatex = new PdfLatex(runner, false);
    this.xelatex = new XeLatex(runner, false);

    this.initPromise = runner
      .initialize(true)
      .then(() => {
        this.emitStatus('ready', 'TeX engine ready');
      })
      .catch((err: unknown) => {
        this.initPromise = null;
        this.runner = null;
        this.pdflatex = null;
        this.xelatex = null;
        const msg = err instanceof Error ? err.message : String(err);
        this.emitStatus('error', msg);
        throw err;
      });

    return this.initPromise;
  }

  compile(texSource: string, opts: CompileTexOptions): Promise<CompileResult> {
    return new Promise<CompileResult>((resolve) => {
      if (this.queued) {
        this.queued.resolve({
          success: false,
          pdf: null,
          log: '',
          rewrittenLog: '',
          diagnostics: [],
          compileMs: 0,
          errorMessage: 'Superseded by a newer compilation request',
        });
      }
      this.queued = { texSource, opts, resolve };
      void this.drainQueue();
    });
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

    try {
      await this.init();
      const tool = opts.engine === 'xelatex' ? this.xelatex : this.pdflatex;
      if (!tool) {
        throw new Error('BusyTeX compiler is not initialized');
      }

      this.emitStatus('compiling', `Compiling with ${opts.engine}...`);

      const mainTexPath = opts.mainTexPath || 'diff.tex';
      const additionalFiles = normalizeAdditionalFiles(mainTexPath, opts.additionalFiles);

      const rawResult = await tool.compile({
        input: texSource,
        mainTexPath,
        additionalFiles,
        rerun: true,
        bibtex: undefined,
        biber: undefined,
        makeindex: false,
        shellEscape: false,
        verbose: 'silent',
      });

      const compileMs = performance.now() - start;
      const rawLog = selectFinalTexLog(rawResult);

      let rewrittenLog = rawLog;
      if (opts.lineMapText && opts.rewriteLog && rawLog) {
        try {
          rewrittenLog = await opts.rewriteLog(rawLog, opts.lineMapText);
        } catch {
          rewrittenLog = rawLog;
        }
      }

      const pdfBytes = rawResult.pdf && rawResult.pdf.byteLength > 0 ? rawResult.pdf : null;
      const success = Boolean(rawResult.success && pdfBytes);

      const texDiagnostics = parseTeXDiagnostics(rewrittenLog);
      const bibDiagnostics = parseBibDiagnostics(rawResult.logs, success);
      const diagnostics = [...texDiagnostics, ...bibDiagnostics];

      this.emitStatus('ready', 'TeX engine ready');

      const firstError = diagnostics.find((d) => d.severity === 'error')?.message;

      return {
        success,
        pdf: pdfBytes,
        log: rawLog,
        rewrittenLog,
        diagnostics,
        compileMs,
        errorMessage: success
          ? undefined
          : firstError || `Compilation failed (exit code ${rawResult.exitCode})`,
      };
    } catch (err) {
      const compileMs = performance.now() - start;
      const msg = err instanceof Error ? err.message : String(err);
      if (this.runner?.isInitialized()) {
        this.emitStatus('ready', 'TeX engine ready');
      } else {
        this.emitStatus('error', msg);
      }
      return {
        success: false,
        pdf: null,
        log: msg,
        rewrittenLog: msg,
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
      };
    }
  }

  dispose(): void {
    if (this.queued) {
      this.queued.resolve({
        success: false,
        pdf: null,
        log: '',
        rewrittenLog: '',
        diagnostics: [],
        compileMs: 0,
        errorMessage: 'Compiler disposed',
      });
      this.queued = null;
    }
    this.runner?.terminate();
    this.runner = null;
    this.pdflatex = null;
    this.xelatex = null;
    this.initPromise = null;
  }
}
