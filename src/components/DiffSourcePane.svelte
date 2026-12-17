<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { Annotation, Compartment, EditorState, StateEffect, StateField } from '@codemirror/state';
  import {
    Decoration,
    EditorView,
    drawSelection,
    highlightActiveLine,
    highlightSpecialChars,
    keymap,
    lineNumbers,
    type DecorationSet,
  } from '@codemirror/view';
  import {
    cursorCharLeft,
    cursorCharRight,
    cursorDocEnd,
    cursorDocStart,
    cursorGroupLeft,
    cursorGroupRight,
    cursorLineBoundaryLeft,
    cursorLineBoundaryRight,
    cursorLineDown,
    cursorLineUp,
    cursorPageDown,
    cursorPageUp,
    selectAll,
    selectCharLeft,
    selectCharRight,
    selectDocEnd,
    selectDocStart,
    selectGroupLeft,
    selectGroupRight,
    selectLineBoundaryLeft,
    selectLineBoundaryRight,
    selectLineDown,
    selectLineUp,
    selectPageDown,
    selectPageUp,
  } from '@codemirror/commands';
  import { defaultHighlightStyle, syntaxHighlighting, StreamLanguage } from '@codemirror/language';
  import { stex } from '@codemirror/legacy-modes/mode/stex';
  import { oneDark } from '@codemirror/theme-one-dark';
  import type { EditorJumpTarget } from '../lib/types';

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
    onsyncToPdf?: (compiledLine: number, column: number) => void;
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
  let syncHighlightTimer: ReturnType<typeof setTimeout> | undefined;
  let syncHighlightSeq = 0;
  let scrollRequestSeq = 0;
  let unmounted = false;

  const programmaticCursor = Annotation.define<boolean>();
  const setSyncWordHighlight = StateEffect.define<{ from: number; to: number } | null>();
  const syncWordHighlightField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, tr) {
      let next = tr.docChanged ? Decoration.none : value.map(tr.changes);
      let hasHighlightEffect = false;
      for (const effect of tr.effects) {
        if (effect.is(setSyncWordHighlight)) {
          hasHighlightEffect = true;
          if (
            effect.value &&
            Number.isFinite(effect.value.from) &&
            Number.isFinite(effect.value.to)
          ) {
            const docLen = tr.state.doc.length;
            const from = Math.max(0, Math.min(effect.value.from, docLen));
            const to = Math.max(0, Math.min(effect.value.to, docLen));
            next =
              to > from
                ? Decoration.set([
                    Decoration.mark({
                      class: 'cm-synctex-word-highlight',
                      attributes: { 'data-synctex-highlight': 'true' },
                    }).range(from, to),
                  ])
                : Decoration.none;
          } else {
            next = Decoration.none;
          }
        }
      }
      if (hasHighlightEffect) {
        return next;
      }
      if (tr.selection && !tr.annotation(programmaticCursor)) {
        return Decoration.none;
      }
      return next;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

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
      '.cm-synctex-word-highlight': {
        backgroundColor: 'rgba(217, 107, 31, 0.24)',
        boxShadow: 'inset 0 0 0 1.5px rgba(217, 107, 31, 0.78)',
        borderRadius: '2px',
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
      '.cm-synctex-word-highlight': {
        backgroundColor: 'rgba(232, 131, 58, 0.30)',
        boxShadow: 'inset 0 0 0 1.5px rgba(244, 162, 97, 0.82)',
        borderRadius: '2px',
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

  function clearSyncHighlightTimer(): void {
    if (syncHighlightTimer !== undefined) {
      clearTimeout(syncHighlightTimer);
      syncHighlightTimer = undefined;
    }
  }

  function clearDiffSyncHighlight(targetView: EditorView | undefined = view): void {
    syncHighlightSeq += 1;
    clearSyncHighlightTimer();
    if (!targetView) return;
    const activeHighlight = targetView.state.field(syncWordHighlightField, false);
    if (activeHighlight && activeHighlight.size > 0) {
      targetView.dispatch({
        effects: setSyncWordHighlight.of(null),
        annotations: programmaticCursor.of(true),
      });
    }
  }

  function resolveJumpRange(
    lineInfo: { from: number; to: number; text: string },
    target?: EditorJumpTarget,
  ): { cursor: number; hlFrom: number; hlTo: number } {
    const lineLen = lineInfo.to - lineInfo.from;
    if (target) {
      const fromCol = Number.isFinite(target.fromCol)
        ? Math.max(0, Math.min(Math.round(target.fromCol), lineLen))
        : 0;
      const toCol = Number.isFinite(target.toCol)
        ? Math.max(fromCol, Math.min(Math.round(target.toCol), lineLen))
        : fromCol;
      const cursorCol = Number.isFinite(target.cursorCol)
        ? Math.max(0, Math.min(Math.round(target.cursorCol), lineLen))
        : fromCol;
      return {
        cursor: lineInfo.from + cursorCol,
        hlFrom: lineInfo.from + fromCol,
        hlTo: lineInfo.from + toCol,
      };
    }

    const firstNonWs = Math.max(0, lineInfo.text.search(/\S/));
    const cursor = lineInfo.from + firstNonWs;
    return {
      cursor,
      hlFrom: cursor,
      hlTo: lineInfo.to,
    };
  }

  let displayedSource = $derived(isFragment && showWrappedSource ? compilableText : diffText);
  let lineCount = $derived(displayedSource ? displayedSource.split('\n').length : 0);

  // Reset wrapped toggle if switching back to a full document
  $effect(() => {
    if (!isFragment && showWrappedSource) {
      showWrappedSource = false;
    }
  });

  const readOnlyNavigationKeymap = keymap.of([
    { key: 'ArrowLeft', run: cursorCharLeft, shift: selectCharLeft },
    { key: 'ArrowRight', run: cursorCharRight, shift: selectCharRight },
    { key: 'Ctrl-ArrowLeft', mac: 'Alt-ArrowLeft', run: cursorGroupLeft, shift: selectGroupLeft },
    { key: 'Ctrl-ArrowRight', mac: 'Alt-ArrowRight', run: cursorGroupRight, shift: selectGroupRight },
    { key: 'Alt-ArrowLeft', run: cursorGroupLeft, shift: selectGroupLeft },
    { key: 'Alt-ArrowRight', run: cursorGroupRight, shift: selectGroupRight },
    { key: 'ArrowUp', run: cursorLineUp, shift: selectLineUp },
    { key: 'ArrowDown', run: cursorLineDown, shift: selectLineDown },
    { key: 'Home', run: cursorLineBoundaryLeft, shift: selectLineBoundaryLeft },
    { key: 'End', run: cursorLineBoundaryRight, shift: selectLineBoundaryRight },
    { mac: 'Cmd-ArrowLeft', run: cursorLineBoundaryLeft, shift: selectLineBoundaryLeft },
    { mac: 'Cmd-ArrowRight', run: cursorLineBoundaryRight, shift: selectLineBoundaryRight },
    { key: 'PageUp', run: cursorPageUp, shift: selectPageUp },
    { key: 'PageDown', run: cursorPageDown, shift: selectPageDown },
    { key: 'Mod-Home', run: cursorDocStart, shift: selectDocStart },
    { key: 'Mod-End', run: cursorDocEnd, shift: selectDocEnd },
    { mac: 'Cmd-ArrowUp', run: cursorDocStart, shift: selectDocStart },
    { mac: 'Cmd-ArrowDown', run: cursorDocEnd, shift: selectDocEnd },
    { key: 'Mod-a', run: selectAll },
  ]);

  onMount(() => {
    if (!hostEl) return;

    const state = EditorState.create({
      doc: displayedSource,
      extensions: [
        lineNumbers(),
        highlightSpecialChars(),
        drawSelection(),
        highlightActiveLine(),
        syncWordHighlightField,
        EditorView.lineWrapping,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({
          'aria-label': 'Generated diff LaTeX source',
          'aria-readonly': 'true',
          tabindex: '0',
        }),
        readOnlyNavigationKeymap,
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
              event.code !== 'KeyJ'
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
      unmounted = true;
      syncHighlightSeq += 1;
      clearSyncHighlightTimer();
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
      syncHighlightSeq += 1;
      clearSyncHighlightTimer();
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

  export async function scrollToLine(
    line: number,
    useWrappedIfFragment = true,
    target?: EditorJumpTarget,
  ): Promise<void> {
    const requestSeq = ++scrollRequestSeq;
    if (isFragment && useWrappedIfFragment && !showWrappedSource) {
      showWrappedSource = true;
      await tick();
    }
    if (unmounted || !view || scrollRequestSeq !== requestSeq) return;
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
    const safeLine = Number.isFinite(line) ? Math.floor(line) : 1;
    const clamped = Math.max(1, Math.min(safeLine, totalLines));
    const lineInfo = view.state.doc.line(clamped);
    const { cursor, hlFrom, hlTo } = resolveJumpRange(lineInfo, target);

    syncHighlightSeq += 1;
    const activeSeq = syncHighlightSeq;
    clearSyncHighlightTimer();

    const targetView = view;
    targetView.dispatch({
      selection: { anchor: cursor, head: cursor },
      effects: [
        EditorView.scrollIntoView(cursor, { y: 'center' }),
        setSyncWordHighlight.of(hlTo > hlFrom ? { from: hlFrom, to: hlTo } : null),
      ],
      annotations: programmaticCursor.of(true),
    });
    targetView.focus();

    if (hlTo > hlFrom) {
      syncHighlightTimer = setTimeout(() => {
        syncHighlightTimer = undefined;
        if (unmounted || syncHighlightSeq !== activeSeq || view !== targetView) {
          return;
        }
        clearDiffSyncHighlight(targetView);
      }, 2600);
    }
  }

  function syncDiffLine(pos?: number): void {
    if (!canSyncToPdf || !onsyncToPdf || !displayedSource || !view) return;
    const targetPos = pos ?? view.state.selection.main.head;
    const lineInfo = view.state.doc.lineAt(targetPos);
    const displayedLine = lineInfo.number;
    const column = targetPos - lineInfo.from;
    const compiledLine =
      isFragment && !showWrappedSource ? displayedLine + wrapperHeaderLines : displayedLine;
    onsyncToPdf(compiledLine, column);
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
