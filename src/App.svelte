<script lang="ts">
  import { onMount } from 'svelte';
  import Toolbar from './components/Toolbar.svelte';
  import EditorPane from './components/EditorPane.svelte';
  import PdfPreview from './components/PdfPreview.svelte';
  import DiffSourcePane from './components/DiffSourcePane.svelte';
  import DiagnosticsPanel, { type DiagnosticJumpInfo } from './components/DiagnosticsPanel.svelte';
  import {
    importDroppedDataTransfer,
    importUploadedFiles,
    validateProjectLimits,
    type ImportUploadResult,
  } from './lib/archive';
  import { createCompileSession } from './lib/compile-session.svelte.ts';
  import { DEMO_PRESETS } from './lib/examples';
  import { LIVE_DIFF_DEBOUNCE_MS, LIVE_DRAFT_COMPILE_DEBOUNCE_MS } from './lib/live-preview';
  import {
    buildProjectZipBytes,
    cloneProjectTree,
    formatSkippedFilesNotice,
    resolveDiagnosticTarget,
  } from './lib/project-ops.ts';
  import { createSyncTexCoordinator } from './lib/synctex-coordinator.svelte.ts';
  import {
    DEFAULT_DIFF_OPTIONS,
    type DiffOptions,
    type ProjectFile,
    type ProjectTree,
  } from './lib/types';

  const THEME_STORAGE_KEY = 'difftexr-theme';
  const CUSTOM_PRESET_ID = 'custom';
  const DIFF_DEBOUNCE_MS = 150;
  const COMPILE_DEBOUNCE_MS = 800;
  const COLOR_COMPILE_DEBOUNCE_MS = 450;

  type Side = 'old' | 'new';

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
  let sourceRevision = $state(1);

  // Layout state
  let editorLayout = $state<'stacked' | 'side-by-side'>('stacked');
  let outputTab = $state<'pdf' | 'source' | 'split'>('pdf');
  let diagnosticsOpen = $state(false);

  let newEditorRef = $state<ReturnType<typeof EditorPane> | undefined>(undefined);
  let diffSourceRef = $state<ReturnType<typeof DiffSourcePane> | undefined>(undefined);
  let pdfPreviewRef = $state<ReturnType<typeof PdfPreview> | undefined>(undefined);

  let oldImportGen = 0;
  let newImportGen = 0;
  let oldEditGen = 0;
  let newEditGen = 0;
  let unmounted = false;

  const compileSession = createCompileSession({
    getOldProject: () => oldProject,
    getNewProject: () => newProject,
    getOptions: () => options,
    getSourceRevision: () => sourceRevision,
    onBeforeCompile: () => syncCoordinator.abortPendingSyncTex(),
    onPdfPublished: (event) => syncCoordinator.onPdfPublished(event),
    onStartSyncTex: (event) =>
      syncCoordinator.startSyncTexIndexing(
        event.rawSyncTexBytes,
        event.pdf,
        event.lineMapText,
        event.mainDir,
        event.targetRevision,
        event.pdfCompileId,
      ),
    onOutputsCleared: () => syncCoordinator.resetForClearedOutputs(),
    onCompileCancelled: () => {
      syncCoordinator.cancelPendingCursorFollow();
      syncCoordinator.abortPendingSyncTex();
    },
    onCancelPendingCursorFollow: () => syncCoordinator.cancelPendingCursorFollow(),
    onOpenDiagnostics: () => {
      diagnosticsOpen = true;
    },
  });

  const syncCoordinator = createSyncTexCoordinator({
    getSourceRevision: () => sourceRevision,
    getDiffRevision: () => compileSession.diffRevision,
    getPdfRevision: () => compileSession.pdfRevision,
    getPdfCompileId: () => compileSession.pdfCompileId,
    getPdfLoadedCompileId: () => compileSession.pdfLoadedCompileId,
    getIsPdfStale: () => compileSession.isPdfStale,
    getLatestPdfBytes: () => compileSession.latestPdfBytes,
    getLivePreview: () => compileSession.livePreview,
    getDiffProjectSnapshot: () => compileSession.diffProjectSnapshot,
    getNewProject: () => newProject,
    getNewActiveFile: () => newActiveFile,
    setNewActiveFile: (path) => {
      newActiveFile = path;
    },
    getOutputTab: () => outputTab,
    setOutputTab: (tab) => {
      outputTab = tab;
    },
    getNewEditorRef: () => newEditorRef,
    getDiffSourceRef: () => diffSourceRef,
    getPdfPreviewRef: () => pdfPreviewRef,
    processSyncTex: (rawSyncTexBytes, lineMapText, mainDir, signal, pdfBytes) =>
      compileSession.processSyncTex(rawSyncTexBytes, lineMapText, mainDir, signal, pdfBytes),
  });
  syncCoordinator.attachEffects();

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

  onMount(() => {
    const mediaQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    const onMediaChange = (e: MediaQueryListEvent) => {
      systemDark = e.matches;
    };
    mediaQuery?.addEventListener('change', onMediaChange);

    compileSession.mount();

    return () => {
      unmounted = true;
      mediaQuery?.removeEventListener('change', onMediaChange);
      syncCoordinator.dispose();
      compileSession.dispose();
    };
  });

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
    if (compileSession.livePreview) {
      compileSession.clearFinalizeTimer();
      compileSession.scheduleDiff(LIVE_DIFF_DEBOUNCE_MS, {
        kind: 'live-draft',
        delayMs: LIVE_DRAFT_COMPILE_DEBOUNCE_MS,
      });
    } else {
      compileSession.scheduleDiff(DIFF_DEBOUNCE_MS, {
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
    compileSession.invalidateAuxCache();
    void compileSession.runDiffNow({ kind: 'auto-immediate' });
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
    compileSession.invalidateAuxCache();
    void compileSession.runDiffNow({ kind: 'auto-immediate' });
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
    compileSession.invalidateAuxCache();
    void compileSession.runDiffNow({ kind: 'auto-immediate' });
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
    void compileSession.runDiffNow({ kind: 'auto-immediate' });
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
        compileSession.clearCompilationOutputs();
      } else {
        compileSession.invalidateAuxCache();
      }
      void compileSession.runDiffNow({ kind: 'auto-immediate' });
    }
  }

  async function runSideImport(
    side: Side,
    staleNotice: string,
    importer: () => Promise<ImportUploadResult>,
  ): Promise<void> {
    const myGen = nextImportGen(side);
    const startEditGen = getEditGen(side);
    setImportError(side, null);
    setImportNotice(side, null);
    try {
      const imported = await importer();
      if (unmounted || myGen !== getImportGen(side)) return;
      if (startEditGen !== getEditGen(side)) {
        setImportNotice(side, staleNotice);
        return;
      }
      applyImportedResult(side, imported);
    } catch (err) {
      if (unmounted || myGen !== getImportGen(side)) return;
      if (startEditGen !== getEditGen(side)) return;
      setImportError(side, err instanceof Error ? err.message : String(err));
    }
  }

  function handleImportFiles(side: Side, files: FileList | File[]): Promise<void> {
    return runSideImport(
      side,
      'Upload skipped because the project was edited while unpacking. Re-upload to apply it.',
      () => importUploadedFiles(files),
    );
  }

  function handleImportDataTransfer(side: Side, dt: DataTransfer): Promise<void> {
    return runSideImport(
      side,
      'Dropped upload skipped because the project was edited while unpacking. Drop again to apply it.',
      () => importDroppedDataTransfer(dt),
    );
  }

  function handleSelectPreset(presetId: string): void {
    const preset = DEMO_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;

    syncCoordinator.bumpSyncRequestSeq();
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
    compileSession.clearCompilationOutputs();

    // Immediate diff; auto-compile runs only when Auto PDF is enabled
    void compileSession.runDiffNow({ kind: 'auto-immediate' });
  }

  function handleUpdateOption<K extends keyof DiffOptions>(key: K, value: DiffOptions[K]): void {
    options = {
      ...options,
      [key]: value,
    };
    sourceRevision += 1;
    if (key === 'flatten') {
      compileSession.invalidateAuxCache();
    }

    const isTextColorInput = key === 'addColor' || key === 'delColor';
    if (isTextColorInput) {
      void compileSession.runDiffNow({
        kind: 'auto-debounced',
        delayMs: COLOR_COMPILE_DEBOUNCE_MS,
      });
    } else {
      void compileSession.runDiffNow({
        kind: 'auto-immediate',
      });
    }
  }

  function handleToggleLivePreview(enabled: boolean): void {
    if (enabled) {
      syncCoordinator.captureLiveCursorTarget();
    }
    compileSession.setLivePreviewEnabled(enabled, {
      onBeforeSchedule: () => syncCoordinator.markPendingFollowOnLiveEnable(),
      onUpToDate: () => syncCoordinator.followCurrentCursorIfReady(),
    });
  }

  function handleSelectNewFile(path: string): void {
    newActiveFile = path;
    syncCoordinator.clearCursorTargetAndCancelFollow();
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
    const snap = compileSession.diffProjectSnapshot;
    if (!snap || compileSession.diffError || compileSession.diffRevision !== sourceRevision) return;
    const blob = new Blob([snap.result.text], {
      type: 'application/x-tex;charset=utf-8',
    });
    triggerBlobDownload(blob, 'diff.tex');
  }

  function downloadProjectZip(): void {
    const snap = compileSession.diffProjectSnapshot;
    if (!snap || compileSession.diffError || compileSession.diffRevision !== sourceRevision) return;
    const zipBytes = buildProjectZipBytes(snap, compileSession.bibBackend);
    const blob = new Blob([new Uint8Array(zipBytes)], { type: 'application/zip' });
    triggerBlobDownload(blob, 'difftexr-project.zip');
  }

  function downloadDiffPdf(): void {
    if (!compileSession.latestPdfBytes) return;
    const safeBuffer = new Uint8Array(compileSession.latestPdfBytes);
    const blob = new Blob([safeBuffer], { type: 'application/pdf' });
    triggerBlobDownload(blob, 'diff.pdf');
  }

  function resolveJumpTargetInfo(file: string | null, line: number): DiagnosticJumpInfo | null {
    const resolved = resolveDiagnosticTarget(file, line, {
      mainFile: newProject.mainFile,
      outputName: compileSession.activeOutputName,
      files: newProject.files,
    });
    if (!resolved) return null;
    return {
      label: resolved.label,
      hint: resolved.kind === 'diff-source' ? 'Diff →' : 'Jump →',
    };
  }

  async function jumpToLocation(file: string | null, line: number): Promise<void> {
    const resolved = resolveDiagnosticTarget(file, line, {
      mainFile: newProject.mainFile,
      outputName: compileSession.activeOutputName,
      files: newProject.files,
    });
    if (!resolved) return;
    await syncCoordinator.jumpToDiagnosticTarget(resolved);
  }
