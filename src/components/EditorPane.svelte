<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { basicSetup } from 'codemirror';
  import { Annotation, Compartment, EditorState } from '@codemirror/state';
  import { EditorView } from '@codemirror/view';
  import { StreamLanguage } from '@codemirror/language';
  import { stex } from '@codemirror/legacy-modes/mode/stex';
  import { oneDark } from '@codemirror/theme-one-dark';
  import { normalizeProjectPath } from '../lib/archive';
  import type { ProjectFile, ProjectTree } from '../lib/types';
  import ProjectFileBar from './ProjectFileBar.svelte';

  interface Props {
    project: ProjectTree;
    activeFilePath: string;
    title: string;
    subtitle?: string;
    theme: 'light' | 'dark';
    testId?: string;
    importError?: string | null;
    onclearImportError?: () => void;
    onselectFile: (path: string) => void;
    oneditText: (path: string, nextText: string) => void;
    onaddFile: (file: ProjectFile) => void;
    ondeleteFile: (path: string) => void;
    onsetMainFile: (path: string) => void;
    onreplaceBinaryFile: (path: string, bytes: Uint8Array) => void;
    onimportFiles: (files: FileList | File[]) => void;
  }

  let {
    project,
    activeFilePath,
    title,
    subtitle = '',
    theme,
    testId = 'editor-pane',
    importError = null,
    onclearImportError,
    onselectFile,
    oneditText,
    onaddFile,
    ondeleteFile,
    onsetMainFile,
    onreplaceBinaryFile,
    onimportFiles,
  }: Props = $props();

  interface BibTexState {
    braceDepth: number;
    expectKey: boolean;
    inQuotes: boolean;
  }

  const stexLanguage = StreamLanguage.define(stex);

  const bibtexLanguage = StreamLanguage.define<BibTexState>({
    name: 'bibtex',
    startState: () => ({
      braceDepth: 0,
      expectKey: false,
      inQuotes: false,
    }),
    token(stream, state) {
      if (state.inQuotes) {
        while (!stream.eol()) {
          const ch = stream.next();
          if (ch === '\\') {
            stream.next();
          } else if (ch === '"') {
            state.inQuotes = false;
            break;
          }
        }
        return 'string';
      }

      if (stream.eatSpace()) return null;

      if (stream.peek() === '%') {
        stream.skipToEnd();
        return 'comment';
      }

      if (state.braceDepth === 0 && stream.match(/^@[a-zA-Z]+/)) {
        const entryType = stream.current().slice(1).toLowerCase();
        state.expectKey =
          entryType !== 'string' && entryType !== 'preamble' && entryType !== 'comment';
        return 'keyword';
      }

      const ch = stream.peek();
      if (ch === '{' || ch === '(') {
        stream.next();
        state.braceDepth += 1;
        return 'bracket';
      }
      if (ch === '}' || ch === ')') {
        stream.next();
        state.braceDepth = Math.max(0, state.braceDepth - 1);
        if (state.braceDepth === 0) {
          state.expectKey = false;
        }
        return 'bracket';
      }

      if (state.braceDepth === 1 && state.expectKey) {
        if (stream.match(/^[^,\s{}()]+/)) {
          state.expectKey = false;
          return 'def';
        }
      }

      if (ch === '"') {
        stream.next();
        state.inQuotes = true;
        while (!stream.eol()) {
          const next = stream.next();
          if (next === '\\') {
            stream.next();
          } else if (next === '"') {
            state.inQuotes = false;
            break;
          }
        }
        return 'string';
      }

      if (ch === '=' || ch === '#') {
        stream.next();
        return 'operator';
      }
      if (ch === ',') {
        stream.next();
        return 'punctuation';
      }

      if (state.braceDepth === 1 && stream.match(/^[a-zA-Z_][a-zA-Z0-9_:-]*(?=\s*=)/)) {
        return 'attribute';
      }

      if (ch === '\\' && stream.match(/^\\(?:[a-zA-Z@]+|.)/)) {
        return 'tag';
      }

      if (stream.match(/^\d+/)) {
        return 'number';
      }

      if (state.braceDepth >= 2) {
        stream.match(/^[^\\{}"%]+/);
        return 'string';
      }

      if (stream.match(/^[a-zA-Z0-9_:-]+/)) {
        return 'atom';
      }

      stream.next();
      return null;
    },
  });

  const externalSync = Annotation.define<boolean>();
  const themeCompartment = new Compartment();
  const languageCompartment = new Compartment();

  let hostEl: HTMLDivElement | undefined = $state();
  let uploadInputEl: HTMLInputElement | undefined = $state();
  let addImageInputEl: HTMLInputElement | undefined = $state();
  let replaceBinaryInputEl: HTMLInputElement | undefined = $state();
  let newFileInputEl: HTMLInputElement | undefined = $state();

  let view: EditorView | undefined;
  let editorLoadedPath = '';

  let isDragOver = $state(false);
  let addingFile = $state(false);
  let newFilePath = $state('');
  let addFileError = $state<string | null>(null);

  let previewUrl = $state<string | null>(null);
  let imageDimensions = $state<{ width: number; height: number } | null>(null);

  const lightEditorTheme = EditorView.theme(
    {
      '&': {
        backgroundColor: 'var(--surface)',
        color: 'var(--fg)',
      },
      '.cm-content': {
        caretColor: 'var(--bar)',
        padding: '8px 0',
      },
      '.cm-cursor, .cm-dropCursor': {
        borderLeftColor: 'var(--bar)',
      },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
        backgroundColor: 'rgba(42, 120, 214, 0.18)',
      },
      '.cm-activeLine': {
        backgroundColor: 'rgba(20, 23, 28, 0.035)',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--bg)',
        color: 'var(--muted)',
        borderRight: '1px solid var(--rule)',
      },
      '.cm-activeLineGutter': {
        backgroundColor: 'var(--surface-2)',
        color: 'var(--fg)',
      },
    },
    { dark: false },
  );

  const darkSurfaceTheme = EditorView.theme(
    {
      '&': {
        backgroundColor: 'var(--surface)',
      },
      '.cm-content': {
        padding: '8px 0',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--bg)',
        borderRight: '1px solid var(--rule)',
      },
    },
    { dark: true },
  );

  function buildThemeExtension(mode: 'light' | 'dark') {
    return mode === 'dark' ? [oneDark, darkSurfaceTheme] : lightEditorTheme;
  }

  function buildLanguageExtension(path: string) {
    return /\.(bib|bst)$/i.test(path) ? bibtexLanguage : stexLanguage;
  }

  function isRasterImagePath(path: string): boolean {
    return /\.(png|jpe?g)$/i.test(path);
  }

  function mimeTypeForPath(path: string): string {
    const lower = path.toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.pdf')) return 'application/pdf';
    return 'application/octet-stream';
  }

  function formatByteSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  let activeFile = $derived<ProjectFile | undefined>(
    project.files.find((f) => f.path === activeFilePath) ??
      project.files.find((f) => f.path === project.mainFile) ??
      project.files[0],
  );

  let activeText = $derived(activeFile?.kind === 'text' ? (activeFile.text ?? '') : '');
  let lineCount = $derived(activeText.length === 0 ? 1 : activeText.split('\n').length);
  let showFileBar = $derived(project.files.length > 1 || Boolean(project.sourceLabel));

  function createEditorState(doc: string, filePath: string, mode: 'light' | 'dark'): EditorState {
    return EditorState.create({
      doc,
      extensions: [
        basicSetup,
        EditorView.lineWrapping,
        languageCompartment.of(buildLanguageExtension(filePath)),
        themeCompartment.of(buildThemeExtension(mode)),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          if (update.transactions.some((tr) => tr.annotation(externalSync))) return;
          const current = activeFile;
          if (!current || current.kind !== 'text') return;
          const docText = update.state.doc.toString();
          if (docText !== (current.text ?? '')) {
            oneditText(current.path, docText);
          }
        }),
      ],
    });
  }

  onMount(() => {
    if (!hostEl) return;

    const initialPath = activeFile?.path ?? project.mainFile;
    const initialDoc = activeFile?.kind === 'text' ? (activeFile.text ?? '') : '';
    editorLoadedPath = activeFile?.kind === 'text' ? initialPath : '';

    view = new EditorView({
      state: createEditorState(initialDoc, initialPath, theme),
      parent: hostEl,
    });

    return () => {
      view?.destroy();
      view = undefined;
    };
  });

  // Sync active file selection and external text changes into CodeMirror
  $effect(() => {
    const file = activeFile;
    const nextText = activeText;
    if (!view) return;

    if (!file || file.kind !== 'text') {
      editorLoadedPath = '';
      return;
    }

    if (editorLoadedPath !== file.path) {
      editorLoadedPath = file.path;
      view.setState(createEditorState(nextText, file.path, theme));
      view.requestMeasure();
      return;
    }

    const currentText = view.state.doc.toString();
    if (nextText !== currentText) {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: nextText,
        },
        annotations: externalSync.of(true),
      });
    }
  });

  // Sync light/dark theme compartment
  $effect(() => {
    const nextTheme = theme;
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.reconfigure(buildThemeExtension(nextTheme)),
      annotations: externalSync.of(true),
    });
  });

  // Manage object URL for raster image asset previews with strict revocation cleanup
  $effect(() => {
    const file = activeFile;
    if (!file || file.kind !== 'binary' || !file.bytes || !isRasterImagePath(file.path)) {
      previewUrl = null;
      imageDimensions = null;
      return;
    }

    const safeBytes = new Uint8Array(file.bytes);
    const blob = new Blob([safeBytes], { type: mimeTypeForPath(file.path) });
    const url = URL.createObjectURL(blob);
    previewUrl = url;
    imageDimensions = null;

    return () => {
      URL.revokeObjectURL(url);
    };
  });

  export function scrollToLine(line: number): void {
    if (!view || !activeFile || activeFile.kind !== 'text') return;

    if (editorLoadedPath !== activeFile.path) {
      editorLoadedPath = activeFile.path;
      view.setState(createEditorState(activeFile.text ?? '', activeFile.path, theme));
    } else {
      const expected = activeFile.text ?? '';
      if (expected !== view.state.doc.toString()) {
        view.dispatch({
          changes: {
            from: 0,
            to: view.state.doc.length,
            insert: expected,
          },
          annotations: externalSync.of(true),
        });
      }
    }

    const totalLines = view.state.doc.lines;
    const clamped = Math.max(1, Math.min(Math.floor(line), totalLines));
    const lineInfo = view.state.doc.line(clamped);
    view.dispatch({
      selection: { anchor: lineInfo.from, head: lineInfo.to },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
      annotations: externalSync.of(true),
    });
    view.focus();
  }

  function handleUploadInput(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const selected = input.files ? Array.from(input.files) : [];
    input.value = '';
    if (selected.length > 0) {
      onimportFiles(selected);
    }
  }

  async function toggleAddFileBar(): Promise<void> {
    addingFile = !addingFile;
    addFileError = null;
    if (addingFile) {
      await tick();
      newFileInputEl?.focus();
    }
  }

  function closeAddFileBar(): void {
    addingFile = false;
    newFilePath = '';
    addFileError = null;
  }

  function handleCreateTextFile(event?: Event): void {
    event?.preventDefault();
    const raw = newFilePath.trim();
    if (!raw) {
      addFileError = 'Enter a path (e.g. refs.bib or sections/notes.tex)';
      return;
    }

    let normalized: string;
    try {
      const baseName = raw.slice(raw.lastIndexOf('/') + 1);
      const withExt = baseName.includes('.') ? raw : `${raw}.tex`;
      normalized = normalizeProjectPath(withExt);
    } catch (err) {
      addFileError = err instanceof Error ? err.message : String(err);
      return;
    }

    if (project.files.some((f) => f.path === normalized)) {
      addFileError = `"${normalized}" already exists`;
      return;
    }

    onaddFile({
      path: normalized,
      kind: 'text',
      text: '',
    });
    closeAddFileBar();
  }

  async function handleAddImageInput(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    const typed = newFilePath.trim();
    let candidatePath = file.name;
    if (typed) {
      if (typed.endsWith('/')) {
        candidatePath = `${typed}${file.name}`;
      } else if (/\.(png|jpe?g|pdf)$/i.test(typed)) {
        candidatePath = typed;
      } else {
        candidatePath = `${typed}/${file.name}`;
      }
    }

    let normalized: string;
    try {
      normalized = normalizeProjectPath(candidatePath);
    } catch (err) {
      addFileError = err instanceof Error ? err.message : String(err);
      return;
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    onaddFile({
      path: normalized,
      kind: 'binary',
      bytes,
    });
    closeAddFileBar();
  }

  async function handleReplaceBinaryInput(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || !activeFile || activeFile.kind !== 'binary') return;

    const bytes = new Uint8Array(await file.arrayBuffer());
    onreplaceBinaryFile(activeFile.path, bytes);
  }

  function handleImageLoad(event: Event): void {
    const img = event.currentTarget as HTMLImageElement;
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      imageDimensions = {
        width: img.naturalWidth,
        height: img.naturalHeight,
      };
    }
  }

  function hasDraggedFiles(event: DragEvent): boolean {
    return Boolean(event.dataTransfer?.types.includes('Files'));
  }

  function handleDragOver(event: DragEvent): void {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    isDragOver = true;
  }

  function handleDragLeave(event: DragEvent): void {
    if (!hasDraggedFiles(event)) return;
    const current = event.currentTarget as HTMLElement;
    const related = event.relatedTarget as Node | null;
    if (!related || !current.contains(related)) {
      isDragOver = false;
    }
  }

  function handleDrop(event: DragEvent): void {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    isDragOver = false;
    const dropped = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
    if (dropped.length > 0) {
      onimportFiles(dropped);
    }
  }
