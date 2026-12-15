<script lang="ts">
  import { onMount, tick } from 'svelte';
  import Toolbar from './components/Toolbar.svelte';
  import EditorPane from './components/EditorPane.svelte';
  import PdfPreview from './components/PdfPreview.svelte';
  import DiffSourcePane from './components/DiffSourcePane.svelte';
  import DiagnosticsPanel from './components/DiagnosticsPanel.svelte';
  import { importUploadedFiles } from './lib/archive';
  import { DiffClient } from './lib/difftexr-client';
  import { TexCompiler } from './lib/busytex';
  import { DEMO_PRESETS } from './lib/examples';
  import {
    DEFAULT_DIFF_OPTIONS,
    type BusyTexStage,
    type Diagnostic,
    type DiffOptions,
    type DiffResult,
    type EngineKind,
    type ProjectFile,
    type ProjectTree,
  } from './lib/types';

  const THEME_STORAGE_KEY = 'difftexr-theme';
  const DIFF_DEBOUNCE_MS = 150;
  const COMPILE_DEBOUNCE_MS = 800;
  const COLOR_COMPILE_DEBOUNCE_MS = 450;

  function cloneProjectTree(tree: ProjectTree): ProjectTree {
    return {
      mainFile: tree.mainFile,
      sourceLabel: tree.sourceLabel,
      files: tree.files.map((f) => ({
        path: f.path,
        kind: f.kind,
        text: f.text,
        bytes: f.bytes ? new Uint8Array(f.bytes) : undefined,
      })),
    };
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

  // Project trees & diff options state
  let selectedPresetId = $state(initialPreset.id);
  let oldProject = $state<ProjectTree>(cloneProjectTree(initialPreset.oldProject));
  let newProject = $state<ProjectTree>(cloneProjectTree(initialPreset.newProject));
  let oldActiveFile = $state(initialPreset.oldProject.mainFile);
  let newActiveFile = $state(initialPreset.newProject.mainFile);
  let oldImportError = $state<string | null>(null);
  let newImportError = $state<string | null>(null);

  let options = $state<DiffOptions>({
    ...DEFAULT_DIFF_OPTIONS,
    ...initialPreset.defaultOptions,
  });

  // Layout state
  let editorLayout = $state<'stacked' | 'side-by-side'>('stacked');
  let outputTab = $state<'pdf' | 'source' | 'split'>('pdf');
  let diagnosticsOpen = $state(false);

  // Diff pipeline state
  let wasmVersion = $state<string | null>(null);
  let isDiffing = $state(false);
  let diffResult = $state<DiffResult | null>(null);
  let diffMs = $state<number | null>(null);
  let diffError = $state<string | null>(null);

  // BusyTeX compilation state
  let busyTexStage = $state<BusyTexStage>('idle');
  let busyTexDetail = $state('Starting BusyTeX worker…');
  let texReady = $state(false);
  let isCompiling = $state(false);
  let engine = $state<EngineKind>('pdflatex');
  let supportedEngines = $state<EngineKind[]>(['pdflatex']);
  let autoCompile = $state(true);

  let latestPdfBytes = $state<Uint8Array | null>(null);
  let compileMs = $state<number | null>(null);
  let compileError = $state<string | null>(null);
  let rawLog = $state('');
  let rewrittenLog = $state('');
  let diagnostics = $state<Diagnostic[]>([]);

  let newEditorRef = $state<ReturnType<typeof EditorPane> | undefined>(undefined);

  const diffClient = new DiffClient();
  const texCompiler = new TexCompiler();

  let diffSeq = 0;
  let compileSeq = 0;
  let unmounted = false;
  let compilePendingAfterInit = false;

  let diffTimer: ReturnType<typeof setTimeout> | undefined;
  let compileTimer: ReturnType<typeof setTimeout> | undefined;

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

  type PostDiffCompilePolicy =
    | { kind: 'none' }
    | { kind: 'immediate' }
    | { kind: 'debounced'; delayMs: number };

  async function runDiffNow(compilePolicy: PostDiffCompilePolicy): Promise<boolean> {
    clearDiffTimer();
    const mySeq = ++diffSeq;
    isDiffing = true;

    const oldSnap = cloneProjectTree(oldProject);
    const newSnap = cloneProjectTree(newProject);
    const optsSnap: DiffOptions = {
      ...options,
      textCommands: [...options.textCommands],
    };

    try {
      const res = await diffClient.diffProject(oldSnap, newSnap, optsSnap);
      if (unmounted || mySeq !== diffSeq) return false;

      diffResult = res;
      diffMs = res.diffMs;
      diffError = null;
      isDiffing = false;

      if (compilePolicy.kind === 'immediate') {
        scheduleCompile(0);
      } else if (compilePolicy.kind === 'debounced' && autoCompile) {
        scheduleCompile(compilePolicy.delayMs);
      }
      return true;
    } catch (err) {
      if (unmounted || mySeq !== diffSeq) return false;
      diffError = err instanceof Error ? err.message : String(err);
      isDiffing = false;
      clearCompileTimer();
      return false;
    }
  }

  function scheduleDiff(delayMs: number, compilePolicy: PostDiffCompilePolicy): void {
    clearDiffTimer();
    if (delayMs <= 0) {
      void runDiffNow(compilePolicy);
      return;
    }
    diffTimer = setTimeout(() => {
      diffTimer = undefined;
      void runDiffNow(compilePolicy);
    }, delayMs);
  }

  function scheduleCompile(delayMs: number): void {
    clearCompileTimer();
    if (delayMs <= 0) {
      void runCompileNow();
      return;
    }
    compileTimer = setTimeout(() => {
      compileTimer = undefined;
      void runCompileNow();
    }, delayMs);
  }

  async function runCompileNow(): Promise<void> {
    clearCompileTimer();

    // Flush any pending edit diff first so PDF never compiles stale LaTeX
    if (diffTimer !== undefined) {
      const ok = await runDiffNow({ kind: 'none' });
      if (!ok) return;
    }

    if (!diffResult || diffError) {
      return;
    }

    if (!texReady) {
      compilePendingAfterInit = true;
      if (busyTexStage === 'error') {
        void initBusyTex();
      }
      return;
    }

    const myCompileSeq = ++compileSeq;
    isCompiling = true;

    const currentDiff = diffResult;
    const currentNewProject = newProject;
    const sourceToCompile = currentDiff.compilableText;
    const lineMapText = currentDiff.lineMapText;
    const activeEngine = engine;

    const lastSlash = currentNewProject.mainFile.lastIndexOf('/');
    const mainDir = lastSlash >= 0 ? currentNewProject.mainFile.slice(0, lastSlash) : '';
    const mainTexPath = mainDir ? `${mainDir}/diff.tex` : 'diff.tex';

    const additionalFiles: Array<{ path: string; content: string | Uint8Array }> =
      currentNewProject.files.map((f) => ({
        path: f.path,
        content:
          f.kind === 'text'
            ? (f.text ?? '')
            : f.bytes
              ? new Uint8Array(f.bytes)
              : new Uint8Array(),
      }));

    for (const img of currentDiff.oldImages) {
      additionalFiles.push({
        path: mainDir ? `${mainDir}/${img.path}` : img.path,
        content: new Uint8Array(img.bytes),
      });
    }

    try {
      const res = await texCompiler.compile(sourceToCompile, {
        engine: activeEngine,
        mainTexPath,
        additionalFiles,
        lineMapText,
        rewriteLog: (raw, map) => diffClient.rewriteLog(raw, map),
      });

      if (unmounted || myCompileSeq !== compileSeq) {
        return;
      }

      isCompiling = false;
      compileMs = res.compileMs;
      rawLog = res.log;
      rewrittenLog = res.rewrittenLog;
      diagnostics = res.diagnostics;

      if (res.success && res.pdf) {
        latestPdfBytes = res.pdf;
        compileError = null;
      } else {
        compileError = res.errorMessage ?? 'LaTeX compilation failed';
        diagnosticsOpen = true;
      }
    } catch (err) {
      if (unmounted || myCompileSeq !== compileSeq) {
        return;
      }
      isCompiling = false;
      compileError = err instanceof Error ? err.message : String(err);
      diagnosticsOpen = true;
    }
  }

  async function initBusyTex(): Promise<void> {
    try {
      await texCompiler.init((stage, detail) => {
        if (unmounted) return;
        busyTexStage = stage;
        busyTexDetail = detail;
      });
      if (unmounted) return;
      texReady = true;
      if (compilePendingAfterInit || autoCompile) {
        compilePendingAfterInit = false;
        void runCompileNow();
      }
    } catch (err) {
      if (unmounted) return;
      busyTexStage = 'error';
      busyTexDetail = err instanceof Error ? err.message : String(err);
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
    void runDiffNow({ kind: 'immediate' });
    void initBusyTex();

    return () => {
      unmounted = true;
      mediaQuery?.removeEventListener('change', onMediaChange);
      clearDiffTimer();
      clearCompileTimer();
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

  function handleEditText(side: Side, path: string, nextText: string): void {
    const proj = getProject(side);
    setProject(side, {
      ...proj,
      files: proj.files.map((f) => (f.path === path ? { ...f, kind: 'text', text: nextText } : f)),
    });
    scheduleDiff(DIFF_DEBOUNCE_MS, {
      kind: 'debounced',
      delayMs: COMPILE_DEBOUNCE_MS,
    });
  }

  function handleAddFile(side: Side, newFile: ProjectFile): void {
    const proj = getProject(side);
    const exists = proj.files.some((f) => f.path === newFile.path);
    const nextFiles = exists
      ? proj.files.map((f) => (f.path === newFile.path ? newFile : f))
      : [...proj.files, newFile];

    setProject(side, {
      ...proj,
      files: nextFiles,
    });
    setActiveFile(side, newFile.path);
    void runDiffNow({ kind: autoCompile ? 'immediate' : 'none' });
  }

  function handleDeleteFile(side: Side, path: string): void {
    const proj = getProject(side);
    if (path === proj.mainFile || proj.files.length <= 1) return;

    const nextFiles = proj.files.filter((f) => f.path !== path);
    setProject(side, {
      ...proj,
      files: nextFiles,
    });
    if (getActiveFile(side) === path) {
      setActiveFile(side, proj.mainFile);
    }
    void runDiffNow({ kind: autoCompile ? 'immediate' : 'none' });
  }

  function handleSetMainFile(side: Side, path: string): void {
    const proj = getProject(side);
    if (!proj.files.some((f) => f.path === path)) return;

    setProject(side, {
      ...proj,
      mainFile: path,
    });
    setActiveFile(side, path);
    void runDiffNow({ kind: autoCompile ? 'immediate' : 'none' });
  }

  function handleReplaceBinaryFile(side: Side, path: string, bytes: Uint8Array): void {
    const proj = getProject(side);
    setProject(side, {
      ...proj,
      files: proj.files.map((f) =>
        f.path === path
          ? {
              path: f.path,
              kind: 'binary',
              bytes: new Uint8Array(bytes),
            }
          : f,
      ),
    });
    void runDiffNow({ kind: autoCompile ? 'immediate' : 'none' });
  }

  async function handleImportFiles(side: Side, files: FileList | File[]): Promise<void> {
    setImportError(side, null);
    try {
      const imported = await importUploadedFiles(files);
      if (unmounted) return;

      if (imported.mode === 'archive' && imported.tree) {
        setProject(side, imported.tree);
        setActiveFile(side, imported.tree.mainFile);
      } else if (imported.mode === 'files' && imported.addedFiles && imported.addedFiles.length > 0) {
        const current = getProject(side);
        const firstAdded = imported.addedFiles[0];
        const isSingleTexUpload =
          imported.addedFiles.length === 1 &&
          firstAdded.kind === 'text' &&
          /\.(tex|ltx)$/i.test(firstAdded.path);

        if (current.files.length === 1 && isSingleTexUpload) {
          // Single .tex dropped onto a single-file project replaces it cleanly
          setProject(side, {
            mainFile: firstAdded.path,
            files: [firstAdded],
            sourceLabel: imported.label ?? firstAdded.path,
          });
          setActiveFile(side, firstAdded.path);
        } else {
          // Add or update uploaded files inside the project tree
          const merged = [...current.files];
          for (const added of imported.addedFiles) {
            const idx = merged.findIndex((f) => f.path === added.path);
            if (idx >= 0) {
              merged[idx] = added;
            } else {
              merged.push(added);
            }
          }
          setProject(side, {
            ...current,
            files: merged,
          });
          setActiveFile(side, firstAdded.path);
        }
      }

      void runDiffNow({ kind: autoCompile ? 'immediate' : 'none' });
    } catch (err) {
      if (unmounted) return;
      setImportError(side, err instanceof Error ? err.message : String(err));
    }
  }

  function handleSelectPreset(presetId: string): void {
    const preset = DEMO_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;

    selectedPresetId = preset.id;
    oldProject = cloneProjectTree(preset.oldProject);
    newProject = cloneProjectTree(preset.newProject);
    oldActiveFile = preset.oldProject.mainFile;
    newActiveFile = preset.newProject.mainFile;
    oldImportError = null;
    newImportError = null;
    options = {
      ...DEFAULT_DIFF_OPTIONS,
      ...preset.defaultOptions,
    };

    // Immediate diff + immediate compile on preset switch
    void runDiffNow({ kind: 'immediate' });
  }

  function handleUpdateOption<K extends keyof DiffOptions>(key: K, value: DiffOptions[K]): void {
    options = {
      ...options,
      [key]: value,
    };

    const isTextColorInput = key === 'addColor' || key === 'delColor';
    if (isTextColorInput) {
      // Immediate WASM validation/diff; short debounce before PDF compile while typing color names
      void runDiffNow({
        kind: autoCompile ? 'debounced' : 'none',
        delayMs: COLOR_COMPILE_DEBOUNCE_MS,
      });
    } else {
      void runDiffNow({
        kind: autoCompile ? 'immediate' : 'none',
      });
    }
  }

  function handleSelectEngine(nextEngine: EngineKind): void {
    engine = nextEngine;
    if (autoCompile) {
      scheduleCompile(0);
    }
  }

  function handleToggleAutoCompile(enabled: boolean): void {
    autoCompile = enabled;
    if (enabled) {
      scheduleCompile(0);
    } else {
      clearCompileTimer();
    }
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
    if (!diffResult) return;
    const blob = new Blob([diffResult.text], {
      type: 'application/x-tex;charset=utf-8',
    });
    triggerBlobDownload(blob, 'diff.tex');
  }

  function downloadDiffPdf(): void {
    if (!latestPdfBytes) return;
    const safeBuffer = new Uint8Array(latestPdfBytes);
    const blob = new Blob([safeBuffer], { type: 'application/pdf' });
    triggerBlobDownload(blob, 'diff.pdf');
  }

  async function jumpToLocation(file: string | null, line: number): Promise<void> {
    if (file) {
      const normalized = file.replace(/^\.\/+/, '');
      const match = newProject.files.find(
        (f) => f.path === file || f.path === normalized,
      );
      if (match) {
        newActiveFile = match.path;
      } else if (normalized === 'new.tex' && newProject.files.length === 1) {
        newActiveFile = newProject.mainFile;
      }
    }
    await tick();
    newEditorRef?.scrollToLine(line);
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
    {autoCompile}
    canDownloadTex={Boolean(diffResult)}
    canDownloadPdf={Boolean(latestPdfBytes)}
    theme={effectiveTheme}
    onselectPreset={handleSelectPreset}
    onupdateOption={handleUpdateOption}
    onselectEngine={handleSelectEngine}
    ontoggleAutoCompile={handleToggleAutoCompile}
    oncompile={() => void runCompileNow()}
    ondownloadTex={downloadDiffTex}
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
            onclick={() => (editorLayout = 'stacked')}
          >
            Stacked
          </button>
          <button
            type="button"
            class="ctrl-btn compact"
            class:active={editorLayout === 'side-by-side'}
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
          activeFilePath={oldActiveFile}
          theme={effectiveTheme}
          testId="old-editor-pane"
          importError={oldImportError}
          onclearImportError={() => (oldImportError = null)}
          onselectFile={(path) => (oldActiveFile = path)}
          oneditText={(path, text) => handleEditText('old', path, text)}
          onaddFile={(file) => handleAddFile('old', file)}
          ondeleteFile={(path) => handleDeleteFile('old', path)}
          onsetMainFile={(path) => handleSetMainFile('old', path)}
          onreplaceBinaryFile={(path, bytes) => handleReplaceBinaryFile('old', path, bytes)}
          onimportFiles={(files) => void handleImportFiles('old', files)}
        />
        <EditorPane
          bind:this={newEditorRef}
          title="New .tex"
          subtitle="revised"
          project={newProject}
          activeFilePath={newActiveFile}
          theme={effectiveTheme}
          testId="new-editor-pane"
          importError={newImportError}
          onclearImportError={() => (newImportError = null)}
          onselectFile={(path) => (newActiveFile = path)}
          oneditText={(path, text) => handleEditText('new', path, text)}
          onaddFile={(file) => handleAddFile('new', file)}
          ondeleteFile={(path) => handleDeleteFile('new', path)}
          onsetMainFile={(path) => handleSetMainFile('new', path)}
          onreplaceBinaryFile={(path, bytes) => handleReplaceBinaryFile('new', path, bytes)}
          onimportFiles={(files) => void handleImportFiles('new', files)}
        />
      </div>
    </section>

    <!-- Right Column: Rendered PDF & Diff Source -->
    <section class="output-column" aria-label="Diff Output">
      <div class="column-bar">
        <div class="output-tabs" role="tablist" aria-label="Output view">
          <button
            type="button"
            role="tab"
            aria-selected={outputTab === 'pdf'}
            class="ctrl-btn compact"
            class:active={outputTab === 'pdf'}
            data-testid="tab-pdf"
            onclick={() => (outputTab = 'pdf')}
          >
            Rendered PDF
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={outputTab === 'source'}
            class="ctrl-btn compact"
            class:active={outputTab === 'source'}
            data-testid="tab-diff-source"
            onclick={() => (outputTab = 'source')}
          >
            Diff Source
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={outputTab === 'split'}
            class="ctrl-btn compact hide-narrow"
            class:active={outputTab === 'split'}
            data-testid="tab-split-output"
            onclick={() => (outputTab = 'split')}
          >
            Split
          </button>
        </div>

        {#if diffResult?.isFragment}
          <span class="pill info" data-testid="fragment-pill" title="Document fragment wrapped for PDF preview">
            Fragment wrapped
          </span>
        {/if}
      </div>

      <div class="output-panes" class:split-output={outputTab === 'split'}>
        <div
          class="output-card"
          hidden={outputTab === 'source'}
        >
          <PdfPreview
            pdfData={latestPdfBytes}
            {busyTexStage}
            {busyTexDetail}
            {isCompiling}
            {compileError}
            visible={outputTab === 'pdf' || outputTab === 'split'}
            onopenDiagnostics={() => (diagnosticsOpen = true)}
            onretryCompile={() => void runCompileNow()}
          />
        </div>

        <div
          class="output-card"
          hidden={outputTab === 'pdf'}
        >
          <DiffSourcePane
            diffText={diffResult?.text ?? ''}
            compilableText={diffResult?.compilableText ?? ''}
            isFragment={diffResult?.isFragment ?? false}
            wrapperHeaderLines={diffResult?.wrapperHeaderLines ?? 0}
            theme={effectiveTheme}
            visible={outputTab === 'source' || outputTab === 'split'}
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
    ontoggleOpen={() => (diagnosticsOpen = !diagnosticsOpen)}
    onjumpToLocation={(file, line) => void jumpToLocation(file, line)}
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
  .output-tabs {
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
    grid-template-columns: 1fr 1fr;
  }

  .output-panes {
    flex: 1;
    min-height: 0;
    display: flex;
    gap: 8px;
  }

  .output-panes.split-output {
    display: grid;
    grid-template-columns: 1fr 1fr;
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
