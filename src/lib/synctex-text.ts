export type {
  SourceToken,
  DisplayMathBlock,
  PdfWord,
  PdfMathToken,
  ForwardRefineOptions,
  BuildPdfMathTokenOptions,
  RefinedForwardTarget,
  InverseMatchQuality,
  RefinedInverseTarget,
  DisplayMathLineSegment,
  DisplayMathRowSegment,
  AnalyzedDisplayMathLine,
  AnalyzedDisplayMathBlock,
  DisplayMathLogicalRow,
  ProjectDeclaredLengthInfo,
} from './synctex-text/types.ts';

export { displayBlockCanHaveTags, normalizeMatchKey } from './synctex-text/tables.ts';
export {
  findEnclosingDisplayMathBlock,
  isPureMathDelimiterLine,
  isNonBodyDisplayLine,
  analyzeDisplayMathBlock,
  collectDisplayMathLogicalRows,
  resolveDisplayMathRowOrdinal,
  collectDisplayMathBodyLines,
} from './synctex-text/display-math.ts';
export {
  extractDeclaredLengthMacros,
  extractProjectDeclaredLengthInfo,
  extractProjectDeclaredLengthMacros,
} from './synctex-text/tex-macros.ts';
export { tokenizeLatexLine } from './synctex-text/latex-tokenize.ts';
export { filterDecorativePdfSpans, buildPdfTextWords } from './synctex-text/pdf-geometry.ts';
export { buildPdfMathTokens } from './synctex-text/pdf-math-tokens.ts';
export { refineForwardSyncTarget } from './synctex-text/forward-sync.ts';
export { refineInverseSyncTarget } from './synctex-text/inverse-sync.ts';
