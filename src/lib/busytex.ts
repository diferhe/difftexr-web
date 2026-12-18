import {
  BusyTexRunner,
  PdfLatex,
  XeLatex,
} from 'texlyre-busytex';
import { filterAdditionalBibFiles } from './bib-merge.ts';
import {
  CancellableBusyTexRunner,
  CompileAbortedError,
  resolveAuxCaptureScriptUrl,
  resolveBusyTexBaseUrl,
} from './busytex-runner.ts';
import {
  MAX_AUX_CACHE_FILES,
  MAX_AUX_CACHE_TOTAL_BYTES,
  extractCacheableAuxFiles,
  mergeCachedAuxFiles,
  type CachedAuxFile,
} from './live-preview.ts';
import {
  collectReachableTexSources,
  detectBibBackend,
  formatBiberBasenameCollisionError,
  normalizeAdditionalFiles,
} from './tex-bib-detect.ts';
import {
  parseBibDiagnostics,
  parseTeXDiagnostics,
  selectFinalTexLog,
  type DiagnosticParseContext,
} from './tex-diagnostics.ts';
import { dirnameOf } from './tex-scan.ts';
import type { BibBackend, BusyTexStage, CompileResult, EngineKind } from './types.ts';

export { decodeSyncTexPayload } from './synctex.ts';
export { stripTexComments } from './tex-scan.ts';
export {
  collectReachableTexSources,
  detectBibBackend,
  formatBiberBasenameCollisionError,
} from './tex-bib-detect.ts';
export { parseTeXDiagnostics } from './tex-diagnostics.ts';
export type { DiagnosticParseContext } from './tex-diagnostics.ts';

export const PRECOMPILED_FMT_DIR = '/tmp/difftexr_fmt';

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

const SUPPORTED_ENGINES: EngineKind[] = ['pdflatex', 'xelatex'];
const DEFAULT_COMPILE_TIMEOUT_MS = 90_000;
const AUX_CAPTURE_TIMEOUT_MS = 2_500;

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

/**
 * Queued, cancellable BusyTeX compiler managing Web Worker lifecycle, bibliography
 * backend selection, log rewriting, and bounded MEMFS auxiliary file capture.
 */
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

  private emitCompilingStatus(engine: EngineKind, isDraft: boolean): void {
    this.emitStatus(
      'compiling',
      isDraft ? `Updating preview with ${engine}...` : `Compiling with ${engine}...`,
    );
  }

  private getActiveWorker(): Worker | null {
    return (this.runner as unknown as { worker?: Worker | null } | null)?.worker ?? null;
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

  private async awaitWorkerResponse<T>(
    worker: Worker,
    abortPromise: Promise<never>,
    onTimeout: () => T,
    onPostError: () => T,
    handleMessage: (data: Record<string, unknown>, settle: (res: T) => void) => void,
    sendRequest: () => void,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onMessage: ((ev: MessageEvent<Record<string, unknown>>) => void) | null = null;

    const responsePromise = new Promise<T>((resolve) => {
      let settled = false;

      const settle = (res: T) => {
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
        handleMessage(data, settle);
      };

      timer = setTimeout(() => settle(onTimeout()), this.auxCaptureTimeoutMs);
      worker.onmessage = onMessage;
      try {
        sendRequest();
      } catch {
        settle(onPostError());
      }
    });

    try {
      return await Promise.race([responsePromise, abortPromise]);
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
    const res = await this.awaitWorkerResponse<{ ok: boolean; timedOut: boolean }>(
      worker,
      abortPromise,
      () => ({ ok: false, timedOut: true }),
      () => ({ ok: false, timedOut: false }),
      (data, settle) => {
        if (data.shell_handler_script_loaded === scriptUrl) {
          settle({ ok: true, timedOut: false });
        } else if (data.exception !== undefined) {
          settle({ ok: false, timedOut: false });
        }
      },
      () => worker.postMessage({ load_shell_handler_script: scriptUrl }),
    );
    if (res.ok && gen === this.runnerGeneration) {
      this.auxCaptureInstalledGen = gen;
      return { ok: true, timedOut: false };
    }
    return res;
  }

  private async captureBoundedAuxFiles(
    gen: number,
    mainTexPath: string,
    abortPromise: Promise<never>,
  ): Promise<{ files?: CachedAuxFile[]; truncated: boolean; timedOut: boolean }> {
    const worker = this.getActiveWorker();
    if (!worker || gen !== this.runnerGeneration) {
      return { truncated: true, timedOut: false };
    }

    const installRes = await this.ensureAuxCaptureInstalled(worker, gen, abortPromise);
    if (!installRes.ok || gen !== this.runnerGeneration) {
      return { truncated: true, timedOut: installRes.timedOut };
    }

    const requestId = ++this.auxCaptureRequestSeq;
    const readRes = await this.awaitWorkerResponse<{
      files?: Array<{ path: string; bytes: Uint8Array }>;
      truncated: boolean;
      timedOut: boolean;
    }>(
      worker,
      abortPromise,
      () => ({ truncated: true, timedOut: true }),
      () => ({ truncated: true, timedOut: false }),
      (data, settle) => {
        if (data.requestId !== requestId) return;
        if (Array.isArray(data.difftexr_aux_files)) {
          settle({
            files: data.difftexr_aux_files as Array<{ path: string; bytes: Uint8Array }>,
            truncated: Boolean(data.truncated),
            timedOut: false,
          });
        } else if (data.difftexr_aux_error !== undefined || data.exception !== undefined) {
          settle({ truncated: true, timedOut: false });
        }
      },
      () =>
        worker.postMessage({
          difftexr_read_aux_files: {
            requestId,
            maxFiles: MAX_AUX_CACHE_FILES,
            maxTotalBytes: MAX_AUX_CACHE_TOTAL_BYTES,
            mainTexPath,
          },
        }),
    );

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
      this.emitCompilingStatus(opts.engine, isDraft);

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
        const worker = this.getActiveWorker();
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
            this.emitCompilingStatus(opts.engine, isDraft);
          }
        }
      }

      if (gen !== this.runnerGeneration) {
        return makeAbortResult('Compilation cancelled', performance.now() - start);
      }

      if (workerHookArmed && this.runner?.isInitialized()) {
        const activeWorker = this.getActiveWorker();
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
