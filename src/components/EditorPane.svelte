<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { basicSetup } from 'codemirror';
  import {
    Annotation,
    Compartment,
    EditorState,
    StateEffect,
    StateField,
    Transaction,
  } from '@codemirror/state';
  import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
  import { StreamLanguage } from '@codemirror/language';
  import { stex } from '@codemirror/legacy-modes/mode/stex';
  import { oneDark } from '@codemirror/theme-one-dark';
  import {
    PROJECT_LIMITS,
    normalizeProjectPath,
    validateProjectLimits,
  } from '../lib/archive';
  import type { EditorJumpTarget, ProjectFile, ProjectTree } from '../lib/types';
  import ProjectFileBar from './ProjectFileBar.svelte';

  interface Props {
    project: ProjectTree;
    projectKey: number;
    activeFilePath: string;
    title: string;
    subtitle?: string;
    theme: 'light' | 'dark';
    testId?: string;
    canSyncToPdf?: boolean;
    importError?: string | null;
    importNotice?: string | null;
    onclearImportError?: () => void;
    onclearImportNotice?: () => void;
    onselectFile: (path: string) => void;
    oneditText: (path: string, nextText: string) => boolean;
    onsyncToPdf?: (path: string, line: number, column: number) => void;
    oncursorChange?: (path: string, line: number, column: number, fromEdit: boolean) => void;
    onaddFile: (
      file: ProjectFile,
      expectedProjectKey?: number,
      expectedExistingFile?: ProjectFile | null,
    ) => void;
    ondeleteFile: (path: string) => void;
    onsetMainFile: (path: string) => void;
    onreplaceBinaryFile: (
      path: string,
      bytes: Uint8Array,
      expectedProjectKey?: number,
      expectedTargetFile?: ProjectFile,
    ) => void;
    onimportFiles: (files: FileList | File[]) => void;
    onimportDataTransfer: (dt: DataTransfer) => void;
  }

  let {
    project,
    projectKey,
    activeFilePath,
    title,
    subtitle = '',
    theme,
    testId = 'editor-pane',
    canSyncToPdf = false,
    importError = null,
    importNotice = null,
    onclearImportError,
    onclearImportNotice,
    onselectFile,
    oneditText,
    onsyncToPdf,
    oncursorChange,
    onaddFile,
    ondeleteFile,
    onsetMainFile,
    onreplaceBinaryFile,
    onimportFiles,
    onimportDataTransfer,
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

      if (ch === '\\') {
        stream.next();
        stream.match(/^(?:[a-zA-Z@]+|.)/);
        return 'tag';
      }

      if (stream.match(/^\d+/)) {
        return 'number';
      }

      if (state.braceDepth >= 2) {
        if (!stream.match(/^[^\\{}"%]+/)) {
          stream.next();
        }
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
      if (tr.selection && !tr.annotation(programmaticCursor) && !tr.annotation(externalSync)) {
        return Decoration.none;
      }
      return next;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  const themeCompartment = new Compartment();
  const languageCompartment = new Compartment();
  const handledDropEvents = new WeakSet<Event>();

  let hostEl: HTMLDivElement | undefined = $state();
  let uploadInputEl: HTMLInputElement | undefined = $state();
  let folderInputEl: HTMLInputElement | undefined = $state();
  let addImageInputEl: HTMLInputElement | undefined = $state();
  let replaceBinaryInputEl: HTMLInputElement | undefined = $state();
  let newFileInputEl: HTMLInputElement | undefined = $state();

  let view: EditorView | undefined;
  let editorLoadedPath = '';
  let lastReportedCursorKey = '';
  let loadedProjectKey = -1;
  let unmounted = false;
  let syncHighlightTimer: ReturnType<typeof setTimeout> | undefined;
  let syncHighlightSeq = 0;
  const fileStates = new Map<string, EditorState>();
  const pathOpTokens = new Map<string, number>();
  const utf8CheckEncoder = new TextEncoder();

  let isDragOver = $state(false);
  let addingFile = $state(false);
  let newFilePath = $state('');
  let addFileError = $state<string | null>(null);
  let localBinaryError = $state<string | null>(null);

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
  let displayedError = $derived(importError ?? localBinaryError);

  function hasDraggedFiles(event: DragEvent): boolean {
    const dt = event.dataTransfer;
    if (!dt) return false;
    if (dt.types && Array.from(dt.types).includes('Files')) {
      return true;
    }
    return (dt.files?.length ?? 0) > 0;
  }

  function consumeFileDropEvent(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    isDragOver = false;
    if (handledDropEvents.has(event)) return;
    handledDropEvents.add(event);

    const dt = event.dataTransfer;
    if (!dt) return;
    onimportDataTransfer(dt);
  }

  function clearSyncHighlightTimer(): void {
    if (syncHighlightTimer !== undefined) {
      clearTimeout(syncHighlightTimer);
      syncHighlightTimer = undefined;
    }
  }

  function clearEditorSyncHighlight(targetView: EditorView | undefined = view): void {
    syncHighlightSeq += 1;
    clearSyncHighlightTimer();
    if (!targetView) return;
    const activeHighlight = targetView.state.field(syncWordHighlightField, false);
    if (activeHighlight && activeHighlight.size > 0) {
      targetView.dispatch({
        effects: setSyncWordHighlight.of(null),
        annotations: [
          externalSync.of(true),
          programmaticCursor.of(true),
          Transaction.addToHistory.of(false),
        ],
      });
      if (editorLoadedPath && targetView === view) {
        fileStates.set(editorLoadedPath, targetView.state);
      }
    }
  }

  function lineAndColumnAt(
    state: EditorState,
    pos: number = state.selection.main.head,
  ): { line: number; column: number } {
    const lineInfo = state.doc.lineAt(pos);
    return {
      line: lineInfo.number,
      column: pos - lineInfo.from,
    };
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

  function createEditorState(doc: string, filePath: string, mode: 'light' | 'dark'): EditorState {
    return EditorState.create({
      doc,
      extensions: [
        EditorView.domEventHandlers({
          mousedown(event, editorView) {
            if (
              !canSyncToPdf ||
              !onsyncToPdf ||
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
            const lineInfo = editorView.state.doc.lineAt(pos);
            onsyncToPdf(activeFile?.path ?? filePath, lineInfo.number, pos - lineInfo.from);
            return true;
          },
          keydown(event, editorView) {
            if (
              !canSyncToPdf ||
              !onsyncToPdf ||
              !event.altKey ||
              !event.shiftKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.code !== 'KeyJ'
            ) {
              return false;
            }
            event.preventDefault();
            const headPos = editorView.state.selection.main.head;
            const lineInfo = editorView.state.doc.lineAt(headPos);
            onsyncToPdf(activeFile?.path ?? filePath, lineInfo.number, headPos - lineInfo.from);
            return true;
          },
          dragover(event) {
            if (!hasDraggedFiles(event)) return false;
            event.preventDefault();
            if (event.dataTransfer) {
              event.dataTransfer.dropEffect = 'copy';
            }
            isDragOver = true;
            return true;
          },
          drop(event) {
            if (!hasDraggedFiles(event)) return false;
            consumeFileDropEvent(event);
            return true;
          },
        }),
        basicSetup,
        syncWordHighlightField,
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({
          'aria-label': `${title} source editor`,
        }),
        languageCompartment.of(buildLanguageExtension(filePath)),
        themeCompartment.of(buildThemeExtension(mode)),
        EditorView.updateListener.of((update) => {
          if (editorLoadedPath) {
            fileStates.set(editorLoadedPath, update.state);
          }
          const isExternalOrProgrammatic = update.transactions.some(
            (tr) => tr.annotation(externalSync) || tr.annotation(programmaticCursor),
          );
          const current = activeFile;
          if (!current || current.kind !== 'text') return;

          let acceptedEdit = true;
          if (update.docChanged && !isExternalOrProgrammatic) {
            const docText = update.state.doc.toString();
            const fallbackText = current.text ?? '';
            if (docText !== fallbackText) {
              acceptedEdit = oneditText(current.path, docText);
              if (!acceptedEdit) {
                const safeAnchor = Math.min(
                  update.startState.selection.main.anchor,
                  fallbackText.length,
                );
                update.view.dispatch({
                  changes: {
                    from: 0,
                    to: update.view.state.doc.length,
                    insert: fallbackText,
                  },
                  selection: { anchor: safeAnchor },
                  annotations: [externalSync.of(true), Transaction.addToHistory.of(false)],
                });
                if (editorLoadedPath === current.path) {
                  fileStates.set(current.path, update.view.state);
                }
              }
            }
          }

          if (
            !isExternalOrProgrammatic &&
            acceptedEdit &&
            (update.docChanged || update.selectionSet)
          ) {
            const pos = update.state.selection.main.head;
            const lineInfo = update.state.doc.lineAt(pos);
            const line = lineInfo.number;
            const column = pos - lineInfo.from;
            const cursorKey = `${current.path}:${line}:${column}`;
            if (update.docChanged || cursorKey !== lastReportedCursorKey) {
              lastReportedCursorKey = cursorKey;
              oncursorChange?.(current.path, line, column, update.docChanged);
            }
          }
        }),
      ],
    });
  }

  function activateTextFileInView(filePath: string, expectedText: string): void {
    if (!view) return;

    const switchedFile = editorLoadedPath !== filePath;
    if (editorLoadedPath && switchedFile) {
      clearEditorSyncHighlight(view);
      const stillValidPrev = project.files.some(
        (f) => f.path === editorLoadedPath && f.kind === 'text',
      );
      if (stillValidPrev) {
        fileStates.set(editorLoadedPath, view.state);
      }
      lastReportedCursorKey = '';
    }

    // Update editorLoadedPath before setState/dispatch so updateListener never writes B's state under A's path
    editorLoadedPath = filePath;

    const cached = fileStates.get(filePath);
    if (cached) {
      view.setState(cached);
      const currentText = view.state.doc.toString();
      view.dispatch({
        effects: [
          themeCompartment.reconfigure(buildThemeExtension(theme)),
          languageCompartment.reconfigure(buildLanguageExtension(filePath)),
          setSyncWordHighlight.of(null),
        ],
        ...(currentText !== expectedText
          ? {
              changes: {
                from: 0,
                to: view.state.doc.length,
                insert: expectedText,
              },
            }
          : {}),
        annotations: [externalSync.of(true), Transaction.addToHistory.of(false)],
      });
      fileStates.set(filePath, view.state);
    } else {
      const fresh = createEditorState(expectedText, filePath, theme);
      fileStates.set(filePath, fresh);
      view.setState(fresh);
    }
  }

  onMount(() => {
    if (!hostEl) return;

    loadedProjectKey = projectKey;
    const initialPath = activeFile?.path ?? project.mainFile;
    const initialDoc = activeFile?.kind === 'text' ? (activeFile.text ?? '') : '';
    const initialState = createEditorState(initialDoc, initialPath, theme);

    if (activeFile?.kind === 'text') {
      editorLoadedPath = initialPath;
      fileStates.set(initialPath, initialState);
    } else {
      editorLoadedPath = '';
    }

    view = new EditorView({
      state: initialState,
      parent: hostEl,
    });

    return () => {
      unmounted = true;
      syncHighlightSeq += 1;
      clearSyncHighlightTimer();
      fileStates.clear();
      pathOpTokens.clear();
      view?.destroy();
      view = undefined;
    };
  });

  // Sync project replacements, active file selection, and external text changes into CodeMirror
  $effect(() => {
    const key = projectKey;
    const files = project.files;
    const file = activeFile;
    const nextText = activeText;
    if (!view) return;

    if (loadedProjectKey !== key) {
      clearEditorSyncHighlight(view);
      loadedProjectKey = key;
      fileStates.clear();
      pathOpTokens.clear();
      editorLoadedPath = '';
      lastReportedCursorKey = '';
      localBinaryError = null;
    } else {
      // Remove cached states for deleted or binary files so that recreated paths start with a clean history.
      const validTextPaths = new Set(
        files.filter((f) => f.kind === 'text').map((f) => f.path),
      );
      for (const cachedPath of fileStates.keys()) {
        if (!validTextPaths.has(cachedPath)) {
          fileStates.delete(cachedPath);
        }
      }
    }

    if (!file || file.kind !== 'text') {
      if (editorLoadedPath) {
        clearEditorSyncHighlight(view);
        const stillValidPrev = files.some(
          (f) => f.path === editorLoadedPath && f.kind === 'text',
        );
        if (stillValidPrev) {
          fileStates.set(editorLoadedPath, view.state);
        }
      } else {
        syncHighlightSeq += 1;
        clearSyncHighlightTimer();
      }
      editorLoadedPath = '';
      return;
    }

    if (editorLoadedPath !== file.path) {
      activateTextFileInView(file.path, nextText);
      view.requestMeasure();
      return;
    }

    const currentText = view.state.doc.toString();
    if (nextText !== currentText) {
      syncHighlightSeq += 1;
      clearSyncHighlightTimer();
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: nextText,
        },
        annotations: [externalSync.of(true), Transaction.addToHistory.of(false)],
      });
      fileStates.set(file.path, view.state);
    }
  });

  // Sync light/dark theme compartment
  $effect(() => {
    const nextTheme = theme;
    if (!view) return;
    view.dispatch({
      effects: themeCompartment.reconfigure(buildThemeExtension(nextTheme)),
      annotations: [externalSync.of(true), Transaction.addToHistory.of(false)],
    });
    if (editorLoadedPath) {
      fileStates.set(editorLoadedPath, view.state);
    }
  });

  // Create an object URL to preview raster images and revoke it on cleanup.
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

  export function scrollToLine(line: number, target?: EditorJumpTarget): void {
    if (!view || !activeFile || activeFile.kind !== 'text') return;

    if (loadedProjectKey !== projectKey) {
      clearEditorSyncHighlight(view);
      loadedProjectKey = projectKey;
      fileStates.clear();
      editorLoadedPath = '';
    }

    if (editorLoadedPath !== activeFile.path) {
      activateTextFileInView(activeFile.path, activeFile.text ?? '');
    } else {
      const expected = activeFile.text ?? '';
      if (expected !== view.state.doc.toString()) {
        view.dispatch({
          changes: {
            from: 0,
            to: view.state.doc.length,
            insert: expected,
          },
          annotations: [externalSync.of(true), Transaction.addToHistory.of(false)],
        });
        fileStates.set(activeFile.path, view.state);
      }
    }

    const totalLines = view.state.doc.lines;
    const safeLine = Number.isFinite(line) ? Math.floor(line) : 1;
    const clamped = Math.max(1, Math.min(safeLine, totalLines));
    const lineInfo = view.state.doc.line(clamped);
    const { cursor, hlFrom, hlTo } = resolveJumpRange(lineInfo, target);

    syncHighlightSeq += 1;
    const activeSeq = syncHighlightSeq;
    clearSyncHighlightTimer();

    lastReportedCursorKey = `${activeFile.path}:${clamped}:${cursor - lineInfo.from}`;
    const targetView = view;
    targetView.dispatch({
      selection: { anchor: cursor, head: cursor },
      effects: [
        EditorView.scrollIntoView(cursor, { y: 'center' }),
        setSyncWordHighlight.of(hlTo > hlFrom ? { from: hlFrom, to: hlTo } : null),
      ],
      annotations: [
        externalSync.of(true),
        programmaticCursor.of(true),
        Transaction.addToHistory.of(false),
      ],
    });
    fileStates.set(activeFile.path, targetView.state);
    targetView.focus();

    if (hlTo > hlFrom) {
      syncHighlightTimer = setTimeout(() => {
        syncHighlightTimer = undefined;
        if (unmounted || syncHighlightSeq !== activeSeq || view !== targetView) {
          return;
        }
        clearEditorSyncHighlight(targetView);
      }, 2600);
    }
  }

  export function getCursorLocation(): { path: string; line: number; column: number } | null {
    if (!activeFile || activeFile.kind !== 'text') return null;
    if (view && editorLoadedPath === activeFile.path) {
      return { path: activeFile.path, ...lineAndColumnAt(view.state) };
    }
    const saved = fileStates.get(activeFile.path);
    if (saved) {
      return { path: activeFile.path, ...lineAndColumnAt(saved) };
    }
    return { path: activeFile.path, line: 1, column: 0 };
  }

  function syncCurrentCursor(): void {
    if (!canSyncToPdf || !onsyncToPdf || !activeFile || activeFile.kind !== 'text') return;
    const loc = getCursorLocation();
    if (!loc) return;
    onsyncToPdf(loc.path, loc.line, loc.column);
  }

  function handleUploadInput(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const selected = input.files ? Array.from(input.files) : [];
    input.value = '';
    if (selected.length > 0) {
      localBinaryError = null;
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

  function nextPathOpToken(path: string): number {
    const next = (pathOpTokens.get(path) ?? 0) + 1;
    pathOpTokens.set(path, next);
    return next;
  }

  function precheckProjectedFileLimits(targetPath: string, incomingByteSize: number): void {
    if (incomingByteSize > PROJECT_LIMITS.MAX_SINGLE_FILE_BYTES) {
      throw new Error(
        `File "${targetPath}" exceeds maximum single-file size of ${formatByteSize(PROJECT_LIMITS.MAX_SINGLE_FILE_BYTES)}`,
      );
    }

    const exists = project.files.some((f) => f.path === targetPath);
    const placeholder: ProjectFile = { path: targetPath, kind: 'text', text: '' };
    const projectedFiles = exists
      ? project.files.map((f) => (f.path === targetPath ? placeholder : f))
      : [...project.files, placeholder];

    // Checks file count, path length/depth/validity, duplicate paths, and file/dir prefix collisions
    validateProjectLimits(projectedFiles);

    let totalBytes = incomingByteSize;
    for (const f of project.files) {
      if (f.path === targetPath) continue;
      totalBytes +=
        f.kind === 'binary'
          ? (f.bytes?.byteLength ?? 0)
          : utf8CheckEncoder.encode(f.text ?? '').byteLength;
      if (totalBytes > PROJECT_LIMITS.MAX_PROJECT_BYTES) {
        throw new Error(
          `Project exceeds maximum total size of ${formatByteSize(PROJECT_LIMITS.MAX_PROJECT_BYTES)}`,
        );
      }
    }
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

    try {
      precheckProjectedFileLimits(normalized, 0);
    } catch (err) {
      addFileError = err instanceof Error ? err.message : String(err);
      return;
    }

    nextPathOpToken(normalized);
    onaddFile(
      {
        path: normalized,
        kind: 'text',
        text: '',
      },
      projectKey,
    );
    closeAddFileBar();
  }

  async function handleAddImageInput(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    const capturedProjectKey = projectKey;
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

    let targetPath: string;
    try {
      targetPath = normalizeProjectPath(candidatePath);
      precheckProjectedFileLimits(targetPath, file.size);
    } catch (err) {
      addFileError = err instanceof Error ? err.message : String(err);
      return;
    }

    const capturedExistingFile = project.files.find((f) => f.path === targetPath) ?? null;
    const opToken = nextPathOpToken(targetPath);

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (
        unmounted ||
        projectKey !== capturedProjectKey ||
        pathOpTokens.get(targetPath) !== opToken
      ) {
        return;
      }
      const liveExistingFile = project.files.find((f) => f.path === targetPath) ?? null;
      if (liveExistingFile !== capturedExistingFile) {
        return;
      }
      precheckProjectedFileLimits(targetPath, bytes.byteLength);
      onaddFile(
        {
          path: targetPath,
          kind: 'binary',
          bytes,
        },
        capturedProjectKey,
        capturedExistingFile,
      );
      closeAddFileBar();
    } catch (err) {
      if (
        unmounted ||
        projectKey !== capturedProjectKey ||
        pathOpTokens.get(targetPath) !== opToken
      ) {
        return;
      }
      addFileError = err instanceof Error ? err.message : String(err);
    }
  }

  async function handleReplaceBinaryInput(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || !activeFile || activeFile.kind !== 'binary') return;

    const capturedTargetFile = activeFile;
    const targetPath = capturedTargetFile.path;
    const capturedProjectKey = projectKey;
    localBinaryError = null;

    try {
      precheckProjectedFileLimits(targetPath, file.size);
    } catch (err) {
      localBinaryError = err instanceof Error ? err.message : String(err);
      return;
    }

    const opToken = nextPathOpToken(targetPath);

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (
        unmounted ||
        projectKey !== capturedProjectKey ||
        pathOpTokens.get(targetPath) !== opToken
      ) {
        return;
      }
      const liveTarget = project.files.find(
        (f) => f.path === targetPath && f.kind === 'binary',
      );
      if (!liveTarget || liveTarget !== capturedTargetFile) {
        return;
      }
      precheckProjectedFileLimits(targetPath, bytes.byteLength);
      onreplaceBinaryFile(targetPath, bytes, capturedProjectKey, capturedTargetFile);
    } catch (err) {
      if (
        unmounted ||
        projectKey !== capturedProjectKey ||
        pathOpTokens.get(targetPath) !== opToken
      ) {
        return;
      }
      localBinaryError = err instanceof Error ? err.message : String(err);
    }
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

  function handleDragOverCapture(event: DragEvent): void {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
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

  function handleDropCapture(event: DragEvent): void {
    if (!hasDraggedFiles(event)) return;
    consumeFileDropEvent(event);
  }

  function clearDisplayedError(): void {
    localBinaryError = null;
    onclearImportError?.();
  }
</script>

<section
  class="editor-card"
  class:drag-over={isDragOver}
  data-testid={testId}
  aria-label={title}
  ondragovercapture={handleDragOverCapture}
  ondragover={handleDragOverCapture}
  ondragleave={handleDragLeave}
  ondropcapture={handleDropCapture}
  ondrop={handleDropCapture}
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

      {#if canSyncToPdf && onsyncToPdf && activeFile?.kind === 'text'}
        <button
          type="button"
          class="ctrl-btn compact"
          data-testid={`${testId}-sync-pdf-btn`}
          title="Jump to this line in the PDF (Ctrl/Cmd+Click or Alt+Shift+J)"
          onclick={syncCurrentCursor}
        >
          Sync → PDF
        </button>
      {/if}

      <button
        type="button"
        class="ctrl-btn compact"
        class:active={addingFile}
        aria-pressed={addingFile}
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
        accept=".tex,.ltx,.bib,.bbl,.bst,.sty,.cls,.png,.jpg,.jpeg,.pdf,.zip,.tar,.gz,.tgz"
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

      <input
        bind:this={folderInputEl}
        type="file"
        webkitdirectory
        multiple
        data-testid={`${testId}-folder-input`}
        onchange={handleUploadInput}
        hidden
      />
      <button
        type="button"
        class="ctrl-btn compact"
        data-testid={`${testId}-folder-btn`}
        title="Select a project folder with .tex, .bib, and figure files"
        onclick={() => folderInputEl?.click()}
      >
        Folder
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

  {#if displayedError}
    <div class="import-error-bar" role="alert" data-testid={`${testId}-import-error`}>
      <span class="pill err import-error-pill">{displayedError}</span>
      {#if onclearImportError || localBinaryError}
        <button
          type="button"
          class="ctrl-btn compact"
          aria-label="Dismiss upload error"
          onclick={clearDisplayedError}
        >
          ×
        </button>
      {/if}
    </div>
  {/if}

  {#if importNotice}
    <div class="import-notice-bar" role="status" data-testid={`${testId}-import-notice`}>
      <span class="pill warn import-notice-pill">{importNotice}</span>
      {#if onclearImportNotice}
        <button
          type="button"
          class="ctrl-btn compact"
          aria-label="Dismiss skipped files notice"
          onclick={onclearImportNotice}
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
        Drop <code>.zip</code>, <code>.tar.gz</code>, folders, <code>.tex</code>, <code>.bib</code>,
        or images into {title}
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
    gap: 5px;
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

  .import-error-bar,
  .import-notice-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 8px;
    border-bottom: 1px solid var(--rule);
    flex-shrink: 0;
  }

  .import-error-bar {
    background: var(--slower-soft);
  }

  .import-notice-bar {
    background: var(--warn-soft);
  }

  .import-error-pill,
  .import-notice-pill {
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
