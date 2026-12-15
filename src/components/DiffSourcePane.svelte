<script lang="ts">
  import { onMount } from 'svelte';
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
    theme: 'light' | 'dark';
    visible?: boolean;
  }

  let {
    diffText,
    compilableText,
    isFragment,
    wrapperHeaderLines,
    theme,
    visible = true,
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
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        StreamLanguage.define(stex),
        themeCompartment.of(buildThemeExtension(theme)),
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
        <code>new.tex</code> has no <code>\begin&#123;document&#125;</code>, so <code>difftexr</code> emits
        marked-up fragment text without preamble definitions. For the live PDF preview, it is automatically
        wrapped in a minimal <code>article</code> preamble ({wrapperHeaderLines} header lines) defining the
        <code>\DIF…</code> macros.
      </div>
      <button
        type="button"
        class="ctrl-btn compact"
        class:active={showWrappedSource}
        onclick={() => (showWrappedSource = !showWrappedSource)}
      >
        {showWrappedSource ? 'Showing wrapped PDF source' : 'Inspect wrapped PDF source'}
      </button>
    </div>
  {/if}

  <div class="source-toolbar">
    <span class="source-meta mono">
      {isFragment && showWrappedSource ? 'wrapped diff.tex' : 'diff.tex'} · {lineCount}
      {lineCount === 1 ? 'line' : 'lines'} (read-only)
    </span>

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

  .ctrl-btn.compact {
    height: 23px;
    padding: 0 8px;
    font-size: 11.5px;
  }
</style>
