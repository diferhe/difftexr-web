import { BusyTexRunner, PdfLatex, XeLatex, type CompileResult as BusyTexCompileResult } from 'texlyre-busytex';
import type { BusyTexStage, CompileResult, Diagnostic, EngineKind } from './types';

export interface CompileTexOptions {
  engine: EngineKind;
  lineMapText?: string;
  rewriteLog?: (raw: string, map: string) => Promise<string>;
}

interface PendingJob {
  texSource: string;
  opts: CompileTexOptions;
  resolve: (result: CompileResult) => void;
}

const SUPPORTED_ENGINES: EngineKind[] = ['pdflatex', 'xelatex'];

/**
 * Resolve the absolute URL to `<BASE_URL>/core/busytex` without a trailing slash,
 * so Web Workers and relative subpaths (`base: './'`) resolve assets reliably.
 */
function resolveBusyTexBaseUrl(): string {
  const base = import.meta.env.BASE_URL || './';
  const baseUrl = new URL(base, window.location.href);
  return new URL('core/busytex', baseUrl).href.replace(/\/+$/, '');
}

/**
 * Parse a (possibly rewritten) TeX log into structured error and warning diagnostics.
 */
export function parseTeXDiagnostics(log: string): Diagnostic[] {
  if (!log) return [];

  const lines = log.split(/\r?\n/);
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();

  const pushUnique = (diag: Diagnostic) => {
    const key = `${diag.severity}|${diag.line ?? ''}|${diag.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(diag);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 1. File-line-error style: `/work/new.tex:12: Undefined control sequence.`
    const fileLineMatch = /^(?:\/work\/new\.tex|\.?\/?diff\.tex|[^:\s()]+\.tex):(\d+)(?::\d+)?:\s*(.+)$/.exec(line);
    if (fileLineMatch) {
      const lineNum = Number.parseInt(fileLineMatch[1], 10);
      const message = fileLineMatch[2].trim();
      pushUnique({
        severity: 'error',
        message,
        line: Number.isFinite(lineNum) ? lineNum : null,
        rawLine: line,
      });
      continue;
    }

    // 2. Classic TeX error: `! Undefined control sequence.` followed by `l.12 ...`
    if (line.startsWith('! ')) {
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

        // Capture extra LaTeX Error continuation lines (e.g. `See the LaTeX manual...` is skipped)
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
        line: errLine,
        rawLine: rawSnippet,
      });
      continue;
    }

    // 3. LaTeX / Package / Class warnings
    const warnMatch = /^(LaTeX|Package\s+\S+|Class\s+\S+)\s+Warning:\s*(.+)$/.exec(line);
    if (warnMatch) {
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
        line: parsedLine !== null && Number.isFinite(parsedLine) ? parsedLine : null,
        rawLine: line,
      });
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
    // `texlive-recommended` and is the bundle containing `/tex/generic/ulem/ulem.sty` and
    // `/tex/latex/cancel/cancel.sty` alongside xcolor, amsmath, amssymb, booktabs, hyperref,
    // graphicx, T1 fontenc, and pdflatex/xelatex formats.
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

      const rawResult = await tool.compile({
        input: texSource,
        mainTexPath: 'diff.tex',
        rerun: true,
        bibtex: false,
        biber: false,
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

      const diagnostics = parseTeXDiagnostics(rewrittenLog);
      const pdfBytes = rawResult.pdf && rawResult.pdf.byteLength > 0 ? rawResult.pdf : null;
      const success = Boolean(rawResult.success && pdfBytes);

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
