<script lang="ts">
  import { onMount, tick } from 'svelte';
  import Toolbar from './components/Toolbar.svelte';
  import EditorPane from './components/EditorPane.svelte';
  import PdfPreview from './components/PdfPreview.svelte';
  import DiffSourcePane from './components/DiffSourcePane.svelte';
  import DiagnosticsPanel, { type DiagnosticJumpInfo } from './components/DiagnosticsPanel.svelte';
  import {
    createZipArchive,
    importDroppedDataTransfer,
    importUploadedFiles,
    validateProjectLimits,
    type ImportUploadResult,
  } from './lib/archive';
  import { resolveActiveBibPathsForTree, supplementBibFiles } from './lib/bib-merge';
  import { DiffClient } from './lib/difftexr-client';
  import { TexCompiler, collectReachableTexSources, type EarlyPdfPayload } from './lib/busytex';
  import { DEMO_PRESETS } from './lib/examples';
  import {
    LIVE_CURSOR_FOLLOW_DEBOUNCE_MS,
    LIVE_DIFF_DEBOUNCE_MS,
    LIVE_DRAFT_COMPILE_DEBOUNCE_MS,
    LIVE_FINALIZE_IDLE_MS,
    classifyLiveCompileError,
    computeBibFingerprint,
    logIndicatesAuxError,
    logIndicatesRerunOrUnresolved,
    mergeUpdatedAuxCache,
    shouldPublishIntermediateLivePdf,
    type CachedAuxFile,
  } from './lib/live-preview';
  import {
    forwardSync,
    forwardSyncLineRange,
    getFileLinesOnPage,
    getSyncTexLinePages,
    getSyncTexLineRectsOnPage,
    inverseSync,
    syncTexRectToViewportRect,
    type SyncTexIndex,
  } from './lib/synctex';
  import {
    analyzeDisplayMathBlock,
    collectDisplayMathLogicalRows,
    displayBlockCanHaveTags,
    extractProjectDeclaredLengthInfo,
    findEnclosingDisplayMathBlock,
    isPureMathDelimiterLine,
    refineForwardSyncTarget,
    refineInverseSyncTarget,
    resolveDisplayMathRowOrdinal,
    type ForwardRefineOptions,
    type RefinedForwardTarget,
    type RefinedInverseTarget,
  } from './lib/synctex-text';
  import {
    DEFAULT_DIFF_OPTIONS,
    type BibBackend,
    type BusyTexStage,
    type CompileResult,
    type Diagnostic,
    type DiffOptions,
    type DiffResult,
    type EngineKind,
    type PdfInverseSyncPayload,
    type PdfSyncHighlight,
    type ProjectFile,
    type ProjectTree,
    type SyncTexForwardMatch,
    type SyncTexInverseMatch,
  } from './lib/types';

  const THEME_STORAGE_KEY = 'difftexr-theme';
  const CUSTOM_PRESET_ID = 'custom';
  const DIFF_DEBOUNCE_MS = 150;
  const COMPILE_DEBOUNCE_MS = 800;
  const COLOR_COMPILE_DEBOUNCE_MS = 450;

  interface DiffProjectSnapshot {
    revision: number;
    result: DiffResult;
    oldSnap: ProjectTree;
    newSnap: ProjectTree;
    mainDir: string;
    outputName: string;
  }

  type ResolvedDiagnosticTarget =
    | { kind: 'project-file'; path: string; line: number; label: string }
    | { kind: 'diff-source'; line: number; label: string };

  const RESERVED_JOB_EXTS = [
    'tex',
    'ltx',
    'pdf',
    'bbl',
    'aux',
    'log',
    'blg',
    'bcf',
    'run.xml',
    'out',
    'toc',
    'lof',
    'lot',
    'fls',
    'fdb_latexmk',
    'idx',
    'ind',
    'ilg',
    'nav',
    'snm',
    'vrb',
    'xdv',
    'dvi',
    'synctex.gz',
  ] as const;

  function cloneProjectTree(tree: ProjectTree): ProjectTree {
    return {
      mainFile: tree.mainFile,
      sourceLabel: tree.sourceLabel,
      files: tree.files.map((f) => ({
        path: f.path,
        kind: f.kind,
        text: f.text,
        // ProjectFile.bytes is treated as immutable (replaced on upload and cloned only when sent
        // to a worker) to avoid copying large buffers on every keystroke or option change.
        bytes: f.bytes,
      })),
    };
  }

  function getMainDir(mainFile: string): string {
    const lastSlash = mainFile.lastIndexOf('/');
    return lastSlash >= 0 ? mainFile.slice(0, lastSlash) : '';
  }

  function hasPathOrPrefixCollision(
    existingPaths: Iterable<string>,
    candidatePath: string,
  ): boolean {
    const candLower = candidatePath.toLowerCase();
    for (const p of existingPaths) {
      const fLower = p.toLowerCase();
      if (
        fLower === candLower ||
        fLower.startsWith(`${candLower}/`) ||
        candLower.startsWith(`${fLower}/`)
      ) {
        return true;
      }
    }
    return false;
  }

  function chooseOutputName(tree: ProjectTree): {
    mainDir: string;
    outputName: string;
    mainTexPath: string;
  } {
    const mainDir = getMainDir(tree.mainFile);
    const joinMain = (name: string) => (mainDir ? `${mainDir}/${name}` : name);
    const existingPaths = tree.files.map((f) => f.path);

    if (mainDir) {
      const mainDirLower = mainDir.toLowerCase();
      for (const p of existingPaths) {
        const fLower = p.toLowerCase();
        if (fLower === mainDirLower || mainDirLower.startsWith(`${fLower}/`)) {
          throw new Error(
            `Conflicting file and directory path in project: "${p}" conflicts with "${mainDir}"`,
          );
        }
      }
    }

    const stemCollides = (stem: string): boolean => {
      const lowerStem = stem.toLowerCase();
      if (
        lowerStem.startsWith('difftexr-old-images') ||
        lowerStem.startsWith('__difftexr_old_images')
      ) {
        return true;
      }

      if (hasPathOrPrefixCollision(existingPaths, joinMain(stem))) {
        return true;
      }
      for (const ext of RESERVED_JOB_EXTS) {
        if (hasPathOrPrefixCollision(existingPaths, joinMain(`${stem}.${ext}`))) {
          return true;
        }
      }

      const reservedSegmentNames = new Set<string>([
        lowerStem,
        ...RESERVED_JOB_EXTS.map((ext) => `${lowerStem}.${ext}`),
      ]);

      for (const p of existingPaths) {
        for (const seg of p.split('/')) {
          if (reservedSegmentNames.has(seg.toLowerCase())) {
            return true;
          }
        }
      }
      return false;
    };

    let stem = 'diff';
    if (stemCollides(stem)) {
      stem = '__difftexr_diff';
      let suffix = 2;
      let attempts = 0;
      const maxAttempts = tree.files.length + 128;
      while (stemCollides(stem)) {
        attempts += 1;
        if (attempts > maxAttempts) {
          throw new Error(
            `Unable to select a collision-free diff output filename in "${mainDir || '/'}"`,
          );
        }
        stem = `__difftexr_diff_${suffix}`;
        suffix += 1;
      }
    }

    const outputName = `${stem}.tex`;
    return {
      mainDir,
      outputName,
      mainTexPath: joinMain(outputName),
    };
  }

  function collectTexSourcesForBib(snap: DiffProjectSnapshot): string[] {
    const mappedTextFiles = snap.newSnap.files
      .filter((f) => f.kind === 'text')
      .map((f) => ({
        path: f.path,
        content: f.text ?? '',
      }));
    const mainEntry = snap.newSnap.files.find((f) => f.path === snap.newSnap.mainFile);
    const newMainText = mainEntry?.kind === 'text' ? (mainEntry.text ?? '') : '';
    const mainTexPath = snap.mainDir ? `${snap.mainDir}/${snap.outputName}` : snap.outputName;

    return [
      ...collectReachableTexSources(snap.result.compilableText, mappedTextFiles, mainTexPath),
      ...collectReachableTexSources(newMainText, mappedTextFiles, snap.newSnap.mainFile),
    ];
  }

  function resolvePregeneratedMainBbl(
    snap: DiffProjectSnapshot,
    requestedBibBackend: BibBackend,
  ): {
    outputBblPath: string;
    content: string;
    effectiveBibBackend: BibBackend;
  } | null {
    const mainBase = snap.newSnap.mainFile.slice(snap.newSnap.mainFile.lastIndexOf('/') + 1);
    const mainStem = mainBase.replace(/\.(tex|ltx)$/i, '');
    if (!mainStem) return null;

    const mainBblPath = snap.mainDir ? `${snap.mainDir}/${mainStem}.bbl` : `${mainStem}.bbl`;
    const preBbl = snap.newSnap.files.find((f) => f.path === mainBblPath && f.kind === 'text');
    if (!preBbl) return null;

    const hasBibDatabase = snap.newSnap.files.some(
      (f) => f.kind === 'text' && f.path.toLowerCase().endsWith('.bib'),
    );
    if (hasBibDatabase && requestedBibBackend !== 'none') {
      return null;
    }

    const outputStem = snap.outputName.replace(/\.(tex|ltx)$/i, '');
    const outputBblPath = snap.mainDir ? `${snap.mainDir}/${outputStem}.bbl` : `${outputStem}.bbl`;
    return {
      outputBblPath,
      content: preBbl.text ?? '',
      effectiveBibBackend:
        !hasBibDatabase && requestedBibBackend === 'auto' ? 'none' : requestedBibBackend,
    };
  }

  function collapseRelativePath(baseDir: string, rawRel: string): string | null {
    let cleaned = rawRel.trim().replace(/^"+|"+$/g, '').replace(/\\/g, '/');
    if (!cleaned) return null;

    let effectiveBase = baseDir;
    if (cleaned.startsWith('/home/web_user/project_dir/')) {
      cleaned = cleaned.slice('/home/web_user/project_dir/'.length);
      effectiveBase = '';
    } else if (cleaned.startsWith('/work/')) {
      cleaned = cleaned.slice('/work/'.length);
      effectiveBase = '';
    } else if (cleaned.startsWith('/')) {
      return null;
    }

    const combined = effectiveBase ? `${effectiveBase}/${cleaned}` : cleaned;
    const segments = combined.split('/');
    const stack: string[] = [];

    for (const seg of segments) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (stack.length === 0) return null;
        stack.pop();
        continue;
      }
      stack.push(seg);
    }

    return stack.length > 0 ? stack.join('/') : null;
  }

  function formatSkippedFilesNotice(skippedFiles: string[]): string | null {
    if (!skippedFiles || skippedFiles.length === 0) return null;
    const preview = skippedFiles.slice(0, 3).join(', ');
    const extra = skippedFiles.length > 3 ? ` (+${skippedFiles.length - 3} more)` : '';
    return `Skipped ${skippedFiles.length} ignored ${
      skippedFiles.length === 1 ? 'file' : 'files'
    }: ${preview}${extra}`;
  }

  const initialPreset = DEMO_PRESETS[0];

  // Theme state (syncs prefers-color-scheme + optional manual override)
  let manualTheme = $state<'light' | 'dark' | null>(readStoredTheme());
  let systemDark = $state(
    typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches,
  );
  let effectiveTheme = $derived<'light' | 'dark'>(
    manualTheme ?? (systemDark ? 'dark' : 'light'),
  );

  // Project trees, editor identity keys, & diff options state
  let selectedPresetId = $state<string>(initialPreset.id);
  let oldProject = $state<ProjectTree>(cloneProjectTree(initialPreset.oldProject));
  let newProject = $state<ProjectTree>(cloneProjectTree(initialPreset.newProject));
  let oldProjectKey = $state(1);
  let newProjectKey = $state(1);
  let oldActiveFile = $state(initialPreset.oldProject.mainFile);
  let newActiveFile = $state(initialPreset.newProject.mainFile);
  let oldImportError = $state<string | null>(null);
  let newImportError = $state<string | null>(null);
  let oldImportNotice = $state<string | null>(null);
  let newImportNotice = $state<string | null>(null);

  let options = $state<DiffOptions>({
    ...DEFAULT_DIFF_OPTIONS,
    ...initialPreset.defaultOptions,
  });

  // Monotonic revision tracking across source/options, WASM diff, and BusyTeX PDF
  let sourceRevision = $state(1);
  let diffRevision = $state(0);
  let pdfRevision = $state(0);
  let pdfEngine = $state<EngineKind>('pdflatex');
  let pdfBibBackend = $state<BibBackend>('auto');

  // Layout state
  let editorLayout = $state<'stacked' | 'side-by-side'>('stacked');
  let outputTab = $state<'pdf' | 'source' | 'split'>('pdf');
  let diagnosticsOpen = $state(false);

  // Diff pipeline state
  let wasmVersion = $state<string | null>(null);
  let isDiffing = $state(false);
  let diffResult = $state<DiffResult | null>(null);
  let diffProjectSnapshot = $state<DiffProjectSnapshot | null>(null);
  let diffMs = $state<number | null>(null);
  let diffError = $state<string | null>(null);
  let diffErrorRevision = $state(0);

  // BusyTeX compilation state
  let busyTexStage = $state<BusyTexStage>('idle');
  let busyTexDetail = $state('Starting BusyTeX worker…');
  let texReady = $state(false);
  let isCompiling = $state(false);
  let engine = $state<EngineKind>('pdflatex');
  let supportedEngines = $state<EngineKind[]>(['pdflatex']);
  let bibBackend = $state<BibBackend>('auto');
  let autoCompile = $state(true);
  let livePreview = $state(false);
  let liveFollowCursor = $state(true);
  let isDraftPdf = $state(false);
  let usedPrecompiledPreamble = $state(false);
  let isTransientLiveError = $state(false);
  let liveErrorLabel = $state('⚠ Preview error');
  let liveCursorTarget = $state<{ path: string; line: number; column: number } | null>(null);
  let pendingFollowAfterCompile = $state(false);

  let latestPdfBytes = $state<Uint8Array | null>(null);
  let compileMs = $state<number | null>(null);
  let compileError = $state<string | null>(null);
  let rawLog = $state('');
  let rewrittenLog = $state('');
  let diagnostics = $state<Diagnostic[]>([]);
  let sourceSyncTexIndex = $state<SyncTexIndex | null>(null);
  let diffSyncTexIndex = $state<SyncTexIndex | null>(null);
  let syncTexPageMediaBoxes = $state<Array<[number, number, number, number] | null>>([]);
  let syncTexMediaBoxesIncomplete = $state(false);
  let syncTexDiffPath = $state<string | null>(null);
  let pdfCompileId = $state(0);
  let pdfLoadedCompileId = $state(0);
  let pdfSyncHighlight = $state<PdfSyncHighlight | null>(null);
  let syncNotice = $state<string | null>(null);

  let isPdfStale = $derived(
    Boolean(
      latestPdfBytes &&
        (pdfRevision !== sourceRevision ||
          pdfEngine !== engine ||
          pdfBibBackend !== bibBackend),
    ),
  );
  let isSourceSyncReady = $derived(
    Boolean(
      sourceSyncTexIndex &&
        latestPdfBytes &&
        !isPdfStale &&
        pdfRevision === sourceRevision &&
        pdfLoadedCompileId > 0 &&
        pdfLoadedCompileId === pdfCompileId,
    ),
  );
  let isDiffSyncReady = $derived(
    Boolean(
      diffSyncTexIndex &&
        latestPdfBytes &&
        !isPdfStale &&
        pdfRevision === sourceRevision &&
        diffRevision === pdfRevision &&
        pdfLoadedCompileId > 0 &&
        pdfLoadedCompileId === pdfCompileId,
    ),
  );
  let isPdfSyncReady = $derived(isSourceSyncReady || isDiffSyncReady);
  let hasFreshDiff = $derived(
    Boolean(diffResult && diffProjectSnapshot && !diffError && diffRevision === sourceRevision),
  );
  let activeOutputName = $derived.by(() => {
    if (diffProjectSnapshot?.outputName) {
      return diffProjectSnapshot.outputName;
    }
    try {
      return chooseOutputName(newProject).outputName;
    } catch {
      return 'diff.tex';
    }
  });

  let newEditorRef = $state<ReturnType<typeof EditorPane> | undefined>(undefined);
  let diffSourceRef = $state<ReturnType<typeof DiffSourcePane> | undefined>(undefined);
  let pdfPreviewRef = $state<ReturnType<typeof PdfPreview> | undefined>(undefined);

  const diffClient = new DiffClient();
  const texCompiler = new TexCompiler();

  let diffSeq = 0;
  let compileSeq = 0;
  let projectGeneration = 0;
  let auxGeneration = 0;
  let cancelEpoch = 0;
  let autoEpoch = 0;
  let followSeq = 0;
  let syncRequestSeq = 0;
  let oldImportGen = 0;
  let newImportGen = 0;
  let oldEditGen = 0;
  let newEditGen = 0;
  let initInFlight = false;
  let unmounted = false;
  let pendingCompileAfterInit: {
    origin: CompileOrigin;
    cancelEpoch: number;
    autoEpoch: number;
  } | null = null;
  let inFlightCompileMeta: {
    revision: number;
    engine: EngineKind;
    bibBackend: BibBackend;
    isDraft: boolean;
    origin: CompileOrigin;
    auxGen: number;
  } | null = null;
  let activeDiffEntry: { seq: number; revision: number; promise: Promise<boolean> } | null = null;
  let auxCache: {
    scopeKey: string;
    files: CachedAuxFile[];
    bibFingerprint: string;
    truncated: boolean;
  } | null = null;
  let lastFullBibFingerprint: string | null = null;
  let pendingFinalizeScopeKey: string | null = null;

  let diffTimer: ReturnType<typeof setTimeout> | undefined;
  let compileTimer: ReturnType<typeof setTimeout> | undefined;
  let finalizeTimer: ReturnType<typeof setTimeout> | undefined;
  let cursorFollowTimer: ReturnType<typeof setTimeout> | undefined;
  let syncHighlightTimer: ReturnType<typeof setTimeout> | undefined;
  let syncNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  let syncHighlightSeq = 0;
  let syncTexAbortController: AbortController | null = null;

  $effect(() => {
    if (isPdfStale) {
      abortPendingSyncTex();
    }
    if (isPdfStale || pdfLoadedCompileId !== pdfCompileId) {
      if (syncHighlightTimer !== undefined) {
        clearTimeout(syncHighlightTimer);
        syncHighlightTimer = undefined;
      }
      pdfSyncHighlight = null;
    }
  });

  $effect(() => {
    if (
      livePreview &&
      liveFollowCursor &&
      pendingFollowAfterCompile &&
      isSourceSyncReady &&
      liveCursorTarget &&
      liveCursorTarget.path === newActiveFile &&
      outputTab !== 'source'
    ) {
      const target = liveCursorTarget;
      pendingFollowAfterCompile = false;
      void runGentleCursorFollow(target.path, target.line, target.column);
    }
  });

  function readStoredTheme(): 'light' | 'dark' | null {
    try {
      const v = localStorage.getItem(THEME_STORAGE_KEY);
      return v === 'light' || v === 'dark' ? v : null;
    } catch {
      return null;
    }
  }

  function toggleTheme(): void {
    const next: 'light' | 'dark' = effectiveTheme === 'dark' ? 'light' : 'dark';
    manualTheme = next;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Ignore storage errors in restricted contexts
    }
  }

  $effect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = effectiveTheme;
    }
  });

  function clearDiffTimer(): void {
    if (diffTimer !== undefined) {
      clearTimeout(diffTimer);
      diffTimer = undefined;
    }
  }

  function clearCompileTimer(): void {
    if (compileTimer !== undefined) {
      clearTimeout(compileTimer);
      compileTimer = undefined;
    }
  }

  function clearFinalizeTimer(): void {
    if (finalizeTimer !== undefined) {
      clearTimeout(finalizeTimer);
      finalizeTimer = undefined;
    }
  }

  function clearCursorFollowTimer(): void {
    if (cursorFollowTimer !== undefined) {
      clearTimeout(cursorFollowTimer);
      cursorFollowTimer = undefined;
    }
  }

  function abortPendingSyncTex(): void {
    if (syncTexAbortController) {
      syncTexAbortController.abort();
      syncTexAbortController = null;
    }
  }

  function clearSyncFeedback(): void {
    if (syncHighlightTimer !== undefined) {
      clearTimeout(syncHighlightTimer);
      syncHighlightTimer = undefined;
    }
    if (syncNoticeTimer !== undefined) {
      clearTimeout(syncNoticeTimer);
      syncNoticeTimer = undefined;
    }
    pdfSyncHighlight = null;
    syncNotice = null;
  }

  function flashPdfHighlight(highlight: Omit<PdfSyncHighlight, 'id'>): void {
    if (syncHighlightTimer !== undefined) {
      clearTimeout(syncHighlightTimer);
      syncHighlightTimer = undefined;
    }
    if (!highlight.viewportRect && !highlight.caret && highlight.rects.length === 0) {
      pdfSyncHighlight = null;
      return;
    }
    syncHighlightSeq += 1;
    const activeId = syncHighlightSeq;
    pdfSyncHighlight = { ...highlight, id: activeId };
    syncHighlightTimer = setTimeout(() => {
      syncHighlightTimer = undefined;
      if (pdfSyncHighlight?.id === activeId) {
        pdfSyncHighlight = null;
      }
    }, 2700);
  }

  function showSyncNotice(msg: string): void {
    if (syncNoticeTimer !== undefined) {
      clearTimeout(syncNoticeTimer);
      syncNoticeTimer = undefined;
    }
    syncNotice = msg;
    syncNoticeTimer = setTimeout(() => {
      syncNoticeTimer = undefined;
      if (syncNotice === msg) {
        syncNotice = null;
      }
    }, 3500);
  }

  function invalidateAuxCache(): void {
    auxGeneration += 1;
    auxCache = null;
    lastFullBibFingerprint = null;
    pendingFinalizeScopeKey = null;
  }

  function cancelPendingCursorFollow(): void {
    followSeq += 1;
    pendingFollowAfterCompile = false;
    clearCursorFollowTimer();
    pdfPreviewRef?.cancelPendingFollow();
    if (pdfSyncHighlight?.subtle) {
      if (syncHighlightTimer !== undefined) {
        clearTimeout(syncHighlightTimer);
        syncHighlightTimer = undefined;
      }
      pdfSyncHighlight = null;
    }
  }

  function clearCompilationOutputs(): void {
    clearCompileTimer();
    clearFinalizeTimer();
    cancelPendingCursorFollow();
    syncRequestSeq += 1;
    abortPendingSyncTex();
    clearSyncFeedback();
    cancelEpoch += 1;
    autoEpoch += 1;
    pendingCompileAfterInit = null;
    projectGeneration += 1;
    invalidateAuxCache();
    isDraftPdf = false;
    usedPrecompiledPreamble = false;
    isTransientLiveError = false;
    liveErrorLabel = '⚠ Preview error';
    liveCursorTarget = null;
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
    sourceSyncTexIndex = null;
    diffSyncTexIndex = null;
    syncTexPageMediaBoxes = [];
    syncTexMediaBoxesIncomplete = false;
    syncTexDiffPath = null;
  }

  type CompileOrigin = 'manual' | 'auto' | 'live-draft' | 'live-finalize';

  type PostDiffCompilePolicy =
    | { kind: 'none' }
    | { kind: 'auto-immediate' }
    | { kind: 'auto-debounced'; delayMs: number }
    | { kind: 'live-draft'; delayMs: number };

  function runDiffNow(
    compilePolicy: PostDiffCompilePolicy,
    expectedAutoEpoch = autoEpoch,
  ): Promise<boolean> {
    clearDiffTimer();
    const targetRevision = sourceRevision;
    const startAutoEpoch = expectedAutoEpoch;
    const mySeq = ++diffSeq;
    isDiffing = true;

    const oldSnap = cloneProjectTree(oldProject);
    const newSnap = cloneProjectTree(newProject);

    const promise = (async (): Promise<boolean> => {
      try {
        const { mainDir, outputName } = chooseOutputName(newSnap);
        const optsSnap: DiffOptions = {
          ...options,
          textCommands: [...options.textCommands],
          outputName,
        };

        const res = await diffClient.diffProject(oldSnap, newSnap, optsSnap);
        if (unmounted || mySeq !== diffSeq || targetRevision !== sourceRevision) {
          return false;
        }

        diffResult = res;
        diffRevision = targetRevision;
        diffProjectSnapshot = {
          revision: targetRevision,
          result: res,
          oldSnap,
          newSnap,
          mainDir,
          outputName,
        };
        diffMs = res.diffMs;
        diffError = null;
        diffErrorRevision = 0;
        isDiffing = false;

        const fullCompileAlreadyRunning = Boolean(
          isCompiling &&
            inFlightCompileMeta &&
            !inFlightCompileMeta.isDraft &&
            inFlightCompileMeta.revision === targetRevision &&
            inFlightCompileMeta.engine === engine &&
            inFlightCompileMeta.bibBackend === bibBackend &&
            inFlightCompileMeta.auxGen === auxGeneration,
        );
        if (startAutoEpoch === autoEpoch && autoCompile && !fullCompileAlreadyRunning) {
          if (compilePolicy.kind === 'live-draft') {
            scheduleAutoCompile(compilePolicy.delayMs, livePreview ? 'live-draft' : 'auto');
          } else if (compilePolicy.kind === 'auto-immediate') {
            scheduleAutoCompile(0, livePreview ? 'live-draft' : 'auto');
          } else if (compilePolicy.kind === 'auto-debounced') {
            scheduleAutoCompile(compilePolicy.delayMs, livePreview ? 'live-draft' : 'auto');
          }
        }
        return true;
      } catch (err) {
        if (unmounted || mySeq !== diffSeq || targetRevision !== sourceRevision) {
          return false;
        }
        diffError = err instanceof Error ? err.message : String(err);
        diffErrorRevision = targetRevision;
        diffResult = null;
        diffProjectSnapshot = null;
        isDiffing = false;
        clearCompileTimer();
        return false;
      } finally {
        if (activeDiffEntry?.seq === mySeq) {
          activeDiffEntry = null;
        }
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
      const effectivePolicy =
        scheduledAutoEpoch === autoEpoch ? compilePolicy : ({ kind: 'none' } as const);
      void runDiffNow(effectivePolicy, scheduledAutoEpoch);
    }, delayMs);
  }

  function scheduleAutoCompile(
    delayMs: number,
    origin: 'auto' | 'live-draft' | 'live-finalize' = 'auto',
  ): void {
    clearCompileTimer();
    if (origin !== 'live-finalize') {
      clearFinalizeTimer();
    }
    if (!autoCompile) return;
    if (delayMs <= 0) {
      void runCompileNow(origin);
      return;
    }
    compileTimer = setTimeout(() => {
      compileTimer = undefined;
      if (autoCompile) {
        void runCompileNow(origin);
      }
    }, delayMs);
  }

  function scheduleFinalizeCompile(delayMs: number): void {
    clearFinalizeTimer();
    if (!autoCompile || !livePreview) return;
    finalizeTimer = setTimeout(() => {
      finalizeTimer = undefined;
      if (!unmounted && autoCompile && livePreview) {
        void runCompileNow('live-finalize');
      }
    }, delayMs);
  }

  function buildCompilationAdditionalFiles(
    snap: DiffProjectSnapshot,
    requestedBibBackend: BibBackend,
  ): {
    additionalFiles: Array<{ path: string; content: string | Uint8Array }>;
    effectiveBibBackend: BibBackend;
  } {
    const texSources = collectTexSourcesForBib(snap);
    const { hasExplicitRefs, activePaths } = resolveActiveBibPathsForTree(
      snap.newSnap,
      texSources,
    );
    const isInactiveBibPath = (filePath: string): boolean => {
      if (!hasExplicitRefs || !/\.bib$/i.test(filePath)) {
        return false;
      }
      const norm = collapseRelativePath('', filePath) ?? filePath;
      return !activePaths.has(norm);
    };

    const bibOverrides = new Map<string, string>();
    for (const item of supplementBibFiles(snap.oldSnap, snap.newSnap, texSources)) {
      if (isInactiveBibPath(item.path)) continue;
      bibOverrides.set(item.path, item.content);
    }

    const additionalFiles: Array<{ path: string; content: string | Uint8Array }> = [];
    const seenPaths = new Set<string>();

    for (const f of snap.newSnap.files) {
      if (isInactiveBibPath(f.path)) {
        continue;
      }
      seenPaths.add(f.path);
      if (f.kind === 'text') {
        additionalFiles.push({
          path: f.path,
          content: bibOverrides.get(f.path) ?? f.text ?? '',
        });
      } else {
        additionalFiles.push({
          path: f.path,
          content: f.bytes ?? new Uint8Array(),
        });
      }
    }

    for (const [bibPath, bibContent] of bibOverrides.entries()) {
      if (isInactiveBibPath(bibPath)) continue;
      if (!seenPaths.has(bibPath)) {
        seenPaths.add(bibPath);
        additionalFiles.push({
          path: bibPath,
          content: bibContent,
        });
      }
    }

    const preBbl = resolvePregeneratedMainBbl(snap, requestedBibBackend);
    if (preBbl && !hasPathOrPrefixCollision(seenPaths, preBbl.outputBblPath)) {
      seenPaths.add(preBbl.outputBblPath);
      additionalFiles.push({
        path: preBbl.outputBblPath,
        content: preBbl.content,
      });
    }

    for (const img of snap.result.oldImages) {
      const imgPath = snap.mainDir ? `${snap.mainDir}/${img.path}` : img.path;
      if (hasPathOrPrefixCollision(seenPaths, imgPath)) {
        continue;
      }
      seenPaths.add(imgPath);
      additionalFiles.push({
        path: imgPath,
        content: img.bytes,
      });
    }

    return {
      additionalFiles,
      effectiveBibBackend: preBbl ? preBbl.effectiveBibBackend : requestedBibBackend,
    };
  }

  function startSyncTexIndexing(
    rawSyncTexBytes: Uint8Array | null | undefined,
    pdfBytes: Uint8Array,
    lineMapText: string,
    mainDir: string,
    targetRevision: number,
    myPdfCompileId: number,
  ): void {
    if (!rawSyncTexBytes || rawSyncTexBytes.byteLength === 0) {
      return;
    }
    const ac = new AbortController();
    syncTexAbortController = ac;
    void diffClient
      .processSyncTex(rawSyncTexBytes, lineMapText, mainDir, ac.signal, pdfBytes)
      .then(({ sourceIndex, diffIndex, pageMediaBoxes, mediaBoxesIncomplete }) => {
        if (
          unmounted ||
          ac.signal.aborted ||
          myPdfCompileId !== pdfCompileId ||
          targetRevision !== sourceRevision
        ) {
          return;
        }
        sourceSyncTexIndex = sourceIndex;
        diffSyncTexIndex = diffIndex;
        syncTexPageMediaBoxes = pageMediaBoxes;
        syncTexMediaBoxesIncomplete = mediaBoxesIncomplete;
      })
      .catch(() => {
        // Cancellation or worker failure leaves SyncTeX disabled for this build.
      })
      .finally(() => {
        if (syncTexAbortController === ac) {
          syncTexAbortController = null;
        }
      });
  }

  async function runCompileNow(origin: CompileOrigin = 'manual'): Promise<void> {
    clearCompileTimer();
    clearFinalizeTimer();
    const startCancelEpoch = cancelEpoch;
    const startAutoEpoch = autoEpoch;
    const isRequestInvalidated = () =>
      startCancelEpoch !== cancelEpoch || (origin !== 'manual' && startAutoEpoch !== autoEpoch);
    if (origin !== 'manual' && !autoCompile) {
      return;
    }

    // Ensure a completed diff exists for the current sourceRevision before compiling
    let syncAttempts = 0;
    while ((diffRevision !== sourceRevision || !diffProjectSnapshot) && syncAttempts < 8) {
      syncAttempts += 1;
      if (unmounted || isRequestInvalidated()) return;
      if (origin !== 'manual' && !autoCompile) return;
      if (diffError && diffErrorRevision === sourceRevision) return;

      if (diffTimer !== undefined) {
        const ok = await runDiffNow({ kind: 'none' }, startAutoEpoch);
        if (!ok && diffError && diffErrorRevision === sourceRevision) return;
      } else if (activeDiffEntry && activeDiffEntry.revision === sourceRevision) {
        const ok = await activeDiffEntry.promise;
        if (!ok && diffError && diffErrorRevision === sourceRevision) return;
      } else {
        const ok = await runDiffNow({ kind: 'none' }, startAutoEpoch);
        if (!ok && diffError && diffErrorRevision === sourceRevision) return;
      }
      if (unmounted || isRequestInvalidated()) return;
    }

    if (unmounted || isRequestInvalidated()) return;
    if (origin !== 'manual' && !autoCompile) return;
    if (
      !diffProjectSnapshot ||
      (diffError && diffErrorRevision === sourceRevision) ||
      diffProjectSnapshot.revision !== sourceRevision
    ) {
      return;
    }

    const effectiveOrigin: CompileOrigin =
      origin === 'live-draft' && !livePreview ? 'auto' : origin;

    if (!texReady) {
      const keepManual =
        pendingCompileAfterInit?.origin === 'manual' &&
        pendingCompileAfterInit.cancelEpoch === cancelEpoch;
      pendingCompileAfterInit =
        effectiveOrigin === 'manual'
          ? { origin: 'manual', cancelEpoch, autoEpoch }
          : keepManual
            ? pendingCompileAfterInit
            : { origin: effectiveOrigin, cancelEpoch, autoEpoch };
      if (!initInFlight) {
        void initBusyTex();
      }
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
    const hasWarmAux = Boolean(
      auxCache && auxCache.scopeKey === scopeKey && auxCache.files.length > 0,
    );
    const useDraft = effectiveOrigin === 'live-draft' && livePreview && hasWarmAux;
    const draftInputAux = useDraft && auxCache ? auxCache.files : [];
    const draftUsedPartialAux = Boolean(useDraft && auxCache?.truncated);
    if (
      effectiveOrigin !== 'manual' &&
      isCompiling &&
      inFlightCompileMeta &&
      inFlightCompileMeta.revision === targetRevision &&
      inFlightCompileMeta.engine === activeEngine &&
      inFlightCompileMeta.bibBackend === activeBibBackend &&
      inFlightCompileMeta.auxGen === startAuxGen &&
      (!inFlightCompileMeta.isDraft || useDraft)
    ) {
      return;
    }

    const { additionalFiles, effectiveBibBackend } = buildCompilationAdditionalFiles(
      snap,
      activeBibBackend,
    );
    const texSourcesForBib = collectTexSourcesForBib(snap);
    const bibFp = computeBibFingerprint(additionalFiles, texSourcesForBib, effectiveBibBackend);

    abortPendingSyncTex();
    const myCompileSeq = ++compileSeq;
    let earlyPdfPublished = false;
    let earlySyncTexStarted = false;
    inFlightCompileMeta = {
      revision: targetRevision,
      engine: activeEngine,
      bibBackend: activeBibBackend,
      isDraft: useDraft,
      origin: effectiveOrigin,
      auxGen: startAuxGen,
    };
    isCompiling = true;

    const canPublishIntermediateLivePdf = (): boolean =>
      (effectiveOrigin === 'live-draft' || effectiveOrigin === 'live-finalize') &&
      livePreview &&
      shouldPublishIntermediateLivePdf({
        targetRevision,
        currentPdfRevision: pdfRevision,
        activeEngine,
        currentEngine: engine,
        activeBibBackend,
        currentBibBackend: bibBackend,
        targetProjectGen: startProjectGen,
        currentProjectGen: projectGeneration,
        targetAuxGen: startAuxGen,
        currentAuxGen: auxGeneration,
      });

    const publishPdfState = (params: {
      pdf: Uint8Array;
      compileMsVal: number;
      log: string;
      usedPrecompiled: boolean;
      startSyncTex: boolean;
      rawSyncTexBytes?: Uint8Array | null;
    }): void => {
      abortPendingSyncTex();
      syncRequestSeq += 1;
      const myPdfCompileId = pdfCompileId + 1;
      pdfCompileId = myPdfCompileId;
      pdfLoadedCompileId = 0;
      latestPdfBytes = params.pdf;
      pdfRevision = targetRevision;
      pdfEngine = activeEngine;
      pdfBibBackend = activeBibBackend;
      sourceSyncTexIndex = null;
      diffSyncTexIndex = null;
      syncTexPageMediaBoxes = [];
      syncTexMediaBoxesIncomplete = false;
      syncTexDiffPath = mainTexPath;
      clearSyncFeedback();
      compileMs = params.compileMsVal;
      rawLog = params.log;
      usedPrecompiledPreamble = params.usedPrecompiled;
      compileError = null;
      isTransientLiveError = false;
      if (params.startSyncTex) {
        startSyncTexIndexing(
          params.rawSyncTexBytes,
          params.pdf,
          snap.result.lineMapText,
          snap.mainDir,
          targetRevision,
          myPdfCompileId,
        );
      }
    };

    const applyAuxAndFinalizeState = (res: CompileResult, sameCacheScope: boolean): boolean => {
      let auxChanged = false;
      let latestTruncated = Boolean(res.auxTruncated || (res.isDraft && draftUsedPartialAux));
      if (res.auxFiles && sameCacheScope) {
        const prevFiles = auxCache && auxCache.scopeKey === scopeKey ? auxCache.files : [];
        const merged = mergeUpdatedAuxCache(
          prevFiles,
          res.auxFiles,
          Boolean(res.isDraft),
          undefined,
          undefined,
          mainTexPath,
        );
        const draftCompare = res.isDraft
          ? mergeUpdatedAuxCache(
              draftInputAux,
              res.auxFiles,
              true,
              undefined,
              undefined,
              mainTexPath,
            )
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
        auxCache = {
          ...auxCache,
          truncated: true,
        };
      }

      const bibChangedSinceFull =
        lastFullBibFingerprint === null || lastFullBibFingerprint !== bibFp;
      const needsFinalize = Boolean(
        res.isDraft &&
          (pendingFinalizeScopeKey === scopeKey ||
            !res.auxFiles ||
            latestTruncated ||
            logIndicatesRerunOrUnresolved(res.log) ||
            auxChanged ||
            bibChangedSinceFull),
      );
      if (sameCacheScope) {
        if (res.isDraft) {
          if (needsFinalize) {
            pendingFinalizeScopeKey = scopeKey;
          }
        } else {
          pendingFinalizeScopeKey = null;
          lastFullBibFingerprint = bibFp;
        }
      }
      return needsFinalize;
    };

    try {
      const res = await texCompiler.compile(snap.result.compilableText, {
        engine: activeEngine,
        bibBackend: effectiveBibBackend,
        mainTexPath,
        additionalFiles,
        lineMapText: snap.result.lineMapText,
        rewriteLog: (raw, map, signal) => diffClient.rewriteLog(raw, map, signal),
        draft: useDraft,
        cachedAuxFiles: useDraft ? draftInputAux : undefined,
        captureAux: livePreview,
        accelerate: true,
        onPdfReady: (early: EarlyPdfPayload) => {
          if (unmounted || earlyPdfPublished || startCancelEpoch !== cancelEpoch) {
            return;
          }
          const isLatestSeqEarly = myCompileSeq === compileSeq;
          if (isLatestSeqEarly && targetRevision === sourceRevision) {
            earlyPdfPublished = true;
            earlySyncTexStarted = true;
            publishPdfState({
              pdf: early.pdf,
              compileMsVal: early.compileMs,
              log: early.log,
              usedPrecompiled: Boolean(early.usedPrecompiledPreamble),
              startSyncTex: true,
              rawSyncTexBytes: early.rawSyncTexBytes,
            });
            if (!early.isDraft) {
              isDraftPdf = false;
            }
          } else if (canPublishIntermediateLivePdf()) {
            earlyPdfPublished = true;
            publishPdfState({
              pdf: early.pdf,
              compileMsVal: early.compileMs,
              log: early.log,
              usedPrecompiled: Boolean(early.usedPrecompiledPreamble),
              startSyncTex: false,
            });
            if (!early.isDraft) {
              isDraftPdf = false;
            }
          }
        },
      });

      if (unmounted) {
        return;
      }

      const isLatestSeq = myCompileSeq === compileSeq;
      if (isLatestSeq) {
        isCompiling = false;
        inFlightCompileMeta = null;
      }

      if (!isLatestSeq || targetRevision !== sourceRevision) {
        if (res.success && res.pdf) {
          const sameCacheScope =
            startProjectGen === projectGeneration && startAuxGen === auxGeneration;
          const shouldFinalizeEarlyPublished =
            earlyPdfPublished &&
            sameCacheScope &&
            pdfRevision === targetRevision &&
            pdfEngine === activeEngine &&
            pdfBibBackend === activeBibBackend;
          const allowIntermediatePublish =
            !earlyPdfPublished && canPublishIntermediateLivePdf() && (!res.isDraft || livePreview);

          if (shouldFinalizeEarlyPublished || allowIntermediatePublish) {
            const intermediateNeedsFinalize = applyAuxAndFinalizeState(res, sameCacheScope);
            if (!earlyPdfPublished) {
              publishPdfState({
                pdf: res.pdf,
                compileMsVal: res.compileMs,
                log: res.log,
                usedPrecompiled: Boolean(res.usedPrecompiledPreamble),
                startSyncTex: false,
              });
            } else {
              compileMs = res.compileMs;
              usedPrecompiledPreamble = Boolean(res.usedPrecompiledPreamble);
            }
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
        const sameCacheScope =
          startProjectGen === projectGeneration && startAuxGen === auxGeneration;
        const needsFinalize = applyAuxAndFinalizeState(res, sameCacheScope);

        if (!earlyPdfPublished) {
          publishPdfState({
            pdf: res.pdf,
            compileMsVal: res.compileMs,
            log: res.log,
            usedPrecompiled: Boolean(res.usedPrecompiledPreamble),
            startSyncTex: false,
          });
        } else {
          compileMs = res.compileMs;
          usedPrecompiledPreamble = Boolean(res.usedPrecompiledPreamble);
        }

        if (!earlySyncTexStarted) {
          startSyncTexIndexing(
            res.rawSyncTexBytes,
            res.pdf,
            snap.result.lineMapText,
            snap.mainDir,
            targetRevision,
            pdfCompileId,
          );
        }

        isDraftPdf = needsFinalize;
        if (needsFinalize) {
          if (livePreview && autoCompile) {
            scheduleFinalizeCompile(LIVE_FINALIZE_IDLE_MS);
          } else if (autoCompile) {
            scheduleAutoCompile(0, 'auto');
          }
        } else {
          clearFinalizeTimer();
        }
      } else {
        if (res.usedCachedAux && logIndicatesAuxError(res.log) && effectiveOrigin === 'live-draft') {
          if (startProjectGen === projectGeneration && startAuxGen === auxGeneration) {
            invalidateAuxCache();
          }
          void runCompileNow(livePreview ? 'live-finalize' : 'auto');
          return;
        }
        compileError = res.errorMessage ?? 'LaTeX compilation failed';
        const transient = Boolean(
          (effectiveOrigin === 'live-draft' || effectiveOrigin === 'live-finalize') &&
            livePreview &&
            latestPdfBytes !== null,
        );
        if (latestPdfBytes === null) {
          compileMs = res.compileMs;
          isDraftPdf = false;
          usedPrecompiledPreamble = false;
        }
        liveErrorLabel = classifyLiveCompileError({
          errorMessage: compileError,
          diagnostics: res.diagnostics,
          rawLog: res.log,
          origin: effectiveOrigin,
          failureKind: res.failureKind,
        });
        if (transient) {
          isTransientLiveError = true;
        } else {
          isTransientLiveError = false;
          diagnosticsOpen = true;
        }
      }
    } catch (err) {
      if (unmounted || myCompileSeq !== compileSeq) {
        return;
      }
      isCompiling = false;
      inFlightCompileMeta = null;
      if (targetRevision !== sourceRevision) {
        return;
      }
      compileError = err instanceof Error ? err.message : String(err);
      const transient = Boolean(
        (effectiveOrigin === 'live-draft' || effectiveOrigin === 'live-finalize') &&
          livePreview &&
          latestPdfBytes !== null,
      );
      if (latestPdfBytes === null) {
        compileMs = null;
        isDraftPdf = false;
        usedPrecompiledPreamble = false;
      }
      liveErrorLabel = classifyLiveCompileError({
        errorMessage: compileError,
        diagnostics: [],
        rawLog: '',
        origin: effectiveOrigin,
        fromException: true,
        failureKind: 'worker',
      });
      if (transient) {
        isTransientLiveError = true;
      } else {
        isTransientLiveError = false;
        diagnosticsOpen = true;
      }
    }
  }

  function cancelCompile(): void {
    cancelEpoch += 1;
    autoEpoch += 1;
    clearCompileTimer();
    clearFinalizeTimer();
    cancelPendingCursorFollow();
    abortPendingSyncTex();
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
        if (stage === 'idle' || stage === 'error') {
          texReady = false;
        } else if (stage === 'ready') {
          texReady = true;
        }
      });
      if (unmounted) return;
      texReady = true;
      initInFlight = false;

      const pending = pendingCompileAfterInit;
      pendingCompileAfterInit = null;
      if (!pending || pending.cancelEpoch !== cancelEpoch) {
        return;
      }
      if (pending.origin === 'manual') {
        void runCompileNow('manual');
      } else if (autoCompile && pending.autoEpoch === autoEpoch) {
        void runCompileNow(pending.origin);
      }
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

  onMount(() => {
    supportedEngines = texCompiler.supportedEngines();
    if (!supportedEngines.includes(engine) && supportedEngines.length > 0) {
      engine = supportedEngines[0];
    }

    const mediaQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    const onMediaChange = (e: MediaQueryListEvent) => {
      systemDark = e.matches;
    };
    mediaQuery?.addEventListener('change', onMediaChange);

    void diffClient
      .version()
      .then((ver) => {
        if (!unmounted) wasmVersion = ver;
      })
      .catch(() => {
        // Version query is informational only
      });

    // Run initial WASM diff immediately on mount and initialize BusyTeX in parallel
    void runDiffNow({ kind: 'auto-immediate' });
    void initBusyTex();

    return () => {
      unmounted = true;
      mediaQuery?.removeEventListener('change', onMediaChange);
      clearDiffTimer();
      clearCompileTimer();
      clearFinalizeTimer();
      clearCursorFollowTimer();
      abortPendingSyncTex();
      clearSyncFeedback();
      diffClient.dispose();
      texCompiler.dispose();
    };
  });

  type Side = 'old' | 'new';

  function getProject(side: Side): ProjectTree {
    return side === 'old' ? oldProject : newProject;
  }

  function setProject(side: Side, next: ProjectTree): void {
    if (side === 'old') {
      oldProject = next;
    } else {
      newProject = next;
    }
  }

  function getProjectKey(side: Side): number {
    return side === 'old' ? oldProjectKey : newProjectKey;
  }

  function bumpProjectKey(side: Side): void {
    if (side === 'old') {
      oldProjectKey += 1;
    } else {
      newProjectKey += 1;
    }
  }

  function nextImportGen(side: Side): number {
    if (side === 'old') {
      oldImportGen += 1;
      return oldImportGen;
    }
    newImportGen += 1;
    return newImportGen;
  }

  function getImportGen(side: Side): number {
    return side === 'old' ? oldImportGen : newImportGen;
  }

  function bumpEditGen(side: Side): void {
    if (side === 'old') {
      oldEditGen += 1;
    } else {
      newEditGen += 1;
    }
  }

  function getEditGen(side: Side): number {
    return side === 'old' ? oldEditGen : newEditGen;
  }

  function getActiveFile(side: Side): string {
    return side === 'old' ? oldActiveFile : newActiveFile;
  }

  function setActiveFile(side: Side, path: string): void {
    if (side === 'old') {
      oldActiveFile = path;
    } else {
      newActiveFile = path;
    }
  }

  function setImportError(side: Side, err: string | null): void {
    if (side === 'old') {
      oldImportError = err;
    } else {
      newImportError = err;
    }
  }

  function setImportNotice(side: Side, notice: string | null): void {
    if (side === 'old') {
      oldImportNotice = notice;
    } else {
      newImportNotice = notice;
    }
  }

  function markCustomProjectMutation(): void {
    selectedPresetId = CUSTOM_PRESET_ID;
    sourceRevision += 1;
  }

  function handleEditText(side: Side, path: string, nextText: string): boolean {
    const proj = getProject(side);
    const nextFiles: ProjectFile[] = proj.files.map((f) =>
      f.path === path ? { ...f, kind: 'text', text: nextText } : f,
    );

    try {
      validateProjectLimits(nextFiles);
    } catch (err) {
      setImportError(side, err instanceof Error ? err.message : String(err));
      return false;
    }

    bumpEditGen(side);
    setProject(side, {
      ...proj,
      files: nextFiles,
    });
    markCustomProjectMutation();
    if (livePreview) {
      clearFinalizeTimer();
      scheduleDiff(LIVE_DIFF_DEBOUNCE_MS, {
        kind: 'live-draft',
        delayMs: LIVE_DRAFT_COMPILE_DEBOUNCE_MS,
      });
    } else {
      scheduleDiff(DIFF_DEBOUNCE_MS, {
        kind: 'auto-debounced',
        delayMs: COMPILE_DEBOUNCE_MS,
      });
    }
    return true;
  }

  function handleAddFile(
    side: Side,
    newFile: ProjectFile,
    expectedProjectKey?: number,
    expectedExistingFile?: ProjectFile | null,
  ): void {
    if (expectedProjectKey !== undefined && expectedProjectKey !== getProjectKey(side)) {
      return;
    }
    const proj = getProject(side);
    const currentExisting = proj.files.find((f) => f.path === newFile.path) ?? null;
    if (expectedExistingFile !== undefined && currentExisting !== expectedExistingFile) {
      return;
    }
    const exists = currentExisting !== null;
    const normalizedFile: ProjectFile =
      newFile.kind === 'binary'
        ? {
            path: newFile.path,
            kind: 'binary',
            bytes: newFile.bytes ? new Uint8Array(newFile.bytes) : new Uint8Array(),
          }
        : {
            path: newFile.path,
            kind: 'text',
            text: newFile.text ?? '',
          };
    const nextFiles = exists
      ? proj.files.map((f) => (f.path === normalizedFile.path ? normalizedFile : f))
      : [...proj.files, normalizedFile];

    try {
      validateProjectLimits(nextFiles);
    } catch (err) {
      setImportError(side, err instanceof Error ? err.message : String(err));
      return;
    }

    bumpEditGen(side);
    setProject(side, {
      ...proj,
      files: nextFiles,
    });
    setActiveFile(side, normalizedFile.path);
    markCustomProjectMutation();
    invalidateAuxCache();
    void runDiffNow({ kind: 'auto-immediate' });
  }

  function handleDeleteFile(side: Side, path: string): void {
    const proj = getProject(side);
    if (path === proj.mainFile || proj.files.length <= 1) return;

    bumpEditGen(side);
    const nextFiles = proj.files.filter((f) => f.path !== path);
    setProject(side, {
      ...proj,
      files: nextFiles,
    });
    if (getActiveFile(side) === path) {
      setActiveFile(side, proj.mainFile);
    }
    markCustomProjectMutation();
    invalidateAuxCache();
    void runDiffNow({ kind: 'auto-immediate' });
  }

  function handleSetMainFile(side: Side, path: string): void {
    const proj = getProject(side);
    if (!proj.files.some((f) => f.path === path)) return;

    bumpEditGen(side);
    setProject(side, {
      ...proj,
      mainFile: path,
    });
    setActiveFile(side, path);
    markCustomProjectMutation();
    invalidateAuxCache();
    void runDiffNow({ kind: 'auto-immediate' });
  }

  function handleReplaceBinaryFile(
    side: Side,
    path: string,
    bytes: Uint8Array,
    expectedProjectKey?: number,
    expectedTargetFile?: ProjectFile,
  ): void {
    if (expectedProjectKey !== undefined && expectedProjectKey !== getProjectKey(side)) {
      return;
    }
    const proj = getProject(side);
    const currentTarget = proj.files.find((f) => f.path === path && f.kind === 'binary');
    if (!currentTarget || (expectedTargetFile && currentTarget !== expectedTargetFile)) {
      return;
    }
    // Immutable buffer replacement: never mutate an existing ProjectFile.bytes in place
    const immutableBytes = new Uint8Array(bytes);
    const nextFiles: ProjectFile[] = proj.files.map((f) =>
      f.path === path
        ? {
            path: f.path,
            kind: 'binary',
            bytes: immutableBytes,
          }
        : f,
    );

    try {
      validateProjectLimits(nextFiles);
    } catch (err) {
      setImportError(side, err instanceof Error ? err.message : String(err));
      return;
    }

    bumpEditGen(side);
    setProject(side, {
      ...proj,
      files: nextFiles,
    });
    markCustomProjectMutation();
    void runDiffNow({ kind: 'auto-immediate' });
  }

  function applyImportedResult(side: Side, imported: ImportUploadResult): void {
    let replacedWholeProject = false;
    let changed = false;

    if (imported.mode === 'archive' && imported.tree) {
      validateProjectLimits(imported.tree.files);
      setProject(side, imported.tree);
      setActiveFile(side, imported.tree.mainFile);
      bumpProjectKey(side);
      replacedWholeProject = true;
      changed = true;
    } else if (imported.mode === 'files' && imported.addedFiles && imported.addedFiles.length > 0) {
      const current = getProject(side);
      const firstAdded = imported.addedFiles[0];
      const isSingleTexUpload =
        imported.addedFiles.length === 1 &&
        firstAdded.kind === 'text' &&
        /\.(tex|ltx)$/i.test(firstAdded.path);

      if (current.files.length === 1 && isSingleTexUpload) {
        validateProjectLimits([firstAdded]);
        // Single .tex dropped onto a single-file project replaces it cleanly
        setProject(side, {
          mainFile: firstAdded.path,
          files: [firstAdded],
          sourceLabel: imported.label ?? firstAdded.path,
        });
        setActiveFile(side, firstAdded.path);
        bumpProjectKey(side);
        replacedWholeProject = true;
        changed = true;
      } else {
        // Add or update uploaded files inside the existing project tree, enforcing aggregate project limits
        const merged = [...current.files];
        for (const added of imported.addedFiles) {
          const idx = merged.findIndex((f) => f.path === added.path);
          if (idx >= 0) {
            merged[idx] = added;
          } else {
            merged.push(added);
          }
        }
        validateProjectLimits(merged);
        setProject(side, {
          ...current,
          files: merged,
        });
        setActiveFile(side, firstAdded.path);
        changed = true;
      }
    }

    setImportNotice(side, formatSkippedFilesNotice(imported.skippedFiles));

    if (changed) {
      bumpEditGen(side);
      markCustomProjectMutation();
      if (replacedWholeProject) {
        clearCompilationOutputs();
      } else {
        invalidateAuxCache();
      }
      void runDiffNow({ kind: 'auto-immediate' });
    }
  }

  async function handleImportFiles(side: Side, files: FileList | File[]): Promise<void> {
    const myGen = nextImportGen(side);
    const startEditGen = getEditGen(side);
    setImportError(side, null);
    setImportNotice(side, null);
    try {
      const imported = await importUploadedFiles(files);
      if (unmounted || myGen !== getImportGen(side)) return;
      if (startEditGen !== getEditGen(side)) {
        setImportNotice(
          side,
          'Upload skipped because the project was edited while unpacking. Re-upload to apply it.',
        );
        return;
      }
      applyImportedResult(side, imported);
    } catch (err) {
      if (unmounted || myGen !== getImportGen(side)) return;
      if (startEditGen !== getEditGen(side)) return;
      setImportError(side, err instanceof Error ? err.message : String(err));
    }
  }

  async function handleImportDataTransfer(side: Side, dt: DataTransfer): Promise<void> {
    const myGen = nextImportGen(side);
    const startEditGen = getEditGen(side);
    setImportError(side, null);
    setImportNotice(side, null);
    try {
      const imported = await importDroppedDataTransfer(dt);
      if (unmounted || myGen !== getImportGen(side)) return;
      if (startEditGen !== getEditGen(side)) {
        setImportNotice(
          side,
          'Dropped upload skipped because the project was edited while unpacking. Drop again to apply it.',
        );
        return;
      }
      applyImportedResult(side, imported);
    } catch (err) {
      if (unmounted || myGen !== getImportGen(side)) return;
      if (startEditGen !== getEditGen(side)) return;
      setImportError(side, err instanceof Error ? err.message : String(err));
    }
  }

  function handleSelectPreset(presetId: string): void {
    const preset = DEMO_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;

    syncRequestSeq += 1;
    // Invalidate any in-flight imports and reset editor states for both sides
    oldImportGen += 1;
    newImportGen += 1;
    oldEditGen += 1;
    newEditGen += 1;
    oldProjectKey += 1;
    newProjectKey += 1;

    selectedPresetId = preset.id;
    oldProject = cloneProjectTree(preset.oldProject);
    newProject = cloneProjectTree(preset.newProject);
    oldActiveFile = preset.oldProject.mainFile;
    newActiveFile = preset.newProject.mainFile;
    oldImportError = null;
    newImportError = null;
    oldImportNotice = null;
    newImportNotice = null;
    options = {
      ...DEFAULT_DIFF_OPTIONS,
      ...preset.defaultOptions,
    };

    sourceRevision += 1;
    clearCompilationOutputs();

    // Immediate diff; auto-compile runs only when Auto PDF is enabled
    void runDiffNow({ kind: 'auto-immediate' });
  }

  function handleUpdateOption<K extends keyof DiffOptions>(key: K, value: DiffOptions[K]): void {
    options = {
      ...options,
      [key]: value,
    };
    sourceRevision += 1;
    if (key === 'flatten') {
      invalidateAuxCache();
    }

    const isTextColorInput = key === 'addColor' || key === 'delColor';
    if (isTextColorInput) {
      void runDiffNow({
        kind: 'auto-debounced',
        delayMs: COLOR_COMPILE_DEBOUNCE_MS,
      });
    } else {
      void runDiffNow({
        kind: 'auto-immediate',
      });
    }
  }

  function handleSelectEngine(nextEngine: EngineKind): void {
    engine = nextEngine;
    if (autoCompile) {
      scheduleAutoCompile(0);
    }
  }

  function handleSelectBibBackend(nextBackend: BibBackend): void {
    bibBackend = nextBackend;
    if (autoCompile) {
      scheduleAutoCompile(0);
    }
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
      cancelPendingCursorFollow();
      if (isTransientLiveError && compileError) {
        isTransientLiveError = false;
      }
      if (pendingCompileAfterInit?.origin !== 'manual') {
        pendingCompileAfterInit = null;
      }
    }
  }

  function handleToggleLivePreview(enabled: boolean): void {
    livePreview = enabled;
    if (enabled) {
      autoCompile = true;
      const loc = newEditorRef?.getCursorLocation() ?? null;
      if (loc && loc.path === newActiveFile) {
        liveCursorTarget = loc;
      } else {
        liveCursorTarget = null;
      }
      if (isPdfStale || !latestPdfBytes || (isDraftPdf && compileError)) {
        pendingFollowAfterCompile = liveFollowCursor && liveCursorTarget !== null;
        scheduleAutoCompile(0, isDraftPdf && compileError ? 'live-finalize' : 'live-draft');
      } else if (isDraftPdf) {
        pendingFollowAfterCompile = liveFollowCursor && liveCursorTarget !== null;
        scheduleAutoCompile(0, 'live-finalize');
      } else if (
        liveFollowCursor &&
        liveCursorTarget &&
        isSourceSyncReady &&
        outputTab !== 'source'
      ) {
        void runGentleCursorFollow(
          liveCursorTarget.path,
          liveCursorTarget.line,
          liveCursorTarget.column,
        );
      }
    } else {
      clearFinalizeTimer();
      cancelPendingCursorFollow();
      if (isTransientLiveError && compileError) {
        isTransientLiveError = false;
      }
      if (isDraftPdf && autoCompile && !compileError) {
        scheduleAutoCompile(0, 'auto');
      }
    }
  }

  function handleToggleLiveFollow(enabled: boolean): void {
    liveFollowCursor = enabled;
    if (!enabled) {
      cancelPendingCursorFollow();
      return;
    }
    if (livePreview && isSourceSyncReady && outputTab !== 'source') {
      const loc =
        (liveCursorTarget?.path === newActiveFile ? liveCursorTarget : null) ??
        newEditorRef?.getCursorLocation() ??
        null;
      if (loc && loc.path === newActiveFile) {
        liveCursorTarget = loc;
        void runGentleCursorFollow(loc.path, loc.line, loc.column);
      }
    }
  }

  function handleSelectNewFile(path: string): void {
    newActiveFile = path;
    liveCursorTarget = null;
    cancelPendingCursorFollow();
  }

  function triggerBlobDownload(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function downloadDiffTex(): void {
    if (!diffProjectSnapshot || diffError || diffRevision !== sourceRevision) return;
    const blob = new Blob([diffProjectSnapshot.result.text], {
      type: 'application/x-tex;charset=utf-8',
    });
    triggerBlobDownload(blob, 'diff.tex');
  }

  function downloadProjectZip(): void {
    const snap = diffProjectSnapshot;
    if (!snap || diffError || diffRevision !== sourceRevision) return;

    const texSources = collectTexSourcesForBib(snap);
    const bibOverrides = new Map<string, string>();
    for (const item of supplementBibFiles(snap.oldSnap, snap.newSnap, texSources)) {
      bibOverrides.set(item.path, item.content);
    }

    const filesMap = new Map<string, ProjectFile>();
    for (const f of snap.newSnap.files) {
      if (f.kind === 'text') {
        filesMap.set(f.path, {
          path: f.path,
          kind: 'text',
          text: bibOverrides.get(f.path) ?? f.text ?? '',
        });
      } else {
        filesMap.set(f.path, {
          path: f.path,
          kind: 'binary',
          bytes: f.bytes ?? new Uint8Array(),
        });
      }
    }

    for (const [bibPath, bibContent] of bibOverrides.entries()) {
      if (!filesMap.has(bibPath)) {
        filesMap.set(bibPath, {
          path: bibPath,
          kind: 'text',
          text: bibContent,
        });
      }
    }

    const preBbl = resolvePregeneratedMainBbl(snap, bibBackend);
    if (preBbl && !hasPathOrPrefixCollision(filesMap.keys(), preBbl.outputBblPath)) {
      filesMap.set(preBbl.outputBblPath, {
        path: preBbl.outputBblPath,
        kind: 'text',
        text: preBbl.content,
      });
    }

    for (const img of snap.result.oldImages) {
      const imgPath = snap.mainDir ? `${snap.mainDir}/${img.path}` : img.path;
      if (hasPathOrPrefixCollision(filesMap.keys(), imgPath)) {
        continue;
      }
      filesMap.set(imgPath, {
        path: imgPath,
        kind: 'binary',
        bytes: img.bytes,
      });
    }

    const diffPath = snap.mainDir ? `${snap.mainDir}/${snap.outputName}` : snap.outputName;
    filesMap.set(diffPath, {
      path: diffPath,
      kind: 'text',
      text: snap.result.compilableText,
    });

    const zipBytes = createZipArchive({
      mainFile: diffPath,
      files: Array.from(filesMap.values()),
    });
    const blob = new Blob([new Uint8Array(zipBytes)], { type: 'application/zip' });
    triggerBlobDownload(blob, 'difftexr-project.zip');
  }

  function downloadDiffPdf(): void {
    if (!latestPdfBytes) return;
    const safeBuffer = new Uint8Array(latestPdfBytes);
    const blob = new Blob([safeBuffer], { type: 'application/pdf' });
    triggerBlobDownload(blob, 'diff.pdf');
  }

  function resolveDiagnosticTarget(
    rawFile: string | null,
    line: number,
  ): ResolvedDiagnosticTarget | null {
    if (!Number.isFinite(line) || line < 1 || rawFile === null) {
      return null;
    }

    const cleaned = rawFile.trim().replace(/^"+|"+$/g, '').replace(/\\/g, '/');
    if (!cleaned) {
      return null;
    }

    const canonical = collapseRelativePath('', cleaned);
    if (!canonical) {
      return null;
    }

    const mainDir = getMainDir(newProject.mainFile);
    const outName = activeOutputName;
    const generatedDiffPath = mainDir ? `${mainDir}/${outName}` : outName;
    if (canonical === generatedDiffPath) {
      return {
        kind: 'diff-source',
        line,
        label: `${generatedDiffPath}:${line}`,
      };
    }

    for (const f of newProject.files) {
      if (f.kind === 'text' && f.path === canonical) {
        return {
          kind: 'project-file',
          path: f.path,
          line,
          label: `${f.path}:${line}`,
        };
      }
    }

    // Unknown or non-editable location (e.g. TeX Live package, generated .aux, missing file): not clickable
    return null;
  }

  function resolveJumpTargetInfo(file: string | null, line: number): DiagnosticJumpInfo | null {
    const resolved = resolveDiagnosticTarget(file, line);
    if (!resolved) return null;
    return {
      label: resolved.label,
      hint: resolved.kind === 'diff-source' ? 'Diff →' : 'Jump →',
    };
  }

  async function jumpToLocation(file: string | null, line: number): Promise<void> {
    const resolved = resolveDiagnosticTarget(file, line);
    if (!resolved) {
      return;
    }

    cancelPendingCursorFollow();
    const mySyncSeq = ++syncRequestSeq;
    pdfPreviewRef?.cancelPendingSyncScroll();

    if (resolved.kind === 'diff-source') {
      if (outputTab === 'pdf') {
        outputTab = 'source';
      }
      await tick();
      if (unmounted || mySyncSeq !== syncRequestSeq) return;
      await diffSourceRef?.scrollToLine(resolved.line, true);
      return;
    }

    newActiveFile = resolved.path;
    await tick();
    if (unmounted || mySyncSeq !== syncRequestSeq) return;
    newEditorRef?.scrollToLine(resolved.line);
  }

  function getLineText(text: string | undefined, line: number): string {
    if (!text || !Number.isFinite(line) || line < 1) return '';
    const lines = text.split(/\r\n|\r|\n/);
    return lines[Math.floor(line) - 1] ?? '';
  }

  function getProjectDeclaredLengthInfo(
    files: ReadonlyArray<ProjectTree['files'][number]>,
    mainFile: string,
    targetPath: string,
    targetLine?: number,
  ): { declaredLengthMacros?: Set<string>; declaredGlueMacros?: Set<string>; isFleqn?: boolean } {
    const textFiles = files
      .filter((f) => f.kind === 'text' && typeof f.text === 'string')
      .map((f) => ({ path: f.path, text: f.text ?? '' }));
    const info = extractProjectDeclaredLengthInfo(textFiles, mainFile, targetPath, targetLine);
    return {
      declaredLengthMacros:
        textFiles.length > 1 || info.declaredLengthMacros.size > 0
          ? info.declaredLengthMacros
          : undefined,
      declaredGlueMacros: info.declaredGlueMacros.size > 0 ? info.declaredGlueMacros : undefined,
      isFleqn: info.isFleqn ? true : undefined,
    };
  }

  function getProjectDeclaredLengthMacros(
    files: ReadonlyArray<ProjectTree['files'][number]>,
    mainFile: string,
    targetPath: string,
    targetLine?: number,
  ): Set<string> | undefined {
    return getProjectDeclaredLengthInfo(files, mainFile, targetPath, targetLine)
      .declaredLengthMacros;
  }

  function overlayProjectTextFiles(
    files: ReadonlyArray<ProjectTree['files'][number]>,
    targetPath: string,
    text: string,
  ): ProjectTree['files'] {
    let replaced = false;
    const out = files.map((f) => {
      if (f.path === targetPath) {
        replaced = true;
        return { path: targetPath, kind: 'text' as const, text };
      }
      return f;
    });
    if (!replaced) {
      out.push({ path: targetPath, kind: 'text' as const, text });
    }
    return out;
  }

  function resolveForwardMatchContext(
    index: SyncTexIndex,
    filePath: string,
    fileText: string | undefined,
    line: number,
    column: number,
    declaredLengthMacros?: ReadonlySet<string>,
  ): {
    match: SyncTexForwardMatch;
    lineText: string;
    cursorCol: number;
    refineOpts?: ForwardRefineOptions;
  } | null {
    const displayBlock = fileText ? findEnclosingDisplayMathBlock(fileText, line) : null;
    if (displayBlock && fileText) {
      const lines = fileText.split(/\r\n|\r|\n/);
      const startLineText = lines[displayBlock.startLine - 1] ?? '';
      const skipStartLine =
        displayBlock.endLine > displayBlock.startLine && isPureMathDelimiterLine(startLineText);
      const match =
        forwardSyncLineRange(
          index,
          filePath,
          line,
          displayBlock.startLine,
          displayBlock.endLine,
          { skipStartLine },
        ) ?? forwardSync(index, filePath, line);
      if (!match) return null;

      const blockAnalysis = analyzeDisplayMathBlock(
        lines,
        displayBlock.startLine,
        displayBlock.endLine,
        { envName: displayBlock.envName, declaredLengthMacros },
      );
      const logicalRows = collectDisplayMathLogicalRows(
        lines,
        displayBlock.startLine,
        displayBlock.endLine,
        blockAnalysis,
      );
      const clampedLine = Math.max(1, Math.floor(line));
      const { blockLineIndex, blockLineCount } = resolveDisplayMathRowOrdinal(
        logicalRows,
        clampedLine,
        column,
      );
      const maskedLine =
        blockAnalysis.byLine.get(clampedLine)?.maskedText ?? (lines[clampedLine - 1] ?? '');
      const lineSharedByRows =
        logicalRows.filter((r) => r.lines.includes(clampedLine)).length > 1;
      const activeSeg = lineSharedByRows
        ? logicalRows[blockLineIndex]?.segments.find((s) => s.line === clampedLine)
        : undefined;

      return {
        match,
        lineText: activeSeg ? maskedLine.slice(activeSeg.startCol, activeSeg.endCol) : maskedLine,
        cursorCol: activeSeg
          ? Math.max(
              0,
              Math.min(column - activeSeg.startCol, activeSeg.endCol - activeSeg.startCol),
            )
          : column,
        refineOpts: {
          mathMode: true,
          initialInMath:
            clampedLine > displayBlock.startLine || Boolean(activeSeg && activeSeg.startCol > 0),
          blockLineIndex,
          blockLineCount,
          allowEquationTags: displayBlockCanHaveTags(
            displayBlock.envName,
            blockAnalysis.hasExplicitTag,
          ),
          explicitTagLabels:
            blockAnalysis.explicitTagLabels.size > 0
              ? blockAnalysis.explicitTagLabels
              : undefined,
          declaredLengthMacros,
        },
      };
    }

    const match = forwardSync(index, filePath, line);
    if (!match) return null;
    const targetLine = match.exact ? line : match.matchedLine;
    const targetCol = match.matchedLine === line ? column : 0;
    return {
      match,
      lineText: getLineText(fileText, targetLine),
      cursorCol: targetCol,
      refineOpts: declaredLengthMacros ? { declaredLengthMacros } : undefined,
    };
  }

  async function resolveRefinedForwardTarget(
    match: SyncTexForwardMatch,
    sourceLineText: string,
    cursorCol: number,
    opts?: ForwardRefineOptions,
    gentle = false,
  ): Promise<RefinedForwardTarget | null> {
    const ctx = await pdfPreviewRef?.getPageTextContext(match.page, { gentle });
    if (!ctx?.baseViewport || match.rects.length === 0) {
      return null;
    }
    const vpRects = match.rects.map((r) =>
      syncTexRectToViewportRect(r, ctx.baseViewport!, ctx.mediaBox),
    );
    return refineForwardSyncTarget(vpRects, ctx.textData, sourceLineText, cursorCol, opts);
  }

  async function handleForwardSyncFromNew(
    path: string,
    line: number,
    column = 0,
  ): Promise<void> {
    cancelPendingCursorFollow();
    const mySyncSeq = ++syncRequestSeq;
    pdfPreviewRef?.cancelPendingSyncScroll();
    if (!latestPdfBytes) {
      showSyncNotice('Compile PDF first for SyncTeX');
      return;
    }
    if (isPdfStale || pdfRevision !== sourceRevision) {
      showSyncNotice('Source changed since last compile — recompile for SyncTeX');
      return;
    }
    if (pdfLoadedCompileId <= 0 || pdfLoadedCompileId !== pdfCompileId || !sourceSyncTexIndex) {
      showSyncNotice('SyncTeX is not ready yet');
      return;
    }
    const targetPdfId = pdfCompileId;
    const fileText = newProject.files.find((f) => f.path === path && f.kind === 'text')?.text;
    const declaredLengthMacros = getProjectDeclaredLengthMacros(
      newProject.files,
      newProject.mainFile,
      path,
      line,
    );
    const fwdCtx = resolveForwardMatchContext(
      sourceSyncTexIndex,
      path,
      fileText,
      line,
      column,
      declaredLengthMacros,
    );
    if (!fwdCtx) {
      showSyncNotice(`No PDF location for ${path}:${line}`);
      return;
    }
    const { match, lineText, cursorCol, refineOpts } = fwdCtx;

    if (outputTab === 'source') {
      outputTab = 'pdf';
      await tick();
    }
    if (
      unmounted ||
      mySyncSeq !== syncRequestSeq ||
      pdfCompileId !== targetPdfId ||
      isPdfStale ||
      pdfLoadedCompileId !== targetPdfId
    ) {
      return;
    }
    const refined = await resolveRefinedForwardTarget(match, lineText, cursorCol, refineOpts);
    if (
      unmounted ||
      mySyncSeq !== syncRequestSeq ||
      pdfCompileId !== targetPdfId ||
      isPdfStale ||
      pdfLoadedCompileId !== targetPdfId
    ) {
      return;
    }

    const fallbackRects = match.rects.slice(0, 1);
    flashPdfHighlight({
      page: match.page,
      viewportRect: refined?.viewportRect,
      caret: refined?.caret,
      rects: fallbackRects,
    });
    showSyncNotice(
      match.exact || refined?.matchedWord
        ? `${path}:${line} → p.${match.page}`
        : `${path}:${line} (≈${match.matchedLine}) → p.${match.page}`,
    );
    await pdfPreviewRef?.scrollToSyncTarget(match.page, fallbackRects, targetPdfId, {
      viewportRect: refined?.viewportRect,
      isCurrent: () => !unmounted && mySyncSeq === syncRequestSeq,
    });
  }

  async function handleForwardSyncFromDiff(compiledLine: number, column = 0): Promise<void> {
    cancelPendingCursorFollow();
    const mySyncSeq = ++syncRequestSeq;
    pdfPreviewRef?.cancelPendingSyncScroll();
    if (!latestPdfBytes) {
      showSyncNotice('Compile PDF first for SyncTeX');
      return;
    }
    if (isPdfStale || pdfRevision !== sourceRevision || diffRevision !== pdfRevision) {
      showSyncNotice('Diff or source changed — recompile for SyncTeX');
      return;
    }
    if (
      pdfLoadedCompileId <= 0 ||
      pdfLoadedCompileId !== pdfCompileId ||
      !diffSyncTexIndex ||
      !syncTexDiffPath
    ) {
      showSyncNotice('SyncTeX is not ready yet');
      return;
    }
    const targetPdfId = pdfCompileId;
    const diffText = diffProjectSnapshot?.result.compilableText;
    const diffDeclaredLengthMacros =
      diffText !== undefined
        ? getProjectDeclaredLengthMacros(
            overlayProjectTextFiles(
              diffProjectSnapshot?.newSnap.files ?? newProject.files,
              syncTexDiffPath,
              diffText,
            ),
            syncTexDiffPath,
            syncTexDiffPath,
            compiledLine,
          )
        : undefined;
    const fwdCtx = resolveForwardMatchContext(
      diffSyncTexIndex,
      syncTexDiffPath,
      diffText,
      compiledLine,
      column,
      diffDeclaredLengthMacros,
    );
    if (!fwdCtx) {
      showSyncNotice(`No PDF location for ${syncTexDiffPath}:${compiledLine}`);
      return;
    }
    const { match, lineText, cursorCol, refineOpts } = fwdCtx;

    if (outputTab === 'source') {
      outputTab = 'pdf';
      await tick();
    }
    if (
      unmounted ||
      mySyncSeq !== syncRequestSeq ||
      pdfCompileId !== targetPdfId ||
      isPdfStale ||
      diffRevision !== pdfRevision ||
      pdfLoadedCompileId !== targetPdfId
    ) {
      return;
    }
    const refined = await resolveRefinedForwardTarget(match, lineText, cursorCol, refineOpts);
    if (
      unmounted ||
      mySyncSeq !== syncRequestSeq ||
      pdfCompileId !== targetPdfId ||
      isPdfStale ||
      diffRevision !== pdfRevision ||
      pdfLoadedCompileId !== targetPdfId
    ) {
      return;
    }

    const fallbackRects = match.rects.slice(0, 1);
    flashPdfHighlight({
      page: match.page,
      viewportRect: refined?.viewportRect,
      caret: refined?.caret,
      rects: fallbackRects,
    });
    showSyncNotice(
      match.exact || refined?.matchedWord
        ? `${syncTexDiffPath}:${compiledLine} → p.${match.page}`
        : `${syncTexDiffPath}:${compiledLine} (≈${match.matchedLine}) → p.${match.page}`,
    );
    await pdfPreviewRef?.scrollToSyncTarget(match.page, fallbackRects, targetPdfId, {
      viewportRect: refined?.viewportRect,
      isCurrent: () => !unmounted && mySyncSeq === syncRequestSeq,
    });
  }

  function isOutputSourceTab(): boolean {
    return outputTab === 'source';
  }

  async function runGentleCursorFollow(
    path: string,
    line: number,
    column = 0,
  ): Promise<void> {
    if (
      !livePreview ||
      !liveFollowCursor ||
      path !== newActiveFile ||
      !latestPdfBytes ||
      isPdfStale ||
      pdfRevision !== sourceRevision ||
      pdfLoadedCompileId <= 0 ||
      pdfLoadedCompileId !== pdfCompileId ||
      !sourceSyncTexIndex ||
      isOutputSourceTab()
    ) {
      return;
    }
    const myFollowSeq = ++followSeq;
    const mySyncSeq = ++syncRequestSeq;
    const targetPdfId = pdfCompileId;
    const fileText = newProject.files.find((f) => f.path === path && f.kind === 'text')?.text;
    const declaredLengthMacros = getProjectDeclaredLengthMacros(
      newProject.files,
      newProject.mainFile,
      path,
      line,
    );
    const fwdCtx = resolveForwardMatchContext(
      sourceSyncTexIndex,
      path,
      fileText,
      line,
      column,
      declaredLengthMacros,
    );
    if (!fwdCtx) return;
    const { match, lineText, cursorCol, refineOpts } = fwdCtx;

    const refined = await resolveRefinedForwardTarget(
      match,
      lineText,
      cursorCol,
      refineOpts,
      true,
    );
    if (
      unmounted ||
      myFollowSeq !== followSeq ||
      mySyncSeq !== syncRequestSeq ||
      path !== newActiveFile ||
      pdfCompileId !== targetPdfId ||
      pdfLoadedCompileId !== targetPdfId ||
      isPdfStale ||
      !livePreview ||
      !liveFollowCursor ||
      isOutputSourceTab()
    ) {
      return;
    }

    const fallbackRects = match.rects.slice(0, 1);
    flashPdfHighlight({
      page: match.page,
      viewportRect: refined?.viewportRect,
      caret: refined?.caret,
      rects: fallbackRects,
      subtle: true,
    });
    await pdfPreviewRef?.scrollToSyncTarget(match.page, fallbackRects, targetPdfId, {
      gentle: true,
      viewportRect: refined?.viewportRect,
      isCurrent: () => !unmounted && myFollowSeq === followSeq && mySyncSeq === syncRequestSeq,
    });
  }

  function handleNewCursorChange(
    path: string,
    line: number,
    column: number,
    fromEdit: boolean,
  ): void {
    if (path !== newActiveFile) {
      return;
    }
    liveCursorTarget = { path, line, column };
    if (!livePreview || !liveFollowCursor) {
      return;
    }
    if (fromEdit) {
      pendingFollowAfterCompile = true;
      clearCursorFollowTimer();
      return;
    }
    clearCursorFollowTimer();
    if (outputTab === 'source') {
      return;
    }
    if (!isSourceSyncReady) {
      pendingFollowAfterCompile = true;
      return;
    }
    pendingFollowAfterCompile = false;
    cursorFollowTimer = setTimeout(() => {
      cursorFollowTimer = undefined;
      if (
        !unmounted &&
        livePreview &&
        liveFollowCursor &&
        isSourceSyncReady &&
        outputTab !== 'source' &&
        path === newActiveFile &&
        liveCursorTarget?.path === path &&
        liveCursorTarget?.line === line &&
        liveCursorTarget?.column === column
      ) {
        void runGentleCursorFollow(path, line, column);
      }
    }, LIVE_CURSOR_FOLLOW_DEBOUNCE_MS);
  }

  async function commitDiffInverseJump(
    diffMatch: SyncTexInverseMatch,
    refined: RefinedInverseTarget,
    page: number,
    mySyncSeq: number,
  ): Promise<void> {
    flashPdfHighlight({
      page,
      viewportRect: refined.clickedWordRect,
      caret: refined.clickedCaret,
      rects: diffMatch.rect ? [diffMatch.rect] : [],
    });
    showSyncNotice(
      refined.matchQuality === 'exact'
        ? `${diffMatch.file}:${refined.line}`
        : `${diffMatch.file}:≈${refined.line}`,
    );
    if (outputTab === 'pdf') {
      outputTab = 'source';
    }
    await tick();
    if (unmounted || mySyncSeq !== syncRequestSeq) return;
    await diffSourceRef?.scrollToLine(refined.line, true, {
      fromCol: refined.fromCol,
      toCol: refined.toCol,
      cursorCol: refined.cursorCol,
    });
  }

  async function handleInverseSync(payload: PdfInverseSyncPayload): Promise<void> {
    const { page, xPt, yPt, vpX, vpY, fromKeyboard } = payload;
    cancelPendingCursorFollow();
    const mySyncSeq = ++syncRequestSeq;
    pdfPreviewRef?.cancelPendingSyncScroll();
    if (!isPdfSyncReady) {
      showSyncNotice(
        isPdfStale || pdfRevision !== sourceRevision
          ? 'Source changed since last compile — recompile for SyncTeX'
          : 'SyncTeX is not ready yet',
      );
      return;
    }

    const targetPdfId = pdfCompileId;
    const editableNewFiles = new Set(
      newProject.files.filter((f) => f.kind === 'text').map((f) => f.path),
    );
    const invOpts = fromKeyboard ? { fallbackAnyOnPage: true } : undefined;

    const srcMatch =
      isSourceSyncReady && sourceSyncTexIndex
        ? inverseSync(sourceSyncTexIndex, page, xPt, yPt, editableNewFiles, invOpts)
        : null;
    const diffMatch =
      isDiffSyncReady && diffSyncTexIndex
        ? inverseSync(
            diffSyncTexIndex,
            page,
            xPt,
            yPt,
            syncTexDiffPath ? new Set([syncTexDiffPath]) : undefined,
            invOpts,
          )
        : null;

    if (!srcMatch && !diffMatch) {
      showSyncNotice('No SyncTeX mapping here');
      return;
    }

    const ctx = await pdfPreviewRef?.getPageTextContext(page);
    if (
      unmounted ||
      mySyncSeq !== syncRequestSeq ||
      !isPdfSyncReady ||
      pdfCompileId !== targetPdfId ||
      pdfLoadedCompileId !== targetPdfId
    ) {
      return;
    }

    const refineDiffMatchTarget = (dm: SyncTexInverseMatch) => {
      const targetDiffText = diffProjectSnapshot?.result.compilableText ?? '';
      const diffPageLines = diffSyncTexIndex
        ? getFileLinesOnPage(diffSyncTexIndex, dm.file, page)
        : undefined;
      const diffLineRects =
        diffSyncTexIndex && ctx?.baseViewport
          ? getSyncTexLineRectsOnPage(diffSyncTexIndex, dm.file, dm.line, page).map((r) =>
              syncTexRectToViewportRect(r, ctx.baseViewport!, ctx.mediaBox),
            )
          : undefined;
      const diffDeclaredLengthInfo = getProjectDeclaredLengthInfo(
        overlayProjectTextFiles(
          diffProjectSnapshot?.newSnap.files ?? newProject.files,
          dm.file,
          targetDiffText,
        ),
        dm.file,
        dm.file,
        dm.line,
      );
      return refineInverseSyncTarget(
        ctx?.textData ?? null,
        vpX,
        vpY,
        targetDiffText,
        dm.line,
        {
          fromKeyboard,
          pageDisplayLines: diffPageLines,
          declaredLengthMacros: diffDeclaredLengthInfo.declaredLengthMacros,
          declaredGlueMacros: diffDeclaredLengthInfo.declaredGlueMacros,
          isFleqn: diffDeclaredLengthInfo.isFleqn,
          syncTexLineRects: diffLineRects,
          getSyncTexLinePages: diffSyncTexIndex
            ? (ln: number) => getSyncTexLinePages(diffSyncTexIndex, dm.file, ln)
            : undefined,
        },
      );
    };

    if (srcMatch) {
      const targetText =
        newProject.files.find((f) => f.path === srcMatch.file && f.kind === 'text')?.text ?? '';
      const srcPageLines = sourceSyncTexIndex
        ? getFileLinesOnPage(sourceSyncTexIndex, srcMatch.file, page)
        : undefined;
      const srcLineRects =
        sourceSyncTexIndex && ctx?.baseViewport
          ? getSyncTexLineRectsOnPage(sourceSyncTexIndex, srcMatch.file, srcMatch.line, page).map(
              (r) => syncTexRectToViewportRect(r, ctx.baseViewport!, ctx.mediaBox),
            )
          : undefined;
      const srcDeclaredLengthInfo = getProjectDeclaredLengthInfo(
        newProject.files,
        newProject.mainFile,
        srcMatch.file,
        srcMatch.line,
      );
      const refined = refineInverseSyncTarget(
        ctx?.textData ?? null,
        vpX,
        vpY,
        targetText,
        srcMatch.line,
        {
          fromKeyboard,
          pageDisplayLines: srcPageLines,
          declaredLengthMacros: srcDeclaredLengthInfo.declaredLengthMacros,
          declaredGlueMacros: srcDeclaredLengthInfo.declaredGlueMacros,
          isFleqn: srcDeclaredLengthInfo.isFleqn,
          syncTexLineRects: srcLineRects,
          getSyncTexLinePages: sourceSyncTexIndex
            ? (ln: number) => getSyncTexLinePages(sourceSyncTexIndex, srcMatch.file, ln)
            : undefined,
        },
      );

      if (refined.matchQuality !== 'exact' && diffMatch) {
        const diffRefined = refineDiffMatchTarget(diffMatch);
        const diffLexicallyBetter =
          diffRefined.matchQuality === 'exact' ||
          (diffRefined.matchedWord && !refined.matchedWord) ||
          (!srcMatch.exact && diffMatch.exact && refined.matchQuality === 'fallback');
        if (diffLexicallyBetter) {
          await commitDiffInverseJump(diffMatch, diffRefined, page, mySyncSeq);
          return;
        }
      }

      flashPdfHighlight({
        page,
        viewportRect: refined.clickedWordRect,
        caret: refined.clickedCaret,
        rects: srcMatch.rect ? [srcMatch.rect] : [],
      });
      showSyncNotice(
        refined.matchQuality === 'exact'
          ? `${srcMatch.file}:${refined.line}`
          : `${srcMatch.file}:≈${refined.line}`,
      );
      newActiveFile = srcMatch.file;
      await tick();
      if (unmounted || mySyncSeq !== syncRequestSeq) return;
      newEditorRef?.scrollToLine(refined.line, {
        fromCol: refined.fromCol,
        toCol: refined.toCol,
        cursorCol: refined.cursorCol,
      });
      return;
    }

    if (diffMatch) {
      const diffRefined = refineDiffMatchTarget(diffMatch);
      await commitDiffInverseJump(diffMatch, diffRefined, page, mySyncSeq);
    }
  }
</script>

<div class="workbench">
  <Toolbar
    presets={DEMO_PRESETS}
    {selectedPresetId}
    {options}
    {wasmVersion}
    {isDiffing}
    {diffError}
    {diffMs}
    {compileMs}
    {busyTexStage}
    {isCompiling}
    {engine}
    {supportedEngines}
    {bibBackend}
    {autoCompile}
    {livePreview}
    {isDraftPdf}
    {usedPrecompiledPreamble}
    canDownloadTex={hasFreshDiff}
    canDownloadZip={hasFreshDiff}
    canDownloadPdf={Boolean(latestPdfBytes)}
    {isPdfStale}
    theme={effectiveTheme}
    onselectPreset={handleSelectPreset}
    onupdateOption={handleUpdateOption}
    onselectEngine={handleSelectEngine}
    onselectBibBackend={handleSelectBibBackend}
    ontoggleAutoCompile={handleToggleAutoCompile}
    ontoggleLivePreview={handleToggleLivePreview}
    oncompile={() => void runCompileNow('manual')}
    oncancelCompile={cancelCompile}
    ondownloadTex={downloadDiffTex}
    ondownloadZip={downloadProjectZip}
    ondownloadPdf={downloadDiffPdf}
    ontoggleTheme={toggleTheme}
  />

  <main class="workspace">
    <!-- Left Column: Old & New Project Editors -->
    <section class="editors-column" aria-label="Source LaTeX Editors">
      <div class="column-bar">
        <span class="column-heading">Input Documents</span>
        <div class="layout-switch" role="group" aria-label="Editor layout">
          <button
            type="button"
            class="ctrl-btn compact"
            class:active={editorLayout === 'stacked'}
            aria-pressed={editorLayout === 'stacked'}
            onclick={() => (editorLayout = 'stacked')}
          >
            Stacked
          </button>
          <button
            type="button"
            class="ctrl-btn compact"
            class:active={editorLayout === 'side-by-side'}
            aria-pressed={editorLayout === 'side-by-side'}
            onclick={() => (editorLayout = 'side-by-side')}
          >
            Side-by-Side
          </button>
        </div>
      </div>

      <div class="editors-grid" class:side-by-side={editorLayout === 'side-by-side'}>
        <EditorPane
          title="Old .tex"
          subtitle="baseline"
          project={oldProject}
          projectKey={oldProjectKey}
          activeFilePath={oldActiveFile}
          theme={effectiveTheme}
          testId="old-editor-pane"
          importError={oldImportError}
          importNotice={oldImportNotice}
          onclearImportError={() => (oldImportError = null)}
          onclearImportNotice={() => (oldImportNotice = null)}
          onselectFile={(path) => (oldActiveFile = path)}
          oneditText={(path, text) => handleEditText('old', path, text)}
          onaddFile={(file, expectedKey, expectedExisting) =>
            handleAddFile('old', file, expectedKey, expectedExisting)}
          ondeleteFile={(path) => handleDeleteFile('old', path)}
          onsetMainFile={(path) => handleSetMainFile('old', path)}
          onreplaceBinaryFile={(path, bytes, expectedKey, expectedTarget) =>
            handleReplaceBinaryFile('old', path, bytes, expectedKey, expectedTarget)}
          onimportFiles={(files) => void handleImportFiles('old', files)}
          onimportDataTransfer={(dt) => void handleImportDataTransfer('old', dt)}
        />
        <EditorPane
          bind:this={newEditorRef}
          title="New .tex"
          subtitle="revised"
          project={newProject}
          projectKey={newProjectKey}
          activeFilePath={newActiveFile}
          theme={effectiveTheme}
          testId="new-editor-pane"
          canSyncToPdf={isSourceSyncReady}
          importError={newImportError}
          importNotice={newImportNotice}
          onclearImportError={() => (newImportError = null)}
          onclearImportNotice={() => (newImportNotice = null)}
          onselectFile={(path) => handleSelectNewFile(path)}
          oneditText={(path, text) => handleEditText('new', path, text)}
          onsyncToPdf={(path, line, column) => void handleForwardSyncFromNew(path, line, column)}
          oncursorChange={(path, line, column, fromEdit) =>
            handleNewCursorChange(path, line, column, fromEdit)}
          onaddFile={(file, expectedKey, expectedExisting) =>
            handleAddFile('new', file, expectedKey, expectedExisting)}
          ondeleteFile={(path) => handleDeleteFile('new', path)}
          onsetMainFile={(path) => handleSetMainFile('new', path)}
          onreplaceBinaryFile={(path, bytes, expectedKey, expectedTarget) =>
            handleReplaceBinaryFile('new', path, bytes, expectedKey, expectedTarget)}
          onimportFiles={(files) => void handleImportFiles('new', files)}
          onimportDataTransfer={(dt) => void handleImportDataTransfer('new', dt)}
        />
      </div>
    </section>

    <!-- Right Column: Rendered PDF & Diff Source -->
    <section class="output-column" aria-label="Diff Output">
      <div class="column-bar">
        <div class="output-tabs" role="group" aria-label="Output view">
          <button
            type="button"
            aria-pressed={outputTab === 'pdf'}
            class="ctrl-btn compact"
            class:active={outputTab === 'pdf'}
            data-testid="tab-pdf"
            onclick={() => (outputTab = 'pdf')}
          >
            Rendered PDF
          </button>
          <button
            type="button"
            aria-pressed={outputTab === 'source'}
            class="ctrl-btn compact"
            class:active={outputTab === 'source'}
            data-testid="tab-diff-source"
            onclick={() => (outputTab = 'source')}
          >
            Diff Source
          </button>
          <button
            type="button"
            aria-pressed={outputTab === 'split'}
            class="ctrl-btn compact hide-narrow"
            class:active={outputTab === 'split'}
            data-testid="tab-split-output"
            onclick={() => (outputTab = 'split')}
          >
            Split
          </button>
        </div>

        <div class="output-badges">
          <div class="synctex-live-region" role="status" aria-live="polite" aria-atomic="true">
            {#if syncNotice}
              <span class="pill info mono" data-testid="synctex-notice">
                {syncNotice}
              </span>
            {/if}
          </div>
          {#if isPdfStale}
            <span
              class="pill warn"
              data-testid="pdf-out-of-date-badge"
              title="Source or options changed since the last successful PDF compilation"
            >
              Out of date
            </span>
          {/if}
          {#if diffResult?.isFragment}
            <span
              class="pill info"
              data-testid="fragment-pill"
              title="Document fragment wrapped for PDF preview"
            >
              Fragment wrapped
            </span>
          {/if}
        </div>
      </div>

      <div class="output-panes" class:split-output={outputTab === 'split'}>
        <div class="output-card" hidden={outputTab === 'source'}>
          <PdfPreview
            bind:this={pdfPreviewRef}
            pdfData={latestPdfBytes}
            pdfId={pdfCompileId}
            {busyTexStage}
            {busyTexDetail}
            {isCompiling}
            {compileError}
            isStale={isPdfStale}
            visible={outputTab === 'pdf' || outputTab === 'split'}
            hasSyncTex={isPdfSyncReady}
            {livePreview}
            {liveFollowCursor}
            {isDraftPdf}
            {isTransientLiveError}
            {liveErrorLabel}
            pageMediaBoxes={syncTexPageMediaBoxes}
            mediaBoxesIncomplete={syncTexMediaBoxesIncomplete}
            syncHighlight={pdfSyncHighlight}
            onopenDiagnostics={() => (diagnosticsOpen = true)}
            onretryCompile={() => void runCompileNow('manual')}
            ontoggleLiveFollow={handleToggleLiveFollow}
            onpdfLoaded={(id) => (pdfLoadedCompileId = id)}
            oninverseSync={(payload) => void handleInverseSync(payload)}
          />
        </div>

        <div class="output-card" hidden={outputTab === 'pdf'}>
          <DiffSourcePane
            bind:this={diffSourceRef}
            diffText={diffResult?.text ?? ''}
            compilableText={diffResult?.compilableText ?? ''}
            isFragment={diffResult?.isFragment ?? false}
            wrapperHeaderLines={diffResult?.wrapperHeaderLines ?? 0}
            mainFileName={newProject.mainFile}
            outputFileName={activeOutputName}
            theme={effectiveTheme}
            visible={outputTab === 'source' || outputTab === 'split'}
            canSyncToPdf={isDiffSyncReady}
            onsyncToPdf={(line, column) => void handleForwardSyncFromDiff(line, column)}
          />
        </div>
      </div>
    </section>
  </main>

  <DiagnosticsPanel
    open={diagnosticsOpen}
    {diagnostics}
    flattenWarnings={diffResult?.flattenWarnings ?? []}
    {rewrittenLog}
    {rawLog}
    outputFileName={activeOutputName}
    ontoggleOpen={() => (diagnosticsOpen = !diagnosticsOpen)}
    onjumpToLocation={(file, line) => void jumpToLocation(file, line)}
    resolveJumpTarget={resolveJumpTargetInfo}
  />
</div>

<style>
  .workbench {
    display: flex;
    flex-direction: column;
    height: 100dvh;
    width: 100%;
    overflow: hidden;
    background: var(--bg);
  }

  .workspace {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(340px, 1fr) minmax(360px, 1.08fr);
    gap: 10px;
    padding: 8px 10px;
  }

  .editors-column,
  .output-column {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    gap: 6px;
  }

  .column-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 26px;
    padding: 0 2px;
    flex-shrink: 0;
  }

  .column-heading {
    font-size: 11.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
  }

  .layout-switch,
  .output-tabs,
  .output-badges,
  .synctex-live-region {
    display: flex;
    align-items: center;
    gap: 5px;
  }

  .ctrl-btn.compact {
    height: 24px;
    padding: 0 8px;
    font-size: 12px;
  }

  .editors-grid {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-rows: 1fr 1fr;
    gap: 8px;
  }

  .editors-grid.side-by-side {
    grid-template-rows: 1fr;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }

  .output-panes {
    flex: 1;
    min-height: 0;
    display: flex;
    gap: 8px;
  }

  .output-panes.split-output {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }

  .output-card {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--surface);
    border: 1px solid var(--rule);
    border-radius: 8px;
    overflow: hidden;
  }

  @media (max-width: 980px) {
    .workbench {
      height: auto;
      min-height: 100dvh;
      overflow: visible;
    }

    .workspace {
      grid-template-columns: 1fr;
      flex: none;
    }

    .editors-grid {
      min-height: 520px;
    }

    .editors-grid.side-by-side {
      grid-template-columns: 1fr;
      grid-template-rows: 1fr 1fr;
    }

    .output-panes {
      min-height: 540px;
    }

    .output-panes.split-output {
      grid-template-columns: 1fr;
    }

    .hide-narrow {
      display: none;
    }
  }
</style>
