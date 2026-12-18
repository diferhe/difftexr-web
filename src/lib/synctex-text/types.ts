import type { PdfSyncCaret, PdfTextSpan, SyncTexRect } from '../types.ts';

export interface SourceToken {
  text: string;
  norm: string;
  startCol: number;
  endCol: number;
  kind: 'word' | 'number' | 'macro' | 'math';
  line?: number;
  rawSym?: string;
  inMath?: boolean;
  charStarts?: number[];
  charEnds?: number[];
}

export interface DisplayMathBlock {
  startLine: number;
  endLine: number;
  envName: string;
  isMultiRow: boolean;
  startCol?: number;
  endCol?: number;
}

export interface PdfWord {
  text: string;
  norm: string;
  left: number;
  top: number;
  width: number;
  height: number;
  baselineY: number;
  lineIndex: number;
  wordIndex: number;
  gutterBefore: boolean;
  charXs: number[];
  endsWithHyphen?: boolean;
  splitPartnerIndex?: number;
  splitJoinedNorm?: string;
  splitPrefixLen?: number;
  dirX?: number;
  dirY?: number;
  advanceOriginX?: number;
  advanceOriginY?: number;
  charOffsets?: number[];
}

export interface PdfMathToken extends PdfWord {
  rawSym?: string;
  fontName?: string;
  isEquationTag?: boolean;
  isMathSym?: boolean;
  isSubAtom?: boolean;
  subAtoms?: PdfMathToken[];
}

export interface ForwardRefineOptions {
  mathMode?: boolean;
  initialInMath?: boolean;
  blockLineIndex?: number;
  blockLineCount?: number;
  allowEquationTags?: boolean;
  explicitTagLabels?: ReadonlySet<string>;
  declaredLengthMacros?: ReadonlySet<string>;
}

export interface BuildPdfMathTokenOptions {
  allowEquationTags?: boolean;
  allowIsolatedMarginTags?: boolean;
  literalParenTags?: ReadonlySet<string>;
  multiChunkLiteralParenTags?: ReadonlySet<string>;
  explicitTagLabels?: ReadonlySet<string>;
}

export interface RefinedForwardTarget {
  viewportRect: SyncTexRect;
  caret: PdfSyncCaret;
  matchedWord: boolean;
  matchedText?: string;
}

export type InverseMatchQuality = 'exact' | 'context' | 'fallback';

export interface RefinedInverseTarget {
  line: number;
  fromCol: number;
  toCol: number;
  cursorCol: number;
  matchedWord: boolean;
  matchQuality: InverseMatchQuality;
  clickedWordRect?: SyncTexRect;
  clickedCaret?: PdfSyncCaret;
}

export interface DisplayMathLineSegment {
  startCol: number;
  endCol: number;
  hasBody: boolean;
  endedByBreak: boolean;
  explicitTagLabels: Set<string>;
}

export interface DisplayMathRowSegment {
  line: number;
  startCol: number;
  endCol: number;
}

export interface AnalyzedDisplayMathLine {
  lineNumber: number;
  kind: 'blank' | 'delimiter' | 'metadata' | 'body';
  isNonBody: boolean;
  maskedText: string;
  endsRow: boolean;
  hasExplicitTag: boolean;
  explicitTagLabels: Set<string>;
  literalParenTags: Set<string>;
  standaloneLiteralParenTags: Set<string>;
  segments: DisplayMathLineSegment[];
  proseRanges: Array<{ startCol: number; endCol: number }>;
}

export interface AnalyzedDisplayMathBlock {
  byLine: Map<number, AnalyzedDisplayMathLine>;
  hasExplicitTag: boolean;
  explicitTagLabels: Set<string>;
  literalParenTags: Set<string>;
  standaloneLiteralParenTags: Set<string>;
}

export interface DisplayMathLogicalRow {
  rowIndex: number;
  lines: number[];
  segments: DisplayMathRowSegment[];
  representativeLine: number;
  explicitTagLabels?: Set<string>;
}

export interface ProjectDeclaredLengthInfo {
  declaredLengthMacros: Set<string>;
  declaredGlueMacros: Set<string>;
  isFleqn: boolean;
}

export interface WrapMacroSpec {
  skipRequired: number;
  allowStar: boolean;
  maxOptional: number;
}

export interface SkipMacroSpec {
  required: number;
  allowStar: boolean;
  maxOptional: number;
  optionalCmdFirst?: boolean;
}

export interface ExpandedSpanChar {
  char: string;
  weight: number;
  isTrueHyphen: boolean;
  fontName?: string;
}

export interface RotatedSpanInfo {
  dirX: number;
  dirY: number;
  originX: number;
  originY: number;
  totalAdv: number;
}

export interface VisualLineGroup {
  spans: PdfTextSpan[];
  baselineY: number;
  top: number;
  bottom: number;
  height: number;
  maxHeight: number;
  primaryBaselines: number[];
  hasRotatedSpan: boolean;
}

export interface RotatedChunkContext {
  span: PdfTextSpan;
  rot: RotatedSpanInfo;
  charOffsets: number[];
}

export interface RunChunk {
  chars: ExpandedSpanChar[];
  charXs: number[];
  top: number;
  bottom: number;
  right: number;
  heightSum: number;
  spanCount: number;
  gutterBefore: boolean;
  rotatedSpan?: RotatedChunkContext;
}

export interface LineWordCandidateInfo {
  firstWordIdx: number;
  lastWordIdx: number;
  lastWordTrailingHyphen: boolean;
  segLeft: number;
  segRight: number;
  baselineY: number;
  lineHeight: number;
}

export type PageRotation = 0 | 90 | 180 | 270;

export interface MathRunChunk {
  chars: ExpandedSpanChar[];
  charXs: number[];
  top: number;
  bottom: number;
  right: number;
  heightSum: number;
  spanCount: number;
  gutterBefore: boolean;
  lastSpanHeight: number;
  lastSpanBaselineY: number;
  lastSpanAsciiLettersOnly: boolean;
  rotatedSpan?: RotatedChunkContext;
}

export interface MathRowBand {
  baselineY: number;
  top: number;
  bottom: number;
  tokens: PdfMathToken[];
}

export interface RowLineMatchStats {
  score: number;
  matchedCount: number;
  matchedNonGenericCount: number;
  rowActiveLen: number;
  lineActiveLen: number;
  rowNonGenericLen: number;
  lineNonGenericLen: number;
}
