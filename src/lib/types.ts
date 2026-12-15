export type DiffStyle = 'underline' | 'cfont';
export type MathMarkup = 'whole' | 'fine';
export type CitationMarkup = 'whole' | 'keys' | 'off';

export interface DiffOptions {
  style: DiffStyle;
  mathMarkup: MathMarkup;
  citationMarkup: CitationMarkup;
  addColor: string;
  delColor: string;
  textCommands: string[];
  timeLimitMs: number | null;
}

export const DEFAULT_DIFF_OPTIONS: DiffOptions = {
  style: 'underline',
  mathMarkup: 'whole',
  citationMarkup: 'whole',
  addColor: 'blue',
  delColor: 'red',
  textCommands: [],
  timeLimitMs: 10_000,
};

export interface DiffResult {
  text: string;
  compilableText: string;
  isFragment: boolean;
  usesGraphics: boolean;
  wrapperHeaderLines: number;
  lineMap: number[];
  lineMapText: string;
}

export type EngineKind = 'pdflatex' | 'xelatex';

export type BusyTexStage = 'idle' | 'loading' | 'ready' | 'compiling' | 'error';

export interface Diagnostic {
  severity: 'error' | 'warning';
  message: string;
  line: number | null;
  rawLine: string;
}

export interface CompileResult {
  success: boolean;
  pdf: Uint8Array | null;
  log: string;
  rewrittenLog: string;
  diagnostics: Diagnostic[];
  compileMs: number;
  errorMessage?: string;
}

export interface DemoPreset {
  id: string;
  name: string;
  description: string;
  oldTex: string;
  newTex: string;
  defaultOptions?: Partial<DiffOptions>;
}
