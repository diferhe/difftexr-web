import { tick } from 'svelte';
import { LIVE_CURSOR_FOLLOW_DEBOUNCE_MS } from './live-preview.ts';
import type { PageViewport } from './pdf.ts';
import {
  overlayProjectTextFiles, type DiffProjectSnapshot, type ResolvedDiagnosticTarget,
} from './project-ops.ts';
import {
  forwardSync, forwardSyncLineRange, getFileLinesOnPage, getSyncTexLinePages,
  getSyncTexLineRectsOnPage, inverseSync, syncTexRectToViewportRect, type SyncTexIndex,
} from './synctex.ts';
import {
  analyzeDisplayMathBlock, collectDisplayMathLogicalRows, displayBlockCanHaveTags,
  extractProjectDeclaredLengthInfo, findEnclosingDisplayMathBlock, isPureMathDelimiterLine,
  refineForwardSyncTarget, refineInverseSyncTarget, resolveDisplayMathRowOrdinal,
  type ForwardRefineOptions, type RefinedForwardTarget, type RefinedInverseTarget,
} from './synctex-text.ts';
import type {
  EditorJumpTarget, PdfInverseSyncPayload, PdfPageTextData, PdfSyncHighlight,
  ProjectTree, SyncTexForwardMatch, SyncTexInverseMatch, SyncTexRect,
} from './types.ts';

export interface SyncEditorHandle {
  scrollToLine: (line: number, target?: EditorJumpTarget) => void;
  getCursorLocation: () => { path: string; line: number; column: number } | null;
}

export interface SyncDiffSourceHandle {
  scrollToLine: (line: number, useWrappedIfFragment?: boolean, target?: EditorJumpTarget) => Promise<void>;
}

export interface SyncPdfPreviewHandle {
  cancelPendingFollow: () => void;
  cancelPendingSyncScroll: () => void;
  getPageTextContext: (
    pageNum: number,
    opts?: { gentle?: boolean },
  ) => Promise<{
    textData: PdfPageTextData | null;
    baseViewport: PageViewport | null;
    mediaBox: [number, number, number, number] | null;
  } | null>;
  scrollToSyncTarget: (
    page: number,
    rects: ReadonlyArray<SyncTexRect>,
    targetPdfId?: number,
    scrollOpts?: { gentle?: boolean; viewportRect?: SyncTexRect; isCurrent?: () => boolean },
  ) => Promise<void>;
}

export interface SyncTexCoordinatorDeps {
  getSourceRevision: () => number;
  getDiffRevision: () => number;
  getPdfRevision: () => number;
  getPdfCompileId: () => number;
  getPdfLoadedCompileId: () => number;
  getIsPdfStale: () => boolean;
  getLatestPdfBytes: () => Uint8Array | null;
  getLivePreview: () => boolean;
  getDiffProjectSnapshot: () => DiffProjectSnapshot | null;
  getNewProject: () => ProjectTree;
  getNewActiveFile: () => string;
  setNewActiveFile: (path: string) => void;
  getOutputTab: () => 'pdf' | 'source' | 'split';
  setOutputTab: (tab: 'pdf' | 'source' | 'split') => void;
  getNewEditorRef: () => SyncEditorHandle | undefined;
  getDiffSourceRef: () => SyncDiffSourceHandle | undefined;
  getPdfPreviewRef: () => SyncPdfPreviewHandle | undefined;
  processSyncTex: (
    rawSyncTexBytes: Uint8Array,
    lineMapText: string,
    mainDir: string,
    signal?: AbortSignal,
    pdfBytes?: Uint8Array,
  ) => Promise<{
    sourceIndex: SyncTexIndex | null;
    diffIndex: SyncTexIndex | null;
    pageMediaBoxes: Array<[number, number, number, number] | null>;
    mediaBoxesIncomplete: boolean;
  }>;
}

type PageTextContext = Awaited<ReturnType<SyncPdfPreviewHandle['getPageTextContext']>> | undefined;

