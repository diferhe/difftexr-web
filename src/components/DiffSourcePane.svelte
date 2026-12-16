<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { Compartment, EditorState } from '@codemirror/state';
  import { EditorView, lineNumbers, highlightSpecialChars, drawSelection } from '@codemirror/view';
  import { defaultHighlightStyle, syntaxHighlighting, StreamLanguage } from '@codemirror/language';
  import { stex } from '@codemirror/legacy-modes/mode/stex';
  import { oneDark } from '@codemirror/theme-one-dark';

  interface Props {
    diffText: string;
    compilableText: string;
    isFragment: boolean;
    wrapperHeaderLines: number;
    mainFileName?: string;
    outputFileName?: string;
    theme: 'light' | 'dark';
    visible?: boolean;
    canSyncToPdf?: boolean;
    onsyncToPdf?: (compiledLine: number) => void;
  }

  let {
    diffText,
    compilableText,
    isFragment,
    wrapperHeaderLines,
    mainFileName = 'new.tex',
    outputFileName = 'diff.tex',
    theme,
    visible = true,
    canSyncToPdf = false,
    onsyncToPdf,
  }: Props = $props();

  let hostEl: HTMLDivElement | undefined = $state();
  let view: EditorView | undefined;
  let showWrappedSource = $state(false);
  let copyState = $state<'idle' | 'copied' | 'failed'>('idle');
  let copyResetTimer: ReturnType<typeof setTimeout> | undefined;

  const themeCompartment = new Compartment();

  const lightReadOnlyTheme = EditorView.theme(
    {
      '&': {
        backgroundColor: 'var(--surface)',
        color: 'var(--fg)',
      },
      '.cm-content': {
        padding: '8px 0',
      },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
        backgroundColor: 'rgba(42, 120, 214, 0.18)',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--bg)',
        color: 'var(--muted)',
        borderRight: '1px solid var(--rule)',
      },
    },
    { dark: false },
  );

  const darkReadOnlyTheme = EditorView.theme(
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
    return mode === 'dark' ? [oneDark, darkReadOnlyTheme] : lightReadOnlyTheme;
  }

  let displayedSource = $derived(isFragment && showWrappedSource ? compilableText : diffText);
  let lineCount = $derived(displayedSource ? displayedSource.split('\n').length : 0);

  // Reset wrapped toggle if switching back to a full document
  $effect(() => {
    if (!isFragment && showWrappedSource) {
      showWrappedSource = false;
    }
  });

  onMount(() => {
    if (!hostEl) return;

    const state = EditorState.create({
      doc: displayedSource,
      extensions: [
        lineNumbers(),
        highlightSpecialChars(),
        drawSelection(),
        EditorView.lineWrapping,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({
          'aria-label': 'Generated diff LaTeX source',
          tabindex: '0',
        }),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        StreamLanguage.define(stex),
        themeCompartment.of(buildThemeExtension(theme)),
        EditorView.domEventHandlers({
          mousedown(event, editorView) {
            if (
              !canSyncToPdf ||
              !onsyncToPdf ||
              !displayedSource ||
              !(event.ctrlKey || event.metaKey) ||
              event.button !== 0 ||
              event.altKey ||
              event.shiftKey
            ) {
              return false;
            }
            const pos =
              editorView.posAtCoords({ x: event.clientX, y: event.clientY }, false) ??
              editorView.state.selection.main.head;
            event.preventDefault();
            syncDiffLine(pos);
            return true;
          },
          keydown(event, editorView) {
            if (
              !canSyncToPdf ||
              !onsyncToPdf ||
              !displayedSource ||
              !event.altKey ||
              !event.shiftKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.key.toLowerCase() !== 'j'
            ) {
              return false;
            }
            event.preventDefault();
            syncDiffLine(editorView.state.selection.main.head);
            return true;
          },
        }),
      ],
    });

    view = new EditorView({
      state,
      parent: hostEl,
    });

    return () => {
      if (copyResetTimer !== undefined) {
        clearTimeout(copyResetTimer);
      }
      view?.destroy();
      view = undefined;
    };
  });

  $effect(() => {
    const nextDoc = displayedSource;
    if (!view) return;
    if (nextDoc !== view.state.doc.toString()) {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: nextDoc,
        },
      });
    }
  });

  $effect(() => {
    const nextTheme = theme;
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.reconfigure(buildThemeExtension(nextTheme)),
    });
  });

  $effect(() => {
    if (visible && view) {
      view.requestMeasure();
    }
  });

  export async function scrollToLine(line: number, useWrappedIfFragment = true): Promise<void> {
    if (isFragment && useWrappedIfFragment && !showWrappedSource) {
      showWrappedSource = true;
      await tick();
    }
    if (!view) return;
    const expected = isFragment && showWrappedSource ? compilableText : diffText;
    if (expected !== view.state.doc.toString()) {
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: expected,
        },
      });
    }
    const totalLines = view.state.doc.lines;
    const clamped = Math.max(1, Math.min(Math.floor(line), totalLines));
    const lineInfo = view.state.doc.line(clamped);
    view.dispatch({
      selection: { anchor: lineInfo.from, head: lineInfo.to },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
    });
    view.focus();
  }

  function syncDiffLine(pos?: number): void {
    if (!canSyncToPdf || !onsyncToPdf || !displayedSource || !view) return;
    const targetPos = pos ?? view.state.selection.main.head;
    const displayedLine = view.state.doc.lineAt(targetPos).number;
    const compiledLine =
      isFragment && !showWrappedSource ? displayedLine + wrapperHeaderLines : displayedLine;
    onsyncToPdf(compiledLine);
  }

  async function copySource(): Promise<void> {
    try {
      await navigator.clipboard.writeText(displayedSource);
      copyState = 'copied';
    } catch {
      copyState = 'failed';
    }
    if (copyResetTimer !== undefined) {
      clearTimeout(copyResetTimer);
    }
    copyResetTimer = setTimeout(() => {
      copyState = 'idle';
    }, 1800);
  }
