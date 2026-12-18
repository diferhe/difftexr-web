import { TexCompiler, type EarlyPdfPayload } from './busytex.ts';
import { DiffClient } from './difftexr-client.ts';
import {
  LIVE_FINALIZE_IDLE_MS, classifyLiveCompileError, computeBibFingerprint, logIndicatesAuxError,
  logIndicatesRerunOrUnresolved, mergeUpdatedAuxCache, shouldPublishIntermediateLivePdf, type CachedAuxFile,
} from './live-preview.ts';
import {
  buildCompilationAdditionalFiles, chooseOutputName, cloneProjectTree, collectTexSourcesForBib,
  type DiffProjectSnapshot,
} from './project-ops.ts';
import type { SyncTexIndex } from './synctex.ts';
import type {
  BibBackend, BusyTexStage, CompileResult, Diagnostic, DiffOptions, DiffResult, EngineKind, ProjectTree,
} from './types.ts';

export type CompileOrigin = 'manual' | 'auto' | 'live-draft' | 'live-finalize';
export type PostDiffCompilePolicy =
  | { kind: 'none' }
  | { kind: 'auto-immediate' }
  | { kind: 'auto-debounced'; delayMs: number }
  | { kind: 'live-draft'; delayMs: number };

export interface PublishedPdfEvent {
  pdf: Uint8Array;
  mainTexPath: string;
  lineMapText: string;
  mainDir: string;
  targetRevision: number;
  pdfCompileId: number;
  startSyncTex: boolean;
  rawSyncTexBytes?: Uint8Array | null;
}

export interface StartSyncTexEvent {
  rawSyncTexBytes: Uint8Array | null | undefined;
  pdf: Uint8Array;
  lineMapText: string;
  mainDir: string;
  targetRevision: number;
  pdfCompileId: number;
}

export interface CompileSessionDeps {
  getOldProject: () => ProjectTree;
  getNewProject: () => ProjectTree;
  getOptions: () => DiffOptions;
  getSourceRevision: () => number;
  onBeforeCompile?: () => void;
  onPdfPublished?: (event: PublishedPdfEvent) => void;
  onStartSyncTex?: (event: StartSyncTexEvent) => void;
  onOutputsCleared?: () => void;
  onCompileCancelled?: () => void;
  onCancelPendingCursorFollow?: () => void;
  onOpenDiagnostics?: () => void;
}

interface AuxCacheEntry {
  scopeKey: string;
  files: CachedAuxFile[];
  bibFingerprint: string;
  truncated: boolean;
}

interface InFlightCompileMeta {
  revision: number;
  engine: EngineKind;
  bibBackend: BibBackend;
  isDraft: boolean;
  origin: CompileOrigin;
  auxGen: number;
}

/**
 * Create the Svelte 5 runes controller managing diff execution, BusyTeX lifecycle,
 * aux caching, and live/auto compilation scheduling.
 */