</script>

<section
  class="editor-card"
  class:drag-over={isDragOver}
  data-testid={testId}
  aria-label={title}
  ondragover={handleDragOver}
  ondragleave={handleDragLeave}
  ondrop={handleDrop}
>
  <header class="pane-header">
    <div class="pane-title-group">
      <span class="pane-title">{title}</span>
      {#if activeFile}
        <span class="file-tag mono" title={activeFile.path}>{activeFile.path}</span>
      {/if}
      {#if subtitle}
        <span class="pane-subtitle mono">{subtitle}</span>
      {/if}
    </div>

    <div class="pane-actions">
      {#if activeFile?.kind === 'binary'}
        <span class="line-meta mono">{formatByteSize(activeFile.bytes?.byteLength ?? 0)}</span>
      {:else}
        <span class="line-meta mono">{lineCount} {lineCount === 1 ? 'line' : 'lines'}</span>
      {/if}

      <button
        type="button"
        class="ctrl-btn compact"
        class:active={addingFile}
        data-testid={`${testId}-add-file-btn`}
        title="Add a new text or image file to this project"
        onclick={() => void toggleAddFileBar()}
      >
        + File
      </button>

      <input
        bind:this={uploadInputEl}
        type="file"
        multiple
        accept=".tex,.ltx,.bib,.bst,.sty,.cls,.png,.jpg,.jpeg,.pdf,.zip,.tar,.gz,.tgz"
        data-testid={`${testId}-file-input`}
        onchange={handleUploadInput}
        hidden
      />
      <button
        type="button"
        class="ctrl-btn compact"
        data-testid={`${testId}-upload-btn`}
        title="Upload .tex, .bib, images, or a .zip / .tar.gz archive (or drag and drop)"
        onclick={() => uploadInputEl?.click()}
      >
        Upload
      </button>
    </div>
  </header>

  {#if addingFile}
    <form class="add-file-bar" onsubmit={handleCreateTextFile}>
      <input
        bind:this={newFileInputEl}
        bind:value={newFilePath}
        type="text"
        class="ctrl-input mono-input add-file-input"
        placeholder="sections/notes.tex or refs.bib"
        aria-label="New file path"
        data-testid={`${testId}-new-file-input`}
        spellcheck="false"
        oninput={() => (addFileError = null)}
        onkeydown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            closeAddFileBar();
          }
        }}
      />
      <button
        type="submit"
        class="ctrl-btn compact primary"
        data-testid={`${testId}-create-file-btn`}
      >
        Add text
      </button>

      <input
        bind:this={addImageInputEl}
        type="file"
        accept=".png,.jpg,.jpeg,.pdf,image/png,image/jpeg,application/pdf"
        onchange={(e) => void handleAddImageInput(e)}
        hidden
      />
      <button
        type="button"
        class="ctrl-btn compact"
        data-testid={`${testId}-choose-image-btn`}
        title="Choose an image or PDF asset from disk"
        onclick={() => addImageInputEl?.click()}
      >
        Image…
      </button>

      <button
        type="button"
        class="ctrl-btn compact"
        aria-label="Cancel adding file"
        onclick={closeAddFileBar}
      >
        ×
      </button>

      {#if addFileError}
        <span class="pill err add-file-err" role="alert">{addFileError}</span>
      {/if}
    </form>
  {/if}

  {#if importError}
    <div class="import-error-bar" role="alert" data-testid={`${testId}-import-error`}>
      <span class="pill err import-error-pill">{importError}</span>
      {#if onclearImportError}
        <button
          type="button"
          class="ctrl-btn compact"
          aria-label="Dismiss upload error"
          onclick={onclearImportError}
        >
          ×
        </button>
      {/if}
    </div>
  {/if}

  {#if showFileBar}
    <ProjectFileBar
      {project}
      activeFilePath={activeFile?.path ?? activeFilePath}
      {testId}
      {onselectFile}
      {onsetMainFile}
      {ondeleteFile}
    />
  {/if}

  <div class="cm-host" bind:this={hostEl} hidden={activeFile?.kind === 'binary'}></div>

  {#if activeFile?.kind === 'binary'}
    <div class="asset-preview-pane" data-testid={`${testId}-asset-preview`}>
      <input
        bind:this={replaceBinaryInputEl}
        type="file"
        accept=".png,.jpg,.jpeg,.pdf,image/png,image/jpeg,application/pdf"
        data-testid={`${testId}-replace-file-input`}
        onchange={(e) => void handleReplaceBinaryInput(e)}
        hidden
      />

      {#if isRasterImagePath(activeFile.path) && previewUrl}
        <div class="asset-card">
          <div class="asset-image-stage">
            <img
              src={previewUrl}
              alt={activeFile.path}
              class="asset-image"
              data-testid={`${testId}-asset-img`}
              onload={handleImageLoad}
            />
          </div>
          <div class="asset-meta-bar">
            <div class="asset-meta-info">
              <span class="asset-filename mono">{activeFile.path}</span>
              {#if imageDimensions}
                <span class="pill" data-testid={`${testId}-asset-dimensions`}>
                  {imageDimensions.width} × {imageDimensions.height}
                </span>
              {/if}
              <span class="pill" data-testid={`${testId}-asset-size`}>
                {formatByteSize(activeFile.bytes?.byteLength ?? 0)}
              </span>
            </div>
            <button
              type="button"
              class="ctrl-btn compact"
              data-testid={`${testId}-replace-file-btn`}
              onclick={() => replaceBinaryInputEl?.click()}
            >
              Replace file
            </button>
          </div>
        </div>
      {:else}
        <div class="asset-card binary-generic-card">
          <div class="binary-summary">
            <span class="pill info mono">
              {activeFile.path.toLowerCase().endsWith('.pdf') ? 'PDF' : 'BINARY'}
            </span>
            <span class="asset-filename mono">{activeFile.path}</span>
            <span class="pill" data-testid={`${testId}-asset-size`}>
              {formatByteSize(activeFile.bytes?.byteLength ?? 0)}
            </span>
          </div>
          <button
            type="button"
            class="ctrl-btn compact"
            data-testid={`${testId}-replace-file-btn`}
            onclick={() => replaceBinaryInputEl?.click()}
          >
            Replace file
          </button>
        </div>
      {/if}
    </div>
  {/if}

  {#if isDragOver}
    <div class="drop-overlay" aria-hidden="true">
      <span>
        Drop <code>.zip</code>, <code>.tar.gz</code>, <code>.tex</code>, <code>.bib</code>, or images
        into {title}
      </span>
    </div>
  {/if}
</section>

<style>
  .editor-card {
    position: relative;
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    min-height: 0;
    background: var(--surface);
    border: 1px solid var(--rule);
    border-radius: 8px;
    overflow: hidden;
  }

  .editor-card.drag-over {
    border-color: var(--bar);
    box-shadow: 0 0 0 2px var(--bar-soft);
  }

  .pane-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    height: 34px;
    padding: 0 10px;
    background: var(--bg);
    border-bottom: 1px solid var(--rule);
    flex-shrink: 0;
  }

  .pane-title-group {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }

  .pane-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--fg);
    white-space: nowrap;
  }

  .pane-subtitle,
  .file-tag {
    font-size: 11.5px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .file-tag {
    padding: 1px 6px;
    border-radius: 4px;
    background: var(--surface-2);
    color: var(--fg-2);
    max-width: 200px;
  }

  .pane-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .line-meta {
    font-size: 11.5px;
    color: var(--muted);
    margin-right: 2px;
  }

  .ctrl-btn.compact {
    height: 23px;
    padding: 0 7px;
    font-size: 11.5px;
  }

  .add-file-bar {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    padding: 5px 8px;
    background: var(--bg);
    border-bottom: 1px solid var(--rule);
    flex-shrink: 0;
  }

  .add-file-input {
    height: 24px;
    flex: 1;
    min-width: 150px;
    font-size: 11.5px;
  }

  .add-file-err {
    height: auto;
    min-height: 20px;
    padding: 1px 7px;
    font-size: 11px;
  }

  .import-error-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 8px;
    background: var(--slower-soft);
    border-bottom: 1px solid var(--rule);
    flex-shrink: 0;
  }

  .import-error-pill {
    white-space: normal;
    height: auto;
    min-height: 20px;
    padding: 2px 8px;
    line-height: 1.35;
  }

  .asset-preview-pane {
    flex: 1;
    min-height: 0;
    min-width: 0;
    overflow: auto;
    padding: 12px;
    background: var(--canvas-bg);
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .asset-card {
    width: 100%;
    max-width: 520px;
    background: var(--surface);
    border: 1px solid var(--rule);
    border-radius: 8px;
    box-shadow: var(--shadow-sm);
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }

  .asset-image-stage {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 12px;
    min-height: 120px;
    max-height: 240px;
    background-color: var(--surface-2);
    background-image: linear-gradient(45deg, rgba(128, 128, 128, 0.08) 25%, transparent 25%),
      linear-gradient(-45deg, rgba(128, 128, 128, 0.08) 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, rgba(128, 128, 128, 0.08) 75%),
      linear-gradient(-45deg, transparent 75%, rgba(128, 128, 128, 0.08) 75%);
    background-size: 16px 16px;
    background-position:
      0 0,
      0 8px,
      8px -8px,
      -8px 0;
  }

  .asset-image {
    max-width: 100%;
    max-height: 216px;
    object-fit: contain;
    border-radius: 3px;
    display: block;
  }

  .asset-meta-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 8px 10px;
    border-top: 1px solid var(--rule);
    background: var(--surface);
  }

  .asset-meta-info,
  .binary-summary {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
  }

  .asset-filename {
    font-size: 12px;
    font-weight: 500;
    color: var(--fg);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .binary-generic-card {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 14px;
    flex-wrap: wrap;
  }

  .drop-overlay {
    position: absolute;
    inset: 34px 0 0 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 12px;
    text-align: center;
    background: var(--bar-soft);
    backdrop-filter: blur(1px);
    color: var(--bar);
    font-size: 13px;
    font-weight: 600;
    pointer-events: none;
    z-index: 4;
  }
</style>