</script>

<div class="diff-source-pane" data-testid="diff-source-pane">
  {#if isFragment}
    <div class="fragment-notice" role="status" data-testid="fragment-notice">
      <div class="fragment-notice-text">
        <strong>Fragment mode:</strong>
        <code>{mainFileName}</code> has no <code>\begin&#123;document&#125;</code>, so
        <code>difftexr</code> outputs the marked-up fragment without a preamble. For the live PDF
        preview, it wraps the fragment in a minimal <code>article</code> preamble that defines the
        <code>\DIF…</code> macros ({wrapperHeaderLines} header lines).
      </div>
      <button
        type="button"
        class="ctrl-btn compact"
        class:active={showWrappedSource}
        aria-pressed={showWrappedSource}
        onclick={() => (showWrappedSource = !showWrappedSource)}
      >
        {showWrappedSource ? 'Showing wrapped PDF source' : 'Inspect wrapped PDF source'}
      </button>
    </div>
  {/if}

  <div class="source-toolbar">
    <span class="source-meta mono">
      {isFragment && showWrappedSource ? `wrapped ${outputFileName}` : outputFileName} · {lineCount}
      {lineCount === 1 ? 'line' : 'lines'} (read-only)
    </span>

    <div class="source-actions">
      <button
        type="button"
        class="ctrl-btn compact"
        disabled={!displayedSource || !canSyncToPdf || !onsyncToPdf}
        title="Jump from the current diff line to the PDF (Ctrl/Cmd+Click or Alt+Shift+J)"
        onclick={() => syncDiffLine()}
        data-testid="diff-source-sync-pdf-btn"
      >
        Sync → PDF
      </button>

      <button
        type="button"
        class="ctrl-btn compact"
        disabled={!displayedSource}
        onclick={copySource}
        data-testid="copy-diff-btn"
      >
        {#if copyState === 'copied'}
          Copied
        {:else if copyState === 'failed'}
          Copy failed
        {:else}
          Copy LaTeX
        {/if}
      </button>
    </div>
  </div>

  <div class="cm-host" bind:this={hostEl}></div>
</div>

<style>
  .diff-source-pane {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    min-height: 0;
    background: var(--surface);
  }

  .fragment-notice {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 8px 12px;
    background: var(--bar-soft);
    border-bottom: 1px solid var(--rule);
    font-size: 12.5px;
    color: var(--fg);
  }

  .fragment-notice-text {
    flex: 1;
    min-width: 220px;
    line-height: 1.45;
  }

  .fragment-notice-text strong {
    color: var(--bar);
  }

  .source-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    height: 32px;
    padding: 0 10px;
    background: var(--bg);
    border-bottom: 1px solid var(--rule);
    flex-shrink: 0;
  }

  .source-meta {
    font-size: 11.5px;
    color: var(--muted);
  }

  .source-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .ctrl-btn.compact {
    height: 23px;
    padding: 0 8px;
    font-size: 11.5px;
  }
</style>