</script>

<div class="workbench">
  <Toolbar
    presets={DEMO_PRESETS}
    {selectedPresetId}
    {options}
    wasmVersion={compileSession.wasmVersion}
    isDiffing={compileSession.isDiffing}
    diffError={compileSession.diffError}
    diffMs={compileSession.diffMs}
    compileMs={compileSession.compileMs}
    busyTexStage={compileSession.busyTexStage}
    isCompiling={compileSession.isCompiling}
    engine={compileSession.engine}
    supportedEngines={compileSession.supportedEngines}
    bibBackend={compileSession.bibBackend}
    autoCompile={compileSession.autoCompile}
    livePreview={compileSession.livePreview}
    isDraftPdf={compileSession.isDraftPdf}
    usedPrecompiledPreamble={compileSession.usedPrecompiledPreamble}
    canDownloadTex={compileSession.hasFreshDiff}
    canDownloadZip={compileSession.hasFreshDiff}
    canDownloadPdf={Boolean(compileSession.latestPdfBytes)}
    isPdfStale={compileSession.isPdfStale}
    theme={effectiveTheme}
    onselectPreset={handleSelectPreset}
    onupdateOption={handleUpdateOption}
    onselectEngine={compileSession.handleSelectEngine}
    onselectBibBackend={compileSession.handleSelectBibBackend}
    ontoggleAutoCompile={compileSession.handleToggleAutoCompile}
    ontoggleLivePreview={handleToggleLivePreview}
    oncompile={() => void compileSession.runCompileNow('manual')}
    oncancelCompile={compileSession.cancelCompile}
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
          canSyncToPdf={syncCoordinator.isSourceSyncReady}
          importError={newImportError}
          importNotice={newImportNotice}
          onclearImportError={() => (newImportError = null)}
          onclearImportNotice={() => (newImportNotice = null)}
          onselectFile={(path) => handleSelectNewFile(path)}
          oneditText={(path, text) => handleEditText('new', path, text)}
          onsyncToPdf={(path, line, column) =>
            void syncCoordinator.handleForwardSyncFromNew(path, line, column)}
          oncursorChange={(path, line, column, fromEdit) =>
            syncCoordinator.handleNewCursorChange(path, line, column, fromEdit)}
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
            {#if syncCoordinator.syncNotice}
              <span class="pill info mono" data-testid="synctex-notice">
                {syncCoordinator.syncNotice}
              </span>
            {/if}
          </div>
          {#if compileSession.isPdfStale}
            <span
              class="pill warn"
              data-testid="pdf-out-of-date-badge"
              title="Source or options changed since the last successful PDF compilation"
            >
              Out of date
            </span>
          {/if}
          {#if compileSession.diffResult?.isFragment}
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
            pdfData={compileSession.latestPdfBytes}
            pdfId={compileSession.pdfCompileId}
            busyTexStage={compileSession.busyTexStage}
            busyTexDetail={compileSession.busyTexDetail}
            isCompiling={compileSession.isCompiling}
            compileError={compileSession.compileError}
            isStale={compileSession.isPdfStale}
            visible={outputTab === 'pdf' || outputTab === 'split'}
            hasSyncTex={syncCoordinator.isPdfSyncReady}
            livePreview={compileSession.livePreview}
            liveFollowCursor={syncCoordinator.liveFollowCursor}
            isDraftPdf={compileSession.isDraftPdf}
            isTransientLiveError={compileSession.isTransientLiveError}
            liveErrorLabel={compileSession.liveErrorLabel}
            pageMediaBoxes={syncCoordinator.syncTexPageMediaBoxes}
            mediaBoxesIncomplete={syncCoordinator.syncTexMediaBoxesIncomplete}
            syncHighlight={syncCoordinator.pdfSyncHighlight}
            onopenDiagnostics={() => (diagnosticsOpen = true)}
            onretryCompile={() => void compileSession.runCompileNow('manual')}
            ontoggleLiveFollow={syncCoordinator.handleToggleLiveFollow}
            onpdfLoaded={(id) => compileSession.markPdfLoaded(id)}
            oninverseSync={(payload) => void syncCoordinator.handleInverseSync(payload)}
          />
        </div>

        <div class="output-card" hidden={outputTab === 'pdf'}>
          <DiffSourcePane
            bind:this={diffSourceRef}
            diffText={compileSession.diffResult?.text ?? ''}
            compilableText={compileSession.diffResult?.compilableText ?? ''}
            isFragment={compileSession.diffResult?.isFragment ?? false}
            wrapperHeaderLines={compileSession.diffResult?.wrapperHeaderLines ?? 0}
            mainFileName={newProject.mainFile}
            outputFileName={compileSession.activeOutputName}
            theme={effectiveTheme}
            visible={outputTab === 'source' || outputTab === 'split'}
            canSyncToPdf={syncCoordinator.isDiffSyncReady}
            onsyncToPdf={(line, column) =>
              void syncCoordinator.handleForwardSyncFromDiff(line, column)}
          />
        </div>
      </div>
    </section>
  </main>

  <DiagnosticsPanel
    open={diagnosticsOpen}
    diagnostics={compileSession.diagnostics}
    flattenWarnings={compileSession.diffResult?.flattenWarnings ?? []}
    rewrittenLog={compileSession.rewrittenLog}
    rawLog={compileSession.rawLog}
    outputFileName={compileSession.activeOutputName}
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
