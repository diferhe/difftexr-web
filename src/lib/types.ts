export type DiffStyle = 'underline' | 'cfont';
export type MathMarkup = 'whole' | 'fine';
export type CitationMarkup = 'whole' | 'keys' | 'off';
export type GraphicsMarkup = 'new-only' | 'both' | 'none';
export type BibBackend = 'auto' | 'bibtex8' | 'biber' | 'none';

export interface DiffOptions {
  style: DiffStyle;
  mathMarkup: MathMarkup;
  citationMarkup: CitationMarkup;
  graphicsMarkup: GraphicsMarkup;
  flatten: boolean;
  addColor: string;
  delColor: string;
  textCommands: string[];
  timeLimitMs: number | null;
  outputName?: string;
}

export const DEFAULT_DIFF_OPTIONS: DiffOptions = {
  style: 'underline',
  mathMarkup: 'whole',
  citationMarkup: 'whole',
  graphicsMarkup: 'new-only',
  flatten: true,
  addColor: 'blue',
  delColor: 'red',
  textCommands: [],
  timeLimitMs: 10_000,
};

export interface ProjectFile {
  path: string;
  kind: 'text' | 'binary';
  text?: string;
  bytes?: Uint8Array;
}

export interface ProjectTree {
  mainFile: string;
  files: ProjectFile[];
  sourceLabel?: string;
}

export interface ImportUploadResult {
  mode: 'archive' | 'files';
  tree?: ProjectTree;
  addedFiles?: ProjectFile[];
  label?: string;
  skippedFiles: string[];
}

export interface OldImageAsset {
  path: string;
  bytes: Uint8Array;
}

export interface DiffResult {
  text: string;
  compilableText: string;
  isFragment: boolean;
  usesGraphics: boolean;
  wrapperHeaderLines: number;
  lineMap: number[];
  lineMapText: string;
  oldImages: OldImageAsset[];
  flattenWarnings: string[];
  sourceFiles: string[];
  lineMapFileIndices: number[];
}

export type EngineKind = 'pdflatex' | 'xelatex';

export type BusyTexStage = 'idle' | 'loading' | 'ready' | 'compiling' | 'error';

export interface Diagnostic {
  severity: 'error' | 'warning';
  message: string;
  file: string | null;
  line: number | null;
  rawLine: string;
}

export interface SyncTexRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SyncTexForwardMatch {
  page: number;
  rects: SyncTexRect[];
  matchedLine: number;
  exact: boolean;
}

export interface SyncTexInverseMatch {
  file: string;
  line: number;
  column: number;
  page: number;
  rect: SyncTexRect | null;
  exact: boolean;
}

export interface PdfTextSpan {
  str: string;
  left: number;
  top: number;
  width: number;
  height: number;
  baselineX?: number;
  baselineY: number;
  dirX?: number;
  dirY?: number;
  advance?: number;
  fontName?: string;
  fontFamily?: string;
  hasEOL: boolean;
}

export interface PdfPageTextData {
  pageNum: number;
  viewportWidth: number;
  viewportHeight: number;
  rotation?: 0 | 90 | 180 | 270;
  spans: PdfTextSpan[];
}

export interface PdfSyncCaret {
  x: number;
  top: number;
  height: number;
  width?: number;
}

export interface PdfSyncHighlight {
  page: number;
  viewportRect?: SyncTexRect;
  caret?: PdfSyncCaret;
  rects: SyncTexRect[];
  id: number;
  subtle?: boolean;
}

export interface PdfInverseSyncPayload {
  page: number;
  xPt: number;
  yPt: number;
  vpX: number;
  vpY: number;
  fromKeyboard: boolean;
}

export interface EditorJumpTarget {
  fromCol: number;
  toCol: number;
  cursorCol: number;
}

export interface CompileResult {
  success: boolean;
  pdf: Uint8Array | null;
  log: string;
  rewrittenLog: string;
  rawSyncTexBytes?: Uint8Array | null;
  rawSyncTex?: string | null;
  synctex?: string | null;
  diagnostics: Diagnostic[];
  compileMs: number;
  errorMessage?: string;
  isDraft?: boolean;
  usedCachedAux?: boolean;
  usedPrecompiledPreamble?: boolean;
  auxFiles?: Array<{ path: string; bytes: Uint8Array }>;
  auxTruncated?: boolean;
  failureKind?: 'tex' | 'bib' | 'timeout' | 'worker' | 'cancelled';
}

export interface DemoPreset {
  id: string;
  name: string;
  description: string;
  oldProject: ProjectTree;
  newProject: ProjectTree;
  defaultOptions?: Partial<DiffOptions>;
}