function getLineText(text: string | undefined, line: number): string {
  if (!text || !Number.isFinite(line) || line < 1) return '';
  return text.split(/\r\n|\r|\n/)[Math.floor(line) - 1] ?? '';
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
      textFiles.length > 1 || info.declaredLengthMacros.size > 0 ? info.declaredLengthMacros : undefined,
    declaredGlueMacros: info.declaredGlueMacros.size > 0 ? info.declaredGlueMacros : undefined,
    isFleqn: info.isFleqn ? true : undefined,
  };
}

/**
 * Create the Svelte 5 runes controller managing SyncTeX indexing, forward/inverse jumps,
 * PDF highlights, notices, and live cursor-follow behavior.
 */
export function createSyncTexCoordinator(deps: SyncTexCoordinatorDeps) {
  let sourceSyncTexIndex = $state<SyncTexIndex | null>(null);
  let diffSyncTexIndex = $state<SyncTexIndex | null>(null);
  let syncTexPageMediaBoxes = $state<Array<[number, number, number, number] | null>>([]);
  let syncTexMediaBoxesIncomplete = $state(false);
  let syncTexDiffPath = $state<string | null>(null);
  let pdfSyncHighlight = $state<PdfSyncHighlight | null>(null);
  let syncNotice = $state<string | null>(null);
  let liveFollowCursor = $state(true);
  let liveCursorTarget = $state<{ path: string; line: number; column: number } | null>(null);
  let pendingFollowAfterCompile = $state(false);

  const isSourceSyncReady = $derived(Boolean(
    sourceSyncTexIndex && deps.getLatestPdfBytes() && !deps.getIsPdfStale() &&
      deps.getPdfRevision() === deps.getSourceRevision() &&
      deps.getPdfLoadedCompileId() > 0 && deps.getPdfLoadedCompileId() === deps.getPdfCompileId(),
  ));
  const isDiffSyncReady = $derived(Boolean(
    diffSyncTexIndex && deps.getLatestPdfBytes() && !deps.getIsPdfStale() &&
      deps.getPdfRevision() === deps.getSourceRevision() && deps.getDiffRevision() === deps.getPdfRevision() &&
      deps.getPdfLoadedCompileId() > 0 && deps.getPdfLoadedCompileId() === deps.getPdfCompileId(),
  ));
  const isPdfSyncReady = $derived(isSourceSyncReady || isDiffSyncReady);

  let followSeq = 0;
  let syncRequestSeq = 0;
  let syncHighlightSeq = 0;
  let unmounted = false;
  let cursorFollowTimer: ReturnType<typeof setTimeout> | undefined;
  let syncHighlightTimer: ReturnType<typeof setTimeout> | undefined;
  let syncNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  let syncTexAbortController: AbortController | null = null;

  const clearCursorFollowTimer = () => { if (cursorFollowTimer !== undefined) { clearTimeout(cursorFollowTimer); cursorFollowTimer = undefined; } };
  const clearHighlightTimer = () => { if (syncHighlightTimer !== undefined) { clearTimeout(syncHighlightTimer); syncHighlightTimer = undefined; } };
  const clearNoticeTimer = () => { if (syncNoticeTimer !== undefined) { clearTimeout(syncNoticeTimer); syncNoticeTimer = undefined; } };

  function abortPendingSyncTex(): void {
    if (syncTexAbortController) {
      syncTexAbortController.abort();
      syncTexAbortController = null;
    }
  }

  function clearSyncFeedback(): void {
    clearHighlightTimer();
    clearNoticeTimer();
    pdfSyncHighlight = null;
    syncNotice = null;
  }

  function cancelPendingCursorFollow(): void {
    followSeq += 1;
    pendingFollowAfterCompile = false;
    clearCursorFollowTimer();
    deps.getPdfPreviewRef()?.cancelPendingFollow();
    if (pdfSyncHighlight?.subtle) {
      clearHighlightTimer();
      pdfSyncHighlight = null;
    }
  }

  function flashPdfHighlight(highlight: Omit<PdfSyncHighlight, 'id'>): void {
    clearHighlightTimer();
    if (!highlight.viewportRect && !highlight.caret && highlight.rects.length === 0) {
      pdfSyncHighlight = null;
      return;
    }
    syncHighlightSeq += 1;
    const activeId = syncHighlightSeq;
    pdfSyncHighlight = { ...highlight, id: activeId };
    syncHighlightTimer = setTimeout(() => {
      syncHighlightTimer = undefined;
      if (pdfSyncHighlight?.id === activeId) pdfSyncHighlight = null;
    }, 2700);
  }

  function showSyncNotice(msg: string): void {
    clearNoticeTimer();
    syncNotice = msg;
    syncNoticeTimer = setTimeout(() => {
      syncNoticeTimer = undefined;
      if (syncNotice === msg) syncNotice = null;
    }, 3500);
  }

  function startSyncTexIndexing(
    rawSyncTexBytes: Uint8Array | null | undefined,
    pdfBytes: Uint8Array,
    lineMapText: string,
    mainDir: string,
    targetRevision: number,
    myPdfCompileId: number,
  ): void {
    if (!rawSyncTexBytes || rawSyncTexBytes.byteLength === 0) return;
    const ac = new AbortController();
    syncTexAbortController = ac;
    void deps
      .processSyncTex(rawSyncTexBytes, lineMapText, mainDir, ac.signal, pdfBytes)
      .then(({ sourceIndex, diffIndex, pageMediaBoxes, mediaBoxesIncomplete }) => {
        if (unmounted || ac.signal.aborted || myPdfCompileId !== deps.getPdfCompileId() || targetRevision !== deps.getSourceRevision()) return;
        sourceSyncTexIndex = sourceIndex;
        diffSyncTexIndex = diffIndex;
        syncTexPageMediaBoxes = pageMediaBoxes;
        syncTexMediaBoxesIncomplete = mediaBoxesIncomplete;
      })
      .catch(() => {})
      .finally(() => { if (syncTexAbortController === ac) syncTexAbortController = null; });
  }

  function resetForClearedOutputs(): void {
    cancelPendingCursorFollow();
    syncRequestSeq += 1;
    abortPendingSyncTex();
    clearSyncFeedback();
    liveCursorTarget = null;
    sourceSyncTexIndex = null;
    diffSyncTexIndex = null;
    syncTexPageMediaBoxes = [];
    syncTexMediaBoxesIncomplete = false;
    syncTexDiffPath = null;
  }

  function onPdfPublished(event: {
    pdf: Uint8Array; mainTexPath: string; lineMapText: string; mainDir: string;
    targetRevision: number; pdfCompileId: number; startSyncTex: boolean; rawSyncTexBytes?: Uint8Array | null;
  }): void {
    abortPendingSyncTex();
    syncRequestSeq += 1;
    sourceSyncTexIndex = null;
    diffSyncTexIndex = null;
    syncTexPageMediaBoxes = [];
    syncTexMediaBoxesIncomplete = false;
    syncTexDiffPath = event.mainTexPath;
    clearSyncFeedback();
    if (event.startSyncTex) {
      startSyncTexIndexing(
        event.rawSyncTexBytes, event.pdf, event.lineMapText, event.mainDir, event.targetRevision, event.pdfCompileId,
      );
    }
  }

  function bumpSyncRequestSeq(): void { syncRequestSeq += 1; }
  function clearCursorTargetAndCancelFollow(): void { liveCursorTarget = null; cancelPendingCursorFollow(); }
  function captureLiveCursorTarget(): void {
    const loc = deps.getNewEditorRef()?.getCursorLocation() ?? null;
    liveCursorTarget = loc && loc.path === deps.getNewActiveFile() ? loc : null;
  }
  function markPendingFollowOnLiveEnable(): void {
    pendingFollowAfterCompile = liveFollowCursor && liveCursorTarget !== null;
  }
  function followCurrentCursorIfReady(): void {
    if (liveFollowCursor && liveCursorTarget && isSourceSyncReady && deps.getOutputTab() !== 'source') {
      void runGentleCursorFollow(liveCursorTarget.path, liveCursorTarget.line, liveCursorTarget.column);
    }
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
      const skipStartLine =
        displayBlock.endLine > displayBlock.startLine &&
        isPureMathDelimiterLine(lines[displayBlock.startLine - 1] ?? '');
      const match =
        forwardSyncLineRange(index, filePath, line, displayBlock.startLine, displayBlock.endLine, { skipStartLine }) ??
        forwardSync(index, filePath, line);
      if (!match) return null;

      const blockAnalysis = analyzeDisplayMathBlock(lines, displayBlock.startLine, displayBlock.endLine, {
        envName: displayBlock.envName, declaredLengthMacros,
      });
      const logicalRows = collectDisplayMathLogicalRows(
        lines, displayBlock.startLine, displayBlock.endLine, blockAnalysis,
      );
      const clampedLine = Math.max(1, Math.floor(line));
      const { blockLineIndex, blockLineCount } = resolveDisplayMathRowOrdinal(logicalRows, clampedLine, column);
      const maskedLine = blockAnalysis.byLine.get(clampedLine)?.maskedText ?? (lines[clampedLine - 1] ?? '');
      const lineSharedByRows = logicalRows.filter((r) => r.lines.includes(clampedLine)).length > 1;
      const activeSeg = lineSharedByRows
        ? logicalRows[blockLineIndex]?.segments.find((s) => s.line === clampedLine)
        : undefined;

      return {
        match,
        lineText: activeSeg ? maskedLine.slice(activeSeg.startCol, activeSeg.endCol) : maskedLine,
        cursorCol: activeSeg
          ? Math.max(0, Math.min(column - activeSeg.startCol, activeSeg.endCol - activeSeg.startCol))
          : column,
        refineOpts: {
          mathMode: true,
          initialInMath: clampedLine > displayBlock.startLine || Boolean(activeSeg && activeSeg.startCol > 0),
          blockLineIndex,
          blockLineCount,
          allowEquationTags: displayBlockCanHaveTags(displayBlock.envName, blockAnalysis.hasExplicitTag),
          explicitTagLabels: blockAnalysis.explicitTagLabels.size > 0 ? blockAnalysis.explicitTagLabels : undefined,
          declaredLengthMacros,
        },
      };
    }

    const match = forwardSync(index, filePath, line);
    if (!match) return null;
    const targetLine = match.exact ? line : match.matchedLine;
    return {
      match,
      lineText: getLineText(fileText, targetLine),
      cursorCol: match.matchedLine === line ? column : 0,
      refineOpts: declaredLengthMacros ? { declaredLengthMacros } : undefined,
    };
  }

  function resolveNewProjectForwardContext(index: SyncTexIndex, path: string, line: number, column: number) {
    const newProj = deps.getNewProject();
    const fileText = newProj.files.find((f) => f.path === path && f.kind === 'text')?.text;
    const declaredLengthMacros = getProjectDeclaredLengthInfo(newProj.files, newProj.mainFile, path, line)
      .declaredLengthMacros;
    return resolveForwardMatchContext(index, path, fileText, line, column, declaredLengthMacros);
  }

  async function resolveRefinedForwardTarget(
    match: SyncTexForwardMatch,
    sourceLineText: string,
    cursorCol: number,
    opts?: ForwardRefineOptions,
    gentle = false,
  ): Promise<RefinedForwardTarget | null> {
    const ctx = await deps.getPdfPreviewRef()?.getPageTextContext(match.page, { gentle });
    if (!ctx?.baseViewport || match.rects.length === 0) return null;
    const vpRects = match.rects.map((r) => syncTexRectToViewportRect(r, ctx.baseViewport!, ctx.mediaBox));
    return refineForwardSyncTarget(vpRects, ctx.textData, sourceLineText, cursorCol, opts);
  }

  async function executeForwardSync(
    requireDiff: boolean,
    staleMessage: string,
    line: number,
    resolveMatch: () => {
      displayPath: string;
      fwdCtx: NonNullable<ReturnType<typeof resolveForwardMatchContext>>;
    } | { missingPath: string } | null,
  ): Promise<void> {
    cancelPendingCursorFollow();
    const mySyncSeq = ++syncRequestSeq;
    deps.getPdfPreviewRef()?.cancelPendingSyncScroll();
    if (!deps.getLatestPdfBytes()) {
      showSyncNotice('Compile PDF first for SyncTeX');
      return;
    }
    const diffMismatch = requireDiff && deps.getDiffRevision() !== deps.getPdfRevision();
    if (deps.getIsPdfStale() || deps.getPdfRevision() !== deps.getSourceRevision() || diffMismatch) {
      showSyncNotice(staleMessage);
      return;
    }
    const pdfId = deps.getPdfCompileId();
    const resolved =
      deps.getPdfLoadedCompileId() > 0 && deps.getPdfLoadedCompileId() === pdfId ? resolveMatch() : null;
    if (!resolved) {
      showSyncNotice('SyncTeX is not ready yet');
      return;
    }
    if ('missingPath' in resolved) {
      showSyncNotice(`No PDF location for ${resolved.missingPath}:${line}`);
      return;
    }

    const isStillCurrent = () =>
      !unmounted && mySyncSeq === syncRequestSeq && deps.getPdfCompileId() === pdfId &&
      !deps.getIsPdfStale() && (!requireDiff || deps.getDiffRevision() === deps.getPdfRevision()) &&
      deps.getPdfLoadedCompileId() === pdfId;

    if (deps.getOutputTab() === 'source') {
      deps.setOutputTab('pdf');
      await tick();
    }
    if (!isStillCurrent()) return;

    const { match, lineText, cursorCol, refineOpts } = resolved.fwdCtx;
    const refined = await resolveRefinedForwardTarget(match, lineText, cursorCol, refineOpts);
    if (!isStillCurrent()) return;

    const fallbackRects = match.rects.slice(0, 1);
    flashPdfHighlight({ page: match.page, viewportRect: refined?.viewportRect, caret: refined?.caret, rects: fallbackRects });
    showSyncNotice(
      match.exact || refined?.matchedWord
        ? `${resolved.displayPath}:${line} → p.${match.page}`
        : `${resolved.displayPath}:${line} (≈${match.matchedLine}) → p.${match.page}`,
    );
    await deps.getPdfPreviewRef()?.scrollToSyncTarget(match.page, fallbackRects, pdfId, {
      viewportRect: refined?.viewportRect,
      isCurrent: () => !unmounted && mySyncSeq === syncRequestSeq,
    });
  }

  function handleForwardSyncFromNew(path: string, line: number, column = 0): Promise<void> {
    return executeForwardSync(false, 'Source changed since last compile — recompile for SyncTeX', line, () => {
      if (!sourceSyncTexIndex) return null;
      const fwdCtx = resolveNewProjectForwardContext(sourceSyncTexIndex, path, line, column);
      return fwdCtx ? { displayPath: path, fwdCtx } : { missingPath: path };
    });
  }

  function handleForwardSyncFromDiff(compiledLine: number, column = 0): Promise<void> {
    return executeForwardSync(true, 'Diff or source changed — recompile for SyncTeX', compiledLine, () => {
      if (!diffSyncTexIndex || !syncTexDiffPath) return null;
      const snap = deps.getDiffProjectSnapshot();
      const diffText = snap?.result.compilableText;
      const declaredLengthMacros =
        diffText !== undefined
          ? getProjectDeclaredLengthInfo(
              overlayProjectTextFiles(snap?.newSnap.files ?? deps.getNewProject().files, syncTexDiffPath, diffText),
              syncTexDiffPath, syncTexDiffPath, compiledLine,
            ).declaredLengthMacros
          : undefined;
      const fwdCtx = resolveForwardMatchContext(
        diffSyncTexIndex, syncTexDiffPath, diffText, compiledLine, column, declaredLengthMacros,
      );
      return fwdCtx ? { displayPath: syncTexDiffPath, fwdCtx } : { missingPath: syncTexDiffPath };
    });
  }

  async function runGentleCursorFollow(path: string, line: number, column = 0): Promise<void> {
    const pdfId = deps.getPdfCompileId();
    if (
      !deps.getLivePreview() || !liveFollowCursor || path !== deps.getNewActiveFile() ||
      !deps.getLatestPdfBytes() || deps.getIsPdfStale() || deps.getPdfRevision() !== deps.getSourceRevision() ||
      deps.getPdfLoadedCompileId() <= 0 || deps.getPdfLoadedCompileId() !== pdfId ||
      !sourceSyncTexIndex || deps.getOutputTab() === 'source'
    ) {
      return;
    }
    const myFollowSeq = ++followSeq;
    const mySyncSeq = ++syncRequestSeq;
    const fwdCtx = resolveNewProjectForwardContext(sourceSyncTexIndex, path, line, column);
    if (!fwdCtx) return;

    const refined = await resolveRefinedForwardTarget(
      fwdCtx.match, fwdCtx.lineText, fwdCtx.cursorCol, fwdCtx.refineOpts, true,
    );
    if (
      unmounted || myFollowSeq !== followSeq || mySyncSeq !== syncRequestSeq ||
      path !== deps.getNewActiveFile() || deps.getPdfCompileId() !== pdfId ||
      deps.getPdfLoadedCompileId() !== pdfId || deps.getIsPdfStale() ||
      !deps.getLivePreview() || !liveFollowCursor || deps.getOutputTab() === 'source'
    ) {
      return;
    }

    const fallbackRects = fwdCtx.match.rects.slice(0, 1);
    flashPdfHighlight({
      page: fwdCtx.match.page, viewportRect: refined?.viewportRect, caret: refined?.caret,
      rects: fallbackRects, subtle: true,
    });
    await deps.getPdfPreviewRef()?.scrollToSyncTarget(fwdCtx.match.page, fallbackRects, pdfId, {
      gentle: true, viewportRect: refined?.viewportRect,
      isCurrent: () => !unmounted && myFollowSeq === followSeq && mySyncSeq === syncRequestSeq,
    });
  }

  function handleNewCursorChange(path: string, line: number, column: number, fromEdit: boolean): void {
    if (path !== deps.getNewActiveFile()) return;
    liveCursorTarget = { path, line, column };
    if (!deps.getLivePreview() || !liveFollowCursor) return;
    if (fromEdit) {
      pendingFollowAfterCompile = true;
      clearCursorFollowTimer();
      return;
    }
    clearCursorFollowTimer();
    if (deps.getOutputTab() === 'source') return;
    if (!isSourceSyncReady) {
      pendingFollowAfterCompile = true;
      return;
    }
    pendingFollowAfterCompile = false;
    cursorFollowTimer = setTimeout(() => {
      cursorFollowTimer = undefined;
      if (
        !unmounted && deps.getLivePreview() && liveFollowCursor && isSourceSyncReady &&
        deps.getOutputTab() !== 'source' && path === deps.getNewActiveFile() &&
        liveCursorTarget?.path === path && liveCursorTarget?.line === line && liveCursorTarget?.column === column
      ) {
        void runGentleCursorFollow(path, line, column);
      }
    }, LIVE_CURSOR_FOLLOW_DEBOUNCE_MS);
  }

  function handleToggleLiveFollow(enabled: boolean): void {
    liveFollowCursor = enabled;
    if (!enabled) {
      cancelPendingCursorFollow();
      return;
    }
    if (deps.getLivePreview() && isSourceSyncReady && deps.getOutputTab() !== 'source') {
      const activeFile = deps.getNewActiveFile();
      const loc =
        (liveCursorTarget?.path === activeFile ? liveCursorTarget : null) ??
        deps.getNewEditorRef()?.getCursorLocation() ?? null;
      if (loc && loc.path === activeFile) {
        liveCursorTarget = loc;
        void runGentleCursorFollow(loc.path, loc.line, loc.column);
      }
    }
  }

  function showInverseMatchFeedback(match: SyncTexInverseMatch, refined: RefinedInverseTarget, page: number): void {
    flashPdfHighlight({
      page, viewportRect: refined.clickedWordRect, caret: refined.clickedCaret,
      rects: match.rect ? [match.rect] : [],
    });
    showSyncNotice(
      refined.matchQuality === 'exact' ? `${match.file}:${refined.line}` : `${match.file}:≈${refined.line}`,
    );
  }

  async function commitDiffInverseJump(
    diffMatch: SyncTexInverseMatch,
    refined: RefinedInverseTarget,
    page: number,
    mySyncSeq: number,
  ): Promise<void> {
    showInverseMatchFeedback(diffMatch, refined, page);
    if (deps.getOutputTab() === 'pdf') deps.setOutputTab('source');
    await tick();
    if (unmounted || mySyncSeq !== syncRequestSeq) return;
    await deps.getDiffSourceRef()?.scrollToLine(refined.line, true, {
      fromCol: refined.fromCol, toCol: refined.toCol, cursorCol: refined.cursorCol,
    });
  }

  function refineInverseMatch(
    index: SyncTexIndex | null, match: SyncTexInverseMatch, targetText: string,
    lengthFiles: ReadonlyArray<ProjectTree['files'][number]>, lengthMainFile: string,
    page: number, vpX: number, vpY: number, fromKeyboard: boolean, ctx: PageTextContext,
  ): RefinedInverseTarget {
    const pageLines = index ? getFileLinesOnPage(index, match.file, page) : undefined;
    const lineRects =
      index && ctx?.baseViewport
        ? getSyncTexLineRectsOnPage(index, match.file, match.line, page).map((r) =>
            syncTexRectToViewportRect(r, ctx.baseViewport!, ctx.mediaBox),
          )
        : undefined;
    const lenInfo = getProjectDeclaredLengthInfo(lengthFiles, lengthMainFile, match.file, match.line);
    return refineInverseSyncTarget(ctx?.textData ?? null, vpX, vpY, targetText, match.line, {
      fromKeyboard, pageDisplayLines: pageLines,
      declaredLengthMacros: lenInfo.declaredLengthMacros, declaredGlueMacros: lenInfo.declaredGlueMacros,
      isFleqn: lenInfo.isFleqn, syncTexLineRects: lineRects,
      getSyncTexLinePages: index ? (ln: number) => getSyncTexLinePages(index, match.file, ln) : undefined,
    });
  }

  async function handleInverseSync(payload: PdfInverseSyncPayload): Promise<void> {
    const { page, xPt, yPt, vpX, vpY, fromKeyboard } = payload;
    cancelPendingCursorFollow();
    const mySyncSeq = ++syncRequestSeq;
    deps.getPdfPreviewRef()?.cancelPendingSyncScroll();
    if (!isPdfSyncReady) {
      showSyncNotice(
        deps.getIsPdfStale() || deps.getPdfRevision() !== deps.getSourceRevision()
          ? 'Source changed since last compile — recompile for SyncTeX'
          : 'SyncTeX is not ready yet',
      );
      return;
    }

    const targetPdfId = deps.getPdfCompileId();
    const newProj = deps.getNewProject();
    const editableNewFiles = new Set(newProj.files.filter((f) => f.kind === 'text').map((f) => f.path));
    const invOpts = fromKeyboard ? { fallbackAnyOnPage: true } : undefined;
    const srcMatch =
      isSourceSyncReady && sourceSyncTexIndex
        ? inverseSync(sourceSyncTexIndex, page, xPt, yPt, editableNewFiles, invOpts)
        : null;
    const diffMatch =
      isDiffSyncReady && diffSyncTexIndex
        ? inverseSync(diffSyncTexIndex, page, xPt, yPt, syncTexDiffPath ? new Set([syncTexDiffPath]) : undefined, invOpts)
        : null;
    if (!srcMatch && !diffMatch) {
      showSyncNotice('No SyncTeX mapping here');
      return;
    }

    const ctx = await deps.getPdfPreviewRef()?.getPageTextContext(page);
    if (
      unmounted || mySyncSeq !== syncRequestSeq || !isPdfSyncReady ||
      deps.getPdfCompileId() !== targetPdfId || deps.getPdfLoadedCompileId() !== targetPdfId
    ) {
      return;
    }

    const snap = deps.getDiffProjectSnapshot();
    const refineDiff = (dm: SyncTexInverseMatch): RefinedInverseTarget => {
      const targetDiffText = snap?.result.compilableText ?? '';
      return refineInverseMatch(
        diffSyncTexIndex, dm, targetDiffText,
        overlayProjectTextFiles(snap?.newSnap.files ?? newProj.files, dm.file, targetDiffText),
        dm.file, page, vpX, vpY, fromKeyboard, ctx,
      );
    };

    if (srcMatch) {
      const targetText = newProj.files.find((f) => f.path === srcMatch.file && f.kind === 'text')?.text ?? '';
      const refined = refineInverseMatch(
        sourceSyncTexIndex, srcMatch, targetText, newProj.files, newProj.mainFile, page, vpX, vpY, fromKeyboard, ctx,
      );
      if (refined.matchQuality !== 'exact' && diffMatch) {
        const diffRefined = refineDiff(diffMatch);
        const diffLexicallyBetter =
          diffRefined.matchQuality === 'exact' || (diffRefined.matchedWord && !refined.matchedWord) ||
          (!srcMatch.exact && diffMatch.exact && refined.matchQuality === 'fallback');
        if (diffLexicallyBetter) {
          await commitDiffInverseJump(diffMatch, diffRefined, page, mySyncSeq);
          return;
        }
      }

      showInverseMatchFeedback(srcMatch, refined, page);
      deps.setNewActiveFile(srcMatch.file);
      await tick();
      if (unmounted || mySyncSeq !== syncRequestSeq) return;
      deps.getNewEditorRef()?.scrollToLine(refined.line, {
        fromCol: refined.fromCol, toCol: refined.toCol, cursorCol: refined.cursorCol,
      });
      return;
    }

    if (diffMatch) {
      await commitDiffInverseJump(diffMatch, refineDiff(diffMatch), page, mySyncSeq);
    }
  }

  async function jumpToDiagnosticTarget(resolved: ResolvedDiagnosticTarget): Promise<void> {
    cancelPendingCursorFollow();
    const mySyncSeq = ++syncRequestSeq;
    deps.getPdfPreviewRef()?.cancelPendingSyncScroll();
    if (resolved.kind === 'diff-source') {
      if (deps.getOutputTab() === 'pdf') deps.setOutputTab('source');
      await tick();
      if (unmounted || mySyncSeq !== syncRequestSeq) return;
      await deps.getDiffSourceRef()?.scrollToLine(resolved.line, true);
      return;
    }
    deps.setNewActiveFile(resolved.path);
    await tick();
    if (unmounted || mySyncSeq !== syncRequestSeq) return;
    deps.getNewEditorRef()?.scrollToLine(resolved.line);
  }

  function attachEffects(): void {
    $effect(() => {
      if (deps.getIsPdfStale()) abortPendingSyncTex();
      if (deps.getIsPdfStale() || deps.getPdfLoadedCompileId() !== deps.getPdfCompileId()) {
        clearHighlightTimer();
        pdfSyncHighlight = null;
      }
    });

    $effect(() => {
      if (
        deps.getLivePreview() && liveFollowCursor && pendingFollowAfterCompile && isSourceSyncReady &&
        liveCursorTarget && liveCursorTarget.path === deps.getNewActiveFile() && deps.getOutputTab() !== 'source'
      ) {
        const target = liveCursorTarget;
        pendingFollowAfterCompile = false;
        void runGentleCursorFollow(target.path, target.line, target.column);
      }
    });
  }

  function dispose(): void {
    unmounted = true;
    clearCursorFollowTimer();
    abortPendingSyncTex();
    clearSyncFeedback();
  }

  return {
    get sourceSyncTexIndex() { return sourceSyncTexIndex; },
    get diffSyncTexIndex() { return diffSyncTexIndex; },
    get syncTexPageMediaBoxes() { return syncTexPageMediaBoxes; },
    get syncTexMediaBoxesIncomplete() { return syncTexMediaBoxesIncomplete; },
    get syncTexDiffPath() { return syncTexDiffPath; },
    get pdfSyncHighlight() { return pdfSyncHighlight; },
    get syncNotice() { return syncNotice; },
    get liveFollowCursor() { return liveFollowCursor; },
    get liveCursorTarget() { return liveCursorTarget; },
    get pendingFollowAfterCompile() { return pendingFollowAfterCompile; },
    get isSourceSyncReady() { return isSourceSyncReady; },
    get isDiffSyncReady() { return isDiffSyncReady; },
    get isPdfSyncReady() { return isPdfSyncReady; },
    attachEffects, startSyncTexIndexing, abortPendingSyncTex, clearSyncFeedback,
    cancelPendingCursorFollow, flashPdfHighlight, showSyncNotice, resetForClearedOutputs,
    onPdfPublished, bumpSyncRequestSeq, clearCursorTargetAndCancelFollow, captureLiveCursorTarget,
    markPendingFollowOnLiveEnable, followCurrentCursorIfReady, resolveForwardMatchContext,
    handleForwardSyncFromNew, handleForwardSyncFromDiff, runGentleCursorFollow,
    handleNewCursorChange, handleToggleLiveFollow, commitDiffInverseJump, handleInverseSync,
    jumpToDiagnosticTarget, dispose,
  };
}
