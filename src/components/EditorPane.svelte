<script lang="ts">
  import { onMount } from 'svelte';
  import { basicSetup } from 'codemirror';
  import { Compartment, EditorState } from '@codemirror/state';
  import { EditorView } from '@codemirror/view';
  import { StreamLanguage } from '@codemirror/language';
  import { stex } from '@codemirror/legacy-modes/mode/stex';
  import { oneDark } from '@codemirror/theme-one-dark';

  interface Props {
    title: string;
    subtitle?: string;
    value: string;
    theme: 'light' | 'dark';
    testId?: string;
    onchange: (nextValue: string) => void;
  }

  let {
    title,
    subtitle = '',
    value,
    theme,
    testId = 'editor-pane',
    onchange,
  }: Props = $props();

  let hostEl: HTMLDivElement | undefined = $state();
  let fileInputEl: HTMLInputElement | undefined = $state();
  let view: EditorView | undefined;
  let isDragOver = $state(false);
  let uploadedFileName = $state<string | null>(null);

  const themeCompartment = new Compartment();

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

  let lineCount = $derived(value.length === 0 ? 1 : value.split('\n').length);

  onMount(() => {
    if (!hostEl) return;

    const startState = EditorState.create({
      doc: value,
      extensions: [
        basicSetup,
        EditorView.lineWrapping,
        StreamLanguage.define(stex),
        themeCompartment.of(buildThemeExtension(theme)),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const docText = update.state.doc.toString();
            if (docText !== value) {
              onchange(docText);
            }
          }
        }),
      ],
    });

    view = new EditorView({
      state: startState,
      parent: hostEl,
    });

    return () => {
      view?.destroy();
      view = undefined;
    };
  });

  // Sync external value updates (presets, file drops) into CodeMirror
  $effect(() => {
    const nextText = value;
    if (!view) return;
    const currentText = view.state.doc.toString();
    if (nextText !== currentText) {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: nextText,
        },
      });
    }
  });

  // Sync light/dark theme compartment
  $effect(() => {
    const nextTheme = theme;
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.reconfigure(buildThemeExtension(nextTheme)),
    });
  });

  export function scrollToLine(line: number): void {
    if (!view) return;
    const totalLines = view.state.doc.lines;
    const clamped = Math.max(1, Math.min(Math.floor(line), totalLines));
    const lineInfo = view.state.doc.line(clamped);
    view.dispatch({
      selection: { anchor: lineInfo.from, head: lineInfo.to },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
    });
    view.focus();
  }

  async function loadTexFile(file: File): Promise<void> {
    const text = await file.text();
    uploadedFileName = file.name;
    onchange(text);
  }

  function handleFileInput(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (file) {
      void loadTexFile(file);
    }
    input.value = '';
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
    const file = event.dataTransfer?.files?.[0];
    if (file) {
      void loadTexFile(file);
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
      {#if uploadedFileName}
        <span class="file-tag mono" title="Loaded from local file">{uploadedFileName}</span>
      {:else if subtitle}
        <span class="pane-subtitle mono">{subtitle}</span>
      {/if}
    </div>

    <div class="pane-actions">
      <span class="line-meta mono">{lineCount} {lineCount === 1 ? 'line' : 'lines'}</span>
      <input
        bind:this={fileInputEl}
        type="file"
        accept=".tex,.ltx,.sty,.cls,.bib,text/plain"
        onchange={handleFileInput}
        hidden
      />
      <button
        type="button"
        class="ctrl-btn compact"
        title="Load a local .tex file (or drag and drop onto editor)"
        onclick={() => fileInputEl?.click()}
      >
        Load .tex
      </button>
    </div>
  </header>

  <div class="cm-host" bind:this={hostEl}></div>

  {#if isDragOver}
    <div class="drop-overlay" aria-hidden="true">
      <span>Drop <code>.tex</code> file to load into {title}</span>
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
    gap: 8px;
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
  }

  .pane-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .line-meta {
    font-size: 11.5px;
    color: var(--muted);
  }

  .ctrl-btn.compact {
    height: 23px;
    padding: 0 7px;
    font-size: 11.5px;
  }

  .drop-overlay {
    position: absolute;
    inset: 34px 0 0 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--bar-soft);
    backdrop-filter: blur(1px);
    color: var(--bar);
    font-size: 13px;
    font-weight: 600;
    pointer-events: none;
    z-index: 4;
  }
</style>