export function createCompileSession(deps: CompileSessionDeps) {
  let diffRevision = $state(0);
  let pdfRevision = $state(0);
  let pdfEngine = $state<EngineKind>('pdflatex');
  let pdfBibBackend = $state<BibBackend>('auto');
  let wasmVersion = $state<string | null>(null);
  let isDiffing = $state(false);
  let diffResult = $state<DiffResult | null>(null);
  let diffProjectSnapshot = $state<DiffProjectSnapshot | null>(null);
  let diffMs = $state<number | null>(null);
  let diffError = $state<string | null>(null);
  let diffErrorRevision = $state(0);
  let busyTexStage = $state<BusyTexStage>('idle');
  let busyTexDetail = $state('Starting BusyTeX worker…');
  let texReady = $state(false);
  let isCompiling = $state(false);
  let engine = $state<EngineKind>('pdflatex');
  let supportedEngines = $state<EngineKind[]>(['pdflatex']);
  let bibBackend = $state<BibBackend>('auto');
  let autoCompile = $state(true);
  let livePreview = $state(false);
  let isDraftPdf = $state(false);
  let usedPrecompiledPreamble = $state(false);
  let isTransientLiveError = $state(false);
  let liveErrorLabel = $state('⚠ Preview error');
  let latestPdfBytes = $state<Uint8Array | null>(null);
  let compileMs = $state<number | null>(null);
  let compileError = $state<string | null>(null);
  let rawLog = $state('');
  let rewrittenLog = $state('');
  let diagnostics = $state<Diagnostic[]>([]);
  let pdfCompileId = $state(0);
  let pdfLoadedCompileId = $state(0);

  const isPdfStale = $derived(Boolean(
    latestPdfBytes &&
      (pdfRevision !== deps.getSourceRevision() || pdfEngine !== engine || pdfBibBackend !== bibBackend),
  ));
  const hasFreshDiff = $derived(Boolean(
    diffResult && diffProjectSnapshot && !diffError && diffRevision === deps.getSourceRevision(),
  ));
  const activeOutputName = $derived.by(() => {
    if (diffProjectSnapshot?.outputName) return diffProjectSnapshot.outputName;
    try { return chooseOutputName(deps.getNewProject()).outputName; } catch { return 'diff.tex'; }
  });

  const diffClient = new DiffClient();
  const texCompiler = new TexCompiler();

  let diffSeq = 0;
  let compileSeq = 0;
  let projectGeneration = 0;
  let auxGeneration = 0;
  let cancelEpoch = 0;
  let autoEpoch = 0;
  let initInFlight = false;
  let unmounted = false;
  let pendingCompileAfterInit: { origin: CompileOrigin; cancelEpoch: number; autoEpoch: number } | null = null;
  let inFlightCompileMeta: InFlightCompileMeta | null = null;
  let activeDiffEntry: { seq: number; revision: number; promise: Promise<boolean> } | null = null;
  let auxCache: AuxCacheEntry | null = null;
  let lastFullBibFingerprint: string | null = null;
  let pendingFinalizeScopeKey: string | null = null;
  let diffTimer: ReturnType<typeof setTimeout> | undefined;
  let compileTimer: ReturnType<typeof setTimeout> | undefined;
  let finalizeTimer: ReturnType<typeof setTimeout> | undefined;

  const clearDiffTimer = () => { if (diffTimer !== undefined) { clearTimeout(diffTimer); diffTimer = undefined; } };
  const clearCompileTimer = () => { if (compileTimer !== undefined) { clearTimeout(compileTimer); compileTimer = undefined; } };
  const clearFinalizeTimer = () => { if (finalizeTimer !== undefined) { clearTimeout(finalizeTimer); finalizeTimer = undefined; } };

  function invalidateAuxCache(): void {
    auxGeneration += 1;
    auxCache = null;
    lastFullBibFingerprint = null;
    pendingFinalizeScopeKey = null;
  }

  function bumpProjectGeneration(): void {
    projectGeneration += 1;
  }

  function clearCompilationOutputs(): void {
    clearCompileTimer();
    clearFinalizeTimer();
    cancelEpoch += 1;
    autoEpoch += 1;
    pendingCompileAfterInit = null;
    bumpProjectGeneration();
    invalidateAuxCache();
    isDraftPdf = false;
    usedPrecompiledPreamble = false;
    isTransientLiveError = false;
    liveErrorLabel = '⚠ Preview error';
    compileSeq += 1;
    inFlightCompileMeta = null;
    isCompiling = false;
    latestPdfBytes = null;
    pdfRevision = 0;
    pdfCompileId = 0;
    pdfLoadedCompileId = 0;
    compileMs = null;
    compileError = null;
    diagnostics = [];
    rawLog = '';
    rewrittenLog = '';
    deps.onOutputsCleared?.();
  }

  function runDiffNow(compilePolicy: PostDiffCompilePolicy, expectedAutoEpoch = autoEpoch): Promise<boolean> {
    clearDiffTimer();
    const targetRevision = deps.getSourceRevision();
    const startAutoEpoch = expectedAutoEpoch;
    const mySeq = ++diffSeq;
    isDiffing = true;

    const oldSnap = cloneProjectTree(deps.getOldProject());
    const newSnap = cloneProjectTree(deps.getNewProject());
    const baseOptions = deps.getOptions();

    const promise = (async (): Promise<boolean> => {
      try {
        const { mainDir, outputName } = chooseOutputName(newSnap);
        const optsSnap: DiffOptions = { ...baseOptions, textCommands: [...baseOptions.textCommands], outputName };
        const res = await diffClient.diffProject(oldSnap, newSnap, optsSnap);
        if (unmounted || mySeq !== diffSeq || targetRevision !== deps.getSourceRevision()) return false;

        diffResult = res;
        diffRevision = targetRevision;
        diffProjectSnapshot = { revision: targetRevision, result: res, oldSnap, newSnap, mainDir, outputName };
        diffMs = res.diffMs;
        diffError = null;
        diffErrorRevision = 0;
        isDiffing = false;

        const fullRunning = Boolean(
          isCompiling && inFlightCompileMeta && !inFlightCompileMeta.isDraft &&
          inFlightCompileMeta.revision === targetRevision && inFlightCompileMeta.engine === engine &&
          inFlightCompileMeta.bibBackend === bibBackend && inFlightCompileMeta.auxGen === auxGeneration,
        );
        if (startAutoEpoch === autoEpoch && autoCompile && !fullRunning) {
          const origin = livePreview ? 'live-draft' : 'auto';
          if (compilePolicy.kind === 'live-draft' || compilePolicy.kind === 'auto-debounced') {
            scheduleAutoCompile(compilePolicy.delayMs, origin);
          } else if (compilePolicy.kind === 'auto-immediate') {
            scheduleAutoCompile(0, origin);
          }
        }
        return true;
      } catch (err) {
        if (unmounted || mySeq !== diffSeq || targetRevision !== deps.getSourceRevision()) return false;
        diffError = err instanceof Error ? err.message : String(err);
        diffErrorRevision = targetRevision;
        diffResult = null;
        diffProjectSnapshot = null;
        isDiffing = false;
        clearCompileTimer();
        return false;
      } finally {
        if (activeDiffEntry?.seq === mySeq) activeDiffEntry = null;
      }
    })();

    activeDiffEntry = { seq: mySeq, revision: targetRevision, promise };
    return promise;
  }

  function scheduleDiff(delayMs: number, compilePolicy: PostDiffCompilePolicy): void {
    clearDiffTimer();
    const scheduledAutoEpoch = autoEpoch;
    if (delayMs <= 0) {
      void runDiffNow(compilePolicy, scheduledAutoEpoch);
      return;
    }
    diffTimer = setTimeout(() => {
      diffTimer = undefined;
      void runDiffNow(scheduledAutoEpoch === autoEpoch ? compilePolicy : { kind: 'none' }, scheduledAutoEpoch);
    }, delayMs);
  }

  function scheduleAutoCompile(delayMs: number, origin: 'auto' | 'live-draft' | 'live-finalize' = 'auto'): void {
    clearCompileTimer();
    if (origin !== 'live-finalize') clearFinalizeTimer();
    if (!autoCompile) return;
    if (delayMs <= 0) {
      void runCompileNow(origin);
      return;
    }
    compileTimer = setTimeout(() => {
      compileTimer = undefined;
      if (autoCompile) void runCompileNow(origin);
    }, delayMs);
  }

  function scheduleFinalizeCompile(delayMs: number): void {
    clearFinalizeTimer();
    if (!autoCompile || !livePreview) return;
    finalizeTimer = setTimeout(() => {
      finalizeTimer = undefined;
      if (!unmounted && autoCompile && livePreview) void runCompileNow('live-finalize');
    }, delayMs);
  }

  async function ensureDiffForCompile(
    origin: CompileOrigin,
    startAutoEpoch: number,
    isRequestInvalidated: () => boolean,
  ): Promise<boolean> {
    let syncAttempts = 0;
    while ((diffRevision !== deps.getSourceRevision() || !diffProjectSnapshot) && syncAttempts < 8) {
      syncAttempts += 1;
      if (unmounted || isRequestInvalidated()) return false;
      if (origin !== 'manual' && !autoCompile) return false;
      if (diffError && diffErrorRevision === deps.getSourceRevision()) return false;

      const ok =
        diffTimer === undefined && activeDiffEntry?.revision === deps.getSourceRevision()
          ? await activeDiffEntry.promise
          : await runDiffNow({ kind: 'none' }, startAutoEpoch);
      if (!ok && diffError && diffErrorRevision === deps.getSourceRevision()) return false;
      if (unmounted || isRequestInvalidated()) return false;
    }
    if (unmounted || isRequestInvalidated()) return false;
    if (origin !== 'manual' && !autoCompile) return false;
    return Boolean(
      diffProjectSnapshot &&
        !(diffError && diffErrorRevision === deps.getSourceRevision()) &&
        diffProjectSnapshot.revision === deps.getSourceRevision(),
    );
  }

  function recordCompileFailure(
    errorMessage: string,
    diagnosticsList: Diagnostic[],
    logText: string,
    nextCompileMs: number | null,
    effectiveOrigin: CompileOrigin,
    fromException = false,
    failureKind?: CompileResult['failureKind'],
  ): void {
    compileError = errorMessage;
    const transient = Boolean(
      (effectiveOrigin === 'live-draft' || effectiveOrigin === 'live-finalize') &&
        livePreview && latestPdfBytes !== null,
    );
    if (latestPdfBytes === null) {
      compileMs = nextCompileMs;
      isDraftPdf = false;
      usedPrecompiledPreamble = false;
    }
    liveErrorLabel = classifyLiveCompileError({
      errorMessage, diagnostics: diagnosticsList, rawLog: logText, origin: effectiveOrigin, fromException, failureKind,
    });
    isTransientLiveError = transient;
    if (!transient) deps.onOpenDiagnostics?.();
  }

  function applyAuxAndFinalizeState(
    res: CompileResult,
    sameCacheScope: boolean,
    scopeKey: string,
    mainTexPath: string,
    bibFp: string,
    draftInputAux: CachedAuxFile[],
    draftUsedPartialAux: boolean,
  ): boolean {
    let auxChanged = false;
    let latestTruncated = Boolean(res.auxTruncated || (res.isDraft && draftUsedPartialAux));
    if (res.auxFiles && sameCacheScope) {
      const prevFiles = auxCache && auxCache.scopeKey === scopeKey ? auxCache.files : [];
      const merged = mergeUpdatedAuxCache(prevFiles, res.auxFiles, Boolean(res.isDraft), undefined, undefined, mainTexPath);
      const draftCompare = res.isDraft
        ? mergeUpdatedAuxCache(draftInputAux, res.auxFiles, true, undefined, undefined, mainTexPath)
        : merged;
      auxChanged = draftCompare.auxChanged;
      latestTruncated = Boolean(latestTruncated || merged.truncated || draftCompare.truncated);
      auxCache = {
        scopeKey,
        files: merged.nextCache,
        bibFingerprint: bibFp,
        truncated: Boolean(res.auxTruncated || merged.truncated || (res.isDraft && draftUsedPartialAux)),
      };
    } else if (!res.isDraft && sameCacheScope && !res.auxFiles) {
      auxCache = null;
    } else if (sameCacheScope && res.auxTruncated && auxCache && auxCache.scopeKey === scopeKey) {
      auxCache = { ...auxCache, truncated: true };
    }

    const bibChangedSinceFull = lastFullBibFingerprint === null || lastFullBibFingerprint !== bibFp;
    const needsFinalize = Boolean(
      res.isDraft &&
        (pendingFinalizeScopeKey === scopeKey || !res.auxFiles || latestTruncated ||
          logIndicatesRerunOrUnresolved(res.log) || auxChanged || bibChangedSinceFull),
    );
    if (sameCacheScope) {
      if (res.isDraft) {
        if (needsFinalize) pendingFinalizeScopeKey = scopeKey;
      } else {
        pendingFinalizeScopeKey = null;
        lastFullBibFingerprint = bibFp;
      }
    }
    return needsFinalize;
  }

  async function runCompileNow(origin: CompileOrigin = 'manual'): Promise<void> {
    clearCompileTimer();
    clearFinalizeTimer();
    const startCancelEpoch = cancelEpoch;
    const startAutoEpoch = autoEpoch;
    const isRequestInvalidated = () =>
      startCancelEpoch !== cancelEpoch || (origin !== 'manual' && startAutoEpoch !== autoEpoch);
    if (origin !== 'manual' && !autoCompile) return;
    if (!(await ensureDiffForCompile(origin, startAutoEpoch, isRequestInvalidated)) || !diffProjectSnapshot) return;

    const effectiveOrigin: CompileOrigin = origin === 'live-draft' && !livePreview ? 'auto' : origin;
    if (!texReady) {
      const keepManual =
        pendingCompileAfterInit?.origin === 'manual' && pendingCompileAfterInit.cancelEpoch === cancelEpoch;
      pendingCompileAfterInit =
        effectiveOrigin === 'manual'
          ? { origin: 'manual', cancelEpoch, autoEpoch }
          : keepManual ? pendingCompileAfterInit : { origin: effectiveOrigin, cancelEpoch, autoEpoch };
      if (!initInFlight) void initBusyTex();
      return;
    }

    const snap = diffProjectSnapshot;
    const targetRevision = snap.revision;
    const startProjectGen = projectGeneration;
    const startAuxGen = auxGeneration;
    const activeEngine = engine;
    const activeBibBackend = bibBackend;
    const mainTexPath = snap.mainDir ? `${snap.mainDir}/${snap.outputName}` : snap.outputName;
    const scopeKey = `${startProjectGen}:${startAuxGen}:${activeEngine}:${activeBibBackend}:${mainTexPath}`;
    const hasWarmAux = Boolean(auxCache && auxCache.scopeKey === scopeKey && auxCache.files.length > 0);
    const useDraft = effectiveOrigin === 'live-draft' && livePreview && hasWarmAux;
    const draftInputAux = useDraft && auxCache ? auxCache.files : [];
    const draftUsedPartialAux = Boolean(useDraft && auxCache?.truncated);
    if (
      effectiveOrigin !== 'manual' && isCompiling &&
      inFlightCompileMeta?.revision === targetRevision && inFlightCompileMeta.engine === activeEngine &&
      inFlightCompileMeta.bibBackend === activeBibBackend && inFlightCompileMeta.auxGen === startAuxGen &&
      (!inFlightCompileMeta.isDraft || useDraft)
    ) {
      return;
    }

    const { additionalFiles, effectiveBibBackend } = buildCompilationAdditionalFiles(snap, activeBibBackend);
    const bibFp = computeBibFingerprint(additionalFiles, collectTexSourcesForBib(snap), effectiveBibBackend);

    deps.onBeforeCompile?.();
    const myCompileSeq = ++compileSeq;
    let earlyPdfPublished = false;
    let earlySyncTexStarted = false;
    inFlightCompileMeta = {
      revision: targetRevision, engine: activeEngine, bibBackend: activeBibBackend,
      isDraft: useDraft, origin: effectiveOrigin, auxGen: startAuxGen,
    };
    isCompiling = true;

    const canPublishIntermediateLivePdf = (): boolean =>
      (effectiveOrigin === 'live-draft' || effectiveOrigin === 'live-finalize') && livePreview &&
      shouldPublishIntermediateLivePdf({
        targetRevision, currentPdfRevision: pdfRevision, activeEngine, currentEngine: engine,
        activeBibBackend, currentBibBackend: bibBackend, targetProjectGen: startProjectGen,
        currentProjectGen: projectGeneration, targetAuxGen: startAuxGen, currentAuxGen: auxGeneration,
      });

    const publishPdfState = (
      pdf: Uint8Array, compileMsVal: number, log: string, usedPrecompiled: boolean,
      startSyncTex: boolean, rawSyncTexBytes?: Uint8Array | null,
    ): void => {
      const myPdfCompileId = pdfCompileId + 1;
      pdfCompileId = myPdfCompileId;
      pdfLoadedCompileId = 0;
      latestPdfBytes = pdf;
      pdfRevision = targetRevision;
      pdfEngine = activeEngine;
      pdfBibBackend = activeBibBackend;
      compileMs = compileMsVal;
      rawLog = log;
      usedPrecompiledPreamble = usedPrecompiled;
      compileError = null;
      isTransientLiveError = false;
      deps.onPdfPublished?.({
        pdf, mainTexPath, lineMapText: snap.result.lineMapText, mainDir: snap.mainDir,
        targetRevision, pdfCompileId: myPdfCompileId, startSyncTex, rawSyncTexBytes,
      });
    };

    const finalizeCompiledPdf = (res: CompileResult, pdf: Uint8Array, sameCacheScope: boolean) => {
      const needsFinalize = applyAuxAndFinalizeState(
        res, sameCacheScope, scopeKey, mainTexPath, bibFp, draftInputAux, draftUsedPartialAux,
      );
      if (!earlyPdfPublished) {
        publishPdfState(pdf, res.compileMs, res.log, Boolean(res.usedPrecompiledPreamble), false);
      } else {
        compileMs = res.compileMs;
        usedPrecompiledPreamble = Boolean(res.usedPrecompiledPreamble);
      }
      return needsFinalize;
    };

    try {
      const res = await texCompiler.compile(snap.result.compilableText, {
        engine: activeEngine, bibBackend: effectiveBibBackend, mainTexPath, additionalFiles,
        lineMapText: snap.result.lineMapText,
        rewriteLog: (raw, map, signal) => diffClient.rewriteLog(raw, map, signal),
        draft: useDraft, cachedAuxFiles: useDraft ? draftInputAux : undefined,
        captureAux: livePreview, accelerate: true,
        onPdfReady: (early: EarlyPdfPayload) => {
          if (unmounted || earlyPdfPublished || startCancelEpoch !== cancelEpoch) return;
          const isExactLatest = myCompileSeq === compileSeq && targetRevision === deps.getSourceRevision();
          if (!isExactLatest && !canPublishIntermediateLivePdf()) return;
          earlyPdfPublished = true;
          if (isExactLatest) earlySyncTexStarted = true;
          publishPdfState(
            early.pdf, early.compileMs, early.log, Boolean(early.usedPrecompiledPreamble),
            isExactLatest, isExactLatest ? early.rawSyncTexBytes : undefined,
          );
          if (!early.isDraft) isDraftPdf = false;
        },
      });

      if (unmounted) return;
      const isLatestSeq = myCompileSeq === compileSeq;
      if (isLatestSeq) {
        isCompiling = false;
        inFlightCompileMeta = null;
      }

      if (!isLatestSeq || targetRevision !== deps.getSourceRevision()) {
        if (res.success && res.pdf) {
          const sameCacheScope = startProjectGen === projectGeneration && startAuxGen === auxGeneration;
          const shouldFinalizeEarly =
            earlyPdfPublished && sameCacheScope && pdfRevision === targetRevision &&
            pdfEngine === activeEngine && pdfBibBackend === activeBibBackend;
          const allowIntermediate =
            !earlyPdfPublished && canPublishIntermediateLivePdf() && (!res.isDraft || livePreview);
          if (shouldFinalizeEarly || allowIntermediate) {
            const intermediateNeedsFinalize = finalizeCompiledPdf(res, res.pdf, sameCacheScope);
            isDraftPdf = sameCacheScope ? intermediateNeedsFinalize : false;
            rawLog = res.log;
            rewrittenLog = res.rewrittenLog;
            diagnostics = res.diagnostics;
          }
        }
        return;
      }

      rawLog = res.log;
      rewrittenLog = res.rewrittenLog;
      diagnostics = res.diagnostics;

      if (res.success && res.pdf) {
        const sameCacheScope = startProjectGen === projectGeneration && startAuxGen === auxGeneration;
        const needsFinalize = finalizeCompiledPdf(res, res.pdf, sameCacheScope);
        if (!earlySyncTexStarted) {
          deps.onStartSyncTex?.({
            rawSyncTexBytes: res.rawSyncTexBytes, pdf: res.pdf, lineMapText: snap.result.lineMapText,
            mainDir: snap.mainDir, targetRevision, pdfCompileId,
          });
        }
        isDraftPdf = needsFinalize;
        if (needsFinalize) {
          if (livePreview && autoCompile) scheduleFinalizeCompile(LIVE_FINALIZE_IDLE_MS);
          else if (autoCompile) scheduleAutoCompile(0, 'auto');
        } else {
          clearFinalizeTimer();
        }
      } else {
        if (res.usedCachedAux && logIndicatesAuxError(res.log) && effectiveOrigin === 'live-draft') {
          if (startProjectGen === projectGeneration && startAuxGen === auxGeneration) invalidateAuxCache();
          void runCompileNow(livePreview ? 'live-finalize' : 'auto');
          return;
        }
        recordCompileFailure(
          res.errorMessage ?? 'LaTeX compilation failed', res.diagnostics, res.log,
          res.compileMs, effectiveOrigin, false, res.failureKind,
        );
      }
    } catch (err) {
      if (unmounted || myCompileSeq !== compileSeq) return;
      isCompiling = false;
      inFlightCompileMeta = null;
      if (targetRevision !== deps.getSourceRevision()) return;
      recordCompileFailure(
        err instanceof Error ? err.message : String(err), [], '', null, effectiveOrigin, true, 'worker',
      );
    }
  }

  function cancelCompile(): void {
    cancelEpoch += 1;
    autoEpoch += 1;
    clearCompileTimer();
    clearFinalizeTimer();
    deps.onCompileCancelled?.();
    pendingCompileAfterInit = null;
    compileSeq += 1;
    inFlightCompileMeta = null;
    isCompiling = false;
    texReady = false;
    texCompiler.cancel();
  }

  async function initBusyTex(): Promise<void> {
    if (initInFlight) return;
    initInFlight = true;
    try {
      await texCompiler.init((stage, detail) => {
        if (unmounted) return;
        busyTexStage = stage;
        busyTexDetail = detail;
        if (stage === 'idle' || stage === 'error') texReady = false;
        else if (stage === 'ready') texReady = true;
      });
      if (unmounted) return;
      texReady = true;
      initInFlight = false;

      const pending = pendingCompileAfterInit;
      pendingCompileAfterInit = null;
      if (!pending || pending.cancelEpoch !== cancelEpoch) return;
      if (pending.origin === 'manual') void runCompileNow('manual');
      else if (autoCompile && pending.autoEpoch === autoEpoch) void runCompileNow(pending.origin);
    } catch (err) {
      initInFlight = false;
      if (unmounted) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/cancelled/i.test(msg)) {
        busyTexStage = 'idle';
        busyTexDetail = msg;
        return;
      }
      busyTexStage = 'error';
      busyTexDetail = msg;
    }
  }

  function handleSelectEngine(nextEngine: EngineKind): void {
    engine = nextEngine;
    if (autoCompile) scheduleAutoCompile(0);
  }

  function handleSelectBibBackend(nextBackend: BibBackend): void {
    bibBackend = nextBackend;
    if (autoCompile) scheduleAutoCompile(0);
  }

  function handleToggleAutoCompile(enabled: boolean): void {
    autoCompile = enabled;
    if (enabled) {
      scheduleAutoCompile(0, livePreview ? 'live-draft' : 'auto');
    } else {
      autoEpoch += 1;
      livePreview = false;
      clearCompileTimer();
      clearFinalizeTimer();
      deps.onCancelPendingCursorFollow?.();
      if (isTransientLiveError && compileError) isTransientLiveError = false;
      if (pendingCompileAfterInit?.origin !== 'manual') pendingCompileAfterInit = null;
    }
  }

  function setLivePreviewEnabled(
    enabled: boolean,
    callbacks?: { onBeforeSchedule?: () => void; onUpToDate?: () => void },
  ): void {
    livePreview = enabled;
    if (enabled) {
      autoCompile = true;
      if (isPdfStale || !latestPdfBytes || (isDraftPdf && compileError)) {
        callbacks?.onBeforeSchedule?.();
        scheduleAutoCompile(0, isDraftPdf && compileError ? 'live-finalize' : 'live-draft');
      } else if (isDraftPdf) {
        callbacks?.onBeforeSchedule?.();
        scheduleAutoCompile(0, 'live-finalize');
      } else {
        callbacks?.onUpToDate?.();
      }
    } else {
      clearFinalizeTimer();
      deps.onCancelPendingCursorFollow?.();
      if (isTransientLiveError && compileError) isTransientLiveError = false;
      if (isDraftPdf && autoCompile && !compileError) scheduleAutoCompile(0, 'auto');
    }
  }

  function markPdfLoaded(id: number): void {
    pdfLoadedCompileId = id;
  }

  function processSyncTex(
    rawSyncTexBytes: Uint8Array,
    lineMapText: string,
    mainDir: string,
    signal?: AbortSignal,
    pdfBytes?: Uint8Array,
  ): Promise<{
    sourceIndex: SyncTexIndex | null;
    diffIndex: SyncTexIndex | null;
    pageMediaBoxes: Array<[number, number, number, number] | null>;
    mediaBoxesIncomplete: boolean;
  }> {
    return diffClient.processSyncTex(rawSyncTexBytes, lineMapText, mainDir, signal, pdfBytes);
  }

  function mount(): void {
    supportedEngines = texCompiler.supportedEngines();
    if (!supportedEngines.includes(engine) && supportedEngines.length > 0) engine = supportedEngines[0];
    void diffClient.version().then((ver) => { if (!unmounted) wasmVersion = ver; }).catch(() => {});
    // Run initial WASM diff immediately on mount and initialize BusyTeX in parallel
    void runDiffNow({ kind: 'auto-immediate' });
    void initBusyTex();
  }

  function dispose(): void {
    unmounted = true;
    clearDiffTimer();
    clearCompileTimer();
    clearFinalizeTimer();
    diffClient.dispose();
    texCompiler.dispose();
  }

  return {
    get diffRevision() { return diffRevision; },
    get pdfRevision() { return pdfRevision; },
    get pdfEngine() { return pdfEngine; },
    get pdfBibBackend() { return pdfBibBackend; },
    get wasmVersion() { return wasmVersion; },
    get isDiffing() { return isDiffing; },
    get diffResult() { return diffResult; },
    get diffProjectSnapshot() { return diffProjectSnapshot; },
    get diffMs() { return diffMs; },
    get diffError() { return diffError; },
    get diffErrorRevision() { return diffErrorRevision; },
    get busyTexStage() { return busyTexStage; },
    get busyTexDetail() { return busyTexDetail; },
    get texReady() { return texReady; },
    get isCompiling() { return isCompiling; },
    get engine() { return engine; },
    get supportedEngines() { return supportedEngines; },
    get bibBackend() { return bibBackend; },
    get autoCompile() { return autoCompile; },
    get livePreview() { return livePreview; },
    get isDraftPdf() { return isDraftPdf; },
    get usedPrecompiledPreamble() { return usedPrecompiledPreamble; },
    get isTransientLiveError() { return isTransientLiveError; },
    get liveErrorLabel() { return liveErrorLabel; },
    get latestPdfBytes() { return latestPdfBytes; },
    get compileMs() { return compileMs; },
    get compileError() { return compileError; },
    get rawLog() { return rawLog; },
    get rewrittenLog() { return rewrittenLog; },
    get diagnostics() { return diagnostics; },
    get pdfCompileId() { return pdfCompileId; },
    get pdfLoadedCompileId() { return pdfLoadedCompileId; },
    get isPdfStale() { return isPdfStale; },
    get hasFreshDiff() { return hasFreshDiff; },
    get activeOutputName() { return activeOutputName; },
    mount, initBusyTex, runDiffNow, scheduleDiff, runCompileNow, scheduleAutoCompile,
    scheduleFinalizeCompile, clearFinalizeTimer, invalidateAuxCache, bumpProjectGeneration,
    clearCompilationOutputs, cancelCompile, handleSelectEngine, handleSelectBibBackend,
    handleToggleAutoCompile, setLivePreviewEnabled, markPdfLoaded, processSyncTex, dispose,
  };
}
