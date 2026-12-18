import type { PdfPageTextData, PdfSyncCaret, PdfTextSpan, SyncTexRect } from './types';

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

const LIGATURE_MAP: Record<string, string> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
};

const SPECIAL_CHAR_FOLD: Record<string, string> = {
  '\u00DF': 'ss', // ß
  '\u1E9E': 'ss', // ẞ
  '\u00F8': 'o',  // ø
  '\u00D8': 'o',  // Ø
  '\u0142': 'l',  // ł
  '\u0141': 'l',  // Ł
  '\u00E6': 'ae', // æ
  '\u00C6': 'ae', // Æ
  '\u0153': 'oe', // œ
  '\u0152': 'oe', // Œ
  '\u00F0': 'd',  // ð
  '\u00D0': 'd',  // Ð
  '\u0111': 'd',  // đ
  '\u0110': 'd',  // Đ
  '\u00FE': 'th', // þ
  '\u00DE': 'th', // Þ
  '\u0131': 'i',  // ı (dotless i)
  '\u0237': 'j',  // ȷ (dotless j)
};

const NARROW_CHARS = new Set(['i', 'l', 'I', 'j', 't', 'f', 'r', '.', "'", ':', ';', '!', '1']);
const WIDE_CHARS = new Set(['m', 'w', 'M', 'W', '@', '\u2014']);
const THIN_PUNCT_CHARS = new Set([',', '-', '(', ')', '[', ']', '{', '}', '/', '\\', '|', '"', '`', '\u00AD', '\u2010', '\u2013', '\u2212']);

const LETTER_RE = /\p{L}/u;
const COMBINING_MARK_RE = /\p{M}/u;
const WORD_CHAR_OR_MARK_RE = /[\p{L}\p{M}0-9]/u;
const ALNUM_RE = /[\p{L}0-9]/u;
const DIGIT_RE = /^[0-9]$/;
const HYPHEN_CHAR_RE = /^[-\u00AD\u2010]$/;
const WHITESPACE_CHAR_RE = /^\s$/;

const LOGO_MACROS: Record<string, string> = {
  LaTeX: 'LaTeX',
  TeX: 'TeX',
  BibTeX: 'BibTeX',
  pdfLaTeX: 'pdfLaTeX',
  XeLaTeX: 'XeLaTeX',
  LuaLaTeX: 'LuaLaTeX',
};

const SPECIAL_TEXT_LETTERS: Record<string, string> = {
  i: 'i',
  j: 'j',
  ss: 'ss',
  SS: 'ss',
  ae: 'ae',
  AE: 'ae',
  oe: 'oe',
  OE: 'oe',
  o: 'o',
  O: 'o',
  l: 'l',
  L: 'l',
  aa: 'aa',
  AA: 'aa',
};

const SYMBOL_ACCENTS = new Set(["'", '`', '^', '"', '~', '=', '.']);
const LETTER_ACCENTS = new Set(['c', 'v', 'H', 'r', 'u', 'd', 'b', 't', 'k']);

const CITE_REF_MACROS = new Set([
  'cite',
  'citep',
  'citet',
  'citealp',
  'citealt',
  'citeauthor',
  'citeyear',
  'cites',
  'parencite',
  'textcite',
  'autocite',
  'footcite',
  'fullcite',
  'supercite',
  'ref',
  'eqref',
  'pageref',
  'autoref',
  'nameref',
  'cref',
  'Cref',
  'vref',
  'subref',
  'fref',
  'Fref',
]);

const ZERO_ARG_SKIP_MACROS = new Set([
  'DIFaddbegin',
  'DIFaddend',
  'DIFdelbegin',
  'DIFdelend',
  'DIFaddbeginFL',
  'DIFaddendFL',
  'DIFdelbeginFL',
  'DIFdelendFL',
  'and',
  'hline',
  'newline',
  'par',
  'noindent',
  'indent',
  'centering',
  'raggedright',
  'raggedleft',
  'clearpage',
  'cleardoublepage',
  'newpage',
  'maketitle',
  'tableofcontents',
  'listoffigures',
  'listoftables',
  'appendix',
  'medskip',
  'bigskip',
  'smallskip',
  'quad',
  'qquad',
  'hfill',
  'vfill',
  'nonumber',
  'notag',
  'phantomsection',
  'protect',
  'relax',
  'break',
  'nobreak',
  'left',
  'right',
]);

interface WrapMacroSpec {
  skipRequired: number;
  allowStar: boolean;
  maxOptional: number;
}

const WRAP_MACRO_SPECS = new Map<string, WrapMacroSpec>([
  // Diff macros (both add & del unwrapped so diff.tex and new.tex work uniformly)
  ['DIFadd', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['DIFdel', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['DIFaddFL', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['DIFdelFL', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['DIFaddtex', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['DIFdeltex', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  // Formatting & box wrappers
  ['emph', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['textbf', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['textit', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['texttt', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['textrm', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['textsf', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['textsc', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['textsl', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['textnormal', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['textup', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['textmd', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['underline', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['uline', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['uwave', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['sout', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['xout', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['mbox', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['hbox', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['fbox', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['framebox', { skipRequired: 0, allowStar: false, maxOptional: 2 }],
  ['makebox', { skipRequired: 0, allowStar: false, maxOptional: 2 }],
  ['parbox', { skipRequired: 1, allowStar: false, maxOptional: 3 }],
  // Math text & font macros
  ['text', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['mathrm', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['mathbf', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['mathit', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['mathsf', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['mathtt', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['mathcal', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['mathbb', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['mathfrak', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['mathscr', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['mathnormal', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['boldsymbol', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['bm', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['pmb', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['cancel', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['bcancel', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['xcancel', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['boxed', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['overline', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['widehat', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['widetilde', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['hat', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['tilde', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['bar', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['vec', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['dot', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['ddot', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['check', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['breve', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['acute', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['grave', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['mathring', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['overbrace', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['underbrace', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['overrightarrow', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['overleftarrow', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['operatorname', { skipRequired: 0, allowStar: true, maxOptional: 0 }],
  // Sectioning, headings, captions, footnotes, URLs
  ['section', { skipRequired: 0, allowStar: true, maxOptional: 1 }],
  ['subsection', { skipRequired: 0, allowStar: true, maxOptional: 1 }],
  ['subsubsection', { skipRequired: 0, allowStar: true, maxOptional: 1 }],
  ['paragraph', { skipRequired: 0, allowStar: true, maxOptional: 1 }],
  ['subparagraph', { skipRequired: 0, allowStar: true, maxOptional: 1 }],
  ['chapter', { skipRequired: 0, allowStar: true, maxOptional: 1 }],
  ['part', { skipRequired: 0, allowStar: true, maxOptional: 1 }],
  ['title', { skipRequired: 0, allowStar: false, maxOptional: 1 }],
  ['author', { skipRequired: 0, allowStar: false, maxOptional: 1 }],
  ['date', { skipRequired: 0, allowStar: false, maxOptional: 1 }],
  ['subtitle', { skipRequired: 0, allowStar: false, maxOptional: 1 }],
  ['caption', { skipRequired: 0, allowStar: true, maxOptional: 1 }],
  ['footnote', { skipRequired: 0, allowStar: false, maxOptional: 1 }],
  ['thanks', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  ['url', { skipRequired: 0, allowStar: false, maxOptional: 0 }],
  // Multi-arg wrappers (skip leading non-visible args, unwrap final text arg)
  ['textcolor', { skipRequired: 1, allowStar: false, maxOptional: 1 }],
  ['colorbox', { skipRequired: 1, allowStar: false, maxOptional: 1 }],
  ['href', { skipRequired: 1, allowStar: false, maxOptional: 1 }],
  ['raisebox', { skipRequired: 1, allowStar: false, maxOptional: 2 }],
  ['fcolorbox', { skipRequired: 2, allowStar: false, maxOptional: 1 }],
]);

interface SkipMacroSpec {
  required: number;
  allowStar: boolean;
  maxOptional: number;
  optionalCmdFirst?: boolean;
}

const SKIP_MACRO_SPECS = new Map<string, SkipMacroSpec>([
  ['documentclass', { required: 1, allowStar: false, maxOptional: 1 }],
  ['usepackage', { required: 1, allowStar: false, maxOptional: 1 }],
  ['RequirePackage', { required: 1, allowStar: false, maxOptional: 1 }],
  ['LoadClass', { required: 1, allowStar: false, maxOptional: 1 }],
  ['label', { required: 1, allowStar: false, maxOptional: 0 }],
  ['tag', { required: 1, allowStar: true, maxOptional: 0 }],
  ['index', { required: 1, allowStar: false, maxOptional: 0 }],
  ['displaybreak', { required: 0, allowStar: false, maxOptional: 1 }],
  ['allowdisplaybreaks', { required: 0, allowStar: false, maxOptional: 1 }],
  ['pagebreak', { required: 0, allowStar: false, maxOptional: 1 }],
  ['nopagebreak', { required: 0, allowStar: false, maxOptional: 1 }],
  ['linebreak', { required: 0, allowStar: false, maxOptional: 1 }],
  ['nolinebreak', { required: 0, allowStar: false, maxOptional: 1 }],
  ['input', { required: 1, allowStar: false, maxOptional: 0 }],
  ['include', { required: 1, allowStar: false, maxOptional: 0 }],
  ['includeonly', { required: 1, allowStar: false, maxOptional: 0 }],
  ['includegraphics', { required: 1, allowStar: true, maxOptional: 1 }],
  ['bibliography', { required: 1, allowStar: false, maxOptional: 0 }],
  ['bibliographystyle', { required: 1, allowStar: false, maxOptional: 0 }],
  ['addbibresource', { required: 1, allowStar: false, maxOptional: 1 }],
  ['hspace', { required: 1, allowStar: true, maxOptional: 0 }],
  ['vspace', { required: 1, allowStar: true, maxOptional: 0 }],
  ['setlength', { required: 2, allowStar: false, maxOptional: 0 }],
  ['addtolength', { required: 2, allowStar: false, maxOptional: 0 }],
  ['setcounter', { required: 2, allowStar: false, maxOptional: 0 }],
  ['addtocounter', { required: 2, allowStar: false, maxOptional: 0 }],
  ['stepcounter', { required: 1, allowStar: false, maxOptional: 0 }],
  ['refstepcounter', { required: 1, allowStar: false, maxOptional: 0 }],
  ['color', { required: 1, allowStar: false, maxOptional: 1 }],
  ['pagecolor', { required: 1, allowStar: false, maxOptional: 1 }],
  ['colorlet', { required: 2, allowStar: false, maxOptional: 1 }],
  ['definecolor', { required: 3, allowStar: false, maxOptional: 1 }],
  ['pagestyle', { required: 1, allowStar: false, maxOptional: 0 }],
  ['thispagestyle', { required: 1, allowStar: false, maxOptional: 0 }],
  ['pagenumbering', { required: 1, allowStar: false, maxOptional: 0 }],
  ['lstset', { required: 1, allowStar: false, maxOptional: 0 }],
  ['hypersetup', { required: 1, allowStar: false, maxOptional: 0 }],
  ['tikzset', { required: 1, allowStar: false, maxOptional: 0 }],
  ['pgfplotsset', { required: 1, allowStar: false, maxOptional: 0 }],
  ['geometry', { required: 1, allowStar: false, maxOptional: 0 }],
  ['captionsetup', { required: 1, allowStar: false, maxOptional: 1 }],
  ['sisetup', { required: 1, allowStar: false, maxOptional: 0 }],
  ['setlist', { required: 1, allowStar: false, maxOptional: 1 }],
  ['phantom', { required: 1, allowStar: false, maxOptional: 0 }],
  ['hphantom', { required: 1, allowStar: false, maxOptional: 0 }],
  ['vphantom', { required: 1, allowStar: false, maxOptional: 0 }],
  ['DeclareMathOperator', { required: 2, allowStar: true, maxOptional: 0 }],
  ['newcommand', { required: 1, allowStar: true, maxOptional: 2, optionalCmdFirst: true }],
  ['renewcommand', { required: 1, allowStar: true, maxOptional: 2, optionalCmdFirst: true }],
  ['providecommand', { required: 1, allowStar: true, maxOptional: 2, optionalCmdFirst: true }],
  ['DeclareRobustCommand', { required: 1, allowStar: true, maxOptional: 2, optionalCmdFirst: true }],
  ['newenvironment', { required: 2, allowStar: true, maxOptional: 2 }],
  ['renewenvironment', { required: 2, allowStar: true, maxOptional: 2 }],
]);

const ENV_WITH_SECOND_ARG = new Set(['tabular', 'tabular*', 'tabularx', 'longtable', 'array', 'minipage', 'wrapfigure']);
const ENV_WITH_OPT_OPTION = new Set(['figure', 'figure*', 'table', 'table*', 'itemize', 'enumerate', 'description', 'lstlisting', 'algorithm', 'minipage', 'tabular', 'tabular*', 'array']);

const PDF_SPLIT_PUNCT = new Set([
  '\u2014',
  '\u2013',
  '-',
  '\u00AD',
  '\u2010',
  '\u2212',
  '/',
  ',',
  ':',
  ';',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '"',
  '\u201C',
  '\u201D',
  '`',
  '!',
  '?',
  '*',
  '+',
  '=',
  '<',
  '>',
  '~',
  '^',
  '_',
  '|',
  '\\',
  '&',
  '$',
  '#',
  '%',
  '@',
]);

const VERBATIM_ENVS = new Set(['verbatim', 'verbatim*', 'lstlisting', 'minted']);

const DISPLAY_MATH_ENVS = new Set([
  'equation',
  'equation*',
  'displaymath',
  'align',
  'align*',
  'gather',
  'gather*',
  'multline',
  'multline*',
  'flalign',
  'flalign*',
  'alignat',
  'alignat*',
  'xalignat',
  'xalignat*',
  'xxalignat',
  'eqnarray',
  'eqnarray*',
]);

const UNNUMBERED_DISPLAY_MATH_ENVS = new Set([
  'equation*',
  'displaymath',
  'align*',
  'gather*',
  'multline*',
  'flalign*',
  'alignat*',
  'xalignat*',
  'xxalignat',
  'eqnarray*',
  '\\[',
  '$$',
]);

/**
 * Return whether a display-math environment can produce equation tags on its margins.
 */
export function displayBlockCanHaveTags(envName: string, hasExplicitTag: boolean): boolean {
  if (hasExplicitTag) return true;
  return !UNNUMBERED_DISPLAY_MATH_ENVS.has(envName) && !envName.endsWith('*');
}

const MULTI_ROW_MATH_ENVS = new Set([
  'align',
  'align*',
  'gather',
  'gather*',
  'multline',
  'multline*',
  'flalign',
  'flalign*',
  'alignat',
  'alignat*',
  'xalignat',
  'xalignat*',
  'xxalignat',
  'eqnarray',
  'eqnarray*',
]);

const DISPLAY_MATH_ENV_REQUIRED_ARGS = new Map<string, number>([
  ['alignat', 1],
  ['alignat*', 1],
  ['xalignat', 1],
  ['xalignat*', 1],
  ['xxalignat', 1],
]);

const MATH_COMMAND_TO_CANONICAL: Record<string, string> = {
  // Lowercase Greek + variants
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ε',
  varepsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  vartheta: 'θ',
  iota: 'ι',
  kappa: 'κ',
  varkappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  pi: 'π',
  varpi: 'π',
  rho: 'ρ',
  varrho: 'ρ',
  sigma: 'σ',
  varsigma: 'σ',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'φ',
  varphi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  // Uppercase Greek
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Xi: 'Ξ',
  Pi: 'Π',
  Sigma: 'Σ',
  Upsilon: 'Υ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
  // Calculus, infinity, special symbols
  nabla: '∇',
  partial: '∂',
  infty: '∞',
  emptyset: '∅',
  varnothing: '∅',
  ell: 'ℓ',
  hbar: 'ℏ',
  aleph: 'ℵ',
  int: '∫',
  iint: '∫',
  iiint: '∫',
  oint: '∮',
  sum: '∑',
  prod: '∏',
  coprod: '∐',
  bigcup: '⋃',
  bigcap: '⋂',
  bigoplus: '⨁',
  bigotimes: '⨂',
  // Relations
  le: '≤',
  leq: '≤',
  leqslant: '≤',
  ge: '≥',
  geq: '≥',
  geqslant: '≥',
  ne: '≠',
  neq: '≠',
  approx: '≈',
  equiv: '≡',
  sim: '∼',
  simeq: '≃',
  cong: '≅',
  propto: '∝',
  ll: '≪',
  gg: '≫',
  prec: '≺',
  succ: '≻',
  // Set & logic relations/operators
  in: '∈',
  notin: '∉',
  ni: '∋',
  subset: '⊂',
  supset: '⊃',
  subseteq: '⊆',
  supseteq: '⊇',
  cup: '∪',
  cap: '∩',
  setminus: '∖',
  // Binary ops
  pm: '±',
  mp: '∓',
  times: '×',
  cdot: '·',
  div: '÷',
  ast: '∗',
  star: '⋆',
  circ: '∘',
  bullet: '•',
  otimes: '⊗',
  oplus: '⊕',
  wedge: '∧',
  vee: '∨',
  neg: '¬',
  lnot: '¬',
  // Arrows
  to: '→',
  rightarrow: '→',
  leftarrow: '←',
  gets: '←',
  leftrightarrow: '↔',
  Rightarrow: '⇒',
  implies: '⇒',
  Leftarrow: '⇐',
  Leftrightarrow: '⇔',
  iff: '⇔',
  mapsto: '↦',
  uparrow: '↑',
  downarrow: '↓',
  // Quantifiers, delimiters, misc
  forall: '∀',
  exists: '∃',
  perp: '⊥',
  parallel: '∥',
  Vert: '∥',
  lVert: '∥',
  rVert: '∥',
  mid: '|',
  vert: '|',
  lvert: '|',
  rvert: '|',
  colon: ':',
  angle: '∠',
  dagger: '†',
};

const MATH_WORD_OPERATORS = new Set([
  'sin',
  'cos',
  'tan',
  'cot',
  'sec',
  'csc',
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
  'coth',
  'exp',
  'log',
  'ln',
  'lg',
  'lim',
  'limsup',
  'liminf',
  'sup',
  'inf',
  'max',
  'min',
  'arg',
  'deg',
  'det',
  'dim',
  'gcd',
  'hom',
  'ker',
  'Pr',
  'Tr',
  'tr',
  'rank',
  'sgn',
  'supp',
  'span',
  'diag',
  'curl',
  'grad',
  'Re',
  'Im',
]);

const MATH_UNICODE_FOLD: Record<string, string> = {
  '\u2206': 'Δ', // INCREMENT ∆ -> Δ
  '\u2126': 'Ω', // OHM SIGN Ω -> Ω
  '\u03F5': 'ε',
  '\u03D1': 'θ',
  '\u03D5': 'φ',
  '\u03D6': 'π',
  '\u03F1': 'ρ',
  '\u03C2': 'σ',
  '\u2212': '-',
  '\u2264': '≤',
  '\u2265': '≥',
  '\u22C5': '·',
  '\u2223': '|',
  '\u2225': '∥',
  '\u2016': '∥',
};

const MATH_SYMBOL_CHARS = new Set([
  '=', '+', '-', '<', '>', ':', '|', '∥', '≤', '≥', '≠', '≈', '≡', '∼', '≃', '≅',
  '∝', '≪', '≫', '≺', '≻', '∈', '∉', '∋', '⊂', '⊃', '⊆', '⊇', '∪', '∩', '∖',
  '∇', '∂', '∞', '∅', 'ℓ', 'ℏ', 'ℵ', '∫', '∮', '∑', '∏', '∐', '⋃', '⋂', '⨁',
  '⨂', '±', '∓', '×', '·', '÷', '∗', '⋆', '∘', '•', '⊗', '⊕', '∧', '∨', '¬',
  '→', '←', '↔', '⇒', '⇐', '⇔', '↦', '↑', '↓', '∀', '∃', '⊥', '∠', '†',
]);

const TEXT_IN_MATH_MACROS = new Set([
  'text',
  'textrm',
  'textbf',
  'textit',
  'textsf',
  'texttt',
  'textnormal',
  'textup',
  'mbox',
  'hbox',
  'operatorname',
  'mathrm',
  'mathsf',
  'mathtt',
]);

const GREEK_CHAR_RE = /[\u0370-\u03FF]/;
const ASCII_LETTER_ONLY_SPAN_RE = /^[A-Za-z]+$/;
const C0_CONTROL_STRIP_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;


/**
 * Normalize a string into a matching key: expand ligatures, fold special Latin letters,
 * NFKD-decompose and strip combining marks, lowercase, and strip non-alphanumerics
 * while preserving internal apostrophes between alphanumeric characters.
 */
export function normalizeMatchKey(s: string): string {
  if (!s) return '';
  let normalized = '';
  for (const ch of s) {
    if (LIGATURE_MAP[ch]) {
      normalized += LIGATURE_MAP[ch];
    } else if (SPECIAL_CHAR_FOLD[ch]) {
      normalized += SPECIAL_CHAR_FOLD[ch];
    } else if (ch === '\u2019' || ch === '\u2018' || ch === '\u02BC') {
      normalized += "'";
    } else {
      normalized += ch;
    }
  }

  const folded = normalized
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();

  const kept: string[] = [];
  for (let i = 0; i < folded.length; i++) {
    const ch = folded[i];
    if (ALNUM_RE.test(ch)) {
      kept.push(ch);
    } else if (ch === "'") {
      // Keep apostrophe only if between alphanumerics
      const prevOk = kept.length > 0 && kept[kept.length - 1] !== "'";
      let nextOk = false;
      for (let j = i + 1; j < folded.length; j++) {
        if (ALNUM_RE.test(folded[j])) {
          nextOk = true;
          break;
        }
        if (folded[j] !== "'") break;
      }
      if (prevOk && nextOk) {
        kept.push("'");
      }
    }
  }

  return kept.join('');
}

function isAsciiLetter(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function skipSpaces(text: string, pos: number, end: number): number {
  let i = pos;
  while (i < end && (text[i] === ' ' || text[i] === '\t')) {
    i++;
  }
  return i;
}

function findMatchingDelim(text: string, openIdx: number, end: number, openChar: string, closeChar: string): number {
  let depth = 0;
  let i = openIdx;
  while (i < end) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function parseAccentOrSpecialChar(
  text: string,
  pos: number,
  end: number,
  requireClosed: boolean,
): { folded: string; nextPos: number } | null {
  if (pos >= end || text[pos] !== '\\') return null;
  if (pos + 1 >= end) return null;

  const afterSlash = text[pos + 1];

  // Symbol accent: \'e, \"{o}, \"{\i}, \^a, \`e, \~n, \=a, \.z
  if (SYMBOL_ACCENTS.has(afterSlash)) {
    let cur = skipSpaces(text, pos + 2, end);
    if (cur >= end) return null;
    if (text[cur] === '{') {
      const close = findMatchingDelim(text, cur, end, '{', '}');
      if (close === -1) return null;
      const innerStart = skipSpaces(text, cur + 1, close);
      const inner = text.slice(innerStart, close).trim();
      if (inner === '\\i') return { folded: 'i', nextPos: close + 1 };
      if (inner === '\\j') return { folded: 'j', nextPos: close + 1 };
      const innerChars = Array.from(inner);
      if (innerChars.length === 1 && LETTER_RE.test(innerChars[0])) {
        return { folded: SPECIAL_CHAR_FOLD[innerChars[0]] ?? innerChars[0], nextPos: close + 1 };
      }
      return null;
    }
    if (text[cur] === '\\') {
      let cmdEnd = cur + 1;
      while (cmdEnd < end && isAsciiLetter(text[cmdEnd])) cmdEnd++;
      const cmd = text.slice(cur + 1, cmdEnd);
      if (cmd === 'i' || cmd === 'j') {
        let afterCmd = cmdEnd;
        if (afterCmd + 1 < end && text[afterCmd] === '{' && text[afterCmd + 1] === '}') {
          afterCmd += 2;
        } else {
          const sp = skipSpaces(text, afterCmd, end);
          if (sp > afterCmd && sp < end && (LETTER_RE.test(text[sp]) || text[sp] === '\\')) {
            afterCmd = sp;
          }
        }
        return { folded: cmd, nextPos: afterCmd };
      }
      return null;
    }
    const ch = text[cur];
    if (LETTER_RE.test(ch)) {
      return { folded: SPECIAL_CHAR_FOLD[ch] ?? ch, nextPos: cur + 1 };
    }
    return null;
  }

  // Control word
  if (isAsciiLetter(afterSlash)) {
    let cmdEnd = pos + 1;
    while (cmdEnd < end && isAsciiLetter(text[cmdEnd])) cmdEnd++;
    const cmd = text.slice(pos + 1, cmdEnd);

    if (LETTER_ACCENTS.has(cmd)) {
      let cur = skipSpaces(text, cmdEnd, end);
      if (cur >= end) return null;
      if (text[cur] === '{') {
        const close = findMatchingDelim(text, cur, end, '{', '}');
        if (close === -1) return null;
        const inner = text.slice(cur + 1, close).trim();
        if (inner === '\\i') return { folded: 'i', nextPos: close + 1 };
        if (inner === '\\j') return { folded: 'j', nextPos: close + 1 };
        if (inner.length > 0 && Array.from(inner).every((c) => LETTER_RE.test(c))) {
          return { folded: inner, nextPos: close + 1 };
        }
        return null;
      }
      if (cur > cmdEnd) {
        if (text.startsWith('\\i', cur) && (cur + 2 >= end || !isAsciiLetter(text[cur + 2]))) {
          return { folded: 'i', nextPos: cur + 2 };
        }
        if (text.startsWith('\\j', cur) && (cur + 2 >= end || !isAsciiLetter(text[cur + 2]))) {
          return { folded: 'j', nextPos: cur + 2 };
        }
        const ch = text[cur];
        if (LETTER_RE.test(ch)) {
          return { folded: SPECIAL_CHAR_FOLD[ch] ?? ch, nextPos: cur + 1 };
        }
      }
      return null;
    }

    const special = SPECIAL_TEXT_LETTERS[cmd];
    if (special) {
      let nextPos = cmdEnd;
      if (nextPos + 1 < end && text[nextPos] === '{' && text[nextPos + 1] === '}') {
        nextPos += 2;
      } else if (!requireClosed) {
        const sp = skipSpaces(text, nextPos, end);
        if (sp > nextPos && sp < end && LETTER_RE.test(text[sp])) {
          nextPos = sp;
        }
      }
      return { folded: special, nextPos };
    }
  }

  return null;
}

function parseBracedAccent(
  text: string,
  openIdx: number,
  end: number,
): { folded: string; nextPos: number } | null {
  if (openIdx >= end || text[openIdx] !== '{') return null;
  const close = findMatchingDelim(text, openIdx, end, '{', '}');
  if (close === -1) return null;
  const innerStart = skipSpaces(text, openIdx + 1, close);
  const parsed = parseAccentOrSpecialChar(text, innerStart, close, true);
  if (!parsed) return null;
  const trailing = skipSpaces(text, parsed.nextPos, close);
  if (trailing !== close) return null;
  return { folded: parsed.folded, nextPos: close + 1 };
}

function parseInlineVerbatim(
  text: string,
  pos: number,
  end: number,
): { bodyStart: number; bodyEnd: number; nextPos: number; isVerb: boolean } | null {
  if (pos >= end || text[pos] !== '\\') return null;

  if (
    text.startsWith('\\verb', pos) &&
    (pos + 5 >= end || !isAsciiLetter(text[pos + 5]))
  ) {
    let cur = pos + 5;
    if (cur < end && text[cur] === '*') cur++;
    if (cur >= end) {
      return { bodyStart: cur, bodyEnd: cur, nextPos: end, isVerb: true };
    }
    const delim = text[cur];
    const delimClose = text.indexOf(delim, cur + 1);
    if (delimClose !== -1 && delimClose < end) {
      return { bodyStart: cur + 1, bodyEnd: delimClose, nextPos: delimClose + 1, isVerb: true };
    }
    return { bodyStart: cur + 1, bodyEnd: end, nextPos: end, isVerb: true };
  }

  const isUrl =
    text.startsWith('\\url', pos) &&
    (pos + 4 >= end || !isAsciiLetter(text[pos + 4]));
  const isPath =
    text.startsWith('\\path', pos) &&
    (pos + 5 >= end || !isAsciiLetter(text[pos + 5]));

  if (isUrl || isPath) {
    let cur = pos + (isUrl ? 4 : 5);
    if (cur < end && text[cur] === '*') cur++;
    cur = skipSpaces(text, cur, end);
    if (cur >= end) return null;
    if (text[cur] === '{') {
      const close = findMatchingDelim(text, cur, end, '{', '}');
      if (close !== -1) {
        return { bodyStart: cur + 1, bodyEnd: close, nextPos: close + 1, isVerb: false };
      }
      return { bodyStart: cur + 1, bodyEnd: end, nextPos: end, isVerb: false };
    }
    const delim = text[cur];
    if (
      delim === '}' ||
      delim === ']' ||
      delim === ')' ||
      delim === '\\' ||
      ALNUM_RE.test(delim)
    ) {
      return null;
    }
    const delimClose = text.indexOf(delim, cur + 1);
    if (delimClose !== -1 && delimClose < end) {
      return { bodyStart: cur + 1, bodyEnd: delimClose, nextPos: delimClose + 1, isVerb: false };
    }
    return { bodyStart: cur + 1, bodyEnd: end, nextPos: end, isVerb: false };
  }

  return null;
}

function skipInlineVerbatim(text: string, pos: number, end: number): number | null {
  return parseInlineVerbatim(text, pos, end)?.nextPos ?? null;
}

function findUnescapedCommentStart(lineText: string): number {
  let i = 0;
  while (i < lineText.length) {
    const verbEnd = skipInlineVerbatim(lineText, i, lineText.length);
    if (verbEnd !== null) {
      i = verbEnd;
      continue;
    }
    const ch = lineText[i];
    if (ch === '\\') {
      if (i + 1 < lineText.length && isAsciiLetter(lineText[i + 1])) {
        i += 2;
        while (i < lineText.length && isAsciiLetter(lineText[i])) {
          i++;
        }
      } else {
        i += 2;
      }
      continue;
    }
    if (ch === '%') {
      return i;
    }
    i++;
  }
  return lineText.length;
}

function foldMathChar(ch: string): string {
  return MATH_UNICODE_FOLD[ch] ?? ch;
}

function hasInlineMathSyntax(lineText: string): boolean {
  const end = findUnescapedCommentStart(lineText);
  let i = 0;
  while (i < end) {
    const verbEnd = skipInlineVerbatim(lineText, i, end);
    if (verbEnd !== null) {
      i = verbEnd;
      continue;
    }
    const ch = lineText[i];
    if (ch === '\\') {
      if (i + 1 < end && (lineText[i + 1] === '(' || lineText[i + 1] === ')' || lineText[i + 1] === '[' || lineText[i + 1] === ']')) {
        return true;
      }
      if (i + 1 < end && isAsciiLetter(lineText[i + 1])) {
        i += 2;
        while (i < end && isAsciiLetter(lineText[i])) {
          i++;
        }
      } else {
        i += 2;
      }
      continue;
    }
    if (ch === '$') {
      return true;
    }
    i++;
  }
  return false;
}

function readBracedEnvName(text: string, posAfterCmd: number, end: number): { envName: string; nextPos: number } | null {
  const braceStart = skipSpaces(text, posAfterCmd, end);
  if (braceStart >= end || text[braceStart] !== '{') return null;
  const close = findMatchingDelim(text, braceStart, end, '{', '}');
  if (close === -1) return null;
  const envName = text.slice(braceStart + 1, close).trim();
  if (!envName) return null;
  return { envName, nextPos: close + 1 };
}

/**
 * Find the outermost display-math block (`equation`, `align`, `gather`, `\[...\]`, `$$...$$`, etc.)
 * enclosing `lineNumber` (1-based), ignoring `%` comments (including `%DIFDELCMD`) and verbatim blocks.
 */
function collectAllDisplayMathBlocks(lines: ReadonlyArray<string>): DisplayMathBlock[] {
  const blocks: DisplayMathBlock[] = [];

  let activeVerbatimEnv: string | null = null;
  let activeBlock: { startLine: number; startCol: number; envName: string; sameEnvDepth: number } | null = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const ln = idx + 1;
    const rawLine = lines[idx] ?? '';

    let resumeCol = 0;
    if (activeVerbatimEnv !== null) {
      const endNeedle = `\\end{${activeVerbatimEnv}}`;
      const endIdx = rawLine.indexOf(endNeedle);
      if (endIdx === -1) {
        continue;
      }
      activeVerbatimEnv = null;
      resumeCol = endIdx + endNeedle.length;
    }

    const end = findUnescapedCommentStart(rawLine);
    let i = resumeCol;
    while (i < end) {
      const verbEnd = skipInlineVerbatim(rawLine, i, end);
      if (verbEnd !== null) {
        i = verbEnd;
        continue;
      }
      const ch = rawLine[i];
      if (ch === '\\') {
        if (i + 1 >= end) break;
        const nextCh = rawLine[i + 1];

        if (nextCh === '[') {
          if (activeBlock === null) {
            activeBlock = { startLine: ln, startCol: i, envName: '\\[', sameEnvDepth: 1 };
          }
          i += 2;
          continue;
        }
        if (nextCh === ']') {
          if (activeBlock !== null && activeBlock.envName === '\\[') {
            blocks.push({
              startLine: activeBlock.startLine,
              endLine: ln,
              envName: '\\[',
              isMultiRow: false,
            });
            activeBlock = null;
          }
          i += 2;
          continue;
        }

        if (!isAsciiLetter(nextCh)) {
          i += 2;
          continue;
        }

        let cmdEnd = i + 1;
        while (cmdEnd < end && isAsciiLetter(rawLine[cmdEnd])) {
          cmdEnd++;
        }
        const cmd = rawLine.slice(i + 1, cmdEnd);
        if (cmd === 'begin' || cmd === 'end') {
          const parsed = readBracedEnvName(rawLine, cmdEnd, end);
          if (parsed) {
            const { envName, nextPos } = parsed;
            if (cmd === 'begin' && activeBlock === null && VERBATIM_ENVS.has(envName)) {
              activeVerbatimEnv = envName;
              i = end;
              continue;
            }
            if (DISPLAY_MATH_ENVS.has(envName)) {
              if (cmd === 'begin') {
                if (activeBlock === null) {
                  activeBlock = { startLine: ln, startCol: i, envName, sameEnvDepth: 1 };
                } else if (activeBlock.envName === envName) {
                  activeBlock.sameEnvDepth += 1;
                }
              } else if (activeBlock !== null && activeBlock.envName === envName) {
                activeBlock.sameEnvDepth -= 1;
                if (activeBlock.sameEnvDepth <= 0) {
                  blocks.push({
                    startLine: activeBlock.startLine,
                    endLine: ln,
                    envName,
                    isMultiRow: MULTI_ROW_MATH_ENVS.has(envName),
                  });
                  activeBlock = null;
                }
              }
            }
            i = nextPos;
            continue;
          }
        }
        i = cmdEnd;
        continue;
      }

      if (ch === '$' && i + 1 < end && rawLine[i + 1] === '$') {
        if (activeBlock === null) {
          activeBlock = { startLine: ln, startCol: i, envName: '$$', sameEnvDepth: 1 };
        } else if (activeBlock.envName === '$$') {
          blocks.push({
            startLine: activeBlock.startLine,
            endLine: ln,
            envName: '$$',
            isMultiRow: false,
          });
          activeBlock = null;
        }
        i += 2;
        continue;
      }

      i++;
    }
  }

  if (activeBlock !== null) {
    blocks.push({
      startLine: activeBlock.startLine,
      endLine: lines.length,
      envName: activeBlock.envName,
      isMultiRow: MULTI_ROW_MATH_ENVS.has(activeBlock.envName),
    });
  }

  return blocks;
}

function findDisplayMathBlockInList(
  blocks: ReadonlyArray<DisplayMathBlock>,
  lineNumber: number,
): DisplayMathBlock | null {
  if (!Number.isFinite(lineNumber) || lineNumber < 1 || blocks.length === 0) {
    return null;
  }
  const targetLine = Math.floor(lineNumber);
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (blocks[mid].endLine < targetLine) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const matching: DisplayMathBlock[] = [];
  for (let i = lo; i < blocks.length && blocks[i].startLine <= targetLine; i++) {
    const b = blocks[i];
    if (b.startLine <= targetLine && targetLine <= b.endLine) {
      matching.push(b);
    }
  }
  if (matching.length === 0) return null;
  if (matching.length === 1) return matching[0];

  const interior = matching.find((b) => targetLine > b.startLine && targetLine < b.endLine);
  if (interior) return interior;
  const multiLine = matching.find((b) => b.endLine > b.startLine);
  return multiLine ?? matching[matching.length - 1];
}

export function findEnclosingDisplayMathBlock(
  sourceFileText: string,
  lineNumber: number,
): DisplayMathBlock | null {
  if (!sourceFileText || !Number.isFinite(lineNumber) || lineNumber < 1) {
    return null;
  }
  return findDisplayMathBlockInList(
    collectAllDisplayMathBlocks(sourceFileText.split(/\r\n|\r|\n/)),
    lineNumber,
  );
}

const DISPLAY_MATH_METADATA_ZERO_ARG = new Set([
  'DIFaddbegin',
  'DIFaddend',
  'DIFdelbegin',
  'DIFdelend',
  'DIFaddbeginFL',
  'DIFaddendFL',
  'DIFdelbeginFL',
  'DIFdelendFL',
  'nonumber',
  'notag',
  'phantomsection',
  'relax',
  'protect',
  'break',
  'nobreak',
  'smallskip',
  'medskip',
  'bigskip',
]);

const DISPLAY_MATH_METADATA_SPECS = new Map<string, SkipMacroSpec>([
  ['label', { required: 1, allowStar: false, maxOptional: 0 }],
  ['tag', { required: 1, allowStar: true, maxOptional: 0 }],
  ['index', { required: 1, allowStar: false, maxOptional: 0 }],
  ['displaybreak', { required: 0, allowStar: false, maxOptional: 1 }],
  ['allowdisplaybreaks', { required: 0, allowStar: false, maxOptional: 1 }],
  ['pagebreak', { required: 0, allowStar: false, maxOptional: 1 }],
  ['nopagebreak', { required: 0, allowStar: false, maxOptional: 1 }],
  ['stepcounter', { required: 1, allowStar: false, maxOptional: 0 }],
  ['refstepcounter', { required: 1, allowStar: false, maxOptional: 0 }],
  ['setcounter', { required: 2, allowStar: false, maxOptional: 0 }],
  ['addtocounter', { required: 2, allowStar: false, maxOptional: 0 }],
  ['vspace', { required: 1, allowStar: true, maxOptional: 0 }],
  ['hspace', { required: 1, allowStar: true, maxOptional: 0 }],
]);

function parseNonBodyDisplayLine(lineText: string): 'blank' | 'delimiter' | 'metadata' | 'body' {
  const end = findUnescapedCommentStart(lineText);
  let i = 0;
  let sawDelimiter = false;
  let sawMetadata = false;
  let sawLineBreak = false;

  while (i < end) {
    if (skipInlineVerbatim(lineText, i, end) !== null) {
      return 'body';
    }
    const ch = lineText[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch !== '\\') {
      if (ch === '$' && i + 1 < end && lineText[i + 1] === '$') {
        sawDelimiter = true;
        i += 2;
        continue;
      }
      return 'body';
    }

    if (i + 1 >= end) return 'body';
    const nextCh = lineText[i + 1];
    if (nextCh === '[' || nextCh === ']') {
      sawDelimiter = true;
      i += 2;
      continue;
    }
    if (nextCh === '\\') {
      sawLineBreak = true;
      let cur = i + 2;
      if (cur < end && lineText[cur] === '*') cur++;
      if (cur < end && lineText[cur] === '[') {
        const close = findMatchingDelim(lineText, cur, end, '[', ']');
        if (close === -1) return 'body';
        const dimText = lineText.slice(cur + 1, close).trim();
        if (isRowSpacingDimen(dimText)) {
          cur = close + 1;
        }
      }
      i = cur;
      continue;
    }
    if (!isAsciiLetter(nextCh)) {
      return 'body';
    }

    let cmdEnd = i + 1;
    while (cmdEnd < end && isAsciiLetter(lineText[cmdEnd])) {
      cmdEnd++;
    }
    const cmd = lineText.slice(i + 1, cmdEnd);

    if (DISPLAY_MATH_METADATA_ZERO_ARG.has(cmd)) {
      sawMetadata = true;
      i = cmdEnd;
      continue;
    }

    const metaSpec = DISPLAY_MATH_METADATA_SPECS.get(cmd);
    if (metaSpec) {
      let cur = cmdEnd;
      if (metaSpec.allowStar && cur < end && lineText[cur] === '*') cur++;
      for (let opt = 0; opt < metaSpec.maxOptional; opt++) {
        const optSp = skipSpaces(lineText, cur, end);
        if (optSp >= end || lineText[optSp] !== '[') break;
        const optClose = findMatchingDelim(lineText, optSp, end, '[', ']');
        if (optClose === -1) return 'body';
        cur = optClose + 1;
      }
      for (let req = 0; req < metaSpec.required; req++) {
        const argSp = skipSpaces(lineText, cur, end);
        if (argSp >= end || lineText[argSp] !== '{') return 'body';
        const argClose = findMatchingDelim(lineText, argSp, end, '{', '}');
        if (argClose === -1) return 'body';
        cur = argClose + 1;
      }
      sawMetadata = true;
      i = cur;
      continue;
    }

    if (cmd === 'begin' || cmd === 'end') {
      const parsed = readBracedEnvName(lineText, cmdEnd, end);
      if (!parsed || !DISPLAY_MATH_ENVS.has(parsed.envName)) {
        return 'body';
      }
      sawDelimiter = true;
      let cur = parsed.nextPos;
      if (cmd === 'begin') {
        const reqArgs = DISPLAY_MATH_ENV_REQUIRED_ARGS.get(parsed.envName) ?? 0;
        for (let r = 0; r < reqArgs; r++) {
          const argSp = skipSpaces(lineText, cur, end);
          if (argSp >= end || lineText[argSp] !== '{') {
            return 'body';
          }
          const argClose = findMatchingDelim(lineText, argSp, end, '{', '}');
          if (argClose === -1) {
            return 'body';
          }
          cur = argClose + 1;
        }
      }
      i = cur;
      continue;
    }

    return 'body';
  }

  if (sawDelimiter && !sawLineBreak) return 'delimiter';
  if (sawMetadata || sawLineBreak || sawDelimiter) return 'metadata';
  return 'blank';
}

export function isPureMathDelimiterLine(lineText: string): boolean {
  return parseNonBodyDisplayLine(lineText) === 'delimiter';
}

export function isNonBodyDisplayLine(lineText: string): boolean {
  return parseNonBodyDisplayLine(lineText) !== 'body';
}

const LITERAL_PAREN_TAG_RE =
  /(?:\\(?:left|big[lr]?|Big[lr]?|bigg[lr]?|Bigg[lr]?)\s*)?\(\s*(\d+(?:\.\d+)*[a-z]?)\s*(?:\\(?:right|big[lr]?|Big[lr]?|bigg[lr]?|Bigg[lr]?)\s*)?\)/gi;

const STANDALONE_PAREN_TAG_RE =
  /^(?:\\(?:left|big[lr]?|Big[lr]?|bigg[lr]?|Bigg[lr]?)\s*)?\(\s*(\d+(?:\.\d+)*[a-z]?)\s*(?:\\(?:right|big[lr]?|Big[lr]?|bigg[lr]?|Bigg[lr]?)\s*)?\)$/i;

const ROW_SPACING_NUMERIC_DIMEN_RE =
  /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*(?:true\s*)?(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|mu)(?:\s+(?:plus|minus)\s+[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*(?:true\s*)?(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|mu|fil{1,3}))*$/i;

const ROW_SPACING_MACRO_DIMEN_RE =
  /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*|[+-]\s*)?\\([a-zA-Z@]+)$/;

const SPACE_SKIPPING_ROW_BREAK_ENVS = new Set(['eqnarray', 'eqnarray*', 'array']);

const LENGTH_DECL_CMDS = new Set([
  'newlength',
  'newskip',
  'newdimen',
  'newmuskip',
  'setlength',
  'addtolength',
  'settowidth',
  'settoheight',
  'settodepth',
  'dimendef',
  'skipdef',
]);

const LENGTH_ASSIGN_VALUE_CMDS = new Set([
  'setlength',
  'addtolength',
  'settowidth',
  'settoheight',
  'settodepth',
]);

const LATEX_NON_RENDERING_ARG_SPECS: Readonly<
  Record<string, { required: number; optAfter?: boolean }>
> = {
  setcounter: { required: 2 },
  addtocounter: { required: 2 },
  stepcounter: { required: 1 },
  refstepcounter: { required: 1 },
  newcounter: { required: 1, optAfter: true },
  label: { required: 1 },
  pagestyle: { required: 1 },
  thispagestyle: { required: 1 },
  pagenumbering: { required: 1 },
};

const TEX_DIMEN_UNIT_CMDS = new Set(['dimen', 'skip', 'muskip', 'wd', 'ht', 'dp']);

const TEX_READONLY_GLUE_CMDS = new Set(['lastskip']);

const TEX_READONLY_DIMEN_CMDS = new Set(['lastkern']);

const TEX_DIRECT_GLUE_PARAMS = new Set([
  'parskip',
  'baselineskip',
  'normalbaselineskip',
  'lineskip',
  'normallineskip',
  'abovedisplayskip',
  'belowdisplayskip',
  'abovedisplayshortskip',
  'belowdisplayshortskip',
  'leftskip',
  'rightskip',
  'topskip',
  'splittopskip',
  'tabskip',
  'spaceskip',
  'xspaceskip',
  'parfillskip',
  'thinmuskip',
  'medmuskip',
  'thickmuskip',
  'itemsep',
  'parsep',
  'topsep',
  'partopsep',
  'smallskipamount',
  'medskipamount',
  'bigskipamount',
  'floatsep',
  'textfloatsep',
  'intextsep',
  'dblfloatsep',
  'dbltextfloatsep',
  'abovecaptionskip',
  'belowcaptionskip',
  'z@skip',
  '@tempskipa',
  '@tempskipb',
  'hideskip',
  '@flushglue',
  '@rightskip',
  'multlinegap',
  'minalignsep',
]);

const TEX_DIRECT_DIMEN_PARAMS = new Set([
  'parindent',
  'parskip',
  'baselineskip',
  'normalbaselineskip',
  'lineskip',
  'normallineskip',
  'lineskiplimit',
  'hsize',
  'vsize',
  'hoffset',
  'voffset',
  'hfuzz',
  'vfuzz',
  'overfullrule',
  'abovedisplayskip',
  'belowdisplayskip',
  'abovedisplayshortskip',
  'belowdisplayshortskip',
  'leftskip',
  'rightskip',
  'topskip',
  'splittopskip',
  'tabskip',
  'spaceskip',
  'xspaceskip',
  'parfillskip',
  'thinmuskip',
  'medmuskip',
  'thickmuskip',
  'textwidth',
  'textheight',
  'columnwidth',
  'columnsep',
  'linewidth',
  'oddsidemargin',
  'evensidemargin',
  'topmargin',
  'headheight',
  'headsep',
  'footskip',
  'marginparwidth',
  'marginparsep',
  'itemsep',
  'parsep',
  'topsep',
  'partopsep',
  'smallskipamount',
  'medskipamount',
  'bigskipamount',
  'floatsep',
  'textfloatsep',
  'intextsep',
  'dblfloatsep',
  'dbltextfloatsep',
  'abovecaptionskip',
  'belowcaptionskip',
  'z@skip',
  '@tempskipa',
  '@tempskipb',
  'hideskip',
  '@flushglue',
  '@rightskip',
  'multlinegap',
  'minalignsep',
  'arraycolsep',
  'tabcolsep',
  'jot',
  'fboxsep',
  'fboxrule',
  'prevdepth',
  'pagegoal',
  'pagetotal',
  'pagestretch',
  'pagefilstretch',
  'pagefillstretch',
  'pagefilllstretch',
  'pageshrink',
  'pagedepth',
  'maxdepth',
  'splitmaxdepth',
  'boxmaxdepth',
  'hangindent',
  'emergencystretch',
  'delimitershortfall',
  'nulldelimiterspace',
  'scriptspace',
  'mathsurround',
  'predisplaysize',
  'displaywidth',
  'displayindent',
  'pdfpagewidth',
  'pdfpageheight',
  'pdfhorigin',
  'pdfvorigin',
  'pagewidth',
  'pageheight',
  'mathindent',
  'leftmargin',
  'rightmargin',
  'listparindent',
  'itemindent',
  'labelwidth',
  'labelsep',
  'paperwidth',
  'paperheight',
  'unitlength',
  'arrayrulewidth',
  'doublerulesep',
  'columnseprule',
  'footnotesep',
  'marginparpush',
  'z@',
  'p@',
  '@tempdima',
  '@tempdimb',
  '@tempdimc',
]);

const TEX_DIRECT_COUNT_PARAMS = new Set([
  'tolerance',
  'pretolerance',
  'hbadness',
  'vbadness',
  'linepenalty',
  'hyphenpenalty',
  'exhyphenpenalty',
  'binoppenalty',
  'relpenalty',
  'clubpenalty',
  'widowpenalty',
  'displaywidowpenalty',
  'brokenpenalty',
  'predisplaypenalty',
  'postdisplaypenalty',
  'interlinepenalty',
  'floatingpenalty',
  'outputpenalty',
  'looseness',
  'pausing',
  'holdinginserts',
  'maxdeadcycles',
  'hangafter',
  'doublehyphendemerits',
  'finalhyphendemerits',
  'adjdemerits',
  'tracingonline',
  'tracingmacros',
  'tracingstats',
  'tracingparagraphs',
  'tracingpages',
  'tracingoutput',
  'tracinglostchars',
  'tracingcommands',
  'tracingrestores',
  'showboxbreadth',
  'showboxdepth',
  'errorcontextlines',
]);

type TexRegisterKind = 'glue' | 'dimen' | 'count' | 'readonlyGlue' | 'readonlyDimen' | 'other';

function isTexGlueKind(kind: TexRegisterKind | null): boolean {
  return kind === 'glue' || kind === 'readonlyGlue';
}

function isTexDimenOrGlueKind(kind: TexRegisterKind | null): boolean {
  return (
    kind === 'glue' ||
    kind === 'readonlyGlue' ||
    kind === 'dimen' ||
    kind === 'readonlyDimen'
  );
}

function isTexAssignableKind(kind: TexRegisterKind | null): boolean {
  return kind === 'glue' || kind === 'dimen' || kind === 'count';
}

function isTexBuiltinRegister(cmd: string): boolean {
  return (
    TEX_DIRECT_GLUE_PARAMS.has(cmd) ||
    TEX_READONLY_GLUE_CMDS.has(cmd) ||
    TEX_DIRECT_DIMEN_PARAMS.has(cmd) ||
    TEX_READONLY_DIMEN_CMDS.has(cmd) ||
    TEX_DIRECT_COUNT_PARAMS.has(cmd)
  );
}

function resolveTexRegisterKind(
  cmd: string,
  declaredLengths?: ReadonlySet<string>,
  declaredGlues?: ReadonlySet<string>,
  registerOverrides?: ReadonlyMap<string, TexRegisterKind>,
): TexRegisterKind | null {
  if (registerOverrides?.has(cmd)) {
    return registerOverrides.get(cmd)!;
  }
  if (TEX_DIRECT_GLUE_PARAMS.has(cmd) || declaredGlues?.has(cmd)) {
    return 'glue';
  }
  if (TEX_READONLY_GLUE_CMDS.has(cmd)) {
    return 'readonlyGlue';
  }
  if (TEX_DIRECT_DIMEN_PARAMS.has(cmd) || declaredLengths?.has(cmd)) {
    return 'dimen';
  }
  if (TEX_READONLY_DIMEN_CMDS.has(cmd)) {
    return 'readonlyDimen';
  }
  if (TEX_DIRECT_COUNT_PARAMS.has(cmd)) {
    return 'count';
  }
  return null;
}

const TEX_SPECIAL_DIMEN_CMDS = new Set([
  'fontdimen',
  'fontcharwd',
  'fontcharht',
  'fontchardp',
  'fontcharic',
  'gluestretch',
  'glueshrink',
  'mutoglue',
  'gluetomu',
]);

const TEX_FONT_PREFIX_CMDS = new Set(['font', 'nullfont', 'textfont', 'scriptfont', 'scriptscriptfont']);

function matchTexExprOperand(
  rawLine: string,
  startPos: number,
  end: number,
  kind: 'numexpr' | 'dimexpr' | 'glueexpr' | 'muexpr',
  depth = 0,
): number | null {
  if (depth > 16) return null;
  let p = startPos;
  let parenDepth = 0;
  let expectOperand = true;
  let sawAnyOperand = false;
  const allowDimen = kind !== 'numexpr';
  const allowGlueKw = kind === 'glueexpr' || kind === 'muexpr';
  const skipWs = (): void => {
    while (p < end && (rawLine[p] === ' ' || rawLine[p] === '\t' || rawLine[p] === '\r')) {
      p += 1;
    }
  };
  while (p < end) {
    skipWs();
    if (p >= end) break;
    if (expectOperand) {
      if (rawLine[p] === '+' || rawLine[p] === '-') {
        p += 1;
        continue;
      }
      if (rawLine[p] === '(') {
        parenDepth += 1;
        p += 1;
        continue;
      }
      if (allowDimen) {
        let numEnd: number | null = null;
        const decMatch = /^(?:\d+(?:[.,]\d*)?|[.,]\d+)/.exec(rawLine.slice(p, end));
        if (decMatch) {
          numEnd = p + decMatch[0].length;
        } else if (rawLine[p] === '"' || rawLine[p] === "'" || rawLine[p] === '`') {
          numEnd = matchTexIntegerIndex(rawLine, p, end, true);
        }
        if (numEnd !== null) {
          const unitMatch =
            /^[ \t\r]*(?:true[ \t\r]*)?(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|mu|fil{1,3})(?![a-zA-Z@])/i.exec(
              rawLine.slice(numEnd, end),
            );
          if (unitMatch) {
            p = numEnd + unitMatch[0].length;
            expectOperand = false;
            sawAnyOperand = true;
            continue;
          }
          const factorEnd = matchInternalDimenCmdTail(rawLine, numEnd, end);
          if (factorEnd !== null) {
            p = factorEnd;
            expectOperand = false;
            sawAnyOperand = true;
            continue;
          }
        }
      }
      const intEnd = matchTexIntegerIndex(rawLine, p, end, false);
      if (intEnd !== null) {
        p = intEnd;
        expectOperand = false;
        sawAnyOperand = true;
        continue;
      }
      if (rawLine[p] === '\\' && p + 1 < end && (isAsciiLetter(rawLine[p + 1]) || rawLine[p + 1] === '@')) {
        let cEnd = p + 1;
        while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
          cEnd += 1;
        }
        const cmd = rawLine.slice(p + 1, cEnd);
        if (cmd === 'numexpr' || cmd === 'dimexpr' || cmd === 'glueexpr' || cmd === 'muexpr') {
          const nestedEnd = matchTexExprOperand(rawLine, cEnd, end, cmd, depth + 1);
          if (nestedEnd === null) return null;
          p = nestedEnd;
          expectOperand = false;
          sawAnyOperand = true;
          continue;
        }
        if (cmd === 'the') {
          p = cEnd;
          continue;
        }
        if (
          cmd === 'count' ||
          cmd === 'dimen' ||
          cmd === 'skip' ||
          cmd === 'muskip' ||
          cmd === 'wd' ||
          cmd === 'ht' ||
          cmd === 'dp'
        ) {
          const idxEnd = matchTexSimpleIntOperand(rawLine, cEnd, end, depth + 1);
          if (idxEnd === null) return null;
          p = idxEnd;
          expectOperand = false;
          sawAnyOperand = true;
          continue;
        }
        if (cmd === 'fontdimen') {
          const intEnd2 = matchTexSimpleIntOperand(rawLine, cEnd, end, depth + 1);
          if (intEnd2 === null) return null;
          const fontEnd = matchTexFontOperand(rawLine, intEnd2, end, depth + 1);
          if (fontEnd === null) return null;
          p = fontEnd;
          expectOperand = false;
          sawAnyOperand = true;
          continue;
        }
        if (
          cmd === 'fontcharwd' ||
          cmd === 'fontcharht' ||
          cmd === 'fontchardp' ||
          cmd === 'fontcharic'
        ) {
          const fontEnd = matchTexFontOperand(rawLine, cEnd, end, depth + 1);
          if (fontEnd === null) return null;
          const charEnd = matchTexSimpleIntOperand(rawLine, fontEnd, end, depth + 1);
          if (charEnd === null) return null;
          p = charEnd;
          expectOperand = false;
          sawAnyOperand = true;
          continue;
        }
        if (cmd === 'relax' || NON_ASSIGN_RHS_CMDS.has(cmd) || TEX_FONT_PREFIX_CMDS.has(cmd)) {
          return null;
        }
        p = cEnd;
        expectOperand = false;
        sawAnyOperand = true;
        continue;
      }
      return null;
    }
    if (rawLine[p] === '+' || rawLine[p] === '-' || rawLine[p] === '*' || rawLine[p] === '/') {
      p += 1;
      expectOperand = true;
      continue;
    }
    if (rawLine[p] === ')') {
      if (parenDepth > 0) {
        parenDepth -= 1;
        p += 1;
        continue;
      }
      break;
    }
    if (allowGlueKw) {
      const kwMatch = /^(plus|minus)(?![a-zA-Z@])/i.exec(rawLine.slice(p, end));
      if (kwMatch) {
        p += kwMatch[0].length;
        expectOperand = true;
        continue;
      }
    }
    if (rawLine[p] === '\\' && p + 1 < end && (isAsciiLetter(rawLine[p + 1]) || rawLine[p + 1] === '@')) {
      let cEnd = p + 1;
      while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
        cEnd += 1;
      }
      const cmd = rawLine.slice(p + 1, cEnd);
      if (cmd === 'relax') {
        return parenDepth === 0 ? cEnd : null;
      }
      break;
    }
    break;
  }
  if (parenDepth !== 0 || expectOperand || !sawAnyOperand) return null;
  return p;
}

function matchTexSimpleIntOperand(
  rawLine: string,
  startPos: number,
  end: number,
  depth = 0,
): number | null {
  if (depth > 16) return null;
  let p = startPos;
  const skipWs = (): void => {
    while (p < end && (rawLine[p] === ' ' || rawLine[p] === '\t' || rawLine[p] === '\r')) {
      p += 1;
    }
  };
  skipWs();
  while (p < end && (rawLine[p] === '+' || rawLine[p] === '-')) {
    p += 1;
    skipWs();
  }
  if (p >= end) return null;
  const litEnd = matchTexIntegerIndex(rawLine, p, end);
  if (litEnd !== null) return litEnd;
  if (rawLine[p] === '\\' && p + 1 < end && (isAsciiLetter(rawLine[p + 1]) || rawLine[p + 1] === '@')) {
    let cEnd = p + 1;
    while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
      cEnd += 1;
    }
    const c = rawLine.slice(p + 1, cEnd);
    if (c === 'count') {
      return matchTexSimpleIntOperand(rawLine, cEnd, end, depth + 1);
    }
    if (c === 'numexpr') {
      return matchTexExprOperand(rawLine, cEnd, end, 'numexpr', depth + 1);
    }
    if (
      NON_ASSIGN_RHS_CMDS.has(c) ||
      TEX_EXPR_CMDS.has(c) ||
      TEX_THE_READ_CMDS.has(c) ||
      TEX_FONT_PREFIX_CMDS.has(c)
    ) {
      return null;
    }
    return cEnd;
  }
  return null;
}

function matchTexFontOperand(
  rawLine: string,
  startPos: number,
  end: number,
  depth = 0,
): number | null {
  let p = startPos;
  while (p < end && (rawLine[p] === ' ' || rawLine[p] === '\t' || rawLine[p] === '\r')) {
    p += 1;
  }
  if (p + 1 >= end || rawLine[p] !== '\\' || !(isAsciiLetter(rawLine[p + 1]) || rawLine[p + 1] === '@')) {
    return null;
  }
  let cEnd = p + 1;
  while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
    cEnd += 1;
  }
  const fontCmd = rawLine.slice(p + 1, cEnd);
  if (
    NON_ASSIGN_RHS_CMDS.has(fontCmd) ||
    TEX_EXPR_CMDS.has(fontCmd) ||
    TEX_THE_READ_CMDS.has(fontCmd)
  ) {
    return null;
  }
  if (fontCmd === 'textfont' || fontCmd === 'scriptfont' || fontCmd === 'scriptscriptfont') {
    return matchTexSimpleIntOperand(rawLine, cEnd, end, depth + 1);
  }
  return cEnd;
}

function matchSpecialInternalDimenRhs(
  rawLine: string,
  rhsCmd: string,
  cEnd: number,
  end: number,
  declaredLengths?: ReadonlySet<string>,
  declaredGlues?: ReadonlySet<string>,
  registerOverrides?: ReadonlyMap<string, TexRegisterKind>,
): { endPos: number; completeGlue: boolean } | null {
  if (registerOverrides?.has(rhsCmd)) return null;
  if (rhsCmd === 'fontdimen') {
    const intEnd = matchTexSimpleIntOperand(rawLine, cEnd, end);
    if (intEnd === null) return null;
    const fontEnd = matchTexFontOperand(rawLine, intEnd, end);
    return fontEnd !== null ? { endPos: fontEnd, completeGlue: false } : null;
  }
  if (
    rhsCmd === 'fontcharwd' ||
    rhsCmd === 'fontcharht' ||
    rhsCmd === 'fontchardp' ||
    rhsCmd === 'fontcharic'
  ) {
    const fontEnd = matchTexFontOperand(rawLine, cEnd, end);
    if (fontEnd === null) return null;
    const charEnd = matchTexSimpleIntOperand(rawLine, fontEnd, end);
    return charEnd !== null ? { endPos: charEnd, completeGlue: false } : null;
  }
  if (
    rhsCmd === 'gluestretch' ||
    rhsCmd === 'glueshrink' ||
    rhsCmd === 'mutoglue' ||
    rhsCmd === 'gluetomu'
  ) {
    const isComplete = rhsCmd === 'mutoglue' || rhsCmd === 'gluetomu';
    let p = cEnd;
    while (p < end && (rawLine[p] === ' ' || rawLine[p] === '\t' || rawLine[p] === '\r')) {
      p += 1;
    }
    if (p + 1 >= end || rawLine[p] !== '\\' || !(isAsciiLetter(rawLine[p + 1]) || rawLine[p + 1] === '@')) {
      return null;
    }
    let gEnd = p + 1;
    while (gEnd < end && (isAsciiLetter(rawLine[gEnd]) || rawLine[gEnd] === '@')) {
      gEnd += 1;
    }
    const gCmd = rawLine.slice(p + 1, gEnd);
    if (!registerOverrides?.has(gCmd) && (gCmd === 'skip' || gCmd === 'muskip')) {
      const idxEnd = matchTexSimpleIntOperand(rawLine, gEnd, end);
      return idxEnd !== null ? { endPos: idxEnd, completeGlue: isComplete } : null;
    }
    if (isTexGlueKind(resolveTexRegisterKind(gCmd, declaredLengths, declaredGlues, registerOverrides))) {
      return { endPos: gEnd, completeGlue: isComplete };
    }
    return null;
  }
  return null;
}

function matchInternalDimenCmdTail(
  rawLine: string,
  startPos: number,
  end: number,
  declaredLengths?: ReadonlySet<string>,
  declaredGlues?: ReadonlySet<string>,
  registerOverrides?: ReadonlyMap<string, TexRegisterKind>,
): number | null {
  let cPos = startPos;
  while (cPos < end && (rawLine[cPos] === ' ' || rawLine[cPos] === '\t' || rawLine[cPos] === '\r')) {
    cPos += 1;
  }
  if (
    cPos + 1 >= end ||
    rawLine[cPos] !== '\\' ||
    !(isAsciiLetter(rawLine[cPos + 1]) || rawLine[cPos + 1] === '@')
  ) {
    return null;
  }
  let cEnd = cPos + 1;
  while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
    cEnd += 1;
  }
  const rhsCmd = rawLine.slice(cPos + 1, cEnd);
  if (!registerOverrides?.has(rhsCmd) && TEX_SPECIAL_DIMEN_CMDS.has(rhsCmd)) {
    return (
      matchSpecialInternalDimenRhs(
        rawLine,
        rhsCmd,
        cEnd,
        end,
        declaredLengths,
        declaredGlues,
        registerOverrides,
      )?.endPos ?? null
    );
  }
  if (
    isTexDimenOrGlueKind(
      resolveTexRegisterKind(rhsCmd, declaredLengths, declaredGlues, registerOverrides),
    )
  ) {
    return cEnd;
  }
  if (!registerOverrides?.has(rhsCmd) && TEX_DIMEN_UNIT_CMDS.has(rhsCmd)) {
    return matchTexSimpleIntOperand(rawLine, cEnd, end);
  }
  return null;
}

interface TexGlueSpecsInfo {
  endPos: number;
  sawPlus: boolean;
  sawMinus: boolean;
  completeGlue?: boolean;
}

function matchTexGlueSpecsInfo(
  rawLine: string,
  startPos: number,
  end: number,
  declaredLengths?: ReadonlySet<string>,
  declaredGlues?: ReadonlySet<string>,
  registerOverrides?: ReadonlyMap<string, TexRegisterKind>,
): TexGlueSpecsInfo {
  let p = startPos;
  let sawPlus = false;
  let sawMinus = false;
  while (p < end) {
    if (sawMinus) break;
    const gluePrefix = /^[ \t\r]*(plus|minus)(?![a-zA-Z@])[ \t\r]*(?:[+-][ \t\r]*)*/i.exec(
      rawLine.slice(p, end),
    );
    if (!gluePrefix) break;
    const kw = gluePrefix[1].toLowerCase() as 'plus' | 'minus';
    if (kw === 'plus' && sawPlus) break;
    const gp = p + gluePrefix[0].length;
    let numEnd: number | null = null;
    const decMatch = /^(?:\d+(?:[.,]\d*)?|[.,]\d+)/.exec(rawLine.slice(gp, end));
    if (decMatch) {
      numEnd = gp + decMatch[0].length;
    } else if (gp < end && (rawLine[gp] === "'" || rawLine[gp] === '"' || rawLine[gp] === '`')) {
      numEnd = matchTexIntegerIndex(rawLine, gp, end, true);
    }
    if (numEnd !== null) {
      const glueUnit =
        /^[ \t\r]*(?:true[ \t\r]*)?(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|mu|fil{1,3})(?![a-zA-Z@])/i.exec(
          rawLine.slice(numEnd, end),
        );
      if (glueUnit) {
        if (kw === 'plus') sawPlus = true;
        else sawMinus = true;
        p = numEnd + glueUnit[0].length;
        continue;
      }
      const cmdEnd = matchInternalDimenCmdTail(
        rawLine,
        numEnd,
        end,
        declaredLengths,
        declaredGlues,
        registerOverrides,
      );
      if (cmdEnd !== null) {
        if (kw === 'plus') sawPlus = true;
        else sawMinus = true;
        p = cmdEnd;
        continue;
      }
      break;
    }
    const directCmdEnd = matchInternalDimenCmdTail(
      rawLine,
      gp,
      end,
      declaredLengths,
      declaredGlues,
      registerOverrides,
    );
    if (directCmdEnd !== null) {
      if (kw === 'plus') sawPlus = true;
      else sawMinus = true;
      p = directCmdEnd;
      continue;
    }
    break;
  }
  return { endPos: p, sawPlus, sawMinus };
}

function matchTexDimenTailInfo(
  rawLine: string,
  startPos: number,
  end: number,
  allowFrac = true,
  declaredLengths?: ReadonlySet<string>,
  allowGlue = false,
  declaredGlues?: ReadonlySet<string>,
  registerOverrides?: ReadonlyMap<string, TexRegisterKind>,
): TexGlueSpecsInfo | null {
  let p = startPos;
  if (allowFrac && p < end && (rawLine[p] === '.' || rawLine[p] === ',')) {
    p += 1;
    while (p < end && rawLine[p] >= '0' && rawLine[p] <= '9') {
      p += 1;
    }
  }
  const tailMatch =
    /^[ \t\r]*(?:true[ \t\r]*)?(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|mu|fil{1,3})(?![a-zA-Z@])/i.exec(
      rawLine.slice(p, end),
    );
  if (!tailMatch) return null;
  p += tailMatch[0].length;
  return allowGlue
    ? matchTexGlueSpecsInfo(rawLine, p, end, declaredLengths, declaredGlues, registerOverrides)
    : { endPos: p, sawPlus: false, sawMinus: false };
}

function matchTexDimenTail(
  rawLine: string,
  startPos: number,
  end: number,
  allowFrac = true,
  declaredLengths?: ReadonlySet<string>,
  allowGlue = false,
  declaredGlues?: ReadonlySet<string>,
  registerOverrides?: ReadonlyMap<string, TexRegisterKind>,
): number | null {
  return (
    matchTexDimenTailInfo(
      rawLine,
      startPos,
      end,
      allowFrac,
      declaredLengths,
      allowGlue,
      declaredGlues,
      registerOverrides,
    )?.endPos ?? null
  );
}

const TEX_THE_READ_CMDS = new Set(['the', 'showthe']);

const TEX_EXPR_CMDS = new Set(['numexpr', 'dimexpr', 'glueexpr', 'muexpr']);
const TEX_DIMEN_EXPR_CMDS = new Set(['dimexpr', 'glueexpr', 'muexpr']);
const TEX_GLUE_EXPR_CMDS = new Set(['glueexpr', 'muexpr']);
const NON_ASSIGN_RHS_CMDS = new Set([
  'newpage',
  'clearpage',
  'cleardoublepage',
  'pagebreak',
  'eject',
  'supereject',
  'twocolumn',
  'onecolumn',
  'else',
  'fi',
  'or',
  'relax',
]);

const TEX_NUMBERED_REGISTER_CMDS = new Set([
  'count',
  'dimen',
  'skip',
  'muskip',
  'toks',
  'wd',
  'ht',
  'dp',
]);

function hasDirectTexExprOrTheRhs(rawLine: string, startPos: number, end: number): boolean {
  let p = startPos;
  const skipWs = (): void => {
    while (p < end && (rawLine[p] === ' ' || rawLine[p] === '\t' || rawLine[p] === '\r')) {
      p += 1;
    }
  };
  skipWs();
  if (p < end && rawLine[p] === '=') {
    p += 1;
    skipWs();
  }
  while (p < end && (rawLine[p] === '+' || rawLine[p] === '-')) {
    p += 1;
    skipWs();
  }
  if (
    p + 1 < end &&
    rawLine[p] === '\\' &&
    (isAsciiLetter(rawLine[p + 1]) || rawLine[p + 1] === '@')
  ) {
    let cEnd = p + 1;
    while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
      cEnd += 1;
    }
    const rhsCmd = rawLine.slice(p + 1, cEnd);
    return TEX_EXPR_CMDS.has(rhsCmd) || TEX_THE_READ_CMDS.has(rhsCmd);
  }
  return false;
}

function matchTexIntegerIndex(
  rawLine: string,
  startPos: number,
  end: number,
  allowTrailingLetter = false,
): number | null {
  let p = startPos;
  while (p < end && (rawLine[p] === ' ' || rawLine[p] === '\t' || rawLine[p] === '\r')) {
    p += 1;
  }
  if (p >= end) return null;
  if (rawLine[p] === '`') {
    if (p + 1 >= end) return null;
    if (rawLine[p + 1] === '\\') {
      if (p + 2 >= end) return null;
      if (isAsciiLetter(rawLine[p + 2]) || rawLine[p + 2] === '@') {
        let cEnd = p + 3;
        while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
          cEnd += 1;
        }
        return cEnd === p + 3 ? cEnd : null;
      }
      return p + 3;
    }
    return p + 2;
  }
  let radix = 10;
  let dStart = p;
  if (rawLine[p] === "'") {
    radix = 8;
    dStart = p + 1;
  } else if (rawLine[p] === '"') {
    radix = 16;
    dStart = p + 1;
  }
  let dEnd = dStart;
  while (dEnd < end) {
    const c = rawLine[dEnd];
    const ok =
      radix === 8
        ? c >= '0' && c <= '7'
        : radix === 16
          ? (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F')
          : c >= '0' && c <= '9';
    if (!ok) break;
    dEnd += 1;
  }
  if (dEnd === dStart) return null;
  if (!allowTrailingLetter && dEnd < end && (isAsciiLetter(rawLine[dEnd]) || rawLine[dEnd] === '@')) {
    return null;
  }
  return dEnd;
}

function matchDirectTexAssignRhsInfo(
  rawLine: string,
  startPos: number,
  end: number,
  isDimen: boolean,
  declaredLengths?: ReadonlySet<string>,
  allowGlue = false,
  declaredGlues?: ReadonlySet<string>,
  registerOverrides?: ReadonlyMap<string, TexRegisterKind>,
): TexGlueSpecsInfo | null {
  let p = startPos;
  const skipWs = (): void => {
    while (p < end && (rawLine[p] === ' ' || rawLine[p] === '\t' || rawLine[p] === '\r')) {
      p += 1;
    }
  };
  skipWs();
  let sawEq = false;
  if (p < end && rawLine[p] === '=') {
    sawEq = true;
    p += 1;
    skipWs();
  }
  while (p < end && (rawLine[p] === '+' || rawLine[p] === '-')) {
    p += 1;
    skipWs();
  }
  if (p >= end) return null;
  if (rawLine[p] === '\\') {
    if (p + 1 < end && (isAsciiLetter(rawLine[p + 1]) || rawLine[p + 1] === '@')) {
      let cEnd = p + 1;
      while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
        cEnd += 1;
      }
      const rhsCmd = rawLine.slice(p + 1, cEnd);
      if (
        TEX_EXPR_CMDS.has(rhsCmd) ||
        TEX_THE_READ_CMDS.has(rhsCmd) ||
        NON_ASSIGN_RHS_CMDS.has(rhsCmd)
      ) {
        return null;
      }
      const rhsKind = resolveTexRegisterKind(
        rhsCmd,
        declaredLengths,
        declaredGlues,
        registerOverrides,
      );
      const rhsIsNumberedReg =
        !registerOverrides?.has(rhsCmd) && TEX_NUMBERED_REGISTER_CMDS.has(rhsCmd);
      const rhsIsSpecialDimen =
        !registerOverrides?.has(rhsCmd) && TEX_SPECIAL_DIMEN_CMDS.has(rhsCmd);
      if (!sawEq) {
        const validUnassignedRhs = isDimen
          ? isTexDimenOrGlueKind(rhsKind) ||
            (!registerOverrides?.has(rhsCmd) && TEX_DIMEN_UNIT_CMDS.has(rhsCmd)) ||
            rhsIsSpecialDimen
          : rhsKind === 'count' || (!registerOverrides?.has(rhsCmd) && rhsCmd === 'count');
        if (!validUnassignedRhs) {
          return null;
        }
      }
      if (rhsIsNumberedReg) {
        const regEnd = matchTexSimpleIntOperand(rawLine, cEnd, end);
        if (regEnd === null) return null;
        if (isDimen && allowGlue) {
          if (rhsCmd === 'skip' || rhsCmd === 'muskip') {
            return { endPos: regEnd, sawPlus: false, sawMinus: false, completeGlue: true };
          }
          return matchTexGlueSpecsInfo(
            rawLine,
            regEnd,
            end,
            declaredLengths,
            declaredGlues,
            registerOverrides,
          );
        }
        return { endPos: regEnd, sawPlus: false, sawMinus: false };
      }
      if (rhsIsSpecialDimen) {
        const spec = matchSpecialInternalDimenRhs(
          rawLine,
          rhsCmd,
          cEnd,
          end,
          declaredLengths,
          declaredGlues,
          registerOverrides,
        );
        if (spec === null) return null;
        if (isDimen && allowGlue) {
          if (spec.completeGlue) {
            return { endPos: spec.endPos, sawPlus: false, sawMinus: false, completeGlue: true };
          }
          return matchTexGlueSpecsInfo(
            rawLine,
            spec.endPos,
            end,
            declaredLengths,
            declaredGlues,
            registerOverrides,
          );
        }
        return { endPos: spec.endPos, sawPlus: false, sawMinus: false };
      }
      const rhsIsGlue = isTexGlueKind(rhsKind);
      if (isDimen && allowGlue) {
        if (rhsIsGlue) {
          return { endPos: cEnd, sawPlus: false, sawMinus: false, completeGlue: true };
        }
        return matchTexGlueSpecsInfo(
          rawLine,
          cEnd,
          end,
          declaredLengths,
          declaredGlues,
          registerOverrides,
        );
      }
      return { endPos: cEnd, sawPlus: false, sawMinus: false };
    }
    return null;
  }
  if (isDimen) {
    let numEnd = p;
    if (rawLine[numEnd] >= '0' && rawLine[numEnd] <= '9') {
      while (numEnd < end && rawLine[numEnd] >= '0' && rawLine[numEnd] <= '9') {
        numEnd += 1;
      }
      const unitInfo = matchTexDimenTailInfo(
        rawLine,
        numEnd,
        end,
        true,
        declaredLengths,
        allowGlue,
        declaredGlues,
        registerOverrides,
      );
      if (unitInfo !== null) return unitInfo;
      if (numEnd < end && (rawLine[numEnd] === '.' || rawLine[numEnd] === ',')) {
        numEnd += 1;
        while (numEnd < end && rawLine[numEnd] >= '0' && rawLine[numEnd] <= '9') {
          numEnd += 1;
        }
      }
    } else if (
      (rawLine[numEnd] === '.' || rawLine[numEnd] === ',') &&
      numEnd + 1 < end &&
      rawLine[numEnd + 1] >= '0' &&
      rawLine[numEnd + 1] <= '9'
    ) {
      numEnd += 1;
      while (numEnd < end && rawLine[numEnd] >= '0' && rawLine[numEnd] <= '9') {
        numEnd += 1;
      }
      const unitInfo = matchTexDimenTailInfo(
        rawLine,
        numEnd,
        end,
        false,
        declaredLengths,
        allowGlue,
        declaredGlues,
        registerOverrides,
      );
      if (unitInfo !== null) return unitInfo;
    } else if (rawLine[numEnd] === '"' || rawLine[numEnd] === "'" || rawLine[numEnd] === '`') {
      const intEnd = matchTexIntegerIndex(rawLine, numEnd, end, true);
      if (intEnd === null) return null;
      const unitInfo = matchTexDimenTailInfo(
        rawLine,
        intEnd,
        end,
        false,
        declaredLengths,
        allowGlue,
        declaredGlues,
        registerOverrides,
      );
      if (unitInfo !== null) return unitInfo;
      numEnd = intEnd;
    } else {
      return null;
    }
    const factorEnd = matchInternalDimenCmdTail(
      rawLine,
      numEnd,
      end,
      declaredLengths,
      declaredGlues,
      registerOverrides,
    );
    if (factorEnd !== null) {
      return allowGlue
        ? matchTexGlueSpecsInfo(
            rawLine,
            factorEnd,
            end,
            declaredLengths,
            declaredGlues,
            registerOverrides,
          )
        : { endPos: factorEnd, sawPlus: false, sawMinus: false };
    }
    return null;
  }
  const intEnd = matchTexIntegerIndex(rawLine, p, end);
  return intEnd !== null ? { endPos: intEnd, sawPlus: false, sawMinus: false } : null;
}

function matchDirectTexAssignRhs(
  rawLine: string,
  startPos: number,
  end: number,
  isDimen: boolean,
  declaredLengths?: ReadonlySet<string>,
  allowGlue = false,
  declaredGlues?: ReadonlySet<string>,
  registerOverrides?: ReadonlyMap<string, TexRegisterKind>,
): number | null {
  return (
    matchDirectTexAssignRhsInfo(
      rawLine,
      startPos,
      end,
      isDimen,
      declaredLengths,
      allowGlue,
      declaredGlues,
      registerOverrides,
    )?.endPos ?? null
  );
}

function matchGlueKeywordWithValidRhs(
  rawLine: string,
  startPos: number,
  end: number,
  allowPlus: boolean,
  declaredLengths?: ReadonlySet<string>,
  declaredGlues?: ReadonlySet<string>,
  registerOverrides?: ReadonlyMap<string, TexRegisterKind>,
): { kw: 'plus' | 'minus'; nextPos: number } | null {
  let kwPos = startPos;
  while (
    kwPos < end &&
    (rawLine[kwPos] === ' ' || rawLine[kwPos] === '\t' || rawLine[kwPos] === '\r')
  ) {
    kwPos += 1;
  }
  const kwMatch = (
    allowPlus ? /^(plus|minus)(?![a-zA-Z@])/i : /^(minus)(?![a-zA-Z@])/i
  ).exec(rawLine.slice(kwPos, end));
  if (!kwMatch) return null;
  const kw = kwMatch[1].toLowerCase() as 'plus' | 'minus';
  const afterKw = kwPos + kwMatch[0].length;
  let la = afterKw;
  const skipWs = (): void => {
    while (la < end && (rawLine[la] === ' ' || rawLine[la] === '\t' || rawLine[la] === '\r')) {
      la += 1;
    }
  };
  skipWs();
  while (la < end && (rawLine[la] === '+' || rawLine[la] === '-')) {
    la += 1;
    skipWs();
  }
  if (la >= end) return null;
  const ch = rawLine[la];
  if (ch === '\\') {
    if (la + 1 >= end || !(isAsciiLetter(rawLine[la + 1]) || rawLine[la + 1] === '@')) {
      return null;
    }
    let cEnd = la + 1;
    while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
      cEnd += 1;
    }
    const rhsCmd = rawLine.slice(la + 1, cEnd);
    const valid =
      TEX_EXPR_CMDS.has(rhsCmd) ||
      TEX_THE_READ_CMDS.has(rhsCmd) ||
      isTexDimenOrGlueKind(
        resolveTexRegisterKind(rhsCmd, declaredLengths, declaredGlues, registerOverrides),
      ) ||
      (!registerOverrides?.has(rhsCmd) &&
        (TEX_DIMEN_UNIT_CMDS.has(rhsCmd) ||
          (TEX_SPECIAL_DIMEN_CMDS.has(rhsCmd) &&
            matchSpecialInternalDimenRhs(
              rawLine,
              rhsCmd,
              cEnd,
              end,
              declaredLengths,
              declaredGlues,
              registerOverrides,
            ) !== null)));
    return valid ? { kw, nextPos: afterKw } : null;
  }
  const isNumStart =
    (ch >= '0' && ch <= '9') ||
    ch === '.' ||
    ch === ',' ||
    ch === "'" ||
    ch === '"' ||
    ch === '`';
  if (!isNumStart) return null;
  if (
    matchDirectTexAssignRhs(
      rawLine,
      afterKw,
      end,
      true,
      declaredLengths,
      false,
      declaredGlues,
      registerOverrides,
    ) !== null
  ) {
    return { kw, nextPos: afterKw };
  }
  let numEnd: number | null = null;
  if (ch >= '0' && ch <= '9') {
    numEnd = la;
    while (numEnd < end && rawLine[numEnd] >= '0' && rawLine[numEnd] <= '9') {
      numEnd += 1;
    }
    if (numEnd < end && (rawLine[numEnd] === '.' || rawLine[numEnd] === ',')) {
      numEnd += 1;
      while (numEnd < end && rawLine[numEnd] >= '0' && rawLine[numEnd] <= '9') {
        numEnd += 1;
      }
    }
  } else if (
    (ch === '.' || ch === ',') &&
    la + 1 < end &&
    rawLine[la + 1] >= '0' &&
    rawLine[la + 1] <= '9'
  ) {
    numEnd = la + 1;
    while (numEnd < end && rawLine[numEnd] >= '0' && rawLine[numEnd] <= '9') {
      numEnd += 1;
    }
  } else if (ch === "'" || ch === '"' || ch === '`') {
    numEnd = matchTexIntegerIndex(rawLine, la, end, true);
  }
  if (numEnd !== null) {
    let fPos = numEnd;
    while (fPos < end && (rawLine[fPos] === ' ' || rawLine[fPos] === '\t' || rawLine[fPos] === '\r')) {
      fPos += 1;
    }
    if (
      fPos + 1 < end &&
      rawLine[fPos] === '\\' &&
      (isAsciiLetter(rawLine[fPos + 1]) || rawLine[fPos + 1] === '@')
    ) {
      let cEnd = fPos + 1;
      while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
        cEnd += 1;
      }
      const rhsCmd = rawLine.slice(fPos + 1, cEnd);
      if (TEX_DIMEN_EXPR_CMDS.has(rhsCmd) || TEX_THE_READ_CMDS.has(rhsCmd)) {
        return { kw, nextPos: afterKw };
      }
    }
  }
  return null;
}

function normalizeTexProjectPath(raw: string): string {
  const parts = raw.replace(/\\/g, '/').split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join('/');
}

function dirnameTexPath(normPath: string): string {
  const idx = normPath.lastIndexOf('/');
  return idx >= 0 ? normPath.slice(0, idx) : '';
}

const TEX_PRIMITIVE_CONDITIONALS = new Set([
  // TeX82 primitives
  'if',
  'ifcat',
  'ifnum',
  'ifdim',
  'ifodd',
  'ifvmode',
  'ifhmode',
  'ifmmode',
  'ifinner',
  'ifvoid',
  'ifhbox',
  'ifvbox',
  'ifx',
  'ifeof',
  'ifcase',
  // e-TeX / pdfTeX / XeTeX / LuaTeX primitives
  'ifdefined',
  'ifcsname',
  'iffontchar',
  'ifincsname',
  'ifprimitive',
  'ifpdfprimitive',
  'ifabsnum',
  'ifabsdim',
  'ifcondition',
  // LaTeX2e kernel built-in @-conditionals
  'if@twocolumn',
  'if@twoside',
  'if@titlepage',
  'if@openright',
  'if@mainmatter',
  'if@filesw',
  'if@tempswa',
  'if@restonecol',
  'if@nobreak',
  'if@noskipsec',
  'if@inlabel',
  'if@newlist',
  'if@noparitem',
  'if@noparlist',
  'if@minipage',
  'if@fleqn',
  'if@leqno',
]);

const PACKAGE_CONDITIONALS: Readonly<Record<string, ReadonlyArray<string>>> = {
  ifpdf: ['ifpdf'],
  ifluatex: ['ifluatex'],
  ifxetex: ['ifxetex'],
  ifetex: ['ifetex'],
  ifvtex: ['ifvtex'],
  iftex: [
    'ifpdftex',
    'ifpdf',
    'ifluatex',
    'ifxetex',
    'ifetex',
    'ifptex',
    'ifuptex',
    'iftutex',
    'ifvtex',
    'ifaleph',
  ],
};

type TexCondValue = 'true' | 'false' | 'unknown';

function resolveKnownTexConditional(
  cmd: string,
  knownConditionals: ReadonlyMap<string, TexCondValue>,
): TexCondValue | null {
  if (cmd === 'iftrue') return 'true';
  if (cmd === 'iffalse') return 'false';
  if (TEX_PRIMITIVE_CONDITIONALS.has(cmd)) return 'unknown';
  return knownConditionals.get(cmd) ?? null;
}

interface PendingIncludeState {
  cmd: string;
  cmdLine: number;
  cmdCol: number;
  allowStar: boolean;
  allowOptional: boolean;
  allowUnbracedToken: boolean;
  remainingRequired: number;
  inDelim: {
    open: '[' | '{';
    close: ']' | '}';
    depth: number;
    capture: boolean;
    captureOpt?: boolean;
  } | null;
  currentArgChars: string[];
  capturedArgs: string[];
  optionalArgChars: string[];
  capturedOptionalArgs: string[];
}

interface ResolvedIncludeSite {
  line: number;
  col: number;
  endLine: number;
  endCol: number;
  certain: boolean;
  layoutMode: TexColumnLayoutMode;
}

function makePendingIncludeState(
  cmd: string,
  cmdLine = 0,
  cmdCol = 0,
): PendingIncludeState | null {
  if (cmd === 'input') {
    return {
      cmd,
      cmdLine,
      cmdCol,
      allowStar: false,
      allowOptional: false,
      allowUnbracedToken: true,
      remainingRequired: 1,
      inDelim: null,
      currentArgChars: [],
      capturedArgs: [],
      optionalArgChars: [],
      capturedOptionalArgs: [],
    };
  }
  if (cmd === 'include' || cmd === 'subfile') {
    return {
      cmd,
      cmdLine,
      cmdCol,
      allowStar: false,
      allowOptional: false,
      allowUnbracedToken: false,
      remainingRequired: 1,
      inDelim: null,
      currentArgChars: [],
      capturedArgs: [],
      optionalArgChars: [],
      capturedOptionalArgs: [],
    };
  }
  if (cmd === 'import' || cmd === 'subimport') {
    return {
      cmd,
      cmdLine,
      cmdCol,
      allowStar: true,
      allowOptional: false,
      allowUnbracedToken: false,
      remainingRequired: 2,
      inDelim: null,
      currentArgChars: [],
      capturedArgs: [],
      optionalArgChars: [],
      capturedOptionalArgs: [],
    };
  }
  if (
    cmd === 'usepackage' ||
    cmd === 'RequirePackage' ||
    cmd === 'RequirePackageWithOptions' ||
    cmd === 'documentclass' ||
    cmd === 'LoadClass' ||
    cmd === 'LoadClassWithOptions'
  ) {
    return {
      cmd,
      cmdLine,
      cmdCol,
      allowStar: false,
      allowOptional: cmd !== 'RequirePackageWithOptions' && cmd !== 'LoadClassWithOptions',
      allowUnbracedToken: false,
      remainingRequired: 1,
      inDelim: null,
      currentArgChars: [],
      capturedArgs: [],
      optionalArgChars: [],
      capturedOptionalArgs: [],
    };
  }
  return null;
}

interface TexGroupUndoFrame {
  kind: 'brace' | 'begingroup' | 'env';
  condUndo: Map<string, TexCondValue | undefined>;
  setterUndo: Map<string, { flag: string; value: 'true' | 'false' } | undefined>;
  lengthUndo?: Map<string, { inOut: boolean; inGlue: boolean }>;
  overrideUndo?: Map<string, TexRegisterKind | undefined>;
  centered?: boolean;
  isMulticol?: boolean;
  isUncertainMulticol?: boolean;
  isFleqn?: boolean;
}

function cloneTexGroupStack(stack: ReadonlyArray<TexGroupUndoFrame>): TexGroupUndoFrame[] {
  return stack.map((f) => {
    const clonedLengthUndo = f.lengthUndo
      ? new Map(
          Array.from(f.lengthUndo.entries(), ([k, v]) => [k, { inOut: v.inOut, inGlue: v.inGlue }]),
        )
      : undefined;
    return {
      kind: f.kind,
      condUndo: new Map(f.condUndo),
      setterUndo: new Map(
        Array.from(f.setterUndo.entries(), ([k, v]) => [k, v ? { ...v } : undefined]),
      ),
      lengthUndo: clonedLengthUndo,
      overrideUndo: f.overrideUndo ? new Map(f.overrideUndo) : undefined,
      centered: f.centered,
      isMulticol: f.isMulticol,
      isUncertainMulticol: f.isUncertainMulticol,
      isFleqn: f.isFleqn,
    };
  });
}

const TEX_NON_EXEC_NEXT_TOKEN_CMDS = new Set([
  'string',
  'meaning',
  'csstring',
  'show',
  'noexpand',
]);

const TEX_NON_EXEC_BRACED_CMDS = new Set(['detokenize', 'url', 'path', 'nolinkurl']);

const TEX_DEF_CMDS = new Set(['def', 'gdef', 'edef', 'xdef']);

const LATEX_NEWCMD_CMDS = new Set([
  'newcommand',
  'renewcommand',
  'providecommand',
  'DeclareRobustCommand',
]);

type TexColumnLayoutMode = 'twocol' | 'onecol' | 'default' | 'ambiguous';

function joinLayoutModes(a: TexColumnLayoutMode, b: TexColumnLayoutMode): TexColumnLayoutMode {
  return a === b ? a : 'ambiguous';
}

interface ExplicitBreakHit {
  line: number;
  col: number;
  endLine: number;
  endCol: number;
  kind: 'page' | 'columnOrPage';
  certain: boolean;
  layoutMode?: TexColumnLayoutMode;
  separatedFromPrev?: boolean;
  hasVisibleBefore?: boolean;
  hasVisibleAfter?: boolean;
}

interface ScanDocumentMeta {
  lengthMaxLine: number;
  breakMinLine: number;
  breakMaxLine: number;
  displayStartLine?: number;
  breaks: ExplicitBreakHit[];
  inactiveByLine: Map<number, Array<{ startCol: number; endCol: number }>>;
  uncertainByLine: Map<number, Array<{ startCol: number; endCol: number }>>;
  isTwoColumn: boolean;
  twoColAtDisplayStartLine: boolean;
  twoColChangesOnDisplayStartLine: Array<{ col: number; active: boolean }>;
  layoutAtBreakMinLine: TexColumnLayoutMode;
  layoutChanges: Array<{ line: number; col: number; mode: TexColumnLayoutMode }>;
  centeringAtDisplayStartLine: boolean;
  centeringChangesOnDisplayStartLine: Array<{ col: number; active: boolean }>;
  isFleqn: boolean;
  fleqnAtDisplayStartLine: boolean;
  fleqnChangesOnDisplayStartLine: Array<{ col: number; active: boolean }>;
}

const TEX_MULTI_OPERAND_CODE_ARITY: Readonly<Record<string, number>> = {
  Umathcode: 4,
  Udelcode: 3,
};

const TEX_TWO_OPERAND_CODE_CMDS = new Set([
  'catcode',
  'mathcode',
  'delcode',
  'sfcode',
  'lccode',
  'uccode',
  'count',
  'dimen',
  'skip',
  'muskip',
  'toks',
  'wd',
  'ht',
  'dp',
]);

const TEX_ONE_OPERAND_NUM_CMDS = new Set([
  'char',
  'number',
  'romannumeral',
  'accent',
  'mathaccent',
  'delimiter',
  'radical',
  'mathchar',
  'penalty',
  'Uchar',
]);

const TEX_ARITH_PREFIX_CMDS = new Set(['advance', 'multiply', 'divide']);

const TEX_THREE_OPERAND_NUM_CMDS = new Set(['Umathchar']);

const TEX_CHARCODE_DEF_CMDS = new Set([
  'chardef',
  'mathchardef',
  'countdef',
  'muskipdef',
  'toksdef',
]);

interface TexNumCtx {
  phase:
    | 'expectDefTarget'
    | 'expectInternal'
    | 'expectNum'
    | 'inBacktick'
    | 'inOptByB'
    | 'inDecimal'
    | 'inOctal'
    | 'inHex'
    | 'expectSep'
    | 'awaitGlueSpec'
    | 'inNumexpr';
  remainingOperands: number;
  sepKind: 'none' | 'optEq' | 'rel' | 'optBy';
  allowOptEqBeforeFirst: boolean;
  propagatesToParent: boolean;
  numexprSub: 'idle' | 'backtick' | 'decimal' | 'octal' | 'hex';
  numexprExpectOperand: boolean;
  isNonRendering?: boolean;
  allowDimenUnit?: boolean;
  expectToksRhs?: boolean;
  allowGlueKeywords?: boolean;
  glueStage?: 'plusOrMinus' | 'minusOnly' | 'done';
  isAdvancePrefix?: boolean;
  defTargetKind?: TexRegisterKind;
  isGlobalDef?: boolean;
  hadDimenFactor?: boolean;
}

function makeTexNumCtx(
  phase: TexNumCtx['phase'],
  remainingOperands: number,
  sepKind: TexNumCtx['sepKind'],
  allowOptEqBeforeFirst = false,
  propagatesToParent = true,
  isNonRendering = false,
  allowDimenUnit = false,
  expectToksRhs = false,
  allowGlueKeywords = false,
  glueStage: 'plusOrMinus' | 'minusOnly' | 'done' = 'done',
  isAdvancePrefix = false,
  defTargetKind?: TexRegisterKind,
  isGlobalDef = false,
): TexNumCtx {
  return {
    phase,
    remainingOperands,
    sepKind,
    allowOptEqBeforeFirst,
    propagatesToParent,
    numexprSub: 'idle',
    numexprExpectOperand: phase === 'inNumexpr',
    isNonRendering,
    allowDimenUnit,
    expectToksRhs,
    allowGlueKeywords,
    glueStage,
    isAdvancePrefix,
    defTargetKind,
    isGlobalDef,
    hadDimenFactor: false,
  };
}

const SAFE_LITERAL_NUM_TERMINATOR_CMDS = new Set([
  'relax',
  'else',
  'fi',
  'or',
  'par',
  'begingroup',
  'endgroup',
  'bgroup',
  'egroup',
  'global',
  'def',
  'gdef',
  'edef',
  'xdef',
  'let',
  'indent',
  'noindent',
  'newpage',
  'clearpage',
  'cleardoublepage',
  'pagebreak',
  'nopagebreak',
  'eject',
  'supereject',
  'twocolumn',
  'onecolumn',
  'centering',
  'raggedright',
  'raggedleft',
  'begin',
  'end',
  'newif',
  'newlength',
  'setlength',
  'addtolength',
  'newcommand',
  'renewcommand',
  'providecommand',
  'DeclareRobustCommand',
]);

function parseLiteralPagebreakPenalty(rawOpt: string): 'forced' | 'weak' | 'uncertain' {
  const s = rawOpt.trim();
  if (s.length === 0) return 'weak';
  let p = 0;
  const len = s.length;
  const skipWs = (): void => {
    while (p < len && (s[p] === ' ' || s[p] === '\t' || s[p] === '\r' || s[p] === '\n')) {
      p += 1;
    }
  };
  skipWs();
  let sign = 1;
  while (p < len) {
    if (s[p] === '+') {
      p += 1;
      skipWs();
    } else if (s[p] === '-') {
      sign = -sign;
      p += 1;
      skipWs();
    } else {
      break;
    }
  }
  if (p >= len) return 'uncertain';
  let val: number;
  if (s[p] === '`') {
    if (p + 1 >= len) return 'uncertain';
    if (s[p + 1] === '\\') {
      if (p + 2 >= len) return 'uncertain';
      val = sign * s.charCodeAt(p + 2);
      p += 3;
    } else {
      val = sign * s.charCodeAt(p + 1);
      p += 2;
    }
    skipWs();
    if (p !== len) return 'uncertain';
    return val < 0 || val >= 4 ? 'forced' : 'weak';
  }
  let radix = 10;
  let dStart = p;
  if (s[p] === "'") {
    radix = 8;
    dStart = p + 1;
  } else if (s[p] === '"') {
    radix = 16;
    dStart = p + 1;
  }
  let dEnd = dStart;
  while (dEnd < len) {
    const c = s[dEnd];
    const ok =
      radix === 8
        ? c >= '0' && c <= '7'
        : radix === 16
          ? (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F')
          : c >= '0' && c <= '9';
    if (!ok) break;
    dEnd += 1;
  }
  if (dEnd === dStart) return 'uncertain';
  p = dEnd;
  skipWs();
  if (p !== len) return 'uncertain';
  const parsed = Number.parseInt(s.slice(dStart, dEnd), radix);
  if (!Number.isSafeInteger(parsed)) return 'uncertain';
  val = sign * parsed;
  return val < 0 || val >= 4 ? 'forced' : 'weak';
}

function tryEvalLiteralTexNumCond(
  rawLine: string,
  startPos: number,
  end: number,
  cmd: 'ifnum' | 'ifabsnum' | 'ifodd',
  endedWithComment: boolean,
): { val: 'true' | 'false'; nextPos: number } | null {
  const skipHorizWs = (p: number): number => {
    while (p < end && (rawLine[p] === ' ' || rawLine[p] === '\t' || rawLine[p] === '\r')) {
      p += 1;
    }
    return p;
  };
  const consumeSingleSpaceAfter = (p: number): number =>
    p < end && (rawLine[p] === ' ' || rawLine[p] === '\t') ? p + 1 : p;

  const isSafeLiteralNumTerminator = (
    posAfterDigits: number,
    isFinalOperand: boolean,
  ): boolean => {
    if (posAfterDigits === end) {
      return isFinalOperand && !endedWithComment;
    }
    const c = rawLine[posAfterDigits];
    if (c === ' ' || c === '\t' || c === '\r') {
      return true;
    }
    if (!isFinalOperand) {
      return c === '<' || c === '=' || c === '>';
    }
    if (c === '~' || c === '^') {
      return false;
    }
    if (c === '\\') {
      if (posAfterDigits + 1 >= end) return false;
      const ch1 = rawLine[posAfterDigits + 1];
      if (!isAsciiLetter(ch1) && ch1 !== '@') {
        return ' []{}%$&#_'.includes(ch1);
      }
      let cEnd = posAfterDigits + 1;
      while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
        cEnd += 1;
      }
      const nextCmd = rawLine.slice(posAfterDigits + 1, cEnd);
      return SAFE_LITERAL_NUM_TERMINATOR_CMDS.has(nextCmd);
    }
    return true;
  };

  const readLiteralInt = (
    fromPos: number,
    isFinalOperand: boolean,
  ): { val: number; nextPos: number } | null => {
    let p = skipHorizWs(fromPos);
    let sign = 1;
    while (p < end) {
      if (rawLine[p] === '+') {
        p = skipHorizWs(p + 1);
      } else if (rawLine[p] === '-') {
        sign = -sign;
        p = skipHorizWs(p + 1);
      } else {
        break;
      }
    }
    if (p >= end) return null;

    if (rawLine[p] === '`') {
      if (p + 1 >= end) return null;
      let code: number;
      let afterPos: number;
      if (rawLine[p + 1] === '\\') {
        if (p + 2 >= end) return null;
        code = rawLine.charCodeAt(p + 2);
        afterPos = p + 3;
        if (isAsciiLetter(rawLine[p + 2]) || rawLine[p + 2] === '@') {
          while (afterPos < end && (isAsciiLetter(rawLine[afterPos]) || rawLine[afterPos] === '@')) {
            afterPos++;
          }
          if (afterPos > p + 3) return null;
        }
      } else {
        code = rawLine.charCodeAt(p + 1);
        afterPos = p + 2;
      }
      return { val: sign * code, nextPos: consumeSingleSpaceAfter(afterPos) };
    }

    let radix = 10;
    let dStart = p;
    if (rawLine[p] === "'") {
      radix = 8;
      dStart = p + 1;
    } else if (rawLine[p] === '"') {
      radix = 16;
      dStart = p + 1;
    }
    let dEnd = dStart;
    while (dEnd < end) {
      const c = rawLine[dEnd];
      const ok =
        radix === 8
          ? c >= '0' && c <= '7'
          : radix === 16
            ? (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F')
            : c >= '0' && c <= '9';
      if (!ok) break;
      dEnd++;
    }
    if (dEnd === dStart) return null;
    if (!isSafeLiteralNumTerminator(dEnd, isFinalOperand)) return null;
    const parsed = Number.parseInt(rawLine.slice(dStart, dEnd), radix);
    if (!Number.isSafeInteger(parsed)) return null;
    return { val: sign * parsed, nextPos: consumeSingleSpaceAfter(dEnd) };
  };

  if (cmd === 'ifodd') {
    const a = readLiteralInt(startPos, true);
    if (!a) return null;
    return { val: Math.abs(a.val) % 2 === 1 ? 'true' : 'false', nextPos: a.nextPos };
  }

  const a = readLiteralInt(startPos, false);
  if (!a) return null;
  const opPos = skipHorizWs(a.nextPos);
  if (opPos >= end) return null;
  const op = rawLine[opPos];
  if (op !== '<' && op !== '=' && op !== '>') return null;
  const b = readLiteralInt(opPos + 1, true);
  if (!b) return null;

  const lhs = cmd === 'ifabsnum' ? Math.abs(a.val) : a.val;
  const rhs = cmd === 'ifabsnum' ? Math.abs(b.val) : b.val;
  const res = op === '<' ? lhs < rhs : op === '=' ? lhs === rhs : lhs > rhs;
  return { val: res ? 'true' : 'false', nextPos: b.nextPos };
}

interface DeclaredLengthMacroMeta {
  allGlues: Set<string>;
  externalLengths: Set<string>;
  externalGlues: Set<string>;
  externalOverrides?: Map<string, TexRegisterKind>;
  externalConditionals?: Map<string, TexCondValue>;
  externalSetters?: Map<string, { flag: string; value: 'true' | 'false' }>;
  externalIsFleqn?: boolean;
  finalIsFleqn?: boolean;
  fromProject?: boolean;
  externalGroupStack?: TexGroupUndoFrame[];
  externalRootFleqn?: boolean;
  externalDocLayout?: TexColumnLayoutMode;
  externalRootCentered?: boolean;
  externalLoadedPackages?: Set<string>;
  projectContext?: {
    fileMap: ReadonlyMap<string, string>;
    mainDir: string;
    normTarget: string;
  };
}

const DECLARED_LENGTH_META = new WeakMap<ReadonlySet<string>, DeclaredLengthMacroMeta>();

function resolveProjectIncludePath(
  fileMap: ReadonlyMap<string, string>,
  mainDir: string,
  rawSpec: string,
  currentDir: string,
  exts: ReadonlyArray<string>,
): string | null {
  const cleaned = rawSpec.trim().replace(/^"+|"+$/g, '');
  if (!cleaned) return null;
  const baseCandidates: string[] = [];
  if (mainDir) baseCandidates.push(`${mainDir}/${cleaned}`);
  if (currentDir && currentDir !== mainDir) baseCandidates.push(`${currentDir}/${cleaned}`);
  baseCandidates.push(cleaned);

  for (const base of baseCandidates) {
    for (const ext of exts) {
      const candidate =
        ext === '' || base.toLowerCase().endsWith(ext)
          ? normalizeTexProjectPath(base)
          : normalizeTexProjectPath(`${base}${ext}`);
      if (candidate && fileMap.has(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function dispatchProjectInclude(
  cmd: string,
  args: ReadonlyArray<string>,
  curDir: string,
  fileMap: ReadonlyMap<string, string>,
  mainDir: string,
  knownConditionals: Map<string, TexCondValue>,
  scanChild: (child: string) => void,
  shouldStop: () => boolean,
  loadedPackages?: Set<string>,
  isCertain = true,
): boolean {
  if (cmd === 'input' || cmd === 'include' || cmd === 'subfile') {
    const child = resolveProjectIncludePath(
      fileMap,
      mainDir,
      args[0] ?? '',
      curDir,
      TEX_INCLUDE_EXTS,
    );
    if (child) scanChild(child);
  } else if (cmd === 'import' || cmd === 'subimport') {
    const dirPart = (args[0] ?? '').replace(/\/+$/, '');
    const filePart = (args[1] ?? '').replace(/^\/+/, '');
    const joined = dirPart ? `${dirPart}/${filePart}` : filePart;
    const child = resolveProjectIncludePath(fileMap, mainDir, joined, curDir, TEX_INCLUDE_EXTS);
    if (child) scanChild(child);
  } else if (
    cmd === 'usepackage' ||
    cmd === 'RequirePackage' ||
    cmd === 'RequirePackageWithOptions' ||
    cmd === 'documentclass' ||
    cmd === 'LoadClass' ||
    cmd === 'LoadClassWithOptions'
  ) {
    const rawPkgs = args[0] ?? '';
    const isClassCmd =
      cmd === 'documentclass' || cmd === 'LoadClass' || cmd === 'LoadClassWithOptions';
    const exts = isClassCmd ? CLS_INCLUDE_EXTS : STY_INCLUDE_EXTS;
    const isPkgCmd = !isClassCmd;
    for (const entry of rawPkgs.split(',')) {
      if (isPkgCmd) {
        const pkgName = entry.trim().replace(/^"+|"+$/g, '').replace(/\.sty$/i, '');
        const pkgConds = Object.prototype.hasOwnProperty.call(PACKAGE_CONDITIONALS, pkgName)
          ? PACKAGE_CONDITIONALS[pkgName]
          : undefined;
        if (pkgConds) {
          for (const condName of pkgConds) {
            if (!knownConditionals.has(condName)) {
              knownConditionals.set(condName, 'unknown');
            }
          }
        }
      }
      const child = resolveProjectIncludePath(fileMap, mainDir, entry, curDir, exts);
      if (child) {
        if (loadedPackages) {
          if (loadedPackages.has(child)) continue;
          if (isCertain) loadedPackages.add(child);
        }
        scanChild(child);
        if (shouldStop()) break;
      }
    }
  }
  return shouldStop();
}

function scanLengthDeclarationsCore(
  linesOrText: string | ReadonlyArray<string>,
  maxLine: number | undefined,
  out: Set<string>,
  onIncludeResolved?: (cmd: string, args: string[], site: ResolvedIncludeSite) => boolean,
  knownConditionals: Map<string, TexCondValue> = new Map(),
  newifSetters: Map<string, { flag: string; value: 'true' | 'false' }> = new Map(),
  groupStack: TexGroupUndoFrame[] = [],
  meta?: ScanDocumentMeta,
  declaredGlues: Set<string> = new Set(),
  fleqnState: { root: boolean } = { root: false },
  registerOverrides: Map<string, TexRegisterKind> = new Map(),
  layoutState: { docLayout: TexColumnLayoutMode; rootCentered: boolean } = {
    docLayout: 'default',
    rootCentered: false,
  },
): void {
  const lines = typeof linesOrText === 'string' ? linesOrText.split(/\r\n|\r|\n/) : linesOrText;
  const limit =
    maxLine !== undefined && Number.isFinite(maxLine)
      ? Math.min(lines.length, Math.max(0, Math.floor(maxLine)))
      : lines.length;

  let state:
    | 'idle'
    | 'expectArg'
    | 'inBrace'
    | 'expectNewif'
    | 'expectLetTarget'
    | 'expectLetRhs' = 'idle';
  let letTarget: string | null = null;
  let letSawEq = false;
  let pendingGlobal = false;
  let letIsGlobal = false;
  let expectArgIsDef = false;
  let expectArgIsGlobal = false;
  let expectArgDeclKind: TexRegisterKind | 'touch' = 'touch';
  let prevLineSuppressedNewline = false;
  let skipNextTokenAsLiteral = false;
  let skipBracedArgState: null | 'awaitOpen' | { depth: number } = null;
  let skipMacroDefState:
    | null
    | { kind: 'texDef'; sawTarget: boolean; bodyDepth: number }
    | {
        kind: 'latexCmd';
        stage: 'starOrName' | 'nameBrace' | 'optArgs' | 'body';
        depth: number;
        optBracketDepth: number;
        optBraceDepth: number;
      } = null;
  let pendingOptCmd:
    | null
    | {
        cmd: string;
        stage: 'awaitOpt' | 'inOpt' | 'awaitBrace' | 'inBrace';
        depth: number;
        buf: string[];
      } = null;
  let pendingPageBreakOpt:
    | null
    | {
        stage: 'awaitOpt' | 'inOpt';
        cmdLine: number;
        cmdCol: number;
        cmdEndCol: number;
        certain: boolean;
        inRange: boolean;
        layoutMode: TexColumnLayoutMode;
        braceDepth: number;
        buf: string[];
      } = null;
  let multicolDepth = groupStack.reduce((n, g) => n + (g.isMulticol ? 1 : 0), 0);
  let uncertainMulticolDepth = groupStack.reduce(
    (n, g) => n + (g.isUncertainMulticol ? 1 : 0),
    0,
  );
  let lastRecordedTwoCol = false;
  let lastRecordedLayout: TexColumnLayoutMode = 'default';
  let lastRecordedCentering = false;
  let lastRecordedFleqn = false;
  const numCtxStack: TexNumCtx[] = [];
  let pendingInclude: PendingIncludeState | null = null;
  let pendingInactiveArgs:
    | null
    | {
        awaitCloseBrace: boolean;
        remainingArgs: number;
        optAfter: boolean;
        inDelim: null | { open: '{' | '['; close: '}' | ']'; depth: number };
      } = null;
  let pendingToksRhs: null | 'awaitEq' | 'awaitOpen' = null;
  let activeVerbatimEnv: string | null = null;
  const condStack: Array<{
    val: TexCondValue;
    savedNumStack: TexNumCtx[] | null;
    entryLayout?: TexColumnLayoutMode;
    joinedBranchLayout?: TexColumnLayoutMode;
    sawElse?: boolean;
    isIfCase?: boolean;
  }> = [];
  const isSkipping = (): boolean => condStack.some((c) => c.val === 'false');
  const inUnknownBranch = (): boolean => condStack.some((c) => c.val === 'unknown');

  const recordMetaSpan = (
    target: Map<number, Array<{ startCol: number; endCol: number }>> | undefined,
    ln: number,
    sCol: number,
    eCol: number,
  ): void => {
    if (!meta || !target || ln < meta.breakMinLine || ln > meta.breakMaxLine || eCol <= sCol) {
      return;
    }
    let arr = target.get(ln);
    if (!arr) {
      arr = [{ startCol: sCol, endCol: eCol }];
      target.set(ln, arr);
      return;
    }
    arr.push({ startCol: sCol, endCol: eCol });
    arr.sort((a, b) => a.startCol - b.startCol || a.endCol - b.endCol);
    const merged: Array<{ startCol: number; endCol: number }> = [];
    for (const seg of arr) {
      const prev = merged[merged.length - 1];
      if (prev && seg.startCol <= prev.endCol) {
        prev.endCol = Math.max(prev.endCol, seg.endCol);
      } else {
        merged.push({ startCol: seg.startCol, endCol: seg.endCol });
      }
    }
    target.set(ln, merged);
  };

  const finalizePendingPageBreakWithoutOpt = (): void => {
    if (pendingPageBreakOpt === null) return;
    if (meta && pendingPageBreakOpt.stage === 'awaitOpt' && pendingPageBreakOpt.inRange) {
      meta.breaks.push({
        line: pendingPageBreakOpt.cmdLine,
        col: pendingPageBreakOpt.cmdCol,
        endLine: pendingPageBreakOpt.cmdLine,
        endCol: pendingPageBreakOpt.cmdEndCol,
        kind: 'columnOrPage',
        certain: pendingPageBreakOpt.certain,
        layoutMode: pendingPageBreakOpt.layoutMode,
      });
    }
    pendingPageBreakOpt = null;
  };

  const isCurrentlyCentered = (): boolean => {
    for (let i = groupStack.length - 1; i >= 0; i--) {
      if (groupStack[i].centered !== undefined) return groupStack[i].centered!;
    }
    return layoutState.rootCentered;
  };

  const isCurrentlyFleqn = (): boolean => {
    for (let i = groupStack.length - 1; i >= 0; i--) {
      if (groupStack[i].isFleqn !== undefined) return groupStack[i].isFleqn!;
    }
    return fleqnState.root;
  };

  const currentLayoutMode = (): TexColumnLayoutMode =>
    multicolDepth > 0
      ? 'twocol'
      : uncertainMulticolDepth > 0
        ? layoutState.docLayout === 'twocol'
          ? 'twocol'
          : 'ambiguous'
        : layoutState.docLayout;

  const isCurrentlyTwoCol = (): boolean => currentLayoutMode() === 'twocol';

  lastRecordedTwoCol = isCurrentlyTwoCol();
  lastRecordedLayout = currentLayoutMode();
  lastRecordedCentering = isCurrentlyCentered();
  lastRecordedFleqn = isCurrentlyFleqn();

  const cloneNumCtxStack = (): TexNumCtx[] => numCtxStack.map((f) => ({ ...f }));

  const assignConditional = (
    name: string,
    nextVal: TexCondValue | undefined,
    isGlobal: boolean,
  ): void => {
    if (isGlobal) {
      for (const frame of groupStack) {
        frame.condUndo.delete(name);
      }
    } else if (groupStack.length > 0) {
      const top = groupStack[groupStack.length - 1];
      if (!top.condUndo.has(name)) {
        top.condUndo.set(name, knownConditionals.get(name));
      }
    }
    if (nextVal === undefined) {
      knownConditionals.delete(name);
    } else {
      knownConditionals.set(name, nextVal);
    }
  };

  const assignSetter = (
    name: string,
    nextVal: { flag: string; value: 'true' | 'false' } | undefined,
    isGlobal: boolean,
  ): void => {
    if (isGlobal) {
      for (const frame of groupStack) {
        frame.setterUndo.delete(name);
      }
    } else if (groupStack.length > 0) {
      const top = groupStack[groupStack.length - 1];
      if (!top.setterUndo.has(name)) {
        top.setterUndo.set(name, newifSetters.get(name));
      }
    }
    if (nextVal === undefined) {
      newifSetters.delete(name);
    } else {
      newifSetters.set(name, nextVal);
    }
  };

  const recordCenteringChange = (lineNum: number, col: number): void => {
    if (!meta || meta.displayStartLine === undefined || lineNum !== meta.displayStartLine) {
      return;
    }
    const active = isCurrentlyCentered();
    if (active !== lastRecordedCentering) {
      lastRecordedCentering = active;
      meta.centeringChangesOnDisplayStartLine.push({ col, active });
    }
  };

  const recordFleqnChange = (lineNum: number, col: number): void => {
    if (!meta || meta.displayStartLine === undefined || lineNum !== meta.displayStartLine) {
      return;
    }
    const active = isCurrentlyFleqn();
    if (active !== lastRecordedFleqn) {
      lastRecordedFleqn = active;
      meta.fleqnChangesOnDisplayStartLine.push({ col, active });
    }
  };

  const setFleqn = (val: boolean, isGlobal: boolean, lineNum: number, col: number): void => {
    if (isGlobal || groupStack.length === 0) {
      if (isGlobal) {
        for (const frame of groupStack) {
          frame.isFleqn = undefined;
        }
      }
      fleqnState.root = val;
    } else {
      groupStack[groupStack.length - 1].isFleqn = val;
    }
    recordFleqnChange(lineNum, col);
  };

  const assignLengthDecl = (
    name: string,
    action: TexRegisterKind | 'touch' | 'clear',
    isGlobal: boolean,
    allowOutAdd: boolean,
  ): void => {
    if (!name) return;
    if (action === 'touch') {
      if (!allowOutAdd || registerOverrides.has(name) || isTexBuiltinRegister(name)) {
        return;
      }
      if (isGlobal) {
        for (const frame of groupStack) {
          frame.lengthUndo?.delete(name);
        }
      } else if (groupStack.length > 0) {
        const top = groupStack[groupStack.length - 1];
        if (!top.lengthUndo) {
          top.lengthUndo = new Map();
        }
        if (!top.lengthUndo.has(name)) {
          top.lengthUndo.set(name, {
            inOut: out.has(name),
            inGlue: declaredGlues.has(name),
          });
        }
      }
      out.add(name);
      return;
    }
    if (isGlobal) {
      for (const frame of groupStack) {
        frame.lengthUndo?.delete(name);
        frame.overrideUndo?.delete(name);
      }
    } else if (groupStack.length > 0) {
      const top = groupStack[groupStack.length - 1];
      if (!top.lengthUndo) {
        top.lengthUndo = new Map();
      }
      if (!top.lengthUndo.has(name)) {
        top.lengthUndo.set(name, {
          inOut: out.has(name),
          inGlue: declaredGlues.has(name),
        });
      }
      if (!top.overrideUndo) {
        top.overrideUndo = new Map();
      }
      if (!top.overrideUndo.has(name)) {
        top.overrideUndo.set(name, registerOverrides.get(name));
      }
    }
    if (action === 'glue' || action === 'readonlyGlue') {
      if (allowOutAdd) out.add(name);
      declaredGlues.add(name);
      registerOverrides.set(name, action);
    } else if (action === 'dimen' || action === 'readonlyDimen') {
      if (allowOutAdd) out.add(name);
      declaredGlues.delete(name);
      registerOverrides.set(name, action);
    } else if (action === 'count' || action === 'other') {
      out.delete(name);
      declaredGlues.delete(name);
      registerOverrides.set(name, action);
    } else {
      out.delete(name);
      declaredGlues.delete(name);
      if (isTexBuiltinRegister(name)) {
        registerOverrides.set(name, 'other');
      } else {
        registerOverrides.delete(name);
      }
    }
  };

  const recordTwoColChange = (lineNum: number, col: number): void => {
    if (!meta || meta.displayStartLine === undefined || lineNum !== meta.displayStartLine) {
      return;
    }
    const active = isCurrentlyTwoCol();
    if (active !== lastRecordedTwoCol) {
      lastRecordedTwoCol = active;
      meta.twoColChangesOnDisplayStartLine.push({ col, active });
    }
  };

  const recordLayoutChange = (lineNum: number, col: number): void => {
    recordTwoColChange(lineNum, col);
    if (!meta || lineNum < meta.breakMinLine || lineNum > meta.breakMaxLine) {
      return;
    }
    const mode = currentLayoutMode();
    if (mode !== lastRecordedLayout) {
      lastRecordedLayout = mode;
      meta.layoutChanges.push({ line: lineNum, col, mode });
    }
  };

  const popGroup = (
    expectedKind: TexGroupUndoFrame['kind'],
    lineNum?: number,
    col?: number,
  ): void => {
    if (groupStack.length === 0 || groupStack[groupStack.length - 1].kind !== expectedKind) {
      return;
    }
    const top = groupStack.pop()!;
    for (const [k, prev] of top.condUndo) {
      if (prev === undefined) knownConditionals.delete(k);
      else knownConditionals.set(k, prev);
    }
    for (const [k, prev] of top.setterUndo) {
      if (prev === undefined) newifSetters.delete(k);
      else newifSetters.set(k, prev);
    }
    if (top.lengthUndo) {
      for (const [k, prev] of top.lengthUndo) {
        if (prev.inOut) out.add(k);
        else out.delete(k);
        if (prev.inGlue) declaredGlues.add(k);
        else declaredGlues.delete(k);
      }
    }
    if (top.overrideUndo) {
      for (const [k, prev] of top.overrideUndo) {
        if (prev === undefined) registerOverrides.delete(k);
        else registerOverrides.set(k, prev);
      }
    }
    if (top.isMulticol && multicolDepth > 0) {
      multicolDepth -= 1;
    }
    if (top.isUncertainMulticol && uncertainMulticolDepth > 0) {
      uncertainMulticolDepth -= 1;
    }
    if (lineNum !== undefined && col !== undefined) {
      recordCenteringChange(lineNum, col);
      recordFleqnChange(lineNum, col);
      recordLayoutChange(lineNum, col);
    }
  };

  const topNumCtx = (): TexNumCtx | null =>
    numCtxStack.length > 0 ? numCtxStack[numCtxStack.length - 1] : null;

  const pushNumCtx = (ctx: TexNumCtx): void => {
    if (numCtxStack.length < 32) {
      numCtxStack.push(ctx);
    }
  };

  const finishNumOperand = (): void => {
    while (numCtxStack.length > 0) {
      const top = numCtxStack[numCtxStack.length - 1];
      if (top.phase === 'inNumexpr') {
        top.numexprSub = 'idle';
        top.numexprExpectOperand = false;
        return;
      }
      top.hadDimenFactor = false;
      if (top.remainingOperands > 0) {
        top.remainingOperands -= 1;
      }
      if (top.remainingOperands > 0) {
        top.phase = top.sepKind !== 'none' ? 'expectSep' : 'expectNum';
        top.allowOptEqBeforeFirst = false;
        return;
      }
      if (top.glueStage && top.glueStage !== 'done') {
        top.phase = 'awaitGlueSpec';
        top.allowOptEqBeforeFirst = false;
        return;
      }
      const popped = numCtxStack.pop()!;
      if (popped.expectToksRhs) {
        pendingToksRhs = 'awaitEq';
      }
      if (!popped.propagatesToParent) {
        return;
      }
    }
  };

  const flushActiveDigits = (nextIsDimenFactor = false, clearGlueSpec = false): void => {
    const top = topNumCtx();
    if (!top) return;
    if (top.phase === 'inOptByB') {
      numCtxStack.length = 0;
    } else if (
      top.phase === 'inDecimal' ||
      top.phase === 'inOctal' ||
      top.phase === 'inHex' ||
      top.phase === 'inBacktick'
    ) {
      if (nextIsDimenFactor && top.allowDimenUnit && top.remainingOperands === 1) {
        top.phase = 'expectNum';
        top.hadDimenFactor = true;
      } else {
        finishNumOperand();
      }
    } else if (top.phase === 'inNumexpr' && top.numexprSub !== 'idle') {
      top.numexprSub = 'idle';
      top.numexprExpectOperand = Boolean(nextIsDimenFactor && top.allowDimenUnit);
    }
    if (clearGlueSpec) {
      while (topNumCtx()?.phase === 'awaitGlueSpec') {
        numCtxStack.pop();
      }
    }
  };

  const popFinishedNumexprs = (): void => {
    while (numCtxStack.length > 0) {
      const top = numCtxStack[numCtxStack.length - 1];
      if (top.phase === 'inNumexpr' && !top.numexprExpectOperand) {
        numCtxStack.pop();
        finishNumOperand();
      } else if (top.phase === 'awaitGlueSpec') {
        const popped = numCtxStack.pop()!;
        if (popped.propagatesToParent) {
          finishNumOperand();
        }
      } else {
        break;
      }
    }
  };

  for (let idx = 0; idx < limit; idx++) {
    const rawLine = lines[idx] ?? '';
    const lineNum = idx + 1;
    if (meta && lineNum === meta.breakMinLine) {
      lastRecordedLayout = currentLayoutMode();
      meta.layoutAtBreakMinLine = lastRecordedLayout;
    }
    if (meta && meta.displayStartLine !== undefined && lineNum === meta.displayStartLine) {
      lastRecordedCentering = isCurrentlyCentered();
      meta.centeringAtDisplayStartLine = lastRecordedCentering;
      lastRecordedFleqn = isCurrentlyFleqn();
      meta.fleqnAtDisplayStartLine = lastRecordedFleqn;
      lastRecordedTwoCol = isCurrentlyTwoCol();
      meta.twoColAtDisplayStartLine = lastRecordedTwoCol;
    }
    let pos = 0;
    if (activeVerbatimEnv !== null) {
      const endNeedle = `\\end{${activeVerbatimEnv}}`;
      const endIdx = rawLine.indexOf(endNeedle);
      if (endIdx === -1) {
        if (isSkipping()) {
          recordMetaSpan(meta?.inactiveByLine, lineNum, 0, rawLine.length);
        } else if (inUnknownBranch()) {
          recordMetaSpan(meta?.uncertainByLine, lineNum, 0, rawLine.length);
        }
        prevLineSuppressedNewline = false;
        continue;
      }
      if (isSkipping()) {
        recordMetaSpan(meta?.inactiveByLine, lineNum, 0, endIdx + endNeedle.length);
      } else if (inUnknownBranch()) {
        recordMetaSpan(meta?.uncertainByLine, lineNum, 0, endIdx + endNeedle.length);
      }
      activeVerbatimEnv = null;
      prevLineSuppressedNewline = false;
      pos = endIdx + endNeedle.length;
    }

    if (
      state === 'idle' &&
      !pendingGlobal &&
      !prevLineSuppressedNewline &&
      !skipNextTokenAsLiteral &&
      skipBracedArgState === null &&
      skipMacroDefState === null &&
      pendingOptCmd === null &&
      pendingPageBreakOpt === null &&
      pendingInactiveArgs === null &&
      pendingToksRhs === null &&
      numCtxStack.length === 0 &&
      pendingInclude === null &&
      condStack.length === 0
    ) {
      const hasBrace = rawLine.includes('{') || rawLine.includes('}');
      if (
        meta !== undefined ||
        onIncludeResolved ||
        newifSetters.size > 0 ||
        knownConditionals.size > 0 ||
        registerOverrides.size > 0 ||
        groupStack.length > 0
      ) {
        if (!hasBrace && !rawLine.includes('\\')) continue;
      } else if (
        !hasBrace &&
        !rawLine.includes('length') &&
        !rawLine.includes('skip') &&
        !rawLine.includes('dimen') &&
        !rawLine.includes('def') &&
        !rawLine.includes('setto') &&
        !rawLine.includes('fleqn') &&
        !rawLine.includes('mathindent') &&
        !rawLine.includes('\\begin') &&
        !rawLine.includes('\\end') &&
        !rawLine.includes('\\if') &&
        !rawLine.includes('\\newif') &&
        !rawLine.includes('\\let') &&
        !rawLine.includes('\\global') &&
        !rawLine.includes('\\begingroup') &&
        !rawLine.includes('\\bgroup')
      ) {
        continue;
      }
    }

    const end = findUnescapedCommentStart(rawLine);
    const endedWithComment = end < rawLine.length;
    if (prevLineSuppressedNewline) {
      while (pos < end && (rawLine[pos] === ' ' || rawLine[pos] === '\t' || rawLine[pos] === '\r')) {
        pos += 1;
      }
      if (pos === end) {
        if (!endedWithComment) {
          finalizePendingPageBreakWithoutOpt();
          skipNextTokenAsLiteral = false;
          if (pendingOptCmd !== null && (pendingOptCmd.stage === 'awaitOpt' || pendingOptCmd.stage === 'awaitBrace')) {
            pendingOptCmd = null;
          }
          pendingToksRhs = null;
          if (pendingInactiveArgs !== null && pendingInactiveArgs.inDelim === null) {
            pendingInactiveArgs = null;
          }
          if (skipBracedArgState === 'awaitOpen') skipBracedArgState = null;
          if (
            skipMacroDefState !== null &&
            ((skipMacroDefState.kind === 'texDef' && skipMacroDefState.bodyDepth === 0) ||
              (skipMacroDefState.kind === 'latexCmd' && skipMacroDefState.stage !== 'body'))
          ) {
            skipMacroDefState = null;
          }
          if (!isSkipping()) {
            flushActiveDigits(false, true);
          }
          prevLineSuppressedNewline = false;
        }
        continue;
      }
    } else if (!endedWithComment) {
      let checkNonSpace = pos;
      while (
        checkNonSpace < end &&
        (rawLine[checkNonSpace] === ' ' ||
          rawLine[checkNonSpace] === '\t' ||
          rawLine[checkNonSpace] === '\r')
      ) {
        checkNonSpace += 1;
      }
      if (checkNonSpace === end) {
        finalizePendingPageBreakWithoutOpt();
        skipNextTokenAsLiteral = false;
        if (pendingOptCmd !== null && (pendingOptCmd.stage === 'awaitOpt' || pendingOptCmd.stage === 'awaitBrace')) {
          pendingOptCmd = null;
        }
        pendingToksRhs = null;
        if (pendingInactiveArgs !== null && pendingInactiveArgs.inDelim === null) {
          pendingInactiveArgs = null;
        }
        if (skipBracedArgState === 'awaitOpen') skipBracedArgState = null;
        if (
          skipMacroDefState !== null &&
          ((skipMacroDefState.kind === 'texDef' && skipMacroDefState.bodyDepth === 0) ||
            (skipMacroDefState.kind === 'latexCmd' && skipMacroDefState.stage !== 'body'))
        ) {
          skipMacroDefState = null;
        }
        if (!isSkipping()) {
          flushActiveDigits(false, true);
        }
        prevLineSuppressedNewline = false;
        continue;
      }
    }

    let sawNonSpaceOnLine = false;
    let lastTokenWasControlWord = false;
    let inactiveMarkPos = -1;
    let uncertainMarkPos = -1;
    const syncVisMarks = (curPos: number): void => {
      const isInactiveNow =
        isSkipping() ||
        skipMacroDefState !== null ||
        state !== 'idle' ||
        pendingPageBreakOpt?.stage === 'inOpt' ||
        pendingToksRhs !== null ||
        (pendingInactiveArgs !== null &&
          (pendingInactiveArgs.inDelim !== null ||
            pendingInactiveArgs.awaitCloseBrace ||
            pendingInactiveArgs.remainingArgs > 0)) ||
        numCtxStack.some((f) => Boolean(f.isNonRendering));
      const isUncertainNow = !isInactiveNow && inUnknownBranch();
      if (inactiveMarkPos !== -1 && !isInactiveNow) {
        recordMetaSpan(meta?.inactiveByLine, lineNum, inactiveMarkPos, curPos);
        inactiveMarkPos = -1;
      }
      if (uncertainMarkPos !== -1 && !isUncertainNow) {
        recordMetaSpan(meta?.uncertainByLine, lineNum, uncertainMarkPos, curPos);
        uncertainMarkPos = -1;
      }
      if (inactiveMarkPos === -1 && isInactiveNow) {
        inactiveMarkPos = curPos;
      }
      if (uncertainMarkPos === -1 && isUncertainNow) {
        uncertainMarkPos = curPos;
      }
    };
    const flushVisMarks = (curPos: number): void => {
      if (inactiveMarkPos !== -1) {
        recordMetaSpan(meta?.inactiveByLine, lineNum, inactiveMarkPos, curPos);
        inactiveMarkPos = -1;
      }
      if (uncertainMarkPos !== -1) {
        recordMetaSpan(meta?.uncertainByLine, lineNum, uncertainMarkPos, curPos);
        uncertainMarkPos = -1;
      }
    };
    const handlePendingToksRhs = (): boolean => {
      const tokCh = rawLine[pos];
      if (tokCh === ' ' || tokCh === '\t' || tokCh === '\r') {
        pos += 1;
        return true;
      }
      if (pendingToksRhs === 'awaitEq' && tokCh === '=') {
        pendingToksRhs = 'awaitOpen';
        sawNonSpaceOnLine = true;
        lastTokenWasControlWord = false;
        pos += 1;
        return true;
      }
      if (tokCh === '{') {
        pendingToksRhs = null;
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, pos + 1);
        pendingInactiveArgs = {
          awaitCloseBrace: false,
          remainingArgs: 1,
          optAfter: false,
          inDelim: { open: '{', close: '}', depth: 1 },
        };
        sawNonSpaceOnLine = true;
        lastTokenWasControlWord = false;
        pos += 1;
        return true;
      }
      pendingToksRhs = null;
      syncVisMarks(pos);
      return false;
    };
    const tryConsumeDimenTailOrFactor = (
      allowFrac: boolean,
    ): 'unit' | 'factorConsumed' | 'factorAtBackslash' | 'none' => {
      const curTop = topNumCtx();
      const allowGlueHere = Boolean(
        curTop &&
          (curTop.phase === 'inNumexpr'
            ? curTop.allowGlueKeywords
            : curTop.glueStage && curTop.glueStage !== 'done'),
      );
      const dimenInfo = matchTexDimenTailInfo(
        rawLine,
        pos,
        end,
        allowFrac,
        out,
        allowGlueHere,
        declaredGlues,
        registerOverrides,
      );
      if (dimenInfo !== null) {
        if (curTop && curTop.phase !== 'inNumexpr') {
          if (dimenInfo.sawMinus) {
            curTop.glueStage = 'done';
          } else if (dimenInfo.sawPlus && curTop.glueStage === 'plusOrMinus') {
            curTop.glueStage = 'minusOnly';
          }
        }
        pos = dimenInfo.endPos;
        return 'unit';
      }
      let dPos = pos;
      if (allowFrac && dPos < end && (rawLine[dPos] === '.' || rawLine[dPos] === ',')) {
        dPos += 1;
        while (dPos < end && rawLine[dPos] >= '0' && rawLine[dPos] <= '9') {
          dPos += 1;
        }
      }
      let mPos = dPos;
      while (
        mPos < end &&
        (rawLine[mPos] === ' ' || rawLine[mPos] === '\t' || rawLine[mPos] === '\r')
      ) {
        mPos += 1;
      }
      if (
        mPos + 1 < end &&
        rawLine[mPos] === '\\' &&
        (isAsciiLetter(rawLine[mPos + 1]) || rawLine[mPos + 1] === '@')
      ) {
        let cEnd = mPos + 1;
        while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
          cEnd += 1;
        }
        const rhsCmd = rawLine.slice(mPos + 1, cEnd);
        const rhsKind = resolveTexRegisterKind(rhsCmd, out, declaredGlues, registerOverrides);
        if (
          isTexDimenOrGlueKind(rhsKind) ||
          (!registerOverrides.has(rhsCmd) &&
            (TEX_DIMEN_UNIT_CMDS.has(rhsCmd) ||
              (TEX_SPECIAL_DIMEN_CMDS.has(rhsCmd) &&
                matchSpecialInternalDimenRhs(
                  rawLine,
                  rhsCmd,
                  cEnd,
                  end,
                  out,
                  declaredGlues,
                  registerOverrides,
                ) !== null) ||
              TEX_DIMEN_EXPR_CMDS.has(rhsCmd) ||
              TEX_THE_READ_CMDS.has(rhsCmd)))
        ) {
          if (dPos > pos) {
            pos = dPos;
            return 'factorConsumed';
          }
          if (pos < end && (rawLine[pos] === ' ' || rawLine[pos] === '\t' || rawLine[pos] === '\r')) {
            pos = mPos;
            return 'factorConsumed';
          }
          return 'factorAtBackslash';
        }
      }
      return 'none';
    };
    while (pos < end) {
      syncVisMarks(pos);
      const ch = rawLine[pos];

      if (skipNextTokenAsLiteral) {
        if (ch === ' ' || ch === '\t' || ch === '\r') {
          pos += 1;
          continue;
        }
        skipNextTokenAsLiteral = false;
        sawNonSpaceOnLine = true;
        lastTokenWasControlWord = false;
        if (ch === '\\' && pos + 1 < end) {
          if (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@') {
            let csEnd = pos + 1;
            while (csEnd < end && (isAsciiLetter(rawLine[csEnd]) || rawLine[csEnd] === '@')) {
              csEnd++;
            }
            pos = csEnd;
          } else {
            pos += 2;
          }
        } else {
          pos += 1;
        }
        continue;
      }

      const verbEnd = skipInlineVerbatim(rawLine, pos, end);
      if (verbEnd !== null) {
        finalizePendingPageBreakWithoutOpt();
        state = 'idle';
        letTarget = null;
        letSawEq = false;
        pendingGlobal = false;
        letIsGlobal = false;
        expectArgIsDef = false;
        expectArgIsGlobal = false;
        expectArgDeclKind = 'other';
        numCtxStack.length = 0;
        pendingInclude = null;
        pendingInactiveArgs = null;
        pendingToksRhs = null;
        if (skipBracedArgState === 'awaitOpen') {
          skipBracedArgState = null;
        }
        if (
          skipMacroDefState !== null &&
          ((skipMacroDefState.kind === 'texDef' && skipMacroDefState.bodyDepth === 0) ||
            (skipMacroDefState.kind === 'latexCmd' && skipMacroDefState.stage === 'starOrName'))
        ) {
          skipMacroDefState = null;
        }
        pendingOptCmd = null;
        sawNonSpaceOnLine = true;
        lastTokenWasControlWord = false;
        syncVisMarks(pos);
        pos = verbEnd;
        continue;
      }

      if (skipBracedArgState !== null) {
        if (skipBracedArgState === 'awaitOpen') {
          if (ch === ' ' || ch === '\t' || ch === '\r') {
            pos += 1;
            continue;
          }
          if (ch === '{') {
            skipBracedArgState = { depth: 1 };
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            pos += 1;
            continue;
          }
          skipBracedArgState = null;
        } else {
          if (ch === ' ' || ch === '\t' || ch === '\r') {
            pos += 1;
            continue;
          }
          sawNonSpaceOnLine = true;
          if (ch === '\\' && pos + 1 < end) {
            if (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@') {
              let csEnd = pos + 1;
              while (csEnd < end && (isAsciiLetter(rawLine[csEnd]) || rawLine[csEnd] === '@')) {
                csEnd++;
              }
              lastTokenWasControlWord = true;
              pos = csEnd;
            } else {
              lastTokenWasControlWord = false;
              pos += 2;
            }
            continue;
          }
          lastTokenWasControlWord = false;
          if (ch === '{') {
            skipBracedArgState.depth += 1;
          } else if (ch === '}') {
            skipBracedArgState.depth -= 1;
            if (skipBracedArgState.depth === 0) {
              skipBracedArgState = null;
            }
          }
          pos += 1;
          continue;
        }
      }

      if (skipMacroDefState !== null) {
        if (skipMacroDefState.kind === 'texDef') {
          if (ch === ' ' || ch === '\t' || ch === '\r') {
            pos += 1;
            continue;
          }
          sawNonSpaceOnLine = true;
          if (ch === '\\' && pos + 1 < end) {
            if (skipMacroDefState.bodyDepth === 0 && !skipMacroDefState.sawTarget) {
              skipMacroDefState.sawTarget = true;
            }
            if (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@') {
              let csEnd = pos + 1;
              while (csEnd < end && (isAsciiLetter(rawLine[csEnd]) || rawLine[csEnd] === '@')) {
                csEnd++;
              }
              lastTokenWasControlWord = true;
              pos = csEnd;
            } else {
              lastTokenWasControlWord = false;
              pos += 2;
            }
            continue;
          }
          lastTokenWasControlWord = false;
          if (skipMacroDefState.bodyDepth === 0) {
            if (!skipMacroDefState.sawTarget) {
              skipMacroDefState.sawTarget = true;
              if (ch === '{') {
                skipMacroDefState.bodyDepth = 1;
              }
              pos += 1;
              continue;
            }
            if (ch === '{') {
              skipMacroDefState.bodyDepth = 1;
            }
            pos += 1;
            continue;
          }
          if (ch === '{') {
            skipMacroDefState.bodyDepth += 1;
          } else if (ch === '}') {
            skipMacroDefState.bodyDepth -= 1;
            if (skipMacroDefState.bodyDepth === 0) {
              skipMacroDefState = null;
            }
          }
          pos += 1;
          continue;
        }

        // skipMacroDefState.kind === 'latexCmd'
        if (
          ch === '\\' &&
          pos + 1 < end &&
          skipMacroDefState.stage !== 'optArgs' &&
          skipMacroDefState.stage !== 'starOrName'
        ) {
          sawNonSpaceOnLine = true;
          if (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@') {
            let csEnd = pos + 1;
            while (csEnd < end && (isAsciiLetter(rawLine[csEnd]) || rawLine[csEnd] === '@')) {
              csEnd++;
            }
            lastTokenWasControlWord = true;
            pos = csEnd;
          } else {
            lastTokenWasControlWord = false;
            pos += 2;
          }
          continue;
        }
        if (skipMacroDefState.stage === 'starOrName') {
          if (ch === ' ' || ch === '\t' || ch === '\r') {
            pos += 1;
            continue;
          }
          if (ch === '*') {
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            pos += 1;
            continue;
          }
          if (ch === '{') {
            skipMacroDefState.stage = 'nameBrace';
            skipMacroDefState.depth = 1;
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            pos += 1;
            continue;
          }
          if (ch === '\\') {
            sawNonSpaceOnLine = true;
            if (pos + 1 < end && (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@')) {
              let csEnd = pos + 1;
              while (csEnd < end && (isAsciiLetter(rawLine[csEnd]) || rawLine[csEnd] === '@')) {
                csEnd++;
              }
              lastTokenWasControlWord = true;
              pos = csEnd;
            } else {
              lastTokenWasControlWord = false;
              pos += pos + 1 < end ? 2 : 1;
            }
            skipMacroDefState.stage = 'optArgs';
            continue;
          }
          skipMacroDefState = null;
          syncVisMarks(pos);
        } else if (skipMacroDefState.stage === 'nameBrace') {
          if (ch === ' ' || ch === '\t' || ch === '\r') {
            pos += 1;
            continue;
          }
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = false;
          if (ch === '{') {
            skipMacroDefState.depth += 1;
          } else if (ch === '}') {
            skipMacroDefState.depth -= 1;
            if (skipMacroDefState.depth === 0) {
              skipMacroDefState.stage = 'optArgs';
            }
          }
          pos += 1;
          continue;
        } else if (skipMacroDefState.stage === 'optArgs') {
          if (skipMacroDefState.optBracketDepth > 0) {
            if (ch === '\\' && pos + 1 < end) {
              sawNonSpaceOnLine = true;
              if (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@') {
                let csEnd = pos + 1;
                while (csEnd < end && (isAsciiLetter(rawLine[csEnd]) || rawLine[csEnd] === '@')) {
                  csEnd++;
                }
                lastTokenWasControlWord = true;
                pos = csEnd;
              } else {
                lastTokenWasControlWord = false;
                pos += 2;
              }
              continue;
            }
            if (ch === ' ' || ch === '\t' || ch === '\r') {
              pos += 1;
              continue;
            }
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            if (ch === '{') {
              skipMacroDefState.optBraceDepth += 1;
            } else if (ch === '}' && skipMacroDefState.optBraceDepth > 0) {
              skipMacroDefState.optBraceDepth -= 1;
            } else if (ch === '[' && skipMacroDefState.optBraceDepth === 0) {
              skipMacroDefState.optBracketDepth += 1;
            } else if (ch === ']' && skipMacroDefState.optBraceDepth === 0) {
              skipMacroDefState.optBracketDepth -= 1;
            }
            pos += 1;
            continue;
          }
          if (ch === ' ' || ch === '\t' || ch === '\r') {
            pos += 1;
            continue;
          }
          if (ch === '[') {
            skipMacroDefState.optBracketDepth = 1;
            skipMacroDefState.optBraceDepth = 0;
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            pos += 1;
            continue;
          }
          if (ch === '{') {
            skipMacroDefState.stage = 'body';
            skipMacroDefState.depth = 1;
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            pos += 1;
            continue;
          }
          skipMacroDefState = null;
          syncVisMarks(pos);
        } else {
          if (ch === ' ' || ch === '\t' || ch === '\r') {
            pos += 1;
            continue;
          }
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = false;
          if (ch === '{') {
            skipMacroDefState.depth += 1;
          } else if (ch === '}') {
            skipMacroDefState.depth -= 1;
            if (skipMacroDefState.depth === 0) {
              skipMacroDefState = null;
            }
          }
          pos += 1;
          continue;
        }
      }

      if (pendingOptCmd !== null) {
        if (pendingOptCmd.stage === 'awaitOpt' || pendingOptCmd.stage === 'awaitBrace') {
          if (ch === ' ' || ch === '\t' || ch === '\r') {
            pos += 1;
            continue;
          }
          if (pendingOptCmd.stage === 'awaitOpt' && ch === '[') {
            pendingOptCmd.stage = 'inOpt';
            pendingOptCmd.depth = 1;
            pendingOptCmd.buf = [];
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            pos += 1;
            continue;
          }
          if (
            (pendingOptCmd.cmd === 'usepackage' ||
              pendingOptCmd.cmd === 'RequirePackage' ||
              pendingOptCmd.cmd === 'PassOptionsToClass' ||
              pendingOptCmd.cmd === 'PassOptionsToPackage') &&
            ch === '{'
          ) {
            pendingOptCmd.stage = 'inBrace';
            pendingOptCmd.depth = 1;
            pendingOptCmd.buf = [];
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            pos += 1;
            continue;
          }
          pendingOptCmd = null;
        } else if (pendingOptCmd.stage === 'inOpt') {
          if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
            sawNonSpaceOnLine = true;
          }
          lastTokenWasControlWord = false;
          if (ch === '[') {
            pendingOptCmd.depth += 1;
            pendingOptCmd.buf.push(ch);
          } else if (ch === ']') {
            pendingOptCmd.depth -= 1;
            if (pendingOptCmd.depth === 0) {
              const optStr = pendingOptCmd.buf.join('');
              if (
                (pendingOptCmd.cmd === 'documentclass' || pendingOptCmd.cmd === 'LoadClass') &&
                /\btwocolumn\b/.test(optStr)
              ) {
                layoutState.docLayout = 'twocol';
                recordLayoutChange(lineNum, pos);
              }
              if (/\bfleqn\b/.test(optStr)) {
                setFleqn(true, true, lineNum, pos);
              }
              if (
                pendingOptCmd.cmd === 'usepackage' ||
                pendingOptCmd.cmd === 'RequirePackage'
              ) {
                pendingOptCmd.stage = 'awaitBrace';
                pendingOptCmd.buf = [];
              } else {
                pendingOptCmd = null;
              }
            } else {
              pendingOptCmd.buf.push(ch);
            }
          } else {
            pendingOptCmd.buf.push(ch);
          }
          pos += 1;
          continue;
        } else {
          if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
            sawNonSpaceOnLine = true;
          }
          lastTokenWasControlWord = false;
          if (ch === '\\' && pos + 1 < end) {
            pendingOptCmd.buf.push(rawLine.slice(pos, pos + 2));
            pos += 2;
            continue;
          }
          if (ch === '{') {
            pendingOptCmd.depth += 1;
            pendingOptCmd.buf.push(ch);
          } else if (ch === '}') {
            pendingOptCmd.depth -= 1;
            if (pendingOptCmd.depth === 0) {
              const bodyStr = pendingOptCmd.buf.join('');
              if (
                pendingOptCmd.cmd === 'PassOptionsToClass' ||
                pendingOptCmd.cmd === 'PassOptionsToPackage'
              ) {
                if (/\bfleqn\b/.test(bodyStr)) {
                  setFleqn(true, true, lineNum, pos);
                }
              } else {
                const pkgs = bodyStr
                  .split(',')
                  .map((s) => s.trim().replace(/^"+|"+$/g, '').replace(/\.sty$/i, ''));
                if (pkgs.includes('fleqn')) {
                  setFleqn(true, true, lineNum, pos);
                }
              }
              pendingOptCmd = null;
            } else {
              pendingOptCmd.buf.push(ch);
            }
          } else {
            pendingOptCmd.buf.push(ch);
          }
          pos += 1;
          continue;
        }
      }

      if (pendingPageBreakOpt !== null) {
        if (pendingPageBreakOpt.stage === 'awaitOpt') {
          if (ch === ' ' || ch === '\t' || ch === '\r') {
            pos += 1;
            continue;
          }
          if (ch === '[') {
            pendingPageBreakOpt.stage = 'inOpt';
            pendingPageBreakOpt.braceDepth = 0;
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            flushVisMarks(pos);
            recordMetaSpan(meta?.inactiveByLine, lineNum, pos, pos + 1);
            pos += 1;
            continue;
          }
          finalizePendingPageBreakWithoutOpt();
        } else {
          if (ch === '\\' && pos + 1 < end) {
            pendingPageBreakOpt.buf.push(rawLine.slice(pos, pos + 2));
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            pos += 2;
            continue;
          }
          if (ch === '{') {
            pendingPageBreakOpt.braceDepth += 1;
          } else if (ch === '}' && pendingPageBreakOpt.braceDepth > 0) {
            pendingPageBreakOpt.braceDepth -= 1;
          } else if (ch === ']' && pendingPageBreakOpt.braceDepth === 0) {
            const penaltyKind = parseLiteralPagebreakPenalty(pendingPageBreakOpt.buf.join(''));
            if (pendingPageBreakOpt.inRange && penaltyKind !== 'weak') {
              meta!.breaks.push({
                line: pendingPageBreakOpt.cmdLine,
                col: pendingPageBreakOpt.cmdCol,
                endLine: lineNum,
                endCol: pos + 1,
                kind: 'columnOrPage',
                certain: penaltyKind === 'forced' ? pendingPageBreakOpt.certain : false,
                layoutMode: pendingPageBreakOpt.layoutMode,
              });
            }
            pendingPageBreakOpt = null;
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            pos += 1;
            continue;
          }
          if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
            sawNonSpaceOnLine = true;
          }
          lastTokenWasControlWord = false;
          pendingPageBreakOpt.buf.push(ch);
          pos += 1;
          continue;
        }
      }

      if (pendingInclude !== null) {
        const d = pendingInclude.inDelim;
        if (d !== null) {
          if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
          }
          if (ch === '\\' && pos + 1 < end) {
            if (d.capture) {
              pendingInclude.currentArgChars.push(rawLine.slice(pos, pos + 2));
            } else if (d.captureOpt) {
              pendingInclude.optionalArgChars.push(rawLine.slice(pos, pos + 2));
            }
            pos += 2;
            continue;
          }
          if (ch === d.open) {
            d.depth += 1;
            if (d.capture) {
              pendingInclude.currentArgChars.push(ch);
            } else if (d.captureOpt) {
              pendingInclude.optionalArgChars.push(ch);
            }
            pos += 1;
            continue;
          }
          if (ch === d.close) {
            d.depth -= 1;
            if (d.depth === 0) {
              if (d.capture) {
                pendingInclude.capturedArgs.push(
                  pendingInclude.currentArgChars.join('').trim(),
                );
                pendingInclude.currentArgChars = [];
                pendingInclude.remainingRequired -= 1;
              } else if (d.captureOpt) {
                pendingInclude.capturedOptionalArgs.push(
                  pendingInclude.optionalArgChars.join('').trim(),
                );
                pendingInclude.optionalArgChars = [];
              }
              pendingInclude.inDelim = null;
              pos += 1;
              if (pendingInclude.remainingRequired <= 0) {
                const {
                  cmd: incCmd,
                  cmdLine: incCmdLine,
                  cmdCol: incCmdCol,
                  capturedArgs,
                  capturedOptionalArgs,
                } = pendingInclude;
                pendingInclude = null;
                if (incCmd === 'documentclass' || incCmd === 'LoadClass') {
                  const optStr = capturedOptionalArgs.join(',');
                  if (/\btwocolumn\b/.test(optStr)) {
                    layoutState.docLayout = 'twocol';
                    recordLayoutChange(lineNum, pos);
                  }
                  if (/\bfleqn\b/.test(optStr)) {
                    setFleqn(true, true, lineNum, pos);
                  }
                } else if (incCmd === 'usepackage' || incCmd === 'RequirePackage') {
                  const optStr = capturedOptionalArgs.join(',');
                  const pkgs = (capturedArgs[0] ?? '')
                    .split(',')
                    .map((s) => s.trim().replace(/^"+|"+$/g, '').replace(/\.sty$/i, ''));
                  if (/\bfleqn\b/.test(optStr) || pkgs.includes('fleqn')) {
                    setFleqn(true, true, lineNum, pos);
                  }
                }
                const site: ResolvedIncludeSite = {
                  line: incCmdLine,
                  col: incCmdCol,
                  endLine: lineNum,
                  endCol: pos,
                  certain: !inUnknownBranch(),
                  layoutMode: currentLayoutMode(),
                };
                if (onIncludeResolved && onIncludeResolved(incCmd, capturedArgs, site)) {
                  return;
                }
                recordLayoutChange(lineNum, pos);
                recordCenteringChange(lineNum, pos);
                recordFleqnChange(lineNum, pos);
              }
              continue;
            }
            if (d.capture) {
              pendingInclude.currentArgChars.push(ch);
            } else if (d.captureOpt) {
              pendingInclude.optionalArgChars.push(ch);
            }
            pos += 1;
            continue;
          }
          if (d.capture) {
            pendingInclude.currentArgChars.push(ch);
          } else if (d.captureOpt) {
            pendingInclude.optionalArgChars.push(ch);
          }
          pos += 1;
          continue;
        }

        if (ch === ' ' || ch === '\t' || ch === '\r') {
          pos += 1;
          continue;
        }
        sawNonSpaceOnLine = true;
        lastTokenWasControlWord = false;
        if (pendingInclude.allowStar && ch === '*' && pendingInclude.capturedArgs.length === 0) {
          pendingInclude.allowStar = false;
          pos += 1;
          continue;
        }
        if (pendingInclude.allowOptional && ch === '[') {
          pendingInclude.allowStar = false;
          pendingInclude.optionalArgChars = [];
          pendingInclude.inDelim = {
            open: '[',
            close: ']',
            depth: 1,
            capture: false,
            captureOpt: true,
          };
          pos += 1;
          continue;
        }
        if (ch === '{') {
          pendingInclude.allowStar = false;
          pendingInclude.allowOptional = false;
          pendingInclude.currentArgChars = [];
          pendingInclude.inDelim = { open: '{', close: '}', depth: 1, capture: true };
          pos += 1;
          continue;
        }
        if (
          pendingInclude.allowUnbracedToken &&
          ch !== '\\' &&
          ch !== '[' &&
          ch !== ']' &&
          ch !== '}'
        ) {
          let tokEnd = pos;
          while (tokEnd < end && !/[ \t\r{}\\]/.test(rawLine[tokEnd])) {
            tokEnd++;
          }
          pendingInclude.capturedArgs.push(rawLine.slice(pos, tokEnd).trim());
          pendingInclude.remainingRequired -= 1;
          pos = tokEnd;
          if (pendingInclude.remainingRequired <= 0) {
            const {
              cmd: incCmd,
              cmdLine: incCmdLine,
              cmdCol: incCmdCol,
              capturedArgs,
            } = pendingInclude;
            pendingInclude = null;
            if (incCmdLine === lineNum) {
              recordMetaSpan(meta?.inactiveByLine, lineNum, incCmdCol, pos);
            }
            const site: ResolvedIncludeSite = {
              line: incCmdLine,
              col: incCmdCol,
              endLine: lineNum,
              endCol: pos,
              certain: !inUnknownBranch(),
              layoutMode: currentLayoutMode(),
            };
            if (onIncludeResolved && onIncludeResolved(incCmd, capturedArgs, site)) {
              return;
            }
            recordLayoutChange(lineNum, pos);
            recordCenteringChange(lineNum, pos);
            recordFleqnChange(lineNum, pos);
          }
          continue;
        }
        pendingInclude = null;
        if (ch !== '\\' && ch !== '{' && ch !== '}') {
          pos += 1;
        }
        continue;
      }

      if (state === 'idle' && pendingToksRhs !== null && handlePendingToksRhs()) {
        continue;
      }

      if (state === 'idle' && pendingInactiveArgs !== null) {
        const d = pendingInactiveArgs.inDelim;
        if (d !== null) {
          if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
          }
          if (ch === '\\' && pos + 1 < end) {
            pos += 2;
            continue;
          }
          if (ch === d.open) {
            d.depth += 1;
          } else if (ch === d.close) {
            d.depth -= 1;
            if (d.depth === 0) {
              const closedOpen = d.open;
              pendingInactiveArgs.inDelim = null;
              if (closedOpen === '{' && pendingInactiveArgs.remainingArgs > 0) {
                pendingInactiveArgs.remainingArgs -= 1;
              }
              if (pendingInactiveArgs.remainingArgs === 0 && !pendingInactiveArgs.optAfter) {
                pendingInactiveArgs = null;
              }
            }
          }
          pos += 1;
          continue;
        }
        if (ch === ' ' || ch === '\t' || ch === '\r') {
          pos += 1;
          continue;
        }
        if (pendingInactiveArgs.awaitCloseBrace) {
          if (ch === '}') {
            if (!isSkipping()) {
              popGroup('brace', lineNum, pos);
            }
            pendingInactiveArgs.awaitCloseBrace = false;
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            if (pendingInactiveArgs.remainingArgs === 0 && !pendingInactiveArgs.optAfter) {
              pendingInactiveArgs = null;
            }
            pos += 1;
            continue;
          }
          pendingInactiveArgs = null;
          syncVisMarks(pos);
        } else if (pendingInactiveArgs.remainingArgs > 0) {
          if (ch === '{') {
            pendingInactiveArgs.inDelim = { open: '{', close: '}', depth: 1 };
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            pos += 1;
            continue;
          }
          if (ch === '\\') {
            let csEnd = pos + 1;
            let isWord = false;
            if (pos + 1 < end && (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@')) {
              isWord = true;
              while (csEnd < end && (isAsciiLetter(rawLine[csEnd]) || rawLine[csEnd] === '@')) {
                csEnd += 1;
              }
            } else if (pos + 1 < end) {
              csEnd = pos + 2;
            }
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = isWord;
            pendingInactiveArgs.remainingArgs -= 1;
            if (pendingInactiveArgs.remainingArgs === 0 && !pendingInactiveArgs.optAfter) {
              pendingInactiveArgs = null;
            }
            pos = csEnd;
            continue;
          }
          pendingInactiveArgs = null;
          syncVisMarks(pos);
        } else if (pendingInactiveArgs.optAfter) {
          if (ch === '[') {
            pendingInactiveArgs.optAfter = false;
            flushVisMarks(pos);
            recordMetaSpan(meta?.inactiveByLine, lineNum, pos, pos + 1);
            pendingInactiveArgs.inDelim = { open: '[', close: ']', depth: 1 };
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
            pos += 1;
            continue;
          }
          pendingInactiveArgs = null;
          syncVisMarks(pos);
        } else {
          pendingInactiveArgs = null;
          syncVisMarks(pos);
        }
      }

      if (state === 'expectNewif') {
        if (ch === ' ' || ch === '\t' || ch === '\r') {
          pos += 1;
          continue;
        }
        if (
          ch === '\\' &&
          pos + 1 < end &&
          (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@')
        ) {
          let csEnd = pos + 1;
          while (csEnd < end && (isAsciiLetter(rawLine[csEnd]) || rawLine[csEnd] === '@')) {
            csEnd++;
          }
          const csName = rawLine.slice(pos + 1, csEnd);
          if (!isSkipping() && /^if[a-zA-Z@]+$/.test(csName)) {
            assignConditional(csName, inUnknownBranch() ? 'unknown' : 'false', false);
            const stem = csName.slice(2);
            assignSetter(`${stem}true`, { flag: csName, value: 'true' }, false);
            assignSetter(`${stem}false`, { flag: csName, value: 'false' }, false);
          }
          state = 'idle';
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = true;
          pos = csEnd;
          continue;
        }
        state = 'idle';
        if (ch !== '\\' && ch !== '{' && ch !== '}') {
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = false;
          pos += 1;
        }
        continue;
      }

      if (state === 'expectLetTarget') {
        if (ch === ' ' || ch === '\t' || ch === '\r') {
          pos += 1;
          continue;
        }
        if (
          ch === '\\' &&
          pos + 1 < end &&
          (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@')
        ) {
          let csEnd = pos + 1;
          while (csEnd < end && (isAsciiLetter(rawLine[csEnd]) || rawLine[csEnd] === '@')) {
            csEnd++;
          }
          letTarget = rawLine.slice(pos + 1, csEnd);
          letSawEq = false;
          state = 'expectLetRhs';
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = true;
          pos = csEnd;
          continue;
        }
        state = 'idle';
        letTarget = null;
        letIsGlobal = false;
        if (ch !== '\\' && ch !== '{' && ch !== '}') {
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = false;
          pos += 1;
        }
        continue;
      }

      if (state === 'expectLetRhs') {
        if (ch === ' ' || ch === '\t' || ch === '\r') {
          pos += 1;
          continue;
        }
        if (!letSawEq && ch === '=') {
          letSawEq = true;
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = false;
          pos += 1;
          continue;
        }
        if (
          ch === '\\' &&
          pos + 1 < end &&
          (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@')
        ) {
          let rhsEnd = pos + 1;
          while (rhsEnd < end && (isAsciiLetter(rawLine[rhsEnd]) || rawLine[rhsEnd] === '@')) {
            rhsEnd++;
          }
          const rhsName = rawLine.slice(pos + 1, rhsEnd);
          if (!isSkipping() && letTarget) {
            const rhsVal = resolveKnownTexConditional(rhsName, knownConditionals);
            const rhsSetter = newifSetters.get(rhsName);
            assignConditional(
              letTarget,
              rhsVal !== null ? (inUnknownBranch() ? 'unknown' : rhsVal) : undefined,
              letIsGlobal,
            );
            assignSetter(letTarget, rhsSetter, letIsGlobal);
            const rhsKind = resolveTexRegisterKind(
              rhsName,
              out,
              declaredGlues,
              registerOverrides,
            );
            if (rhsKind !== null && rhsKind !== 'other') {
              assignLengthDecl(
                letTarget,
                rhsKind,
                letIsGlobal,
                !meta || lineNum <= meta.lengthMaxLine,
              );
            } else if (
              out.has(letTarget) ||
              declaredGlues.has(letTarget) ||
              registerOverrides.has(letTarget) ||
              isTexBuiltinRegister(letTarget)
            ) {
              assignLengthDecl(letTarget, 'other', letIsGlobal, false);
            }
          }
          state = 'idle';
          letTarget = null;
          letSawEq = false;
          letIsGlobal = false;
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = true;
          pos = rhsEnd;
          continue;
        }
        if (
          ch === '\\' &&
          pos + 1 < end &&
          !isAsciiLetter(rawLine[pos + 1]) &&
          rawLine[pos + 1] !== '@'
        ) {
          if (!isSkipping() && letTarget) {
            assignConditional(letTarget, undefined, letIsGlobal);
            assignSetter(letTarget, undefined, letIsGlobal);
            if (
              out.has(letTarget) ||
              declaredGlues.has(letTarget) ||
              registerOverrides.has(letTarget) ||
              isTexBuiltinRegister(letTarget)
            ) {
              assignLengthDecl(letTarget, 'other', letIsGlobal, false);
            }
          }
          state = 'idle';
          letTarget = null;
          letSawEq = false;
          letIsGlobal = false;
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = false;
          pos += 2;
          continue;
        }
        if (!isSkipping() && letTarget) {
          assignConditional(letTarget, undefined, letIsGlobal);
          assignSetter(letTarget, undefined, letIsGlobal);
          if (
            out.has(letTarget) ||
            declaredGlues.has(letTarget) ||
            registerOverrides.has(letTarget) ||
            isTexBuiltinRegister(letTarget)
          ) {
            assignLengthDecl(letTarget, 'other', letIsGlobal, false);
          }
        }
        state = 'idle';
        letTarget = null;
        letSawEq = false;
        letIsGlobal = false;
        sawNonSpaceOnLine = true;
        lastTokenWasControlWord = false;
        pos += 1;
        continue;
      }

      if (state === 'expectArg' || state === 'inBrace') {
        if (ch === ' ' || ch === '\t' || ch === '\r') {
          pos += 1;
          continue;
        }
        if (state === 'expectArg' && ch === '{') {
          if (!isSkipping()) {
            groupStack.push({ kind: 'brace', condUndo: new Map(), setterUndo: new Map() });
          }
          if (pendingInactiveArgs !== null) {
            pendingInactiveArgs.awaitCloseBrace = true;
          }
          state = 'inBrace';
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = false;
          pos += 1;
          continue;
        }
        if (
          ch === '\\' &&
          pos + 1 < end &&
          (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@')
        ) {
          let cmdEnd = pos + 1;
          while (cmdEnd < end && (isAsciiLetter(rawLine[cmdEnd]) || rawLine[cmdEnd] === '@')) {
            cmdEnd++;
          }
          const macroName = rawLine.slice(pos + 1, cmdEnd);
          if (macroName && !isSkipping()) {
            assignLengthDecl(
              macroName,
              expectArgDeclKind,
              expectArgIsGlobal,
              !meta || lineNum <= meta.lengthMaxLine,
            );
            if (macroName === 'mathindent') {
              setFleqn(true, true, lineNum, pos);
            }
          }
          expectArgDeclKind = 'other';
          expectArgIsGlobal = false;
          state = 'idle';
          if (expectArgIsDef) {
            expectArgIsDef = false;
            pendingInactiveArgs = null;
            if (!isSkipping()) {
              numCtxStack.length = 0;
              pushNumCtx(makeTexNumCtx('expectNum', 1, 'none', true, true, true));
            }
          } else if (
            pendingInactiveArgs !== null &&
            !pendingInactiveArgs.awaitCloseBrace &&
            pendingInactiveArgs.remainingArgs === 0 &&
            !pendingInactiveArgs.optAfter
          ) {
            pendingInactiveArgs = null;
          }
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = true;
          pos = cmdEnd;
          continue;
        }
        state = 'idle';
        expectArgIsDef = false;
        expectArgIsGlobal = false;
        expectArgDeclKind = 'other';
        pendingInactiveArgs = null;
        if (ch !== '\\' && ch !== '{' && ch !== '}') {
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = false;
          pos += 1;
        }
        continue;
      }

      if (ch !== '\\') {
        let consumed = false;
        while (!isSkipping() && numCtxStack.length > 0) {
          const top = numCtxStack[numCtxStack.length - 1];
          if (top.phase === 'awaitGlueSpec') {
            const glueHit = matchGlueKeywordWithValidRhs(
              rawLine,
              pos,
              end,
              top.glueStage === 'plusOrMinus',
              out,
              declaredGlues,
              registerOverrides,
            );
            if (glueHit !== null) {
              pos = glueHit.nextPos;
              top.phase = 'expectNum';
              top.remainingOperands = 1;
              top.allowDimenUnit = true;
              top.hadDimenFactor = false;
              top.glueStage = glueHit.kw === 'plus' ? 'minusOnly' : 'done';
              pendingGlobal = false;
              sawNonSpaceOnLine = true;
              lastTokenWasControlWord = false;
              consumed = true;
              break;
            }
            if (
              rawLine.slice(pos, end).trim().length === 0 &&
              idx + 1 < limit &&
              matchGlueKeywordWithValidRhs(
                lines[idx + 1],
                0,
                findUnescapedCommentStart(lines[idx + 1]),
                top.glueStage === 'plusOrMinus',
                out,
                declaredGlues,
                registerOverrides,
              ) !== null
            ) {
              pos += 1;
              consumed = true;
              break;
            }
            numCtxStack.pop();
            continue;
          }
          if (top.phase === 'expectDefTarget' || top.phase === 'expectInternal') {
            if (ch === ' ' || ch === '\t' || ch === '\r') {
              pos += 1;
              consumed = true;
              break;
            }
            numCtxStack.length = 0;
            break;
          }
          if (top.phase === 'inBacktick') {
            pos += 1;
            if (top.allowDimenUnit && top.remainingOperands === 1) {
              const dimRes = tryConsumeDimenTailOrFactor(false);
              if (dimRes === 'factorConsumed' || dimRes === 'factorAtBackslash') {
                top.phase = 'expectNum';
                top.hadDimenFactor = true;
                consumed = true;
                break;
              }
            }
            finishNumOperand();
            consumed = true;
            break;
          }
          if (top.phase === 'inOptByB') {
            if (ch === 'y' || ch === 'Y') {
              top.phase = 'expectNum';
              top.sepKind = 'none';
              pendingGlobal = false;
              pos += 1;
              consumed = true;
              break;
            }
            numCtxStack.length = 0;
            break;
          }
          if (top.phase === 'inDecimal' || top.phase === 'inOctal' || top.phase === 'inHex') {
            const isDigitOk =
              top.phase === 'inDecimal'
                ? ch >= '0' && ch <= '9'
                : top.phase === 'inOctal'
                  ? ch >= '0' && ch <= '7'
                  : (ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'F');
            if (isDigitOk) {
              pos += 1;
              consumed = true;
              break;
            }
            if (top.allowDimenUnit && top.remainingOperands === 1) {
              const dimRes = tryConsumeDimenTailOrFactor(top.phase === 'inDecimal');
              if (dimRes === 'unit') {
                finishNumOperand();
                consumed = true;
                break;
              }
              if (dimRes === 'factorConsumed') {
                top.phase = 'expectNum';
                top.hadDimenFactor = true;
                consumed = true;
                break;
              }
              if (dimRes === 'factorAtBackslash') {
                top.phase = 'expectNum';
                top.hadDimenFactor = true;
                break;
              }
            }
            finishNumOperand();
            continue;
          }
          if (top.phase === 'expectSep') {
            if (ch === ' ' || ch === '\t' || ch === '\r') {
              pos += 1;
              consumed = true;
              break;
            }
            if (top.sepKind === 'optEq') {
              if (ch === '=') {
                top.phase = 'expectNum';
                top.sepKind = 'none';
                pendingGlobal = false;
                pos += 1;
                consumed = true;
                break;
              }
              if (
                ch === '+' ||
                ch === '-' ||
                ch === '`' ||
                ch === "'" ||
                ch === '"' ||
                (ch >= '0' && ch <= '9')
              ) {
                top.phase = 'expectNum';
                top.sepKind = 'none';
                continue;
              }
              numCtxStack.length = 0;
              break;
            }
            if (top.sepKind === 'optBy') {
              if (ch === 'b' || ch === 'B') {
                top.phase = 'inOptByB';
                pendingGlobal = false;
                pos += 1;
                consumed = true;
                break;
              }
              if (
                ch === '+' ||
                ch === '-' ||
                ch === '`' ||
                ch === "'" ||
                ch === '"' ||
                (ch >= '0' && ch <= '9')
              ) {
                top.phase = 'expectNum';
                top.sepKind = 'none';
                continue;
              }
              numCtxStack.length = 0;
              break;
            }
            if (top.sepKind === 'rel') {
              if (ch === '<' || ch === '=' || ch === '>') {
                top.phase = 'expectNum';
                top.sepKind = 'none';
                pendingGlobal = false;
                pos += 1;
                consumed = true;
                break;
              }
              numCtxStack.length = 0;
              break;
            }
            numCtxStack.length = 0;
            break;
          }
          if (top.phase === 'expectNum') {
            if (ch === ' ' || ch === '\t' || ch === '\r') {
              pos += 1;
              consumed = true;
              break;
            }
            if (top.allowOptEqBeforeFirst && ch === '=') {
              top.allowOptEqBeforeFirst = false;
              pendingGlobal = false;
              pos += 1;
              consumed = true;
              break;
            }
            if (ch === '+' || ch === '-') {
              top.allowOptEqBeforeFirst = false;
              pendingGlobal = false;
              pos += 1;
              consumed = true;
              break;
            }
            if (ch === '`') {
              top.allowOptEqBeforeFirst = false;
              pendingGlobal = false;
              if (pos + 2 < end && rawLine[pos + 1] === '\\') {
                pos += 3;
              } else if (pos + 1 < end) {
                pos += 2;
              } else if (endedWithComment) {
                top.phase = 'inBacktick';
                pos += 1;
                consumed = true;
                break;
              } else {
                pos += 1;
              }
              if (top.allowDimenUnit && top.remainingOperands === 1) {
                const dimRes = tryConsumeDimenTailOrFactor(false);
                if (dimRes === 'factorConsumed' || dimRes === 'factorAtBackslash') {
                  top.phase = 'expectNum';
                  top.hadDimenFactor = true;
                  consumed = true;
                  break;
                }
              }
              finishNumOperand();
              consumed = true;
              break;
            }
            if (
              top.allowDimenUnit &&
              (ch === '.' || ch === ',') &&
              pos + 1 < end &&
              rawLine[pos + 1] >= '0' &&
              rawLine[pos + 1] <= '9'
            ) {
              let dPos = pos + 1;
              while (dPos < end && rawLine[dPos] >= '0' && rawLine[dPos] <= '9') {
                dPos += 1;
              }
              const dimenInfo = matchTexDimenTailInfo(
                rawLine,
                dPos,
                end,
                false,
                out,
                Boolean(top.glueStage && top.glueStage !== 'done'),
                declaredGlues,
                registerOverrides,
              );
              if (dimenInfo !== null) {
                if (dimenInfo.sawMinus) {
                  top.glueStage = 'done';
                } else if (dimenInfo.sawPlus && top.glueStage === 'plusOrMinus') {
                  top.glueStage = 'minusOnly';
                }
                top.allowOptEqBeforeFirst = false;
                pendingGlobal = false;
                pos = dimenInfo.endPos;
                finishNumOperand();
                consumed = true;
                break;
              }
            }
            if (ch >= '0' && ch <= '9') {
              top.allowOptEqBeforeFirst = false;
              top.phase = 'inDecimal';
              pendingGlobal = false;
              pos += 1;
              consumed = true;
              break;
            }
            if (ch === "'") {
              top.allowOptEqBeforeFirst = false;
              top.phase = 'inOctal';
              pendingGlobal = false;
              pos += 1;
              consumed = true;
              break;
            }
            if (ch === '"') {
              top.allowOptEqBeforeFirst = false;
              top.phase = 'inHex';
              pendingGlobal = false;
              pos += 1;
              consumed = true;
              break;
            }
            numCtxStack.length = 0;
            break;
          }
          // inNumexpr
          if (top.numexprSub === 'backtick') {
            top.numexprSub = 'idle';
            pos += 1;
            const dimRes = top.allowDimenUnit ? tryConsumeDimenTailOrFactor(false) : 'none';
            top.numexprExpectOperand = dimRes === 'factorConsumed' || dimRes === 'factorAtBackslash';
            consumed = true;
            break;
          }
          if (
            top.numexprSub === 'decimal' ||
            top.numexprSub === 'octal' ||
            top.numexprSub === 'hex'
          ) {
            const isExprDigitOk =
              top.numexprSub === 'decimal'
                ? ch >= '0' && ch <= '9'
                : top.numexprSub === 'octal'
                  ? ch >= '0' && ch <= '7'
                  : (ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'F');
            if (isExprDigitOk) {
              pos += 1;
              consumed = true;
              break;
            }
            if (top.allowDimenUnit) {
              const dimRes = tryConsumeDimenTailOrFactor(top.numexprSub === 'decimal');
              if (dimRes === 'unit') {
                top.numexprSub = 'idle';
                top.numexprExpectOperand = false;
                consumed = true;
                break;
              }
              if (dimRes === 'factorConsumed') {
                top.numexprSub = 'idle';
                top.numexprExpectOperand = true;
                consumed = true;
                break;
              }
              if (dimRes === 'factorAtBackslash') {
                top.numexprSub = 'idle';
                top.numexprExpectOperand = true;
                break;
              }
            }
            top.numexprSub = 'idle';
            top.numexprExpectOperand = false;
          }
          if (ch === ' ' || ch === '\t' || ch === '\r') {
            pos += 1;
            consumed = true;
            break;
          }
          if (ch === '+' || ch === '-') {
            top.numexprExpectOperand = true;
            pendingGlobal = false;
            pos += 1;
            consumed = true;
            break;
          }
          if ((ch === '*' || ch === '/') && !top.numexprExpectOperand) {
            top.numexprExpectOperand = true;
            pendingGlobal = false;
            pos += 1;
            consumed = true;
            break;
          }
          if (ch === '(' && top.numexprExpectOperand) {
            pendingGlobal = false;
            pos += 1;
            consumed = true;
            break;
          }
          if (ch === ')' && !top.numexprExpectOperand) {
            pendingGlobal = false;
            pos += 1;
            consumed = true;
            break;
          }
          if (top.allowGlueKeywords && !top.numexprExpectOperand) {
            const kwMatch = /^(?:plus|minus)(?![a-zA-Z@])/i.exec(rawLine.slice(pos, end));
            if (kwMatch) {
              let la = pos + kwMatch[0].length;
              while (
                la < end &&
                (rawLine[la] === ' ' || rawLine[la] === '\t' || rawLine[la] === '\r')
              ) {
                la += 1;
              }
              while (la < end && (rawLine[la] === '+' || rawLine[la] === '-')) {
                la += 1;
                while (
                  la < end &&
                  (rawLine[la] === ' ' || rawLine[la] === '\t' || rawLine[la] === '\r')
                ) {
                  la += 1;
                }
              }
              let validGlueRhs = la === end;
              if (!validGlueRhs) {
                const lc = rawLine[la];
                if (
                  (lc >= '0' && lc <= '9') ||
                  lc === '.' ||
                  lc === ',' ||
                  lc === "'" ||
                  lc === '"' ||
                  lc === '`' ||
                  lc === '('
                ) {
                  validGlueRhs = true;
                } else if (
                  lc === '\\' &&
                  la + 1 < end &&
                  (isAsciiLetter(rawLine[la + 1]) || rawLine[la + 1] === '@')
                ) {
                  let cEnd = la + 1;
                  while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
                    cEnd += 1;
                  }
                  const rhsCmd = rawLine.slice(la + 1, cEnd);
                  const rhsKind = resolveTexRegisterKind(rhsCmd, out, declaredGlues, registerOverrides);
                  if (
                    isTexDimenOrGlueKind(rhsKind) ||
                    (!registerOverrides.has(rhsCmd) &&
                      (TEX_DIMEN_UNIT_CMDS.has(rhsCmd) ||
                        (TEX_SPECIAL_DIMEN_CMDS.has(rhsCmd) &&
                          matchSpecialInternalDimenRhs(
                            rawLine,
                            rhsCmd,
                            cEnd,
                            end,
                            out,
                            declaredGlues,
                            registerOverrides,
                          ) !== null) ||
                        TEX_EXPR_CMDS.has(rhsCmd) ||
                        TEX_THE_READ_CMDS.has(rhsCmd)))
                  ) {
                    validGlueRhs = true;
                  }
                }
              }
              if (validGlueRhs) {
                pos += kwMatch[0].length;
                top.numexprExpectOperand = true;
                pendingGlobal = false;
                consumed = true;
                break;
              }
            }
          }
          if (top.numexprExpectOperand) {
            if (
              top.allowDimenUnit &&
              (ch === '.' || ch === ',') &&
              pos + 1 < end &&
              rawLine[pos + 1] >= '0' &&
              rawLine[pos + 1] <= '9'
            ) {
              let dPos = pos + 1;
              while (dPos < end && rawLine[dPos] >= '0' && rawLine[dPos] <= '9') {
                dPos += 1;
              }
              const dimenEnd = matchTexDimenTail(
                rawLine,
                dPos,
                end,
                false,
                out,
                Boolean(top.allowGlueKeywords),
                declaredGlues,
                registerOverrides,
              );
              if (dimenEnd !== null) {
                pendingGlobal = false;
                top.numexprExpectOperand = false;
                pos = dimenEnd;
                consumed = true;
                break;
              }
              let mPos = dPos;
              while (
                mPos < end &&
                (rawLine[mPos] === ' ' || rawLine[mPos] === '\t' || rawLine[mPos] === '\r')
              ) {
                mPos += 1;
              }
              if (
                mPos + 1 < end &&
                rawLine[mPos] === '\\' &&
                (isAsciiLetter(rawLine[mPos + 1]) || rawLine[mPos + 1] === '@')
              ) {
                let cEnd = mPos + 1;
                while (cEnd < end && (isAsciiLetter(rawLine[cEnd]) || rawLine[cEnd] === '@')) {
                  cEnd += 1;
                }
                const rhsCmd = rawLine.slice(mPos + 1, cEnd);
                const rhsKind = resolveTexRegisterKind(rhsCmd, out, declaredGlues, registerOverrides);
                if (
                  isTexDimenOrGlueKind(rhsKind) ||
                  (!registerOverrides.has(rhsCmd) &&
                    (TEX_DIMEN_UNIT_CMDS.has(rhsCmd) || TEX_SPECIAL_DIMEN_CMDS.has(rhsCmd)))
                ) {
                  pendingGlobal = false;
                  pos = dPos;
                  consumed = true;
                  break;
                }
              }
            }
            if (ch === '`') {
              pendingGlobal = false;
              if (pos + 2 < end && rawLine[pos + 1] === '\\') {
                pos += 3;
              } else if (pos + 1 < end) {
                pos += 2;
              } else if (endedWithComment) {
                top.numexprSub = 'backtick';
                pos += 1;
                consumed = true;
                break;
              } else {
                pos += 1;
              }
              const dimRes = top.allowDimenUnit ? tryConsumeDimenTailOrFactor(false) : 'none';
              top.numexprExpectOperand = dimRes === 'factorConsumed' || dimRes === 'factorAtBackslash';
              consumed = true;
              break;
            }
            if (ch >= '0' && ch <= '9') {
              top.numexprSub = 'decimal';
              pendingGlobal = false;
              pos += 1;
              consumed = true;
              break;
            }
            if (ch === "'") {
              top.numexprSub = 'octal';
              pendingGlobal = false;
              pos += 1;
              consumed = true;
              break;
            }
            if (ch === '"') {
              top.numexprSub = 'hex';
              pendingGlobal = false;
              pos += 1;
              consumed = true;
              break;
            }
          }
          if (!top.numexprExpectOperand) {
            if (
              ch === '\\' &&
              rawLine.startsWith('\\relax', pos) &&
              (pos + 6 >= end || !(isAsciiLetter(rawLine[pos + 6]) || rawLine[pos + 6] === '@'))
            ) {
              break;
            }
            numCtxStack.pop();
            finishNumOperand();
            continue;
          }
          numCtxStack.length = 0;
          break;
        }
        if (consumed) {
          if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
            sawNonSpaceOnLine = true;
            lastTokenWasControlWord = false;
          }
          continue;
        }
        syncVisMarks(pos);
        if (pendingToksRhs !== null && handlePendingToksRhs()) {
          continue;
        }
        if (ch === '{') {
          pendingGlobal = false;
          if (!isSkipping()) {
            groupStack.push({ kind: 'brace', condUndo: new Map(), setterUndo: new Map() });
          }
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = false;
          pos += 1;
          continue;
        }
        if (ch === '}') {
          pendingGlobal = false;
          if (!isSkipping()) {
            popGroup('brace', lineNum, pos);
          }
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = false;
          pos += 1;
          continue;
        }
        if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
          pendingGlobal = false;
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = false;
        }
        pos += 1;
        continue;
      }
      if (pos + 1 >= end) {
        if (!isSkipping()) {
          flushActiveDigits();
          pendingGlobal = false;
          numCtxStack.length = 0;
        }
        sawNonSpaceOnLine = true;
        lastTokenWasControlWord = false;
        pos += 1;
        continue;
      }
      if (!isSkipping()) {
        const btCtx = topNumCtx();
        if (
          btCtx !== null &&
          (btCtx.phase === 'inBacktick' ||
            (btCtx.phase === 'inNumexpr' && btCtx.numexprSub === 'backtick'))
        ) {
          let csEnd = pos + 2;
          let isWord = false;
          if (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@') {
            isWord = true;
            while (csEnd < end && (isAsciiLetter(rawLine[csEnd]) || rawLine[csEnd] === '@')) {
              csEnd++;
            }
          }
          if (btCtx.phase === 'inBacktick') {
            finishNumOperand();
          } else {
            btCtx.numexprSub = 'idle';
            btCtx.numexprExpectOperand = false;
          }
          pendingGlobal = false;
          sawNonSpaceOnLine = true;
          lastTokenWasControlWord = isWord;
          pos = csEnd;
          continue;
        }
      }
      if (!isAsciiLetter(rawLine[pos + 1]) && rawLine[pos + 1] !== '@') {
        if (!isSkipping()) {
          flushActiveDigits();
          pendingGlobal = false;
          const topBefore = topNumCtx();
          if (topBefore?.phase === 'expectDefTarget') {
            numCtxStack[numCtxStack.length - 1] = makeTexNumCtx(
              'expectNum',
              1,
              'none',
              true,
              true,
              Boolean(topBefore.isNonRendering),
            );
          } else {
            numCtxStack.length = 0;
          }
        }
        sawNonSpaceOnLine = true;
        lastTokenWasControlWord = false;
        pos += 2;
        continue;
      }
      let cmdEnd = pos + 1;
      while (cmdEnd < end && (isAsciiLetter(rawLine[cmdEnd]) || rawLine[cmdEnd] === '@')) {
        cmdEnd++;
      }
      const cmd = rawLine.slice(pos + 1, cmdEnd);
      sawNonSpaceOnLine = true;
      lastTokenWasControlWord = true;
      const skipControlWordSpaces = (idxAfterCmd: number): number => {
        let p = idxAfterCmd;
        while (p < end && (rawLine[p] === ' ' || rawLine[p] === '\t' || rawLine[p] === '\r')) {
          p += 1;
        }
        return p;
      };
      if (cmd === 'iffalse') {
        const nextPos = skipControlWordSpaces(cmdEnd);
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, nextPos);
        state = 'idle';
        letTarget = null;
        letSawEq = false;
        pendingGlobal = false;
        letIsGlobal = false;
        expectArgIsDef = false;
        expectArgIsGlobal = false;
        expectArgDeclKind = 'other';
        pendingInclude = null;
        condStack.push({ val: 'false', savedNumStack: null });
        pos = nextPos;
        continue;
      }
      if (cmd === 'iftrue') {
        const nextPos = skipControlWordSpaces(cmdEnd);
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, nextPos);
        state = 'idle';
        letTarget = null;
        letSawEq = false;
        pendingGlobal = false;
        letIsGlobal = false;
        expectArgIsDef = false;
        expectArgIsGlobal = false;
        expectArgDeclKind = 'other';
        pendingInclude = null;
        condStack.push({ val: 'true', savedNumStack: null });
        pos = nextPos;
        continue;
      }
      const knownCondVal = TEX_PRIMITIVE_CONDITIONALS.has(cmd)
        ? 'unknown'
        : (knownConditionals.get(cmd) ?? null);
      if (knownCondVal !== null) {
        pendingGlobal = false;
        letIsGlobal = false;
        const saved = !isSkipping() ? cloneNumCtxStack() : null;
        const litEval =
          !isSkipping() && (cmd === 'ifnum' || cmd === 'ifabsnum' || cmd === 'ifodd')
            ? tryEvalLiteralTexNumCond(rawLine, cmdEnd, end, cmd, endedWithComment)
            : null;
        const nextPos = litEval !== null ? litEval.nextPos : skipControlWordSpaces(cmdEnd);
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, nextPos);
        if (litEval !== null) {
          state = 'idle';
          letTarget = null;
          letSawEq = false;
          expectArgIsDef = false;
          expectArgIsGlobal = false;
          expectArgDeclKind = 'other';
          pendingInclude = null;
          condStack.push({ val: litEval.val, savedNumStack: saved });
          lastTokenWasControlWord = false;
          pos = nextPos;
          continue;
        }
        if (knownCondVal === 'false' || knownCondVal === 'true') {
          state = 'idle';
          letTarget = null;
          letSawEq = false;
          expectArgIsDef = false;
          expectArgIsGlobal = false;
          expectArgDeclKind = 'other';
          pendingInclude = null;
        }
        condStack.push(
          knownCondVal === 'unknown' && !isSkipping()
            ? {
                val: knownCondVal,
                savedNumStack: saved,
                entryLayout: layoutState.docLayout,
                isIfCase: cmd === 'ifcase',
              }
            : { val: knownCondVal, savedNumStack: saved },
        );
        if (!isSkipping() && (cmd === 'ifnum' || cmd === 'ifabsnum')) {
          pushNumCtx(makeTexNumCtx('expectNum', 2, 'rel', false, false, true));
        } else if (!isSkipping() && (cmd === 'ifcase' || cmd === 'ifodd')) {
          pushNumCtx(makeTexNumCtx('expectNum', 1, 'none', false, false, true));
        }
        pos = nextPos;
        continue;
      }
      if (cmd === 'or' && condStack.length > 0 && condStack[condStack.length - 1].isIfCase) {
        const nextPos = skipControlWordSpaces(cmdEnd);
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, nextPos);
        state = 'idle';
        letTarget = null;
        letSawEq = false;
        pendingGlobal = false;
        letIsGlobal = false;
        expectArgIsDef = false;
        expectArgIsGlobal = false;
        expectArgDeclKind = 'other';
        pendingInclude = null;
        const topCond = condStack[condStack.length - 1];
        const outerSkipping = condStack.slice(0, -1).some((c) => c.val === 'false');
        if (!outerSkipping && topCond.val === 'unknown') {
          topCond.joinedBranchLayout =
            topCond.joinedBranchLayout === undefined
              ? layoutState.docLayout
              : joinLayoutModes(topCond.joinedBranchLayout, layoutState.docLayout);
          if (topCond.entryLayout !== undefined) {
            layoutState.docLayout = topCond.entryLayout;
            recordLayoutChange(lineNum, pos);
          }
          if (topCond.savedNumStack !== null) {
            numCtxStack.length = 0;
            for (const frame of topCond.savedNumStack) {
              numCtxStack.push({ ...frame });
            }
          }
        }
        pos = nextPos;
        continue;
      }
      if (cmd === 'else') {
        const nextPos = skipControlWordSpaces(cmdEnd);
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, nextPos);
        state = 'idle';
        letTarget = null;
        letSawEq = false;
        pendingGlobal = false;
        letIsGlobal = false;
        expectArgIsDef = false;
        expectArgIsGlobal = false;
        expectArgDeclKind = 'other';
        pendingInclude = null;
        if (condStack.length > 0) {
          const topCond = condStack[condStack.length - 1];
          const outerSkipping = condStack.slice(0, -1).some((c) => c.val === 'false');
          if (topCond.val === 'false') topCond.val = 'true';
          else if (topCond.val === 'true') topCond.val = 'false';
          else if (!outerSkipping && topCond.val === 'unknown') {
            topCond.joinedBranchLayout =
              topCond.joinedBranchLayout === undefined
                ? layoutState.docLayout
                : joinLayoutModes(topCond.joinedBranchLayout, layoutState.docLayout);
            topCond.sawElse = true;
            if (topCond.entryLayout !== undefined) {
              layoutState.docLayout = topCond.entryLayout;
              recordLayoutChange(lineNum, pos);
            }
            if (topCond.savedNumStack !== null) {
              numCtxStack.length = 0;
              for (const frame of topCond.savedNumStack) {
                numCtxStack.push({ ...frame });
              }
            }
          }
        }
        pos = nextPos;
        continue;
      }
      if (cmd === 'fi') {
        const nextPos = skipControlWordSpaces(cmdEnd);
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, nextPos);
        state = 'idle';
        letTarget = null;
        letSawEq = false;
        pendingGlobal = false;
        letIsGlobal = false;
        expectArgIsDef = false;
        expectArgIsGlobal = false;
        expectArgDeclKind = 'other';
        pendingInclude = null;
        if (condStack.length > 0) {
          const popped = condStack.pop()!;
          if (popped.val === 'unknown' && !isSkipping()) {
            let merged =
              popped.joinedBranchLayout === undefined
                ? layoutState.docLayout
                : joinLayoutModes(popped.joinedBranchLayout, layoutState.docLayout);
            if (!popped.sawElse && popped.entryLayout !== undefined) {
              merged = joinLayoutModes(merged, popped.entryLayout);
            }
            layoutState.docLayout = merged;
            recordLayoutChange(lineNum, pos);
          }
        }
        pos = nextPos;
        continue;
      }

      if (isSkipping()) {
        pos = cmdEnd;
        continue;
      }

      const flushKind = resolveTexRegisterKind(cmd, out, declaredGlues, registerOverrides);
      flushActiveDigits(
        isTexDimenOrGlueKind(flushKind) ||
          (!registerOverrides.has(cmd) &&
            (TEX_DIMEN_UNIT_CMDS.has(cmd) ||
              TEX_SPECIAL_DIMEN_CMDS.has(cmd) ||
              TEX_DIMEN_EXPR_CMDS.has(cmd) ||
              TEX_THE_READ_CMDS.has(cmd))),
      );

      if (cmd === 'relax' && topNumCtx()?.phase === 'inNumexpr') {
        const poppedExpr = numCtxStack.pop()!;
        if (poppedExpr.isNonRendering) {
          flushVisMarks(pos);
          recordMetaSpan(meta?.inactiveByLine, lineNum, pos, cmdEnd);
        }
        finishNumOperand();
        syncVisMarks(cmdEnd);
        pendingGlobal = false;
        pos = cmdEnd;
        continue;
      }
      popFinishedNumexprs();
      syncVisMarks(pos);
      const topCtx = topNumCtx();
      if (topCtx?.phase === 'expectDefTarget') {
        const defKind = topCtx.defTargetKind ?? 'count';
        if (
          defKind === 'glue' ||
          defKind === 'count' ||
          out.has(cmd) ||
          declaredGlues.has(cmd) ||
          registerOverrides.has(cmd) ||
          isTexBuiltinRegister(cmd)
        ) {
          assignLengthDecl(
            cmd,
            defKind,
            Boolean(topCtx.isGlobalDef),
            !meta || lineNum <= meta.lengthMaxLine,
          );
        }
        numCtxStack[numCtxStack.length - 1] = makeTexNumCtx(
          'expectNum',
          1,
          'none',
          true,
          true,
          Boolean(topCtx.isNonRendering),
        );
        pendingGlobal = false;
        pos = cmdEnd;
        continue;
      }
      const expectsNumVal =
        topCtx !== null &&
        (topCtx.phase === 'expectNum' ||
          (topCtx.phase === 'expectSep' &&
            (topCtx.sepKind === 'optEq' || topCtx.sepKind === 'optBy')) ||
          topCtx.phase === 'expectInternal' ||
          (topCtx.phase === 'inNumexpr' && topCtx.numexprExpectOperand));
      const prepareParentForNestedOperand = (): void => {
        if (
          topCtx !== null &&
          topCtx.phase === 'expectSep' &&
          (topCtx.sepKind === 'optEq' || topCtx.sepKind === 'optBy')
        ) {
          topCtx.phase = 'expectNum';
          topCtx.sepKind = 'none';
        }
      };

      if (!registerOverrides.has(cmd) && TEX_CHARCODE_DEF_CMDS.has(cmd)) {
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, cmdEnd);
        const defIsGlobal = pendingGlobal;
        pendingGlobal = false;
        numCtxStack.length = 0;
        const defKind: TexRegisterKind =
          cmd === 'muskipdef' ? 'glue' : cmd === 'toksdef' ? 'other' : 'count';
        pushNumCtx(
          makeTexNumCtx(
            'expectDefTarget',
            1,
            'none',
            true,
            true,
            true,
            false,
            false,
            false,
            'done',
            false,
            defKind,
            defIsGlobal,
          ),
        );
        pos = cmdEnd;
        continue;
      }
      if (TEX_ARITH_PREFIX_CMDS.has(cmd)) {
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, cmdEnd);
        pendingGlobal = false;
        numCtxStack.length = 0;
        pushNumCtx(
          makeTexNumCtx(
            'expectInternal',
            2,
            'optBy',
            false,
            true,
            true,
            true,
            false,
            false,
            'done',
            cmd === 'advance',
          ),
        );
        pos = cmdEnd;
        continue;
      }
      if (TEX_EXPR_CMDS.has(cmd)) {
        pendingGlobal = false;
        if (expectsNumVal) {
          if (
            topCtx &&
            topCtx.phase !== 'expectInternal' &&
            topCtx.glueStage === 'plusOrMinus' &&
            !topCtx.hadDimenFactor &&
            TEX_GLUE_EXPR_CMDS.has(cmd)
          ) {
            topCtx.glueStage = 'done';
          }
          prepareParentForNestedOperand();
        } else {
          numCtxStack.length = 0;
        }
        pushNumCtx(
          makeTexNumCtx(
            'inNumexpr',
            1,
            'none',
            false,
            true,
            Boolean(topCtx?.isNonRendering),
            TEX_DIMEN_EXPR_CMDS.has(cmd),
            false,
            TEX_GLUE_EXPR_CMDS.has(cmd),
          ),
        );
        pos = cmdEnd;
        continue;
      }
      if (TEX_THE_READ_CMDS.has(cmd)) {
        pendingGlobal = false;
        if (expectsNumVal) {
          prepareParentForNestedOperand();
        } else {
          numCtxStack.length = 0;
        }
        pushNumCtx(
          makeTexNumCtx(
            'expectInternal',
            1,
            'none',
            false,
            true,
            Boolean(topCtx?.isNonRendering),
          ),
        );
        pos = cmdEnd;
        continue;
      }
      const multiArity = !registerOverrides.has(cmd)
        ? (TEX_MULTI_OPERAND_CODE_ARITY[cmd] ?? (TEX_TWO_OPERAND_CODE_CMDS.has(cmd) ? 2 : 0))
        : 0;
      if (multiArity > 0) {
        pendingGlobal = false;
        if (expectsNumVal) {
          if (topCtx?.phase === 'expectInternal' && topCtx.isAdvancePrefix) {
            if (cmd === 'skip' || cmd === 'muskip') {
              topCtx.glueStage = 'plusOrMinus';
              topCtx.allowDimenUnit = true;
            } else if (TEX_DIMEN_UNIT_CMDS.has(cmd)) {
              topCtx.glueStage = 'done';
              topCtx.allowDimenUnit = true;
            } else {
              topCtx.glueStage = 'done';
              topCtx.allowDimenUnit = false;
            }
            topCtx.isAdvancePrefix = false;
          } else if (
            topCtx &&
            topCtx.phase !== 'expectInternal' &&
            topCtx.glueStage === 'plusOrMinus' &&
            !topCtx.hadDimenFactor &&
            (cmd === 'skip' || cmd === 'muskip')
          ) {
            topCtx.glueStage = 'done';
          }
          prepareParentForNestedOperand();
          pushNumCtx(
            makeTexNumCtx(
              'expectNum',
              1,
              'none',
              false,
              true,
              Boolean(topCtx?.isNonRendering),
              false,
            ),
          );
        } else {
          flushVisMarks(pos);
          recordMetaSpan(meta?.inactiveByLine, lineNum, pos, cmdEnd);
          numCtxStack.length = 0;
          if (cmd === 'toks') {
            pushNumCtx(makeTexNumCtx('expectNum', 1, 'none', false, false, true, false, true));
          } else {
            pushNumCtx(
              makeTexNumCtx(
                'expectNum',
                multiArity,
                'optEq',
                false,
                false,
                true,
                TEX_DIMEN_UNIT_CMDS.has(cmd),
                false,
                false,
                cmd === 'skip' || cmd === 'muskip' ? 'plusOrMinus' : 'done',
              ),
            );
          }
        }
        pos = cmdEnd;
        continue;
      }
      if (TEX_ONE_OPERAND_NUM_CMDS.has(cmd) || TEX_THREE_OPERAND_NUM_CMDS.has(cmd)) {
        const arity = TEX_THREE_OPERAND_NUM_CMDS.has(cmd) ? 3 : 1;
        pendingGlobal = false;
        if (expectsNumVal) {
          prepareParentForNestedOperand();
          pushNumCtx(
            makeTexNumCtx(
              'expectNum',
              arity,
              'none',
              false,
              true,
              Boolean(topCtx?.isNonRendering),
            ),
          );
        } else {
          numCtxStack.length = 0;
          const isPenaltyAssign = cmd === 'penalty';
          if (isPenaltyAssign) {
            flushVisMarks(pos);
            recordMetaSpan(meta?.inactiveByLine, lineNum, pos, cmdEnd);
          }
          pushNumCtx(
            makeTexNumCtx('expectNum', arity, 'none', isPenaltyAssign, false, isPenaltyAssign),
          );
        }
        pos = cmdEnd;
        continue;
      }
      if (TEX_NON_EXEC_NEXT_TOKEN_CMDS.has(cmd)) {
        pendingGlobal = false;
        numCtxStack.length = 0;
        skipNextTokenAsLiteral = true;
        pos = skipControlWordSpaces(cmdEnd);
        continue;
      }
      if (TEX_NON_EXEC_BRACED_CMDS.has(cmd)) {
        pendingGlobal = false;
        numCtxStack.length = 0;
        skipBracedArgState = 'awaitOpen';
        pos = cmdEnd;
        continue;
      }
      if (TEX_DEF_CMDS.has(cmd)) {
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, cmdEnd);
        pendingGlobal = false;
        numCtxStack.length = 0;
        skipMacroDefState = { kind: 'texDef', sawTarget: false, bodyDepth: 0 };
        pos = cmdEnd;
        continue;
      }
      if (LATEX_NEWCMD_CMDS.has(cmd)) {
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, cmdEnd);
        pendingGlobal = false;
        numCtxStack.length = 0;
        skipMacroDefState = {
          kind: 'latexCmd',
          stage: 'starOrName',
          depth: 0,
          optBracketDepth: 0,
          optBraceDepth: 0,
        };
        pos = cmdEnd;
        continue;
      }
      const isMetaBreakCmd =
        meta !== undefined &&
        (cmd === 'documentclass' ||
          cmd === 'twocolumn' ||
          cmd === 'onecolumn' ||
          cmd === 'centering' ||
          cmd === 'raggedright' ||
          cmd === 'raggedleft' ||
          cmd === 'clearpage' ||
          cmd === 'cleardoublepage' ||
          cmd === 'newpage' ||
          cmd === 'eject' ||
          cmd === 'supereject' ||
          cmd === 'pagebreak');
      const isTrackedDirective =
        cmd === 'global' ||
        cmd === 'begingroup' ||
        cmd === 'endgroup' ||
        cmd === 'bgroup' ||
        cmd === 'egroup' ||
        newifSetters.has(cmd) ||
        cmd === 'newif' ||
        cmd === 'let' ||
        cmd === 'begin' ||
        cmd === 'end' ||
        cmd === 'documentclass' ||
        cmd === 'usepackage' ||
        cmd === 'RequirePackage' ||
        cmd === 'RequirePackageWithOptions' ||
        cmd === 'LoadClass' ||
        cmd === 'LoadClassWithOptions' ||
        cmd === 'PassOptionsToClass' ||
        cmd === 'PassOptionsToPackage' ||
        cmd === 'fleqntrue' ||
        cmd === '@fleqntrue' ||
        cmd === 'fleqnfalse' ||
        cmd === '@fleqnfalse' ||
        LENGTH_DECL_CMDS.has(cmd) ||
        (meta !== undefined &&
          Object.prototype.hasOwnProperty.call(LATEX_NON_RENDERING_ARG_SPECS, cmd)) ||
        isMetaBreakCmd ||
        Boolean(onIncludeResolved && makePendingIncludeState(cmd, 0, 0) !== null);
      if (!isTrackedDirective && expectsNumVal) {
        if (!registerOverrides.has(cmd) && TEX_SPECIAL_DIMEN_CMDS.has(cmd)) {
          const spec = matchSpecialInternalDimenRhs(
            rawLine,
            cmd,
            cmdEnd,
            end,
            out,
            declaredGlues,
            registerOverrides,
          );
          if (spec !== null) {
            if (topCtx?.phase === 'expectInternal' && topCtx.isAdvancePrefix) {
              topCtx.glueStage = 'done';
              topCtx.allowDimenUnit = true;
              topCtx.isAdvancePrefix = false;
            } else if (
              topCtx &&
              topCtx.phase !== 'expectInternal' &&
              topCtx.glueStage === 'plusOrMinus' &&
              !topCtx.hadDimenFactor &&
              spec.completeGlue
            ) {
              topCtx.glueStage = 'done';
            }
            prepareParentForNestedOperand();
            finishNumOperand();
            pendingGlobal = false;
            pos = spec.endPos;
            continue;
          }
        }
        const cmdKind = resolveTexRegisterKind(cmd, out, declaredGlues, registerOverrides);
        if (topCtx?.phase === 'expectInternal' && topCtx.isAdvancePrefix) {
          if (cmdKind === 'glue') {
            topCtx.glueStage = 'plusOrMinus';
            topCtx.allowDimenUnit = true;
          } else if (cmdKind === 'dimen' || cmdKind === 'readonlyDimen') {
            topCtx.glueStage = 'done';
            topCtx.allowDimenUnit = true;
          } else {
            topCtx.glueStage = 'done';
            topCtx.allowDimenUnit = false;
          }
          topCtx.isAdvancePrefix = false;
        } else if (
          topCtx &&
          topCtx.phase !== 'expectInternal' &&
          topCtx.glueStage === 'plusOrMinus' &&
          !topCtx.hadDimenFactor &&
          isTexGlueKind(cmdKind)
        ) {
          topCtx.glueStage = 'done';
        }
        prepareParentForNestedOperand();
        finishNumOperand();
        pendingGlobal = false;
        pos = cmdEnd;
        continue;
      }
      numCtxStack.length = 0;

      if (cmd === 'global') {
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, cmdEnd);
        pendingGlobal = true;
        pos = cmdEnd;
        continue;
      }
      if (cmd === 'begingroup') {
        pendingGlobal = false;
        groupStack.push({ kind: 'begingroup', condUndo: new Map(), setterUndo: new Map() });
        pos = cmdEnd;
        continue;
      }
      if (cmd === 'endgroup') {
        pendingGlobal = false;
        popGroup('begingroup', lineNum, pos);
        pos = cmdEnd;
        continue;
      }
      if (cmd === 'bgroup') {
        pendingGlobal = false;
        groupStack.push({ kind: 'brace', condUndo: new Map(), setterUndo: new Map() });
        pos = cmdEnd;
        continue;
      }
      if (cmd === 'egroup') {
        pendingGlobal = false;
        popGroup('brace', lineNum, pos);
        pos = cmdEnd;
        continue;
      }

      const setter = newifSetters.get(cmd);
      if (setter) {
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, cmdEnd);
        const isGlobal = pendingGlobal;
        pendingGlobal = false;
        assignConditional(setter.flag, inUnknownBranch() ? 'unknown' : setter.value, isGlobal);
        pos = cmdEnd;
        continue;
      }

      if (cmd === 'newif') {
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, cmdEnd);
        pendingGlobal = false;
        state = 'expectNewif';
        pos = cmdEnd;
        continue;
      }
      if (cmd === 'let') {
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, cmdEnd);
        letIsGlobal = pendingGlobal;
        pendingGlobal = false;
        state = 'expectLetTarget';
        letTarget = null;
        letSawEq = false;
        pos = cmdEnd;
        continue;
      }

      if (cmd === 'begin') {
        pendingGlobal = false;
        const parsed = readBracedEnvName(rawLine, cmdEnd, end);
        if (parsed) {
          if (VERBATIM_ENVS.has(parsed.envName)) {
            activeVerbatimEnv = parsed.envName;
            lastTokenWasControlWord = false;
            pos = parsed.nextPos;
            const endNeedle = `\\end{${activeVerbatimEnv}}`;
            const closeIdx = rawLine.indexOf(endNeedle, pos);
            if (closeIdx === -1) {
              break;
            }
            activeVerbatimEnv = null;
            pos = closeIdx + endNeedle.length;
            continue;
          }
          const isMulticol = parsed.envName === 'multicols' || parsed.envName === 'multicols*';
          const isUncertainMulticol = isMulticol && inUnknownBranch();
          if (isUncertainMulticol) {
            uncertainMulticolDepth += 1;
          } else if (isMulticol) {
            multicolDepth += 1;
          }
          groupStack.push({
            kind: 'env',
            condUndo: new Map(),
            setterUndo: new Map(),
            centered: parsed.envName === 'center' ? true : undefined,
            isMulticol: isMulticol && !isUncertainMulticol,
            isUncertainMulticol,
            isFleqn: parsed.envName === 'fleqn' ? true : undefined,
          });
          recordCenteringChange(lineNum, pos);
          recordFleqnChange(lineNum, pos);
          recordLayoutChange(lineNum, pos);
          lastTokenWasControlWord = false;
          pos = parsed.nextPos;
          continue;
        }
      }
      if (cmd === 'end') {
        pendingGlobal = false;
        const parsed = readBracedEnvName(rawLine, cmdEnd, end);
        if (parsed) {
          popGroup('env', lineNum, pos);
          lastTokenWasControlWord = false;
          pos = parsed.nextPos;
          continue;
        }
      }

      if (cmd === 'fleqntrue' || cmd === '@fleqntrue') {
        const isGlobal = pendingGlobal;
        pendingGlobal = false;
        setFleqn(true, isGlobal, lineNum, pos);
        pos = cmdEnd;
        continue;
      }
      if (cmd === 'fleqnfalse' || cmd === '@fleqnfalse') {
        const isGlobal = pendingGlobal;
        pendingGlobal = false;
        setFleqn(false, isGlobal, lineNum, pos);
        pos = cmdEnd;
        continue;
      }
      if (
        (!onIncludeResolved &&
          (cmd === 'documentclass' || cmd === 'usepackage' || cmd === 'RequirePackage')) ||
        cmd === 'PassOptionsToClass' ||
        cmd === 'PassOptionsToPackage'
      ) {
        pendingGlobal = false;
        pendingOptCmd = {
          cmd,
          stage:
            cmd === 'PassOptionsToClass' || cmd === 'PassOptionsToPackage'
              ? 'awaitBrace'
              : 'awaitOpt',
          depth: 0,
          buf: [],
        };
        pos = cmdEnd;
        continue;
      }

      if (meta !== undefined) {
        const inMetaBreakRange = lineNum >= meta.breakMinLine && lineNum <= meta.breakMaxLine;
        const certainBreak = !inUnknownBranch();
        if (cmd === 'twocolumn') {
          pendingGlobal = false;
          layoutState.docLayout = 'twocol';
          recordLayoutChange(lineNum, pos);
          if (inMetaBreakRange) {
            meta.breaks.push({
              line: lineNum,
              col: pos,
              endLine: lineNum,
              endCol: cmdEnd,
              kind: 'page',
              certain: certainBreak,
              layoutMode: 'twocol',
            });
          }
          pos = cmdEnd;
          continue;
        }
        if (cmd === 'onecolumn') {
          pendingGlobal = false;
          layoutState.docLayout = 'onecol';
          recordLayoutChange(lineNum, pos);
          if (inMetaBreakRange) {
            meta.breaks.push({
              line: lineNum,
              col: pos,
              endLine: lineNum,
              endCol: cmdEnd,
              kind: 'page',
              certain: certainBreak,
              layoutMode: 'onecol',
            });
          }
          pos = cmdEnd;
          continue;
        }
        if (cmd === 'centering') {
          pendingGlobal = false;
          if (groupStack.length > 0) {
            groupStack[groupStack.length - 1].centered = true;
          } else {
            layoutState.rootCentered = true;
          }
          recordCenteringChange(lineNum, pos);
          pos = cmdEnd;
          continue;
        }
        if (cmd === 'raggedright' || cmd === 'raggedleft') {
          pendingGlobal = false;
          if (groupStack.length > 0) {
            groupStack[groupStack.length - 1].centered = false;
          } else {
            layoutState.rootCentered = false;
          }
          recordCenteringChange(lineNum, pos);
          pos = cmdEnd;
          continue;
        }
        if (cmd === 'clearpage' || cmd === 'cleardoublepage') {
          pendingGlobal = false;
          if (inMetaBreakRange) {
            meta.breaks.push({
              line: lineNum,
              col: pos,
              endLine: lineNum,
              endCol: cmdEnd,
              kind: 'page',
              certain: certainBreak,
              layoutMode: currentLayoutMode(),
            });
          }
          pos = cmdEnd;
          continue;
        }
        if (cmd === 'newpage' || cmd === 'eject' || cmd === 'supereject') {
          pendingGlobal = false;
          if (inMetaBreakRange) {
            meta.breaks.push({
              line: lineNum,
              col: pos,
              endLine: lineNum,
              endCol: cmdEnd,
              kind: 'columnOrPage',
              certain: certainBreak,
              layoutMode: currentLayoutMode(),
            });
          }
          pos = cmdEnd;
          continue;
        }
        if (cmd === 'pagebreak') {
          pendingGlobal = false;
          pendingPageBreakOpt = {
            stage: 'awaitOpt',
            cmdLine: lineNum,
            cmdCol: pos,
            cmdEndCol: cmdEnd,
            certain: certainBreak,
            inRange: inMetaBreakRange,
            layoutMode: currentLayoutMode(),
            braceDepth: 0,
            buf: [],
          };
          pos = cmdEnd;
          continue;
        }
      }

      if (
        meta !== undefined &&
        Object.prototype.hasOwnProperty.call(LATEX_NON_RENDERING_ARG_SPECS, cmd)
      ) {
        const spec = LATEX_NON_RENDERING_ARG_SPECS[cmd];
        flushVisMarks(pos);
        recordMetaSpan(meta.inactiveByLine, lineNum, pos, cmdEnd);
        pendingGlobal = false;
        pendingInactiveArgs = {
          awaitCloseBrace: false,
          remainingArgs: spec.required,
          optAfter: Boolean(spec.optAfter),
          inDelim: null,
        };
        pos = cmdEnd;
        continue;
      }

      if (meta !== undefined && !expectsNumVal && cmd === 'fontdimen' && !registerOverrides.has('fontdimen')) {
        const fontSpec = matchSpecialInternalDimenRhs(
          rawLine,
          cmd,
          cmdEnd,
          end,
          out,
          declaredGlues,
          registerOverrides,
        );
        if (fontSpec !== null) {
          const rhsInfo = matchDirectTexAssignRhsInfo(
            rawLine,
            fontSpec.endPos,
            end,
            true,
            out,
            false,
            declaredGlues,
            registerOverrides,
          );
          if (rhsInfo !== null) {
            flushVisMarks(pos);
            recordMetaSpan(meta.inactiveByLine, lineNum, pos, rhsInfo.endPos);
            pendingGlobal = false;
            pos = rhsInfo.endPos;
            continue;
          }
          if (hasDirectTexExprOrTheRhs(rawLine, fontSpec.endPos, end)) {
            flushVisMarks(pos);
            recordMetaSpan(meta.inactiveByLine, lineNum, pos, fontSpec.endPos);
            pendingGlobal = false;
            numCtxStack.length = 0;
            pushNumCtx(makeTexNumCtx('expectNum', 1, 'none', true, false, true, true, false, false, 'done'));
            pos = fontSpec.endPos;
            continue;
          }
        }
      }

      const lhsKind = resolveTexRegisterKind(cmd, out, declaredGlues, registerOverrides);
      if (meta !== undefined && !expectsNumVal && isTexAssignableKind(lhsKind)) {
        const isDimenParam = lhsKind !== 'count';
        const isGlueParam = lhsKind === 'glue';
        const rhsInfo = matchDirectTexAssignRhsInfo(
          rawLine,
          cmdEnd,
          end,
          isDimenParam,
          out,
          isGlueParam,
          declaredGlues,
          registerOverrides,
        );
        if (rhsInfo !== null) {
          if (cmd === 'mathindent') {
            setFleqn(true, true, lineNum, pos);
          }
          flushVisMarks(pos);
          recordMetaSpan(meta.inactiveByLine, lineNum, pos, rhsInfo.endPos);
          pendingGlobal = false;
          pos = rhsInfo.endPos;
          if (isGlueParam && !rhsInfo.completeGlue && !rhsInfo.sawMinus) {
            const nextGlueStage = rhsInfo.sawPlus ? 'minusOnly' : 'plusOrMinus';
            const nextGlueOnLine =
              matchGlueKeywordWithValidRhs(
                rawLine,
                pos,
                end,
                nextGlueStage === 'plusOrMinus',
                out,
                declaredGlues,
                registerOverrides,
              ) !== null ||
              (rawLine.slice(pos, end).trim().length === 0 &&
                idx + 1 < limit &&
                matchGlueKeywordWithValidRhs(
                  lines[idx + 1],
                  0,
                  findUnescapedCommentStart(lines[idx + 1]),
                  nextGlueStage === 'plusOrMinus',
                  out,
                  declaredGlues,
                  registerOverrides,
                ) !== null);
            if (nextGlueOnLine) {
              numCtxStack.length = 0;
              pushNumCtx(
                makeTexNumCtx(
                  'awaitGlueSpec',
                  0,
                  'none',
                  false,
                  false,
                  true,
                  true,
                  false,
                  false,
                  nextGlueStage,
                ),
              );
            }
          }
          continue;
        }
        if (hasDirectTexExprOrTheRhs(rawLine, cmdEnd, end)) {
          if (cmd === 'mathindent') {
            setFleqn(true, true, lineNum, pos);
          }
          flushVisMarks(pos);
          recordMetaSpan(meta.inactiveByLine, lineNum, pos, cmdEnd);
          pendingGlobal = false;
          numCtxStack.length = 0;
          pushNumCtx(
            makeTexNumCtx(
              'expectNum',
              1,
              'none',
              true,
              false,
              true,
              isDimenParam,
              false,
              false,
              isGlueParam ? 'plusOrMinus' : 'done',
            ),
          );
          pos = cmdEnd;
          continue;
        }
      } else if (cmd === 'mathindent' && !expectsNumVal) {
        setFleqn(true, true, lineNum, pos);
      }

      const declIsGlobalPrefix = pendingGlobal;
      pendingGlobal = false;
      if (LENGTH_DECL_CMDS.has(cmd)) {
        flushVisMarks(pos);
        recordMetaSpan(meta?.inactiveByLine, lineNum, pos, cmdEnd);
        state = 'expectArg';
        expectArgIsDef = cmd === 'dimendef' || cmd === 'skipdef';
        expectArgIsGlobal = !expectArgIsDef || declIsGlobalPrefix;
        expectArgDeclKind =
          cmd === 'newlength' || cmd === 'newskip' || cmd === 'newmuskip' || cmd === 'skipdef'
            ? 'glue'
            : cmd === 'newdimen' || cmd === 'dimendef'
              ? 'dimen'
              : 'touch';
        if (!expectArgIsDef) {
          pendingInactiveArgs = {
            awaitCloseBrace: false,
            remainingArgs: LENGTH_ASSIGN_VALUE_CMDS.has(cmd) ? 1 : 0,
            optAfter: false,
            inDelim: null,
          };
        }
      } else if (onIncludeResolved) {
        pendingInclude = makePendingIncludeState(cmd, lineNum, pos);
      }
      pos = cmdEnd;
    }
    flushVisMarks(end);
    if (activeVerbatimEnv !== null) {
      prevLineSuppressedNewline = false;
    } else if (!sawNonSpaceOnLine) {
      if (!endedWithComment) {
        prevLineSuppressedNewline = false;
        if (!isSkipping()) {
          flushActiveDigits(false, true);
        }
      }
    } else {
      const endedSuppressingNewline = endedWithComment || lastTokenWasControlWord;
      prevLineSuppressedNewline = endedSuppressingNewline;
      if (!endedWithComment && pendingPageBreakOpt !== null && pendingPageBreakOpt.stage === 'inOpt') {
        pendingPageBreakOpt.buf.push(' ');
      }
      if (!endedSuppressingNewline && !isSkipping()) {
        const curTop = topNumCtx();
        const nextLineHasValidGlue =
          curTop?.phase === 'awaitGlueSpec' &&
          idx + 1 < limit &&
          matchGlueKeywordWithValidRhs(
            lines[idx + 1],
            0,
            findUnescapedCommentStart(lines[idx + 1]),
            curTop.glueStage === 'plusOrMinus',
            out,
            declaredGlues,
            registerOverrides,
          ) !== null;
        flushActiveDigits(false, !nextLineHasValidGlue);
      }
    }
  }
  finalizePendingPageBreakWithoutOpt();
  if (meta) {
    meta.isTwoColumn =
      meta.displayStartLine !== undefined ? meta.twoColAtDisplayStartLine : isCurrentlyTwoCol();
    meta.isFleqn =
      meta.displayStartLine !== undefined ? meta.fleqnAtDisplayStartLine : isCurrentlyFleqn();
  }
}

export function extractDeclaredLengthMacros(
  linesOrText: string | ReadonlyArray<string>,
  maxLine?: number,
): Set<string> {
  const out = new Set<string>();
  const glueOut = new Set<string>();
  const fleqnState = { root: false };
  const registerOverrides = new Map<string, TexRegisterKind>();
  scanLengthDeclarationsCore(
    linesOrText,
    maxLine,
    out,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    glueOut,
    fleqnState,
    registerOverrides,
  );
  DECLARED_LENGTH_META.set(out, {
    allGlues: glueOut,
    externalLengths: new Set(out),
    externalGlues: new Set(glueOut),
    externalOverrides: new Map(registerOverrides),
    externalIsFleqn: fleqnState.root,
  });
  return out;
}

const TEX_INCLUDE_EXTS = ['', '.tex', '.ltx'];
const STY_INCLUDE_EXTS = ['.sty', ''];
const CLS_INCLUDE_EXTS = ['.cls', ''];

export interface ProjectDeclaredLengthInfo {
  declaredLengthMacros: Set<string>;
  declaredGlueMacros: Set<string>;
  isFleqn: boolean;
}

export function extractProjectDeclaredLengthInfo(
  files: ReadonlyArray<{ path: string; text: string }>,
  mainFile: string,
  targetFile: string,
  targetMaxLine?: number,
): ProjectDeclaredLengthInfo {
  const out = new Set<string>();
  const glueOut = new Set<string>();
  const externalLengths = new Set<string>();
  const externalGlues = new Set<string>();
  const externalOverrides = new Map<string, TexRegisterKind>();
  const externalConditionals = new Map<string, TexCondValue>();
  const externalSetters = new Map<string, { flag: string; value: 'true' | 'false' }>();
  const externalLoadedPackages = new Set<string>();
  const fleqnState = { root: false };
  const layoutState: { docLayout: TexColumnLayoutMode; rootCentered: boolean } = {
    docLayout: 'default',
    rootCentered: false,
  };
  let externalGroupStack: TexGroupUndoFrame[] = [];
  let externalRootFleqn = false;
  let externalDocLayout: TexColumnLayoutMode = 'default';
  let externalRootCentered = false;
  let externalIsFleqn = false;
  if (!files || files.length === 0) {
    return { declaredLengthMacros: out, declaredGlueMacros: glueOut, isFleqn: false };
  }

  const fileMap = new Map<string, string>();
  for (const file of files) {
    const norm = normalizeTexProjectPath(file.path);
    if (norm) {
      fileMap.set(norm, file.text);
    }
  }
  const normMain = normalizeTexProjectPath(mainFile);
  const normTarget = normalizeTexProjectPath(targetFile);
  const mainDir = dirnameTexPath(normMain);
  const activeFiles = new Set<string>();
  const loadedPackages = new Set<string>();
  const knownConditionals = new Map<string, TexCondValue>();
  const newifSetters = new Map<string, { flag: string; value: 'true' | 'false' }>();
  const registerOverrides = new Map<string, TexRegisterKind>();
  const groupStack: TexGroupUndoFrame[] = [];
  let reachedTarget = false;
  let totalScans = 0;

  const isCurrentProjectFleqn = (): boolean => {
    for (let i = groupStack.length - 1; i >= 0; i--) {
      if (groupStack[i].isFleqn !== undefined) return groupStack[i].isFleqn!;
    }
    return fleqnState.root;
  };
  const snapshotExternals = (): void => {
    externalLengths.clear();
    for (const x of out) externalLengths.add(x);
    externalGlues.clear();
    for (const g of glueOut) externalGlues.add(g);
    externalOverrides.clear();
    for (const [k, v] of registerOverrides) externalOverrides.set(k, v);
    externalConditionals.clear();
    for (const [k, v] of knownConditionals) externalConditionals.set(k, v);
    externalSetters.clear();
    for (const [k, v] of newifSetters) externalSetters.set(k, v);
    externalGroupStack = cloneTexGroupStack(groupStack);
    externalRootFleqn = fleqnState.root;
    externalDocLayout = layoutState.docLayout;
    externalRootCentered = layoutState.rootCentered;
    externalLoadedPackages.clear();
    for (const pkg of loadedPackages) externalLoadedPackages.add(pkg);
    externalIsFleqn = isCurrentProjectFleqn();
  };

  const scanFile = (normPath: string): void => {
    if (reachedTarget || !normPath || activeFiles.has(normPath) || totalScans >= 128) return;
    const text = fileMap.get(normPath);
    if (text === undefined) return;
    activeFiles.add(normPath);
    totalScans += 1;
    try {
      const isTarget = normPath === normTarget;
      if (isTarget) {
        snapshotExternals();
      }
      const curDir = dirnameTexPath(normPath);
      const limit = isTarget ? targetMaxLine : undefined;

      scanLengthDeclarationsCore(
        text,
        limit,
        out,
        (cmd, args, site) =>
          dispatchProjectInclude(
            cmd,
            args,
            curDir,
            fileMap,
            mainDir,
            knownConditionals,
            scanFile,
            () => reachedTarget,
            loadedPackages,
            site.certain,
          ),
        knownConditionals,
        newifSetters,
        groupStack,
        undefined,
        glueOut,
        fleqnState,
        registerOverrides,
        layoutState,
      );

      if (isTarget) {
        reachedTarget = true;
      }
    } finally {
      activeFiles.delete(normPath);
    }
  };

  if (normMain && fileMap.has(normMain)) {
    scanFile(normMain);
  }
  if (!reachedTarget && normTarget && fileMap.has(normTarget)) {
    scanFile(normTarget);
  }
  const finalFleqn = isCurrentProjectFleqn();
  DECLARED_LENGTH_META.set(out, {
    allGlues: glueOut,
    externalLengths,
    externalGlues,
    externalOverrides,
    externalConditionals,
    externalSetters,
    externalIsFleqn,
    finalIsFleqn: finalFleqn,
    fromProject: true,
    externalGroupStack,
    externalRootFleqn,
    externalDocLayout,
    externalRootCentered,
    externalLoadedPackages,
    projectContext: { fileMap, mainDir, normTarget },
  });
  return { declaredLengthMacros: out, declaredGlueMacros: glueOut, isFleqn: finalFleqn };
}

export function extractProjectDeclaredLengthMacros(
  files: ReadonlyArray<{ path: string; text: string }>,
  mainFile: string,
  targetFile: string,
  targetMaxLine?: number,
): Set<string> {
  return extractProjectDeclaredLengthInfo(files, mainFile, targetFile, targetMaxLine)
    .declaredLengthMacros;
}

const TEX_ROW_SPACING_LENGTH_MACROS = new Set([
  'jot',
  'baselineskip',
  'normalbaselineskip',
  'lineskip',
  'normallineskip',
  'parskip',
  'bigskipamount',
  'medskipamount',
  'smallskipamount',
  'abovedisplayskip',
  'belowdisplayskip',
  'abovedisplayshortskip',
  'belowdisplayshortskip',
  'arraycolsep',
  'tabcolsep',
  'z@',
  'fill',
  'smallskip',
  'medskip',
  'bigskip',
  'fboxsep',
  'fboxrule',
  'parindent',
  'textwidth',
  'linewidth',
  'columnwidth',
  'hsize',
  'vsize',
  'quad',
  'qquad',
  'mathsurround',
  'doublerulesep',
  'displaywidth',
  'displayindent',
  'topsep',
  'partopsep',
  'itemsep',
  'parsep',
  'headsep',
  'footskip',
  'marginparsep',
]);

const ETEX_DIMEN_EXPR_RE = /^[+-]?\s*\\(?:dimexpr|glueexpr|muexpr)(?![a-zA-Z])/;
const REAL_UNIT_DIMEN_RE = /^(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|mu)$/i;

function isCompoundCalcDimen(s: string, extraLengthMacros?: ReadonlySet<string>): boolean {
  let k = 0;
  const n = s.length;
  let parenDepth = 0;
  let sawDimenAtom = false;

  while (k < n) {
    const ch = s[k];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      k += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      k += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) return false;
      parenDepth -= 1;
      k += 1;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
      k += 1;
      continue;
    }
    if (ch === '\\') {
      const realMatch = /^\\real\s*\{([^}]*)\}/.exec(s.slice(k));
      if (realMatch) {
        if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(realMatch[1].trim())) {
          return false;
        }
        k += realMatch[0].length;
        continue;
      }
      const macroMatch = /^\\([a-zA-Z@]+)/.exec(s.slice(k));
      if (!macroMatch) return false;
      const cmd = macroMatch[1];
      k += macroMatch[0].length;
      if (cmd === 'relax') {
        continue;
      }
      if (TEX_ROW_SPACING_LENGTH_MACROS.has(cmd) || extraLengthMacros?.has(cmd)) {
        sawDimenAtom = true;
        continue;
      }
      return false;
    }
    const numMatch = /^(?:\d+(?:\.\d*)?|\.\d+)/.exec(s.slice(k));
    if (numMatch) {
      k += numMatch[0].length;
      const unitMatch =
        /^\s*(?:true\s*)?(pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|mu|fil{1,3})(?![a-zA-Z])/i.exec(
          s.slice(k),
        );
      if (unitMatch) {
        if (REAL_UNIT_DIMEN_RE.test(unitMatch[1])) {
          sawDimenAtom = true;
        }
        k += unitMatch[0].length;
      } else if (k < n && isAsciiLetter(s[k])) {
        return false;
      }
      continue;
    }
    const kwMatch = /^(?:plus|minus)(?![a-zA-Z])/i.exec(s.slice(k));
    if (kwMatch) {
      k += kwMatch[0].length;
      continue;
    }
    return false;
  }

  return sawDimenAtom && parenDepth === 0;
}

function isRowSpacingDimen(
  dimText: string,
  extraLengthMacros?: ReadonlySet<string>,
): boolean {
  if (!dimText) return false;
  if (ROW_SPACING_NUMERIC_DIMEN_RE.test(dimText)) return true;
  const macroMatch = ROW_SPACING_MACRO_DIMEN_RE.exec(dimText);
  if (
    macroMatch !== null &&
    (TEX_ROW_SPACING_LENGTH_MACROS.has(macroMatch[1]) || extraLengthMacros?.has(macroMatch[1]))
  ) {
    return true;
  }
  if (ETEX_DIMEN_EXPR_RE.test(dimText)) {
    const body = dimText
      .replace(ETEX_DIMEN_EXPR_RE, '')
      .replace(/(?:\s*\\relax)+\s*$/, '')
      .trim();
    if (!body) return false;
    let pDepth = 0;
    let bDepth = 0;
    for (let k = 0; k < body.length; k++) {
      const ch = body[k];
      if (ch === '\\' && k + 1 < body.length) {
        k += 1;
        continue;
      }
      if (ch === '(') pDepth += 1;
      else if (ch === ')') {
        if (pDepth === 0) return false;
        pDepth -= 1;
      } else if (ch === '{') bDepth += 1;
      else if (ch === '}') {
        if (bDepth === 0) return false;
        bDepth -= 1;
      }
    }
    return pDepth === 0 && bDepth === 0;
  }
  return isCompoundCalcDimen(dimText, extraLengthMacros);
}

function extractLiteralParenTags(maskedText: string, out: Set<string>): void {
  if (!maskedText || !maskedText.includes('(')) return;
  LITERAL_PAREN_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LITERAL_PAREN_TAG_RE.exec(maskedText)) !== null) {
    out.add(`(${m[1].toLowerCase()})`);
  }
}

function stripDisplayWrappersForStandaloneCell(cell: string): string {
  let s = cell.trim();
  let changed = true;
  while (changed && s.length > 0) {
    changed = false;
    if (s.startsWith('\\[') || s.startsWith('\\]') || s.startsWith('$$')) {
      s = s.slice(2).trim();
      changed = true;
      continue;
    }
    if (s.endsWith('\\[') || s.endsWith('\\]') || s.endsWith('$$')) {
      s = s.slice(0, -2).trim();
      changed = true;
      continue;
    }
    if (s.endsWith('\\\\*')) {
      s = s.slice(0, -3).trim();
      changed = true;
      continue;
    }
    if (s.endsWith('\\\\')) {
      s = s.slice(0, -2).trim();
      changed = true;
      continue;
    }
    if (s.startsWith('\\begin') || s.startsWith('\\end')) {
      const cmdLen = s.startsWith('\\begin') ? 6 : 4;
      const parsed = readBracedEnvName(s, cmdLen, s.length);
      if (parsed && DISPLAY_MATH_ENVS.has(parsed.envName)) {
        let cur = parsed.nextPos;
        if (cmdLen === 6) {
          let req = DISPLAY_MATH_ENV_REQUIRED_ARGS.get(parsed.envName) ?? 0;
          while (req > 0) {
            const sp = skipSpaces(s, cur, s.length);
            if (sp >= s.length || s[sp] !== '{') break;
            const close = findMatchingDelim(s, sp, s.length, '{', '}');
            if (close === -1) break;
            cur = close + 1;
            req -= 1;
          }
        }
        s = s.slice(cur).trim();
        changed = true;
        continue;
      }
    }
    const endIdx = s.lastIndexOf('\\end');
    if (endIdx !== -1 && endIdx > 0) {
      const parsed = readBracedEnvName(s, endIdx + 4, s.length);
      if (
        parsed &&
        DISPLAY_MATH_ENVS.has(parsed.envName) &&
        s.slice(parsed.nextPos).trim().length === 0
      ) {
        s = s.slice(0, endIdx).trim();
        changed = true;
      }
    }
  }
  return s;
}

function extractStandaloneLiteralParenTags(maskedText: string, out: Set<string>): void {
  if (!maskedText || !maskedText.includes('(')) return;
  const cells: string[] = [];
  let cellStart = 0;
  let braceDepth = 0;
  let i = 0;
  while (i < maskedText.length) {
    const verbEnd = skipInlineVerbatim(maskedText, i, maskedText.length);
    if (verbEnd !== null) {
      i = verbEnd;
      continue;
    }
    const ch = maskedText[i];
    if (ch === '\\' && i + 1 < maskedText.length) {
      i += 2;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth -= 1;
    } else if (ch === '&' && braceDepth === 0) {
      cells.push(maskedText.slice(cellStart, i));
      cellStart = i + 1;
    }
    i += 1;
  }
  cells.push(maskedText.slice(cellStart));

  for (const rawCell of cells) {
    const stripped = stripDisplayWrappersForStandaloneCell(rawCell);
    if (!stripped) continue;
    const m = STANDALONE_PAREN_TAG_RE.exec(stripped);
    if (m) {
      out.add(`(${m[1].toLowerCase()})`);
    }
  }
}

const TAG_TEXT_WRAPPER_CMDS = new Set([
  'text',
  'textrm',
  'textbf',
  'textit',
  'mathrm',
  'mathbf',
  'mathsf',
  'mathtt',
  'mathit',
  'operatorname',
  'emph',
  'mbox',
  'hbox',
  'scriptstyle',
  'textstyle',
  'displaystyle',
]);

const TAG_EXTRA_SYMBOL_MACROS: Record<string, string> = {
  star: '⋆',
  ast: '*',
  dagger: '†',
  ddagger: '‡',
  prime: "'",
};

function normalizeEquationTagText(raw: string): string {
  let out = '';
  for (const ch of raw) {
    if (WHITESPACE_CHAR_RE.test(ch)) continue;
    out += foldMathChar(ch);
  }
  return out.toLowerCase();
}

function unwrapExplicitTagBody(rawTagBody: string): string {
  let s = rawTagBody;
  for (let pass = 0; pass < 4; pass++) {
    let out = '';
    let changed = false;
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '$') {
        i += 1;
        changed = true;
        continue;
      }
      if (ch === '\\') {
        if (i + 1 >= s.length) {
          i += 1;
          continue;
        }
        const nc = s[i + 1];
        if (!isAsciiLetter(nc)) {
          if (nc === ' ' || nc === ',' || nc === ';' || nc === ':' || nc === '!') {
            changed = true;
          } else {
            out += nc;
          }
          i += 2;
          continue;
        }
        let cmdEnd = i + 1;
        while (cmdEnd < s.length && isAsciiLetter(s[cmdEnd])) {
          cmdEnd++;
        }
        const cmd = s.slice(i + 1, cmdEnd);
        if (cmd === 'quad' || cmd === 'qquad') {
          changed = true;
          i = cmdEnd;
          continue;
        }
        if (TAG_TEXT_WRAPPER_CMDS.has(cmd)) {
          const sp = skipSpaces(s, cmdEnd, s.length);
          if (sp < s.length && s[sp] === '{') {
            const close = findMatchingDelim(s, sp, s.length, '{', '}');
            if (close !== -1) {
              out += s.slice(sp + 1, close);
              changed = true;
              i = close + 1;
              continue;
            }
          }
          changed = true;
          i = cmdEnd;
          continue;
        }
        const sym = TAG_EXTRA_SYMBOL_MACROS[cmd] ?? MATH_COMMAND_TO_CANONICAL[cmd];
        if (sym !== undefined) {
          out += sym;
          changed = true;
          i = cmdEnd;
          continue;
        }
        out += cmd;
        i = cmdEnd;
        continue;
      }
      if (ch === '{' || ch === '}') {
        changed = true;
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
    }
    s = out;
    if (!changed) break;
  }
  return s;
}

function extractExplicitTagNormalizedLabels(
  rawTagBody: string,
  starred: boolean,
  out: Set<string>,
): void {
  const cleaned = unwrapExplicitTagBody(rawTagBody);
  const norm = normalizeEquationTagText(cleaned);
  if (!norm) return;
  const label = starred ? norm : `(${norm})`;
  out.add(label);
  if (label.includes('⋆')) {
    out.add(label.replace(/⋆/g, '*'));
  }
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

/**
 * Analyze a display-math block across lines, tracking multi-line metadata continuations,
 * explicit `\tag`, row terminators (`\\` outside nested sub-environments), multi-line
 * row spacing dimensions (`\\%\n[2pt]`), and literal `(n)` body expressions while
 * preserving exact character column offsets in `maskedText`.
 */
export function analyzeDisplayMathBlock(
  lines: ReadonlyArray<string>,
  startLine: number,
  endLine: number,
  opts?: { envName?: string; declaredLengthMacros?: ReadonlySet<string> },
): AnalyzedDisplayMathBlock {
  const declaredLengths = opts?.declaredLengthMacros ?? extractDeclaredLengthMacros(lines, endLine);
  const byLine = new Map<number, AnalyzedDisplayMathLine>();
  const explicitTagLabels = new Set<string>();
  const literalParenTags = new Set<string>();
  const standaloneLiteralParenTags = new Set<string>();
  let blockHasExplicitTag = false;

  interface PendingMetaState {
    allowStar: boolean;
    remainingOptional: number;
    remainingRequired: number;
    inDelim: { open: '[' | '{'; close: ']' | '}'; depth: number } | null;
    optionalDimenOnly?: boolean;
    allowSpaceSkip?: boolean;
    captureTag?: { starred: boolean; rawChars: string[] };
  }

  let pending: PendingMetaState | null = null;
  const innerEnvStack: string[] = [];
  let braceDepth = 0;
  let displayBaseBraceDepth = 0;
  let sawDisplayOpener = false;
  let activeDisplayEnv: string | null = opts?.envName ?? null;
  const allowSpaceBeforeRowSpacing = (): boolean => {
    const curEnv =
      innerEnvStack.length > 0 ? innerEnvStack[innerEnvStack.length - 1] : activeDisplayEnv;
    return Boolean(curEnv && SPACE_SKIPPING_ROW_BREAK_ENVS.has(curEnv));
  };

  for (let ln = startLine; ln <= endLine; ln++) {
    const rawLine = lines[ln - 1] ?? '';
    const end = findUnescapedCommentStart(rawLine);
    const maskedChars = rawLine.slice(0, end).split('');
    const maskRange = (from: number, to: number): void => {
      const lo = Math.max(0, from);
      const hi = Math.min(end, to);
      for (let k = lo; k < hi; k++) {
        maskedChars[k] = ' ';
      }
    };

    let sawBody = false;
    let sawDelimiter = false;
    let sawMetadata = false;
    let sawLineBreak = false;
    let sawDisplayCloser = false;
    let endsRow = false;
    let lineHasExplicitTag = false;
    const lineExplicitTagLabels = new Set<string>();
    let segStart = 0;
    let segSawBody = false;
    let segExplicitTags = new Set<string>();
    const lineSegments: DisplayMathLineSegment[] = [];
    const lineProseRanges: Array<{ startCol: number; endCol: number }> = [];
    const recordPreOpenerProse = (openerCol: number): void => {
      if (openerCol > 0 && rawLine.slice(0, openerCol).trim().length > 0) {
        lineProseRanges.push({ startCol: 0, endCol: openerCol });
      }
    };
    const recordPostCloserProse = (closerEndCol: number): void => {
      if (closerEndCol < end && rawLine.slice(closerEndCol, end).trim().length > 0) {
        lineProseRanges.push({ startCol: closerEndCol, endCol: end });
      }
    };
    let justSetOptionalDimenPending = false;
    const tryMatchRowSpacingBracket = (openCol: number): number | null => {
      if (openCol >= end || rawLine[openCol] !== '[') return null;
      const close = findMatchingDelim(rawLine, openCol, end, '[', ']');
      if (close !== -1) {
        const dimText = rawLine.slice(openCol + 1, close).trim();
        if (!isRowSpacingDimen(dimText, declaredLengths)) return null;
        sawMetadata = true;
        maskRange(openCol, close + 1);
        pending = null;
        return close + 1;
      }

      const scanBracketSegment = (
        text: string,
        from: number,
        to: number,
        initDepth: number,
      ): { depth: number; closeIdx: number } => {
        let d = initDepth;
        for (let k = from; k < to; k++) {
          if (text[k] === '\\' && k + 1 < to) {
            k += 1;
            continue;
          }
          if (text[k] === '[') {
            d += 1;
          } else if (text[k] === ']') {
            d -= 1;
            if (d <= 0) {
              return { depth: 0, closeIdx: k };
            }
          }
        }
        return { depth: d, closeIdx: -1 };
      };

      const firstRes = scanBracketSegment(rawLine, openCol + 1, end, 1);
      if (firstRes.depth <= 0) return null;
      const parts: string[] = [rawLine.slice(openCol + 1, end).trim()];
      let curDepth = firstRes.depth;
      const maxLookLn = Math.min(endLine, ln + 4);
      for (let lookLn = ln + 1; lookLn <= maxLookLn; lookLn++) {
        const lookRaw = lines[lookLn - 1] ?? '';
        const lookEnd = findUnescapedCommentStart(lookRaw);
        const stepRes = scanBracketSegment(lookRaw, 0, lookEnd, curDepth);
        if (stepRes.closeIdx !== -1) {
          parts.push(lookRaw.slice(0, stepRes.closeIdx).trim());
          const joined = parts.filter(Boolean).join(' ').trim();
          if (!isRowSpacingDimen(joined, declaredLengths)) return null;
          sawMetadata = true;
          maskRange(openCol, end);
          pending = {
            allowStar: false,
            remainingOptional: 1,
            remainingRequired: 0,
            inDelim: { open: '[', close: ']', depth: firstRes.depth },
          };
          return end;
        }
        parts.push(lookRaw.slice(0, lookEnd).trim());
        curDepth = stepRes.depth;
      }
      return null;
    };
    let i = 0;

    while (i < end) {
      if (pending !== null) {
        if (pending.inDelim !== null) {
          sawMetadata = true;
          if (rawLine[i] === '\\' && i + 1 < end) {
            if (pending.captureTag) {
              pending.captureTag.rawChars.push(rawLine.slice(i, i + 2));
            }
            maskRange(i, i + 2);
            i += 2;
            continue;
          }
          const ch = rawLine[i];
          maskRange(i, i + 1);
          if (ch === pending.inDelim.open) {
            pending.inDelim.depth += 1;
            if (pending.captureTag) {
              pending.captureTag.rawChars.push(ch);
            }
          } else if (ch === pending.inDelim.close) {
            pending.inDelim.depth -= 1;
            if (pending.inDelim.depth <= 0) {
              if (pending.captureTag) {
                const capturedTags = new Set<string>();
                extractExplicitTagNormalizedLabels(
                  pending.captureTag.rawChars.join(''),
                  pending.captureTag.starred,
                  capturedTags,
                );
                for (const label of capturedTags) {
                  lineExplicitTagLabels.add(label);
                  segExplicitTags.add(label);
                  explicitTagLabels.add(label);
                }
              }
              if (pending.inDelim.open === '[') {
                pending.remainingOptional = Math.max(0, pending.remainingOptional - 1);
              } else {
                pending.remainingRequired = Math.max(0, pending.remainingRequired - 1);
              }
              pending.inDelim = null;
              if (
                pending.remainingOptional === 0 &&
                pending.remainingRequired === 0 &&
                !pending.allowStar
              ) {
                pending = null;
              }
            } else if (pending.captureTag) {
              pending.captureTag.rawChars.push(ch);
            }
          } else if (pending.captureTag) {
            pending.captureTag.rawChars.push(ch);
          }
          i += 1;
          continue;
        }

        const ch = rawLine[i];
        if (ch === ' ' || ch === '\t' || ch === '\r') {
          i += 1;
          continue;
        }

        if (pending.optionalDimenOnly) {
          if (pending.allowStar && ch === '*') {
            sawMetadata = true;
            maskRange(i, i + 1);
            pending.allowStar = false;
            i = pending.allowSpaceSkip ? skipSpaces(rawLine, i + 1, end) : i + 1;
            if (i < end && rawLine[i] === '[') {
              const nextCol = tryMatchRowSpacingBracket(i);
              if (nextCol !== null) {
                i = nextCol;
                continue;
              }
            } else if (i === end && (pending.allowSpaceSkip || end < rawLine.length)) {
              justSetOptionalDimenPending = true;
              continue;
            }
            pending = null;
            continue;
          } else if (ch === '[') {
            const nextCol = tryMatchRowSpacingBracket(i);
            if (nextCol !== null) {
              i = nextCol;
              continue;
            }
          }
          pending = null;
          continue;
        }

        if (pending.allowStar && ch === '*') {
          sawMetadata = true;
          maskRange(i, i + 1);
          pending.allowStar = false;
          if (pending.captureTag) {
            pending.captureTag.starred = true;
          }
          if (pending.remainingOptional === 0 && pending.remainingRequired === 0) {
            pending = null;
          }
          i += 1;
          continue;
        }
        if (pending.remainingOptional > 0) {
          if (ch === '[') {
            sawMetadata = true;
            maskRange(i, i + 1);
            pending.allowStar = false;
            pending.inDelim = { open: '[', close: ']', depth: 1 };
            i += 1;
            continue;
          }
          pending.remainingOptional = 0;
          if (pending.remainingRequired === 0) {
            pending = null;
          }
          continue;
        }
        if (pending.remainingRequired > 0) {
          if (ch === '{') {
            sawMetadata = true;
            maskRange(i, i + 1);
            pending.allowStar = false;
            pending.inDelim = { open: '{', close: '}', depth: 1 };
            i += 1;
            continue;
          }
          pending = null;
          continue;
        }
        pending = null;
        continue;
      }

      const verbEnd = skipInlineVerbatim(rawLine, i, end);
      if (verbEnd !== null) {
        sawBody = true;
        segSawBody = true;
        i = verbEnd;
        continue;
      }

      const ch = rawLine[i];
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        i += 1;
        continue;
      }

      if (ch === '$' && i + 1 < end && rawLine[i + 1] === '$') {
        sawDelimiter = true;
        if (!sawDisplayOpener) {
          recordPreOpenerProse(i);
          sawDisplayOpener = true;
          activeDisplayEnv = '$$';
          displayBaseBraceDepth = braceDepth;
          sawBody = false;
          segSawBody = false;
          lineSegments.length = 0;
          segExplicitTags = new Set();
          segStart = i + 2;
          i += 2;
          continue;
        }
        if (innerEnvStack.length === 0 && activeDisplayEnv === '$$') {
          sawDisplayCloser = true;
          recordPostCloserProse(i + 2);
          if (segSawBody || segExplicitTags.size > 0) {
            lineSegments.push({
              startCol: segStart,
              endCol: i,
              hasBody: segSawBody,
              endedByBreak: false,
              explicitTagLabels: segExplicitTags,
            });
            segSawBody = false;
            segExplicitTags = new Set();
          }
          break;
        }
        i += 2;
        continue;
      }

      if (ch !== '\\') {
        if (ch === '{') {
          braceDepth += 1;
        } else if (ch === '}' && braceDepth > 0) {
          braceDepth -= 1;
        }
        sawBody = true;
        segSawBody = true;
        i += 1;
        continue;
      }

      if (i + 1 >= end) {
        sawBody = true;
        segSawBody = true;
        i += 1;
        continue;
      }

      const nextCh = rawLine[i + 1];
      if (nextCh === '[') {
        sawDelimiter = true;
        if (!sawDisplayOpener) {
          recordPreOpenerProse(i);
          sawDisplayOpener = true;
          activeDisplayEnv = '\\[';
          displayBaseBraceDepth = braceDepth;
          sawBody = false;
          segSawBody = false;
          lineSegments.length = 0;
          segExplicitTags = new Set();
          segStart = i + 2;
        }
        i += 2;
        continue;
      }
      if (nextCh === ']') {
        sawDelimiter = true;
        if (
          sawDisplayOpener &&
          innerEnvStack.length === 0 &&
          (activeDisplayEnv === '\\[' || activeDisplayEnv === null)
        ) {
          sawDisplayCloser = true;
          recordPostCloserProse(i + 2);
          if (segSawBody || segExplicitTags.size > 0) {
            lineSegments.push({
              startCol: segStart,
              endCol: i,
              hasBody: segSawBody,
              endedByBreak: false,
              explicitTagLabels: segExplicitTags,
            });
            segSawBody = false;
            segExplicitTags = new Set();
          }
          break;
        }
        i += 2;
        continue;
      }

      if (nextCh === '\\') {
        const breakStart = i;
        sawLineBreak = true;
        let cur = i + 2;
        let sawStar = false;
        const spaceSkip = allowSpaceBeforeRowSpacing();
        if (spaceSkip) {
          let scan = skipSpaces(rawLine, cur, end);
          if (scan < end && rawLine[scan] === '*') {
            sawStar = true;
            cur = scan + 1;
            scan = skipSpaces(rawLine, cur, end);
          }
          if (scan < end && rawLine[scan] === '[') {
            const matchedNext = tryMatchRowSpacingBracket(scan);
            if (matchedNext !== null) {
              cur = matchedNext;
            }
          } else if (scan >= end) {
            pending = {
              allowStar: !sawStar,
              remainingOptional: 1,
              remainingRequired: 0,
              inDelim: null,
              optionalDimenOnly: true,
              allowSpaceSkip: true,
            };
            justSetOptionalDimenPending = true;
            cur = scan;
          }
        } else {
          if (cur < end && rawLine[cur] === '*') {
            cur++;
            sawStar = true;
          }
          if (cur < end && rawLine[cur] === '[') {
            const matchedNext = tryMatchRowSpacingBracket(cur);
            if (matchedNext !== null) {
              cur = matchedNext;
            }
          } else if (cur === end && end < rawLine.length) {
            pending = {
              allowStar: !sawStar,
              remainingOptional: 1,
              remainingRequired: 0,
              inDelim: null,
              optionalDimenOnly: true,
            };
            justSetOptionalDimenPending = true;
          }
        }
        if (innerEnvStack.length === 0 && braceDepth <= displayBaseBraceDepth) {
          endsRow = true;
          lineSegments.push({
            startCol: segStart,
            endCol: breakStart,
            hasBody: segSawBody,
            endedByBreak: true,
            explicitTagLabels: segExplicitTags,
          });
          segStart = cur;
          segSawBody = false;
          segExplicitTags = new Set();
        }
        i = cur;
        continue;
      }

      if (!isAsciiLetter(nextCh)) {
        sawBody = true;
        segSawBody = true;
        i += 2;
        continue;
      }

      let cmdEnd = i + 1;
      while (cmdEnd < end && isAsciiLetter(rawLine[cmdEnd])) {
        cmdEnd++;
      }
      const cmd = rawLine.slice(i + 1, cmdEnd);

      if (DISPLAY_MATH_METADATA_ZERO_ARG.has(cmd)) {
        sawMetadata = true;
        maskRange(i, cmdEnd);
        i = cmdEnd;
        continue;
      }

      const metaSpec = DISPLAY_MATH_METADATA_SPECS.get(cmd);
      if (metaSpec) {
        if (cmd === 'tag') {
          lineHasExplicitTag = true;
        }
        sawMetadata = true;
        maskRange(i, cmdEnd);
        if (metaSpec.allowStar || metaSpec.maxOptional > 0 || metaSpec.required > 0) {
          pending = {
            allowStar: metaSpec.allowStar,
            remainingOptional: metaSpec.maxOptional,
            remainingRequired: metaSpec.required,
            inDelim: null,
            captureTag: cmd === 'tag' ? { starred: false, rawChars: [] } : undefined,
          };
        }
        i = cmdEnd;
        continue;
      }

      if (cmd === 'begin' || cmd === 'end') {
        const parsed = readBracedEnvName(rawLine, cmdEnd, end);
        if (parsed && DISPLAY_MATH_ENVS.has(parsed.envName)) {
          sawDelimiter = true;
          let cur = parsed.nextPos;
          if (cmd === 'begin') {
            let remainingReq = DISPLAY_MATH_ENV_REQUIRED_ARGS.get(parsed.envName) ?? 0;
            while (remainingReq > 0) {
              const argSp = skipSpaces(rawLine, cur, end);
              if (argSp >= end || rawLine[argSp] !== '{') break;
              const argClose = findMatchingDelim(rawLine, argSp, end, '{', '}');
              if (argClose === -1) break;
              cur = argClose + 1;
              remainingReq -= 1;
            }
            if (!sawDisplayOpener) {
              recordPreOpenerProse(i);
              sawDisplayOpener = true;
              activeDisplayEnv = parsed.envName;
              displayBaseBraceDepth = braceDepth;
              sawBody = false;
              segSawBody = false;
              lineSegments.length = 0;
              segExplicitTags = new Set();
              segStart = cur;
            }
            if (remainingReq > 0) {
              pending = {
                allowStar: false,
                remainingOptional: 0,
                remainingRequired: remainingReq,
                inDelim: null,
              };
            }
            i = cur;
            continue;
          }
          if (sawDisplayOpener && innerEnvStack.length === 0) {
            sawDisplayCloser = true;
            recordPostCloserProse(cur);
            if (segSawBody || segExplicitTags.size > 0) {
              lineSegments.push({
                startCol: segStart,
                endCol: i,
                hasBody: segSawBody,
                endedByBreak: false,
                explicitTagLabels: segExplicitTags,
              });
              segSawBody = false;
              segExplicitTags = new Set();
            }
            break;
          }
          i = cur;
          continue;
        }
        if (parsed) {
          if (cmd === 'begin') {
            innerEnvStack.push(parsed.envName);
          } else if (innerEnvStack.length > 0) {
            innerEnvStack.pop();
          }
          sawBody = true;
          segSawBody = true;
          i = parsed.nextPos;
          continue;
        }
      }

      if (cmd === 'bgroup') {
        braceDepth += 1;
      } else if (cmd === 'egroup' && braceDepth > 0) {
        braceDepth -= 1;
      }
      sawBody = true;
      segSawBody = true;
      i = cmdEnd;
    }

    if (pending?.inDelim !== null && pending?.captureTag) {
      pending.captureTag.rawChars.push(' ');
    }
    if (pending?.optionalDimenOnly && !justSetOptionalDimenPending && end === rawLine.length) {
      pending = null;
    }
    if (
      (!sawDisplayCloser && (segStart < end || segSawBody || segExplicitTags.size > 0)) ||
      lineSegments.length === 0
    ) {
      lineSegments.push({
        startCol: segStart,
        endCol: end,
        hasBody: segSawBody,
        endedByBreak: false,
        explicitTagLabels: segExplicitTags,
      });
    }

    const kind: AnalyzedDisplayMathLine['kind'] = sawBody
      ? 'body'
      : sawDelimiter && !sawLineBreak
        ? 'delimiter'
        : sawMetadata || sawLineBreak || sawDelimiter
          ? 'metadata'
          : 'blank';
    const isNonBody = kind !== 'body';
    const maskedText = maskedChars.join('');
    const lineLiteralTags = new Set<string>();
    const lineStandaloneTags = new Set<string>();
    if (!isNonBody) {
      for (const seg of lineSegments) {
        if (!seg.hasBody) continue;
        const segSlice = maskedText.slice(seg.startCol, seg.endCol);
        extractLiteralParenTags(segSlice, lineLiteralTags);
        extractStandaloneLiteralParenTags(segSlice, lineStandaloneTags);
      }
      for (const t of lineLiteralTags) literalParenTags.add(t);
      for (const t of lineStandaloneTags) standaloneLiteralParenTags.add(t);
    }
    if (lineHasExplicitTag) {
      blockHasExplicitTag = true;
    }
    byLine.set(ln, {
      lineNumber: ln,
      kind,
      isNonBody,
      maskedText,
      endsRow,
      hasExplicitTag: lineHasExplicitTag,
      explicitTagLabels: lineExplicitTagLabels,
      literalParenTags: lineLiteralTags,
      standaloneLiteralParenTags: lineStandaloneTags,
      segments: lineSegments,
      proseRanges: lineProseRanges,
    });
  }

  return {
    byLine,
    hasExplicitTag: blockHasExplicitTag,
    explicitTagLabels,
    literalParenTags,
    standaloneLiteralParenTags,
  };
}

/**
 * Group non-metadata lines in a display-math block into `\\`-delimited logical equation rows.
 */
export function collectDisplayMathLogicalRows(
  lines: ReadonlyArray<string>,
  startLine: number,
  endLine: number,
  analysis?: AnalyzedDisplayMathBlock,
): DisplayMathLogicalRow[] {
  const block = analysis ?? analyzeDisplayMathBlock(lines, startLine, endLine);
  interface RowAccum {
    bodyLines: number[];
    tokenizedLines: number[];
    segments: DisplayMathRowSegment[];
    explicitTagLabels: Set<string>;
  }
  const rows: RowAccum[] = [];
  let currentRow: RowAccum = {
    bodyLines: [],
    tokenizedLines: [],
    segments: [],
    explicitTagLabels: new Set(),
  };

  for (let ln = startLine; ln <= endLine; ln++) {
    const info = block.byLine.get(ln);
    const masked = info ? info.maskedText : (lines[ln - 1] ?? '');
    const isNonBody = info ? info.isNonBody : isNonBodyDisplayLine(masked);
    const segments: ReadonlyArray<DisplayMathLineSegment> =
      info?.segments && info.segments.length > 0
        ? info.segments
        : [
            {
              startCol: 0,
              endCol: masked.length,
              hasBody: !isNonBody,
              endedByBreak: Boolean(info?.endsRow),
              explicitTagLabels: new Set(info?.explicitTagLabels),
            },
          ];
    const lineTokens = segments.some((s) => s.hasBody)
      ? tokenizeLatexLine(masked, ln, {
          includeMathSymbols: true,
          mathMode: true,
          initialInMath: ln > startLine,
        })
      : [];

    for (let sIdx = 0; sIdx < segments.length; sIdx++) {
      const seg = segments[sIdx];
      if (seg.explicitTagLabels) {
        for (const label of seg.explicitTagLabels) {
          currentRow.explicitTagLabels.add(label);
        }
      } else if (sIdx === 0 && info?.explicitTagLabels) {
        for (const label of info.explicitTagLabels) {
          currentRow.explicitTagLabels.add(label);
        }
      }
      if (seg.hasBody) {
        currentRow.segments.push({
          line: ln,
          startCol: seg.startCol,
          endCol: seg.endCol,
        });
        if (!currentRow.bodyLines.includes(ln)) {
          currentRow.bodyLines.push(ln);
        }
        if (
          lineTokens.some((tok) => tok.startCol >= seg.startCol && tok.startCol < seg.endCol) &&
          !currentRow.tokenizedLines.includes(ln)
        ) {
          currentRow.tokenizedLines.push(ln);
        }
      }
      if (seg.endedByBreak) {
        if (currentRow.segments.length > 0) {
          rows.push(currentRow);
        }
        currentRow = {
          bodyLines: [],
          tokenizedLines: [],
          segments: [],
          explicitTagLabels: new Set(),
        };
      }
    }
  }
  if (currentRow.segments.length > 0) {
    rows.push(currentRow);
  }

  if (rows.length > 0) {
    return rows.map((r, rowIndex) => ({
      rowIndex,
      lines: r.bodyLines,
      segments: r.segments,
      representativeLine: r.tokenizedLines[0] ?? r.bodyLines[0],
      explicitTagLabels: r.explicitTagLabels,
    }));
  }

  const fallback: DisplayMathLogicalRow[] = [];
  for (let ln = startLine; ln <= endLine; ln++) {
    const info = block.byLine.get(ln);
    fallback.push({
      rowIndex: fallback.length,
      lines: [ln],
      segments: [{ line: ln, startCol: 0, endCol: (lines[ln - 1] ?? '').length }],
      representativeLine: ln,
      explicitTagLabels: new Set(info?.explicitTagLabels),
    });
  }
  return fallback;
}

/**
 * Resolve the 0-based logical row ordinal and total row count for `lineNumber` (and optional column) in a display block.
 */
export function resolveDisplayMathRowOrdinal(
  rows: ReadonlyArray<DisplayMathLogicalRow>,
  lineNumber: number,
  column?: number,
): { blockLineIndex: number; blockLineCount: number } {
  const blockLineCount = Math.max(1, rows.length);
  if (rows.length === 0) {
    return { blockLineIndex: 0, blockLineCount: 1 };
  }
  const clamped = Math.max(1, Math.floor(lineNumber));
  const exactRows = rows.filter((r) => r.lines.includes(clamped));
  if (exactRows.length === 1) {
    return { blockLineIndex: exactRows[0].rowIndex, blockLineCount };
  }
  if (exactRows.length > 1) {
    if (column !== undefined && Number.isFinite(column)) {
      const col = Math.max(0, Math.floor(column));
      for (const r of exactRows) {
        if (
          r.segments.some(
            (seg) => seg.line === clamped && col >= seg.startCol && col <= seg.endCol,
          )
        ) {
          return { blockLineIndex: r.rowIndex, blockLineCount };
        }
      }
      let bestRowIndex = exactRows[0].rowIndex;
      let bestSegDist = Number.POSITIVE_INFINITY;
      for (const r of exactRows) {
        for (const seg of r.segments) {
          if (seg.line !== clamped) continue;
          const d = Math.min(Math.abs(col - seg.startCol), Math.abs(col - seg.endCol));
          if (d < bestSegDist) {
            bestSegDist = d;
            bestRowIndex = r.rowIndex;
          }
        }
      }
      return { blockLineIndex: bestRowIndex, blockLineCount };
    }
    return { blockLineIndex: exactRows[0].rowIndex, blockLineCount };
  }
  let bestRowIndex = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const r of rows) {
    for (const ln of r.lines) {
      const d = Math.abs(ln - clamped);
      if (d < bestDist) {
        bestDist = d;
        bestRowIndex = r.rowIndex;
      }
    }
  }
  return { blockLineIndex: bestRowIndex, blockLineCount };
}

export function collectDisplayMathBodyLines(
  lines: ReadonlyArray<string>,
  startLine: number,
  endLine: number,
  analysis?: AnalyzedDisplayMathBlock,
): number[] {
  return collectDisplayMathLogicalRows(lines, startLine, endLine, analysis).map(
    (r) => r.representativeLine,
  );
}

const GRAPHEME_SEGMENTER =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

function splitGraphemes(s: string): string[] {
  if (!s) return [];
  if (GRAPHEME_SEGMENTER) {
    const segments: string[] = [];
    for (const seg of GRAPHEME_SEGMENTER.segment(s)) {
      segments.push(seg.segment);
    }
    return segments;
  }
  const graphemes: string[] = [];
  for (const cp of s) {
    if (COMBINING_MARK_RE.test(cp) && graphemes.length > 0) {
      graphemes[graphemes.length - 1] += cp;
    } else {
      graphemes.push(cp);
    }
  }
  return graphemes;
}

const STANDARD_NON_OPAQUE_MATH_MACROS = new Set([
  'frac', 'dfrac', 'tfrac', 'cfrac', 'binom', 'dbinom', 'tbinom', 'sqrt',
  'overline', 'underline', 'widehat', 'widetilde', 'hat', 'bar', 'tilde',
  'vec', 'dot', 'ddot', 'dddot', 'check', 'breve', 'acute', 'grave',
  'stackrel', 'overset', 'underset', 'substack', 'limits', 'nolimits',
  'displaystyle', 'textstyle', 'scriptstyle', 'scriptscriptstyle',
  'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr',
  'biggl', 'biggr', 'Biggl', 'Biggr', 'bigm', 'Bigm', 'biggm', 'Biggm',
  'middle', 'not', 'smash', 'mathclap', 'mathllap', 'mathrlap',
  'mathbin', 'mathrel', 'mathord', 'mathopen', 'mathclose', 'mathpunct',
  'mathop', 'operatorname',
]);

/**
 * Tokenize a single line of LaTeX source into word, number, macro, and optional math tokens
 * with exact 0-based raw `[startCol, endCol]` character offsets.
 */
export function tokenizeLatexLine(
  lineText: string,
  lineNumber?: number,
  opts?: {
    includeMathSymbols?: boolean;
    mathMode?: boolean;
    initialInMath?: boolean;
    allowSpaceBeforeRowSpacing?: boolean;
    declaredLengthMacros?: ReadonlySet<string>;
    onUnknownMathMacro?: (cmd: string) => void;
  },
): SourceToken[] {
  const tokens: SourceToken[] = [];
  const visibleEnd = findUnescapedCommentStart(lineText);
  const includeMath = Boolean(opts?.includeMathSymbols);
  let inMath =
    opts?.initialInMath !== undefined ? Boolean(opts.initialInMath) : Boolean(opts?.mathMode);

  // Single-line / opening display math delimiters (\[...\], \begin{eq}...\end{eq}, $$...$$)
  // start outside math mode when initialInMath was not explicitly supplied.
  if (includeMath && inMath && opts?.initialInMath === undefined) {
    let firstOpenBracket = -1;
    let firstCloseBracket = -1;
    let firstBeginMathEnv = -1;
    let firstEndMathEnv = -1;
    let dollarDollarCount = 0;
    let firstDollarDollarPos = -1;
    let k = 0;
    while (k < visibleEnd) {
      const verbEnd = skipInlineVerbatim(lineText, k, visibleEnd);
      if (verbEnd !== null) {
        k = verbEnd;
        continue;
      }
      const c = lineText[k];
      if (c === '\\') {
        if (k + 1 < visibleEnd) {
          const nc = lineText[k + 1];
          if (nc === '[' && firstOpenBracket === -1) firstOpenBracket = k;
          else if (nc === ']' && firstCloseBracket === -1) firstCloseBracket = k;
          if (isAsciiLetter(nc)) {
            let cEnd = k + 2;
            while (cEnd < visibleEnd && isAsciiLetter(lineText[cEnd])) cEnd++;
            const envCmd = lineText.slice(k + 1, cEnd);
            if (envCmd === 'begin' || envCmd === 'end') {
              const parsed = readBracedEnvName(lineText, cEnd, visibleEnd);
              if (parsed && DISPLAY_MATH_ENVS.has(parsed.envName)) {
                if (envCmd === 'begin' && firstBeginMathEnv === -1) {
                  firstBeginMathEnv = k;
                } else if (envCmd === 'end' && firstEndMathEnv === -1) {
                  firstEndMathEnv = k;
                }
                k = parsed.nextPos;
                continue;
              }
            }
            k = cEnd;
            continue;
          }
        }
        k += 2;
        continue;
      }
      if (c === '$' && k + 1 < visibleEnd && lineText[k + 1] === '$') {
        if (firstDollarDollarPos === -1) firstDollarDollarPos = k;
        dollarDollarCount++;
        k += 2;
        continue;
      }
      k++;
    }

    const hasMathLikeSyntax = (s: string): boolean => {
      if (!s) return false;
      if (
        /[=+*^_<>|∫∑∏∇∂≤≥≠≈≡∼→⇒∈⊂∪∩]|(?:^|\s)[+\-](?:\s|\d|[A-Za-z])|\\[A-Za-z]+/.test(
          s,
        )
      ) {
        return true;
      }
      return /^(?:[A-Za-z]|\d+(?:\.\d+)?)$/.test(s);
    };

    if (
      firstBeginMathEnv !== -1 &&
      (firstEndMathEnv === -1 || firstBeginMathEnv < firstEndMathEnv)
    ) {
      inMath = false;
    } else if (
      firstOpenBracket !== -1 &&
      (firstCloseBracket === -1 || firstOpenBracket < firstCloseBracket)
    ) {
      inMath = false;
    } else if (dollarDollarCount >= 2) {
      inMath = false;
    } else if (dollarDollarCount === 1) {
      const beforeDollar = lineText
        .slice(0, firstDollarDollarPos)
        .replace(/\\DIF(?:add|del)(?:begin|end)(?:FL)?\b/g, '')
        .trim();
      const afterDollar = lineText
        .slice(firstDollarDollarPos + 2, visibleEnd)
        .replace(/\\DIF(?:add|del)(?:begin|end)(?:FL)?\b/g, '')
        .trim();
      const beforeOutsideInline = beforeDollar.replace(/\$[^$]*\$/g, '').trim();
      if (
        beforeDollar.length === 0 ||
        (afterDollar.length > 0 &&
          hasMathLikeSyntax(afterDollar) &&
          !hasMathLikeSyntax(beforeOutsideInline))
      ) {
        inMath = false;
      }
    }
  }

  let tokStart: number | null = null;
  let tokEnd = 0;
  let foldedChars = '';
  let foldedCharStarts: number[] = [];
  let foldedCharEnds: number[] = [];
  let hasLetter = false;
  let hasDigit = false;

  const pushDirectToken = (
    startCol: number,
    endCol: number,
    text: string,
    norm: string,
    kind: SourceToken['kind'],
    rawSym?: string,
    tokInMath?: boolean,
    charStarts?: number[],
    charEnds?: number[],
  ): void => {
    const token: SourceToken = {
      text,
      norm,
      startCol,
      endCol,
      kind,
    };
    if (lineNumber !== undefined) {
      token.line = lineNumber;
    }
    if (includeMath) {
      if (rawSym !== undefined) token.rawSym = rawSym;
      if (tokInMath !== undefined) token.inMath = tokInMath;
    }
    if (charStarts && charEnds && charStarts.length > 0 && charStarts.length === charEnds.length) {
      token.charStarts = charStarts;
      token.charEnds = charEnds;
    }
    tokens.push(token);
  };

  const flushToken = (): void => {
    if (tokStart === null) return;
    const norm = normalizeMatchKey(foldedChars);
    if (norm.length > 0) {
      const kind: SourceToken['kind'] = !hasLetter && hasDigit ? 'number' : 'word';
      const hasCharOffsets =
        foldedCharStarts.length > 0 &&
        foldedCharStarts.length === foldedCharEnds.length;
      pushDirectToken(
        tokStart,
        tokEnd,
        lineText.slice(tokStart, tokEnd),
        norm,
        kind,
        includeMath ? foldedChars : undefined,
        includeMath ? inMath : undefined,
        hasCharOffsets ? foldedCharStarts : undefined,
        hasCharOffsets ? foldedCharEnds : undefined,
      );
    }
    tokStart = null;
    tokEnd = 0;
    foldedChars = '';
    foldedCharStarts = [];
    foldedCharEnds = [];
    hasLetter = false;
    hasDigit = false;
  };

  const appendFolded = (start: number, end: number, folded: string, letter: boolean, digit: boolean): void => {
    if (tokStart === null) {
      tokStart = start;
    }
    tokEnd = end;
    foldedChars += folded;
    const codePoints = Array.from(folded);
    const isCombiningOnly =
      codePoints.length > 0 && codePoints.every((cp) => COMBINING_MARK_RE.test(cp));
    if (
      isCombiningOnly &&
      foldedCharStarts.length > 0 &&
      foldedCharEnds[foldedCharEnds.length - 1] === start
    ) {
      foldedCharEnds[foldedCharEnds.length - 1] = end;
    } else {
      const graphemes = splitGraphemes(folded);
      for (let k = 0; k < graphemes.length; k++) {
        foldedCharStarts.push(start);
        foldedCharEnds.push(end);
      }
    }
    if (letter) hasLetter = true;
    if (digit) hasDigit = true;
  };

  const scanVerbatimLiteral = (start: number, vEnd: number): void => {
    const savedInMath = inMath;
    inMath = false;
    try {
      let j = start;
      while (j < vEnd) {
        const c = lineText[j];
        if (LETTER_RE.test(c) || COMBINING_MARK_RE.test(c)) {
          const cp = lineText.codePointAt(j);
          const fullChar = cp !== undefined && cp > 0xffff ? String.fromCodePoint(cp) : c;
          const step = fullChar.length > 0 ? fullChar.length : 1;
          appendFolded(j, j + step, fullChar, LETTER_RE.test(fullChar), false);
          j += step;
          continue;
        }
        if (DIGIT_RE.test(c)) {
          appendFolded(j, j + 1, c, false, true);
          j++;
          continue;
        }
        if (
          c === '.' &&
          tokStart !== null &&
          !hasLetter &&
          hasDigit &&
          j + 1 < vEnd &&
          DIGIT_RE.test(lineText[j + 1])
        ) {
          appendFolded(j, j + 1, '.', false, true);
          j++;
          continue;
        }
        flushToken();
        j++;
      }
      flushToken();
    } finally {
      inMath = savedInMath;
    }
  };

  const isWordContinueAt = (idx: number, end: number): boolean => {
    if (idx >= end) return false;
    const ch = lineText[idx];
    if (WORD_CHAR_OR_MARK_RE.test(ch)) return true;
    if (ch === '\\' && parseAccentOrSpecialChar(lineText, idx, end, false) !== null) return true;
    if (ch === '{' && parseBracedAccent(lineText, idx, end) !== null) return true;
    return false;
  };

  const skipOptionalBracket = (pos: number, end: number): number => {
    const sp = skipSpaces(lineText, pos, end);
    if (sp < end && lineText[sp] === '[') {
      const close = findMatchingDelim(lineText, sp, end, '[', ']');
      return close !== -1 ? close + 1 : end;
    }
    return pos;
  };

  const skipRequiredBrace = (pos: number, end: number): number => {
    const sp = skipSpaces(lineText, pos, end);
    if (sp < end && lineText[sp] === '{') {
      const close = findMatchingDelim(lineText, sp, end, '{', '}');
      return close !== -1 ? close + 1 : end;
    }
    return pos;
  };

  const scanRange = (start: number, end: number): void => {
    let i = start;
    while (i < end) {
      const ch = lineText[i];

      // Accent / special letter inside or starting a word
      if (ch === '\\') {
        const verb = parseInlineVerbatim(lineText, i, end);
        if (verb !== null) {
          flushToken();
          if (!verb.isVerb && verb.bodyStart < verb.bodyEnd) {
            scanVerbatimLiteral(verb.bodyStart, verb.bodyEnd);
          }
          i = verb.nextPos;
          continue;
        }

        if (!(includeMath && inMath)) {
          const accent = parseAccentOrSpecialChar(lineText, i, end, false);
          if (accent) {
            appendFolded(i, accent.nextPos, accent.folded, true, false);
            i = accent.nextPos;
            continue;
          }
        }

        // Math delimiters \(, \[, \), \] and double-bar norm \|
        if (includeMath && i + 1 < end) {
          const nextCh = lineText[i + 1];
          if (nextCh === '(' || nextCh === '[') {
            flushToken();
            inMath = true;
            i += 2;
            continue;
          }
          if (nextCh === ')' || nextCh === ']') {
            flushToken();
            inMath = false;
            i += 2;
            continue;
          }
          if (inMath && nextCh === '|') {
            flushToken();
            pushDirectToken(i, i + 2, '\\|', '∥', 'math', '∥', true);
            i += 2;
            continue;
          }
        }

        // Discretionary hyphen \- inside word
        if (i + 1 < end && lineText[i + 1] === '-') {
          if (tokStart !== null && isWordContinueAt(i + 2, end)) {
            tokEnd = i + 2;
            i += 2;
            continue;
          }
          flushToken();
          i += 2;
          continue;
        }

        // Line break \\ (optionally * and [dimen])
        if (i + 1 < end && lineText[i + 1] === '\\') {
          flushToken();
          i += 2;
          if (i < end && lineText[i] === '*') i++;
          const bracketPos =
            includeMath && inMath && !opts?.allowSpaceBeforeRowSpacing
              ? i
              : skipSpaces(lineText, i, end);
          if (bracketPos < end && lineText[bracketPos] === '[') {
            const close = findMatchingDelim(lineText, bracketPos, end, '[', ']');
            if (close !== -1) {
              const dimText = lineText.slice(bracketPos + 1, close).trim();
              if (isRowSpacingDimen(dimText, opts?.declaredLengthMacros)) {
                i = close + 1;
              }
            }
          }
          continue;
        }

        // Escaped single non-letter character: \%, \{, \}, \&, \$, \#, \_, \ , \,, etc.
        if (i + 1 < end && !isAsciiLetter(lineText[i + 1])) {
          flushToken();
          i += 2;
          continue;
        }

        // Control word \commandName
        let cmdEnd = i + 1;
        while (cmdEnd < end && isAsciiLetter(lineText[cmdEnd])) {
          cmdEnd++;
        }
        const cmd = lineText.slice(i + 1, cmdEnd);
        flushToken();

        // Math control words (\lambda, \nabla, \le, \sin, \lim, etc.) when inside math mode
        if (includeMath && inMath) {
          if (Object.prototype.hasOwnProperty.call(MATH_COMMAND_TO_CANONICAL, cmd)) {
            const sym = MATH_COMMAND_TO_CANONICAL[cmd];
            pushDirectToken(i, cmdEnd, lineText.slice(i, cmdEnd), sym.toLowerCase(), 'math', sym, true);
            i = cmdEnd;
            continue;
          }
          if (MATH_WORD_OPERATORS.has(cmd)) {
            pushDirectToken(i, cmdEnd, lineText.slice(i, cmdEnd), cmd.toLowerCase(), 'word', cmd, true);
            i = cmdEnd;
            continue;
          }
        }

        // Logo macros
        if (LOGO_MACROS[cmd]) {
          let logoEnd = cmdEnd;
          if (logoEnd < end && lineText[logoEnd] === '{') {
            const close = findMatchingDelim(lineText, logoEnd, end, '{', '}');
            if (close !== -1 && lineText.slice(logoEnd + 1, close).trim() === '') {
              logoEnd = close + 1;
            }
          }
          const logoText = LOGO_MACROS[cmd];
          pushDirectToken(i, logoEnd, logoText, normalizeMatchKey(logoText), 'word', logoText, false);
          i = logoEnd;
          continue;
        }

        // Cite / ref macros -> single macro placeholder token
        if (CITE_REF_MACROS.has(cmd)) {
          let cur = cmdEnd;
          if (cur < end && lineText[cur] === '*') cur++;
          for (let opt = 0; opt < 2; opt++) {
            const nextCur = skipOptionalBracket(cur, end);
            if (nextCur === cur) break;
            cur = nextCur;
          }
          const braceCur = skipSpaces(lineText, cur, end);
          if (braceCur < end && lineText[braceCur] === '{') {
            const close = findMatchingDelim(lineText, braceCur, end, '{', '}');
            cur = close !== -1 ? close + 1 : end;
          }
          pushDirectToken(i, cur, lineText.slice(i, cur), '', 'macro', undefined, false);
          i = cur;
          continue;
        }

        // \item with optional [label] tokenized
        if (cmd === 'item') {
          let cur = skipSpaces(lineText, cmdEnd, end);
          if (cur < end && lineText[cur] === '[') {
            const close = findMatchingDelim(lineText, cur, end, '[', ']');
            if (close !== -1) {
              scanRange(cur + 1, close);
              flushToken();
              i = close + 1;
            } else {
              scanRange(cur + 1, end);
              flushToken();
              i = end;
            }
          } else {
            i = cmdEnd;
          }
          continue;
        }

        // \begin / \end
        if (cmd === 'begin' || cmd === 'end') {
          let cur = cmdEnd;
          if (cur < end && lineText[cur] === '*') cur++;
          const braceStart = skipSpaces(lineText, cur, end);
          if (braceStart < end && lineText[braceStart] === '{') {
            const close = findMatchingDelim(lineText, braceStart, end, '{', '}');
            if (close === -1) {
              i = end;
              continue;
            }
            const envName = lineText.slice(braceStart + 1, close).trim();
            cur = close + 1;
            if (includeMath && DISPLAY_MATH_ENVS.has(envName)) {
              if (cmd === 'begin') {
                const reqArgs = DISPLAY_MATH_ENV_REQUIRED_ARGS.get(envName) ?? 0;
                for (let r = 0; r < reqArgs; r++) {
                  cur = skipRequiredBrace(cur, end);
                }
              }
              flushToken();
              inMath = cmd === 'begin';
              i = cur;
              continue;
            }
            if (cmd === 'begin') {
              if (ENV_WITH_OPT_OPTION.has(envName)) {
                cur = skipOptionalBracket(cur, end);
              }
              if (ENV_WITH_SECOND_ARG.has(envName)) {
                cur = skipRequiredBrace(cur, end);
              }
            }
            i = cur;
          } else {
            i = cmdEnd;
          }
          continue;
        }

        // \vskip / \hskip dimen skipping
        if (cmd === 'vskip' || cmd === 'hskip') {
          let cur = skipSpaces(lineText, cmdEnd, end);
          const rest = lineText.slice(cur, end);
          const m = rest.match(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp)(?:\s+(?:plus|minus)\s+[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|fil{1,3}))*/i);
          if (m) {
            cur += m[0].length;
          }
          i = cur;
          continue;
        }

        // Zero-arg skip macros
        if (ZERO_ARG_SKIP_MACROS.has(cmd)) {
          i = cmdEnd;
          continue;
        }

        // Known structural/metadata commands to skip with args
        const skipSpec = SKIP_MACRO_SPECS.get(cmd);
        if (skipSpec) {
          let cur = cmdEnd;
          if (skipSpec.allowStar && cur < end && lineText[cur] === '*') cur++;
          if (skipSpec.optionalCmdFirst) {
            const sp = skipSpaces(lineText, cur, end);
            if (sp < end && lineText[sp] === '\\') {
              let cEnd = sp + 1;
              while (cEnd < end && isAsciiLetter(lineText[cEnd])) cEnd++;
              cur = cEnd;
            } else {
              cur = skipRequiredBrace(cur, end);
            }
          }
          for (let opt = 0; opt < skipSpec.maxOptional; opt++) {
            const nextCur = skipOptionalBracket(cur, end);
            if (nextCur === cur) break;
            cur = nextCur;
          }
          for (let req = 0; req < skipSpec.required; req++) {
            cur = skipRequiredBrace(cur, end);
          }
          i = cur;
          continue;
        }

        // Text-containing wrapper macros
        const wrapSpec = WRAP_MACRO_SPECS.get(cmd);
        if (wrapSpec) {
          let cur = cmdEnd;
          if (wrapSpec.allowStar && cur < end && lineText[cur] === '*') cur++;
          for (let opt = 0; opt < wrapSpec.maxOptional; opt++) {
            const nextCur = skipOptionalBracket(cur, end);
            if (nextCur === cur) break;
            cur = nextCur;
          }
          for (let req = 0; req < wrapSpec.skipRequired; req++) {
            cur = skipRequiredBrace(cur, end);
          }
          const argStart = skipSpaces(lineText, cur, end);
          if (argStart < end && lineText[argStart] === '{') {
            const close = findMatchingDelim(lineText, argStart, end, '{', '}');
            const isTextInMath = includeMath && TEXT_IN_MATH_MACROS.has(cmd);
            const savedInMath = inMath;
            if (isTextInMath) {
              inMath = false;
            }
            try {
              if (close !== -1) {
                scanRange(argStart + 1, close);
                flushToken();
                i = close + 1;
              } else {
                scanRange(argStart + 1, end);
                flushToken();
                i = end;
              }
            } finally {
              if (isTextInMath) {
                inMath = savedInMath;
              }
            }
          } else {
            i = cur;
          }
          continue;
        }

        // Unknown macro: skip only \name (and optional *), letting any following {...} unwrap naturally
        if (
          includeMath &&
          inMath &&
          opts?.onUnknownMathMacro &&
          !STANDARD_NON_OPAQUE_MATH_MACROS.has(cmd)
        ) {
          opts.onUnknownMathMacro(cmd);
        }
        i = cmdEnd;
        if (i < end && lineText[i] === '*') i++;
        continue;
      }

      if (includeMath && ch === '$') {
        flushToken();
        if (i + 1 < end && lineText[i + 1] === '$') {
          inMath = !inMath;
          i += 2;
        } else {
          inMath = !inMath;
          i += 1;
        }
        continue;
      }

      // Braced single accent/special-letter inside/starting word, e.g. caf{\'e} or {\"A}pfel
      if (ch === '{') {
        if (!(includeMath && inMath)) {
          const bracedAccent = parseBracedAccent(lineText, i, end);
          if (bracedAccent) {
            appendFolded(i, bracedAccent.nextPos, bracedAccent.folded, true, false);
            i = bracedAccent.nextPos;
            continue;
          }
        }
        flushToken();
        const close = findMatchingDelim(lineText, i, end, '{', '}');
        if (close !== -1) {
          scanRange(i + 1, close);
          flushToken();
          i = close + 1;
        } else {
          scanRange(i + 1, end);
          flushToken();
          i = end;
        }
        continue;
      }

      if (ch === '}') {
        flushToken();
        i++;
        continue;
      }

      // Regular letters / combining marks / digits
      if (LETTER_RE.test(ch) || COMBINING_MARK_RE.test(ch)) {
        const cpLen = ch.length;
        const cp = lineText.codePointAt(i);
        const fullChar = cp !== undefined && cp > 0xffff ? String.fromCodePoint(cp) : ch;
        const step = fullChar.length;
        if (includeMath && inMath) {
          flushToken();
          const sym = foldMathChar(fullChar);
          const norm = normalizeMatchKey(sym) || (GREEK_CHAR_RE.test(sym) ? sym.toLowerCase() : '');
          if (norm.length > 0) {
            pushDirectToken(i, i + step, fullChar, norm, 'word', sym, true);
          }
          i += step > 0 ? step : cpLen;
          continue;
        }
        appendFolded(i, i + step, fullChar, LETTER_RE.test(fullChar), false);
        i += step > 0 ? step : cpLen;
        continue;
      }

      if (DIGIT_RE.test(ch)) {
        appendFolded(i, i + 1, ch, false, true);
        i++;
        continue;
      }

      if (includeMath && inMath) {
        const sym = foldMathChar(ch);
        if (MATH_SYMBOL_CHARS.has(sym)) {
          flushToken();
          pushDirectToken(i, i + 1, ch, sym.toLowerCase(), 'math', sym, true);
          i++;
          continue;
        }
      }

      // Internal apostrophe (ASCII or curly)
      if (ch === "'" || ch === '\u2019' || ch === '\u2018') {
        if (tokStart !== null && isWordContinueAt(i + 1, end)) {
          appendFolded(i, i + 1, "'", hasLetter, hasDigit);
          i++;
          continue;
        }
        flushToken();
        i++;
        continue;
      }

      // Decimal dot inside number (e.g. 3.14)
      if (ch === '.') {
        if (tokStart !== null && !hasLetter && hasDigit && i + 1 < end && DIGIT_RE.test(lineText[i + 1])) {
          appendFolded(i, i + 1, '.', false, true);
          i++;
          continue;
        }
        flushToken();
        i++;
        continue;
      }

      // Everything else (spaces, ~, -, ---, punctuation, $, ^, _, etc.) acts as boundary
      flushToken();
      i++;
    }
    flushToken();
  };

  scanRange(0, visibleEnd);
  return tokens;
}

interface ExpandedSpanChar {
  char: string;
  weight: number;
  isTrueHyphen: boolean;
  fontName?: string;
}

interface RotatedSpanInfo {
  dirX: number;
  dirY: number;
  originX: number;
  originY: number;
  totalAdv: number;
}

function isRotatedTextSpan(span: PdfTextSpan): boolean {
  return (
    span.dirX !== undefined &&
    span.dirY !== undefined &&
    Number.isFinite(span.dirX) &&
    Number.isFinite(span.dirY) &&
    (Math.abs(span.dirY) > 0.35 || span.dirX < -0.5)
  );
}

function getCharWeight(ch: string): number {
  if (WHITESPACE_CHAR_RE.test(ch)) return 0.4;
  if (COMBINING_MARK_RE.test(ch)) return 0;
  if (WIDE_CHARS.has(ch)) return 1.35;
  if (NARROW_CHARS.has(ch)) return 0.55;
  if (THIN_PUNCT_CHARS.has(ch)) return 0.4;
  return 1.0;
}

function expandSpanChars(span: PdfTextSpan): {
  chars: ExpandedSpanChar[];
  charXs: number[];
  rotated?: RotatedSpanInfo;
  charOffsets?: number[];
} {
  const expanded: ExpandedSpanChar[] = [];
  for (const rawCh of span.str) {
    if (COMBINING_MARK_RE.test(rawCh) && expanded.length > 0) {
      expanded[expanded.length - 1].char += rawCh;
      continue;
    }

    const lig = LIGATURE_MAP[rawCh];
    if (lig) {
      for (const subCh of lig) {
        expanded.push({
          char: subCh,
          weight: getCharWeight(subCh),
          isTrueHyphen: false,
          fontName: span.fontName,
        });
      }
      continue;
    }

    let normCh = rawCh;
    let weight = getCharWeight(rawCh);
    let isTrueHyphen = false;

    if (rawCh === '\u2018' || rawCh === '\u2019') {
      normCh = "'";
      weight = getCharWeight("'");
    } else if (rawCh === '\u201C' || rawCh === '\u201D') {
      normCh = '"';
      weight = getCharWeight('"');
    } else if (rawCh === '\u2014') {
      normCh = '-';
      weight = 1.35;
    } else if (rawCh === '\u2013' || rawCh === '\u2212') {
      normCh = '-';
      weight = 1.0;
    } else if (HYPHEN_CHAR_RE.test(rawCh)) {
      isTrueHyphen = true;
    }

    expanded.push({ char: normCh, weight, isTrueHyphen, fontName: span.fontName });
  }

  const left = Number.isFinite(span.left) ? span.left : 0;
  const width = Number.isFinite(span.width) ? Math.max(0, span.width) : 0;
  const totalWeight = expanded.reduce((acc, item) => acc + item.weight, 0);

  const distributeLinear = (start: number, spanLen: number): number[] => {
    const out: number[] = [start];
    if (expanded.length === 0) return out;
    if (spanLen <= 0 || totalWeight <= 0) {
      for (let i = 0; i < expanded.length; i++) {
        out.push(start + (spanLen * (i + 1)) / expanded.length);
      }
      return out;
    }
    let acc = 0;
    for (let i = 0; i < expanded.length; i++) {
      acc += expanded[i].weight;
      out.push(start + spanLen * (acc / totalWeight));
    }
    out[out.length - 1] = start + spanLen;
    return out;
  };

  const charXs = distributeLinear(left, width);
  if (!isRotatedTextSpan(span)) {
    return { chars: expanded, charXs };
  }

  const rawDx = span.dirX!;
  const rawDy = span.dirY!;
  const dLen = Math.hypot(rawDx, rawDy) || 1;
  const ux = rawDx / dLen;
  const uy = rawDy / dLen;
  const spanW = Math.max(0, Number.isFinite(span.width) ? span.width : 0);
  const spanH = Math.max(0, Number.isFinite(span.height) ? span.height : 0);
  const totalAdv =
    span.advance !== undefined && Number.isFinite(span.advance) && span.advance > 0
      ? span.advance
      : Math.abs(uy) >= Math.abs(ux)
        ? spanH
        : spanW;
  const hasBx = span.baselineX !== undefined && Number.isFinite(span.baselineX);
  const originX = hasBx
    ? span.baselineX!
    : ux < -0.5
      ? left + spanW
      : ux > 0.5
        ? left
        : left + spanW * 0.5;
  const originY = hasBx
    ? span.baselineY
    : uy < -0.35
      ? (Number.isFinite(span.top) ? span.top : 0) + spanH
      : uy > 0.35
        ? (Number.isFinite(span.top) ? span.top : 0)
        : span.baselineY;

  const charOffsets = distributeLinear(0, totalAdv);
  return {
    chars: expanded,
    charXs,
    rotated: { dirX: ux, dirY: uy, originX, originY, totalAdv },
    charOffsets,
  };
}

function sliceRotatedWordBounds(
  span: PdfTextSpan,
  rot: RotatedSpanInfo,
  offStart: number,
  offEnd: number,
): { left: number; top: number; width: number; height: number } {
  const spanW = Math.max(0, span.width);
  const spanH = Math.max(0, span.height);
  if (Math.abs(rot.dirY) > 0.35 && Math.abs(rot.dirX) <= 0.35) {
    const y0 = rot.originY + offStart * rot.dirY;
    const y1 = rot.originY + offEnd * rot.dirY;
    const top = Math.max(span.top, Math.min(span.top + spanH, Math.min(y0, y1)));
    const bottom = Math.max(span.top, Math.min(span.top + spanH, Math.max(y0, y1)));
    return {
      left: span.left,
      top,
      width: spanW,
      height: Math.max(2, bottom - top),
    };
  }
  if (rot.dirX < -0.5 && Math.abs(rot.dirY) <= 0.35) {
    const x0 = rot.originX + offStart * rot.dirX;
    const x1 = rot.originX + offEnd * rot.dirX;
    const left = Math.max(span.left, Math.min(span.left + spanW, Math.min(x0, x1)));
    const right = Math.max(span.left, Math.min(span.left + spanW, Math.max(x0, x1)));
    return {
      left,
      top: span.top,
      width: Math.max(2, right - left),
      height: spanH,
    };
  }
  const p0x = rot.originX + offStart * rot.dirX;
  const p0y = rot.originY + offStart * rot.dirY;
  const p1x = rot.originX + offEnd * rot.dirX;
  const p1y = rot.originY + offEnd * rot.dirY;
  const pad = Math.max(4, 0.5 * Math.min(spanW, spanH));
  const left = Math.max(span.left, Math.min(p0x, p1x) - pad);
  const right = Math.min(span.left + spanW, Math.max(p0x, p1x) + pad);
  const top = Math.max(span.top, Math.min(p0y, p1y) - pad);
  const bottom = Math.min(span.top + spanH, Math.max(p0y, p1y) + pad);
  return {
    left,
    top,
    width: Math.max(2, right - left),
    height: Math.max(2, bottom - top),
  };
}

function buildMonotonicBoundsXs(left: number, width: number, count: number): number[] {
  const xs: number[] = [left];
  for (let i = 1; i <= count; i++) {
    xs.push(left + (width * i) / Math.max(1, count));
  }
  return xs;
}

interface VisualLineGroup {
  spans: PdfTextSpan[];
  baselineY: number;
  top: number;
  bottom: number;
  height: number;
  maxHeight: number;
  primaryBaselines: number[];
  hasRotatedSpan: boolean;
}

function medianOf(nums: ReadonlyArray<number>): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function groupSpansIntoLines(spans: ReadonlyArray<PdfTextSpan>): VisualLineGroup[] {
  const valid = spans.filter(
    (s) =>
      typeof s.str === 'string' &&
      s.str.length > 0 &&
      Number.isFinite(s.left) &&
      Number.isFinite(s.top) &&
      Number.isFinite(s.width) &&
      Number.isFinite(s.height) &&
      Number.isFinite(s.baselineY),
  );
  if (valid.length === 0) return [];

  const sorted = [...valid].sort((a, b) => {
    if (Math.abs(a.baselineY - b.baselineY) > 0.5) return a.baselineY - b.baselineY;
    return a.left - b.left;
  });

  const lines: VisualLineGroup[] = [];

  for (const span of sorted) {
    const spanBottom = span.top + Math.max(0, span.height);
    const spanRotated = isRotatedTextSpan(span);
    let bestLine: VisualLineGroup | null = null;
    let bestDy = Number.POSITIVE_INFINITY;

    if (!spanRotated) {
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (line.hasRotatedSpan) continue;
        const maxH = Math.max(line.height, span.height, 1);
        const minH = Math.min(line.height, span.height);
        const dy = Math.abs(span.baselineY - line.baselineY);
        if (dy > Math.max(8, 0.85 * maxH) && span.baselineY - line.baselineY > 20) {
          break;
        }

        const isSubOrSuper = minH > 0 && minH <= 0.72 * maxH;
        const tol = isSubOrSuper ? Math.max(4, 0.75 * maxH) : Math.max(4, 0.55 * maxH);
        if (dy > tol) continue;

        const overlap = Math.min(spanBottom, line.bottom) - Math.max(span.top, line.top);
        const verticalCompatible =
          overlap > -2 || line.height <= 0 || span.height <= 0;
        if (!verticalCompatible) continue;

        if (dy < bestDy) {
          bestDy = dy;
          bestLine = line;
        }
      }
    }

    if (bestLine) {
      bestLine.spans.push(span);
      bestLine.top = Math.min(bestLine.top, span.top);
      bestLine.bottom = Math.max(bestLine.bottom, spanBottom);
      if (span.height > bestLine.maxHeight) {
        bestLine.maxHeight = span.height;
        bestLine.height = span.height;
        bestLine.primaryBaselines = bestLine.spans
          .filter((s) => s.height >= 0.75 * bestLine!.maxHeight)
          .map((s) => s.baselineY);
      } else if (span.height >= 0.75 * bestLine.maxHeight) {
        bestLine.primaryBaselines.push(span.baselineY);
      }
      if (bestLine.primaryBaselines.length > 0) {
        bestLine.baselineY = medianOf(bestLine.primaryBaselines);
      }
    } else {
      const maxH = Math.max(0, span.height);
      lines.push({
        spans: [span],
        baselineY: span.baselineY,
        top: span.top,
        bottom: spanBottom,
        height: maxH,
        maxHeight: maxH,
        primaryBaselines: [span.baselineY],
        hasRotatedSpan: spanRotated,
      });
    }
  }

  lines.sort((a, b) => a.baselineY - b.baselineY);
  return lines;
}

interface RotatedChunkContext {
  span: PdfTextSpan;
  rot: RotatedSpanInfo;
  charOffsets: number[];
}

interface RunChunk {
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

function buildChunkSliceGeometry(
  chunk: {
    charXs: number[];
    top: number;
    bottom: number;
    rotatedSpan?: RotatedChunkContext;
  },
  start: number,
  end: number,
): {
  left: number;
  top: number;
  width: number;
  height: number;
  charXs: number[];
  dirX?: number;
  dirY?: number;
  advanceOriginX?: number;
  advanceOriginY?: number;
  charOffsets?: number[];
} {
  if (chunk.rotatedSpan) {
    const { span, rot, charOffsets } = chunk.rotatedSpan;
    const wordOffsets = charOffsets.slice(start, end + 1);
    const offStart = wordOffsets[0] ?? 0;
    const offEnd = wordOffsets[wordOffsets.length - 1] ?? offStart;
    const bounds = sliceRotatedWordBounds(span, rot, offStart, offEnd);
    return {
      left: bounds.left,
      top: bounds.top,
      width: bounds.width,
      height: bounds.height,
      charXs: buildMonotonicBoundsXs(
        bounds.left,
        bounds.width,
        Math.max(1, wordOffsets.length - 1),
      ),
      dirX: rot.dirX,
      dirY: rot.dirY,
      advanceOriginX: rot.originX,
      advanceOriginY: rot.originY,
      charOffsets: wordOffsets,
    };
  }
  const wordCharXs = chunk.charXs.slice(start, end + 1);
  const left = wordCharXs[0];
  const width = Math.max(0, wordCharXs[wordCharXs.length - 1] - left);
  return {
    left,
    top: chunk.top,
    width,
    height: Math.max(0, chunk.bottom - chunk.top),
    charXs: wordCharXs,
  };
}

interface LineWordCandidateInfo {
  firstWordIdx: number;
  lastWordIdx: number;
  lastWordTrailingHyphen: boolean;
  segLeft: number;
  segRight: number;
  baselineY: number;
  lineHeight: number;
}

type PageRotation = 0 | 90 | 180 | 270;

function normalizeRotation(rot?: number): PageRotation {
  if (rot === undefined || !Number.isFinite(rot)) return 0;
  const r = ((Math.round(rot) % 360) + 360) % 360;
  if (r === 90 || r === 180 || r === 270) return r;
  return 0;
}

function unrotatedSize(W: number, H: number, rot: PageRotation): { width: number; height: number } {
  return rot === 90 || rot === 270 ? { width: H, height: W } : { width: W, height: H };
}

function toUnrotatedPoint(
  x: number,
  y: number,
  W: number,
  H: number,
  rot: PageRotation,
): { x: number; y: number } {
  switch (rot) {
    case 90:
      return { x: y, y: W - x };
    case 180:
      return { x: W - x, y: H - y };
    case 270:
      return { x: H - y, y: x };
    default:
      return { x, y };
  }
}

function fromUnrotatedPoint(
  ux: number,
  uy: number,
  W: number,
  H: number,
  rot: PageRotation,
): { x: number; y: number } {
  switch (rot) {
    case 90:
      return { x: W - uy, y: ux };
    case 180:
      return { x: W - ux, y: H - uy };
    case 270:
      return { x: uy, y: H - ux };
    default:
      return { x: ux, y: uy };
  }
}

function toUnrotatedRect(
  rect: SyncTexRect,
  W: number,
  H: number,
  rot: PageRotation,
): SyncTexRect {
  if (rot === 0) return rect;
  const p1 = toUnrotatedPoint(rect.left, rect.top, W, H, rot);
  const p2 = toUnrotatedPoint(rect.left + rect.width, rect.top + rect.height, W, H, rot);
  return {
    left: Math.min(p1.x, p2.x),
    top: Math.min(p1.y, p2.y),
    width: Math.abs(p2.x - p1.x),
    height: Math.abs(p2.y - p1.y),
  };
}

function fromUnrotatedRect(
  rect: SyncTexRect,
  W: number,
  H: number,
  rot: PageRotation,
): SyncTexRect {
  if (rot === 0) return rect;
  const p1 = fromUnrotatedPoint(rect.left, rect.top, W, H, rot);
  const p2 = fromUnrotatedPoint(rect.left + rect.width, rect.top + rect.height, W, H, rot);
  return {
    left: Math.min(p1.x, p2.x),
    top: Math.min(p1.y, p2.y),
    width: Math.abs(p2.x - p1.x),
    height: Math.abs(p2.y - p1.y),
  };
}

function fromUnrotatedCaret(
  c: PdfSyncCaret,
  W: number,
  H: number,
  rot: PageRotation,
): PdfSyncCaret {
  if (c.width !== undefined) {
    switch (rot) {
      case 90:
        return {
          x: W - c.top,
          top: c.x,
          height: c.width,
        };
      case 180:
        return {
          x: W - (c.x + c.width),
          top: H - c.top,
          width: c.width,
          height: 2,
        };
      case 270:
        return {
          x: c.top,
          top: H - (c.x + c.width),
          height: c.width,
        };
      default:
        return c;
    }
  }
  switch (rot) {
    case 90:
      return {
        x: W - (c.top + c.height),
        top: c.x,
        width: c.height,
        height: 2,
      };
    case 180:
      return {
        x: W - c.x,
        top: H - (c.top + c.height),
        height: c.height,
      };
    case 270:
      return {
        x: c.top,
        top: H - c.x,
        width: c.height,
        height: 2,
      };
    default:
      return c;
  }
}

function toUnrotatedPageData(pageData: PdfPageTextData): PdfPageTextData {
  const rot = normalizeRotation(pageData.rotation);
  if (rot === 0) return pageData;
  const W = Number.isFinite(pageData.viewportWidth) ? pageData.viewportWidth : 0;
  const H = Number.isFinite(pageData.viewportHeight) ? pageData.viewportHeight : 0;
  const { width: uW, height: uH } = unrotatedSize(W, H, rot);
  const spans: PdfTextSpan[] = pageData.spans.map((span) => {
    const r = toUnrotatedRect(span, W, H, rot);
    const defaultBx =
      rot === 90
        ? span.left + span.width * 0.2
        : rot === 270
          ? span.left + span.width * 0.8
          : span.left;
    const hasExplicitBx =
      span.baselineX !== undefined && Number.isFinite(span.baselineX);
    const bx = hasExplicitBx ? span.baselineX! : defaultBx;
    const uBase = toUnrotatedPoint(bx, span.baselineY, W, H, rot);
    const out: PdfTextSpan = {
      str: span.str,
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      baselineY: uBase.y,
      hasEOL: span.hasEOL,
    };
    if (hasExplicitBx) out.baselineX = uBase.x;
    if (
      span.dirX !== undefined &&
      span.dirY !== undefined &&
      Number.isFinite(span.dirX) &&
      Number.isFinite(span.dirY)
    ) {
      const dx = span.dirX;
      const dy = span.dirY;
      if (rot === 90) {
        out.dirX = dy;
        out.dirY = -dx;
      } else if (rot === 180) {
        out.dirX = -dx;
        out.dirY = -dy;
      } else if (rot === 270) {
        out.dirX = -dy;
        out.dirY = dx;
      }
    }
    if (span.advance !== undefined) out.advance = span.advance;
    if (span.fontName !== undefined) out.fontName = span.fontName;
    if (span.fontFamily !== undefined) out.fontFamily = span.fontFamily;
    return out;
  });
  return {
    pageNum: pageData.pageNum,
    viewportWidth: uW,
    viewportHeight: uH,
    rotation: 0,
    spans,
  };
}

export function filterDecorativePdfSpans(spans: ReadonlyArray<PdfTextSpan>): PdfTextSpan[] {
  if (!spans || spans.length === 0) return [];

  const cleaned: PdfTextSpan[] = [];
  for (const span of spans) {
    if (!span || typeof span.str !== 'string' || span.str.length === 0) continue;
    const hadNonWs = /\S/.test(span.str);
    const stripped = span.str.replace(C0_CONTROL_STRIP_RE, '');
    if (hadNonWs && stripped.length === 0) {
      // Dropped decorative glyphs such as \cancel slashes or cmex control glyphs
      continue;
    }
    cleaned.push(stripped === span.str ? span : { ...span, str: stripped });
  }

  interface FontColonStats {
    hasNonColon: boolean;
    colonEntries: Array<{ span: PdfTextSpan; index: number }>;
  }
  const fontStats = new Map<string, FontColonStats>();
  for (let i = 0; i < cleaned.length; i++) {
    const span = cleaned[i];
    if (!span.fontName) continue;
    let stats = fontStats.get(span.fontName);
    if (!stats) {
      stats = { hasNonColon: false, colonEntries: [] };
      fontStats.set(span.fontName, stats);
    }
    const trimmed = span.str.trim();
    if (!trimmed) continue;
    if (/^:+$/.test(trimmed)) {
      stats.colonEntries.push({ span, index: i });
    } else {
      stats.hasNonColon = true;
    }
  }

  const isSameTextRun = (i: number, j: number): boolean => {
    const lo = Math.min(i, j);
    const hi = Math.max(i, j);
    for (let k = lo; k < hi; k++) {
      if (cleaned[k].hasEOL) {
        return false;
      }
    }
    return true;
  };

  const hasInlineNeighbor = (span: PdfTextSpan, spanIndex: number): boolean => {
    const sLeft = span.left;
    const sRight = span.left + Math.max(0, span.width);
    for (let otherIndex = 0; otherIndex < cleaned.length; otherIndex++) {
      if (otherIndex === spanIndex) continue;
      const other = cleaned[otherIndex];
      const oTrim = other.str.trim();
      if (!oTrim || /^:+$/.test(oTrim)) continue;
      if (Math.abs(other.baselineY - span.baselineY) > 2.5) continue;
      if (!isSameTextRun(spanIndex, otherIndex)) continue;
      const oRight = other.left + Math.max(0, other.width);
      const hGap = Math.max(sLeft - oRight, other.left - sRight, 0);
      const refH = Math.max(span.height, other.height, 6);
      const maxGap = Math.min(8, Math.max(4, refH * 0.75));
      if (hGap > maxGap) continue;
      if (hGap > refH * 0.55) {
        const gapLeft = Math.min(sRight, oRight);
        const gapRight = Math.max(sLeft, other.left);
        const onRightSide = other.left >= sRight;
        const hasOtherColumnSupport = cleaned.some((p) => {
          const pTrim = p.str.trim();
          if (!pTrim || /^:+$/.test(pTrim)) return false;
          const dy = Math.abs(p.baselineY - span.baselineY);
          if (dy <= 4 || dy > 40) return false;
          const pRight = p.left + Math.max(0, p.width);
          return onRightSide ? p.left >= gapRight - 2 : pRight <= gapLeft + 2;
        });
        const hasBridgingSpan = cleaned.some((b) => {
          const bTrim = b.str.trim();
          if (!bTrim || /^:+$/.test(bTrim)) return false;
          if (Math.abs(b.baselineY - span.baselineY) > 40) return false;
          const bRight = b.left + Math.max(0, b.width);
          return b.left < gapLeft - 1 && bRight > gapRight + 1;
        });
        if (hasOtherColumnSupport && !hasBridgingSpan) {
          continue;
        }
      }
      return true;
    }
    return false;
  };

  const hasCoveringSpanAbove = (span: PdfTextSpan, maxGapBelow = 4): boolean => {
    const sLeft = span.left;
    const sRight = span.left + Math.max(0, span.width);
    return cleaned.some((other) => {
      if (other === span || /^:+$/.test(other.str.trim())) return false;
      if (span.fontName && other.fontName && span.fontName === other.fontName) {
        return false;
      }
      const oRight = other.left + Math.max(0, other.width);
      return (
        other.top < span.top - 3 &&
        other.top + Math.max(0, other.height) >= span.top - maxGapBelow &&
        other.left <= sRight + 2 &&
        oRight >= sLeft - 2
      );
    });
  };

  const isLongWaveColonRun = (span: PdfTextSpan, spanIndex: number): boolean => {
    const trimmed = span.str.trim();
    return (
      /^:{3,}$/.test(trimmed) &&
      span.height <= 8.5 &&
      !hasInlineNeighbor(span, spanIndex) &&
      hasCoveringSpanAbove(span, 8)
    );
  };

  const isHorizontallyTiledColon = (a: PdfTextSpan, b: PdfTextSpan): boolean => {
    if (a === b || a.height > 8.5 || b.height > 8.5) return false;
    if (Math.abs(a.baselineY - b.baselineY) > 1.5) return false;
    const aRight = a.left + Math.max(0, a.width);
    const bRight = b.left + Math.max(0, b.width);
    return Math.max(a.left - bRight, b.left - aRight) <= 3;
  };

  const confirmedWaveFonts = new Set<string>();
  for (const [fontName, stats] of fontStats.entries()) {
    if (/lasy/i.test(fontName)) {
      confirmedWaveFonts.add(fontName);
      continue;
    }
    if (!stats.hasNonColon && stats.colonEntries.some((e) => isLongWaveColonRun(e.span, e.index))) {
      confirmedWaveFonts.add(fontName);
      continue;
    }
    if (!stats.hasNonColon && stats.colonEntries.length >= 2) {
      let foundTiledCoveredPair = false;
      for (let i = 0; i < stats.colonEntries.length && !foundTiledCoveredPair; i++) {
        for (let j = i + 1; j < stats.colonEntries.length; j++) {
          const a = stats.colonEntries[i];
          const b = stats.colonEntries[j];
          if (
            isHorizontallyTiledColon(a.span, b.span) &&
            ((!hasInlineNeighbor(a.span, a.index) && hasCoveringSpanAbove(a.span)) ||
              (!hasInlineNeighbor(b.span, b.index) && hasCoveringSpanAbove(b.span)))
          ) {
            foundTiledCoveredPair = true;
            break;
          }
        }
      }
      if (foundTiledCoveredPair) {
        confirmedWaveFonts.add(fontName);
      }
    }
  }

  return cleaned.filter((span, spanIndex) => {
    const trimmed = span.str.trim();
    if (!/^:+$/.test(trimmed)) {
      return true;
    }
    if (span.fontName && /lasy/i.test(span.fontName)) {
      return false;
    }
    if (span.height > 8.5) {
      return true;
    }
    if (isLongWaveColonRun(span, spanIndex)) {
      return false;
    }
    if (span.fontName && confirmedWaveFonts.has(span.fontName)) {
      return false;
    }

    if (hasInlineNeighbor(span, spanIndex) || !hasCoveringSpanAbove(span)) {
      return true;
    }

    const isTiled = cleaned.some(
      (other) =>
        /^:+$/.test(other.str.trim()) &&
        isHorizontallyTiledColon(span, other) &&
        (!span.fontName || !other.fontName || span.fontName === other.fontName),
    );
    const isTwoColonWaveOnly =
      trimmed.length === 2 &&
      Boolean(span.fontName && !fontStats.get(span.fontName)?.hasNonColon);
    const isFontlessNearLongWave =
      !span.fontName &&
      cleaned.some(
        (other, otherIndex) =>
          other !== span &&
          isLongWaveColonRun(other, otherIndex) &&
          Math.abs(other.baselineY - span.baselineY) <= 10 &&
          other.left <= span.left + Math.max(0, span.width) + 4 &&
          other.left + Math.max(0, other.width) >= span.left - 4,
      );

    return !(isTiled || isTwoColonWaveOnly || isFontlessNearLongWave);
  });
}

/**
 * Group PDF text spans into visual lines and word tokens with per-character X bounds,
 * ligature expansion, column gutter detection, and cross-line hyphenation linking.
 */
export function buildPdfTextWords(pageData: PdfPageTextData): PdfWord[] {
  if (!pageData || !pageData.spans || pageData.spans.length === 0) {
    return [];
  }

  const unrot = toUnrotatedPageData(pageData);
  const filteredSpans = filterDecorativePdfSpans(unrot.spans);
  if (filteredSpans.length === 0) return [];

  const visualLines = groupSpansIntoLines(filteredSpans);
  if (visualLines.length === 0) return [];

  const words: PdfWord[] = [];
  const lineSegments: LineWordCandidateInfo[][] = [];

  for (let lineIdx = 0; lineIdx < visualLines.length; lineIdx++) {
    const line = visualLines[lineIdx];
    const lineSpans = [...line.spans].sort((a, b) => {
      if (Math.abs(a.left - b.left) > 0.2) return a.left - b.left;
      return a.top - b.top;
    });

    const chunks: RunChunk[] = [];
    let current: RunChunk | null = null;
    let sawWhitespaceSpan = false;

    for (const span of lineSpans) {
      if (span.str.trim().length === 0) {
        sawWhitespaceSpan = true;
        continue;
      }

      const { chars, charXs, rotated, charOffsets } = expandSpanChars(span);
      if (chars.length === 0) continue;

      const spanBottom = span.top + Math.max(0, span.height);
      const spanRight = span.left + Math.max(0, span.width);
      const rotatedSpan =
        rotated && charOffsets ? { span, rot: rotated, charOffsets } : undefined;

      if (current !== null) {
        const prevChunk: RunChunk = current;
        const curAvgH = prevChunk.spanCount > 0 ? prevChunk.heightSum / prevChunk.spanCount : 10;
        const avgH = Math.max(1, 0.5 * (curAvgH + Math.max(0, span.height)) || 10);
        const gap: number = span.left - prevChunk.right;
        const mergeLimit = Math.max(1.2, 0.22 * avgH);
        const overlapLimit = -Math.max(4, 0.5 * avgH);

        if (
          !rotatedSpan &&
          !prevChunk.rotatedSpan &&
          !sawWhitespaceSpan &&
          gap <= mergeLimit &&
          gap >= overlapLimit
        ) {
          const prevRight = prevChunk.charXs[prevChunk.charXs.length - 1];
          const nextLeft = charXs[0];
          const prevCharStart = prevChunk.charXs[Math.max(0, prevChunk.charXs.length - 2)];
          const joinX =
            nextLeft >= prevRight
              ? 0.5 * (prevRight + nextLeft)
              : Math.max(prevCharStart, nextLeft);

          prevChunk.charXs[prevChunk.charXs.length - 1] = joinX;
          for (let k = 1; k < charXs.length; k++) {
            const clamped = Math.max(prevChunk.charXs[prevChunk.charXs.length - 1], charXs[k]);
            prevChunk.charXs.push(clamped);
          }
          prevChunk.chars.push(...chars);
          prevChunk.top = Math.min(prevChunk.top, span.top);
          prevChunk.bottom = Math.max(prevChunk.bottom, spanBottom);
          prevChunk.right = Math.max(prevChunk.right, spanRight);
          prevChunk.heightSum += Math.max(0, span.height);
          prevChunk.spanCount += 1;
          sawWhitespaceSpan = false;
          continue;
        }

        const gutterThreshold = Math.max(24, 3.8 * avgH);
        const isGutter: boolean = gap > gutterThreshold;
        chunks.push(prevChunk);
        current = {
          chars,
          charXs,
          top: span.top,
          bottom: spanBottom,
          right: spanRight,
          heightSum: Math.max(0, span.height),
          spanCount: 1,
          gutterBefore: isGutter,
          rotatedSpan,
        };
        sawWhitespaceSpan = false;
      } else {
        current = {
          chars,
          charXs,
          top: span.top,
          bottom: spanBottom,
          right: spanRight,
          heightSum: Math.max(0, span.height),
          spanCount: 1,
          gutterBefore: false,
          rotatedSpan,
        };
        sawWhitespaceSpan = false;
      }
    }

    if (current !== null) {
      chunks.push(current);
    }

    // Split run chunks into word tokens and group into column segments on this line
    const segmentsOnLine: LineWordCandidateInfo[] = [];
    let activeSeg: LineWordCandidateInfo | null = null;
    let pendingGutter = false;

    for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
      const chunk = chunks[cIdx];
      if (chunk.gutterBefore) {
        pendingGutter = true;
        if (activeSeg !== null) {
          segmentsOnLine.push(activeSeg);
          activeSeg = null;
        }
      }

      const len = chunk.chars.length;
      const chunkHeight = Math.max(0, chunk.bottom - chunk.top);
      let tokStart = -1;
      const wordRanges: Array<[number, number]> = [];

      const isPdfWordCharAt = (idx: number): boolean => {
        if (idx < 0 || idx >= len) return false;
        return WORD_CHAR_OR_MARK_RE.test(chunk.chars[idx].char);
      };

      for (let i = 0; i < len; i++) {
        const ch = chunk.chars[i].char;

        if (WORD_CHAR_OR_MARK_RE.test(ch)) {
          if (tokStart === -1) tokStart = i;
          continue;
        }

        if (ch === "'") {
          if (tokStart !== -1 && isPdfWordCharAt(i + 1)) {
            continue;
          }
          if (tokStart !== -1) {
            wordRanges.push([tokStart, i]);
            tokStart = -1;
          }
          continue;
        }

        if (ch === '.') {
          const prevDigit = tokStart !== -1 && i > 0 && DIGIT_RE.test(chunk.chars[i - 1].char);
          const nextDigit = i + 1 < len && DIGIT_RE.test(chunk.chars[i + 1].char);
          if (prevDigit && nextDigit) {
            continue;
          }
          if (tokStart !== -1) {
            wordRanges.push([tokStart, i]);
            tokStart = -1;
          }
          continue;
        }

        if (WHITESPACE_CHAR_RE.test(ch) || PDF_SPLIT_PUNCT.has(ch) || !ALNUM_RE.test(ch)) {
          if (tokStart !== -1) {
            wordRanges.push([tokStart, i]);
            tokStart = -1;
          }
        }
      }

      if (tokStart !== -1) {
        wordRanges.push([tokStart, len]);
      }

      let chunkLastWordIdx = -1;
      let chunkLastWordEnd = -1;

      for (const [start, end] of wordRanges) {
        const rawText = chunk.chars
          .slice(start, end)
          .map((c) => c.char)
          .join('');
        const norm = normalizeMatchKey(rawText);
        if (norm.length === 0) continue;

        const geom = buildChunkSliceGeometry(chunk, start, end);
        const wordIndex = words.length;

        const wordObj: PdfWord = {
          text: rawText,
          norm,
          left: geom.left,
          top: geom.top,
          width: geom.width,
          height: geom.height,
          baselineY: line.baselineY,
          lineIndex: lineIdx,
          wordIndex,
          gutterBefore: pendingGutter,
          charXs: geom.charXs,
        };
        if (geom.charOffsets) {
          wordObj.dirX = geom.dirX;
          wordObj.dirY = geom.dirY;
          wordObj.advanceOriginX = geom.advanceOriginX;
          wordObj.advanceOriginY = geom.advanceOriginY;
          wordObj.charOffsets = geom.charOffsets;
        }
        words.push(wordObj);
        pendingGutter = false;
        chunkLastWordIdx = wordIndex;
        chunkLastWordEnd = end;

        if (activeSeg === null) {
          activeSeg = {
            firstWordIdx: wordIndex,
            lastWordIdx: wordIndex,
            lastWordTrailingHyphen: false,
            segLeft: geom.left,
            segRight: geom.left + geom.width,
            baselineY: line.baselineY,
            lineHeight: Math.max(line.height, chunkHeight, 10),
          };
        } else {
          activeSeg.lastWordIdx = wordIndex;
          activeSeg.lastWordTrailingHyphen = false;
          activeSeg.segLeft = Math.min(activeSeg.segLeft, geom.left);
          activeSeg.segRight = Math.max(activeSeg.segRight, geom.left + geom.width);
        }
      }

      // Check if chunk ends with a single true hyphen directly attached to chunkLastWordIdx
      if (activeSeg !== null && chunkLastWordIdx !== -1 && chunkLastWordEnd < len) {
        const firstAfter = chunk.chars[chunkLastWordEnd];
        if (firstAfter.isTrueHyphen) {
          let onlyTrailingSpaces = true;
          for (let k = chunkLastWordEnd + 1; k < len; k++) {
            if (!WHITESPACE_CHAR_RE.test(chunk.chars[k].char)) {
              onlyTrailingSpaces = false;
              break;
            }
          }
          if (onlyTrailingSpaces && activeSeg.lastWordIdx === chunkLastWordIdx) {
            activeSeg.lastWordTrailingHyphen = true;
          }
        }
      }
    }

    if (activeSeg !== null) {
      segmentsOnLine.push(activeSeg);
    }
    lineSegments.push(segmentsOnLine);
  }

  // Link cross-line TeX hyphenation across consecutive visual lines in the same column segment
  for (let lineIdx = 0; lineIdx + 1 < lineSegments.length; lineIdx++) {
    const segsCur = lineSegments[lineIdx];
    const segsNext = lineSegments[lineIdx + 1];
    if (segsCur.length === 0 || segsNext.length === 0) continue;

    for (const seg of segsCur) {
      if (!seg.lastWordTrailingHyphen) continue;
      const lastWord = words[seg.lastWordIdx];
      if (!lastWord || !LETTER_RE.test(lastWord.text.replace(/\p{M}+$/u, '').slice(-1))) continue;

      let targetNextSeg: LineWordCandidateInfo | null = null;
      if (segsCur.length === 1 && segsNext.length === 1) {
        targetNextSeg = segsNext[0];
      } else {
        for (const cand of segsNext) {
          const overlaps =
            cand.segLeft <= seg.segRight + 40 && cand.segRight >= seg.segLeft - 40;
          if (overlaps) {
            targetNextSeg = cand;
            break;
          }
        }
      }
      if (!targetNextSeg) continue;

      const firstNext = words[targetNextSeg.firstWordIdx];
      if (!firstNext) continue;
      if (!/^[a-z]/.test(firstNext.text)) continue;

      const yJump = firstNext.baselineY - lastWord.baselineY;
      if (yJump <= 0 || yJump > 2.2 * seg.lineHeight) continue;

      // Also skip if single-column gutter check shows huge horizontal misalignment
      if (segsCur.length === 1 && segsNext.length === 1 && firstNext.gutterBefore) continue;

      const joinedNorm = normalizeMatchKey(lastWord.text + firstNext.text);
      if (!joinedNorm) continue;

      const prefixLen = Math.max(0, lastWord.charXs.length - 1);
      lastWord.endsWithHyphen = true;
      lastWord.splitPartnerIndex = firstNext.wordIndex;
      lastWord.splitJoinedNorm = joinedNorm;
      lastWord.splitPrefixLen = prefixLen;

      firstNext.splitPartnerIndex = lastWord.wordIndex;
      firstNext.splitJoinedNorm = joinedNorm;
      firstNext.splitPrefixLen = prefixLen;
    }
  }

  return words;
}

interface MathRunChunk {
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

function appendChunkChars(
  prevChunk: {
    chars: ExpandedSpanChar[];
    charXs: number[];
    top: number;
    bottom: number;
    right: number;
    heightSum: number;
    spanCount: number;
  },
  chars: ExpandedSpanChar[],
  charXs: number[],
  span: PdfTextSpan,
): void {
  const prevRight = prevChunk.charXs[prevChunk.charXs.length - 1];
  const nextLeft = charXs[0];
  const prevCharStart = prevChunk.charXs[Math.max(0, prevChunk.charXs.length - 2)];
  const joinX =
    nextLeft >= prevRight
      ? 0.5 * (prevRight + nextLeft)
      : Math.max(prevCharStart, nextLeft);

  prevChunk.charXs[prevChunk.charXs.length - 1] = joinX;
  for (let k = 1; k < charXs.length; k++) {
    const clamped = Math.max(prevChunk.charXs[prevChunk.charXs.length - 1], charXs[k]);
    prevChunk.charXs.push(clamped);
  }
  prevChunk.chars.push(...chars);
  prevChunk.top = Math.min(prevChunk.top, span.top);
  prevChunk.bottom = Math.max(prevChunk.bottom, span.top + Math.max(0, span.height));
  prevChunk.right = Math.max(prevChunk.right, span.left + Math.max(0, span.width));
  prevChunk.heightSum += Math.max(0, span.height);
  prevChunk.spanCount += 1;
}

function buildMergedTagGroupChunk(group: ReadonlyArray<MathRunChunk>): MathRunChunk {
  const first = group[0];
  const last = group[group.length - 1];
  const mergedChars: ExpandedSpanChar[] = [...first.chars];
  const mergedCharXs: number[] = [...first.charXs];
  let top = first.top;
  let bottom = first.bottom;
  let right = first.right;
  let heightSum = first.heightSum;
  let spanCount = first.spanCount;

  for (let i = 1; i < group.length; i++) {
    const ch = group[i];
    const prevRight = mergedCharXs[mergedCharXs.length - 1];
    const nextLeft = ch.charXs[0];
    const joinX =
      nextLeft >= prevRight
        ? 0.5 * (prevRight + nextLeft)
        : Math.max(mergedCharXs[Math.max(0, mergedCharXs.length - 2)], nextLeft);
    mergedCharXs[mergedCharXs.length - 1] = joinX;
    for (let ci = 1; ci < ch.charXs.length; ci++) {
      mergedCharXs.push(Math.max(mergedCharXs[mergedCharXs.length - 1], ch.charXs[ci]));
    }
    mergedChars.push(...ch.chars);
    top = Math.min(top, ch.top);
    bottom = Math.max(bottom, ch.bottom);
    right = Math.max(right, ch.right);
    heightSum += ch.heightSum;
    spanCount += ch.spanCount;
  }

  return {
    chars: mergedChars,
    charXs: mergedCharXs,
    top,
    bottom,
    right,
    heightSum,
    spanCount,
    gutterBefore: first.gutterBefore,
    lastSpanHeight: last.lastSpanHeight,
    lastSpanBaselineY: last.lastSpanBaselineY,
    lastSpanAsciiLettersOnly: last.lastSpanAsciiLettersOnly,
  };
}

function mergeExplicitMarginTagChunks(
  chunks: MathRunChunk[],
  explicitTagLabels: ReadonlySet<string>,
): MathRunChunk[] {
  if (chunks.length < 2 || explicitTagLabels.size === 0) return chunks;
  let curChunks = chunks;

  const isContiguous = (arr: ReadonlyArray<MathRunChunk>, lo: number, hi: number): boolean => {
    for (let k = lo + 1; k <= hi; k++) {
      const gap = arr[k].charXs[0] - arr[k - 1].right;
      if (gap > 14 || gap < -6) return false;
    }
    return true;
  };

  const joinNorm = (arr: ReadonlyArray<MathRunChunk>, lo: number, hi: number): string => {
    let raw = '';
    for (let k = lo; k <= hi; k++) {
      raw += arr[k].chars.map((c) => c.char).join('').trim();
    }
    return normalizeEquationTagText(raw);
  };

  let idx = 0;
  while (idx < curChunks.length - 1) {
    let matchedEnd = -1;
    const maxEnd = Math.min(curChunks.length - 1, idx + 5);
    for (let gEnd = maxEnd; gEnd >= idx + 1; gEnd--) {
      const leftSeparated = idx === 0 || curChunks[idx].charXs[0] - curChunks[idx - 1].right >= 32;
      if (!leftSeparated) break;
      const rightSeparated =
        gEnd === curChunks.length - 1 ||
        curChunks[gEnd + 1].charXs[0] - curChunks[gEnd].right >= 32;
      if (!rightSeparated) continue;
      if (!isContiguous(curChunks, idx, gEnd)) continue;
      if (explicitTagLabels.has(joinNorm(curChunks, idx, gEnd))) {
        matchedEnd = gEnd;
        break;
      }
    }
    if (matchedEnd !== -1) {
      curChunks = [
        ...curChunks.slice(0, idx),
        buildMergedTagGroupChunk(curChunks.slice(idx, matchedEnd + 1)),
        ...curChunks.slice(matchedEnd + 1),
      ];
    }
    idx += 1;
  }

  return curChunks;
}

function detectPageColumnSplitX(
  linesSpans: ReadonlyArray<ReadonlyArray<{ left: number; right: number; text: string }>>,
  viewportWidth: number,
  explicitTagLabels?: ReadonlySet<string>,
): number | null {
  if (!Number.isFinite(viewportWidth) || viewportWidth < 200 || linesSpans.length === 0) {
    return null;
  }

  interface HorizBar {
    left: number;
    right: number;
    center: number;
    isPureTag: boolean;
    hasMathRel: boolean;
    prevGap: number;
    nextGap: number;
  }

  const isPureTagText = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (/^\(\d+(?:\.\d+)*[a-z]?\)$/i.test(trimmed)) return true;
    return Boolean(
      explicitTagLabels &&
        explicitTagLabels.size > 0 &&
        explicitTagLabels.has(normalizeEquationTagText(trimmed)),
    );
  };

  const hasRelationSymbol = (raw: string): boolean => {
    for (const ch of raw) {
      const folded = foldMathChar(ch);
      if (RELATION_SYMBOLS.has(folded) || RELATION_SYMBOLS.has(ch)) {
        return true;
      }
    }
    return false;
  };

  const allLinesBars: HorizBar[][] = [];
  for (const lineItems of linesSpans) {
    const sorted = lineItems
      .filter((it) => it.text.trim().length > 0 && Number.isFinite(it.left) && Number.isFinite(it.right))
      .sort((a, b) => a.left - b.left);
    if (sorted.length === 0) continue;

    const merged: Array<{ left: number; right: number; text: string }> = [];
    for (const it of sorted) {
      const itRight = Math.max(it.left, it.right);
      const prev = merged[merged.length - 1];
      if (prev && it.left - prev.right <= 8) {
        prev.right = Math.max(prev.right, itRight);
        prev.text += it.text.trim();
      } else {
        merged.push({ left: it.left, right: itRight, text: it.text.trim() });
      }
    }

    const bars: HorizBar[] = merged.map((m, idx) => ({
      left: m.left,
      right: m.right,
      center: (m.left + m.right) * 0.5,
      isPureTag: isPureTagText(m.text),
      hasMathRel: hasRelationSymbol(m.text),
      prevGap: idx > 0 ? m.left - merged[idx - 1].right : Number.POSITIVE_INFINITY,
      nextGap: idx + 1 < merged.length ? merged[idx + 1].left - m.right : Number.POSITIVE_INFINITY,
    }));
    allLinesBars.push(bars);
  }

  if (allLinesBars.length === 0) {
    return null;
  }

  const mid = viewportWidth * 0.5;
  const bandLo = viewportWidth * 0.36;
  const bandHi = viewportWidth * 0.64;
  const candXs: number[] = [];
  const addCandidateX = (x: number): void => {
    if (!Number.isFinite(x) || x < bandLo || x > bandHi) return;
    if (candXs.some((existing) => Math.abs(existing - x) < 0.5)) return;
    candXs.push(x);
  };
  addCandidateX(mid);

  const lineCrossesX = (bars: ReadonlyArray<HorizBar>, x: number): boolean => {
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      if (b.left < x && b.right > x) return true;
      if (i > 0 && bars[i - 1].right <= x && b.left >= x && b.left - bars[i - 1].right < 10) {
        return true;
      }
    }
    return false;
  };

  for (const bars of allLinesBars) {
    for (let i = 1; i < bars.length; i++) {
      const gStart = bars[i - 1].right;
      const gEnd = bars[i].left;
      const w = gEnd - gStart;
      if (w >= 10 && gEnd >= bandLo && gStart <= bandHi) {
        addCandidateX(
          w >= 20 ? Math.max(gStart + 10, Math.min(gEnd - 10, mid)) : (gStart + gEnd) * 0.5,
        );
      }
    }
  }

  const nonMidIntervals: Array<{ left: number; right: number }> = [];
  for (const bars of allLinesBars) {
    if (lineCrossesX(bars, mid)) continue;
    for (const b of bars) {
      nonMidIntervals.push({ left: b.left, right: b.right });
    }
  }
  nonMidIntervals.sort((a, b) => a.left - b.left);
  const mergedNonMid: Array<{ left: number; right: number }> = [];
  for (const iv of nonMidIntervals) {
    const prev = mergedNonMid[mergedNonMid.length - 1];
    if (prev && iv.left <= prev.right) {
      prev.right = Math.max(prev.right, iv.right);
    } else {
      mergedNonMid.push({ left: iv.left, right: iv.right });
    }
  }
  for (let i = 1; i < mergedNonMid.length; i++) {
    const gStart = mergedNonMid[i - 1].right;
    const gEnd = mergedNonMid[i].left;
    const w = gEnd - gStart;
    if (w >= 10 && gEnd >= bandLo && gStart <= bandHi) {
      addCandidateX(
        w >= 20 ? Math.max(gStart + 10, Math.min(gEnd - 10, mid)) : (gStart + gEnd) * 0.5,
      );
    }
  }

  const isNearInnerSplit = (b: HorizBar): boolean =>
    b.isPureTag &&
    Math.min(b.prevGap, b.nextGap) >= 12 &&
    Math.max(b.prevGap, b.nextGap) >= 20 &&
    b.left >= viewportWidth * 0.32 &&
    b.right <= viewportWidth * 0.68;

  const isCenteredNonMathHeader = (bars: ReadonlyArray<HorizBar>): boolean => {
    if (bars.length !== 1) return false;
    const b = bars[0];
    return (
      !b.hasMathRel &&
      b.right - b.left <= viewportWidth * 0.4 &&
      Math.abs(b.center - mid) <= viewportWidth * 0.08
    );
  };

  let bestWinner: {
    x: number;
    bodyCrossingLines: number;
    crossingLines: number;
    twoSidedLines: number;
    midDist: number;
    effGap: number;
  } | null = null;

  for (const candX of candXs) {
    let bodyCrossingLines = 0;
    let crossingLines = 0;
    let wideSpanningCrossings = 0;
    let crossingHasMathRel = false;
    let cleanLines = 0;
    let cleanMinLeft = Number.POSITIVE_INFINITY;
    let cleanMaxRight = Number.NEGATIVE_INFINITY;
    let minCleanGap = Number.POSITIVE_INFINITY;
    let hasLeftBody = false;
    let hasRightBody = false;
    const cleanBarsList: HorizBar[][] = [];

    for (const bars of allLinesBars) {
      if (lineCrossesX(bars, candX)) {
        crossingLines += 1;
        if (!isCenteredNonMathHeader(bars)) {
          bodyCrossingLines += 1;
        }
        for (let i = 0; i < bars.length; i++) {
          const b = bars[i];
          const spansDirectly = b.left < candX && b.right > candX;
          const bridgesTightGap =
            (i > 0 && bars[i - 1].right <= candX && b.left >= candX && b.left - bars[i - 1].right < 10) ||
            (i + 1 < bars.length &&
              b.right <= candX &&
              bars[i + 1].left >= candX &&
              bars[i + 1].left - b.right < 10);
          if (
            spansDirectly &&
            b.left < viewportWidth * 0.35 &&
            b.right > viewportWidth * 0.65 &&
            b.right - b.left > viewportWidth * 0.4
          ) {
            wideSpanningCrossings += 1;
          }
          if ((spansDirectly || bridgesTightGap) && b.hasMathRel) {
            crossingHasMathRel = true;
          }
        }
        continue;
      }

      cleanLines += 1;
      cleanBarsList.push(bars);
      for (const b of bars) {
        cleanMinLeft = Math.min(cleanMinLeft, b.left);
        cleanMaxRight = Math.max(cleanMaxRight, b.right);
        if (b.isPureTag) continue;
        if (b.center < candX && b.left < viewportWidth * 0.45) hasLeftBody = true;
        if (b.center >= candX && b.right > viewportWidth * 0.55) hasRightBody = true;
      }
      const leftBars = bars.filter((b) => b.right <= candX);
      const rightBars = bars.filter((b) => b.left >= candX);
      if (leftBars.length > 0 && rightBars.length > 0) {
        minCleanGap = Math.min(minCleanGap, rightBars[0].left - leftBars[leftBars.length - 1].right);
      }
    }

    if (cleanLines === 0 || !hasLeftBody || !hasRightBody) {
      continue;
    }
    if (
      cleanLines < 2 &&
      minCleanGap < 14 &&
      cleanMaxRight - cleanMinLeft < viewportWidth * 0.4
    ) {
      continue;
    }

    let twoSidedLines = 0;
    let hasInnerMarginTag = false;
    for (const bars of cleanBarsList) {
      const leftBars = bars.filter((b) => b.center < candX);
      const rightBars = bars.filter((b) => b.center >= candX);
      const leftHasBody = leftBars.some((b) => !b.isPureTag);
      const rightHasBody = rightBars.some((b) => !b.isPureTag);
      if (
        (leftHasBody && (rightHasBody || rightBars.some(isNearInnerSplit))) ||
        (rightHasBody && (leftHasBody || leftBars.some(isNearInnerSplit)))
      ) {
        twoSidedLines += 1;
      }
      for (let i = 0; i < bars.length; i++) {
        const b = bars[i];
        if (!b.isPureTag || Math.min(b.prevGap, b.nextGap) < 12 || Math.max(b.prevGap, b.nextGap) < 20) continue;
        const bodyBefore = bars.slice(0, i).some((o) => !o.isPureTag);
        const bodyAfter = bars.slice(i + 1).some((o) => !o.isPureTag);
        const oppositeHasBody = b.center < candX ? rightHasBody || hasRightBody : leftHasBody || hasLeftBody;
        if (
          (bodyBefore && bodyAfter) ||
          (b.left >= viewportWidth * 0.32 && b.right <= viewportWidth * 0.68 && oppositeHasBody)
        ) {
          hasInnerMarginTag = true;
        }
      }
    }

    const accepted =
      (hasInnerMarginTag && (wideSpanningCrossings === 0 || twoSidedLines >= 1)) ||
      (twoSidedLines > wideSpanningCrossings &&
        (twoSidedLines >= 2 ||
          crossingLines === 0 ||
          (wideSpanningCrossings === 0 && cleanLines > crossingLines && !crossingHasMathRel)));
    if (!accepted) {
      continue;
    }

    const midDist = Math.abs(candX - mid);
    const effGap = Number.isFinite(minCleanGap) ? minCleanGap : 0;
    const isBetter =
      bestWinner === null ||
      bodyCrossingLines < bestWinner.bodyCrossingLines ||
      (bodyCrossingLines === bestWinner.bodyCrossingLines &&
        (twoSidedLines > bestWinner.twoSidedLines ||
          (twoSidedLines === bestWinner.twoSidedLines &&
            (midDist < bestWinner.midDist - 1e-6 ||
              (Math.abs(midDist - bestWinner.midDist) <= 1e-6 &&
                (crossingLines < bestWinner.crossingLines ||
                  (crossingLines === bestWinner.crossingLines && effGap > bestWinner.effGap)))))));
    if (isBetter) {
      bestWinner = { x: candX, bodyCrossingLines, crossingLines, twoSidedLines, midDist, effGap };
    }
  }

  return bestWinner ? bestWinner.x : null;
}

/**
 * Tokenize PDF text spans for mathematical formulas, preserving atomic variables,
 * Greek letters, math operators/relations, and right/left equation tags without
 * merging bases with sub/superscripts.
 */
export function buildPdfMathTokens(
  pageData: PdfPageTextData,
  displayMathContext = false,
  opts?: BuildPdfMathTokenOptions,
): PdfMathToken[] {
  if (!pageData || !pageData.spans || pageData.spans.length === 0) {
    return [];
  }

  const unrot = toUnrotatedPageData(pageData);
  const filteredSpans = filterDecorativePdfSpans(unrot.spans);
  if (filteredSpans.length === 0) return [];

  const visualLines = groupSpansIntoLines(filteredSpans);
  if (visualLines.length === 0) return [];

  const allowTags = opts?.allowEquationTags ?? true;
  const allowIsolatedTags =
    (opts?.allowIsolatedMarginTags ?? allowTags) && allowTags && displayMathContext;
  const literalParenTags = opts?.literalParenTags;
  const multiChunkLiteralParenTags = opts?.multiChunkLiteralParenTags;
  const explicitTagLabels = opts?.explicitTagLabels;
  const tokens: PdfMathToken[] = [];
  interface TagCandidateInfo {
    trimStart: number;
    trimEnd: number;
    rawTrimmed: string;
    isCustomTag: boolean;
    chunkLeft: number;
    chunkRight: number;
    multiChunkSeparated: boolean;
  }
  interface ColumnSliceState {
    colId: 0 | 1;
    chunks: MathRunChunk[];
    tagInfos: Array<TagCandidateInfo | null>;
    tagIndices: Set<number>;
  }
  const confirmedTagMarginsByCol: [
    Array<{ left: number; right: number }>,
    Array<{ left: number; right: number }>,
  ] = [[], []];
  interface LineBodyBound {
    colId: 0 | 1;
    baselineY: number;
    minLeft: number;
    maxRight: number;
    isWideProse: boolean;
  }
  const bodySegmentsByLine: LineBodyBound[][] = [];

  const getTagCandidateInfo = (
    chunk: MathRunChunk,
    chunks: ReadonlyArray<MathRunChunk>,
    cIdx: number,
    sliceBoundaryOpts?: { colId: 0 | 1; prevOuterRight?: number; nextOuterLeft?: number },
  ): TagCandidateInfo | null => {
    const len = chunk.chars.length;
    let trimStart = 0;
    while (trimStart < len && WHITESPACE_CHAR_RE.test(chunk.chars[trimStart].char)) trimStart++;
    let trimEnd = len;
    while (trimEnd > trimStart && WHITESPACE_CHAR_RE.test(chunk.chars[trimEnd - 1].char)) trimEnd--;
    const rawTrimmed = chunk.chars
      .slice(trimStart, trimEnd)
      .map((c) => c.char)
      .join('');
    const isNumericTag = /^\(\d+(?:\.\d+)*[a-z]?\)$/i.test(rawTrimmed);
    const isCustomTag =
      !isNumericTag &&
      Boolean(
        explicitTagLabels &&
          explicitTagLabels.size > 0 &&
          explicitTagLabels.has(normalizeEquationTagText(rawTrimmed)),
      );
    if (!isNumericTag && !isCustomTag) {
      return null;
    }
    const chunkLeft = chunk.charXs[trimStart] ?? chunk.charXs[0];
    const chunkRight = chunk.charXs[trimEnd] ?? chunk.right;
    const leftGap = cIdx > 0 ? chunkLeft - chunks[cIdx - 1].right : Number.POSITIVE_INFINITY;
    const rightGap =
      cIdx + 1 < chunks.length ? chunks[cIdx + 1].charXs[0] - chunkRight : Number.POSITIVE_INFINITY;
    const isInnerMarginTagPos =
      Number.isFinite(unrot.viewportWidth) &&
      unrot.viewportWidth >= 200 &&
      chunkLeft >= unrot.viewportWidth * 0.32 &&
      chunkRight <= unrot.viewportWidth * 0.68;
    const crossColRightOuter =
      sliceBoundaryOpts?.colId === 0 &&
      cIdx === chunks.length - 1 &&
      sliceBoundaryOpts.nextOuterLeft !== undefined &&
      isInnerMarginTagPos &&
      leftGap >= 12 &&
      sliceBoundaryOpts.nextOuterLeft - chunkRight >= 32;
    const crossColLeftOuter =
      sliceBoundaryOpts?.colId === 1 &&
      cIdx === 0 &&
      sliceBoundaryOpts.prevOuterRight !== undefined &&
      isInnerMarginTagPos &&
      rightGap >= 12 &&
      chunkLeft - sliceBoundaryOpts.prevOuterRight >= 32;
    const multiChunkSeparated =
      chunks.length >= 2 &&
      ((cIdx === chunks.length - 1 && leftGap >= 32) ||
        (cIdx === 0 && rightGap >= 32) ||
        (leftGap >= 32 && rightGap >= 32) ||
        (cIdx > 0 &&
          cIdx < chunks.length - 1 &&
          isInnerMarginTagPos &&
          Math.max(leftGap, rightGap) >= 32 &&
          Math.min(leftGap, rightGap) >= 12) ||
        crossColRightOuter ||
        crossColLeftOuter);
    return {
      trimStart,
      trimEnd,
      rawTrimmed,
      isCustomTag,
      chunkLeft,
      chunkRight,
      multiChunkSeparated,
    };
  };

  // Pass 1a: Build raw chunks per visual line so column structure can be detected page-wide.
  const rawChunksByLine: MathRunChunk[][] = [];
  for (let lineIdx = 0; lineIdx < visualLines.length; lineIdx++) {
    const line = visualLines[lineIdx];
    const lineSpans = [...line.spans].sort((a, b) => {
      if (Math.abs(a.left - b.left) > 0.2) return a.left - b.left;
      return a.top - b.top;
    });

    const rawChunks: MathRunChunk[] = [];
    let current: MathRunChunk | null = null;
    let sawWhitespaceSpan = false;

    for (const span of lineSpans) {
      const spanTrimmed = span.str.trim();
      if (spanTrimmed.length === 0) {
        sawWhitespaceSpan = true;
        continue;
      }

      const { chars, charXs, rotated, charOffsets } = expandSpanChars(span);
      if (chars.length === 0) continue;

      const spanHeight = Math.max(0, span.height);
      const spanBottom = span.top + spanHeight;
      const spanRight = span.left + Math.max(0, span.width);
      const curAsciiOnly = ASCII_LETTER_ONLY_SPAN_RE.test(span.str);
      const curStartsUpper = /^[A-Z]/.test(span.str);
      const rotatedSpan =
        rotated && charOffsets ? { span, rot: rotated, charOffsets } : undefined;

      if (current !== null) {
        const prevChunk: MathRunChunk = current;
        const curAvgH = prevChunk.spanCount > 0 ? prevChunk.heightSum / prevChunk.spanCount : 10;
        const avgH = Math.max(1, 0.5 * (curAvgH + spanHeight) || 10);
        const gap = span.left - prevChunk.right;
        const mergeLimit = Math.max(0.9, 0.18 * avgH);
        const overlapLimit = -Math.max(4, 0.5 * avgH);
        const sameHeightBand =
          prevChunk.lastSpanHeight > 0 &&
          spanHeight > 0 &&
          Math.min(prevChunk.lastSpanHeight, spanHeight) >
            0.78 * Math.max(prevChunk.lastSpanHeight, spanHeight);
        const sameBaseline = Math.abs(span.baselineY - prevChunk.lastSpanBaselineY) <= 1.8;

        if (
          !rotatedSpan &&
          !prevChunk.rotatedSpan &&
          !sawWhitespaceSpan &&
          gap <= mergeLimit &&
          gap >= overlapLimit &&
          sameHeightBand &&
          sameBaseline &&
          prevChunk.lastSpanAsciiLettersOnly &&
          curAsciiOnly &&
          !curStartsUpper
        ) {
          appendChunkChars(prevChunk, chars, charXs, span);
          prevChunk.lastSpanHeight = spanHeight;
          prevChunk.lastSpanBaselineY = span.baselineY;
          prevChunk.lastSpanAsciiLettersOnly = curAsciiOnly;
          sawWhitespaceSpan = false;
          continue;
        }

        const gutterThreshold = Math.max(24, 3.8 * avgH);
        rawChunks.push(prevChunk);
        current = {
          chars,
          charXs,
          top: span.top,
          bottom: spanBottom,
          right: spanRight,
          heightSum: spanHeight,
          spanCount: 1,
          gutterBefore: gap > gutterThreshold,
          lastSpanHeight: spanHeight,
          lastSpanBaselineY: span.baselineY,
          lastSpanAsciiLettersOnly: curAsciiOnly,
          rotatedSpan,
        };
        sawWhitespaceSpan = false;
      } else {
        current = {
          chars,
          charXs,
          top: span.top,
          bottom: spanBottom,
          right: spanRight,
          heightSum: spanHeight,
          spanCount: 1,
          gutterBefore: false,
          lastSpanHeight: spanHeight,
          lastSpanBaselineY: span.baselineY,
          lastSpanAsciiLettersOnly: curAsciiOnly,
          rotatedSpan,
        };
        sawWhitespaceSpan = false;
      }
    }

    if (current !== null) {
      rawChunks.push(current);
    }
    rawChunksByLine.push(rawChunks);
  }

  const colSplitX = detectPageColumnSplitX(
    rawChunksByLine.map((lineChunks) =>
      lineChunks.map((ch) => ({
        left: ch.charXs[0] ?? ch.right,
        right: ch.right,
        text: ch.chars.map((c) => c.char).join(''),
      })),
    ),
    unrot.viewportWidth,
    explicitTagLabels,
  );

  // Split each line into column slices, merge multi-span explicit tags within each column,
  // and gather non-tag body left edges per column to disambiguate flalign vs leqno.
  const preSlicesByLine: Array<
    Array<{
      colId: 0 | 1;
      chunks: MathRunChunk[];
      tagInfos: Array<TagCandidateInfo | null>;
      sliceBoundary?: { colId: 0 | 1; prevOuterRight?: number; nextOuterLeft?: number };
    }>
  > = [];
  const bodyEdgesByCol: [
    Array<{ lineIdx: number; left: number }>,
    Array<{ lineIdx: number; left: number }>,
  ] = [[], []];

  for (let lineIdx = 0; lineIdx < rawChunksByLine.length; lineIdx++) {
    const rawChunks = rawChunksByLine[lineIdx];
    const lineSlices: Array<{
      colId: 0 | 1;
      chunks: MathRunChunk[];
      tagInfos: Array<TagCandidateInfo | null>;
      sliceBoundary?: { colId: 0 | 1; prevOuterRight?: number; nextOuterLeft?: number };
    }> = [];

    const pushSlice = (
      colId: 0 | 1,
      rawSlice: MathRunChunk[],
      sliceBoundaryOpts?: { colId: 0 | 1; prevOuterRight?: number; nextOuterLeft?: number },
    ): void => {
      if (rawSlice.length === 0) return;
      const chunks =
        allowTags && explicitTagLabels && explicitTagLabels.size > 0 && rawSlice.length >= 2
          ? mergeExplicitMarginTagChunks(rawSlice, explicitTagLabels)
          : rawSlice;
      const tagInfos = chunks.map((ch, cIdx) =>
        getTagCandidateInfo(ch, chunks, cIdx, sliceBoundaryOpts),
      );
      lineSlices.push({ colId, chunks, tagInfos, sliceBoundary: sliceBoundaryOpts });
      for (let m = 0; m < chunks.length; m++) {
        const isPotentialSeparatedTag =
          chunks.length === 1 ? tagInfos[0] !== null : Boolean(tagInfos[m]?.multiChunkSeparated);
        if (!isPotentialSeparatedTag) {
          bodyEdgesByCol[colId].push({
            lineIdx,
            left: chunks[m].charXs[0] ?? chunks[m].right,
          });
        }
      }
    };

    if (colSplitX !== null) {
      const leftChunks: MathRunChunk[] = [];
      const rightChunks: MathRunChunk[] = [];
      for (const ch of rawChunks) {
        const chLeft = ch.charXs[0] ?? ch.right;
        const chCenter = (chLeft + ch.right) * 0.5;
        if (chCenter < colSplitX) leftChunks.push(ch);
        else rightChunks.push(ch);
      }
      const nextOuterLeft =
        rightChunks.length > 0 ? (rightChunks[0].charXs[0] ?? rightChunks[0].right) : undefined;
      const prevOuterRight =
        leftChunks.length > 0 ? leftChunks[leftChunks.length - 1].right : undefined;
      pushSlice(0, leftChunks, { colId: 0, nextOuterLeft });
      pushSlice(1, rightChunks, { colId: 1, prevOuterRight });
    } else {
      pushSlice(0, rawChunks);
    }

    preSlicesByLine.push(lineSlices);
  }

  // Pass 1b: Identify equation tags and column-local body bounds independently per slice.
  const colSlicesByLine: ColumnSliceState[][] = [];
  for (let lineIdx = 0; lineIdx < visualLines.length; lineIdx++) {
    const line = visualLines[lineIdx];
    const lineStates: ColumnSliceState[] = [];
    const colBounds: LineBodyBound[] = [];

    for (const slice of preSlicesByLine[lineIdx]) {
      const { colId, chunks, tagInfos, sliceBoundary } = slice;
      const tagIndices = new Set<number>();

      const hasRightTagInSameColumn = (leftIdx: number): boolean => {
        const leftTag = tagInfos[leftIdx];
        if (!leftTag) return false;
        const leftSharesBodyEdge = bodyEdgesByCol[colId].some(
          (b) => b.lineIdx !== lineIdx && Math.abs(b.left - leftTag.chunkLeft) <= 16,
        );

        for (let k = leftIdx + 1; k < chunks.length; k++) {
          const rightTag = tagInfos[k];
          if (!rightTag?.multiChunkSeparated) continue;
          let sameCol = true;
          let prevBodyRight: number | null = null;
          let bodyMinLeft = Number.POSITIVE_INFINITY;
          let bodyMaxRight = Number.NEGATIVE_INFINITY;
          for (let m = leftIdx + 1; m < k; m++) {
            if (tagInfos[m]?.multiChunkSeparated) continue;
            const mLeft = chunks[m].charXs[0] ?? chunks[m].right;
            if (prevBodyRight !== null && mLeft - prevBodyRight > 36) {
              sameCol = false;
              break;
            }
            bodyMinLeft = Math.min(bodyMinLeft, mLeft);
            bodyMaxRight = Math.max(bodyMaxRight, chunks[m].right);
            prevBodyRight = chunks[m].right;
          }
          if (!sameCol || prevBodyRight === null) continue;

          if (Number.isFinite(unrot.viewportWidth) && unrot.viewportWidth > 0) {
            const W = unrot.viewportWidth;
            const leftLower = leftTag.rawTrimmed.toLowerCase();
            const leftIsLiteral = Boolean(
              literalParenTags?.has(leftLower) || multiChunkLiteralParenTags?.has(leftLower),
            );
            if (colSplitX === null) {
              const leftGap = bodyMinLeft - leftTag.chunkRight;
              const rightGap = rightTag.chunkLeft - bodyMaxRight;
              const rightColLeqno =
                rightTag.chunkLeft > W * 0.5 && rightTag.chunkRight < W * 0.65;
              const innerLeftVsRightBody =
                leftTag.chunkLeft >= W * 0.32 &&
                leftTag.chunkRight <= W * 0.52 &&
                bodyMinLeft > W * 0.52;
              const leftColVsIsolatedRightTag =
                bodyMaxRight < W * 0.48 &&
                rightTag.chunkLeft > W * 0.55 &&
                rightGap > W * 0.35 &&
                rightGap >= 2.0 * Math.max(leftGap, 1) &&
                !leftIsLiteral &&
                !leftSharesBodyEdge;
              const isolatedLeftTagVsRightCol =
                leftTag.chunkRight < W * 0.45 &&
                bodyMinLeft > W * 0.52 &&
                leftGap > W * 0.35 &&
                leftGap >= 2.0 * Math.max(rightGap, 1) &&
                !leftIsLiteral &&
                !leftSharesBodyEdge;
              if (
                rightColLeqno ||
                innerLeftVsRightBody ||
                leftColVsIsolatedRightTag ||
                isolatedLeftTagVsRightCol
              ) {
                continue;
              }
            } else {
              const innerMarginForPrevCol =
                colId === 1 &&
                leftIdx === 0 &&
                sliceBoundary?.prevOuterRight !== undefined &&
                leftTag.chunkLeft >= W * 0.32 &&
                leftTag.chunkRight <= W * 0.68 &&
                rightTag.chunkLeft > W * 0.68 &&
                !leftIsLiteral &&
                !leftSharesBodyEdge;
              const outerLeftVsInnerMarginForNextCol =
                colId === 0 &&
                leftIdx === 0 &&
                sliceBoundary?.nextOuterLeft !== undefined &&
                leftTag.chunkRight < W * 0.32 &&
                rightTag.chunkLeft >= W * 0.32 &&
                rightTag.chunkRight <= W * 0.68 &&
                !leftIsLiteral &&
                !leftSharesBodyEdge;
              if (innerMarginForPrevCol || outerLeftVsInnerMarginForNextCol) {
                continue;
              }
            }
          }

          return true;
        }
        return false;
      };

      if (allowTags && chunks.length >= 2) {
        for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
          const ti = tagInfos[cIdx];
          if (!ti || !ti.multiChunkSeparated) continue;
          const atColumnLeftEdge =
            cIdx === 0 || (chunks[cIdx].charXs[0] ?? chunks[cIdx].right) - chunks[cIdx - 1].right > 36;
          const tiLower = ti.rawTrimmed.toLowerCase();
          if (
            atColumnLeftEdge &&
            hasRightTagInSameColumn(cIdx) &&
            (ti.isCustomTag ||
              literalParenTags?.has(tiLower) ||
              multiChunkLiteralParenTags?.has(tiLower))
          ) {
            continue;
          }
          tagIndices.add(cIdx);
          confirmedTagMarginsByCol[colId].push({ left: ti.chunkLeft, right: ti.chunkRight });
        }
      }

      lineStates.push({ colId, chunks, tagInfos, tagIndices });

      let segMinLeft = Number.POSITIVE_INFINITY;
      let segMaxRight = Number.NEGATIVE_INFINITY;
      let segLongWordCount = 0;
      let segHasRel = false;
      let segHasBodyChunk = false;
      let prevSegRight: number | null = null;

      const flushColBound = (): void => {
        if (segHasBodyChunk && Number.isFinite(segMinLeft) && Number.isFinite(segMaxRight)) {
          const segW = segMaxRight - segMinLeft;
          const isWideProse =
            Number.isFinite(unrot.viewportWidth) &&
            unrot.viewportWidth > 0 &&
            segW > unrot.viewportWidth * 0.3 &&
            segLongWordCount >= 4 &&
            !segHasRel;
          colBounds.push({
            colId,
            baselineY: line.baselineY,
            minLeft: segMinLeft,
            maxRight: segMaxRight,
            isWideProse,
          });
        }
        segMinLeft = Number.POSITIVE_INFINITY;
        segMaxRight = Number.NEGATIVE_INFINITY;
        segLongWordCount = 0;
        segHasRel = false;
        segHasBodyChunk = false;
      };

      for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
        if (tagIndices.has(cIdx)) continue;
        if (chunks.length === 1 && tagInfos[0] !== null) continue;
        const ch = chunks[cIdx];
        const chLeft = ch.charXs[0] ?? ch.right;
        if (prevSegRight !== null && chLeft - prevSegRight > 36) {
          flushColBound();
        }
        segHasBodyChunk = true;
        segMinLeft = Math.min(segMinLeft, chLeft);
        segMaxRight = Math.max(segMaxRight, ch.right);
        prevSegRight = ch.right;
        const rawStr = ch.chars.map((c) => foldMathChar(c.char)).join('');
        for (const rel of RELATION_SYMBOLS) {
          if (rawStr.includes(rel)) {
            segHasRel = true;
            break;
          }
        }
        const wordsInChunk = rawStr.match(/[A-Za-z]{3,}/g);
        if (wordsInChunk) {
          segLongWordCount += wordsInChunk.length;
        }
      }
      flushColBound();
    }

    colSlicesByLine.push(lineStates);
    bodySegmentsByLine.push(colBounds);
  }

  for (let lineIdx = 0; lineIdx < visualLines.length; lineIdx++) {
    const line = visualLines[lineIdx];
    let pendingGutter = false;

    for (const slice of colSlicesByLine[lineIdx]) {
      const { colId, chunks, tagInfos, tagIndices } = slice;
      const confirmedMargins = confirmedTagMarginsByCol[colId];
      const hasViewportW = Number.isFinite(unrot.viewportWidth) && unrot.viewportWidth > 0;
      const colStart = colSplitX !== null && colId === 1 ? colSplitX : 0;
      const colEnd =
        colSplitX !== null
          ? colId === 0
            ? colSplitX
            : hasViewportW
              ? unrot.viewportWidth
              : colSplitX
          : hasViewportW
            ? unrot.viewportWidth
            : 0;
      const colSpan = Math.max(0, colEnd - colStart);

      for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
        const chunk = chunks[cIdx];
        if (chunk.gutterBefore) {
          pendingGutter = true;
        }

        const len = chunk.chars.length;
        const chunkHeight = Math.max(0, chunk.bottom - chunk.top);

        // Equation number tags like (1), (2), (3a), (2.1), or explicit \tag labels horizontally separated from formula body
        const tagInfo = tagInfos[cIdx];
        if (tagInfo && allowTags) {
          let separatedOnLine = false;
          if (chunks.length >= 2) {
            separatedOnLine = tagIndices.has(cIdx);
          } else if (allowIsolatedTags) {
            const rawLower = tagInfo.rawTrimmed.toLowerCase();
            const isLiteralInSource = Boolean(literalParenTags?.has(rawLower));
            const inRightMargin =
              colSpan > 0 && tagInfo.chunkLeft > colStart + colSpan * 0.65;
            const inLeftMargin =
              colSpan > 0 && tagInfo.chunkRight < colStart + colSpan * 0.35;
            const matchesConfirmedMargin = confirmedMargins.some(
              (m) =>
                Math.abs(tagInfo.chunkLeft - m.left) <= 12 ||
                Math.abs(tagInfo.chunkRight - m.right) <= 12,
            );
            const nearbyFormulaBounds: LineBodyBound[] = [];
            for (let otherIdx = 0; otherIdx < bodySegmentsByLine.length; otherIdx++) {
              if (otherIdx === lineIdx) continue;
              for (const b of bodySegmentsByLine[otherIdx]) {
                if (colSplitX !== null && b.colId !== colId) continue;
                if (!b.isWideProse && Math.abs(b.baselineY - line.baselineY) <= 80) {
                  nearbyFormulaBounds.push(b);
                }
              }
            }
            const overlapsNearbyFormula = nearbyFormulaBounds.some(
              (b) => b.minLeft < tagInfo.chunkRight + 24 && b.maxRight > tagInfo.chunkLeft - 24,
            );
            const inLocalRightMargin =
              !overlapsNearbyFormula &&
              nearbyFormulaBounds.some(
                (b) =>
                  tagInfo.chunkLeft - b.maxRight >= 32 &&
                  tagInfo.chunkLeft - b.minLeft <= 320,
              );
            const inLocalLeftMargin =
              !overlapsNearbyFormula &&
              nearbyFormulaBounds.some(
                (b) =>
                  b.minLeft - tagInfo.chunkRight >= 32 &&
                  b.maxRight - tagInfo.chunkRight <= 320,
              );
            const sharesLeftFormulaEdge =
              !matchesConfirmedMargin &&
              nearbyFormulaBounds.some(
                (b) =>
                  b.minLeft <= tagInfo.chunkRight + 16 &&
                  b.maxRight >= tagInfo.chunkLeft - 24,
              );
            separatedOnLine =
              matchesConfirmedMargin ||
              (!isLiteralInSource &&
                (inRightMargin ||
                  inLocalRightMargin ||
                  ((inLeftMargin || inLocalLeftMargin) && !sharesLeftFormulaEdge)));
          }

          if (separatedOnLine) {
            const tagCharXs = chunk.chars.length > 0
              ? chunk.charXs.slice(tagInfo.trimStart, tagInfo.trimEnd + 1)
              : [];
            const left = tagCharXs[0];
            const width = Math.max(0, tagCharXs[tagCharXs.length - 1] - left);
            tokens.push({
              text: tagInfo.rawTrimmed,
              norm: tagInfo.isCustomTag
                ? normalizeEquationTagText(tagInfo.rawTrimmed)
                : tagInfo.rawTrimmed.replace(/[()]/g, '').toLowerCase(),
              rawSym: tagInfo.rawTrimmed,
              isEquationTag: true,
              left,
              top: chunk.top,
              width,
              height: chunkHeight,
              baselineY: line.baselineY,
              lineIndex: lineIdx,
              wordIndex: tokens.length,
              gutterBefore: pendingGutter,
              charXs: tagCharXs,
            });
            pendingGutter = false;
            continue;
          }
        }

      const emitChunkSlice = (
        start: number,
        end: number,
        text: string,
        norm: string,
        rawSym: string,
        isMathSym: boolean,
        subAtoms?: PdfMathToken[],
      ): void => {
        if (!norm) return;
        const geom = buildChunkSliceGeometry(chunk, start, end);
        let uniformFont: string | undefined;
        for (let ci = start; ci < end; ci++) {
          const f = chunk.chars[ci]?.fontName;
          if (!f) {
            uniformFont = undefined;
            break;
          }
          if (uniformFont === undefined) {
            uniformFont = f;
          } else if (uniformFont !== f) {
            uniformFont = undefined;
            break;
          }
        }
        const tok: PdfMathToken = {
          text,
          norm,
          rawSym,
          isMathSym,
          left: geom.left,
          top: geom.top,
          width: geom.width,
          height: geom.height,
          baselineY: line.baselineY,
          lineIndex: lineIdx,
          wordIndex: tokens.length,
          gutterBefore: pendingGutter,
          charXs: geom.charXs,
        };
        if (uniformFont) {
          tok.fontName = uniformFont;
        }
        if (geom.charOffsets) {
          tok.dirX = geom.dirX;
          tok.dirY = geom.dirY;
          tok.advanceOriginX = geom.advanceOriginX;
          tok.advanceOriginY = geom.advanceOriginY;
          tok.charOffsets = geom.charOffsets;
        }
        if (subAtoms && subAtoms.length > 0) {
          tok.subAtoms = subAtoms;
        }
        tokens.push(tok);
        pendingGutter = false;
      };

      const isMathRunLetterAt = (idx: number): boolean => {
        if (idx < 0 || idx >= len) return false;
        const raw = chunk.chars[idx].char;
        if (DIGIT_RE.test(raw) || WHITESPACE_CHAR_RE.test(raw)) return false;
        const folded = foldMathChar(raw);
        if (GREEK_CHAR_RE.test(folded) || MATH_SYMBOL_CHARS.has(folded)) return false;
        return LETTER_RE.test(folded) || COMBINING_MARK_RE.test(raw);
      };

      let i = 0;
      while (i < len) {
        const rawCh = chunk.chars[i].char;
        if (WHITESPACE_CHAR_RE.test(rawCh)) {
          i++;
          continue;
        }

        if (DIGIT_RE.test(rawCh)) {
          const start = i;
          i++;
          while (i < len) {
            const c = chunk.chars[i].char;
            if (DIGIT_RE.test(c)) {
              i++;
              continue;
            }
            if (c === '.' && i + 1 < len && DIGIT_RE.test(chunk.chars[i + 1].char)) {
              i++;
              continue;
            }
            break;
          }
          const rawText = chunk.chars.slice(start, i).map((c) => c.char).join('');
          const norm = normalizeMatchKey(rawText);
          emitChunkSlice(start, i, rawText, norm, rawText, false);
          continue;
        }

        const folded = foldMathChar(rawCh);
        if (GREEK_CHAR_RE.test(folded) || MATH_SYMBOL_CHARS.has(folded)) {
          emitChunkSlice(i, i + 1, rawCh, folded.toLowerCase(), folded, true);
          i++;
          continue;
        }

        if (LETTER_RE.test(folded) || COMBINING_MARK_RE.test(rawCh)) {
          const start = i;
          i++;
          while (i < len) {
            if (isMathRunLetterAt(i)) {
              i++;
              continue;
            }
            if (!displayMathContext && chunk.chars[i].char === "'" && isMathRunLetterAt(i + 1)) {
              i++;
              continue;
            }
            break;
          }

          const runText = chunk.chars.slice(start, i).map((c) => c.char).join('');
          const isAsciiRun = ASCII_LETTER_ONLY_SPAN_RE.test(runText);
          const norm = normalizeMatchKey(runText);
          let subAtoms: PdfMathToken[] | undefined;
          if (isAsciiRun && runText.length >= 2 && runText.length <= 32) {
            const parentWordIdx = tokens.length;
            subAtoms = [];
            for (let k = start; k < i; k++) {
              const ch = chunk.chars[k].char;
              const geom = buildChunkSliceGeometry(chunk, k, k + 1);
              const atom: PdfMathToken = {
                text: ch,
                norm: ch.toLowerCase(),
                rawSym: ch,
                isMathSym: false,
                isSubAtom: true,
                left: geom.left,
                top: geom.top,
                width: geom.width,
                height: geom.height,
                baselineY: line.baselineY,
                lineIndex: lineIdx,
                wordIndex: parentWordIdx,
                gutterBefore: k === start ? pendingGutter : false,
                charXs: geom.charXs,
              };
              if (chunk.chars[k]?.fontName) {
                atom.fontName = chunk.chars[k].fontName;
              }
              if (geom.charOffsets) {
                atom.dirX = geom.dirX;
                atom.dirY = geom.dirY;
                atom.advanceOriginX = geom.advanceOriginX;
                atom.advanceOriginY = geom.advanceOriginY;
                atom.charOffsets = geom.charOffsets;
              }
              subAtoms.push(atom);
            }
          }
          emitChunkSlice(start, i, runText, norm, runText, false, subAtoms);
          continue;
        }

        i++;
      }
      }
    }
  }

  return tokens;
}

function expandMathTokensForSource(
  tokens: ReadonlyArray<PdfMathToken>,
  sourceTokens: ReadonlyArray<SourceToken>,
  opts?: { forceExpandNorm?: string; forceExpandWordIdx?: number; keepWordIdx?: number },
): PdfMathToken[] {
  const sourceWholeNorms = new Set<string>();
  for (const t of sourceTokens) {
    if (t.kind !== 'macro' && t.norm.length >= 2) {
      sourceWholeNorms.add(t.norm);
    }
  }
  const expanded: PdfMathToken[] = [];
  for (const tok of tokens) {
    if (opts?.keepWordIdx !== undefined && tok.wordIndex === opts.keepWordIdx) {
      expanded.push(tok);
      continue;
    }
    const shouldExpand =
      tok.subAtoms &&
      tok.subAtoms.length > 0 &&
      (tok.wordIndex === opts?.forceExpandWordIdx ||
        !sourceWholeNorms.has(tok.norm) ||
        (opts?.forceExpandNorm !== undefined &&
          tok.subAtoms.some((a) => a.norm === opts.forceExpandNorm)));
    if (shouldExpand) {
      expanded.push(...tok.subAtoms!);
    } else {
      expanded.push(tok);
    }
  }
  return expanded;
}

function isCmexAliasMatch(
  a: { rawSym?: string; norm: string; isSubAtom?: boolean },
  b: { rawSym?: string; norm: string; isSubAtom?: boolean },
): boolean {
  if (a.isSubAtom || b.isSubAtom) return false;
  const aRaw = a.rawSym ?? '';
  const bRaw = b.rawSym ?? '';
  return (
    (aRaw === '∫' && b.norm === 'z') ||
    (bRaw === '∫' && a.norm === 'z') ||
    (aRaw === '∑' && b.norm === 'p') ||
    (bRaw === '∑' && a.norm === 'p') ||
    (aRaw === '∏' && b.norm === 'q') ||
    (bRaw === '∏' && a.norm === 'q')
  );
}

const RELATION_SYMBOLS = new Set([
  '=', '≤', '≥', '<', '>', '≠', '≈', '≡', '∼', '≃', '≅', '∝', '→', '⇒', '⇐', '⇔',
]);

const BIG_OP_NORMS = new Set([
  '∫', '∑', '∏', '∮', '∐', '⋃', '⋂', '⨁', '⨂', 'z', 'p', 'q',
]);

interface MathRowBand {
  baselineY: number;
  top: number;
  bottom: number;
  tokens: PdfMathToken[];
}

function buildMathRowBandFromTokens(list: PdfMathToken[], mainHeightThresh = 9.5): MathRowBand {
  const maxH = Math.max(...list.map((t) => t.height), 0);
  const effThresh = Math.min(mainHeightThresh, 0.75 * maxH);
  const mainBs = list.filter((t) => t.height >= effThresh).map((t) => t.baselineY);
  const baselineY = medianOf(mainBs.length > 0 ? mainBs : list.map((t) => t.baselineY));
  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const t of list) {
    top = Math.min(top, t.top);
    bottom = Math.max(bottom, t.top + t.height);
  }
  const sorted = [...list].sort((a, b) => {
    const acx = a.left + a.width * 0.5;
    const bcx = b.left + b.width * 0.5;
    if (Math.abs(acx - bcx) > 0.5) return acx - bcx;
    return a.top - b.top;
  });
  return { baselineY, top, bottom, tokens: sorted };
}

function clusterMathRowBandsCore(tokens: ReadonlyArray<PdfMathToken>): MathRowBand[] {
  if (tokens.length === 0) return [];

  const mainHeightThresh = Math.max(
    7.5,
    Math.min(9.5, 0.8 * medianOf(tokens.map((t) => t.height))),
  );
  const sortedByBaseline = [...tokens].sort((a, b) => a.baselineY - b.baselineY);

  interface MicroBaseline {
    tokens: PdfMathToken[];
    baselines: number[];
    heights: number[];
    medianBaseline: number;
    medianHeight: number;
    mainHeight: number;
    mainHeightCount: number;
    hasRelation: boolean;
    allBigOps: boolean;
    minX: number;
    maxX: number;
  }

  const micros: MicroBaseline[] = [];
  for (const tok of sortedByBaseline) {
    const isRel =
      RELATION_SYMBOLS.has(tok.rawSym ?? '') || RELATION_SYMBOLS.has(tok.text);
    const isBigOp =
      BIG_OP_NORMS.has(tok.rawSym ?? '') || BIG_OP_NORMS.has(tok.norm);
    const last = micros[micros.length - 1];
    if (last && Math.abs(tok.baselineY - last.medianBaseline) <= 5.5) {
      last.tokens.push(tok);
      last.baselines.push(tok.baselineY);
      last.heights.push(tok.height);
      last.medianBaseline = medianOf(last.baselines);
      if (tok.height >= mainHeightThresh) last.mainHeightCount += 1;
      if (isRel) last.hasRelation = true;
      if (!isBigOp) last.allBigOps = false;
      last.minX = Math.min(last.minX, tok.left);
      last.maxX = Math.max(last.maxX, tok.left + tok.width);
    } else {
      micros.push({
        tokens: [tok],
        baselines: [tok.baselineY],
        heights: [tok.height],
        medianBaseline: tok.baselineY,
        medianHeight: tok.height,
        mainHeight: tok.height,
        mainHeightCount: tok.height >= mainHeightThresh ? 1 : 0,
        hasRelation: isRel,
        allBigOps: isBigOp,
        minX: tok.left,
        maxX: tok.left + tok.width,
      });
    }
  }

  for (const micro of micros) {
    micro.medianHeight = medianOf(micro.heights);
    const maxH = Math.max(...micro.heights, 0);
    const primaryHeights = micro.heights.filter((h) => h >= 0.75 * maxH);
    micro.mainHeight = medianOf(primaryHeights.length > 0 ? primaryHeights : micro.heights);
  }

  const prioritized = [...micros].sort((a, b) => {
    const scoreA = a.mainHeightCount * 2 + a.tokens.length;
    const scoreB = b.mainHeightCount * 2 + b.tokens.length;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return b.maxX - b.minX - (a.maxX - a.minX);
  });

  interface BandCenter {
    baselineY: number;
    mainHeight: number;
    minX: number;
    maxX: number;
  }

  const centers: BandCenter[] = [];
  const buckets: PdfMathToken[][] = [];

  for (const micro of prioritized) {
    let absorbedIdx = -1;
    for (let cIdx = 0; cIdx < centers.length; cIdx++) {
      const c = centers[cIdx];
      const dist = Math.abs(micro.medianBaseline - c.baselineY);
      const tightLimit = Math.min(10.5, 0.88 * Math.max(micro.mainHeight, c.mainHeight, 10));
      if (dist <= tightLimit) {
        absorbedIdx = cIdx;
        break;
      }
      if (dist <= 22) {
        const isScript = micro.medianHeight <= 0.8 * c.mainHeight;
        const isBigOpOnly = micro.allBigOps && !micro.hasRelation;
        const cWidth = Math.max(1, c.maxX - c.minX);
        const mWidth = Math.max(0, micro.maxX - micro.minX);
        const horizOverlap = micro.minX <= c.maxX + 6 && micro.maxX >= c.minX - 6;
        const isNarrowAttach = !micro.hasRelation && mWidth < 0.45 * cWidth && horizOverlap;
        if (isScript || isBigOpOnly || isNarrowAttach) {
          absorbedIdx = cIdx;
          break;
        }
      }
    }
    if (absorbedIdx !== -1) {
      const c = centers[absorbedIdx];
      c.minX = Math.min(c.minX, micro.minX);
      c.maxX = Math.max(c.maxX, micro.maxX);
      buckets[absorbedIdx].push(...micro.tokens);
    } else {
      centers.push({
        baselineY: micro.medianBaseline,
        mainHeight: micro.mainHeight,
        minX: micro.minX,
        maxX: micro.maxX,
      });
      buckets.push([...micro.tokens]);
    }
  }

  const bands = buckets
    .filter((b) => b.length > 0)
    .map((list) => buildMathRowBandFromTokens(list, mainHeightThresh));
  bands.sort((a, b) => a.baselineY - b.baselineY);
  return bands;
}

function clusterMathRowBands(
  tokens: ReadonlyArray<PdfMathToken>,
  syncRowRects?: ReadonlyArray<SyncTexRect>,
): MathRowBand[] {
  const active = tokens.filter((t) => !t.isEquationTag);
  if (active.length === 0) return [];

  if (syncRowRects && syncRowRects.length >= 2) {
    const sortedRects = [...syncRowRects].sort(
      (a, b) => a.top + a.height * 0.5 - (b.top + b.height * 0.5),
    );
    const rowGroups: Array<{ cys: number[]; cy: number; rects: SyncTexRect[] }> = [];
    for (const r of sortedRects) {
      const cy = r.top + r.height * 0.5;
      const last = rowGroups[rowGroups.length - 1];
      if (last && Math.abs(cy - last.cy) <= 10) {
        last.cys.push(cy);
        last.cy = medianOf(last.cys);
        last.rects.push(r);
      } else {
        rowGroups.push({ cys: [cy], cy, rects: [r] });
      }
    }

    if (rowGroups.length >= 2) {
      const groupBuckets: PdfMathToken[][] = rowGroups.map(() => []);
      const unassigned: PdfMathToken[] = [];

      for (const tok of active) {
        const tokTop = tok.top;
        const tokBottom = tok.top + tok.height;
        const tokCy = tok.top + tok.height * 0.5;
        let bestGroupIdx = -1;
        let bestRank = Number.NEGATIVE_INFINITY;

        for (let gIdx = 0; gIdx < rowGroups.length; gIdx++) {
          for (const r of rowGroups[gIdx].rects) {
            const rBottom = r.top + r.height;
            const rCy = r.top + r.height * 0.5;
            const vertGap =
              tokBottom < r.top
                ? r.top - tokBottom
                : tokTop > rBottom
                  ? tokTop - rBottom
                  : 0;
            if (vertGap > 22) continue;

            const vertOverlap = Math.min(tokBottom, rBottom) - Math.max(tokTop, r.top);
            const cyDist = Math.abs(tokCy - rCy);
            const rank =
              vertOverlap > 0
                ? 1000 + Math.min(1, vertOverlap / Math.max(1, tok.height)) * 100 - cyDist
                : -vertGap * 10 - cyDist;
            if (rank > bestRank) {
              bestRank = rank;
              bestGroupIdx = gIdx;
            }
          }
        }

        if (bestGroupIdx !== -1) {
          groupBuckets[bestGroupIdx].push(tok);
        } else {
          unassigned.push(tok);
        }
      }

      const bands = groupBuckets
        .filter((b) => b.length > 0)
        .map((list) => buildMathRowBandFromTokens(list));
      if (unassigned.length > 0) {
        bands.push(...clusterMathRowBandsCore(unassigned));
      }
      bands.sort((a, b) => a.baselineY - b.baselineY);
      return bands;
    }
  }

  return clusterMathRowBandsCore(active);
}

function isSameMathToken(a: PdfMathToken, b: PdfMathToken): boolean {
  return (
    a === b ||
    (a.wordIndex === b.wordIndex &&
      Math.abs(a.left - b.left) < 0.01 &&
      Math.abs(a.top - b.top) < 0.01 &&
      a.norm === b.norm)
  );
}

function getSpatialMathNeighbors(
  bands: ReadonlyArray<MathRowBand>,
  targetTok: PdfMathToken,
): { left: PdfMathToken[]; right: PdfMathToken[]; band: MathRowBand | null } {
  let band: MathRowBand | null =
    bands.find((b) => b.tokens.some((t) => isSameMathToken(t, targetTok))) ?? null;
  if (!band && bands.length > 0) {
    let bestDist = Number.POSITIVE_INFINITY;
    for (const b of bands) {
      const d = Math.abs(targetTok.baselineY - b.baselineY);
      if (d <= 26 && d < bestDist) {
        bestDist = d;
        band = b;
      }
    }
  }
  if (!band) {
    return { left: [], right: [], band: null };
  }

  const targetIdx = band.tokens.findIndex((t) => isSameMathToken(t, targetTok));
  if (targetIdx === -1) {
    const targetCx = targetTok.left + targetTok.width * 0.5;
    const left = band.tokens.filter((t) => t.left + t.width * 0.5 < targetCx).reverse();
    const right = band.tokens.filter((t) => t.left + t.width * 0.5 > targetCx);
    return { left, right, band };
  }

  return {
    left: band.tokens.slice(0, targetIdx).reverse(),
    right: band.tokens.slice(targetIdx + 1),
    band,
  };
}

const GENERIC_MATH_OP_CHARS = new Set([
  // ASCII operators, relations, delimiters, punctuation
  '=', '+', '-', '*', '/', ',', '.', ';', ':', '(', ')', '[', ']', '{', '}', '<', '>', '|', '~', '!', "'", '\\',
  // Unicode minus & binary/logical/set operators
  '\u2212', '±', '∓', '×', '·', '\u22c5', '÷', '∗', '⋆', '∘', '•', '⊗', '⊕', '∧', '∨', '¬', '∖', '∪', '∩',
  // Unicode relations & delimiters
  '≤', '≥', '≠', '≈', '≡', '∼', '≃', '≅', '∝', '≪', '≫', '≺', '≻', '∈', '∉', '∋', '⊂', '⊃', '⊆', '⊇', '∥', '\u2223', '\u2016', '⊥',
  // Unicode arrows
  '→', '←', '↔', '⇒', '⇐', '⇔', '↦', '↑', '↓',
  // Unicode brackets, primes, ellipses
  '⟨', '⟩', '⌈', '⌉', '⌊', '⌋', '\u2032', '\u2033', '…', '⋯', '⋮', '⋱',
]);

function isGenericMathOp(norm: string): boolean {
  if (!norm) return true;
  for (const ch of norm) {
    if (!GENERIC_MATH_OP_CHARS.has(ch)) return false;
  }
  return true;
}

interface RowLineMatchStats {
  score: number;
  matchedCount: number;
  matchedNonGenericCount: number;
  rowActiveLen: number;
  lineActiveLen: number;
  rowNonGenericLen: number;
  lineNonGenericLen: number;
}

function countTagRowTokenEvidence(
  rowTokens: ReadonlyArray<PdfMathToken>,
  lineTokens: ReadonlyArray<SourceToken>,
): RowLineMatchStats {
  const expandedRow = expandMathTokensForSource(rowTokens, lineTokens);
  const rowActive = expandedRow.filter((t) => !t.isEquationTag && t.norm.length > 0);
  const lineActive = lineTokens.filter((t) => t.kind !== 'macro' && t.norm.length > 0);
  const lineNonGenericLen = lineActive.reduce(
    (acc, t) => acc + (isGenericMathOp(t.norm) ? 0 : 1),
    0,
  );
  let effectiveRowNonGenericLen = rowActive.reduce(
    (acc, t) => acc + (isGenericMathOp(t.norm) ? 0 : 1),
    0,
  );
  if (rowActive.length === 0 || lineActive.length === 0) {
    return {
      score: 0,
      matchedCount: 0,
      matchedNonGenericCount: 0,
      rowActiveLen: rowActive.length,
      lineActiveLen: lineActive.length,
      rowNonGenericLen: effectiveRowNonGenericLen,
      lineNonGenericLen,
    };
  }

  const usedRow = new Uint8Array(rowActive.length);
  const usedLine = new Uint8Array(lineActive.length);
  let matchedWeight = 0;
  let matchedCount = 0;
  let matchedNonGenericCount = 0;
  let effectiveRowLen = rowActive.length;

  // Pass 1: exact raw symbol matches
  for (let li = 0; li < lineActive.length; li++) {
    const lt = lineActive[li];
    const lRaw = lt.rawSym ?? lt.text;
    for (let ri = 0; ri < rowActive.length; ri++) {
      if (usedRow[ri]) continue;
      const rt = rowActive[ri];
      const rRaw = rt.rawSym ?? rt.text;
      if (lRaw === rRaw || lt.text === rt.text) {
        usedLine[li] = 1;
        usedRow[ri] = 1;
        matchedWeight += 1.0;
        matchedCount += 1;
        if (!isGenericMathOp(lt.norm)) {
          matchedNonGenericCount += 1;
        }
        break;
      }
    }
  }

  // Pass 2: case-insensitive norm matches
  for (let li = 0; li < lineActive.length; li++) {
    if (usedLine[li]) continue;
    const lt = lineActive[li];
    for (let ri = 0; ri < rowActive.length; ri++) {
      if (usedRow[ri]) continue;
      if (lt.norm === rowActive[ri].norm) {
        usedLine[li] = 1;
        usedRow[ri] = 1;
        matchedWeight += 0.85;
        matchedCount += 1;
        if (!isGenericMathOp(lt.norm)) {
          matchedNonGenericCount += 1;
        }
        break;
      }
    }
  }

  // Pass 3: Computer Modern cmex big-operator aliases (\int <-> Z, \sum <-> P, \prod <-> Q)
  for (let li = 0; li < lineActive.length; li++) {
    if (usedLine[li]) continue;
    const lt = lineActive[li];
    for (let ri = 0; ri < rowActive.length; ri++) {
      if (usedRow[ri]) continue;
      if (isCmexAliasMatch(lt, rowActive[ri])) {
        usedLine[li] = 1;
        usedRow[ri] = 1;
        matchedWeight += 0.75;
        matchedCount += 1;
        if (!isGenericMathOp(lt.norm)) {
          matchedNonGenericCount += 1;
        }
        break;
      }
    }
  }

  // Pass 4: greedy sub-atom matching for unmatched multi-letter runs carrying subAtoms
  for (let ri = 0; ri < rowActive.length; ri++) {
    if (usedRow[ri]) continue;
    const subAtoms = rowActive[ri].subAtoms;
    if (!subAtoms || subAtoms.length === 0) continue;

    let subMatchedCount = 0;
    let subMatchedWeight = 0;
    let subNonGeneric = 0;
    for (const atom of subAtoms) {
      const aRaw = atom.rawSym ?? atom.text;
      let exactIdx = -1;
      let normIdx = -1;
      for (let li = 0; li < lineActive.length; li++) {
        if (usedLine[li]) continue;
        const lt = lineActive[li];
        if (lt.norm.length !== 1) continue;
        const lRaw = lt.rawSym ?? lt.text;
        if (lRaw === aRaw || lt.text === atom.text) {
          exactIdx = li;
          break;
        }
        if (normIdx === -1 && lt.norm === atom.norm) {
          normIdx = li;
        }
      }
      if (exactIdx !== -1) {
        usedLine[exactIdx] = 1;
        subMatchedCount += 1;
        subMatchedWeight += 0.95;
        if (!isGenericMathOp(atom.norm)) {
          subNonGeneric += 1;
        }
      } else if (normIdx !== -1) {
        usedLine[normIdx] = 1;
        subMatchedCount += 1;
        subMatchedWeight += 0.85;
        if (!isGenericMathOp(atom.norm)) {
          subNonGeneric += 1;
        }
      }
    }

    if (subMatchedCount > 0) {
      usedRow[ri] = 1;
      effectiveRowLen += subAtoms.length - 1;
      const subAtomsNonGeneric = subAtoms.reduce(
        (acc, a) => acc + (isGenericMathOp(a.norm) ? 0 : 1),
        0,
      );
      effectiveRowNonGenericLen +=
        subAtomsNonGeneric - (isGenericMathOp(rowActive[ri].norm) ? 0 : 1);
      matchedWeight += subMatchedWeight;
      matchedCount += subMatchedCount;
      matchedNonGenericCount += subNonGeneric;
    }
  }

  return {
    score: 0.5 * (matchedWeight / lineActive.length + matchedWeight / effectiveRowLen),
    matchedCount,
    matchedNonGenericCount,
    rowActiveLen: effectiveRowLen,
    lineActiveLen: lineActive.length,
    rowNonGenericLen: effectiveRowNonGenericLen,
    lineNonGenericLen,
  };
}

function scoreMathRowAgainstLine(
  rowTokens: ReadonlyArray<PdfMathToken>,
  lineTokens: ReadonlyArray<SourceToken>,
): number {
  return countTagRowTokenEvidence(rowTokens, lineTokens).score;
}

function rectsOverlapWithPadding(a: SyncTexRect, b: SyncTexRect, padX: number, padY: number): boolean {
  return (
    a.left <= b.left + b.width + padX &&
    a.left + a.width >= b.left - padX &&
    a.top <= b.top + b.height + padY &&
    a.top + a.height >= b.top - padY
  );
}

function getPdfLeftNeighbors(words: ReadonlyArray<PdfWord>, wordIdx: number, count: number): PdfWord[] {
  const result: PdfWord[] = [];
  if (wordIdx < 0 || wordIdx >= words.length) return result;
  if (words[wordIdx].gutterBefore) return result;

  for (let i = wordIdx - 1; i >= 0 && result.length < count; i--) {
    result.push(words[i]);
    if (words[i].gutterBefore) break;
  }
  return result;
}

function getPdfRightNeighbors(words: ReadonlyArray<PdfWord>, wordIdx: number, count: number): PdfWord[] {
  const result: PdfWord[] = [];
  for (let i = wordIdx + 1; i < words.length && result.length < count; i++) {
    if (words[i].gutterBefore) break;
    result.push(words[i]);
  }
  return result;
}

function normSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1.0;
  if (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a))) return 0.6;
  return 0;
}

function normMathSimilarity(a: string, b: string): number {
  const s = normSimilarity(a, b);
  if (s > 0) return s;
  if (isCmexAliasMatch({ norm: a, rawSym: a }, { norm: b, rawSym: b })) return 0.75;
  return 0;
}

function scoreContextAlignment(
  expectedNorms: ReadonlyArray<string>,
  actualNorms: ReadonlyArray<string>,
  weights: ReadonlyArray<number>,
  allowCmexAlias = false,
): number {
  let score = 0;
  let actualCursor = 0;
  const maxActual = actualNorms.length;

  for (let k = 0; k < expectedNorms.length && k < weights.length; k++) {
    const exp = expectedNorms[k];
    if (!exp) continue;

    let bestMatchIdx = -1;
    let bestSim = 0;
    const lookLimit = Math.min(maxActual, actualCursor + 3);
    for (let j = actualCursor; j < lookLimit; j++) {
      const sim = allowCmexAlias
        ? normMathSimilarity(exp, actualNorms[j])
        : normSimilarity(exp, actualNorms[j]);
      if (sim > bestSim) {
        bestSim = sim;
        bestMatchIdx = j;
        if (sim === 1.0) break;
      }
    }

    if (bestMatchIdx !== -1 && bestSim > 0) {
      const skipPenalty = bestMatchIdx === actualCursor ? 1.0 : 0.85;
      score += weights[k] * bestSim * skipPenalty;
      actualCursor = bestMatchIdx + 1;
    }
  }
  return score;
}

function pickActiveSourceToken(tokens: ReadonlyArray<SourceToken>, cursorCol: number): SourceToken | null {
  if (tokens.length === 0) return null;

  let insideMatch: SourceToken | null = null;
  for (const tok of tokens) {
    if (cursorCol >= tok.startCol && cursorCol <= tok.endCol) {
      if (
        !insideMatch ||
        (cursorCol < tok.endCol && insideMatch.endCol === cursorCol)
      ) {
        insideMatch = tok;
      }
    }
  }
  if (insideMatch) return insideMatch;

  let closest: SourceToken = tokens[0];
  let bestDist = Number.POSITIVE_INFINITY;
  for (const tok of tokens) {
    const dist =
      cursorCol < tok.startCol
        ? tok.startCol - cursorCol
        : cursorCol - tok.endCol;
    const isPreceding = tok.endCol <= cursorCol;
    // Slight tie-breaker preference for preceding token (e.g. caret right after space)
    const adjustedDist = isPreceding ? dist - 0.1 : dist;
    if (adjustedDist < bestDist) {
      bestDist = adjustedDist;
      closest = tok;
    }
  }
  return closest;
}

function buildSingleBoxFallback(
  vpSyncRects: ReadonlyArray<SyncTexRect>,
  sourceLineText: string,
  cursorCol: number,
  opts?: ForwardRefineOptions,
): RefinedForwardTarget {
  const sorted = [...vpSyncRects].sort((a, b) => {
    if (Math.abs(a.top - b.top) > 4) return a.top - b.top;
    return a.left - b.left;
  });

  let rowRects = sorted;
  if (opts?.mathMode && opts.blockLineCount && opts.blockLineCount > 1 && sorted.length > 1) {
    const rows: SyncTexRect[][] = [];
    for (const r of sorted) {
      const rCy = r.top + r.height * 0.5;
      const lastRow = rows[rows.length - 1];
      if (lastRow) {
        const ref = lastRow[0];
        const refCy = ref.top + ref.height * 0.5;
        if (Math.abs(rCy - refCy) <= Math.max(8, Math.max(r.height, ref.height) * 0.6)) {
          lastRow.push(r);
          continue;
        }
      }
      rows.push([r]);
    }
    if (rows.length > 1) {
      const lineIdx = Math.max(0, opts.blockLineIndex ?? 0);
      const frac = lineIdx / Math.max(1, opts.blockLineCount - 1);
      const chosenRowIdx = Math.max(0, Math.min(rows.length - 1, Math.round(frac * (rows.length - 1))));
      rowRects = rows[chosenRowIdx];
    }
  }

  const widths = rowRects.map((r) => Math.max(6, r.width));
  const totalWidth = widths.reduce((sum, w) => sum + w, 0);
  const lineFraction = Math.max(0, Math.min(1, cursorCol / Math.max(1, sourceLineText.length)));
  const targetDist = lineFraction * totalWidth;

  let acc = 0;
  let chosenIdx = rowRects.length - 1;
  let localFrac = 1;

  for (let i = 0; i < rowRects.length; i++) {
    const w = widths[i];
    if (acc + w >= targetDist || i === rowRects.length - 1) {
      chosenIdx = i;
      localFrac = w > 0 ? Math.max(0, Math.min(1, (targetDist - acc) / w)) : 0;
      break;
    }
    acc += w;
  }

  const chosen = rowRects[chosenIdx];
  const rectWidth = Math.max(6, chosen.width);
  const rectHeight = Math.max(10, chosen.height);
  const caretX = chosen.left + localFrac * rectWidth;

  return {
    viewportRect: {
      left: chosen.left,
      top: chosen.top,
      width: rectWidth,
      height: rectHeight,
    },
    caret: {
      x: caretX,
      top: chosen.top,
      height: rectHeight,
    },
    matchedWord: false,
  };
}

function canonicalizeExactMathRaw(s: string): string {
  let out = '';
  for (const ch of s.normalize('NFC')) {
    if (MATH_UNICODE_FOLD[ch]) {
      out += MATH_UNICODE_FOLD[ch];
      continue;
    }
    const cp = ch.codePointAt(0);
    if (cp === 0x210e || (cp !== undefined && cp >= 0x1d400 && cp <= 0x1d7ff)) {
      out += ch.normalize('NFKD');
      continue;
    }
    out += ch;
  }
  return out;
}

function scoreBaseTokenPair(
  srcTok: { norm: string; rawSym?: string; inMath?: boolean },
  pdfTok: { norm: string; rawSym?: string; splitJoinedNorm?: string; isSubAtom?: boolean; fontName?: string },
  isMath: boolean,
): number {
  if (isMath) {
    if (
      srcTok.rawSym &&
      pdfTok.rawSym &&
      (srcTok.rawSym === pdfTok.rawSym ||
        canonicalizeExactMathRaw(srcTok.rawSym) ===
          canonicalizeExactMathRaw(pdfTok.rawSym))
    ) {
      return 105;
    }
    if (pdfTok.norm === srcTok.norm) {
      if (srcTok.inMath && srcTok.rawSym && pdfTok.rawSym) {
        return 65;
      }
      return 95;
    }
    if (pdfTok.splitJoinedNorm && pdfTok.splitJoinedNorm === srcTok.norm) {
      return 95;
    }
    if (
      srcTok.rawSym &&
      pdfTok.rawSym &&
      srcTok.rawSym.normalize('NFKD') === pdfTok.rawSym.normalize('NFKD')
    ) {
      return 65;
    }
    if (isCmexAliasMatch(srcTok, pdfTok)) {
      return pdfTok.fontName && /cmex/i.test(pdfTok.fontName) ? 80 : 68;
    }
  } else {
    if (pdfTok.norm === srcTok.norm) {
      return 100;
    }
    if (pdfTok.splitJoinedNorm && pdfTok.splitJoinedNorm === srcTok.norm) {
      return 95;
    }
  }

  if (pdfTok.norm.length >= 3 && srcTok.norm.length >= 3) {
    if (pdfTok.norm.startsWith(srcTok.norm) || srcTok.norm.startsWith(pdfTok.norm)) {
      return 55;
    }
    if (
      pdfTok.norm.length >= 4 &&
      srcTok.norm.length >= 4 &&
      (pdfTok.norm.includes(srcTok.norm) || srcTok.norm.includes(pdfTok.norm))
    ) {
      return 40;
    }
  }

  return 0;
}

function sourceColToRenderedRatio(tok: SourceToken, cursorCol: number): number {
  const starts = tok.charStarts;
  const ends = tok.charEnds;
  if (!starts || !ends || starts.length === 0 || starts.length !== ends.length) {
    if (cursorCol <= tok.startCol) return 0;
    if (cursorCol >= tok.endCol) return 1;
    return 0.5;
  }
  const n = starts.length;
  if (cursorCol <= starts[0]) return 0;
  if (cursorCol >= ends[n - 1]) return 1;

  for (let k = 0; k < n; k++) {
    const s = starts[k];
    const e = ends[k];
    if (cursorCol >= s && cursorCol <= e) {
      let kEnd = k;
      while (kEnd + 1 < n && starts[kEnd + 1] === s && ends[kEnd + 1] === e) {
        kEnd++;
      }
      if (e - s === 1 && kEnd === k) {
        return (k + (cursorCol - s)) / n;
      }
      if (cursorCol === s) {
        return k / n;
      }
      if (cursorCol === e) {
        return (kEnd + 1) / n;
      }
      return (k + (kEnd - k + 1) * 0.5) / n;
    }
    if (k + 1 < n && cursorCol > e && cursorCol < starts[k + 1]) {
      return (k + 1) / n;
    }
  }

  return 0.5;
}

function renderedCharIdxToSourceCol(
  tok: SourceToken,
  renderedIdx: number,
  renderedLen: number,
  snapEnd = false,
): number {
  const starts = tok.charStarts;
  const ends = tok.charEnds;
  const safeLen = Math.max(1, renderedLen);
  if (!starts || !ends || starts.length === 0 || starts.length !== ends.length) {
    return renderedIdx >= safeLen ? tok.endCol : tok.startCol;
  }
  const n = starts.length;
  if (renderedIdx <= 0) return starts[0];
  if (renderedIdx >= safeLen) return ends[n - 1];

  const i = Math.round((renderedIdx / safeLen) * n);
  if (i <= 0) return starts[0];
  if (i >= n) return ends[n - 1];

  if (ends[i - 1] < starts[i]) {
    return snapEnd ? ends[i - 1] : starts[i];
  }
  return starts[i];
}

function buildWordCaret(w: PdfWord, charIdx: number): PdfSyncCaret {
  if (
    w.charOffsets &&
    w.dirX !== undefined &&
    w.dirY !== undefined &&
    w.advanceOriginX !== undefined &&
    w.advanceOriginY !== undefined
  ) {
    const off = w.charOffsets[charIdx] ?? 0;
    if (Math.abs(w.dirY) > Math.abs(w.dirX)) {
      const caretY = Math.max(
        w.top - 1,
        Math.min(w.top + w.height + 1, w.advanceOriginY + off * w.dirY),
      );
      return {
        x: w.left - 1,
        top: caretY,
        height: 2,
        width: w.width + 2,
      };
    }
    const caretX = Math.max(
      w.left - 1,
      Math.min(w.left + w.width + 1, w.advanceOriginX + off * w.dirX),
    );
    return {
      x: caretX,
      top: w.top - 1,
      height: w.height + 2,
    };
  }
  return {
    x: w.charXs[charIdx] ?? w.left,
    top: w.top - 1,
    height: w.height + 2,
  };
}

/**
 * Refine a forward SyncTeX highlight to a single PDF word/symbol and sub-character caret,
 * falling back cleanly to a single proportionally-placed SyncTeX rectangle.
 */
export function refineForwardSyncTarget(
  vpSyncRects: ReadonlyArray<SyncTexRect>,
  pageTextData: PdfPageTextData | null | undefined,
  sourceLineText: string,
  cursorCol: number,
  opts?: ForwardRefineOptions,
): RefinedForwardTarget | null {
  if (!vpSyncRects || vpSyncRects.length === 0) {
    return null;
  }

  const safeCol = Number.isFinite(cursorCol)
    ? Math.max(0, Math.min(Math.round(cursorCol), sourceLineText.length))
    : 0;

  const rot = normalizeRotation(pageTextData?.rotation);
  const W =
    pageTextData && Number.isFinite(pageTextData.viewportWidth)
      ? pageTextData.viewportWidth
      : 0;
  const H =
    pageTextData && Number.isFinite(pageTextData.viewportHeight)
      ? pageTextData.viewportHeight
      : 0;
  const hasRotation = rot !== 0 && W > 0 && H > 0;
  const unrotSyncRects = hasRotation
    ? vpSyncRects.map((r) => toUnrotatedRect(r, W, H, rot))
    : vpSyncRects;
  const unrotPageData =
    pageTextData && hasRotation ? toUnrotatedPageData(pageTextData) : pageTextData;

  const finalizeForwardTarget = (res: RefinedForwardTarget): RefinedForwardTarget => {
    if (!hasRotation) return res;
    return {
      ...res,
      viewportRect: fromUnrotatedRect(res.viewportRect, W, H, rot),
      caret: fromUnrotatedCaret(res.caret, W, H, rot),
    };
  };

  if (!unrotPageData || !unrotPageData.spans || unrotPageData.spans.length === 0) {
    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  const wantMath = Boolean(
    opts?.mathMode || opts?.initialInMath || hasInlineMathSyntax(sourceLineText),
  );
  let tokens = tokenizeLatexLine(
    sourceLineText,
    undefined,
    wantMath
      ? {
          includeMathSymbols: true,
          mathMode: Boolean(opts?.mathMode || opts?.initialInMath),
          initialInMath: opts?.initialInMath,
          declaredLengthMacros: opts?.declaredLengthMacros,
        }
      : opts?.declaredLengthMacros
        ? { declaredLengthMacros: opts.declaredLengthMacros }
        : undefined,
  );
  let activeToken = pickActiveSourceToken(tokens, safeCol);
  if (!activeToken) {
    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  // If the cursor is on a prose word of a mixed prose + inline-math line, preserve exact prose matching.
  let useMath = wantMath;
  if (wantMath && !opts?.mathMode && !activeToken.inMath) {
    useMath = false;
    tokens = tokenizeLatexLine(
      sourceLineText,
      undefined,
      opts?.declaredLengthMacros ? { declaredLengthMacros: opts.declaredLengthMacros } : undefined,
    );
    activeToken = pickActiveSourceToken(tokens, safeCol);
    if (!activeToken) {
      return finalizeForwardTarget(
        buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
      );
    }
  }

  const lineBlockAnalysis = useMath
    ? analyzeDisplayMathBlock(
        [sourceLineText],
        1,
        1,
        opts?.declaredLengthMacros ? { declaredLengthMacros: opts.declaredLengthMacros } : undefined,
      )
    : null;
  const forwardLiteralTags = lineBlockAnalysis?.standaloneLiteralParenTags;
  let forwardExplicitTags: ReadonlySet<string> | undefined = opts?.explicitTagLabels;
  if (lineBlockAnalysis && lineBlockAnalysis.explicitTagLabels.size > 0) {
    const merged = new Set<string>(opts?.explicitTagLabels);
    for (const label of lineBlockAnalysis.explicitTagLabels) {
      merged.add(label);
    }
    forwardExplicitTags = merged;
  }
  const mathAllTokens = useMath
    ? buildPdfMathTokens(unrotPageData, Boolean(opts?.mathMode), {
        allowEquationTags: opts?.allowEquationTags,
        literalParenTags: forwardLiteralTags,
        multiChunkLiteralParenTags:
          lineBlockAnalysis && lineBlockAnalysis.literalParenTags.size > 0
            ? lineBlockAnalysis.literalParenTags
            : undefined,
        explicitTagLabels:
          forwardExplicitTags && forwardExplicitTags.size > 0 ? forwardExplicitTags : undefined,
      })
    : null;
  const basePdfTokens = mathAllTokens
    ? mathAllTokens.filter((t) => !t.isEquationTag)
    : null;
  const expandOpts =
    useMath && activeToken.inMath && activeToken.norm.length === 1
      ? { forceExpandNorm: activeToken.norm }
      : undefined;
  const words: PdfWord[] = basePdfTokens
    ? expandMathTokensForSource(basePdfTokens, tokens, expandOpts)
    : buildPdfTextWords(unrotPageData);

  if (words.length === 0) {
    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  const padTightX = useMath ? 14 : 12;
  const padTightY = useMath ? 10 : 6;
  const padWideX = useMath ? 26 : 24;
  const padWideY = useMath ? 18 : 14;

  let candidateIndices: number[] = [];
  for (let i = 0; i < words.length; i++) {
    if (unrotSyncRects.some((r) => rectsOverlapWithPadding(words[i], r, padTightX, padTightY))) {
      candidateIndices.push(i);
    }
  }
  if (candidateIndices.length === 0) {
    for (let i = 0; i < words.length; i++) {
      if (unrotSyncRects.some((r) => rectsOverlapWithPadding(words[i], r, padWideX, padWideY))) {
        candidateIndices.push(i);
      }
    }
  }

  if (candidateIndices.length === 0) {
    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  const rowBands = useMath ? clusterMathRowBands(words as PdfMathToken[]) : null;
  const rowBonusByWord = new Map<PdfMathToken, number>();
  const bandFracByWord = new Map<PdfMathToken, number>();
  if (useMath && opts?.mathMode && candidateIndices.length > 0) {
    const candBands = clusterMathRowBands(
      candidateIndices.map((i) => words[i] as PdfMathToken),
      unrotSyncRects,
    );
    if (candBands.length > 1) {
      for (let bIdx = 0; bIdx < candBands.length; bIdx++) {
        const band = candBands[bIdx];
        const overlap = scoreMathRowAgainstLine(band.tokens, tokens) * 120;
        let posTie = 0;
        if (opts.blockLineCount && opts.blockLineCount > 1 && opts.blockLineIndex !== undefined) {
          const srcFrac = Math.max(0, Math.min(1, opts.blockLineIndex / (opts.blockLineCount - 1)));
          const bandFrac = bIdx / (candBands.length - 1);
          posTie = 16 * (1 - Math.abs(srcFrac - bandFrac));
        }
        const bonus = overlap + posTie;
        for (let tIdx = 0; tIdx < band.tokens.length; tIdx++) {
          const tok = band.tokens[tIdx];
          rowBonusByWord.set(tok, bonus);
          bandFracByWord.set(
            tok,
            band.tokens.length > 1 ? tIdx / (band.tokens.length - 1) : 0.5,
          );
        }
      }
    }
  }

  const getNeighborsForIdx = (idx: number, count: number): { left: string[]; right: string[] } => {
    if (rowBands) {
      const sp = getSpatialMathNeighbors(rowBands, words[idx] as PdfMathToken);
      return {
        left: sp.left.slice(0, count).map((n) => n.norm),
        right: sp.right.slice(0, count).map((n) => n.norm),
      };
    }
    return {
      left: getPdfLeftNeighbors(words, idx, count).map((n) => n.norm),
      right: getPdfRightNeighbors(words, idx, count).map((n) => n.norm),
    };
  };

  const charRatio = sourceColToRenderedRatio(activeToken, safeCol);
  const activeTokIdx = tokens.indexOf(activeToken);

  if (activeToken.kind === 'macro') {
    let prevWordTok: SourceToken | null = null;
    for (let i = activeTokIdx - 1; i >= 0; i--) {
      if (tokens[i].kind !== 'macro' && tokens[i].norm.length > 0) {
        prevWordTok = tokens[i];
        break;
      }
    }
    let nextWordTok: SourceToken | null = null;
    for (let i = activeTokIdx + 1; i < tokens.length; i++) {
      if (tokens[i].kind !== 'macro' && tokens[i].norm.length > 0) {
        nextWordTok = tokens[i];
        break;
      }
    }

    let bestIdx = -1;
    let bestScore = -1;
    for (const idx of candidateIndices) {
      const w = words[idx];
      let score = 0;
      const { left: leftN, right: rightN } = getNeighborsForIdx(idx, 2);

      if (prevWordTok) {
        if (leftN[0] === prevWordTok.norm) score += 50;
        else if (leftN[1] === prevWordTok.norm) score += 30;
      }
      if (nextWordTok) {
        if (rightN[0] === nextWordTok.norm) score += 50;
        else if (rightN[1] === nextWordTok.norm) score += 30;
      }
      if (score === 0) continue;

      if (/^\d+[a-z]?$/i.test(w.text) || w.text.length <= 4) {
        score += 20;
      }
      if (unrotSyncRects.some((r) => rectsOverlapWithPadding(w, r, 2, 2))) {
        score += 10;
      }
      score += rowBonusByWord.get(w as PdfMathToken) ?? 0;

      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    }

    if (bestIdx !== -1 && bestScore >= 45) {
      const matched = words[bestIdx];
      const matchedLen = Math.max(1, matched.charXs.length - 1);
      const caretIdx = Math.max(
        0,
        Math.min(matchedLen, Math.round(charRatio * matchedLen)),
      );
      return finalizeForwardTarget({
        viewportRect: {
          left: matched.left - 1.5,
          top: matched.top - 1,
          width: matched.width + 3,
          height: matched.height + 2,
        },
        caret: buildWordCaret(matched, caretIdx),
        matchedWord: true,
        matchedText: matched.text,
      });
    }

    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  // Case B: word / number / math token
  if (!activeToken.norm) {
    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  const leftSrcNorms: string[] = [];
  for (let i = activeTokIdx - 1; i >= 0 && leftSrcNorms.length < 3; i--) {
    if (tokens[i].kind !== 'macro' && tokens[i].norm.length > 0) {
      leftSrcNorms.push(tokens[i].norm);
    }
  }
  const rightSrcNorms: string[] = [];
  for (let i = activeTokIdx + 1; i < tokens.length && rightSrcNorms.length < 3; i++) {
    if (tokens[i].kind !== 'macro' && tokens[i].norm.length > 0) {
      rightSrcNorms.push(tokens[i].norm);
    }
  }

  const wordTokens = tokens.filter((t) => t.norm.length > 0);
  const posInWordTokens = wordTokens.indexOf(activeToken);
  const srcFrac = wordTokens.length > 1 && posInWordTokens >= 0
    ? posInWordTokens / (wordTokens.length - 1)
    : 0.5;

  let bestCandPos = -1;
  let bestScore = -1;
  let bestHasContext = false;
  let bestBaseScore = 0;

  for (let candPos = 0; candPos < candidateIndices.length; candPos++) {
    const idx = candidateIndices[candPos];
    const w = words[idx];

    const baseScore = scoreBaseTokenPair(activeToken, w as PdfMathToken, useMath);
    const { left: leftNeighbors, right: rightNeighbors } = getNeighborsForIdx(idx, 5);
    const contextScore =
      scoreContextAlignment(leftSrcNorms, leftNeighbors, [35, 22, 12], useMath) +
      scoreContextAlignment(rightSrcNorms, rightNeighbors, [35, 22, 12], useMath);

    if (baseScore === 0 && contextScore < 50) {
      continue;
    }

    const candFrac =
      bandFracByWord.get(w as PdfMathToken) ??
      (candidateIndices.length > 1 ? candPos / (candidateIndices.length - 1) : 0.5);
    const posBonus = 10 * (1 - Math.abs(srcFrac - candFrac));
    const rowBonus = rowBonusByWord.get(w as PdfMathToken) ?? 0;
    const totalScore = baseScore + contextScore + posBonus + rowBonus;

    if (totalScore > bestScore) {
      bestScore = totalScore;
      bestCandPos = candPos;
      bestHasContext = contextScore > 0;
      bestBaseScore = baseScore;
    }
  }

  const meetsThreshold =
    bestCandPos !== -1 &&
    (bestScore >= 50 || (bestHasContext && bestScore >= 35 && bestBaseScore > 0));

  if (!meetsThreshold) {
    return finalizeForwardTarget(
      buildSingleBoxFallback(unrotSyncRects, sourceLineText, safeCol, opts),
    );
  }

  let targetWord = words[candidateIndices[bestCandPos]];
  const targetGraphemeLen = Math.max(1, targetWord.charXs.length - 1);
  let caretIdx = Math.max(
    0,
    Math.min(targetGraphemeLen, Math.round(charRatio * targetGraphemeLen)),
  );

  // Split cross-line hyphenated match: select exact half containing charRatio
  if (
    targetWord.splitJoinedNorm &&
    targetWord.splitJoinedNorm === activeToken.norm &&
    targetWord.norm !== activeToken.norm &&
    targetWord.splitPartnerIndex !== undefined &&
    targetWord.splitPrefixLen !== undefined
  ) {
    const partner = words[targetWord.splitPartnerIndex];
    if (partner) {
      const firstHalf = targetWord.endsWithHyphen ? targetWord : partner;
      const secondHalf = targetWord.endsWithHyphen ? partner : targetWord;
      const firstLen = Math.max(1, firstHalf.charXs.length - 1);
      const secondLen = Math.max(1, secondHalf.charXs.length - 1);
      const totalJoinedLen = Math.max(1, firstLen + secondLen);
      const splitFrac = firstLen / totalJoinedLen;
      const splitIdx = firstLen;
      const hasSoftHyphenGap =
        activeToken.charStarts &&
        activeToken.charEnds &&
        splitIdx > 0 &&
        splitIdx < activeToken.charStarts.length &&
        activeToken.charEnds[splitIdx - 1] < activeToken.charStarts[splitIdx];

      const chooseSecondHalf =
        hasSoftHyphenGap
          ? safeCol >= activeToken.charStarts![splitIdx]
          : charRatio > splitFrac;

      if (!chooseSecondHalf) {
        targetWord = firstHalf;
        const localRatio = splitFrac > 0 ? charRatio / splitFrac : 0;
        caretIdx = Math.max(
          0,
          Math.min(firstLen, Math.round(localRatio * firstLen)),
        );
      } else {
        targetWord = secondHalf;
        const remFrac = 1 - splitFrac;
        const localRatio = remFrac > 0 ? Math.max(0, (charRatio - splitFrac) / remFrac) : 0;
        caretIdx = Math.max(
          0,
          Math.min(secondLen, Math.round(localRatio * secondLen)),
        );
      }
    }
  }

  return finalizeForwardTarget({
    viewportRect: {
      left: targetWord.left - 1.5,
      top: targetWord.top - 1,
      width: targetWord.width + 3,
      height: targetWord.height + 2,
    },
    caret: buildWordCaret(targetWord, caretIdx),
    matchedWord: true,
    matchedText: targetWord.text,
  });
}

function pointToRectDistance(x: number, y: number, w: PdfWord): number {
  const dx = x < w.left ? w.left - x : x > w.left + w.width ? x - (w.left + w.width) : 0;
  const dy = y < w.top ? w.top - y : y > w.top + w.height ? y - (w.top + w.height) : 0;
  return Math.hypot(dx, dy);
}

function findClickedPdfWord(words: ReadonlyArray<PdfWord>, vpX: number, vpY: number): PdfWord | null {
  let bestHit: PdfWord | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  let bestCenterDist = Number.POSITIVE_INFINITY;

  for (const w of words) {
    if (
      vpX >= w.left - 4 &&
      vpX <= w.left + w.width + 4 &&
      vpY >= w.top - 3 &&
      vpY <= w.top + w.height + 3
    ) {
      const dist = pointToRectDistance(vpX, vpY, w);
      const centerDist = Math.hypot(vpX - (w.left + w.width / 2), vpY - (w.top + w.height / 2));
      if (
        dist < bestDist - 1e-6 ||
        (Math.abs(dist - bestDist) <= 1e-6 && centerDist < bestCenterDist)
      ) {
        bestHit = w;
        bestDist = dist;
        bestCenterDist = centerDist;
      }
    }
  }
  if (bestHit) return bestHit;

  // Fallback: nearest word on same visual line within 16pt horizontally
  let bestSameLine: PdfWord | null = null;
  let bestDx = Number.POSITIVE_INFINITY;
  let bestDy = Number.POSITIVE_INFINITY;

  for (const w of words) {
    const centerY = w.top + w.height / 2;
    const dy = Math.abs(vpY - centerY);
    if (dy > 0.7 * w.height + 4) continue;
    const dx = vpX < w.left ? w.left - vpX : vpX > w.left + w.width ? vpX - (w.left + w.width) : 0;
    if (dx <= 16 && (dx < bestDx - 1e-6 || (Math.abs(dx - bestDx) <= 1e-6 && dy < bestDy))) {
      bestSameLine = w;
      bestDx = dx;
      bestDy = dy;
    }
  }

  return bestSameLine;
}

function getSourceNeighborNorms(
  tokens: ReadonlyArray<SourceToken>,
  idx: number,
  direction: -1 | 1,
  maxNorms: number,
  maxStep: number,
  allowedLines?: ReadonlySet<number> | null,
  fallbackLine?: number,
  logicalRows?: ReadonlyArray<DisplayMathLogicalRow>,
  originRow?: DisplayMathLogicalRow | null,
): string[] {
  const norms: string[] = [];
  for (
    let i = idx + direction, steps = 0;
    i >= 0 && i < tokens.length && steps < maxStep && norms.length < maxNorms;
    i += direction, steps++
  ) {
    if (allowedLines && !allowedLines.has(tokens[i].line ?? fallbackLine ?? 0)) {
      break;
    }
    if (
      logicalRows &&
      logicalRows.length > 0 &&
      originRow !== undefined &&
      findLogicalRowForToken(tokens[i], logicalRows) !== originRow
    ) {
      break;
    }
    if (tokens[i].kind !== 'macro' && tokens[i].norm.length > 0) {
      norms.push(tokens[i].norm);
    }
  }
  return norms;
}

function findNormIndex(
  pdfNorms: ReadonlyArray<string>,
  tok: { norm: string; rawSym?: string },
  allowCmexAlias: boolean,
): number {
  const exact = pdfNorms.indexOf(tok.norm);
  if (exact !== -1) return exact;
  if (allowCmexAlias) {
    for (let i = 0; i < pdfNorms.length; i++) {
      if (isCmexAliasMatch(tok, { norm: pdfNorms[i], rawSym: pdfNorms[i] })) {
        return i;
      }
    }
  }
  return -1;
}

function collectDisplayRowTokens(
  row: DisplayMathLogicalRow,
  tokByLine: Map<number, SourceToken[]>,
): SourceToken[] {
  const combined: SourceToken[] = [];
  for (const seg of row.segments) {
    const lineToks = tokByLine.get(seg.line);
    if (!lineToks || lineToks.length === 0) continue;
    for (const tok of lineToks) {
      if (tok.startCol >= seg.startCol && tok.startCol < seg.endCol) {
        combined.push(tok);
      }
    }
  }
  return combined;
}

function findLogicalRowForToken(
  tok: SourceToken,
  rows: ReadonlyArray<DisplayMathLogicalRow>,
): DisplayMathLogicalRow | null {
  const ln = tok.line;
  if (ln === undefined) return null;
  for (const r of rows) {
    if (
      r.segments.some(
        (seg) => seg.line === ln && tok.startCol >= seg.startCol && tok.startCol < seg.endCol,
      )
    ) {
      return r;
    }
  }
  return rows.find((r) => r.lines.includes(ln)) ?? null;
}

function computeDisplayBandOrdinalMap(
  bands: ReadonlyArray<MathRowBand>,
  targetBand: MathRowBand,
  logicalRows: ReadonlyArray<DisplayMathLogicalRow>,
  tokByLine: Map<number, SourceToken[]>,
  pageDisplayLines?: ReadonlyArray<number>,
): {
  ordinalMap: Map<number, number> | null;
  ordinalByRowIndex: Map<number, number> | null;
  ambiguousRow: boolean;
  constrainedLines: ReadonlySet<number> | null;
  pageLines: ReadonlySet<number> | null;
} {
  const pageLineSet =
    pageDisplayLines && pageDisplayLines.length > 0 ? new Set(pageDisplayLines) : null;
  const pageFilteredRows = pageLineSet
    ? logicalRows.filter((r) => r.lines.some((ln) => pageLineSet.has(ln)))
    : [];
  const pageLines =
    pageFilteredRows.length > 0 && pageFilteredRows.length < logicalRows.length
      ? new Set(pageFilteredRows.flatMap((r) => r.lines))
      : null;
  const maxAllScore = Math.max(
    ...logicalRows.map((r) =>
      scoreMathRowAgainstLine(targetBand.tokens, collectDisplayRowTokens(r, tokByLine)),
    ),
    0,
  );
  const maxPageScore =
    pageFilteredRows.length > 0
      ? Math.max(
          ...pageFilteredRows.map((r) =>
            scoreMathRowAgainstLine(targetBand.tokens, collectDisplayRowTokens(r, tokByLine)),
          ),
          0,
        )
      : -1;
  const pageFilteredAuthoritative =
    pageFilteredRows.length > 0 && (maxPageScore >= maxAllScore - 1e-6 || maxPageScore >= 0.6);
  const candidateRows = pageFilteredAuthoritative ? pageFilteredRows : logicalRows;
  const constrainedLines =
    pageFilteredAuthoritative && pageFilteredRows.length < logicalRows.length
      ? new Set(pageFilteredRows.flatMap((r) => r.lines))
      : null;

  if (logicalRows.length < 2) {
    return {
      ordinalMap: null,
      ordinalByRowIndex: null,
      ambiguousRow: false,
      constrainedLines,
      pageLines,
    };
  }
  const targetIdx = bands.indexOf(targetBand);
  if (targetIdx === -1) {
    return {
      ordinalMap: null,
      ordinalByRowIndex: null,
      ambiguousRow: false,
      constrainedLines,
      pageLines,
    };
  }

  const bandScore = (b: MathRowBand): number => {
    let best = 0;
    for (const r of candidateRows) {
      const s = scoreMathRowAgainstLine(b.tokens, collectDisplayRowTokens(r, tokByLine));
      if (s > best) best = s;
    }
    return best;
  };

  const bandBelongsToBlock = (b: MathRowBand): boolean =>
    b === targetBand || bandScore(b) > 0.45;

  let lo = targetIdx;
  let hi = targetIdx;
  while (lo > 0) {
    const prev = bands[lo - 1];
    const curr = bands[lo];
    if (Math.abs(curr.baselineY - prev.baselineY) > 58) break;
    if (!bandBelongsToBlock(prev)) break;
    lo--;
  }
  while (hi < bands.length - 1) {
    const next = bands[hi + 1];
    const curr = bands[hi];
    if (Math.abs(next.baselineY - curr.baselineY) > 58) break;
    if (!bandBelongsToBlock(next)) break;
    hi++;
  }

  const naturalBlockLen = hi - lo + 1;
  if (naturalBlockLen === candidateRows.length) {
    const out = new Map<number, number>();
    const outByRow = new Map<number, number>();
    if (naturalBlockLen === 1) {
      outByRow.set(candidateRows[0].rowIndex, 1);
      for (const ln of candidateRows[0].lines) {
        out.set(ln, 1);
      }
    } else {
      const bandFrac = (targetIdx - lo) / (naturalBlockLen - 1);
      for (let i = 0; i < candidateRows.length; i++) {
        const lineFrac = i / (candidateRows.length - 1);
        const weight = Math.max(0, 1 - Math.abs(bandFrac - lineFrac));
        outByRow.set(candidateRows[i].rowIndex, weight);
        for (const ln of candidateRows[i].lines) {
          const prev = out.get(ln);
          out.set(ln, prev === undefined ? weight : Math.max(prev, weight));
        }
      }
    }
    return {
      ordinalMap: out,
      ordinalByRowIndex: outByRow,
      ambiguousRow: false,
      constrainedLines,
      pageLines,
    };
  }

  const rowScores = candidateRows.map((r) =>
    scoreMathRowAgainstLine(targetBand.tokens, collectDisplayRowTokens(r, tokByLine)),
  );
  const maxScore = Math.max(...rowScores, 0);
  const tiedCount =
    maxScore > 0
      ? rowScores.filter((s) => Math.abs(s - maxScore) <= 1e-6).length
      : rowScores.length;
  return {
    ordinalMap: null,
    ordinalByRowIndex: null,
    ambiguousRow: tiedCount >= 2,
    constrainedLines,
    pageLines,
  };
}

const STRONG_MATH_LINE_SYMBOLS = new Set([
  ...RELATION_SYMBOLS,
  '+', '\u2212', '±', '×', '÷',
  '∫', '∑', '∏',
  '∈', '∉', '⊂', '⊃', '∪', '∩',
  '←', '↔',
]);

function displayBlockHasMultiAlignmentColumns(
  lines: ReadonlyArray<string>,
  block: DisplayMathBlock,
  analysis: AnalyzedDisplayMathBlock,
): boolean {
  for (let ln = block.startLine; ln <= block.endLine; ln++) {
    const info = analysis.byLine.get(ln);
    if (!info || info.isNonBody) continue;
    const rawLine = lines[ln - 1] ?? '';
    for (const seg of info.segments) {
      if (!seg.hasBody) continue;
      let ampersands = 0;
      let depth = 0;
      let nestedEnvDepth = 0;
      const hi = Math.min(seg.endCol, rawLine.length);
      for (let i = Math.max(0, seg.startCol); i < hi; i++) {
        const ch = rawLine[i];
        if (ch === '\\' && i + 1 < hi) {
          if (rawLine[i + 1] === 'b' && rawLine.startsWith('\\begin', i)) {
            const parsed = readBracedEnvName(rawLine, i + 6, hi);
            if (parsed) {
              if (!DISPLAY_MATH_ENVS.has(parsed.envName)) nestedEnvDepth += 1;
              i = parsed.nextPos - 1;
              continue;
            }
          } else if (rawLine[i + 1] === 'e' && rawLine.startsWith('\\end', i)) {
            const parsed = readBracedEnvName(rawLine, i + 4, hi);
            if (parsed) {
              if (!DISPLAY_MATH_ENVS.has(parsed.envName) && nestedEnvDepth > 0) nestedEnvDepth -= 1;
              i = parsed.nextPos - 1;
              continue;
            }
          }
          i += 1;
          continue;
        }
        if (ch === '{') {
          depth += 1;
        } else if (ch === '}' && depth > 0) {
          depth -= 1;
        } else if (ch === '&' && depth === 0 && nestedEnvDepth === 0) {
          ampersands += 1;
          if (ampersands >= 2) return true;
        }
      }
    }
  }
  return false;
}

const SAME_SIDE_KNOWN_TEXT_MACROS = new Set([
  'quad',
  'qquad',
  'enskip',
  'thinspace',
  'negthinspace',
  'enspace',
  'medspace',
  'thickspace',
  'space',
  'hfill',
  'vfill',
  'hfil',
  'vfil',
  'linebreak',
  'nolinebreak',
  'pagebreak',
  'nopagebreak',
  'newpage',
  'clearpage',
  'cleardoublepage',
  'eject',
  'supereject',
  'par',
  'newline',
  'noindent',
  'indent',
  'centering',
  'raggedright',
  'raggedleft',
  'normalfont',
  'rmfamily',
  'sffamily',
  'ttfamily',
  'bfseries',
  'mdseries',
  'itshape',
  'slshape',
  'scshape',
  'upshape',
  'tiny',
  'scriptsize',
  'footnotesize',
  'small',
  'normalsize',
  'large',
  'Large',
  'LARGE',
  'huge',
  'Huge',
  'leavevmode',
  'ignorespaces',
  'relax',
  'protect',
  'item',
  'maketitle',
  'tableofcontents',
  'appendix',
  'smallskip',
  'medskip',
  'bigskip',
  'vglue',
  'hglue',
  'vskip',
  'hskip',
  'vspace',
  'hspace',
  'allowbreak',
  'goodbreak',
  'filbreak',
  'slash',
  'textbackslash',
  'textbar',
  'textless',
  'textgreater',
  'textemdash',
  'textendash',
  'textquotedblleft',
  'textquotedblright',
  'textquoteleft',
  'textquoteright',
  'textbullet',
  'textperiodcentered',
  'dots',
  'ldots',
  'cdots',
  'vdots',
  'ddots',
  'dag',
  'ddag',
  'S',
  'P',
  'copyright',
  'pounds',
  'euro',
  'twocolumn',
  'onecolumn',
]);

function sliceMayContainOpaqueMacro(
  lines: ReadonlyArray<string>,
  fromLine: number,
  fromCol: number,
  toLine: number,
  toCol: number,
): boolean {
  for (let ln = fromLine; ln <= toLine; ln++) {
    const rawLine = lines[ln - 1] ?? '';
    const commentEnd = findUnescapedCommentStart(rawLine);
    let pos = ln === fromLine ? Math.max(0, fromCol) : 0;
    const end = ln === toLine ? Math.min(commentEnd, Math.max(0, toCol)) : commentEnd;
    while (pos < end) {
      const verbEnd = skipInlineVerbatim(rawLine, pos, end);
      if (verbEnd !== null) {
        pos = verbEnd;
        continue;
      }
      if (rawLine[pos] !== '\\') {
        pos += 1;
        continue;
      }
      if (pos + 1 >= end) break;
      const nextCh = rawLine[pos + 1];
      if (!isAsciiLetter(nextCh) && nextCh !== '@') {
        pos += 2;
        continue;
      }
      let cmdEnd = pos + 1;
      while (cmdEnd < end && (isAsciiLetter(rawLine[cmdEnd]) || rawLine[cmdEnd] === '@')) {
        cmdEnd++;
      }
      const cmd = rawLine.slice(pos + 1, cmdEnd);
      if (TEX_NON_EXEC_NEXT_TOKEN_CMDS.has(cmd)) {
        pos = cmdEnd;
        while (pos < end && (rawLine[pos] === ' ' || rawLine[pos] === '\t' || rawLine[pos] === '\r')) {
          pos += 1;
        }
        if (pos < end) {
          if (rawLine[pos] === '\\' && pos + 1 < end) {
            if (isAsciiLetter(rawLine[pos + 1]) || rawLine[pos + 1] === '@') {
              let litEnd = pos + 1;
              while (litEnd < end && (isAsciiLetter(rawLine[litEnd]) || rawLine[litEnd] === '@')) {
                litEnd++;
              }
              pos = litEnd;
            } else {
              pos += 2;
            }
          } else {
            pos += 1;
          }
        }
        continue;
      }
      const isKnown =
        cmd === 'begin' ||
        cmd === 'end' ||
        cmd === 'iftrue' ||
        cmd === 'iffalse' ||
        cmd === 'else' ||
        cmd === 'fi' ||
        ZERO_ARG_SKIP_MACROS.has(cmd) ||
        WRAP_MACRO_SPECS.has(cmd) ||
        SKIP_MACRO_SPECS.has(cmd) ||
        CITE_REF_MACROS.has(cmd) ||
        STANDARD_NON_OPAQUE_MATH_MACROS.has(cmd) ||
        MATH_WORD_OPERATORS.has(cmd) ||
        SAME_SIDE_KNOWN_TEXT_MACROS.has(cmd) ||
        Object.prototype.hasOwnProperty.call(LOGO_MACROS, cmd) ||
        Object.prototype.hasOwnProperty.call(SPECIAL_TEXT_LETTERS, cmd) ||
        Object.prototype.hasOwnProperty.call(MATH_COMMAND_TO_CANONICAL, cmd) ||
        LETTER_ACCENTS.has(cmd) ||
        TEX_PRIMITIVE_CONDITIONALS.has(cmd) ||
        TEX_NON_EXEC_BRACED_CMDS.has(cmd) ||
        TEX_DEF_CMDS.has(cmd) ||
        LATEX_NEWCMD_CMDS.has(cmd);
      if (!isKnown) {
        return true;
      }
      pos = cmdEnd;
    }
  }
  return false;
}

function makeEmptyScanDocumentMeta(
  lengthMaxLine: number,
  breakMinLine: number,
  breakMaxLine: number,
  displayStartLine?: number,
): ScanDocumentMeta {
  return {
    lengthMaxLine,
    breakMinLine,
    breakMaxLine,
    displayStartLine,
    breaks: [],
    inactiveByLine: new Map(),
    uncertainByLine: new Map(),
    isTwoColumn: false,
    twoColAtDisplayStartLine: false,
    twoColChangesOnDisplayStartLine: [],
    layoutAtBreakMinLine: 'default',
    layoutChanges: [],
    centeringAtDisplayStartLine: false,
    centeringChangesOnDisplayStartLine: [],
    isFleqn: false,
    fleqnAtDisplayStartLine: false,
    fleqnChangesOnDisplayStartLine: [],
  };
}

function getActiveLineSegmentsForMeta(
  metaObj: Pick<ScanDocumentMeta, 'inactiveByLine' | 'uncertainByLine'>,
  ln: number,
  sCol: number,
  eCol: number,
  includeUncertain: boolean,
): Array<[number, number]> {
  let segs: Array<[number, number]> = [[sCol, eCol]];
  const subtractIntervals = (
    intervals: ReadonlyArray<{ startCol: number; endCol: number }> | undefined,
  ): void => {
    if (!intervals || intervals.length === 0 || segs.length === 0) return;
    for (const iv of intervals) {
      const next: Array<[number, number]> = [];
      for (const [a, b] of segs) {
        if (iv.endCol <= a || iv.startCol >= b) {
          next.push([a, b]);
        } else {
          if (iv.startCol > a) next.push([a, iv.startCol]);
          if (iv.endCol < b) next.push([iv.endCol, b]);
        }
      }
      segs = next;
      if (segs.length === 0) break;
    }
  };
  subtractIntervals(metaObj.inactiveByLine.get(ln));
  if (!includeUncertain) {
    subtractIntervals(metaObj.uncertainByLine.get(ln));
  }
  return segs;
}

function childRangeHasVisibleContent(
  childLines: ReadonlyArray<string>,
  childMeta: ScanDocumentMeta,
  fromLine: number,
  fromCol: number,
  toLine: number,
  toCol: number,
  declaredLengths: ReadonlySet<string>,
  includeUncertain = false,
): boolean {
  if (fromLine > toLine || (fromLine === toLine && fromCol >= toCol)) {
    return false;
  }
  for (let ln = fromLine; ln <= toLine; ln++) {
    const rawLine = childLines[ln - 1] ?? '';
    const commentEnd = findUnescapedCommentStart(rawLine);
    const sCol = ln === fromLine ? Math.max(0, fromCol) : 0;
    const eCol = ln === toLine ? Math.min(commentEnd, Math.max(sCol, toCol)) : commentEnd;
    if (eCol <= sCol) continue;
    for (const [a, b] of getActiveLineSegmentsForMeta(childMeta, ln, sCol, eCol, includeUncertain)) {
      if (b <= a) continue;
      const segText = rawLine.slice(a, b);
      if (
        hasInlineMathSyntax(segText) ||
        /\\\[|\$\$|\\begin\{/.test(segText) ||
        sliceMayContainOpaqueMacro(childLines, ln, a, ln, b)
      ) {
        return true;
      }
      const toks = tokenizeLatexLine(segText, ln, {
        includeMathSymbols: true,
        mathMode: false,
        initialInMath: false,
        declaredLengthMacros: declaredLengths,
      });
      if (toks.some((t) => t.norm.length > 0 || t.kind === 'macro')) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Refine an inverse SyncTeX jump to exact `[fromCol, toCol]` word bounds and `cursorCol`
 * inside the source file using PDF text geometry and surrounding token context.
 */
export function refineInverseSyncTarget(
  pageTextData: PdfPageTextData | null | undefined,
  vpX: number,
  vpY: number,
  sourceFileText: string,
  syncTexLine: number,
  opts?: {
    fromKeyboard?: boolean;
    pageDisplayLines?: ReadonlyArray<number>;
    declaredLengthMacros?: ReadonlySet<string>;
    declaredGlueMacros?: ReadonlySet<string>;
    isFleqn?: boolean;
    syncTexLineRects?: ReadonlyArray<SyncTexRect>;
    syncTexLinePages?: ReadonlyArray<number>;
    getSyncTexLinePages?: (line: number) => ReadonlyArray<number>;
  },
): RefinedInverseTarget {
  const lines = sourceFileText.split(/\r\n|\r|\n/);
  const lineCount = Math.max(1, lines.length);
  const baseLine = Math.max(
    1,
    Math.min(Number.isFinite(syncTexLine) ? Math.round(syncTexLine) : 1, lineCount),
  );
  const firstNonWsFor = (ln: number): number => {
    const idx = (lines[ln - 1] ?? '').search(/\S/);
    return idx === -1 ? 0 : idx;
  };

  const collapsedFallbackFor = (
    targetLine: number,
    extra?: { clickedWordRect?: SyncTexRect; clickedCaret?: PdfSyncCaret },
  ): RefinedInverseTarget => {
    const col = firstNonWsFor(targetLine);
    return {
      line: targetLine,
      fromCol: col,
      toCol: col,
      cursorCol: col,
      matchedWord: false,
      matchQuality: 'fallback',
      ...extra,
    };
  };

  // Keep opts typed/consumed cleanly (keyboard jumps still match if a word sits near center,
  // and fall back cleanly to beginning of baseLine when center hits whitespace)
  void opts;
  const pageLineSet =
    opts?.pageDisplayLines && opts.pageDisplayLines.length > 0
      ? new Set(opts.pageDisplayLines)
      : null;

  const allDisplayBlocks = collectAllDisplayMathBlocks(lines);
  const displayBlock = findDisplayMathBlockInList(allDisplayBlocks, baseLine);
  let minLine = Math.max(1, baseLine - 2);
  let maxLine = Math.min(lineCount, baseLine + 2);
  if (displayBlock) {
    minLine = Math.min(minLine, displayBlock.startLine);
    maxLine = Math.max(maxLine, displayBlock.endLine);
  }
  const lengthMaxLine = displayBlock ? displayBlock.endLine : Math.min(lineCount, baseLine + 2);
  const docMeta = makeEmptyScanDocumentMeta(lengthMaxLine, minLine, maxLine, displayBlock?.startLine);
  const declMeta = opts?.declaredLengthMacros
    ? DECLARED_LENGTH_META.get(opts.declaredLengthMacros)
    : undefined;
  const localDeclaredLengths = new Set<string>(
    declMeta ? declMeta.externalLengths : (opts?.declaredLengthMacros ?? []),
  );
  const localDeclaredGlues = new Set<string>(
    declMeta ? declMeta.externalGlues : (opts?.declaredGlueMacros ?? []),
  );
  if (opts?.declaredGlueMacros) {
    for (const g of opts.declaredGlueMacros) {
      if (!declMeta || !declMeta.allGlues.has(g)) {
        localDeclaredGlues.add(g);
        localDeclaredLengths.add(g);
      }
    }
  }
  const localRegisterOverrides = new Map<string, TexRegisterKind>(
    declMeta?.externalOverrides ?? [],
  );
  const localKnownConditionals = new Map<string, TexCondValue>(
    declMeta?.externalConditionals ?? [],
  );
  const localNewifSetters = new Map<string, { flag: string; value: 'true' | 'false' }>(
    declMeta?.externalSetters ?? [],
  );
  const localGroupStack = cloneTexGroupStack(declMeta?.externalGroupStack ?? []);
  const callerForcedFalse =
    opts?.isFleqn === false && (!declMeta?.fromProject || Boolean(declMeta.finalIsFleqn));
  if (callerForcedFalse) {
    for (const frame of localGroupStack) {
      frame.isFleqn = undefined;
    }
  }
  const initialFleqn = callerForcedFalse
    ? false
    : declMeta?.fromProject
      ? opts?.isFleqn === true && !declMeta.finalIsFleqn
        ? true
        : Boolean(declMeta.externalRootFleqn)
      : opts?.isFleqn === false
        ? false
        : Boolean(opts?.isFleqn ?? declMeta?.externalIsFleqn);
  const localFleqnState = { root: initialFleqn };
  const localLayoutState: { docLayout: TexColumnLayoutMode; rootCentered: boolean } = {
    docLayout: declMeta?.externalDocLayout ?? 'default',
    rootCentered: Boolean(declMeta?.externalRootCentered),
  };
  const localLoadedPackages = new Set<string>(declMeta?.externalLoadedPackages ?? []);

  const projCtx = declMeta?.projectContext;
  let replayIncludeHandler:
    | ((cmd: string, args: string[], site: ResolvedIncludeSite) => boolean)
    | undefined;
  if (projCtx) {
    const activeReplayFiles = new Set<string>(projCtx.normTarget ? [projCtx.normTarget] : []);
    let replayCount = 0;
    const scanReplayChild = (
      childPath: string,
      parentMeta?: ScanDocumentMeta,
      site?: ResolvedIncludeSite,
    ): void => {
      if (!childPath || activeReplayFiles.has(childPath) || replayCount >= 64) return;
      const childText = projCtx.fileMap.get(childPath);
      if (childText === undefined) return;
      activeReplayFiles.add(childPath);
      replayCount += 1;
      try {
        const childDir = dirnameTexPath(childPath);
        const childLines = childText.split(/\r\n|\r|\n/);
        const trackChildBreaks = Boolean(
          parentMeta &&
            site &&
            site.endLine >= parentMeta.breakMinLine &&
            site.line <= parentMeta.breakMaxLine,
        );
        const childMeta = trackChildBreaks
          ? makeEmptyScanDocumentMeta(
              Number.MAX_SAFE_INTEGER,
              1,
              Math.max(1, childLines.length),
            )
          : undefined;
        scanLengthDeclarationsCore(
          childLines,
          undefined,
          localDeclaredLengths,
          makeIncludeHandler(childDir, childMeta),
          localKnownConditionals,
          localNewifSetters,
          localGroupStack,
          childMeta,
          localDeclaredGlues,
          localFleqnState,
          localRegisterOverrides,
          localLayoutState,
        );
        if (childMeta && parentMeta && site && childMeta.breaks.length > 0) {
          const sortedChildBreaks = [...childMeta.breaks].sort(
            (a, b) => a.line - b.line || a.col - b.col,
          );
          const lastChildLn = Math.max(1, childLines.length);
          const lastChildLen = (childLines[lastChildLn - 1] ?? '').length;
          const firstCb = sortedChildBreaks[0];
          const lastCb = sortedChildBreaks[sortedChildBreaks.length - 1];
          const firstHasVisBefore =
            Boolean(firstCb.hasVisibleBefore) ||
            childRangeHasVisibleContent(
              childLines,
              childMeta,
              1,
              0,
              firstCb.line,
              firstCb.col,
              localDeclaredLengths,
            );
          const lastHasVisAfter =
            Boolean(lastCb.hasVisibleAfter) ||
            childRangeHasVisibleContent(
              childLines,
              childMeta,
              lastCb.endLine,
              lastCb.endCol,
              lastChildLn,
              lastChildLen,
              localDeclaredLengths,
            );
          for (let k = 0; k < sortedChildBreaks.length; k++) {
            const cb = sortedChildBreaks[k];
            let sepFromPrev = false;
            if (k > 0) {
              const prev = sortedChildBreaks[k - 1];
              const sameChildSite =
                prev.line === cb.line &&
                prev.col === cb.col &&
                prev.endLine === cb.endLine &&
                prev.endCol === cb.endCol;
              sepFromPrev = sameChildSite
                ? Boolean(cb.separatedFromPrev)
                : Boolean(prev.hasVisibleAfter || cb.hasVisibleBefore) ||
                  childRangeHasVisibleContent(
                    childLines,
                    childMeta,
                    prev.endLine,
                    prev.endCol,
                    cb.line,
                    cb.col,
                    localDeclaredLengths,
                  );
            }
            parentMeta.breaks.push({
              line: site.line,
              col: site.col,
              endLine: site.endLine,
              endCol: site.endCol,
              kind: cb.kind,
              certain: cb.certain && site.certain,
              layoutMode: cb.layoutMode ?? site.layoutMode,
              separatedFromPrev: k > 0 ? sepFromPrev : undefined,
              hasVisibleBefore: k === 0 ? firstHasVisBefore : undefined,
              hasVisibleAfter:
                k === sortedChildBreaks.length - 1 ? lastHasVisAfter : undefined,
            });
          }
        }
      } finally {
        activeReplayFiles.delete(childPath);
      }
    };
    const makeIncludeHandler =
      (curDir: string, parentMeta?: ScanDocumentMeta) =>
      (cmd: string, args: string[], site: ResolvedIncludeSite): boolean => {
        const trackSite = Boolean(
          parentMeta &&
            site.endLine >= parentMeta.breakMinLine &&
            site.line <= parentMeta.breakMaxLine,
        );
        const prevBreakLen = parentMeta ? parentMeta.breaks.length : 0;
        const stop = dispatchProjectInclude(
          cmd,
          args,
          curDir,
          projCtx.fileMap,
          projCtx.mainDir,
          localKnownConditionals,
          (childPath) => scanReplayChild(childPath, parentMeta, site),
          () => false,
          localLoadedPackages,
          site.certain,
        );
        if (cmd === 'include' && trackSite && parentMeta && parentMeta.breaks.length === prevBreakLen) {
          parentMeta.breaks.push({
            line: site.line,
            col: site.col,
            endLine: site.endLine,
            endCol: site.endCol,
            kind: 'page',
            certain: site.certain,
            layoutMode: site.layoutMode,
          });
        }
        return stop;
      };
    replayIncludeHandler = makeIncludeHandler(dirnameTexPath(projCtx.normTarget), docMeta);
  }

  scanLengthDeclarationsCore(
    lines,
    maxLine,
    localDeclaredLengths,
    replayIncludeHandler,
    localKnownConditionals,
    localNewifSetters,
    localGroupStack,
    docMeta,
    localDeclaredGlues,
    localFleqnState,
    localRegisterOverrides,
    localLayoutState,
  );
  const effectiveDeclaredLengths =
    !declMeta?.fromProject && opts?.declaredLengthMacros && opts.declaredLengthMacros.size > 0
      ? new Set([...localDeclaredLengths, ...opts.declaredLengthMacros])
      : localDeclaredLengths;
  const displayBlockAnalysis = displayBlock
    ? analyzeDisplayMathBlock(lines, displayBlock.startLine, displayBlock.endLine, {
        envName: displayBlock.envName,
        declaredLengthMacros: effectiveDeclaredLengths,
      })
    : null;
  const blockHasMultiAlignmentColumns =
    displayBlock && displayBlockAnalysis
      ? displayBlockHasMultiAlignmentColumns(lines, displayBlock, displayBlockAnalysis)
      : false;
  const isLineNonBody = (ln: number): boolean =>
    displayBlockAnalysis?.byLine.get(ln)?.isNonBody ?? isNonBodyDisplayLine(lines[ln - 1] ?? '');
  const displayLogicalRows = displayBlock
    ? collectDisplayMathLogicalRows(
        lines,
        displayBlock.startLine,
        displayBlock.endLine,
        displayBlockAnalysis ?? undefined,
      )
    : [];

  let displayPageHintLines: ReadonlySet<number> | null = null;
  if (displayBlock && pageLineSet) {
    const hinted: number[] = [];
    let totalBody = 0;
    for (let ln = displayBlock.startLine; ln <= displayBlock.endLine; ln++) {
      if (isLineNonBody(ln)) continue;
      totalBody += 1;
      if (pageLineSet.has(ln)) {
        hinted.push(ln);
      }
    }
    if (hinted.length > 0 && hinted.length < totalBody) {
      displayPageHintLines = new Set(hinted);
    }
  }

  const pickBestBodyLine = (
    rowScoreByLine?: Map<number, number>,
    constrainedLines?: ReadonlySet<number> | null,
  ): number => {
    if (!displayBlock) return baseLine;
    const scanRange = (limitSet: ReadonlySet<number> | null): number => {
      let bestLn = -1;
      let bestScore = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let ln = displayBlock.startLine; ln <= displayBlock.endLine; ln++) {
        if (limitSet && !limitSet.has(ln)) continue;
        if (isLineNonBody(ln)) continue;
        const s = rowScoreByLine?.get(ln) ?? 0;
        const dist = Math.abs(ln - baseLine);
        if (bestLn === -1 || s > bestScore + 1e-6 || (Math.abs(s - bestScore) <= 1e-6 && dist < bestDist)) {
          bestLn = ln;
          bestScore = s;
          bestDist = dist;
        }
      }
      return bestLn;
    };
    const effectiveSet = constrainedLines ?? displayPageHintLines;
    if (effectiveSet && effectiveSet.size > 0) {
      const constrained = scanRange(effectiveSet);
      if (constrained !== -1) return constrained;
    }
    const unrestricted = scanRange(null);
    return unrestricted !== -1 ? unrestricted : baseLine;
  };

  const baseIsPureDelimiter = Boolean(displayBlock && isLineNonBody(baseLine));

  if (
    !pageTextData ||
    !pageTextData.spans ||
    pageTextData.spans.length === 0 ||
    !Number.isFinite(vpX) ||
    !Number.isFinite(vpY)
  ) {
    return collapsedFallbackFor(
      baseIsPureDelimiter ? pickBestBodyLine(undefined, displayPageHintLines) : baseLine,
    );
  }

  const rot = normalizeRotation(pageTextData.rotation);
  const W = Number.isFinite(pageTextData.viewportWidth) ? pageTextData.viewportWidth : 0;
  const H = Number.isFinite(pageTextData.viewportHeight) ? pageTextData.viewportHeight : 0;
  const hasRotation = rot !== 0 && W > 0 && H > 0;
  const uPt = hasRotation ? toUnrotatedPoint(vpX, vpY, W, H, rot) : { x: vpX, y: vpY };
  const uVpX = uPt.x;
  const uVpY = uPt.y;
  const unrotPageData = hasRotation ? toUnrotatedPageData(pageTextData) : pageTextData;
  const vw = Number.isFinite(unrotPageData.viewportWidth) ? unrotPageData.viewportWidth : 0;
  const unrotSyncTexLineRects =
    opts?.syncTexLineRects && opts.syncTexLineRects.length > 0
      ? opts.syncTexLineRects.map((r) => (hasRotation ? toUnrotatedRect(r, W, H, rot) : r))
      : null;
  const unrotVisualLines = groupSpansIntoLines(filterDecorativePdfSpans(unrotPageData.spans));
  const pageColSplitX = detectPageColumnSplitX(
    unrotVisualLines.map((vl) =>
      vl.spans.map((s) => ({
        left: s.left,
        right: s.left + Math.max(0, s.width),
        text: s.str,
      })),
    ),
    unrotPageData.viewportWidth,
    displayBlockAnalysis?.explicitTagLabels,
  );
  const detectTwoColFallbackSplitX = (): number | null => {
    if (pageColSplitX !== null || vw < 200 || unrotVisualLines.length === 0) {
      return null;
    }
    const isPureTagSpan = (raw: string): boolean => {
      const trimmed = raw.trim();
      if (!trimmed) return false;
      if (/^\(\d+(?:\.\d+)*[a-z]?\)$/i.test(trimmed)) return true;
      return Boolean(
        displayBlockAnalysis?.explicitTagLabels &&
          displayBlockAnalysis.explicitTagLabels.size > 0 &&
          displayBlockAnalysis.explicitTagLabels.has(normalizeEquationTagText(trimmed)),
      );
    };
    const spansFlat: Array<{
      left: number;
      right: number;
      center: number;
      text: string;
      isPureTag: boolean;
    }> = [];
    for (const vl of unrotVisualLines) {
      for (const sp of vl.spans) {
        const trimmed = sp.str.trim();
        if (!trimmed || !Number.isFinite(sp.left)) continue;
        const left = sp.left;
        const right = sp.left + Math.max(0, sp.width);
        spansFlat.push({
          left,
          right,
          center: (left + right) * 0.5,
          text: trimmed,
          isPureTag: isPureTagSpan(trimmed),
        });
      }
    }
    if (spansFlat.length < 2) return null;

    const sortedIntervals = spansFlat
      .map((s) => ({ left: s.left, right: s.right }))
      .sort((a, b) => a.left - b.left);
    const mergedIntervals: Array<{ left: number; right: number }> = [];
    for (const iv of sortedIntervals) {
      const prev = mergedIntervals[mergedIntervals.length - 1];
      if (prev && iv.left <= prev.right) {
        prev.right = Math.max(prev.right, iv.right);
      } else {
        mergedIntervals.push({ left: iv.left, right: iv.right });
      }
    }

    const mid = vw * 0.5;
    const bandLo = vw * 0.45;
    const bandHi = vw * 0.55;
    const candXs: number[] = [mid];
    for (let i = 1; i < mergedIntervals.length; i++) {
      const gap = mergedIntervals[i].left - mergedIntervals[i - 1].right;
      if (gap >= 8) {
        const gMid = (mergedIntervals[i - 1].right + mergedIntervals[i].left) * 0.5;
        if (
          gMid >= bandLo &&
          gMid <= bandHi &&
          !candXs.some((existing) => Math.abs(existing - gMid) < 0.5)
        ) {
          candXs.push(gMid);
        }
      }
    }

    for (const candX of candXs) {
      if (spansFlat.some((s) => s.left < candX && s.right > candX)) continue;
      let leftMinLeft = Number.POSITIVE_INFINITY;
      let leftMaxRight = Number.NEGATIVE_INFINITY;
      let rightMinLeft = Number.POSITIVE_INFINITY;
      let rightMaxRight = Number.NEGATIVE_INFINITY;
      let rightHasProseWord = false;
      let rightHasNonPageCentered = false;
      for (const s of spansFlat) {
        if (s.isPureTag) continue;
        if (s.center < candX) {
          leftMinLeft = Math.min(leftMinLeft, s.left);
          leftMaxRight = Math.max(leftMaxRight, s.right);
        } else {
          rightMinLeft = Math.min(rightMinLeft, s.left);
          rightMaxRight = Math.max(rightMaxRight, s.right);
          if (!(s.left < mid && s.right > mid && Math.abs(s.center - mid) <= vw * 0.08)) {
            rightHasNonPageCentered = true;
          }
          if (/\p{L}{2,}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(s.text)) {
            rightHasProseWord = true;
          }
        }
      }
      if (!Number.isFinite(leftMinLeft) || !Number.isFinite(rightMinLeft)) continue;
      if (leftMinLeft >= vw * 0.42) continue;
      if (rightMinLeft > vw * 0.68) continue;
      if (rightMinLeft < vw * 0.48 && rightMaxRight <= vw * 0.6) continue;
      if (!rightHasNonPageCentered) continue;
      if (rightMinLeft - leftMaxRight < 8) continue;
      if (unrotVisualLines.length < 2 && !rightHasProseWord) continue;
      return candX;
    }
    return null;
  };
  const breakColSplitX = pageColSplitX ?? detectTwoColFallbackSplitX();
  const getLayoutModeAt = (
    ln: number,
    col: number,
    strictSameLine = false,
  ): TexColumnLayoutMode => {
    let mode: TexColumnLayoutMode = docMeta.layoutAtBreakMinLine;
    for (const chg of docMeta.layoutChanges) {
      if (
        chg.line < ln ||
        (chg.line === ln && (strictSameLine ? chg.col < col : chg.col <= col))
      ) {
        mode = chg.mode;
      } else {
        break;
      }
    }
    return mode;
  };

  const filterItemsBySplitX = <T extends { left: number; width: number }>(
    items: ReadonlyArray<T>,
    targetX: number,
    splitX: number | null,
  ): T[] => {
    if (splitX === null) return [...items];
    const targetLeft = targetX < splitX;
    return items.filter((it) => (it.left + it.width * 0.5 < splitX) === targetLeft);
  };
  const filterItemsToCol = <T extends { left: number; width: number }>(
    items: ReadonlyArray<T>,
    targetX: number,
  ): T[] => filterItemsBySplitX(items, targetX, pageColSplitX);

  let hasMathInWindow = displayBlock !== null;
  if (!hasMathInWindow) {
    for (let ln = minLine; ln <= maxLine; ln++) {
      if (hasInlineMathSyntax(lines[ln - 1] ?? '')) {
        hasMathInWindow = true;
        break;
      }
    }
  }

  let scopedLiteralParenTags: ReadonlySet<string> | undefined;
  if (displayBlock && displayBlockAnalysis) {
    if (baseIsPureDelimiter) {
      scopedLiteralParenTags = displayBlockAnalysis.standaloneLiteralParenTags;
    } else {
      const rowStandalone = new Set<string>();
      for (const baseLogicalRow of displayLogicalRows) {
        if (!baseLogicalRow.lines.includes(baseLine)) continue;
        for (const ln of baseLogicalRow.lines) {
          const lineTags = displayBlockAnalysis.byLine.get(ln)?.standaloneLiteralParenTags;
          if (lineTags) {
            for (const tag of lineTags) {
              rowStandalone.add(tag);
            }
          }
        }
      }
      scopedLiteralParenTags = rowStandalone;
    }
  }

  const words: PdfWord[] = hasMathInWindow
    ? buildPdfMathTokens(unrotPageData, displayBlock !== null, {
        allowEquationTags: displayBlock
          ? displayBlockCanHaveTags(
              displayBlock.envName,
              Boolean(displayBlockAnalysis?.hasExplicitTag),
            )
          : true,
        literalParenTags: scopedLiteralParenTags,
        multiChunkLiteralParenTags:
          displayBlockAnalysis && displayBlockAnalysis.literalParenTags.size > 0
            ? displayBlockAnalysis.literalParenTags
            : undefined,
        explicitTagLabels:
          displayBlockAnalysis && displayBlockAnalysis.explicitTagLabels.size > 0
            ? displayBlockAnalysis.explicitTagLabels
            : undefined,
      })
    : buildPdfTextWords(unrotPageData);

  if (words.length === 0) {
    return collapsedFallbackFor(
      baseIsPureDelimiter ? pickBestBodyLine(undefined, displayPageHintLines) : baseLine,
    );
  }

  let clickedWord = findClickedPdfWord(words, uVpX, uVpY);
  let proseWordsCache: PdfWord[] | null = hasMathInWindow ? null : words;
  if (!clickedWord && hasMathInWindow) {
    proseWordsCache = buildPdfTextWords(unrotPageData);
    clickedWord = findClickedPdfWord(proseWordsCache, uVpX, uVpY);
  }

  if (!clickedWord) {
    return collapsedFallbackFor(
      baseIsPureDelimiter ? pickBestBodyLine(undefined, displayPageHintLines) : baseLine,
    );
  }

  const closestCharIdxFor = (w: PdfWord): number => {
    if (
      w.charOffsets &&
      w.dirX !== undefined &&
      w.dirY !== undefined &&
      w.advanceOriginX !== undefined &&
      w.advanceOriginY !== undefined
    ) {
      const proj = (uVpX - w.advanceOriginX) * w.dirX + (uVpY - w.advanceOriginY) * w.dirY;
      let bestIdx = 0;
      let minD = Number.POSITIVE_INFINITY;
      for (let c = 0; c < w.charOffsets.length; c++) {
        const d = Math.abs(proj - w.charOffsets[c]);
        if (d < minD) {
          minD = d;
          bestIdx = c;
        }
      }
      return bestIdx;
    }
    let bestIdx = 0;
    let minDx = Number.POSITIVE_INFINITY;
    for (let c = 0; c < w.charXs.length; c++) {
      const dx = Math.abs(uVpX - w.charXs[c]);
      if (dx < minDx) {
        minDx = dx;
        bestIdx = c;
      }
    }
    return bestIdx;
  };

  const buildClickedGeometry = (
    w: PdfWord,
    charIdx: number,
  ): { clickedWordRect: SyncTexRect; clickedCaret: PdfSyncCaret } => {
    const rawRect: SyncTexRect = {
      left: w.left - 1.5,
      top: w.top - 1,
      width: w.width + 3,
      height: w.height + 2,
    };
    const rawCaret = buildWordCaret(w, charIdx);
    if (!hasRotation) {
      return { clickedWordRect: rawRect, clickedCaret: rawCaret };
    }
    return {
      clickedWordRect: fromUnrotatedRect(rawRect, W, H, rot),
      clickedCaret: fromUnrotatedCaret(rawCaret, W, H, rot),
    };
  };

  const clickedCharIdx = closestCharIdxFor(clickedWord);
  const baseGeom = buildClickedGeometry(clickedWord, clickedCharIdx);

  const getPagesForLine = (ln: number): ReadonlyArray<number> | null => {
    if (opts?.getSyncTexLinePages) {
      return opts.getSyncTexLinePages(ln);
    }
    if (opts?.syncTexLinePages && ln === baseLine) {
      return opts.syncTexLinePages;
    }
    return null;
  };
  const displayPageSet = new Set<number>();
  if (displayBlock) {
    for (let ln = displayBlock.startLine; ln <= displayBlock.endLine; ln++) {
      const lnPages = getPagesForLine(ln);
      if (lnPages) {
        for (const p of lnPages) {
          if (Number.isFinite(p) && p >= 1) {
            displayPageSet.add(p);
          }
        }
      }
    }
  }
  const displayPages = Array.from(displayPageSet).sort((a, b) => a - b);

  interface ProseBreakInfo {
    side: 'after' | 'before';
    breaks: ExplicitBreakHit[];
    pageBreakCount: number;
    anyBreakCount: number;
    certainStrictSteps: number;
    allStrictSteps: number;
    certainFarSteps: number;
    allFarSteps: number;
    certainBetweenKinds: Array<'page' | 'columnOrPage'>;
    allBetweenKinds: Array<'page' | 'columnOrPage'>;
    certainFarKinds: Array<'page' | 'columnOrPage'>;
    allFarKinds: Array<'page' | 'columnOrPage'>;
    hasCertainBreak: boolean;
    nearestBreak: ExplicitBreakHit;
  }

  const advanceTwoCol = (
    startCol: 0 | 1,
    kinds: ReadonlyArray<'page' | 'columnOrPage'>,
  ): { pageOffset: number; col: 0 | 1 } => {
    let pageOffset = 0;
    let col: 0 | 1 = startCol;
    for (const k of kinds) {
      if (k === 'page') {
        pageOffset += 1;
        col = 0;
      } else if (col === 0) {
        col = 1;
      } else {
        pageOffset += 1;
        col = 0;
      }
    }
    return { pageOffset, col };
  };

  const retreatTwoCol = (
    startCol: 0 | 1,
    kinds: ReadonlyArray<'page' | 'columnOrPage'>,
  ): { pageOffset: number; col: 0 | 1 } => {
    let pageOffset = 0;
    let col: 0 | 1 = startCol;
    for (const k of kinds) {
      if (k === 'page') {
        pageOffset += 1;
        col = 1;
      } else if (col === 1) {
        col = 0;
      } else {
        pageOffset += 1;
        col = 1;
      }
    }
    return { pageOffset, col };
  };

  const activeLineSegments = (
    ln: number,
    sCol: number,
    eCol: number,
    includeUncertain: boolean,
  ): Array<[number, number]> =>
    getActiveLineSegmentsForMeta(docMeta, ln, sCol, eCol, includeUncertain);

  const sliceHasVisibleContent = (
    fromLine: number,
    fromCol: number,
    toLine: number,
    toCol: number,
    includeUncertain = false,
  ): boolean => {
    if (fromLine > toLine || (fromLine === toLine && fromCol >= toCol)) {
      return false;
    }
    for (let ln = fromLine; ln <= toLine; ln++) {
      const rawLine = lines[ln - 1] ?? '';
      const sCol = ln === fromLine ? Math.max(0, fromCol) : 0;
      const eCol = ln === toLine ? Math.min(rawLine.length, Math.max(sCol, toCol)) : rawLine.length;
      if (eCol <= sCol) continue;
      for (const [segStart, segEnd] of activeLineSegments(ln, sCol, eCol, includeUncertain)) {
        if (segEnd <= segStart) continue;
        const toks = tokenizeLatexLine(rawLine.slice(segStart, segEnd), ln, {
          includeMathSymbols: true,
          mathMode: false,
          initialInMath: false,
          declaredLengthMacros: effectiveDeclaredLengths,
        });
        if (toks.some((t) => t.norm.length > 0 || t.kind === 'macro')) {
          return true;
        }
        if (sliceMayContainOpaqueMacro(lines, ln, segStart, ln, segEnd)) {
          return true;
        }
      }
    }
    return false;
  };

  const hasVisibleBetweenBreaks = (
    prev: ExplicitBreakHit,
    nxt: ExplicitBreakHit,
    includeUncertain = false,
  ): boolean => {
    const sameSite =
      prev.line === nxt.line &&
      prev.col === nxt.col &&
      prev.endLine === nxt.endLine &&
      prev.endCol === nxt.endCol;
    if (sameSite) {
      return Boolean(nxt.separatedFromPrev);
    }
    return (
      Boolean(prev.hasVisibleAfter || nxt.hasVisibleBefore) ||
      sliceHasVisibleContent(prev.endLine, prev.endCol, nxt.line, nxt.col, includeUncertain)
    );
  };

  const hasVisibleBeforeBreak = (
    list: ReadonlyArray<ExplicitBreakHit>,
    k: number,
    startLine: number,
    startCol: number,
    includeUncertain = false,
  ): boolean =>
    k > 0
      ? hasVisibleBetweenBreaks(list[k - 1], list[k], includeUncertain)
      : Boolean(list[0].hasVisibleBefore) ||
        sliceHasVisibleContent(startLine, startCol, list[0].line, list[0].col, includeUncertain);

  const hasVisibleAfterBreak = (
    list: ReadonlyArray<ExplicitBreakHit>,
    k: number,
    endLine: number,
    endCol: number,
    includeUncertain = false,
  ): boolean =>
    k + 1 < list.length
      ? hasVisibleBetweenBreaks(list[k], list[k + 1], includeUncertain)
      : Boolean(list[k].hasVisibleAfter) ||
        sliceHasVisibleContent(list[k].endLine, list[k].endCol, endLine, endCol, includeUncertain);

  let displayStartBoundCol = 0;
  let displayEndBoundCol = 0;
  let displayLayoutStopCol = 0;
  if (displayBlock) {
    const startLineInfo = displayBlockAnalysis?.byLine.get(displayBlock.startLine);
    const startBodySegs = startLineInfo?.segments.filter((s) => s.hasBody);
    const startLineRaw = lines[displayBlock.startLine - 1] ?? '';
    const startFirstBody = startBodySegs && startBodySegs.length > 0 ? startBodySegs[0] : undefined;
    const startProse0 = startLineInfo?.proseRanges?.[0];
    displayStartBoundCol = startFirstBody ? startFirstBody.startCol : -1;
    if (displayStartBoundCol < 0 && startLineInfo?.proseRanges) {
      let maxLeadingCol = -1;
      for (const pr of startLineInfo.proseRanges) {
        if (pr.endCol < startLineRaw.length || displayBlock.startLine < displayBlock.endLine) {
          maxLeadingCol = Math.max(maxLeadingCol, pr.endCol);
        }
      }
      displayStartBoundCol = maxLeadingCol;
    }
    if (displayStartBoundCol < 0) {
      displayStartBoundCol =
        displayBlock.startLine < displayBlock.endLine ? startLineRaw.length : 0;
    }
    displayLayoutStopCol = startFirstBody
      ? startFirstBody.startCol
      : startLineInfo && startLineInfo.segments.length > 0
        ? startLineInfo.segments[0].startCol
        : startProse0 &&
            startProse0.startCol === 0 &&
            startProse0.endCol < startLineRaw.length
          ? startProse0.endCol
          : startLineRaw.length;

    const endLineInfo = displayBlockAnalysis?.byLine.get(displayBlock.endLine);
    const endBodySegs = endLineInfo?.segments.filter((s) => s.hasBody);
    const endLineRaw = lines[displayBlock.endLine - 1] ?? '';
    let endBound =
      endBodySegs && endBodySegs.length > 0
        ? endBodySegs[endBodySegs.length - 1].endCol
        : Number.POSITIVE_INFINITY;
    if (!Number.isFinite(endBound) && endLineInfo?.proseRanges) {
      for (const pr of endLineInfo.proseRanges) {
        if (pr.startCol > 0 || displayBlock.startLine < displayBlock.endLine) {
          endBound = Math.min(endBound, pr.startCol);
        }
      }
    }
    if (!Number.isFinite(endBound)) {
      endBound = displayBlock.startLine < displayBlock.endLine ? 0 : endLineRaw.length;
    }
    displayEndBoundCol = endBound;
  }

  let ambiguousResolvedToTwoCol = breakColSplitX !== null;
  if (
    !ambiguousResolvedToTwoCol &&
    displayBlock &&
    displayPages.length > 0 &&
    docMeta.breaks.some((b) => b.certain && b.kind === 'columnOrPage' && b.layoutMode === 'ambiguous')
  ) {
    const isHypOneColStrict = (b: ExplicitBreakHit): boolean =>
      b.kind === 'page' || b.layoutMode !== 'twocol';
    const hypPreBreaks = docMeta.breaks
      .filter(
        (b) =>
          b.certain &&
          isHypOneColStrict(b) &&
          b.line === displayBlock.startLine &&
          b.endLine === displayBlock.startLine &&
          b.endCol <= displayStartBoundCol,
      )
      .sort((a, b) => a.col - b.col);
    let hypPreSteps = 0;
    let hasAmbPre = false;
    for (let k = 0; k < hypPreBreaks.length; k++) {
      const cur = hypPreBreaks[k];
      if (hasVisibleBeforeBreak(hypPreBreaks, k, displayBlock.startLine, 0)) {
        hypPreSteps += 1;
        if (cur.kind === 'columnOrPage' && cur.layoutMode === 'ambiguous') {
          hasAmbPre = true;
        }
      }
    }
    const endLineRawLen = (lines[displayBlock.endLine - 1] ?? '').length;
    const hypPostBreaks = docMeta.breaks
      .filter(
        (b) =>
          b.certain &&
          isHypOneColStrict(b) &&
          b.line === displayBlock.endLine &&
          b.endLine === displayBlock.endLine &&
          b.col >= displayEndBoundCol,
      )
      .sort((a, b) => a.col - b.col);
    let hypPostSteps = 0;
    let hasAmbPost = false;
    for (let k = 0; k < hypPostBreaks.length; k++) {
      const cur = hypPostBreaks[k];
      if (hasVisibleAfterBreak(hypPostBreaks, k, displayBlock.endLine, endLineRawLen)) {
        hypPostSteps += 1;
        if (cur.kind === 'columnOrPage' && cur.layoutMode === 'ambiguous') {
          hasAmbPost = true;
        }
      }
    }
    if (displayBlock.startLine === displayBlock.endLine) {
      if (
        (hasAmbPre || hasAmbPost) &&
        displayPages[displayPages.length - 1] - displayPages[0] < hypPreSteps + hypPostSteps
      ) {
        ambiguousResolvedToTwoCol = true;
      }
    } else {
      const displayStartPages = getPagesForLine(displayBlock.startLine);
      const displayEndPages = getPagesForLine(displayBlock.endLine);
      if (
        hasAmbPre &&
        displayStartPages &&
        displayStartPages.length > 0 &&
        displayStartPages[displayStartPages.length - 1] - displayStartPages[0] < hypPreSteps
      ) {
        ambiguousResolvedToTwoCol = true;
      } else if (
        hasAmbPost &&
        displayEndPages &&
        displayEndPages.length > 0 &&
        displayEndPages[displayEndPages.length - 1] - displayEndPages[0] < hypPostSteps
      ) {
        ambiguousResolvedToTwoCol = true;
      }
    }
    if (!ambiguousResolvedToTwoCol) {
      const countHypBetweenSteps = (
        list: ReadonlyArray<ExplicitBreakHit>,
      ): { steps: number; hasAmb: boolean } => {
        if (list.length === 0) return { steps: 0, hasAmb: false };
        let steps = 0;
        let hasAmb = false;
        let curAmb = list[0].kind === 'columnOrPage' && list[0].layoutMode === 'ambiguous';
        for (let k = 1; k < list.length; k++) {
          const nxt = list[k];
          if (hasVisibleBetweenBreaks(list[k - 1], nxt, false)) {
            steps += 1;
            if (curAmb) hasAmb = true;
            curAmb = nxt.kind === 'columnOrPage' && nxt.layoutMode === 'ambiguous';
          } else if (nxt.kind === 'columnOrPage' && nxt.layoutMode === 'ambiguous') {
            curAmb = true;
          }
        }
        steps += 1;
        if (curAmb) hasAmb = true;
        return { steps, hasAmb };
      };
      for (let ln = minLine; ln <= maxLine; ln++) {
        if (ln >= displayBlock.startLine && ln <= displayBlock.endLine) continue;
        const lp = getPagesForLine(ln);
        if (!lp || lp.length === 0) continue;
        if (ln > displayBlock.endLine) {
          const hits = docMeta.breaks
            .filter(
              (b) =>
                b.certain &&
                isHypOneColStrict(b) &&
                (b.line > displayBlock.endLine ||
                  (b.line === displayBlock.endLine && b.col >= displayEndBoundCol)) &&
                b.endLine < ln,
            )
            .sort((a, b) => a.line - b.line || a.col - b.col);
          const hyp = countHypBetweenSteps(hits);
          if (hyp.hasAmb && lp[lp.length - 1] - displayPages[0] < hyp.steps) {
            ambiguousResolvedToTwoCol = true;
            break;
          }
        } else {
          const hits = docMeta.breaks
            .filter(
              (b) =>
                b.certain &&
                isHypOneColStrict(b) &&
                b.line > ln &&
                (b.endLine < displayBlock.startLine ||
                  (b.endLine === displayBlock.startLine && b.endCol <= displayStartBoundCol)),
            )
            .sort((a, b) => a.line - b.line || a.col - b.col);
          const hyp = countHypBetweenSteps(hits);
          if (hyp.hasAmb && displayPages[displayPages.length - 1] - lp[0] < hyp.steps) {
            ambiguousResolvedToTwoCol = true;
            break;
          }
        }
      }
    }
  }

  const isLayoutModeTwoCol = (mode: TexColumnLayoutMode): boolean =>
    mode === 'twocol' ||
    (mode === 'ambiguous' && ambiguousResolvedToTwoCol) ||
    (mode === 'default' && breakColSplitX !== null);
  const effectiveBreakKind = (b: ExplicitBreakHit): 'page' | 'columnOrPage' => {
    if (b.kind === 'page') return 'page';
    return isLayoutModeTwoCol(b.layoutMode ?? 'default') ? 'columnOrPage' : 'page';
  };
  const isStrictBreak = (b: ExplicitBreakHit): boolean => effectiveBreakKind(b) === 'page';

  const displayLayoutMode = displayBlock
    ? getLayoutModeAt(displayBlock.startLine, displayLayoutStopCol, true)
    : docMeta.layoutAtBreakMinLine;
  const isTwoColAtDisplay = displayBlock
    ? isLayoutModeTwoCol(displayLayoutMode)
    : docMeta.isTwoColumn;
  const effectiveColSplitX =
    breakColSplitX ?? (isTwoColAtDisplay && vw >= 200 ? vw * 0.5 : null);

  let certainPreDisplaySteps = 0;
  let certainPostDisplaySteps = 0;
  if (displayBlock && docMeta.breaks.length > 0) {
    const preStrictBreaks = docMeta.breaks
      .filter(
        (b) =>
          b.certain &&
          isStrictBreak(b) &&
          b.line === displayBlock.startLine &&
          b.endLine === displayBlock.startLine &&
          b.endCol <= displayStartBoundCol,
      )
      .sort((a, b) => a.col - b.col);
    for (let k = 0; k < preStrictBreaks.length; k++) {
      if (hasVisibleBeforeBreak(preStrictBreaks, k, displayBlock.startLine, 0)) {
        certainPreDisplaySteps += 1;
      }
    }

    const endLineRaw = lines[displayBlock.endLine - 1] ?? '';
    const postStrictBreaks = docMeta.breaks
      .filter(
        (b) =>
          b.certain &&
          isStrictBreak(b) &&
          b.line === displayBlock.endLine &&
          b.endLine === displayBlock.endLine &&
          b.col >= displayEndBoundCol,
      )
      .sort((a, b) => a.col - b.col);
    for (let k = 0; k < postStrictBreaks.length; k++) {
      if (hasVisibleAfterBreak(postStrictBreaks, k, displayBlock.endLine, endLineRaw.length)) {
        certainPostDisplaySteps += 1;
      }
    }
  }

  const getProseTokenBreakInfo = (tok: SourceToken): ProseBreakInfo | null => {
    if (!displayBlock || docMeta.breaks.length === 0) return null;
    const tokLine = tok.line ?? baseLine;
    let side: 'after' | 'before' | null = null;
    let fromLine = tokLine;
    let fromCol = 0;
    let toLine = tokLine;
    let toCol = 0;
    let lineRegionStartCol = 0;
    let lineRegionEndCol = (lines[tokLine - 1] ?? '').length;

    if (tokLine >= displayBlock.startLine && tokLine <= displayBlock.endLine) {
      const info = displayBlockAnalysis?.byLine.get(tokLine);
      const pr = info?.proseRanges.find(
        (r) => tok.startCol >= r.startCol && tok.startCol < r.endCol,
      );
      if (!pr) return null;
      lineRegionStartCol = pr.startCol;
      lineRegionEndCol = pr.endCol;
      const bodySegs = info?.segments.filter((s) => s.hasBody);
      if (bodySegs && bodySegs.length > 0) {
        if (pr.endCol <= bodySegs[0].startCol) side = 'before';
        else if (pr.startCol >= bodySegs[bodySegs.length - 1].endCol) side = 'after';
      } else {
        const lineLen = (lines[tokLine - 1] ?? '').length;
        if (pr.startCol > 0 && pr.endCol >= lineLen) side = 'after';
        else if (pr.startCol === 0 && pr.endCol < lineLen) side = 'before';
      }
      if (!side) return null;
      if (side === 'after') {
        fromLine = tokLine;
        fromCol = pr.startCol;
        toLine = tokLine;
        toCol = tok.startCol;
      } else {
        fromLine = tokLine;
        fromCol = tok.endCol;
        toLine = tokLine;
        toCol = pr.endCol;
      }
    } else if (tokLine > displayBlock.endLine) {
      side = 'after';
      const endLineInfo = displayBlockAnalysis?.byLine.get(displayBlock.endLine);
      const endBodySegs = endLineInfo?.segments.filter((s) => s.hasBody);
      let foundStart = false;
      if (endBodySegs && endBodySegs.length > 0) {
        fromLine = displayBlock.endLine;
        fromCol = endBodySegs[endBodySegs.length - 1].endCol;
        foundStart = true;
      } else if (endLineInfo?.proseRanges) {
        let minTrailingCol = Number.POSITIVE_INFINITY;
        for (const pr of endLineInfo.proseRanges) {
          const isTrailing =
            pr.startCol > 0 || displayBlock.startLine < displayBlock.endLine;
          if (isTrailing) {
            minTrailingCol = Math.min(minTrailingCol, pr.startCol);
          }
        }
        if (Number.isFinite(minTrailingCol)) {
          fromLine = displayBlock.endLine;
          fromCol = minTrailingCol;
          foundStart = true;
        }
      }
      if (!foundStart) {
        fromLine = displayBlock.endLine + 1;
        fromCol = 0;
      }
      toLine = tokLine;
      toCol = tok.startCol;
    } else {
      side = 'before';
      fromLine = tokLine;
      fromCol = tok.endCol;
      const startLineInfo = displayBlockAnalysis?.byLine.get(displayBlock.startLine);
      const startBodySegs = startLineInfo?.segments.filter((s) => s.hasBody);
      const startLineRaw = lines[displayBlock.startLine - 1] ?? '';
      let foundEnd = false;
      if (startBodySegs && startBodySegs.length > 0) {
        toLine = displayBlock.startLine;
        toCol = startBodySegs[0].startCol;
        foundEnd = true;
      } else if (startLineInfo?.proseRanges) {
        let maxLeadingCol = -1;
        for (const pr of startLineInfo.proseRanges) {
          const isLeading =
            pr.endCol < startLineRaw.length || displayBlock.startLine < displayBlock.endLine;
          if (isLeading) {
            maxLeadingCol = Math.max(maxLeadingCol, pr.endCol);
          }
        }
        if (maxLeadingCol >= 0) {
          toLine = displayBlock.startLine;
          toCol = maxLeadingCol;
          foundEnd = true;
        }
      }
      if (!foundEnd) {
        toLine = displayBlock.startLine - 1;
        toCol = toLine >= 1 ? (lines[toLine - 1] ?? '').length : 0;
      }
    }

    const hits = docMeta.breaks
      .filter(
        (b) =>
          (b.line > fromLine || (b.line === fromLine && b.col >= fromCol)) &&
          (b.endLine < toLine || (b.endLine === toLine && b.endCol <= toCol)),
      )
      .sort((a, b) => a.line - b.line || a.col - b.col);
    if (hits.length === 0) return null;

    const collectStepKinds = (
      list: ReadonlyArray<ExplicitBreakHit>,
      includeUncertain = false,
    ): Array<'page' | 'columnOrPage'> => {
      if (list.length === 0) return [];
      const kinds: Array<'page' | 'columnOrPage'> = [];
      let curKind: 'page' | 'columnOrPage' = effectiveBreakKind(list[0]);
      for (let k = 1; k < list.length; k++) {
        const nxt = list[k];
        const nxtKind = effectiveBreakKind(nxt);
        if (hasVisibleBetweenBreaks(list[k - 1], nxt, includeUncertain)) {
          kinds.push(curKind);
          curKind = nxtKind;
        } else if (nxtKind === 'page') {
          curKind = 'page';
        }
      }
      kinds.push(curKind);
      if (side === 'before') {
        kinds.reverse();
      }
      return kinds;
    };

    const certainStrictList = hits.filter((b) => b.certain && isStrictBreak(b));
    const allStrictList = hits.filter(isStrictBreak);
    const certainBetweenKinds = collectStepKinds(
      hits.filter((b) => b.certain),
      false,
    );
    const allBetweenKinds = collectStepKinds(hits, true);
    const certainStrictSteps = collectStepKinds(certainStrictList, false).length;
    const allStrictSteps = collectStepKinds(allStrictList, false).length;

    const collectFarKinds = (
      list: ReadonlyArray<ExplicitBreakHit>,
      includeUncertain: boolean,
    ): Array<'page' | 'columnOrPage'> => {
      const kinds: Array<'page' | 'columnOrPage'> = [];
      if (list.length === 0) return kinds;
      if (side === 'after') {
        let pendingKind: 'page' | 'columnOrPage' | null = null;
        for (let k = 0; k < list.length; k++) {
          const cur = list[k];
          const curKind = effectiveBreakKind(cur);
          pendingKind =
            pendingKind === 'page' || curKind === 'page' ? 'page' : 'columnOrPage';
          if (hasVisibleAfterBreak(list, k, tokLine, lineRegionEndCol, includeUncertain)) {
            kinds.push(pendingKind);
            pendingKind = null;
          }
        }
      } else {
        let pendingKind: 'page' | 'columnOrPage' | null = null;
        for (let k = list.length - 1; k >= 0; k--) {
          const cur = list[k];
          const curKind = effectiveBreakKind(cur);
          pendingKind =
            pendingKind === 'page' || curKind === 'page' ? 'page' : 'columnOrPage';
          if (hasVisibleBeforeBreak(list, k, tokLine, lineRegionStartCol, includeUncertain)) {
            kinds.push(pendingKind);
            pendingKind = null;
          }
        }
      }
      return kinds;
    };

    const sameLineFarBreaks = docMeta.breaks
      .filter((b) => {
        if (b.line !== tokLine || b.endLine !== tokLine) return false;
        return side === 'after'
          ? b.col >= tok.endCol && b.endCol <= lineRegionEndCol
          : b.col >= lineRegionStartCol && b.endCol <= tok.startCol;
      })
      .sort((a, b) => a.col - b.col);
    const certainFarKinds = collectFarKinds(
      sameLineFarBreaks.filter((b) => b.certain),
      false,
    );
    const allFarKinds = collectFarKinds(sameLineFarBreaks, true);
    const certainFarSteps = collectFarKinds(
      sameLineFarBreaks.filter((b) => b.certain && isStrictBreak(b)),
      false,
    ).length;
    const allFarSteps = collectFarKinds(sameLineFarBreaks.filter(isStrictBreak), true).length;

    const pageBreakCount = hits.filter((b) => effectiveBreakKind(b) === 'page').length;
    return {
      side,
      breaks: hits,
      pageBreakCount,
      anyBreakCount: hits.length,
      certainStrictSteps,
      allStrictSteps,
      certainFarSteps,
      allFarSteps,
      certainBetweenKinds,
      allBetweenKinds,
      certainFarKinds,
      allFarKinds,
      hasCertainBreak: hits.some((b) => b.certain),
      nearestBreak: side === 'after' ? hits[hits.length - 1] : hits[0],
    };
  };

  const getEffectiveDisplayPageBounds = (): { minP: number; maxP: number } | null => {
    if (!displayBlock || displayPages.length === 0) return null;
    const displayStartPages = getPagesForLine(displayBlock.startLine);
    const displayEndPages = getPagesForLine(displayBlock.endLine);
    const rawDisplayMinP = displayPages[0];
    const rawDisplayMaxP = displayPages[displayPages.length - 1];
    const minP =
      certainPreDisplaySteps > 0 && displayStartPages && displayStartPages.includes(rawDisplayMinP)
        ? Math.min(rawDisplayMaxP, rawDisplayMinP + certainPreDisplaySteps)
        : rawDisplayMinP;
    const maxP =
      certainPostDisplaySteps > 0 && displayEndPages && displayEndPages.includes(rawDisplayMaxP)
        ? Math.max(rawDisplayMinP, rawDisplayMaxP - certainPostDisplaySteps)
        : rawDisplayMaxP;
    return { minP, maxP };
  };

  const evaluateCompiledPageBreakVerdict = (
    tok: SourceToken,
    breakInfo: ProseBreakInfo,
  ): 'ineligible' | 'eligible' | 'unknown' => {
    if (!displayBlock) return 'unknown';
    const P = unrotPageData.pageNum;
    const tokLine = tok.line ?? baseLine;
    const tokPages = getPagesForLine(tokLine);
    const tokLayoutMode = getLayoutModeAt(tokLine, tok.startCol);
    const tokIsTwoCol = isLayoutModeTwoCol(tokLayoutMode);
    const tokColSplitX = breakColSplitX ?? (tokIsTwoCol && vw >= 200 ? vw * 0.5 : null);
    const tokClickedCol: 0 | 1 | null =
      tokColSplitX !== null
        ? clickedWord.left + clickedWord.width * 0.5 < tokColSplitX
          ? 0
          : 1
        : null;
    const useTwoColVerdict =
      tokClickedCol !== null &&
      (tokIsTwoCol ||
        breakInfo.certainBetweenKinds.includes('columnOrPage') ||
        breakInfo.certainFarKinds.includes('columnOrPage') ||
        breakInfo.allBetweenKinds.includes('columnOrPage') ||
        breakInfo.allFarKinds.includes('columnOrPage'));

    if (tokLine !== baseLine) {
      if (tokPages !== null && tokPages.length > 0 && !tokPages.includes(P)) {
        return 'ineligible';
      }
      if (pageLineSet !== null && !pageLineSet.has(tokLine)) {
        return 'ineligible';
      }
    }

    const effDisplayBounds = getEffectiveDisplayPageBounds();
    if (effDisplayBounds !== null && tokPages !== null && tokPages.length > 0) {
      const effectiveDisplayMinP = effDisplayBounds.minP;
      const effectiveDisplayMaxP = effDisplayBounds.maxP;

      if (
        useTwoColVerdict &&
        (breakInfo.certainBetweenKinds.length > 0 || breakInfo.certainFarKinds.length > 0)
      ) {
        if (breakInfo.side === 'after') {
          const tokMaxP = tokPages[tokPages.length - 1];
          const totalMinPageDelta = advanceTwoCol(0, [
            ...breakInfo.certainBetweenKinds,
            ...breakInfo.certainFarKinds,
          ]).pageOffset;
          if (tokMaxP >= effectiveDisplayMinP + totalMinPageDelta) {
            if (breakInfo.certainBetweenKinds.length > 0) {
              const minAfter = advanceTwoCol(0, breakInfo.certainBetweenKinds);
              if (
                P < effectiveDisplayMinP + minAfter.pageOffset ||
                (P === effectiveDisplayMinP + minAfter.pageOffset &&
                  tokClickedCol! < minAfter.col)
              ) {
                return 'ineligible';
              }
            }
            if (breakInfo.certainFarKinds.length > 0) {
              if (tokMaxP < P + advanceTwoCol(tokClickedCol!, breakInfo.certainFarKinds).pageOffset) {
                return 'ineligible';
              }
            }
          }
        } else {
          const tokMinP = tokPages[0];
          const totalMinPageDelta = retreatTwoCol(1, [
            ...breakInfo.certainBetweenKinds,
            ...breakInfo.certainFarKinds,
          ]).pageOffset;
          if (tokMinP <= effectiveDisplayMaxP - totalMinPageDelta) {
            if (breakInfo.certainBetweenKinds.length > 0) {
              const maxBefore = retreatTwoCol(1, breakInfo.certainBetweenKinds);
              if (
                P > effectiveDisplayMaxP - maxBefore.pageOffset ||
                (P === effectiveDisplayMaxP - maxBefore.pageOffset &&
                  tokClickedCol! > maxBefore.col)
              ) {
                return 'ineligible';
              }
            }
            if (breakInfo.certainFarKinds.length > 0) {
              if (tokMinP > P - retreatTwoCol(tokClickedCol!, breakInfo.certainFarKinds).pageOffset) {
                return 'ineligible';
              }
            }
          }
        }
      }

      if (breakInfo.certainStrictSteps > 0) {
        if (breakInfo.side === 'after') {
          const tokMaxP = tokPages[tokPages.length - 1];
          if (tokMaxP >= effectiveDisplayMinP + 1) {
            const minAllowedP = effectiveDisplayMinP + breakInfo.certainStrictSteps;
            const maxAllowedP = tokMaxP - breakInfo.certainFarSteps;
            if (P < minAllowedP) return 'ineligible';
            if (breakInfo.certainFarSteps > 0 && maxAllowedP >= minAllowedP && P > maxAllowedP) {
              return 'ineligible';
            }
            return 'eligible';
          }
        } else {
          const tokMinP = tokPages[0];
          if (tokMinP <= effectiveDisplayMaxP - 1) {
            const minAllowedP = tokMinP + breakInfo.certainFarSteps;
            const maxAllowedP = effectiveDisplayMaxP - breakInfo.certainStrictSteps;
            if (P > maxAllowedP) return 'ineligible';
            if (breakInfo.certainFarSteps > 0 && minAllowedP <= maxAllowedP && P < minAllowedP) {
              return 'ineligible';
            }
            return 'eligible';
          }
        }
      } else if (breakInfo.allStrictSteps > 0) {
        if (breakInfo.side === 'after') {
          const tokMaxP = tokPages[tokPages.length - 1];
          const maxFarPageDelta = useTwoColVerdict
            ? advanceTwoCol(tokClickedCol!, breakInfo.allFarKinds).pageOffset
            : breakInfo.allFarSteps;
          const minFarPageDelta = useTwoColVerdict
            ? advanceTwoCol(tokClickedCol!, breakInfo.certainFarKinds).pageOffset
            : breakInfo.certainFarSteps;
          if (P < effectiveDisplayMinP) return 'ineligible';
          if (minFarPageDelta > 0 && P > tokMaxP - minFarPageDelta) {
            return 'ineligible';
          }
          if (tokMaxP >= effectiveDisplayMinP + 1 + maxFarPageDelta) {
            if (P < effectiveDisplayMinP + 1) return 'ineligible';
            return 'eligible';
          }
          if (P < effectiveDisplayMinP + 1 && tokMaxP >= effectiveDisplayMinP + 1 + minFarPageDelta) {
            return 'unknown';
          }
          return 'eligible';
        }
        const tokMinP = tokPages[0];
        const maxFarPageDelta = useTwoColVerdict
          ? retreatTwoCol(tokClickedCol!, breakInfo.allFarKinds).pageOffset
          : breakInfo.allFarSteps;
        const minFarPageDelta = useTwoColVerdict
          ? retreatTwoCol(tokClickedCol!, breakInfo.certainFarKinds).pageOffset
          : breakInfo.certainFarSteps;
        if (P > effectiveDisplayMaxP) return 'ineligible';
        if (minFarPageDelta > 0 && P < tokMinP + minFarPageDelta) {
          return 'ineligible';
        }
        if (tokMinP <= effectiveDisplayMaxP - 1 - maxFarPageDelta) {
          if (P > effectiveDisplayMaxP - 1) return 'ineligible';
          return 'eligible';
        }
        if (P > effectiveDisplayMaxP - 1 && tokMinP <= effectiveDisplayMaxP - 1 - minFarPageDelta) {
          return 'unknown';
        }
        return 'eligible';
      }
    } else {
      if (
        useTwoColVerdict &&
        breakInfo.side === 'after' &&
        breakInfo.certainBetweenKinds.length > 0
      ) {
        const minAfter = advanceTwoCol(0, breakInfo.certainBetweenKinds);
        if (
          P < 1 + minAfter.pageOffset ||
          (P === 1 + minAfter.pageOffset && tokClickedCol! < minAfter.col)
        ) {
          return 'ineligible';
        }
      }
      if (breakInfo.certainStrictSteps > 0) {
        if (
          breakInfo.side === 'after' &&
          (P <= breakInfo.certainStrictSteps ||
            Boolean(opts?.pageDisplayLines?.some((ln) => ln < displayBlock.startLine)))
        ) {
          return 'ineligible';
        }
        if (
          breakInfo.side === 'before' &&
          Boolean(opts?.pageDisplayLines?.some((ln) => ln > displayBlock.endLine))
        ) {
          return 'ineligible';
        }
      } else if (!breakInfo.hasCertainBreak) {
        return 'eligible';
      }
    }

    return 'unknown';
  };

  const isProseTokPageBreakIneligible = (tok: SourceToken): boolean => {
    const breakInfo = getProseTokenBreakInfo(tok);
    if (!breakInfo) return false;
    return evaluateCompiledPageBreakVerdict(tok, breakInfo) === 'ineligible';
  };

  const tokensByLine = new Map<number, SourceToken[]>();
  const windowTokens: SourceToken[] = [];
  const adjacentProseTokens: SourceToken[] = [];
  const nonDisplayProseTokens: SourceToken[] = [];
  let displayBlockHasUnknownMathMacro = false;
  let displayBlockHasEmittedMathTok = false;

  for (let ln = minLine; ln <= maxLine; ln++) {
    const lineText = lines[ln - 1] ?? '';
    const lineInDisplayMath = Boolean(
      displayBlock && ln >= displayBlock.startLine && ln <= displayBlock.endLine,
    );
    if (lineInDisplayMath) {
      const proseRanges = displayBlockAnalysis?.byLine.get(ln)?.proseRanges;
      if (proseRanges && proseRanges.length > 0) {
        const proseChars = Array.from({ length: lineText.length }, () => ' ');
        for (const pr of proseRanges) {
          const hi = Math.min(lineText.length, pr.endCol);
          for (let c = Math.max(0, pr.startCol); c < hi; c++) {
            proseChars[c] = lineText[c];
          }
        }
        const adjToks = tokenizeLatexLine(proseChars.join(''), ln, {
          includeMathSymbols: true,
          mathMode: false,
          initialInMath: false,
          declaredLengthMacros: effectiveDeclaredLengths,
        }).filter((tok) => !isProseTokPageBreakIneligible(tok));
        adjacentProseTokens.push(...adjToks);
      }
    }
    if (lineInDisplayMath && isLineNonBody(ln)) {
      tokensByLine.set(ln, []);
      continue;
    }
    const tokenText = lineInDisplayMath
      ? (displayBlockAnalysis?.byLine.get(ln)?.maskedText ?? lineText)
      : lineText;
    let lineTokens = tokenizeLatexLine(
      tokenText,
      ln,
      hasMathInWindow
        ? {
            includeMathSymbols: true,
            mathMode: lineInDisplayMath,
            initialInMath: Boolean(lineInDisplayMath && displayBlock && ln > displayBlock.startLine),
            declaredLengthMacros: effectiveDeclaredLengths,
            onUnknownMathMacro: lineInDisplayMath
              ? () => {
                  displayBlockHasUnknownMathMacro = true;
                }
              : undefined,
          }
        : effectiveDeclaredLengths.size > 0
          ? { declaredLengthMacros: effectiveDeclaredLengths }
          : undefined,
    );
    if (lineInDisplayMath) {
      const bodySegs = displayBlockAnalysis?.byLine.get(ln)?.segments.filter((s) => s.hasBody);
      if (bodySegs && bodySegs.length > 0) {
        lineTokens = lineTokens.filter((tok) =>
          bodySegs.some((s) => tok.startCol >= s.startCol && tok.startCol < s.endCol),
        );
      }
      if (lineTokens.some((t) => t.kind !== 'macro' && t.norm.length > 0)) {
        displayBlockHasEmittedMathTok = true;
      }
    } else {
      if (displayBlock !== null) {
        lineTokens = lineTokens.filter((tok) => !isProseTokPageBreakIneligible(tok));
      }
      nonDisplayProseTokens.push(...lineTokens);
    }
    tokensByLine.set(ln, lineTokens);
    windowTokens.push(...lineTokens);
  }

  const clickedMathTok = clickedWord as PdfMathToken;
  const expandedAllTokens = hasMathInWindow
    ? expandMathTokensForSource(words as PdfMathToken[], windowTokens, {
        keepWordIdx: clickedWord.wordIndex,
      })
    : null;
  const clickedTokCenter = clickedWord.left + clickedWord.width * 0.5;
  const scopeMathToClickedCol =
    !clickedMathTok.isEquationTag &&
    pageColSplitX !== null &&
    displayBlock !== null &&
    !blockHasMultiAlignmentColumns;
  const rowBands = expandedAllTokens
    ? clusterMathRowBands(
        scopeMathToClickedCol
          ? filterItemsToCol(expandedAllTokens, clickedTokCenter)
          : expandedAllTokens,
      )
    : null;

  // Clicking a right/left margin equation number (e.g. (1), (2), (3)) jumps to that equation row
  if (hasMathInWindow && clickedMathTok.isEquationTag && expandedAllTokens && rowBands) {
    const isTagGeometricallyLinkedToBand = (tag: PdfMathToken, b: MathRowBand): boolean => {
      const tagTop = tag.top;
      const tagBottom = tag.top + tag.height;
      const tagCy = tag.top + tag.height * 0.5;
      const tagH = Math.max(tag.height, 8);
      const bandTop = b.top;
      const bandBottom = b.bottom;
      const bandCy = (bandTop + bandBottom) * 0.5;
      const bandH = Math.max(bandBottom - bandTop, 0);
      const dyBase = Math.abs(b.baselineY - tag.baselineY);
      const dyCy = Math.abs(bandCy - tagCy);
      const vertOverlap = Math.min(tagBottom, bandBottom) - Math.max(tagTop, bandTop);
      const minH = Math.max(1, Math.min(tagH, bandH > 0 ? bandH : tagH));
      const sameBaseline = dyBase <= 6 && tagTop <= bandBottom + 2 && tagBottom >= bandTop - 2;
      const centeredInTallBand =
        bandH > tagH * 1.35 &&
        tagCy >= bandTop &&
        tagCy <= bandBottom &&
        vertOverlap >= minH * 0.5 &&
        dyBase <= Math.min(18, bandH * 0.55) &&
        dyCy <= Math.min(14, bandH * 0.45);
      return sameBaseline || centeredInTallBand;
    };
    const tagBandDist = (tag: PdfMathToken, b: MathRowBand): number =>
      Math.abs(b.baselineY - tag.baselineY) +
      Math.abs((b.top + b.bottom) * 0.5 - (tag.top + tag.height * 0.5)) * 0.5;

    const filterTagBandToFormulaSide = (
      bandTokens: ReadonlyArray<PdfMathToken>,
      tagTok: PdfMathToken,
      activeSplitX: number | null,
    ): PdfMathToken[] => {
      const tagCenter = tagTok.left + tagTok.width * 0.5;
      const leftSide = bandTokens.filter((t) => t.left + t.width * 0.5 < tagCenter);
      const rightSide = bandTokens.filter((t) => t.left + t.width * 0.5 >= tagCenter);
      if (leftSide.length === 0 || rightSide.length === 0) {
        return [...bandTokens];
      }
      const splitRef =
        activeSplitX ??
        pageColSplitX ??
        (Number.isFinite(unrotPageData.viewportWidth) && unrotPageData.viewportWidth > 0
          ? unrotPageData.viewportWidth * 0.5
          : Number.NaN);
      if (Number.isFinite(splitRef)) {
        return tagCenter < splitRef ? leftSide : rightSide;
      }
      return [...bandTokens];
    };

    const candStart = displayBlock ? displayBlock.startLine : minLine;
    const candEnd = displayBlock ? displayBlock.endLine : maxLine;
    const tagCandidateRows: DisplayMathLogicalRow[] = displayBlock
      ? displayLogicalRows.filter((r) => r.lines.some((ln) => !isLineNonBody(ln)))
      : (() => {
          const singleRows: DisplayMathLogicalRow[] = [];
          for (let ln = candStart; ln <= candEnd; ln++) {
            if (isLineNonBody(ln)) continue;
            singleRows.push({
              rowIndex: singleRows.length,
              lines: [ln],
              segments: [{ line: ln, startCol: 0, endCol: (lines[ln - 1] ?? '').length }],
              representativeLine: ln,
            });
          }
          return singleRows;
        })();
    const clickedTagNorm = normalizeEquationTagText(clickedMathTok.text);

    const solveForTagBands = (
      activeBands: ReadonlyArray<MathRowBand>,
      activeOtherTags: ReadonlyArray<PdfMathToken>,
      activeSplitX: number | null,
    ) => {
      let tagBand: MathRowBand | null = null;
      let bestTagDist = Number.POSITIVE_INFINITY;
      for (const b of activeBands) {
        if (!isTagGeometricallyLinkedToBand(clickedMathTok, b)) continue;
        const dist = tagBandDist(clickedMathTok, b);
        const claimedCloserByOther = activeOtherTags.some(
          (other) =>
            isTagGeometricallyLinkedToBand(other, b) &&
            tagBandDist(other, b) + 1.5 < dist,
        );
        if (claimedCloserByOther) continue;
        if (dist < bestTagDist) {
          bestTagDist = dist;
          tagBand = b;
        }
      }

      const rowTokens: PdfMathToken[] = tagBand
        ? filterTagBandToFormulaSide(tagBand.tokens, clickedMathTok, activeSplitX)
        : [];

      const ordinalResult = tagBand
        ? computeDisplayBandOrdinalMap(
            activeBands,
            tagBand,
            displayLogicalRows,
            tokensByLine,
            opts?.pageDisplayLines,
          )
        : null;
      const ordinalMap = ordinalResult?.ordinalMap ?? null;
      const constrainedLines = ordinalResult?.constrainedLines ?? null;
      const effectiveTagLines =
        constrainedLines ?? ordinalResult?.pageLines ?? displayPageHintLines;

      const scanTagRange = (
        limitSet: ReadonlySet<number> | null,
      ): {
        row: DisplayMathLogicalRow | null;
        rawRowScore: number;
        maxRawRowScore: number;
        tiedCount: number;
        pickedHasExplicitTagMatch: boolean;
        explicitTagMatchCount: number;
      } => {
        let picked: DisplayMathLogicalRow | null = null;
        let pickedRawRowScore = 0;
        let maxRawRowScore = 0;
        let bestRowScore = -1;
        let bestDist = Number.POSITIVE_INFINITY;
        let tiedCount = 0;
        let pickedHasExplicitTagMatch = false;
        let explicitTagMatchCount = 0;
        for (const row of tagCandidateRows) {
          if (limitSet && !row.lines.some((ln) => limitSet.has(ln))) continue;
          const rowToks = collectDisplayRowTokens(row, tokensByLine);
          const rawRowScore = scoreMathRowAgainstLine(rowTokens, rowToks);
          if (rawRowScore > maxRawRowScore) {
            maxRawRowScore = rawRowScore;
          }
          const inEffective = Boolean(
            effectiveTagLines && row.lines.some((ln) => effectiveTagLines.has(ln)),
          );
          const ordWeight =
            ordinalResult?.ordinalByRowIndex?.get(row.rowIndex) ??
            (ordinalMap ? Math.max(...row.lines.map((ln) => ordinalMap.get(ln) ?? 0)) : 0);
          const hasExplicitTagMatch = Boolean(
            clickedTagNorm && row.explicitTagLabels?.has(clickedTagNorm),
          );
          if (hasExplicitTagMatch) {
            explicitTagMatchCount += 1;
          }
          const rowScore =
            rawRowScore +
            (inEffective ? 0.3 : 0) +
            ordWeight * 0.15 +
            (hasExplicitTagMatch ? 0.5 : 0);
          const dist = Math.min(...row.lines.map((ln) => Math.abs(ln - baseLine)));
          if (picked === null || rowScore > bestRowScore + 1e-6) {
            picked = row;
            pickedRawRowScore = rawRowScore;
            bestRowScore = rowScore;
            bestDist = dist;
            tiedCount = 1;
            pickedHasExplicitTagMatch = hasExplicitTagMatch;
          } else if (Math.abs(rowScore - bestRowScore) <= 1e-6) {
            tiedCount += 1;
            if (dist < bestDist) {
              picked = row;
              pickedRawRowScore = rawRowScore;
              bestDist = dist;
              pickedHasExplicitTagMatch = hasExplicitTagMatch;
            }
          }
        }
        return {
          row: picked,
          rawRowScore: pickedRawRowScore,
          maxRawRowScore,
          tiedCount,
          pickedHasExplicitTagMatch,
          explicitTagMatchCount,
        };
      };

      let tagScan =
        effectiveTagLines && effectiveTagLines.size > 0
          ? scanTagRange(effectiveTagLines)
          : {
              row: null,
              rawRowScore: 0,
              maxRawRowScore: 0,
              tiedCount: 0,
              pickedHasExplicitTagMatch: false,
              explicitTagMatchCount: 0,
            };
      let usedOutsideConstraint = false;
      if (tagScan.row === null) {
        tagScan = scanTagRange(null);
        if (
          tagScan.row !== null &&
          effectiveTagLines &&
          effectiveTagLines.size > 0 &&
          !tagScan.row.lines.some((ln) => effectiveTagLines.has(ln))
        ) {
          usedOutsideConstraint = true;
        }
      }

      const uniqueExplicitTagMatch =
        tagScan.pickedHasExplicitTagMatch && tagScan.explicitTagMatchCount === 1;
      const tagRowAmbiguous = uniqueExplicitTagMatch
        ? tagScan.tiedCount >= 2 || tagScan.rawRowScore < tagScan.maxRawRowScore - 1e-6
        : Boolean(ordinalResult?.ambiguousRow) ||
          tagScan.tiedCount >= 2 ||
          tagScan.rawRowScore < tagScan.maxRawRowScore - 1e-6;

      return {
        tagBand,
        rowTokens,
        effectiveTagLines,
        tagScan,
        usedOutsideConstraint,
        tagRowAmbiguous,
        hasFullOrdinalStack: Boolean(ordinalResult?.ordinalByRowIndex),
      };
    };

    const allOtherTags = (words as PdfMathToken[]).filter(
      (t) => t.isEquationTag && !isSameMathToken(t, clickedMathTok),
    );

    const resolveInnerMarginTagColumn = (): {
      solution: ReturnType<typeof solveForTagBands>;
      contested: boolean;
    } | null => {
      const vw = unrotPageData.viewportWidth;
      if (!Number.isFinite(vw) || vw < 200) return null;
      const tagLeft = clickedMathTok.left;
      const tagRight = clickedMathTok.left + clickedMathTok.width;
      if (tagLeft < vw * 0.32 || tagRight > vw * 0.68) return null;

      let rawTagBand: MathRowBand | null = null;
      let bestRawDist = Number.POSITIVE_INFINITY;
      for (const b of rowBands) {
        if (!isTagGeometricallyLinkedToBand(clickedMathTok, b)) continue;
        const dist = tagBandDist(clickedMathTok, b);
        if (dist < bestRawDist) {
          bestRawDist = dist;
          rawTagBand = b;
        }
      }
      if (!rawTagBand) return null;

      const bandTokens = [...rawTagBand.tokens].sort((a, b) => a.left - b.left);
      const tokensBefore = bandTokens.filter((t) => t.left + t.width * 0.5 < tagLeft);
      const tokensAfter = bandTokens.filter((t) => t.left + t.width * 0.5 > tagRight);
      if (tokensBefore.length === 0 || tokensAfter.length === 0) return null;

      const leftMinLeft = Math.min(...tokensBefore.map((t) => t.left));
      const leftMaxRight = Math.max(...tokensBefore.map((t) => t.left + t.width));
      const rightMinLeft = Math.min(...tokensAfter.map((t) => t.left));
      const rightMaxRight = Math.max(...tokensAfter.map((t) => t.left + t.width));
      const leftGap = tagLeft - leftMaxRight;
      const rightGap = rightMinLeft - tagRight;
      if (Math.min(leftGap, rightGap) < 12 || Math.max(leftGap, rightGap) < 20) return null;

      const sameLineOtherTags = allOtherTags.filter(
        (ot) =>
          Math.abs(ot.baselineY - clickedMathTok.baselineY) <= 6 ||
          isTagGeometricallyLinkedToBand(ot, rawTagBand!),
      );

      let geoOwner: 'left' | 'right' | null = null;
      const hasTagLeftOfLeftSide = sameLineOtherTags.some((ot) => ot.left + ot.width <= leftMinLeft);
      const hasTagRightOfRightSide = sameLineOtherTags.some((ot) => ot.left >= rightMaxRight);
      if (hasTagLeftOfLeftSide && !hasTagRightOfRightSide) {
        geoOwner = 'right';
      } else if (hasTagRightOfRightSide && !hasTagLeftOfLeftSide) {
        geoOwner = 'left';
      }

      let vertTagHint: 'left' | 'right' | null = null;
      if (geoOwner === null) {
        const vertAlignedVotes = new Set<'left' | 'right'>();
        let sawMixedVert = false;
        for (const ot of allOtherTags) {
          if (Math.abs(ot.baselineY - clickedMathTok.baselineY) <= 6) continue;
          if (
            Math.abs(ot.left - tagLeft) > 10 &&
            Math.abs(ot.left + ot.width - tagRight) > 10
          ) {
            continue;
          }
          let otBand: MathRowBand | null = null;
          let bestOtDist = Number.POSITIVE_INFINITY;
          for (const b of rowBands) {
            if (!isTagGeometricallyLinkedToBand(ot, b)) continue;
            const d = tagBandDist(ot, b);
            if (d < bestOtDist) {
              bestOtDist = d;
              otBand = b;
            }
          }
          if (!otBand) continue;
          const otRight = ot.left + ot.width;
          const hasBefore = otBand.tokens.some((t) => t.left + t.width * 0.5 < ot.left);
          const hasAfter = otBand.tokens.some((t) => t.left + t.width * 0.5 > otRight);
          if (hasBefore && !hasAfter) vertAlignedVotes.add('left');
          else if (hasAfter && !hasBefore) vertAlignedVotes.add('right');
          else if (hasBefore && hasAfter) sawMixedVert = true;
        }
        if (!sawMixedVert && vertAlignedVotes.size === 1) {
          vertTagHint = vertAlignedVotes.values().next().value!;
        }
      }

      let bodyOverlapHint: 'left' | 'right' | null = null;
      if (geoOwner === null) {
        const allTags = words as PdfMathToken[];
        const bodySegsOtherLines: Array<{ minLeft: number; maxRight: number }> = [];
        for (const vl of unrotVisualLines) {
          if (Math.abs(vl.baselineY - clickedMathTok.baselineY) <= 6) continue;
          const nonTagSpans = [...vl.spans]
            .filter((sp) => {
              if (!sp.str.trim()) return false;
              const sLeft = sp.left;
              const sRight = sp.left + Math.max(0, sp.width);
              const sMid = (sLeft + sRight) * 0.5;
              return !allTags.some(
                (tg) =>
                  tg.isEquationTag &&
                  Math.abs(tg.baselineY - vl.baselineY) <= 6 &&
                  sMid >= tg.left - 2 &&
                  sMid <= tg.left + tg.width + 2,
              );
            })
            .sort((a, b) => a.left - b.left);
          let curMin = Number.POSITIVE_INFINITY;
          let curMax = Number.NEGATIVE_INFINITY;
          for (const sp of nonTagSpans) {
            const sLeft = sp.left;
            const sRight = sp.left + Math.max(0, sp.width);
            if (Number.isFinite(curMax) && sLeft - curMax > 24) {
              if (curMax - curMin <= vw * 0.65) {
                bodySegsOtherLines.push({ minLeft: curMin, maxRight: curMax });
              }
              curMin = sLeft;
              curMax = sRight;
            } else {
              curMin = Math.min(curMin, sLeft);
              curMax = Math.max(curMax, sRight);
            }
          }
          if (Number.isFinite(curMax) && curMax - curMin <= vw * 0.65) {
            bodySegsOtherLines.push({ minLeft: curMin, maxRight: curMax });
          }
        }
        const overlapsTagBand = (s: { minLeft: number; maxRight: number }): boolean =>
          s.maxRight >= tagLeft - 6 && s.minLeft <= tagRight + 6;
        const leftOriginOverlaps = bodySegsOtherLines.some(
          (s) => s.minLeft < vw * 0.25 && overlapsTagBand(s),
        );
        const rightEndOverlaps = bodySegsOtherLines.some(
          (s) => s.maxRight > vw * 0.75 && overlapsTagBand(s),
        );
        if (leftOriginOverlaps && !rightEndOverlaps) bodyOverlapHint = 'left';
        else if (rightEndOverlaps && !leftOriginOverlaps) bodyOverlapHint = 'right';
      }

      const splitLeft = tagRight + 0.5;
      const splitRight = tagLeft - 0.5;

      const evalInnerSide = (side: 'left' | 'right') => {
        const splitX = side === 'left' ? splitLeft : splitRight;
        const sideBands = clusterMathRowBands(
          filterItemsBySplitX(expandedAllTokens, clickedTokCenter, splitX),
        );
        const sideOtherTags = filterItemsBySplitX(allOtherTags, clickedTokCenter, splitX);
        const sol = solveForTagBands(sideBands, sideOtherTags, splitX);
        const solRow = sol.tagScan.row;
        const solRowToks = solRow ? collectDisplayRowTokens(solRow, tokensByLine) : [];
        const ev = solRow ? countTagRowTokenEvidence(sol.rowTokens, solRowToks) : null;
        const f1 =
          ev && ev.rowActiveLen + ev.lineActiveLen > 0
            ? (2 * ev.matchedCount) / (ev.rowActiveLen + ev.lineActiveLen)
            : 0;
        const lexicalOk = Boolean(
          ev &&
            sol.rowTokens.length > 0 &&
            sol.tagScan.rawRowScore >= 0.45 &&
            f1 >= 0.45 &&
            ev.matchedNonGenericCount >= 1 &&
            (Math.max(ev.rowActiveLen, ev.lineActiveLen) < 2 || ev.matchedCount >= 2),
        );
        const nearSideBands = sideBands
          .filter((b) => Math.abs(b.baselineY - clickedMathTok.baselineY) <= 120)
          .sort((a, b) => a.baselineY - b.baselineY);
        const scopedStackRows =
          sol.effectiveTagLines && sol.effectiveTagLines.size > 0
            ? tagCandidateRows.filter((r) =>
                r.lines.some((ln) => sol.effectiveTagLines!.has(ln)),
              )
            : tagCandidateRows;
        const effectiveStackRows =
          scopedStackRows.length > 0 ? scopedStackRows : tagCandidateRows;
        const rowToksList = effectiveStackRows.map((row) =>
          collectDisplayRowTokens(row, tokensByLine),
        );
        const bandMatchesRow = (
          bToks: ReadonlyArray<PdfMathToken>,
          rToks: ReadonlyArray<SourceToken>,
        ): boolean => {
          if (bToks.length === 0) return false;
          const bEv = countTagRowTokenEvidence(bToks, rToks);
          const bF1 =
            bEv.rowActiveLen + bEv.lineActiveLen > 0
              ? (2 * bEv.matchedCount) / (bEv.rowActiveLen + bEv.lineActiveLen)
              : 0;
          const bNgF1 =
            bEv.rowNonGenericLen + bEv.lineNonGenericLen > 0
              ? (2 * bEv.matchedNonGenericCount) /
                (bEv.rowNonGenericLen + bEv.lineNonGenericLen)
              : 0;
          return (
            bEv.score > 0.45 &&
            bF1 >= 0.45 &&
            bEv.matchedNonGenericCount >= 1 &&
            bNgF1 > 0.55 &&
            (Math.max(bEv.rowActiveLen, bEv.lineActiveLen) < 2 || bEv.matchedCount >= 2)
          );
        };
        const countOrderedMatches = (
          bStart: number,
          bEnd: number,
          rStart: number,
          rEnd: number,
        ): number => {
          const bn = Math.max(0, bEnd - bStart);
          const rn = Math.max(0, rEnd - rStart);
          if (bn === 0 || rn === 0) return 0;
          const dp: number[][] = Array.from({ length: bn + 1 }, () =>
            new Array<number>(rn + 1).fill(0),
          );
          for (let bi = 0; bi < bn; bi++) {
            const bToks = nearSideBands[bStart + bi].tokens;
            for (let ri = 0; ri < rn; ri++) {
              let best = Math.max(dp[bi][ri + 1], dp[bi + 1][ri]);
              if (bandMatchesRow(bToks, rowToksList[rStart + ri])) {
                best = Math.max(best, dp[bi][ri] + 1);
              }
              dp[bi + 1][ri + 1] = best;
            }
          }
          return dp[bn][rn];
        };
        const bandCount = nearSideBands.length;
        const rowCount = rowToksList.length;
        const tagBandIdx = sol.tagBand ? nearSideBands.indexOf(sol.tagBand) : -1;
        const pickedRowIdx = sol.tagScan.row ? effectiveStackRows.indexOf(sol.tagScan.row) : -1;
        let matchedBlockRows = 0;
        if (tagBandIdx !== -1 && pickedRowIdx !== -1) {
          const anchorOk = bandMatchesRow(
            nearSideBands[tagBandIdx].tokens,
            rowToksList[pickedRowIdx],
          );
          matchedBlockRows =
            (anchorOk ? 1 : 0) +
            countOrderedMatches(0, tagBandIdx, 0, pickedRowIdx) +
            countOrderedMatches(tagBandIdx + 1, bandCount, pickedRowIdx + 1, rowCount);
        } else if (sol.tagScan.row === null) {
          matchedBlockRows = countOrderedMatches(0, bandCount, 0, rowCount);
        }
        const exactExplicit =
          sol.tagScan.pickedHasExplicitTagMatch && lexicalOk && !sol.tagRowAmbiguous ? 1 : 0;
        const explicitAndStack =
          sol.tagScan.pickedHasExplicitTagMatch && sol.hasFullOrdinalStack ? 1 : 0;
        const hasExplicit = sol.tagScan.pickedHasExplicitTagMatch ? 1 : 0;
        const expectedFullRows = effectiveStackRows.length;
        const fullStack =
          sol.hasFullOrdinalStack &&
          expectedFullRows >= 2 &&
          matchedBlockRows >= expectedFullRows
            ? 1
            : 0;
        const hasLexical = lexicalOk && !sol.tagRowAmbiguous ? 1 : 0;
        return {
          sol,
          lexicalOk,
          exactExplicit,
          explicitAndStack,
          hasExplicit,
          fullStack,
          matchedBlockRows,
          hasLexical,
          tuple: [
            exactExplicit,
            explicitAndStack,
            hasExplicit,
            fullStack,
            matchedBlockRows,
            hasLexical,
          ] as const,
        };
      };

      if (geoOwner !== null) {
        return { solution: evalInnerSide(geoOwner).sol, contested: false };
      }

      const leftRes = evalInnerSide('left');
      const rightRes = evalInnerSide('right');
      let cmp = 0;
      for (let ti = 0; ti < leftRes.tuple.length; ti++) {
        if (leftRes.tuple[ti] !== rightRes.tuple[ti]) {
          cmp = leftRes.tuple[ti] > rightRes.tuple[ti] ? 1 : -1;
          break;
        }
      }
      const pageMidSide: 'left' | 'right' = clickedTokCenter < vw * 0.5 ? 'left' : 'right';
      const splitMidSide: 'left' | 'right' =
        clickedTokCenter < (pageColSplitX ?? vw * 0.5) ? 'left' : 'right';

      if (cmp !== 0) {
        const winnerSide: 'left' | 'right' = cmp > 0 ? 'left' : 'right';
        const winnerRes = winnerSide === 'left' ? leftRes : rightRes;
        const otherBaselineConflicts =
          (vertTagHint !== null && vertTagHint !== winnerSide) ||
          (bodyOverlapHint !== null && bodyOverlapHint !== winnerSide);
        const weakCrossMidpoint =
          (winnerSide !== pageMidSide || winnerSide !== splitMidSide) &&
          winnerRes.exactExplicit === 0 &&
          winnerRes.fullStack === 0;
        const contested = otherBaselineConflicts || weakCrossMidpoint;
        return { solution: winnerRes.sol, contested };
      }

      const hintsConflict =
        vertTagHint !== null && bodyOverlapHint !== null && vertTagHint !== bodyOverlapHint;
      const supportingHint: 'left' | 'right' | null = hintsConflict
        ? null
        : (vertTagHint ?? bodyOverlapHint);
      const tieSide: 'left' | 'right' = supportingHint ?? splitMidSide;
      const chosenRes = tieSide === 'left' ? leftRes : rightRes;
      const contested =
        (leftRes.sol.tagScan.row !== rightRes.sol.tagScan.row &&
          (leftRes.hasLexical === 1 || rightRes.hasLexical === 1)) ||
        hintsConflict ||
        (supportingHint !== null &&
          (supportingHint !== pageMidSide || supportingHint !== splitMidSide));
      return { solution: chosenRes.sol, contested };
    };

    const inferTagLocalColumnSplit = (): {
      localSplitX: number | null;
      definiteTwoCol: boolean;
    } => {
      const vw = unrotPageData.viewportWidth;
      if (pageColSplitX !== null || !Number.isFinite(vw) || vw < 200) {
        return { localSplitX: null, definiteTwoCol: false };
      }
      let rawTagBand: MathRowBand | null = null;
      let bestRawTagDist = Number.POSITIVE_INFINITY;
      for (const b of rowBands) {
        if (!isTagGeometricallyLinkedToBand(clickedMathTok, b)) continue;
        const dist = tagBandDist(clickedMathTok, b);
        if (dist < bestRawTagDist) {
          bestRawTagDist = dist;
          rawTagBand = b;
        }
      }
      const sameLineOtherTags = allOtherTags.filter(
        (ot) =>
          Math.abs(ot.baselineY - clickedMathTok.baselineY) <= 6 ||
          (rawTagBand !== null && isTagGeometricallyLinkedToBand(ot, rawTagBand)),
      );
      const bandTokens = rawTagBand
        ? [...rawTagBand.tokens].sort((a, b) => a.left - b.left)
        : [];
      const mid = vw * 0.5;
      const bandLo = vw * 0.32;
      const bandHi = vw * 0.68;

      const allTagsOnLine = [clickedMathTok, ...sameLineOtherTags];
      const clusters: Array<{ left: number; right: number }> = [];
      for (const tok of bandTokens) {
        const tLeft = tok.left;
        const tRight = tok.left + Math.max(0, tok.width);
        const cur = clusters[clusters.length - 1];
        const tagBetween =
          cur !== undefined &&
          allTagsOnLine.some((tg) => {
            const tc = tg.left + tg.width * 0.5;
            return tc >= cur.right - 1 && tc <= tLeft + 1;
          });
        if (cur && !tagBetween && tLeft - cur.right < 16) {
          cur.right = Math.max(cur.right, tRight);
        } else {
          clusters.push({ left: tLeft, right: tRight });
        }
      }

      const tagLeft = clickedMathTok.left;
      const tagRight = clickedMathTok.left + clickedMathTok.width;
      const tagCenter = clickedTokCenter;

      // Case A: Inner-margin clicked tag between columns or next to opposite-half body
      if (tagLeft >= bandLo && tagRight <= bandHi && bandTokens.length > 0) {
        const tokensBefore = bandTokens.filter((t) => t.left + t.width * 0.5 < tagLeft);
        const tokensAfter = bandTokens.filter((t) => t.left + t.width * 0.5 > tagRight);
        const maxBeforeRight =
          tokensBefore.length > 0
            ? Math.max(...tokensBefore.map((t) => t.left + t.width))
            : null;
        const minAfterLeft =
          tokensAfter.length > 0 ? Math.min(...tokensAfter.map((t) => t.left)) : null;
        const leftGap =
          maxBeforeRight !== null ? tagLeft - maxBeforeRight : Number.POSITIVE_INFINITY;
        const rightGap =
          minAfterLeft !== null ? minAfterLeft - tagRight : Number.POSITIVE_INFINITY;

        if (
          tokensBefore.length > 0 &&
          tokensAfter.length > 0 &&
          Math.min(leftGap, rightGap) >= 12 &&
          Math.max(leftGap, rightGap) >= 20
        ) {
          const splitOnRight =
            rightGap <= leftGap ||
            (maxBeforeRight! < mid && minAfterLeft! >= mid && tagCenter < mid);
          const localSplitX = splitOnRight
            ? Math.min(minAfterLeft! - 0.5, Math.max(tagRight + 0.5, mid))
            : Math.max(maxBeforeRight! + 0.5, Math.min(tagLeft - 0.5, mid));
          return { localSplitX, definiteTwoCol: true };
        }
        if (tokensBefore.length > 0 && tokensAfter.length === 0 && leftGap >= 12 && tagCenter >= mid) {
          const localSplitX = Math.max(maxBeforeRight! + 0.5, Math.min(tagLeft - 0.5, mid));
          return { localSplitX, definiteTwoCol: true };
        }
        if (tokensAfter.length > 0 && tokensBefore.length === 0 && rightGap >= 12 && tagCenter < mid) {
          const localSplitX = Math.min(minAfterLeft! - 0.5, Math.max(tagRight + 0.5, mid));
          return { localSplitX, definiteTwoCol: true };
        }
      }

      // Case B: Another inner-margin tag on the same baseline separates clickedMathTok from the opposite half
      for (const ot of sameLineOtherTags) {
        const otLeft = ot.left;
        const otRight = ot.left + ot.width;
        const otCenter = otLeft + ot.width * 0.5;
        if (otLeft < bandLo || otRight > bandHi) continue;
        if (otCenter < mid && tagCenter > otRight) {
          const afterOt = bandTokens.filter((t) => t.left + t.width * 0.5 > otRight);
          const minAfterOt =
            afterOt.length > 0 ? Math.min(...afterOt.map((t) => t.left)) : tagLeft;
          return {
            localSplitX: Math.min(minAfterOt - 0.5, Math.max(otRight + 0.5, mid)),
            definiteTwoCol: true,
          };
        }
        if (otCenter >= mid && tagCenter < otLeft) {
          const beforeOt = bandTokens.filter((t) => t.left + t.width * 0.5 < otLeft);
          const maxBeforeOt =
            beforeOt.length > 0
              ? Math.max(...beforeOt.map((t) => t.left + t.width))
              : tagRight;
          return {
            localSplitX: Math.max(maxBeforeOt + 0.5, Math.min(otLeft - 0.5, mid)),
            definiteTwoCol: true,
          };
        }
      }

      // Case C: Two or more horizontal body clusters on this baseline separated by a central gap
      if (clusters.length >= 2) {
        let bestGapChoice: {
          splitX: number;
          hasOppTag: boolean;
          midDist: number;
          gapW: number;
        } | null = null;
        for (let i = 1; i < clusters.length; i++) {
          const gStart = clusters[i - 1].right;
          const gEnd = clusters[i].left;
          const gapW = gEnd - gStart;
          if (gEnd < bandLo || gStart > bandHi) continue;
          const candSplit = Math.max(gStart + 0.5, Math.min(gEnd - 0.5, mid));
          const hasOppTag = sameLineOtherTags.some(
            (ot) => (ot.left + ot.width * 0.5 < candSplit) !== (tagCenter < candSplit),
          );
          const qualifies =
            (hasOppTag && gapW >= 14) ||
            (!hasOppTag && gapW >= 32 && gStart <= vw * 0.55 && gEnd >= vw * 0.45);
          if (!qualifies) continue;
          const midDist = Math.abs(candSplit - mid);
          if (
            !bestGapChoice ||
            Number(hasOppTag) > Number(bestGapChoice.hasOppTag) ||
            (hasOppTag === bestGapChoice.hasOppTag &&
              (midDist < bestGapChoice.midDist - 1e-6 ||
                (Math.abs(midDist - bestGapChoice.midDist) <= 1e-6 &&
                  gapW > bestGapChoice.gapW)))
          ) {
            bestGapChoice = { splitX: candSplit, hasOppTag, midDist, gapW };
          }
        }
        if (bestGapChoice) {
          return {
            localSplitX: bestGapChoice.splitX,
            definiteTwoCol: bestGapChoice.hasOppTag,
          };
        }
      }

      // Case D: Two outer tags on opposite halves of mid with no cluster straddling mid
      if (
        sameLineOtherTags.some(
          (ot) => (ot.left + ot.width * 0.5 < mid) !== (tagCenter < mid),
        ) &&
        clusters.every((c) => c.right <= mid + 2 || c.left >= mid - 2)
      ) {
        return { localSplitX: mid, definiteTwoCol: true };
      }

      return { localSplitX: null, definiteTwoCol: false };
    };

    let dependedOnOppositeColumn = false;
    let chosenTagSolution: ReturnType<typeof solveForTagBands>;

    const innerMarginResolution = resolveInnerMarginTagColumn();
    if (innerMarginResolution !== null) {
      chosenTagSolution = innerMarginResolution.solution;
      dependedOnOppositeColumn = innerMarginResolution.contested;
    } else if (pageColSplitX !== null) {
      chosenTagSolution = solveForTagBands(
        clusterMathRowBands(filterItemsBySplitX(expandedAllTokens, clickedTokCenter, pageColSplitX)),
        filterItemsBySplitX(allOtherTags, clickedTokCenter, pageColSplitX),
        pageColSplitX,
      );
      if (
        blockHasMultiAlignmentColumns &&
        unrotPageData.viewportWidth > 0 &&
        Math.abs(clickedTokCenter - pageColSplitX) >= unrotPageData.viewportWidth * 0.22 &&
        !allOtherTags.some(
          (ot) =>
            Math.abs(ot.baselineY - clickedMathTok.baselineY) <= 6 &&
            (ot.left + ot.width * 0.5 < pageColSplitX) !== (clickedTokCenter < pageColSplitX),
        )
      ) {
        const fullSolution = solveForTagBands(rowBands, allOtherTags, pageColSplitX);
        if (fullSolution.tagBand && fullSolution.tagScan.row !== null) {
          const oppSideTokens = fullSolution.tagBand.tokens.filter(
            (t) =>
              (t.left + t.width * 0.5 < pageColSplitX) !==
              (clickedTokCenter < pageColSplitX),
          );
          const oppRowScore =
            oppSideTokens.length > 0
              ? scoreMathRowAgainstLine(
                  oppSideTokens,
                  collectDisplayRowTokens(fullSolution.tagScan.row, tokensByLine),
                )
              : 0;
          if (
            oppRowScore > 0.25 &&
            fullSolution.tagScan.rawRowScore > chosenTagSolution.tagScan.rawRowScore + 0.05 &&
            (chosenTagSolution.tagScan.row === null ||
              fullSolution.tagScan.row === chosenTagSolution.tagScan.row ||
              (chosenTagSolution.tagRowAmbiguous && !fullSolution.tagRowAmbiguous))
          ) {
            chosenTagSolution = fullSolution;
          }
        }
      }
    } else {
      const { localSplitX, definiteTwoCol } = inferTagLocalColumnSplit();
      if (localSplitX !== null && definiteTwoCol) {
        chosenTagSolution = solveForTagBands(
          clusterMathRowBands(filterItemsBySplitX(expandedAllTokens, clickedTokCenter, localSplitX)),
          filterItemsBySplitX(allOtherTags, clickedTokCenter, localSplitX),
          localSplitX,
        );
      } else if (localSplitX !== null) {
        const localSolution = solveForTagBands(
          clusterMathRowBands(filterItemsBySplitX(expandedAllTokens, clickedTokCenter, localSplitX)),
          filterItemsBySplitX(allOtherTags, clickedTokCenter, localSplitX),
          localSplitX,
        );
        const fullSolution = solveForTagBands(rowBands, allOtherTags, null);
        const fullRow = fullSolution.tagScan.row;
        const sameSideRowTokens = filterItemsBySplitX(
          fullSolution.rowTokens,
          clickedTokCenter,
          localSplitX,
        );
        const fullRowToks = fullRow ? collectDisplayRowTokens(fullRow, tokensByLine) : [];
        const sameSideScore =
          fullRow && sameSideRowTokens.length > 0
            ? scoreMathRowAgainstLine(sameSideRowTokens, fullRowToks)
            : 0;
        const sameSideEvidence =
          fullRow && sameSideRowTokens.length > 0
            ? countTagRowTokenEvidence(sameSideRowTokens, fullRowToks)
            : {
                score: 0,
                matchedCount: 0,
                matchedNonGenericCount: 0,
                rowActiveLen: 0,
                lineActiveLen: 0,
                rowNonGenericLen: 0,
                lineNonGenericLen: 0,
              };
        const sameSideF1 =
          sameSideEvidence.rowActiveLen + sameSideEvidence.lineActiveLen > 0
            ? (2 * sameSideEvidence.matchedCount) /
              (sameSideEvidence.rowActiveLen + sameSideEvidence.lineActiveLen)
            : 0;
        const sameSideHasAnyLexical =
          sameSideRowTokens.length > 0 &&
          sameSideEvidence.matchedNonGenericCount >= 1 &&
          sameSideScore >= 0.2;
        const sameSideMeetsExact =
          sameSideRowTokens.length > 0 &&
          sameSideScore >= 0.45 &&
          sameSideF1 >= 0.45 &&
          sameSideEvidence.matchedNonGenericCount >= 1 &&
          (Math.max(sameSideEvidence.rowActiveLen, sameSideEvidence.lineActiveLen) < 2 ||
            sameSideEvidence.matchedCount >= 2);

        if (
          localSolution.tagScan.row !== null &&
          (blockHasMultiAlignmentColumns
            ? fullRow === null
            : !sameSideHasAnyLexical ||
              (localSolution.tagScan.pickedHasExplicitTagMatch &&
                !fullSolution.tagScan.pickedHasExplicitTagMatch) ||
              (localSolution.tagScan.rawRowScore >= 0.45 &&
                (localSolution.tagScan.row !== fullRow ||
                  (!localSolution.tagRowAmbiguous && fullSolution.tagRowAmbiguous) ||
                  localSolution.tagScan.rawRowScore > fullSolution.tagScan.rawRowScore + 0.05)))
        ) {
          chosenTagSolution = localSolution;
        } else {
          chosenTagSolution = fullSolution;
          dependedOnOppositeColumn =
            !blockHasMultiAlignmentColumns &&
            (!sameSideMeetsExact || fullSolution.tagScan.rawRowScore > sameSideScore + 0.15);
        }
      } else {
        chosenTagSolution = solveForTagBands(rowBands, allOtherTags, null);
      }
    }

    const { tagScan, rowTokens, effectiveTagLines, usedOutsideConstraint, tagRowAmbiguous } =
      chosenTagSolution;

    if (tagScan.row !== null) {
      const bestRow = tagScan.row;
      const combinedRowToks = collectDisplayRowTokens(bestRow, tokensByLine);
      const nonMacroToks = combinedRowToks.filter(
        (t) => t.kind !== 'macro' && t.norm.length > 0,
      );
      const firstTok = nonMacroToks[0];
      const bestLn = firstTok?.line ?? bestRow.representativeLine;
      const seg = bestRow.segments.find((s) => s.line === bestLn);
      let fallbackCol = firstNonWsFor(bestLn);
      if (seg) {
        const relNonWs = (lines[bestLn - 1] ?? '').slice(seg.startCol, seg.endCol).search(/\S/);
        fallbackCol = relNonWs === -1 ? seg.startCol : seg.startCol + relNonWs;
      }
      const evidence = countTagRowTokenEvidence(rowTokens, combinedRowToks);
      const f1Score =
        evidence.rowActiveLen + evidence.lineActiveLen > 0
          ? (2 * evidence.matchedCount) / (evidence.rowActiveLen + evidence.lineActiveLen)
          : 0;
      const lexicalRowEvidence =
        rowTokens.length > 0 &&
        tagScan.rawRowScore >= 0.45 &&
        f1Score >= 0.45 &&
        evidence.matchedNonGenericCount >= 1 &&
        (Math.max(evidence.rowActiveLen, evidence.lineActiveLen) < 2 ||
          evidence.matchedCount >= 2);
      const hasRowEvidence = lexicalRowEvidence;
      const tagExact =
        hasRowEvidence &&
        !tagRowAmbiguous &&
        !usedOutsideConstraint &&
        !dependedOnOppositeColumn;
      return {
        line: bestLn,
        fromCol: firstTok ? firstTok.startCol : fallbackCol,
        toCol: firstTok ? firstTok.endCol : fallbackCol,
        cursorCol: firstTok ? firstTok.startCol : fallbackCol,
        matchedWord: true,
        matchQuality: tagExact ? 'exact' : 'context',
        ...baseGeom,
      };
    }

    return collapsedFallbackFor(
      baseIsPureDelimiter ? pickBestBodyLine(undefined, effectiveTagLines) : baseLine,
      baseGeom,
    );
  }

  // Only consult prose hyphen-split partner when clicking a multi-letter non-symbol word
  let hyphenProseWord: PdfWord | null = clickedWord.splitJoinedNorm ? clickedWord : null;
  if (
    hasMathInWindow &&
    !hyphenProseWord &&
    !clickedMathTok.isMathSym &&
    clickedWord.norm.length >= 3
  ) {
    if (!proseWordsCache) {
      proseWordsCache = buildPdfTextWords(unrotPageData);
    }
    const foundProse = findClickedPdfWord(proseWordsCache, uVpX, uVpY);
    if (foundProse?.splitJoinedNorm && foundProse.norm === clickedWord.norm) {
      hyphenProseWord = foundProse;
    }
  }

  interface InverseCandidateEval {
    word: PdfWord;
    charIdx: number;
    rowScoreByLine: Map<number, number>;
    constrainedLines: ReadonlySet<number> | null;
    pageLines: ReadonlySet<number> | null;
    ambiguousDisplayRow: boolean;
    matchedOutsideConstraint: boolean;
    bestTok: SourceToken | null;
    bestScore: number;
    bestBaseScore: number;
    bestContextScore: number;
    bestTokLine: number;
    bestPair: {
      iL: number;
      iR: number;
      leftIdx: number;
      rightIdx: number;
      score: number;
    } | null;
  }

  const evaluateCandidate = (
    candWord: PdfWord,
    candRowBands: MathRowBand[] | null,
    candHyphenProse: PdfWord | null,
  ): InverseCandidateEval => {
    const candMath = candWord as PdfMathToken;
    let leftPdfNorms: string[];
    let rightPdfNorms: string[];
    let clickedBand: MathRowBand | null = null;
    if (candRowBands) {
      const spatial = getSpatialMathNeighbors(candRowBands, candMath);
      leftPdfNorms = spatial.left.slice(0, 4).map((w) => w.norm);
      rightPdfNorms = spatial.right.slice(0, 4).map((w) => w.norm);
      clickedBand = spatial.band;
    } else {
      leftPdfNorms = getPdfLeftNeighbors(words, candWord.wordIndex, 3).map((w) => w.norm);
      rightPdfNorms = getPdfRightNeighbors(words, candWord.wordIndex, 3).map((w) => w.norm);
    }

    const rowScoreByLine = new Map<number, number>();
    const rowScoreByRowIndex = new Map<number, number>();
    let constrainedLines: ReadonlySet<number> | null = null;
    let pageLines: ReadonlySet<number> | null = null;
    let ordinalMap: Map<number, number> | null = null;
    let ambiguousDisplayRow = false;
    if (displayBlock && clickedBand) {
      const ordinalResult = candRowBands
        ? computeDisplayBandOrdinalMap(
            candRowBands,
            clickedBand,
            displayLogicalRows,
            tokensByLine,
            opts?.pageDisplayLines,
          )
        : null;
      ordinalMap = ordinalResult?.ordinalMap ?? null;
      const ordinalByRowIndex = ordinalResult?.ordinalByRowIndex ?? null;
      constrainedLines = ordinalResult?.constrainedLines ?? null;
      pageLines = ordinalResult?.pageLines ?? null;
      ambiguousDisplayRow = Boolean(ordinalResult?.ambiguousRow);
      const activeConstrained = constrainedLines;
      for (const row of displayLogicalRows) {
        const combinedScore =
          scoreMathRowAgainstLine(
            clickedBand.tokens,
            collectDisplayRowTokens(row, tokensByLine),
          ) * 75;
        const rowInConstrained = Boolean(
          activeConstrained && row.lines.some((ln) => activeConstrained.has(ln)),
        );
        const rowOrdWeight = ordinalByRowIndex?.get(row.rowIndex) ?? 0;
        const rowTotalScore =
          combinedScore + (rowInConstrained ? 30 : 0) + rowOrdWeight * 32;
        rowScoreByRowIndex.set(row.rowIndex, rowTotalScore);
        for (const ln of row.lines) {
          const prev = rowScoreByLine.get(ln);
          rowScoreByLine.set(
            ln,
            prev === undefined ? rowTotalScore : Math.max(prev, rowTotalScore),
          );
        }
      }
    }

    const expandDisplayHintLines = (lineSet: ReadonlySet<number> | null): Set<number> | null => {
      if (!lineSet || lineSet.size === 0) return null;
      const expanded = new Set(lineSet);
      if (pageLineSet && displayBlock) {
        for (const ln of pageLineSet) {
          if (ln < displayBlock.startLine || ln > displayBlock.endLine) {
            expanded.add(ln);
          }
        }
      }
      return expanded;
    };

    const allowedCandidateLines = expandDisplayHintLines(constrainedLines);
    const hintedCandidateLines = expandDisplayHintLines(pageLines);
    const activePageLines = constrainedLines ?? pageLines;
    const disableLineProximityBonus =
      baseIsPureDelimiter || Boolean(activePageLines && !activePageLines.has(baseLine));

    const looksShortOrNumeric =
      /^\d+$/.test(candWord.text) || candWord.text.length <= 4;

    const runCandidateSearch = (allowedLines: ReadonlySet<number> | null) => {
      let bestTok: SourceToken | null = null;
      let bestScore = -1;
      let bestBaseScore = 0;
      let bestContextScore = 0;
      let bestTokLine = baseLine;
      const bestRowTieSet = new Set<string>();

      const recordScore = (
        score: number,
        base: number,
        tok: SourceToken,
        contextScore: number,
        tokLine: number,
        rowKey: string,
      ): void => {
        if (score > bestScore + 1e-6) {
          bestScore = score;
          bestBaseScore = base;
          bestTok = tok;
          bestContextScore = contextScore;
          bestTokLine = tokLine;
          bestRowTieSet.clear();
          bestRowTieSet.add(rowKey);
        } else if (score > bestScore) {
          bestScore = score;
          bestBaseScore = base;
          bestTok = tok;
          bestContextScore = contextScore;
          bestTokLine = tokLine;
          bestRowTieSet.add(rowKey);
        } else if (bestTok !== null && Math.abs(score - bestScore) <= 1e-6) {
          bestRowTieSet.add(rowKey);
        }
      };

      for (let idx = 0; idx < windowTokens.length; idx++) {
        const tok = windowTokens[idx];
        const tokLine = tok.line ?? baseLine;
        if (allowedLines && !allowedLines.has(tokLine)) continue;
        const delta = Math.abs(tokLine - baseLine);
        const lineBonus = disableLineProximityBonus ? 0 : delta === 0 ? 25 : delta === 1 ? 10 : 0;
        const tokRow =
          displayLogicalRows.length > 0 ? findLogicalRowForToken(tok, displayLogicalRows) : null;
        const rowKey = tokRow ? `r:${tokRow.rowIndex}` : `l:${tokLine}`;
        const rowScore = tokRow
          ? (rowScoreByRowIndex.get(tokRow.rowIndex) ?? 0)
          : (rowScoreByLine.get(tokLine) ?? 0);

        if (tok.kind === 'macro') {
          if (!looksShortOrNumeric) continue;
          const srcLeft = getSourceNeighborNorms(
            windowTokens,
            idx,
            -1,
            2,
            3,
            allowedLines,
            baseLine,
            displayLogicalRows,
            tokRow,
          );
          const srcRight = getSourceNeighborNorms(
            windowTokens,
            idx,
            1,
            2,
            3,
            allowedLines,
            baseLine,
            displayLogicalRows,
            tokRow,
          );
          const leftMatch =
            srcLeft.length > 0 &&
            (leftPdfNorms[0] === srcLeft[0] ||
              (leftPdfNorms.length > 1 && leftPdfNorms[1] === srcLeft[0]));
          const rightMatch =
            srcRight.length > 0 &&
            (rightPdfNorms[0] === srcRight[0] ||
              (rightPdfNorms.length > 1 && rightPdfNorms[1] === srcRight[0]));

          if (!leftMatch && !rightMatch) continue;
          const contextScore = leftMatch && rightMatch ? 110 : 70;
          const score = contextScore + lineBonus + rowScore;
          recordScore(score, 0, tok, contextScore, tokLine, rowKey);
          continue;
        }

        const activeClickedPdf = candHyphenProse
          ? {
              norm: candWord.norm,
              rawSym: candMath.rawSym,
              isSubAtom: candMath.isSubAtom,
              fontName: candMath.fontName,
              splitJoinedNorm: candHyphenProse.splitJoinedNorm,
            }
          : candMath;
        const base = scoreBaseTokenPair(tok, activeClickedPdf, hasMathInWindow);
        if (base === 0) continue;

        const srcLeft = getSourceNeighborNorms(
          windowTokens,
          idx,
          -1,
          5,
          6,
          allowedLines,
          baseLine,
          displayLogicalRows,
          tokRow,
        );
        const srcRight = getSourceNeighborNorms(
          windowTokens,
          idx,
          1,
          5,
          6,
          allowedLines,
          baseLine,
          displayLogicalRows,
          tokRow,
        );
        const contextScore =
          scoreContextAlignment(leftPdfNorms, srcLeft, [35, 20, 10], hasMathInWindow) +
          scoreContextAlignment(rightPdfNorms, srcRight, [35, 20, 10], hasMathInWindow);

        const score = base + contextScore + lineBonus + rowScore;
        recordScore(score, base, tok, contextScore, tokLine, rowKey);
      }

      let bestPair: InverseCandidateEval['bestPair'] = null;
      if (leftPdfNorms.length > 0 && rightPdfNorms.length > 0) {
        for (let iL = 0; iL < windowTokens.length; iL++) {
          const tokL = windowTokens[iL];
          const tokLLine = tokL.line ?? baseLine;
          if (allowedLines && !allowedLines.has(tokLLine)) continue;
          if (tokL.kind === 'macro' || !tokL.norm) continue;
          const leftIdx = findNormIndex(leftPdfNorms, tokL, hasMathInWindow);
          if (leftIdx === -1) continue;
          const tokLRow =
            displayLogicalRows.length > 0
              ? findLogicalRowForToken(tokL, displayLogicalRows)
              : null;

          const maxR = Math.min(windowTokens.length - 1, iL + 6);
          for (let iR = iL + 1; iR <= maxR; iR++) {
            const tokR = windowTokens[iR];
            const tokRLine = tokR.line ?? baseLine;
            if (allowedLines && !allowedLines.has(tokRLine)) continue;
            if (tokR.kind === 'macro' || !tokR.norm) continue;
            if (
              displayLogicalRows.length > 0 &&
              findLogicalRowForToken(tokR, displayLogicalRows) !== tokLRow
            ) {
              continue;
            }
            const rightIdx = findNormIndex(rightPdfNorms, tokR, hasMathInWindow);
            if (rightIdx === -1) continue;

            const gap = iR - iL;
            const lineDist = Math.abs(tokLLine - baseLine);
            const linePenalty = disableLineProximityBonus ? 0 : lineDist * 5;
            const rowScore = tokLRow
              ? (rowScoreByRowIndex.get(tokLRow.rowIndex) ?? 0)
              : (rowScoreByLine.get(tokLLine) ?? 0);
            const pairScore =
              100 - leftIdx * 20 - rightIdx * 20 - gap * 4 - linePenalty + rowScore;
            if (!bestPair || pairScore > bestPair.score) {
              bestPair = { iL, iR, leftIdx, rightIdx, score: pairScore };
            }
          }
        }
      }

      return {
        bestTok,
        bestScore,
        bestBaseScore,
        bestContextScore,
        bestTokLine,
        bestPair,
        tiedBestLineCount: bestRowTieSet.size,
      };
    };

    let searchRes: ReturnType<typeof runCandidateSearch>;
    let matchedOutsideConstraint = false;
    if (allowedCandidateLines) {
      searchRes = runCandidateSearch(allowedCandidateLines);
      if (
        !(searchRes.bestTok !== null && searchRes.bestScore >= 65) &&
        searchRes.bestPair === null
      ) {
        searchRes = runCandidateSearch(null);
        if (searchRes.bestTok !== null && !allowedCandidateLines.has(searchRes.bestTokLine)) {
          matchedOutsideConstraint = true;
        }
      }
    } else if (hintedCandidateLines) {
      const hintedRes = runCandidateSearch(hintedCandidateLines);
      if (hintedRes.bestTok !== null && hintedRes.bestScore >= 65) {
        searchRes = hintedRes;
        if (!ordinalMap && hintedRes.tiedBestLineCount >= 2) {
          ambiguousDisplayRow = true;
        }
      } else {
        const fallbackRes = runCandidateSearch(null);
        if (
          hintedRes.bestPair &&
          !(fallbackRes.bestTok !== null && fallbackRes.bestScore >= 65)
        ) {
          searchRes = hintedRes;
        } else {
          searchRes = fallbackRes;
          if (
            fallbackRes.bestTok !== null &&
            !hintedCandidateLines.has(fallbackRes.bestTokLine)
          ) {
            matchedOutsideConstraint = true;
          }
        }
      }
    } else {
      searchRes = runCandidateSearch(null);
    }

    return {
      word: candWord,
      charIdx: closestCharIdxFor(candWord),
      rowScoreByLine,
      constrainedLines,
      pageLines,
      ambiguousDisplayRow,
      matchedOutsideConstraint,
      bestTok: searchRes.bestTok,
      bestScore: searchRes.bestScore,
      bestBaseScore: searchRes.bestBaseScore,
      bestContextScore: searchRes.bestContextScore,
      bestTokLine: searchRes.bestTokLine,
      bestPair: searchRes.bestPair,
    };
  };

  const wholeEval = evaluateCandidate(clickedWord, rowBands, hyphenProseWord);
  let chosenEval = wholeEval;

  if (
    hasMathInWindow &&
    clickedMathTok.subAtoms &&
    clickedMathTok.subAtoms.length >= 2 &&
    windowTokens.length > 0
  ) {
    let clickedSubAtom = clickedMathTok.subAtoms[0];
    let bestAtomDist = Number.POSITIVE_INFINITY;
    const hasAdvanceAxis =
      clickedMathTok.dirX !== undefined &&
      clickedMathTok.dirY !== undefined &&
      clickedMathTok.advanceOriginX !== undefined &&
      clickedMathTok.advanceOriginY !== undefined;
    const clickProj = hasAdvanceAxis
      ? (uVpX - clickedMathTok.advanceOriginX!) * clickedMathTok.dirX! +
        (uVpY - clickedMathTok.advanceOriginY!) * clickedMathTok.dirY!
      : 0;
    for (const atom of clickedMathTok.subAtoms) {
      let d: number;
      if (hasAdvanceAxis && atom.charOffsets && atom.charOffsets.length >= 2) {
        const lo = Math.min(atom.charOffsets[0], atom.charOffsets[atom.charOffsets.length - 1]);
        const hi = Math.max(atom.charOffsets[0], atom.charOffsets[atom.charOffsets.length - 1]);
        const outside = clickProj < lo ? lo - clickProj : clickProj > hi ? clickProj - hi : 0;
        const centerDist = Math.abs(clickProj - (lo + hi) * 0.5);
        d = outside * 1000 + centerDist;
      } else {
        const dist = pointToRectDistance(uVpX, uVpY, atom);
        const centerDist = Math.hypot(
          uVpX - (atom.left + atom.width * 0.5),
          uVpY - (atom.top + atom.height * 0.5),
        );
        d = dist * 1000 + centerDist;
      }
      if (d < bestAtomDist) {
        bestAtomDist = d;
        clickedSubAtom = atom;
      }
    }
    const atomExpandedTokens = expandMathTokensForSource(words as PdfMathToken[], windowTokens, {
      forceExpandWordIdx: clickedMathTok.wordIndex,
    });
    const atomRowBands = clusterMathRowBands(
      scopeMathToClickedCol
        ? filterItemsToCol(atomExpandedTokens, clickedTokCenter)
        : atomExpandedTokens,
    );
    const atomEval = evaluateCandidate(clickedSubAtom, atomRowBands, null);

    const wholeOk = wholeEval.bestTok !== null && wholeEval.bestScore >= 65;
    const atomOk = atomEval.bestTok !== null && atomEval.bestScore >= 65;
    if (wholeOk && atomOk) {
      if (wholeEval.matchedOutsideConstraint !== atomEval.matchedOutsideConstraint) {
        chosenEval = atomEval.matchedOutsideConstraint ? wholeEval : atomEval;
      } else {
        const wholeIsOffLineZeroContext =
          !baseIsPureDelimiter &&
          wholeEval.bestTokLine !== baseLine &&
          wholeEval.bestContextScore === 0;
        const atomHasAnchor =
          atomEval.bestTokLine === baseLine || atomEval.bestContextScore > 0;
        if (wholeIsOffLineZeroContext && atomHasAnchor) {
          chosenEval = atomEval;
        } else if (wholeEval.bestTok!.norm === wholeEval.word.norm) {
          const sumInternalWeights = (count: number): number => {
            const weights = [35, 20, 10];
            let sum = 0;
            for (let wi = 0; wi < count && wi < weights.length; wi++) sum += weights[wi];
            return sum;
          };
          const subIdx = Math.max(0, clickedMathTok.subAtoms.indexOf(clickedSubAtom));
          const internalAtomBonus =
            sumInternalWeights(subIdx) +
            sumInternalWeights(Math.max(0, clickedMathTok.subAtoms.length - 1 - subIdx));
          if (atomEval.bestScore - internalAtomBonus > wholeEval.bestScore + 10) {
            chosenEval = atomEval;
          }
        } else if (atomEval.bestScore > wholeEval.bestScore) {
          chosenEval = atomEval;
        }
      }
    } else if (atomOk) {
      chosenEval = atomEval;
    } else if (!wholeOk && atomEval.bestPair) {
      if (!wholeEval.bestPair || atomEval.bestPair.score > wholeEval.bestPair.score) {
        chosenEval = atomEval;
      }
    }
  }

  const chosenGeom =
    chosenEval.word === clickedWord
      ? baseGeom
      : buildClickedGeometry(chosenEval.word, chosenEval.charIdx);

  const computeInverseCursorCol = (
    tok: SourceToken,
    activeWord: PdfWord,
    activeCharIdx: number,
    activeHyphen: PdfWord | null,
    partnerSource: ReadonlyArray<PdfWord>,
  ): number => {
    const wordGraphemeLen = (w: PdfWord): number => Math.max(1, w.charXs.length - 1);
    let col: number;
    if (tok.kind === 'macro') {
      col = tok.startCol;
    } else if (
      activeHyphen?.splitJoinedNorm &&
      tok.norm === activeHyphen.splitJoinedNorm &&
      tok.norm !== activeHyphen.norm &&
      activeHyphen.splitPartnerIndex !== undefined &&
      activeHyphen.splitPrefixLen !== undefined
    ) {
      const partner = partnerSource[activeHyphen.splitPartnerIndex];
      const activeLen = wordGraphemeLen(activeHyphen);
      const partnerLen = partner ? wordGraphemeLen(partner) : 0;
      const totalJoinedLen = partner
        ? activeHyphen.endsWithHyphen
          ? activeLen + partnerLen
          : partnerLen + activeLen
        : Math.max(1, activeHyphen.splitPrefixLen + activeLen);
      const joinedRenderedIdx = activeHyphen.endsWithHyphen
        ? activeCharIdx
        : activeHyphen.splitPrefixLen + activeCharIdx;
      const snapEnd = Boolean(activeHyphen.endsWithHyphen && activeCharIdx >= activeLen);
      col = renderedCharIdxToSourceCol(tok, joinedRenderedIdx, totalJoinedLen, snapEnd);
    } else {
      col = renderedCharIdxToSourceCol(tok, activeCharIdx, wordGraphemeLen(activeWord));
    }
    return Math.max(tok.startCol, Math.min(tok.endCol, col));
  };

  // Evaluate prose adjacent to display delimiters (e.g. `\[\opaqueMacro\] See item 2.`) independently
  // from display formula matching so prose clicks still resolve cleanly without leaking into formulas.
  if (adjacentProseTokens.length > 0 && !clickedMathTok.isEquationTag && displayBlock) {
    if (!proseWordsCache) {
      proseWordsCache = buildPdfTextWords(unrotPageData);
    }
    const clickedProseWord = findClickedPdfWord(proseWordsCache, uVpX, uVpY);
    if (clickedProseWord) {
      const buildProseRunAndNeighbors = (
        targetWord: PdfWord,
        splitX: number | null = effectiveColSplitX,
      ) => {
        const tCenter = targetWord.left + targetWord.width * 0.5;
        const sameLine = proseWordsCache!
          .filter(
            (w) =>
              w.lineIndex === targetWord.lineIndex &&
              (splitX === null ||
                (w.left + w.width * 0.5 < splitX) === (tCenter < splitX)),
          )
          .sort((a, b) => a.left - b.left);
        const wIdx = sameLine.indexOf(targetWord);
        let rStart = wIdx;
        let rEnd = wIdx;
        if (wIdx >= 0) {
          while (
            rStart > 0 &&
            !sameLine[rStart].gutterBefore &&
            sameLine[rStart].left - (sameLine[rStart - 1].left + sameLine[rStart - 1].width) <= 28
          ) {
            rStart--;
          }
          while (
            rEnd + 1 < sameLine.length &&
            !sameLine[rEnd + 1].gutterBefore &&
            sameLine[rEnd + 1].left - (sameLine[rEnd].left + sameLine[rEnd].width) <= 28
          ) {
            rEnd++;
          }
        }
        const run = wIdx >= 0 ? sameLine.slice(rStart, rEnd + 1) : [targetWord];
        const leftNorms: string[] = [];
        if (wIdx > 0 && !targetWord.gutterBefore) {
          for (let i = wIdx - 1; i >= 0 && leftNorms.length < 3; i--) {
            leftNorms.push(sameLine[i].norm);
            if (sameLine[i].gutterBefore) break;
          }
        }
        const rightNorms: string[] = [];
        if (wIdx >= 0) {
          for (let i = wIdx + 1; i < sameLine.length && rightNorms.length < 3; i++) {
            if (sameLine[i].gutterBefore) break;
            rightNorms.push(sameLine[i].norm);
          }
        }
        return { center: tCenter, run, leftNorms, rightNorms };
      };

      const {
        center: proseCenter,
        run: clickedProseRun,
        leftNorms: proseLeftNorms,
        rightNorms: proseRightNorms,
      } = buildProseRunAndNeighbors(clickedProseWord);

      const proseEvalTokens = [...adjacentProseTokens, ...nonDisplayProseTokens].sort(
        (a, b) => (a.line ?? 0) - (b.line ?? 0) || a.startCol - b.startCol,
      );
      const hasCertainBreakBetweenTokens = (a: SourceToken, b: SourceToken): boolean => {
        if (docMeta.breaks.length === 0) return false;
        const aLine = a.line ?? baseLine;
        const bLine = b.line ?? baseLine;
        const aFirst = aLine < bLine || (aLine === bLine && a.startCol <= b.startCol);
        const first = aFirst ? a : b;
        const second = aFirst ? b : a;
        const fLine = first.line ?? baseLine;
        const sLine = second.line ?? baseLine;
        const fCol = first.endCol;
        const sCol = second.startCol;
        return docMeta.breaks.some(
          (brk) =>
            brk.certain &&
            (brk.line > fLine || (brk.line === fLine && brk.col >= fCol)) &&
            (brk.endLine < sLine || (brk.endLine === sLine && brk.endCol <= sCol)),
        );
      };
      const isSameProseRegion = (originTok: SourceToken, candTok: SourceToken): boolean => {
        if (hasCertainBreakBetweenTokens(originTok, candTok)) {
          return false;
        }
        const originLine = originTok.line ?? baseLine;
        const candLine = candTok.line ?? originLine;
        const originRanges = displayBlockAnalysis?.byLine.get(originLine)?.proseRanges;
        const originSplitRange =
          originRanges && originRanges.length >= 2
            ? originRanges.find((r) => originTok.startCol >= r.startCol && originTok.startCol < r.endCol)
            : undefined;
        if (originSplitRange) {
          if (candLine === originLine) {
            return (
              candTok.startCol >= originSplitRange.startCol &&
              candTok.startCol < originSplitRange.endCol
            );
          }
          return originSplitRange.startCol === 0 ? candLine < originLine : candLine > originLine;
        }
        return (
          candLine === originLine ||
          (originLine >= displayBlock.endLine &&
            candLine >= displayBlock.endLine &&
            candLine !== displayBlock.startLine) ||
          (originLine <= displayBlock.startLine &&
            candLine <= displayBlock.startLine &&
            candLine !== displayBlock.endLine)
        );
      };

      const collectSameRegionProseNeighbors = (idx: number, direction: -1 | 1): string[] => {
        const originTok = proseEvalTokens[idx];
        const norms: string[] = [];
        for (
          let i = idx + direction, steps = 0;
          i >= 0 && i < proseEvalTokens.length && steps < 6 && norms.length < 5;
          i += direction, steps++
        ) {
          const candTok = proseEvalTokens[i];
          if (!isSameProseRegion(originTok, candTok)) break;
          if (candTok.kind !== 'macro' && candTok.norm.length > 0) {
            norms.push(candTok.norm);
          }
        }
        return norms;
      };

      const activeClickedProse = clickedProseWord.splitJoinedNorm
        ? { norm: clickedProseWord.norm, splitJoinedNorm: clickedProseWord.splitJoinedNorm }
        : { norm: clickedProseWord.norm };
      let bestProseTok: SourceToken | null = null;
      let bestProseIdx = -1;
      let bestProseScore = -1;
      let bestProseBaseScore = 0;
      let bestProseContextScore = 0;
      let tiedBestProseCount = 0;

      for (let idx = 0; idx < proseEvalTokens.length; idx++) {
        const tok = proseEvalTokens[idx];
        if (tok.kind === 'macro' || !tok.norm) continue;
        const base = scoreBaseTokenPair(tok, activeClickedProse, false);
        if (base === 0) continue;
        const srcLeft = collectSameRegionProseNeighbors(idx, -1);
        const srcRight = collectSameRegionProseNeighbors(idx, 1);
        const contextScore =
          scoreContextAlignment(proseLeftNorms, srcLeft, [35, 20, 10], false) +
          scoreContextAlignment(proseRightNorms, srcRight, [35, 20, 10], false);
        const tokLine = tok.line ?? baseLine;
        const delta = Math.abs(tokLine - baseLine);
        const lineBonus = delta === 0 ? 25 : delta === 1 ? 10 : 0;
        const total = base + contextScore + lineBonus;
        if (total > bestProseScore + 1e-6) {
          bestProseTok = tok;
          bestProseIdx = idx;
          bestProseScore = total;
          bestProseBaseScore = base;
          bestProseContextScore = contextScore;
          tiedBestProseCount = 1;
        } else if (
          bestProseTok !== null &&
          Math.abs(total - bestProseScore) <= 1e-6 &&
          (tok.line !== bestProseTok.line || tok.startCol !== bestProseTok.startCol)
        ) {
          tiedBestProseCount += 1;
        }
      }

      const CJK_KANA_HANGUL_WORD_RE =
        /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u;
      const UNICODE_ALPHA_WORD_RE = /^\p{L}+$/u;
      const isUnambiguousProseNorm = (norm: string): boolean =>
        !MATH_WORD_OPERATORS.has(norm) &&
        ((norm.length >= 2 && UNICODE_ALPHA_WORD_RE.test(norm)) ||
          (norm.length >= 1 && CJK_KANA_HANGUL_WORD_RE.test(norm)));

      let regionPassesMathGuard = false;
      let proseAmbiguousOccurrence = tiedBestProseCount > 1;
      if (bestProseTok !== null) {
        const matchedLine = bestProseTok.line ?? baseLine;
        const bestProseLayoutMode = getLayoutModeAt(matchedLine, bestProseTok.startCol);
        const bestProseIsTwoCol = isLayoutModeTwoCol(bestProseLayoutMode);
        const proseColSplitX =
          breakColSplitX ?? (bestProseIsTwoCol && vw >= 200 ? vw * 0.5 : null);
        const activeProseRun =
          proseColSplitX === effectiveColSplitX
            ? clickedProseRun
            : buildProseRunAndNeighbors(clickedProseWord, proseColSplitX).run;
        const runMinLeft = Math.min(...activeProseRun.map((w) => w.left));
        const runMaxRight = Math.max(...activeProseRun.map((w) => w.left + w.width));
        const clickedRegionHasMathSym = (words as PdfMathToken[]).some(
          (t) =>
            !t.isEquationTag &&
            Math.abs(t.baselineY - clickedProseWord.baselineY) <= 6 &&
            (proseColSplitX === null ||
              (t.left + t.width * 0.5 < proseColSplitX) === (proseCenter < proseColSplitX)) &&
            t.left + t.width >= runMinLeft - 14 &&
            t.left <= runMaxRight + 14 &&
            (STRONG_MATH_LINE_SYMBOLS.has(t.rawSym ?? '') ||
              STRONG_MATH_LINE_SYMBOLS.has(t.text)),
        );
        const matchedLineInfo = displayBlockAnalysis?.byLine.get(matchedLine);
        const matchedRanges = matchedLineInfo?.proseRanges;
        const matchedSplitRange =
          matchedRanges && matchedRanges.length >= 2
            ? matchedRanges.find(
                (r) => bestProseTok!.startCol >= r.startCol && bestProseTok!.startCol < r.endCol,
              )
            : undefined;
        const matchedBodySeg = matchedLineInfo?.segments.find((s) => s.hasBody);
        let prosePosition: 'before' | 'after' | 'unknown' = 'unknown';
        if (matchedLine < displayBlock.startLine) {
          prosePosition = 'before';
        } else if (matchedLine > displayBlock.endLine) {
          prosePosition = 'after';
        } else if (matchedBodySeg) {
          if (bestProseTok.endCol <= matchedBodySeg.startCol) {
            prosePosition = 'before';
          } else if (bestProseTok.startCol >= matchedBodySeg.endCol) {
            prosePosition = 'after';
          }
        } else if (matchedRanges && matchedRanges.length > 0) {
          const lineLen = (lines[matchedLine - 1] ?? '').length;
          const r = matchedSplitRange ?? matchedRanges[0];
          if (r.startCol === 0 && r.endCol < lineLen) {
            prosePosition = 'before';
          } else if (r.startCol > 0 && r.endCol >= lineLen) {
            prosePosition = 'after';
          }
        }

        const matchedLineEndsSentence = (lines[matchedLine - 1] ?? '').trim().endsWith('.');
        const proseSourceWordNorms = new Set<string>();
        const includedRawLines = new Set<number>([matchedLine]);
        let hasOtherSourceProseWord = false;
        for (const t of proseEvalTokens) {
          if (!isSameProseRegion(bestProseTok, t)) continue;
          const tLine = t.line ?? matchedLine;
          if (tLine !== matchedLine) {
            if (Math.abs(tLine - matchedLine) > 1) continue;
            if (tLine > matchedLine && matchedLineEndsSentence) continue;
            if (tLine < matchedLine && (lines[tLine - 1] ?? '').trim().endsWith('.')) continue;
            includedRawLines.add(tLine);
          }
          if (t.kind !== 'macro' && isUnambiguousProseNorm(t.norm)) {
            proseSourceWordNorms.add(t.norm);
            if (t !== bestProseTok) {
              hasOtherSourceProseWord = true;
            }
          }
        }
        const rawSlices: string[] = [];
        for (const ln of includedRawLines) {
          const lineRaw = lines[ln - 1] ?? '';
          const lnRanges = displayBlockAnalysis?.byLine.get(ln)?.proseRanges;
          if (ln === matchedLine && matchedSplitRange) {
            rawSlices.push(lineRaw.slice(matchedSplitRange.startCol, matchedSplitRange.endCol));
          } else if (lnRanges && lnRanges.length > 0) {
            for (const r of lnRanges) {
              rawSlices.push(lineRaw.slice(r.startCol, r.endCol));
            }
          } else {
            rawSlices.push(lineRaw);
          }
        }
        const proseRegionRawText = rawSlices.join(' ');
        const proseRegionHasMathSym =
          hasInlineMathSyntax(proseRegionRawText) ||
          Array.from(proseRegionRawText).some((ch) => STRONG_MATH_LINE_SYMBOLS.has(ch));

        const clickedIndependentProseWordCount = activeProseRun.filter(
          (w) =>
            w !== clickedProseWord &&
            isUnambiguousProseNorm(w.norm) &&
            proseSourceWordNorms.has(w.norm),
        ).length;
        const clickedHasIndependentProseWord = clickedIndependentProseWordCount > 0;

        const mathFontRe =
          /cmmi|cmsy|cmex|msam|msbm|eufr|eufm|eusb|eusm|lasy|stixmath|xitsmath|cambriamath|latinmodern-math/i;
        const clickedColLineWords = new Map<
          number,
          { baselineY: number; words: PdfWord[] }
        >();
        for (const w of proseWordsCache) {
          if (
            proseColSplitX !== null &&
            (w.left + w.width * 0.5 < proseColSplitX) !== (proseCenter < proseColSplitX)
          ) {
            continue;
          }
          const grp = clickedColLineWords.get(w.lineIndex);
          if (!grp) {
            clickedColLineWords.set(w.lineIndex, { baselineY: w.baselineY, words: [w] });
          } else {
            grp.words.push(w);
          }
        }
        const isClickedColMathTok = (t: PdfMathToken): boolean =>
          !t.isEquationTag &&
          (proseColSplitX === null ||
            (t.left + t.width * 0.5 < proseColSplitX) === (proseCenter < proseColSplitX));

        const displayBlockHasOpaqueMacro =
          displayBlockHasUnknownMathMacro || !displayBlockHasEmittedMathTok;
        const mathOnlyPeerLineIndices = new Set<number>();
        const mathOnlyPeerBaselines: number[] = [];
        const isStrongMathTok = (t: PdfMathToken): boolean =>
          STRONG_MATH_LINE_SYMBOLS.has(t.rawSym ?? '') ||
          STRONG_MATH_LINE_SYMBOLS.has(t.text);
        const hasMixedAlphaScripts = (norm: string): boolean => {
          let scripts = 0;
          if (/\p{Script=Latin}/u.test(norm)) scripts += 1;
          if (/\p{Script=Greek}/u.test(norm)) scripts += 1;
          if (/\p{Script=Cyrillic}/u.test(norm)) scripts += 1;
          if (/\p{Script=Arabic}/u.test(norm)) scripts += 1;
          if (/\p{Script=Hebrew}/u.test(norm)) scripts += 1;
          return scripts >= 2;
        };
        const isPeerProseWord = (norm: string): boolean => {
          if (!isUnambiguousProseNorm(norm) || hasMixedAlphaScripts(norm)) return false;
          if (/^[a-z]+$/i.test(norm)) return /[aeiouy]/i.test(norm);
          if (/^\p{Script=Cyrillic}+$/u.test(norm)) {
            return /[аеёиоуыэюяіїє]/i.test(norm);
          }
          return true;
        };
        const LOWERCASE_UNIT_NORMS = new Set([
          'amu',
          'atm',
          'bar',
          'mbar',
          'baud',
          'bit',
          'bits',
          'bps',
          'btu',
          'byte',
          'bytes',
          'cal',
          'kcal',
          'ci',
          'mci',
          'uci',
          'da',
          'kda',
          'mda',
          'deg',
          'dpi',
          'em',
          'erg',
          'ev',
          'kev',
          'mev',
          'gev',
          'tev',
          'ex',
          'fps',
          'gal',
          'gbit',
          'gib',
          'gpa',
          'gy',
          'mgy',
          'ha',
          'hpa',
          'iu',
          'kat',
          'kbit',
          'kib',
          'kohm',
          'kohms',
          'kpa',
          'kva',
          'kwh',
          'lpi',
          'lux',
          'ly',
          'mah',
          'mbit',
          'mib',
          'mil',
          'mils',
          'min',
          'mins',
          'mohm',
          'mohms',
          'mol',
          'mmol',
          'nmol',
          'pmol',
          'umol',
          'mpa',
          'mrad',
          'mu',
          'mva',
          'mwh',
          'nit',
          'nmi',
          'ohm',
          'ohms',
          'oz',
          'pa',
          'ppb',
          'ppi',
          'ppm',
          'psi',
          'rad',
          'rem',
          'rpm',
          'sec',
          'secs',
          'tib',
          'torr',
          'ua',
          'ul',
          'um',
          'urad',
          'va',
          'wh',
          'ah',
          'yd',
          'mi',
          'yr',
          'yrs',
          'бар',
          'рад',
          'моль',
          'мин',
          'сек',
          'эрг',
          'атм',
          'кал',
          'ккал',
          'люкс',
        ]);
        const AMBIGUOUS_PREPOSITION_UNIT_NORMS = new Set(['in', 'au']);
        const isUppercaseUnitToken = (text: string): boolean => {
          if (text.length > 4 || !/[A-Z\u0391-\u03A9\u0410-\u042F]/.test(text)) {
            return false;
          }
          if (
            text.length <= 2 &&
            !/^(?:In|On|At|Of|To|By|Or|As|If|Is|It|We|He|Do|So|No|An|Ou|Et|De|Le|La|El|En|Un|Es|Se|Zu|Im|Am)$/.test(
              text,
            )
          ) {
            return true;
          }
          if (/[a-z\u03b1-\u03c9\u0430-\u044f][A-Z\u0391-\u03A9\u0410-\u042F]/.test(text)) {
            return true;
          }
          return !/[a-z\u03b1-\u03c9\u0430-\u044f]/.test(text);
        };
        const hasPunctBetweenTokAndWord = (
          pTok: PdfMathToken,
          w: PdfWord,
          bY: number,
        ): boolean => {
          const leftBound = pTok.left + pTok.width - 1;
          const rightBound = w.left + 1;
          for (const sp of unrotPageData.spans) {
            if (
              Math.abs(sp.baselineY - bY) > 4 ||
              (proseColSplitX !== null &&
                (sp.left + Math.max(0, sp.width) * 0.5 < proseColSplitX) !==
                  (proseCenter < proseColSplitX)) ||
              sp.left > rightBound ||
              sp.left + Math.max(0, sp.width) < leftBound
            ) {
              continue;
            }
            const { chars: spChars, charXs: spCharXs } = expandSpanChars(sp);
            for (let ci = 0; ci < spChars.length; ci++) {
              const cLeft = spCharXs[ci];
              const cRight = spCharXs[ci + 1];
              if (
                cLeft >= pTok.left + pTok.width - 0.5 &&
                cRight <= w.left + 0.5 &&
                /[.,;:!?)\]}]/.test(spChars[ci].char)
              ) {
                return true;
              }
            }
          }
          return false;
        };
        const hasPunctBetweenWordAndTok = (
          w: PdfWord,
          nTok: PdfMathToken,
          bY: number,
        ): boolean => {
          const leftBound = w.left + w.width - 1;
          const rightBound = nTok.left + 1;
          for (const sp of unrotPageData.spans) {
            if (
              Math.abs(sp.baselineY - bY) > 4 ||
              (proseColSplitX !== null &&
                (sp.left + Math.max(0, sp.width) * 0.5 < proseColSplitX) !==
                  (proseCenter < proseColSplitX)) ||
              sp.left > rightBound ||
              sp.left + Math.max(0, sp.width) < leftBound
            ) {
              continue;
            }
            const { chars: spChars, charXs: spCharXs } = expandSpanChars(sp);
            for (let ci = 0; ci < spChars.length; ci++) {
              const cLeft = spCharXs[ci];
              const cRight = spCharXs[ci + 1];
              if (
                cLeft >= w.left + w.width - 0.5 &&
                cRight <= nTok.left + 0.5 &&
                /[.,;:!?)\]}]/.test(spChars[ci].char)
              ) {
                return true;
              }
            }
          }
          return false;
        };
        const hasCompoundUnitSuffix = (w: PdfWord, bY: number): boolean => {
          const wRight = w.left + w.width;
          const charsAfter: Array<{ ch: string; left: number; right: number }> = [];
          for (const sp of unrotPageData.spans) {
            if (
              Math.abs(sp.baselineY - bY) > 4 ||
              (proseColSplitX !== null &&
                (sp.left + Math.max(0, sp.width) * 0.5 < proseColSplitX) !==
                  (proseCenter < proseColSplitX)) ||
              sp.left > wRight + 14 ||
              sp.left + Math.max(0, sp.width) < wRight - 1
            ) {
              continue;
            }
            const { chars: spChars, charXs: spCharXs } = expandSpanChars(sp);
            for (let ci = 0; ci < spChars.length; ci++) {
              if (spCharXs[ci] >= wRight - 0.5) {
                charsAfter.push({
                  ch: spChars[ci].char,
                  left: spCharXs[ci],
                  right: spCharXs[ci + 1],
                });
              }
            }
          }
          charsAfter.sort((a, b) => a.left - b.left || a.right - b.right);
          const c0 = charsAfter[0];
          if (!c0 || c0.left - wRight > 2) return false;
          if (/[\^²³¹⁰⁴⁵⁶⁷⁸⁹⁻·⋅]/.test(c0.ch)) return true;
          if (c0.ch === '/') {
            const c1 = charsAfter[1];
            if (c1 && c1.left - c0.right <= 2 && /[\p{L}1]/u.test(c1.ch)) {
              return true;
            }
          }
          return false;
        };
        const clickedColLinesSorted = [...clickedColLineWords.entries()]
          .map(([lineIdx, grp]) => {
            const lineWords = [...grp.words].sort((a, b) => a.left - b.left);
            const baselineY = grp.baselineY;
            const baselineMathToks = (words as PdfMathToken[]).filter(
              (t) => isClickedColMathTok(t) && Math.abs(t.baselineY - baselineY) <= 4,
            );
            const sortedBaselineToks = [...baselineMathToks].sort((a, b) => a.left - b.left);
            const minLeft = Math.min(
              ...lineWords.map((w) => w.left),
              ...baselineMathToks.map((t) => t.left),
            );
            return {
              lineIdx,
              baselineY,
              minLeft,
              words: lineWords,
              baselineMathToks,
              sortedBaselineToks,
            };
          })
          .sort((a, b) => a.baselineY - b.baselineY || a.lineIdx - b.lineIdx);
        const hasWrappedProseNextLine = (sortedIdx: number): boolean => {
          const cur = clickedColLinesSorted[sortedIdx];
          const nxt = clickedColLinesSorted[sortedIdx + 1];
          if (!cur || !nxt) return false;
          const dy = nxt.baselineY - cur.baselineY;
          if (dy <= 4 || dy > 22) return false;
          if (Math.abs(nxt.minLeft - cur.minLeft) > 6) return false;
          for (const nw of nxt.words) {
            const overlappingN = nxt.baselineMathToks.filter(
              (t) => t.left < nw.left + nw.width - 0.5 && t.left + t.width > nw.left + 0.5,
            );
            if (overlappingN.some((t) => mathFontRe.test(t.fontName ?? ''))) continue;
            let prevT: PdfMathToken | undefined;
            let nextT: PdfMathToken | undefined;
            for (let ti = 0; ti < nxt.sortedBaselineToks.length; ti++) {
              const st = nxt.sortedBaselineToks[ti];
              if (st.left + st.width <= nw.left + 0.5) {
                prevT = st;
              } else if (st.left >= nw.left + nw.width - 0.5) {
                nextT = st;
                break;
              }
            }
            const adjStrong = Boolean(
              (prevT && isStrongMathTok(prevT)) || (nextT && isStrongMathTok(nextT)),
            );
            if (adjStrong || !isPeerProseWord(nw.norm)) continue;
            const prevIsNum = Boolean(prevT && /^\d+(?:[.,]\d+)?$/.test(prevT.norm));
            const nwIsAmbiguousUnit =
              AMBIGUOUS_PREPOSITION_UNIT_NORMS.has(nw.norm) &&
              (nextT === undefined ||
                hasPunctBetweenWordAndTok(nw, nextT, nxt.baselineY) ||
                isStrongMathTok(nextT));
            if (
              prevIsNum &&
              prevT &&
              !hasPunctBetweenTokAndWord(prevT, nw, nxt.baselineY) &&
              (isUppercaseUnitToken(nw.text) ||
                LOWERCASE_UNIT_NORMS.has(nw.norm) ||
                nwIsAmbiguousUnit ||
                hasCompoundUnitSuffix(nw, nxt.baselineY))
            ) {
              continue;
            }
            return true;
          }
          return false;
        };
        const hasAdjacentStackedUnitLine = (sortedIdx: number): boolean => {
          const cur = clickedColLinesSorted[sortedIdx];
          const prev = clickedColLinesSorted[sortedIdx - 1];
          if (!cur || !prev) return false;
          const dy = cur.baselineY - prev.baselineY;
          if (dy <= 4 || dy > 22) return false;
          if (Math.abs(prev.minLeft - cur.minLeft) > 12) return false;
          if (!prev.sortedBaselineToks.some((t) => isStrongMathTok(t))) return false;
          const lastW = prev.words[prev.words.length - 1];
          if (!lastW) return false;
          let prevT: PdfMathToken | undefined;
          let nextT: PdfMathToken | undefined;
          for (let ti = 0; ti < prev.sortedBaselineToks.length; ti++) {
            const st = prev.sortedBaselineToks[ti];
            if (st.left + st.width <= lastW.left + 0.5) {
              prevT = st;
            } else if (st.left >= lastW.left + lastW.width - 0.5) {
              nextT = st;
              break;
            }
          }
          if (!prevT || !/^\d+(?:[.,]\d+)?$/.test(prevT.norm)) return false;
          if (hasPunctBetweenTokAndWord(prevT, lastW, prev.baselineY)) return false;
          const lastIsAmbiguousUnit =
            AMBIGUOUS_PREPOSITION_UNIT_NORMS.has(lastW.norm) &&
            (nextT === undefined ||
              hasPunctBetweenWordAndTok(lastW, nextT, prev.baselineY) ||
              isStrongMathTok(nextT));
          return (
            isUppercaseUnitToken(lastW.text) ||
            LOWERCASE_UNIT_NORMS.has(lastW.norm) ||
            lastIsAmbiguousUnit ||
            hasCompoundUnitSuffix(lastW, prev.baselineY)
          );
        };
        for (let lineEntryIdx = 0; lineEntryIdx < clickedColLinesSorted.length; lineEntryIdx++) {
          const {
            lineIdx,
            baselineY,
            words: lineWords,
            baselineMathToks,
            sortedBaselineToks,
          } = clickedColLinesSorted[lineEntryIdx];
          const isLastColLine = lineEntryIdx === clickedColLinesSorted.length - 1;
          let strongMathSymCount = 0;
          let anyMathFontTok = false;
          for (const t of baselineMathToks) {
            if (isStrongMathTok(t)) {
              strongMathSymCount += 1;
            }
            if (mathFontRe.test(t.fontName ?? '')) {
              anyMathFontTok = true;
            }
          }
          let nonMathProseWordCount = 0;
          let mathFontWordCount = 0;
          let lineConfirmedUnitCount = 0;
          for (let wi = 0; wi < lineWords.length; wi++) {
            const lw = lineWords[wi];
            const overlappingToks = baselineMathToks.filter(
              (t) => t.left < lw.left + lw.width - 0.5 && t.left + t.width > lw.left + 0.5,
            );
            const lwIsMathFont = overlappingToks.some((t) => mathFontRe.test(t.fontName ?? ''));
            const lwHasExplicitTextFont =
              !lwIsMathFont &&
              overlappingToks.some((t) => Boolean(t.fontName && t.fontName.trim().length > 0));
            if (lwIsMathFont) {
              mathFontWordCount += 1;
              continue;
            }
            let prevTok: PdfMathToken | undefined;
            let nextTok: PdfMathToken | undefined;
            let hasStrongMathBefore = false;
            let hasStrongMathAfter = false;
            for (let ti = 0; ti < sortedBaselineToks.length; ti++) {
              const st = sortedBaselineToks[ti];
              if (st.left + st.width <= lw.left + 0.5) {
                prevTok = st;
                if (isStrongMathTok(st)) hasStrongMathBefore = true;
              } else if (st.left >= lw.left + lw.width - 0.5) {
                if (nextTok === undefined) nextTok = st;
                if (isStrongMathTok(st)) hasStrongMathAfter = true;
              }
            }
            const adjacentToStrongMath = Boolean(
              (prevTok && isStrongMathTok(prevTok)) || (nextTok && isStrongMathTok(nextTok)),
            );
            const prevIsNumber = Boolean(prevTok && /^\d+(?:[.,]\d+)?$/.test(prevTok.norm));
            const hasPunctAfterNum =
              prevIsNumber && prevTok
                ? hasPunctBetweenTokAndWord(prevTok, lw, baselineY)
                : false;
            const lwHasTrailingPeriod = unrotPageData.spans.some(
              (s) =>
                Math.abs(s.baselineY - lw.baselineY) <= 6 &&
                s.left <= lw.left + lw.width + 8 &&
                s.left + Math.max(0, s.width) >= lw.left - 1 &&
                s.str.includes('.'),
            );
            const hasIndependentUnitEvidence =
              lwHasTrailingPeriod ||
              lineConfirmedUnitCount > 0 ||
              hasAdjacentStackedUnitLine(lineEntryIdx);
            const isExplicitAmbiguousUnit =
              AMBIGUOUS_PREPOSITION_UNIT_NORMS.has(lw.norm) &&
              nextTok !== undefined &&
              (hasPunctBetweenWordAndTok(lw, nextTok, baselineY) || isStrongMathTok(nextTok));
            const isAmbiguousPrepositionUnit =
              AMBIGUOUS_PREPOSITION_UNIT_NORMS.has(lw.norm) &&
              (nextTok === undefined
                ? hasIndependentUnitEvidence
                  ? true
                  : !isLastColLine
                    ? !hasWrappedProseNextLine(lineEntryIdx)
                    : displayBlockHasOpaqueMacro
                : isExplicitAmbiguousUnit);
            const isConfirmedUnitWord =
              isUppercaseUnitToken(lw.text) ||
              hasCompoundUnitSuffix(lw, baselineY) ||
              isExplicitAmbiguousUnit ||
              LOWERCASE_UNIT_NORMS.has(lw.norm);
            const isNumberUnitWord =
              prevIsNumber &&
              !hasPunctAfterNum &&
              (isUppercaseUnitToken(lw.text) ||
                hasCompoundUnitSuffix(lw, baselineY) ||
                isAmbiguousPrepositionUnit ||
                (LOWERCASE_UNIT_NORMS.has(lw.norm) &&
                  !(
                    nextTok === undefined &&
                    !lwHasTrailingPeriod &&
                    hasWrappedProseNextLine(lineEntryIdx)
                  )));
            if (prevIsNumber && !hasPunctAfterNum && isConfirmedUnitWord && isNumberUnitWord) {
              lineConfirmedUnitCount += 1;
            }
            if (!adjacentToStrongMath) {
              if (!isNumberUnitWord && isPeerProseWord(lw.norm)) {
                nonMathProseWordCount += 1;
              } else if (lw.norm.length === 1 && UNICODE_ALPHA_WORD_RE.test(lw.norm)) {
                const nearCharEvents: Array<{ ch: string; left: number; right: number }> = [];
                for (const sp of unrotPageData.spans) {
                  if (
                    Math.abs(sp.baselineY - baselineY) > 4 ||
                    (proseColSplitX !== null &&
                      (sp.left + Math.max(0, sp.width) * 0.5 < proseColSplitX) !==
                        (proseCenter < proseColSplitX)) ||
                    sp.left > lw.left + lw.width + 12 ||
                    sp.left + Math.max(0, sp.width) < lw.left - 12
                  ) {
                    continue;
                  }
                  const { chars: spChars, charXs: spCharXs } = expandSpanChars(sp);
                  for (let ci = 0; ci < spChars.length; ci++) {
                    nearCharEvents.push({
                      ch: spChars[ci].char,
                      left: spCharXs[ci],
                      right: spCharXs[ci + 1],
                    });
                  }
                }
                nearCharEvents.sort((a, b) => a.left - b.left || a.right - b.right);
                let prevNonWs: { ch: string; right: number } | undefined;
                let nextNonWs: { ch: string; left: number } | undefined;
                let sawWsAfterLw = false;
                for (const ce of nearCharEvents) {
                  const isWs = ce.ch.trim().length === 0;
                  if (ce.right <= lw.left + 0.5) {
                    if (!isWs) prevNonWs = ce;
                  } else if (ce.left >= lw.left + lw.width - 0.5) {
                    if (isWs) {
                      sawWsAfterLw = true;
                    } else {
                      nextNonWs = ce;
                      break;
                    }
                  }
                }
                const nextIsCallDelim = Boolean(
                  nextNonWs &&
                    (nextNonWs.ch === '(' || nextNonWs.ch === '[') &&
                    !sawWsAfterLw &&
                    nextNonWs.left - (lw.left + lw.width) <= 2,
                );
                const prevIsBracket = Boolean(prevNonWs && '([{'.includes(prevNonWs.ch));
                const nextIsBracket = Boolean(nextNonWs && ')]}'.includes(nextNonWs.ch));
                if (
                  !nextIsCallDelim &&
                  ((anyMathFontTok && lwHasExplicitTextFont) ||
                    (!/^[\p{Script=Latin}\p{Script=Greek}]$/u.test(lw.norm) &&
                      hasStrongMathBefore &&
                      hasStrongMathAfter &&
                      !prevIsBracket &&
                      !nextIsBracket))
                ) {
                  nonMathProseWordCount += 1;
                }
              }
            }
          }
          const hasMathIndicator = strongMathSymCount > 0 || mathFontWordCount > 0 || anyMathFontTok;
          const isProseWithInlineMath = nonMathProseWordCount >= 1;
          if (hasMathIndicator && !isProseWithInlineMath) {
            mathOnlyPeerLineIndices.add(lineIdx);
            mathOnlyPeerBaselines.push(baselineY);
          }
        }
        for (const t of words as PdfMathToken[]) {
          if (!isClickedColMathTok(t)) continue;
          const hasMathMarker =
            STRONG_MATH_LINE_SYMBOLS.has(t.rawSym ?? '') ||
            STRONG_MATH_LINE_SYMBOLS.has(t.text) ||
            mathFontRe.test(t.fontName ?? '');
          if (!hasMathMarker) continue;
          let hasProseWordOnLine = false;
          for (const grp of clickedColLineWords.values()) {
            if (Math.abs(grp.baselineY - t.baselineY) <= 4) {
              hasProseWordOnLine = true;
              break;
            }
          }
          if (!hasProseWordOnLine) {
            mathOnlyPeerBaselines.push(t.baselineY);
          }
        }
        const isMathOnlyVisualLine = (baselineY: number): boolean =>
          mathOnlyPeerBaselines.some((my) => Math.abs(my - baselineY) <= 4);

        let colObservedMinLeft = Number.POSITIVE_INFINITY;
        let proseColObservedMinLeft = Number.POSITIVE_INFINITY;
        let colObservedMaxRight = Number.NEGATIVE_INFINITY;
        const colLineBounds = new Map<
          number,
          { minLeft: number; maxRight: number; baselineY: number }
        >();
        for (const w of proseWordsCache) {
          if (
            proseColSplitX !== null &&
            (w.left + w.width * 0.5 < proseColSplitX) !== (proseCenter < proseColSplitX)
          ) {
            continue;
          }
          if (w.left < colObservedMinLeft) {
            colObservedMinLeft = w.left;
          }
          const wRight = w.left + w.width;
          if (wRight > colObservedMaxRight) {
            colObservedMaxRight = wRight;
          }
          if (mathOnlyPeerLineIndices.has(w.lineIndex)) {
            continue;
          }
          if (w.left < proseColObservedMinLeft) {
            proseColObservedMinLeft = w.left;
          }
          const prevLineBound = colLineBounds.get(w.lineIndex);
          if (!prevLineBound) {
            colLineBounds.set(w.lineIndex, {
              minLeft: w.left,
              maxRight: wRight,
              baselineY: w.baselineY,
            });
          } else {
            if (w.left < prevLineBound.minLeft) prevLineBound.minLeft = w.left;
            if (wRight > prevLineBound.maxRight) prevLineBound.maxRight = wRight;
          }
        }
        const colInLeftTwoCol = proseColSplitX !== null && proseCenter < proseColSplitX;
        const colInRightTwoCol = proseColSplitX !== null && proseCenter >= proseColSplitX;
        const colStart = colInRightTwoCol
          ? Math.max(
              proseColSplitX!,
              Math.min(colObservedMinLeft, Math.max(proseColSplitX! + vw * 0.04, vw * 0.54)),
            )
          : colInLeftTwoCol
            ? Math.min(colObservedMinLeft, vw * 0.12)
            : 0;
        const colEnd = colInLeftTwoCol
          ? Math.min(
              proseColSplitX!,
              Math.max(colObservedMaxRight, Math.min(proseColSplitX! - vw * 0.04, vw * 0.46)),
            )
          : colInRightTwoCol
            ? Math.min(vw, Math.max(proseColSplitX!, colObservedMaxRight, vw * 0.88))
            : vw;
        const colSpan = Math.max(0, colEnd - colStart);
        const colMid = colStart + colSpan * 0.5;
        const minCenterSpan = proseColSplitX !== null ? 140 : 200;
        const leftClearanceFrac = 0.22;
        const hasAlignedFlushLeftPeer = (
          rangeMinLeft: number,
          excludeBaselineY?: number,
        ): boolean => {
          for (const entry of colLineBounds.values()) {
            if (
              excludeBaselineY !== undefined &&
              Math.abs(entry.baselineY - excludeBaselineY) <= 4
            ) {
              continue;
            }
            if (
              Number.isFinite(proseColObservedMinLeft) &&
              entry.minLeft - proseColObservedMinLeft > 45
            ) {
              continue;
            }
            if (
              proseColSplitX === null &&
              entry.minLeft - colStart > colSpan * 0.35 &&
              Math.abs((entry.minLeft + entry.maxRight) * 0.5 - colMid) <= colSpan * 0.12
            ) {
              continue;
            }
            if (entry.minLeft <= rangeMinLeft + 4 && rangeMinLeft - entry.minLeft <= 45) {
              return true;
            }
          }
          return false;
        };
        const isSpanRangeCenteredInCol = (
          rangeMinLeft: number,
          rangeMaxRight: number,
          cStart: number,
          cSpan: number,
          cMid: number,
          cObservedMinLeft: number,
          excludeBaselineY?: number,
        ): boolean =>
          cSpan >= minCenterSpan &&
          !(cObservedMinLeft < rangeMinLeft && rangeMinLeft - cObservedMinLeft <= 45) &&
          !hasAlignedFlushLeftPeer(rangeMinLeft, excludeBaselineY) &&
          rangeMinLeft - cStart > cSpan * leftClearanceFrac &&
          Math.abs((rangeMinLeft + rangeMaxRight) * 0.5 - cMid) <= cSpan * 0.18;
        const isCenteredRun = isSpanRangeCenteredInCol(
          runMinLeft,
          runMaxRight,
          colStart,
          colSpan,
          colMid,
          colObservedMinLeft,
          clickedProseWord.baselineY,
        );
        const isCenteredIsolatedRun = activeProseRun.length === 1 && isCenteredRun;
        const clickedIsMathFont =
          /cmmi|cmsy|cmex|msam|msbm|eufr|eufm|eusb|eusm|lasy|stixmath|xitsmath|cambriamath|latinmodern-math/i.test(
            clickedMathTok.fontName ?? '',
          );

        let hasAdjacentWrappedProseMatch = false;
        if (
          activeProseRun.length === 1 &&
          !isCenteredIsolatedRun &&
          !clickedRegionHasMathSym &&
          !clickedIsMathFont
        ) {
          const sameColLineMinLeft = new Map<number, number>();
          for (const w of proseWordsCache) {
            if (w.lineIndex === clickedProseWord.lineIndex) continue;
            if (
              proseColSplitX !== null &&
              (w.left + w.width * 0.5 < proseColSplitX) !== (proseCenter < proseColSplitX)
            ) {
              continue;
            }
            const prevMin = sameColLineMinLeft.get(w.lineIndex);
            if (prevMin === undefined || w.left < prevMin) {
              sameColLineMinLeft.set(w.lineIndex, w.left);
            }
          }
          hasAdjacentWrappedProseMatch = proseWordsCache.some((w) => {
            if (w.lineIndex === clickedProseWord.lineIndex) return false;
            if (
              proseColSplitX !== null &&
              (w.left + w.width * 0.5 < proseColSplitX) !== (proseCenter < proseColSplitX)
            ) {
              return false;
            }
            const lineMinLeft = sameColLineMinLeft.get(w.lineIndex);
            return (
              lineMinLeft !== undefined &&
              Math.abs(lineMinLeft - runMinLeft) <= 12 &&
              Math.abs(w.baselineY - clickedProseWord.baselineY) <= 18 &&
              isUnambiguousProseNorm(w.norm) &&
              proseSourceWordNorms.has(w.norm)
            );
          });
        }

        const sourceNextCh = (lines[matchedLine - 1] ?? '')[bestProseTok.endCol] ?? '';
        const sourceTrailingPunct = /^[.,;:!?]$/.test(sourceNextCh) ? sourceNextCh : '';
        const wordHasTrailingPunct = (w: PdfWord, punct: string): boolean => {
          if (!punct) return false;
          return unrotPageData.spans.some(
            (s) =>
              Math.abs(s.baselineY - w.baselineY) <= 6 &&
              s.left <= w.left + w.width + 8 &&
              s.left + Math.max(0, s.width) >= w.left - 1 &&
              s.str.includes(punct),
          );
        };
        const clickedHasMatchingPunct = wordHasTrailingPunct(
          clickedProseWord,
          sourceTrailingPunct,
        );

        let hasBetterProseOccurrenceOnPage = false;
        const hasFormulaSideDisplayLine = unrotVisualLines.some((vl) => {
          const onFormulaSide =
            prosePosition === 'after'
              ? vl.baselineY < clickedProseWord.baselineY - 6 &&
                clickedProseWord.baselineY - vl.baselineY <= 60
              : vl.baselineY > clickedProseWord.baselineY + 6 &&
                vl.baselineY - clickedProseWord.baselineY <= 60;
          if (!onFormulaSide) return false;
          const colSpans = vl.spans.filter((sp) => {
            if (!sp.str.trim()) return false;
            if (proseColSplitX === null) return true;
            const mid = sp.left + Math.max(0, sp.width) * 0.5;
            return (mid < proseColSplitX) === (proseCenter < proseColSplitX);
          });
          if (colSpans.length === 0) return false;
          const lineHasMath = (words as PdfMathToken[]).some(
            (t) =>
              !t.isEquationTag &&
              Math.abs(t.baselineY - vl.baselineY) <= 6 &&
              (proseColSplitX === null ||
                (t.left + t.width * 0.5 < proseColSplitX) ===
                  (proseCenter < proseColSplitX)) &&
              (STRONG_MATH_LINE_SYMBOLS.has(t.rawSym ?? '') ||
                STRONG_MATH_LINE_SYMBOLS.has(t.text) ||
                /cmmi|cmsy|cmex|msam|msbm|eufr|eufm|eusb|eusm|lasy|stixmath|xitsmath|cambriamath|latinmodern-math/i.test(
                  t.fontName ?? '',
                )),
          );
          if (lineHasMath) return true;
          const vlMinLeft = Math.min(...colSpans.map((sp) => sp.left));
          const vlMaxRight = Math.max(...colSpans.map((sp) => sp.left + Math.max(0, sp.width)));
          return isSpanRangeCenteredInCol(
            vlMinLeft,
            vlMaxRight,
            colStart,
            colSpan,
            colMid,
            colObservedMinLeft,
            vl.baselineY,
          );
        });
        const hasLineRectsForMatchedLine = Boolean(
          unrotSyncTexLineRects && unrotSyncTexLineRects.length > 0 && matchedLine === baseLine,
        );
        const wordInLineRects = (w: PdfWord): boolean => {
          if (!unrotSyncTexLineRects || unrotSyncTexLineRects.length === 0) return false;
          const wRect: SyncTexRect = {
            left: w.left,
            top: w.top,
            width: w.width,
            height: w.height,
          };
          return unrotSyncTexLineRects.some((r) => rectsOverlapWithPadding(wRect, r, 4, 4));
        };
        const clickedInLineRects = hasLineRectsForMatchedLine
          ? wordInLineRects(clickedProseWord)
          : false;

        const bestSrcLeft =
          bestProseIdx >= 0 ? collectSameRegionProseNeighbors(bestProseIdx, -1) : [];
        const bestSrcRight =
          bestProseIdx >= 0 ? collectSameRegionProseNeighbors(bestProseIdx, 1) : [];

        if (bestProseIdx >= 0) {
          for (const other of proseWordsCache) {
            if (other.lineIndex === clickedProseWord.lineIndex) continue;
            if (
              proseColSplitX !== null &&
              (other.left + other.width * 0.5 < proseColSplitX) !==
                (proseCenter < proseColSplitX)
            ) {
              continue;
            }
            const otherActive = other.splitJoinedNorm
              ? { norm: other.norm, splitJoinedNorm: other.splitJoinedNorm }
              : { norm: other.norm };
            if (scoreBaseTokenPair(bestProseTok, otherActive, false) < 70) continue;

            const {
              run: otherRun,
              leftNorms: otherLeftNorms,
              rightNorms: otherRightNorms,
            } = buildProseRunAndNeighbors(other, proseColSplitX);
            const otherContextScore =
              scoreContextAlignment(otherLeftNorms, bestSrcLeft, [35, 20, 10], false) +
              scoreContextAlignment(otherRightNorms, bestSrcRight, [35, 20, 10], false);
            const otherIndependentCount = otherRun.filter(
              (w) =>
                w !== other &&
                isUnambiguousProseNorm(w.norm) &&
                proseSourceWordNorms.has(w.norm),
            ).length;
            const otherIsExpectedSide =
              (prosePosition === 'after' && other.baselineY > clickedProseWord.baselineY + 6) ||
              (prosePosition === 'before' && other.baselineY < clickedProseWord.baselineY - 6);

            const otherRunMinLeft = Math.min(...otherRun.map((w) => w.left));
            const otherRunMaxRight = Math.max(...otherRun.map((w) => w.left + w.width));
            const otherIsCenteredRun = isSpanRangeCenteredInCol(
              otherRunMinLeft,
              otherRunMaxRight,
              colStart,
              colSpan,
              colMid,
              colObservedMinLeft,
              other.baselineY,
            );
            const otherRegionHasMathSym = (words as PdfMathToken[]).some(
              (t) =>
                !t.isEquationTag &&
                Math.abs(t.baselineY - other.baselineY) <= 6 &&
                (proseColSplitX === null ||
                  (t.left + t.width * 0.5 < proseColSplitX) ===
                    (proseCenter < proseColSplitX)) &&
                t.left + t.width >= otherRunMinLeft - 14 &&
                t.left <= otherRunMaxRight + 14 &&
                (STRONG_MATH_LINE_SYMBOLS.has(t.rawSym ?? '') ||
                  STRONG_MATH_LINE_SYMBOLS.has(t.text)),
            );
            const otherIsMathFont = (words as PdfMathToken[]).some(
              (t) =>
                !t.isEquationTag &&
                Math.abs(t.baselineY - other.baselineY) <= 6 &&
                t.left <= other.left + other.width &&
                t.left + t.width >= other.left &&
                /cmmi|cmsy|cmex|msam|msbm|eufr|eufm|eusb|eusm|lasy|stixmath|xitsmath|cambriamath|latinmodern-math/i.test(
                  t.fontName ?? '',
                ),
            );
            const otherHasMatchingPunct = wordHasTrailingPunct(other, sourceTrailingPunct);
            const clickedLooksLikeFormulaVsOther =
              (isCenteredRun && !otherIsCenteredRun) ||
              (clickedIsMathFont && !otherIsMathFont) ||
              (clickedRegionHasMathSym && !otherRegionHasMathSym) ||
              (Boolean(sourceTrailingPunct) &&
                !clickedHasMatchingPunct &&
                otherHasMatchingPunct);

            if (
              (otherIndependentCount > clickedIndependentProseWordCount &&
                otherContextScore >= bestProseContextScore) ||
              (otherContextScore >= bestProseContextScore + 20 &&
                otherIndependentCount >= clickedIndependentProseWordCount)
            ) {
              hasBetterProseOccurrenceOnPage = true;
              break;
            }
            if (
              (displayBlockHasOpaqueMacro ||
                (!clickedHasIndependentProseWord && bestProseContextScore < 20)) &&
              otherIndependentCount >= clickedIndependentProseWordCount &&
              otherContextScore >= bestProseContextScore
            ) {
              if (hasLineRectsForMatchedLine) {
                const otherInLineRects = wordInLineRects(other);
                if (otherInLineRects && (otherIsExpectedSide || !clickedInLineRects)) {
                  hasBetterProseOccurrenceOnPage = true;
                  break;
                }
                if (clickedInLineRects && !otherInLineRects) {
                  continue;
                }
              }
              if (otherIsExpectedSide) {
                if (clickedLooksLikeFormulaVsOther || !hasFormulaSideDisplayLine) {
                  hasBetterProseOccurrenceOnPage = true;
                  break;
                }
                if (Math.abs(other.baselineY - clickedProseWord.baselineY) <= 48) {
                  proseAmbiguousOccurrence = true;
                }
              }
            }
          }
        }

        const breakInfo = getProseTokenBreakInfo(bestProseTok);
        if (!hasBetterProseOccurrenceOnPage && breakInfo !== null) {
          const verdict = evaluateCompiledPageBreakVerdict(bestProseTok, breakInfo);
          if (verdict === 'ineligible') {
            hasBetterProseOccurrenceOnPage = true;
          } else if (verdict === 'unknown') {
            const P = unrotPageData.pageNum;
            const tokLine = bestProseTok.line ?? baseLine;
            const tokPages = getPagesForLine(tokLine);
            const hasStrictPageBreak = breakInfo.pageBreakCount > 0;
            const inClickedEffectiveCol = (midX: number): boolean =>
              proseColSplitX === null
                ? true
                : (midX < proseColSplitX) === (proseCenter < proseColSplitX);
            const dir: 'above' | 'below' = breakInfo.side === 'after' ? 'above' : 'below';
            const syncTexRectOnSide = (): boolean => {
              if (!hasLineRectsForMatchedLine || !unrotSyncTexLineRects) return false;
              const cMidY = clickedProseWord.top + clickedProseWord.height * 0.5;
              return unrotSyncTexLineRects.some((r) => {
                if (!inClickedEffectiveCol(r.left + r.width * 0.5)) return false;
                const rMidY = r.top + r.height * 0.5;
                return dir === 'above' ? rMidY < cMidY - 6 : rMidY > cMidY + 6;
              });
            };
            const hasDisplayCenteringCtx = (): boolean => {
              const startLineText = lines[displayBlock.startLine - 1] ?? '';
              const startInfo = displayBlockAnalysis?.byLine.get(displayBlock.startLine);
              const startFirstBody = startInfo?.segments.find((s) => s.hasBody);
              const startProse0 = startInfo?.proseRanges?.[0];
              const stopCol = startFirstBody
                ? startFirstBody.startCol
                : startProse0 &&
                    startProse0.startCol === 0 &&
                    startProse0.endCol < startLineText.length
                  ? startProse0.endCol
                  : startLineText.length;
              let active = docMeta.centeringAtDisplayStartLine;
              for (const chg of docMeta.centeringChangesOnDisplayStartLine) {
                if (chg.col < stopCol) {
                  active = chg.active;
                } else {
                  break;
                }
              }
              return active;
            };

            const hasDisplayFleqnCtx = (): boolean => {
              const startLineText = lines[displayBlock.startLine - 1] ?? '';
              const startInfo = displayBlockAnalysis?.byLine.get(displayBlock.startLine);
              const startFirstBody = startInfo?.segments.find((s) => s.hasBody);
              const startProse0 = startInfo?.proseRanges?.[0];
              const stopCol = startFirstBody
                ? startFirstBody.startCol
                : startProse0 &&
                    startProse0.startCol === 0 &&
                    startProse0.endCol < startLineText.length
                  ? startProse0.endCol
                  : startLineText.length;
              let active = docMeta.fleqnAtDisplayStartLine;
              for (const chg of docMeta.fleqnChangesOnDisplayStartLine) {
                if (chg.col < stopCol) {
                  active = chg.active;
                } else {
                  break;
                }
              }
              return active;
            };

            const hasUnexplainedDisplayVisualLines = (
              candidateDisplayVls: ReadonlyArray<(typeof unrotVisualLines)[number]>,
              side: 'after' | 'before',
              inTargetCol: (midX: number) => boolean,
              stopAtAnyCertainBreak: boolean,
            ): boolean => {
              if (candidateDisplayVls.length === 0) return false;
              const seenOtherBlocks = new Set<string>();
              const nearbyOtherDisplays: Array<{
                startLine: number;
                endLine: number;
                rows: Array<{
                  norms: Set<string>;
                  normCounts: Map<string, number>;
                  isOpaque: boolean;
                  sharedLineUncertain: boolean;
                }>;
              }> = [];
              const hasCertainOtherBreakBetweenLines = (
                aEndLine: number,
                bStartLine: number,
              ): boolean =>
                docMeta.breaks.some(
                  (brk) =>
                    brk.certain &&
                    (stopAtAnyCertainBreak || isStrictBreak(brk)) &&
                    brk.line > aEndLine &&
                    brk.endLine < bStartLine,
                );
              const collectOtherDisplayBlock = (
                ob: NonNullable<ReturnType<typeof findEnclosingDisplayMathBlock>>,
              ): void => {
                const obAnalysis = analyzeDisplayMathBlock(lines, ob.startLine, ob.endLine, {
                  envName: ob.envName,
                  declaredLengthMacros: effectiveDeclaredLengths,
                });
                let obHasBodyLineInPageSet = false;
                if (pageLineSet !== null) {
                  for (let ol = ob.startLine; ol <= ob.endLine; ol++) {
                    if (!obAnalysis.byLine.get(ol)?.isNonBody && pageLineSet.has(ol)) {
                      obHasBodyLineInPageSet = true;
                      break;
                    }
                  }
                }
                const rowAppearsOnPage = (rowLines: ReadonlyArray<number>): boolean => {
                  if (rowLines.length === 0) return true;
                  let sawKnown = false;
                  for (const l of rowLines) {
                    const lp = getPagesForLine(l);
                    if (lp !== null && lp.length > 0) {
                      sawKnown = true;
                      if (lp.includes(P)) return true;
                    }
                  }
                  if (sawKnown) return false;
                  if (pageLineSet !== null && obHasBodyLineInPageSet) {
                    return rowLines.some((l) => pageLineSet.has(l));
                  }
                  return true;
                };
                const rawRows: Array<{
                  norms: Set<string>;
                  normCounts: Map<string, number>;
                  lines: number[];
                  isOpaque: boolean;
                }> = [];
                const rows: Array<{
                  norms: Set<string>;
                  normCounts: Map<string, number>;
                  isOpaque: boolean;
                  sharedLineUncertain: boolean;
                }> = [];
                let curRowNorms = new Set<string>();
                let curRowNormCounts = new Map<string, number>();
                let curRowLines = new Set<number>();
                let curRowUnknown = false;
                let curRowOpaque = false;
                let curRowHasBody = false;
                let sawAnyBodyRow = false;
                const finalizeRow = (): void => {
                  if (!curRowHasBody && curRowNorms.size === 0 && !curRowUnknown && !curRowOpaque) {
                    curRowLines = new Set<number>();
                    return;
                  }
                  sawAnyBodyRow = true;
                  const isOpaque = curRowUnknown || curRowOpaque || curRowNorms.size === 0;
                  rawRows.push({
                    norms: curRowNorms,
                    normCounts: curRowNormCounts,
                    lines: Array.from(curRowLines),
                    isOpaque,
                  });
                  curRowNorms = new Set<string>();
                  curRowNormCounts = new Map<string, number>();
                  curRowLines = new Set<number>();
                  curRowUnknown = false;
                  curRowOpaque = false;
                  curRowHasBody = false;
                };
                const processSlice = (
                  ln: number,
                  rawSliceText: string,
                  maskSliceText: string,
                  sCol: number,
                  eCol: number,
                ): void => {
                  curRowHasBody = true;
                  curRowLines.add(ln);
                  const segToks = tokenizeLatexLine(maskSliceText, ln, {
                    includeMathSymbols: true,
                    mathMode: true,
                    initialInMath: true,
                    declaredLengthMacros: effectiveDeclaredLengths,
                    onUnknownMathMacro: () => {
                      curRowUnknown = true;
                    },
                  });
                  if (sliceMayContainOpaqueMacro(lines, ln, sCol, ln, eCol)) {
                    curRowOpaque = true;
                  }
                  for (const ot of segToks) {
                    if (ot.kind !== 'macro' && ot.norm.length > 0) {
                      curRowNorms.add(ot.norm);
                      curRowNormCounts.set(ot.norm, (curRowNormCounts.get(ot.norm) ?? 0) + 1);
                    }
                  }
                  void rawSliceText;
                };
                for (let ol = ob.startLine; ol <= ob.endLine; ol++) {
                  const olInfo = obAnalysis.byLine.get(ol);
                  if (olInfo?.isNonBody) continue;
                  const olRaw = lines[ol - 1] ?? '';
                  const olMask = olInfo?.maskedText ?? olRaw;
                  const olSegs = olInfo?.segments ?? [];
                  if (olSegs.length > 0) {
                    for (const seg of olSegs) {
                      if (seg.hasBody) {
                        processSlice(
                          ol,
                          olRaw.slice(seg.startCol, seg.endCol),
                          olMask.slice(seg.startCol, seg.endCol),
                          seg.startCol,
                          seg.endCol,
                        );
                      }
                      if (seg.endedByBreak) {
                        finalizeRow();
                      }
                    }
                  } else {
                    processSlice(ol, olRaw, olMask, 0, olRaw.length);
                    if (olInfo?.endsRow) {
                      finalizeRow();
                    }
                  }
                }
                finalizeRow();
                const rowsByLine = new Map<number, number[]>();
                for (let ri = 0; ri < rawRows.length; ri++) {
                  for (const ln of rawRows[ri].lines) {
                    let arr = rowsByLine.get(ln);
                    if (!arr) {
                      arr = [];
                      rowsByLine.set(ln, arr);
                    }
                    arr.push(ri);
                  }
                }
                const hasRenderableSliceOnLine = (
                  ol: number,
                  sCol: number,
                  eCol: number,
                ): boolean => {
                  const segs = activeLineSegments(ol, sCol, eCol, true);
                  for (const [a, b] of segs) {
                    const sl = (lines[ol - 1] ?? '').slice(a, b);
                    if (!sl.trim()) continue;
                    if (hasInlineMathSyntax(sl) || /\\\[|\$\$|\\begin\{/.test(sl)) {
                      return true;
                    }
                    if (sliceMayContainOpaqueMacro(lines, ol, a, ol, b)) {
                      return true;
                    }
                    const toks = tokenizeLatexLine(sl, ol, {
                      includeMathSymbols: true,
                      mathMode: false,
                      initialInMath: false,
                      declaredLengthMacros: effectiveDeclaredLengths,
                    });
                    if (toks.some((t) => t.kind !== 'macro' && t.norm.length > 0)) {
                      return true;
                    }
                  }
                  return false;
                };
                const lineExternalContent = new Map<
                  number,
                  { before: boolean; after: boolean }
                >();
                for (let ol = ob.startLine; ol <= ob.endLine; ol++) {
                  const olInfo = obAnalysis.byLine.get(ol);
                  if (!olInfo?.proseRanges || olInfo.proseRanges.length === 0) continue;
                  const firstBodyStart =
                    olInfo.segments.find((s) => s.hasBody)?.startCol ??
                    olInfo.segments[0]?.startCol;
                  const lastBodyEnd =
                    [...olInfo.segments].reverse().find((s) => s.hasBody)?.endCol ??
                    olInfo.segments[olInfo.segments.length - 1]?.endCol;
                  let before = false;
                  let after = false;
                  for (const pr of olInfo.proseRanges) {
                    if (!hasRenderableSliceOnLine(ol, pr.startCol, pr.endCol)) continue;
                    if (
                      pr.startCol === 0 &&
                      (firstBodyStart === undefined || pr.endCol <= firstBodyStart)
                    ) {
                      before = true;
                    } else if (lastBodyEnd === undefined || pr.startCol >= lastBodyEnd) {
                      after = true;
                    }
                  }
                  if (before || after) {
                    lineExternalContent.set(ol, { before, after });
                  }
                }
                for (let ri = 0; ri < rawRows.length; ri++) {
                  const row = rawRows[ri];
                  if (!rowAppearsOnPage(row.lines)) continue;
                  let sawExclusiveKnown = false;
                  let anyExclusiveHasP = false;
                  let anyExclusiveLacksP = false;
                  let anyLineLacksP = false;
                  let anyLineWithPIsExclusive = false;
                  let rowHasAnyKnownPage = false;
                  let rowHasSharedLineInPageSet = false;
                  let rowHasExclusiveLineInPageSet = false;
                  let rowHasLineOutsidePageSet = false;
                  for (const ol of row.lines) {
                    const isExclusive = (rowsByLine.get(ol)?.length ?? 0) === 1;
                    const lp = getPagesForLine(ol);
                    if (lp !== null && lp.length > 0) {
                      rowHasAnyKnownPage = true;
                      const hasP = lp.includes(P);
                      if (!hasP) {
                        anyLineLacksP = true;
                      } else if (isExclusive) {
                        anyLineWithPIsExclusive = true;
                      }
                      if (isExclusive) {
                        sawExclusiveKnown = true;
                        if (hasP) anyExclusiveHasP = true;
                        else anyExclusiveLacksP = true;
                      }
                    }
                    if (pageLineSet !== null && obHasBodyLineInPageSet) {
                      if (pageLineSet.has(ol)) {
                        if (isExclusive) rowHasExclusiveLineInPageSet = true;
                        else rowHasSharedLineInPageSet = true;
                      } else {
                        rowHasLineOutsidePageSet = true;
                      }
                    }
                  }
                  if (sawExclusiveKnown && !anyExclusiveHasP) {
                    continue;
                  }
                  let sharedLineUncertain =
                    anyExclusiveLacksP || (anyLineLacksP && !anyLineWithPIsExclusive);
                  let excludedByLineMapping = false;
                  for (const ol of row.lines) {
                    const lp = getPagesForLine(ol);
                    const lineRowIdxs = rowsByLine.get(ol) ?? [];
                    if (
                      lp !== null &&
                      lp.length >= 2 &&
                      lp.includes(P) &&
                      lineRowIdxs.length >= 2
                    ) {
                      const posInLine = lineRowIdxs.indexOf(ri);
                      const pagesBeforeP = lp.filter((p) => p < P).length;
                      const pagesAfterP = lp.filter((p) => p > P).length;
                      const ext = lineExternalContent.get(ol);
                      const attrPagesBeforeP = ext?.before ? 0 : pagesBeforeP;
                      const attrPagesAfterP = ext?.after ? 0 : pagesAfterP;
                      const lastRowMustBeOnP =
                        pagesBeforeP > 0 &&
                        pagesAfterP === 0 &&
                        Boolean(ext?.before) &&
                        !ext?.after &&
                        posInLine === lineRowIdxs.length - 1;
                      const firstRowMustBeOnP =
                        pagesAfterP > 0 &&
                        pagesBeforeP === 0 &&
                        Boolean(ext?.after) &&
                        !ext?.before &&
                        posInLine === 0;
                      if (
                        attrPagesBeforeP + attrPagesAfterP > 0 &&
                        attrPagesBeforeP + attrPagesAfterP < lineRowIdxs.length
                      ) {
                        if (
                          posInLine < attrPagesBeforeP ||
                          posInLine > lineRowIdxs.length - 1 - attrPagesAfterP
                        ) {
                          excludedByLineMapping = true;
                          break;
                        }
                        if (
                          !lastRowMustBeOnP &&
                          !firstRowMustBeOnP &&
                          (lineRowIdxs.length - attrPagesBeforeP - attrPagesAfterP >= 2 ||
                            (ext?.before && pagesBeforeP > 0) ||
                            (ext?.after && pagesAfterP > 0))
                        ) {
                          sharedLineUncertain = true;
                        }
                      } else if (!lastRowMustBeOnP && !firstRowMustBeOnP) {
                        sharedLineUncertain = true;
                      }
                    }
                  }
                  if (excludedByLineMapping) {
                    continue;
                  }
                  if (
                    !rowHasAnyKnownPage &&
                    pageLineSet !== null &&
                    obHasBodyLineInPageSet &&
                    rowHasSharedLineInPageSet &&
                    !rowHasExclusiveLineInPageSet &&
                    rowHasLineOutsidePageSet
                  ) {
                    sharedLineUncertain = true;
                  }
                  rows.push({
                    norms: row.norms,
                    normCounts: row.normCounts,
                    isOpaque: row.isOpaque,
                    sharedLineUncertain,
                  });
                }
                if (!sawAnyBodyRow && rows.length === 0) {
                  rows.push({
                    norms: new Set<string>(),
                    normCounts: new Map<string, number>(),
                    isOpaque: true,
                    sharedLineUncertain: false,
                  });
                }
                if (rows.length === 0) {
                  return;
                }
                nearbyOtherDisplays.push({
                  startLine: ob.startLine,
                  endLine: ob.endLine,
                  rows,
                });
              };
              const minScanLine = Math.max(1, displayBlock.startLine - 30);
              const maxScanLine = Math.min(lineCount, displayBlock.endLine + 30);
              const obAppearsOnPage = (startLn: number, endLn: number): boolean => {
                let sawKnown = false;
                for (let l = startLn; l <= endLn; l++) {
                  const lp = getPagesForLine(l);
                  if (lp !== null && lp.length > 0) {
                    sawKnown = true;
                    if (lp.includes(P)) return true;
                  }
                }
                if (sawKnown) return false;
                if (pageLineSet !== null) {
                  for (let l = startLn; l <= endLn; l++) {
                    if (pageLineSet.has(l)) return true;
                  }
                  return false;
                }
                return true;
              };
              if (side === 'after') {
                for (let ln = displayBlock.startLine - 1; ln >= minScanLine; ln--) {
                  if (hasCertainOtherBreakBetweenLines(ln, displayBlock.startLine)) {
                    break;
                  }
                  const ob = findDisplayMathBlockInList(allDisplayBlocks, ln);
                  if (
                    !ob ||
                    (ob.startLine === displayBlock.startLine &&
                      ob.endLine === displayBlock.endLine)
                  ) {
                    continue;
                  }
                  const key = `${ob.startLine}:${ob.endLine}`;
                  if (seenOtherBlocks.has(key)) {
                    ln = Math.min(ln, ob.startLine);
                    continue;
                  }
                  seenOtherBlocks.add(key);
                  ln = Math.min(ln, ob.startLine);
                  if (hasCertainOtherBreakBetweenLines(ob.endLine, displayBlock.startLine)) {
                    break;
                  }
                  if (!obAppearsOnPage(ob.startLine, ob.endLine)) {
                    continue;
                  }
                  collectOtherDisplayBlock(ob);
                }
              } else {
                for (let ln = displayBlock.endLine + 1; ln <= maxScanLine; ln++) {
                  if (hasCertainOtherBreakBetweenLines(displayBlock.endLine, ln)) {
                    break;
                  }
                  const ob = findDisplayMathBlockInList(allDisplayBlocks, ln);
                  if (
                    !ob ||
                    (ob.startLine === displayBlock.startLine &&
                      ob.endLine === displayBlock.endLine)
                  ) {
                    continue;
                  }
                  const key = `${ob.startLine}:${ob.endLine}`;
                  if (seenOtherBlocks.has(key)) {
                    ln = Math.max(ln, ob.endLine);
                    continue;
                  }
                  seenOtherBlocks.add(key);
                  ln = Math.max(ln, ob.endLine);
                  if (hasCertainOtherBreakBetweenLines(displayBlock.endLine, ob.startLine)) {
                    break;
                  }
                  if (!obAppearsOnPage(ob.startLine, ob.endLine)) {
                    continue;
                  }
                  collectOtherDisplayBlock(ob);
                }
              }
              if (opts?.pageDisplayLines) {
                for (const pdl of opts.pageDisplayLines) {
                  const onSameFormulaSide =
                    side === 'after' ? pdl < displayBlock.startLine : pdl > displayBlock.endLine;
                  if (!onSameFormulaSide) continue;
                  const pOb = findDisplayMathBlockInList(allDisplayBlocks, pdl);
                  if (!pOb) continue;
                  if (
                    pOb.startLine === displayBlock.startLine &&
                    pOb.endLine === displayBlock.endLine
                  ) {
                    continue;
                  }
                  const pKey = `${pOb.startLine}:${pOb.endLine}`;
                  if (seenOtherBlocks.has(pKey)) continue;
                  if (
                    side === 'after'
                      ? hasCertainOtherBreakBetweenLines(pOb.endLine, displayBlock.startLine)
                      : hasCertainOtherBreakBetweenLines(displayBlock.endLine, pOb.startLine)
                  ) {
                    continue;
                  }
                  seenOtherBlocks.add(pKey);
                  collectOtherDisplayBlock(pOb);
                }
              }
              nearbyOtherDisplays.sort((a, b) => a.startLine - b.startLine);
              const otherRows: Array<{
                blockIdx: number;
                norms: Set<string>;
                normCounts: Map<string, number>;
                isOpaque: boolean;
                sharedLineUncertain: boolean;
              }> = [];
              for (let bi = 0; bi < nearbyOtherDisplays.length; bi++) {
                for (const row of nearbyOtherDisplays[bi].rows) {
                  otherRows.push({
                    blockIdx: bi,
                    norms: row.norms,
                    normCounts: row.normCounts,
                    isOpaque: row.isOpaque,
                    sharedLineUncertain: row.sharedLineUncertain,
                  });
                }
              }
              const REL_OP_NORMS = new Set([
                '=',
                '<',
                '>',
                '≤',
                '≥',
                '≠',
                '≈',
                '≡',
                '∼',
                '≃',
                '≅',
                '∝',
              ]);
              const baseLineOwnedByOther = nearbyOtherDisplays.some(
                (d) => baseLine >= d.startLine && baseLine <= d.endLine,
              );
              const canClaimBySyncTex = Boolean(
                unrotSyncTexLineRects && unrotSyncTexLineRects.length > 0 && !baseLineOwnedByOther,
              );
              const vlEntries = candidateDisplayVls
                .map((vl) => {
                  const vlNorms: string[] = [];
                  const colToks: PdfMathToken[] = [];
                  for (const mt of words as PdfMathToken[]) {
                    if (
                      !mt.isEquationTag &&
                      Math.abs(mt.baselineY - vl.baselineY) <= 4 &&
                      inTargetCol(mt.left + mt.width * 0.5) &&
                      mt.norm.length > 0
                    ) {
                      vlNorms.push(mt.norm);
                      colToks.push(mt);
                    }
                  }
                  const nonTagSpans = vl.spans.filter(
                    (sp) =>
                      sp.str.trim().length > 0 &&
                      inTargetCol(sp.left + Math.max(0, sp.width) * 0.5) &&
                      !/^\(\d+(?:\.\d+)*[a-z]?\)$/i.test(sp.str.trim()),
                  );
                  const geomBoxes = nonTagSpans.length > 0 ? nonTagSpans : colToks;
                  const top =
                    geomBoxes.length > 0
                      ? Math.min(...geomBoxes.map((b) => b.top))
                      : vl.baselineY - 6;
                  const bottom =
                    geomBoxes.length > 0
                      ? Math.max(...geomBoxes.map((b) => b.top + Math.max(0, b.height)))
                      : vl.baselineY + 2;
                  const minLeft =
                    geomBoxes.length > 0 ? Math.min(...geomBoxes.map((b) => b.left)) : 0;
                  const maxRight =
                    geomBoxes.length > 0
                      ? Math.max(...geomBoxes.map((b) => b.left + Math.max(0, b.width)))
                      : 0;
                  const hasRelOp = vlNorms.some((n) => REL_OP_NORMS.has(n));
                  const ownedByDisplayBlockSyncTex = Boolean(
                    canClaimBySyncTex &&
                      (maxRight > minLeft || bottom > top) &&
                      unrotSyncTexLineRects!.some((r) =>
                        rectsOverlapWithPadding(
                          {
                            left: minLeft,
                            top,
                            width: Math.max(0, maxRight - minLeft),
                            height: Math.max(0, bottom - top),
                          },
                          r,
                          4,
                          4,
                        ),
                      ),
                  );
                  return {
                    vl,
                    norms: vlNorms,
                    top,
                    bottom,
                    minLeft,
                    maxRight,
                    hasRelOp,
                    ownedByDisplayBlockSyncTex,
                    explained: false,
                  };
                })
                .sort((a, b) => a.vl.baselineY - b.vl.baselineY);
              const usedRowIndices = new Set<number>();
              const matchedRowY = new Map<number, number>();
              const matchedRowVisualsByBlock = new Map<
                number,
                Array<{
                  anchorBaselineY: number;
                  minLeft: number;
                  maxRight: number;
                  top: number;
                  bottom: number;
                  hasRelOp: boolean;
                  ownedByDisplayBlockSyncTex: boolean;
                  remainingNormCounts: Map<string, number>;
                }>
              >();
              const canMatchSharedUncertainRow = (
                ri: number,
                vlIdx: number,
                direction: 1 | -1,
              ): boolean => {
                const rowBlockIdx = otherRows[ri].blockIdx;
                const remNonOpaqueRows: number[] = [];
                for (
                  let rj = ri + direction;
                  rj >= 0 && rj < otherRows.length && otherRows[rj].blockIdx === rowBlockIdx;
                  rj += direction
                ) {
                  if (!otherRows[rj].isOpaque) {
                    remNonOpaqueRows.push(rj);
                  }
                }
                if (remNonOpaqueRows.length === 0) return true;
                let curVi = vlIdx + direction;
                for (const rj of remNonOpaqueRows) {
                  let matched = false;
                  while (curVi >= 0 && curVi < vlEntries.length) {
                    const ve = vlEntries[curVi];
                    curVi += direction;
                    if (
                      ve.norms.length > 0 &&
                      ve.norms.every((n) => otherRows[rj].norms.has(n))
                    ) {
                      matched = true;
                      break;
                    }
                  }
                  if (!matched) return false;
                }
                return true;
              };
              const tryMatchEntryToRow = (vi: number, ri: number): void => {
                const entry = vlEntries[vi];
                const row = otherRows[ri];
                usedRowIndices.add(ri);
                matchedRowY.set(ri, entry.vl.baselineY);
                entry.explained = true;
                const remainingNormCounts = new Map(row.normCounts);
                for (const n of entry.norms) {
                  const rem = remainingNormCounts.get(n) ?? 0;
                  if (rem > 0) {
                    remainingNormCounts.set(n, rem - 1);
                  }
                }
                let list = matchedRowVisualsByBlock.get(row.blockIdx);
                if (!list) {
                  list = [];
                  matchedRowVisualsByBlock.set(row.blockIdx, list);
                }
                list.push({
                  anchorBaselineY: entry.vl.baselineY,
                  minLeft: entry.minLeft,
                  maxRight: entry.maxRight,
                  top: entry.top,
                  bottom: entry.bottom,
                  hasRelOp: entry.hasRelOp,
                  ownedByDisplayBlockSyncTex: entry.ownedByDisplayBlockSyncTex,
                  remainingNormCounts,
                });
              };
              if (side === 'after') {
                let minRowIdx = 0;
                for (let vi = 0; vi < vlEntries.length; vi++) {
                  const entry = vlEntries[vi];
                  if (entry.norms.length === 0) continue;
                  for (let ri = minRowIdx; ri < otherRows.length; ri++) {
                    const row = otherRows[ri];
                    if (
                      !usedRowIndices.has(ri) &&
                      !row.isOpaque &&
                      entry.norms.every((n) => row.norms.has(n)) &&
                      (!row.sharedLineUncertain || canMatchSharedUncertainRow(ri, vi, 1))
                    ) {
                      tryMatchEntryToRow(vi, ri);
                      minRowIdx = ri + 1;
                      break;
                    }
                  }
                }
              } else {
                let maxRowIdx = otherRows.length - 1;
                for (let vi = vlEntries.length - 1; vi >= 0; vi--) {
                  const entry = vlEntries[vi];
                  if (entry.norms.length === 0) continue;
                  for (let ri = maxRowIdx; ri >= 0; ri--) {
                    const row = otherRows[ri];
                    if (
                      !usedRowIndices.has(ri) &&
                      !row.isOpaque &&
                      entry.norms.every((n) => row.norms.has(n)) &&
                      (!row.sharedLineUncertain || canMatchSharedUncertainRow(ri, vi, -1))
                    ) {
                      tryMatchEntryToRow(vi, ri);
                      maxRowIdx = ri - 1;
                      break;
                    }
                  }
                }
              }
              for (const entry of vlEntries) {
                if (entry.explained || entry.norms.length === 0) continue;
                const needed = new Map<string, number>();
                for (const n of entry.norms) {
                  needed.set(n, (needed.get(n) ?? 0) + 1);
                }
                for (const rowList of matchedRowVisualsByBlock.values()) {
                  const matchedRow = rowList.find((mv) => {
                    if (Math.abs(mv.anchorBaselineY - entry.vl.baselineY) > 16) return false;
                    if (entry.ownedByDisplayBlockSyncTex && !mv.ownedByDisplayBlockSyncTex) {
                      return false;
                    }
                    for (const [n, cnt] of needed) {
                      if ((mv.remainingNormCounts.get(n) ?? 0) < cnt) return false;
                    }
                    const dy = Math.abs(mv.anchorBaselineY - entry.vl.baselineY);
                    const vertTouch = entry.top <= mv.bottom + 2 && mv.top <= entry.bottom + 2;
                    const horizOverlapNear =
                      entry.minLeft < mv.maxRight + 4 &&
                      entry.maxRight > mv.minLeft - 4 &&
                      entry.top <= mv.bottom + 8 &&
                      mv.top <= entry.bottom + 8;
                    const separateFullEq =
                      dy > 10 && mv.hasRelOp && entry.hasRelOp && !vertTouch;
                    return (dy <= 10 || vertTouch || horizOverlapNear) && !separateFullEq;
                  });
                  if (matchedRow) {
                    entry.explained = true;
                    for (const [n, cnt] of needed) {
                      const rem = matchedRow.remainingNormCounts.get(n) ?? 0;
                      matchedRow.remainingNormCounts.set(n, Math.max(0, rem - cnt));
                    }
                    matchedRow.top = Math.min(matchedRow.top, entry.top);
                    matchedRow.bottom = Math.max(matchedRow.bottom, entry.bottom);
                    matchedRow.minLeft = Math.min(matchedRow.minLeft, entry.minLeft);
                    matchedRow.maxRight = Math.max(matchedRow.maxRight, entry.maxRight);
                    matchedRow.hasRelOp = matchedRow.hasRelOp || entry.hasRelOp;
                    break;
                  }
                }
              }
              const canOpaqueRowConsumeEntry = (
                ri: number,
                entry: (typeof vlEntries)[number],
              ): boolean => {
                const row = otherRows[ri];
                if (usedRowIndices.has(ri) || !row.isOpaque) return false;
                for (const [rj, rY] of matchedRowY) {
                  if (rj < ri && entry.vl.baselineY < rY + 4) return false;
                  if (rj > ri && entry.vl.baselineY > rY - 4) return false;
                }
                if (!row.sharedLineUncertain) {
                  return true;
                }
                for (const [rj, rY] of matchedRowY) {
                  if (otherRows[rj].blockIdx !== row.blockIdx) continue;
                  if (side === 'after' && rj > ri && entry.vl.baselineY < rY - 4) {
                    return true;
                  }
                  if (side === 'before' && rj < ri && entry.vl.baselineY > rY + 4) {
                    return true;
                  }
                }
                for (
                  let rj = side === 'after' ? ri + 1 : ri - 1;
                  rj >= 0 && rj < otherRows.length && otherRows[rj].blockIdx === row.blockIdx;
                  rj += side === 'after' ? 1 : -1
                ) {
                  if (!otherRows[rj].isOpaque && !usedRowIndices.has(rj)) {
                    return false;
                  }
                }
                const nonOpNorms = Array.from(row.norms).filter(
                  (n) => n !== '=' && n !== '+' && n !== '-',
                );
                return (
                  nonOpNorms.length > 0 &&
                  Array.from(row.norms).every((n) => entry.norms.includes(n))
                );
              };
              if (side === 'after') {
                let minRowIdx = 0;
                for (let vi = 0; vi < vlEntries.length; vi++) {
                  const entry = vlEntries[vi];
                  if (entry.explained) continue;
                  if (entry.norms.length === 0 && nearbyOtherDisplays.length > 0) continue;
                  for (let ri = minRowIdx; ri < otherRows.length; ri++) {
                    if (canOpaqueRowConsumeEntry(ri, entry)) {
                      usedRowIndices.add(ri);
                      matchedRowY.set(ri, entry.vl.baselineY);
                      entry.explained = true;
                      minRowIdx = ri + 1;
                      break;
                    }
                  }
                }
              } else {
                let maxRowIdx = otherRows.length - 1;
                for (let vi = vlEntries.length - 1; vi >= 0; vi--) {
                  const entry = vlEntries[vi];
                  if (entry.explained) continue;
                  if (entry.norms.length === 0 && nearbyOtherDisplays.length > 0) continue;
                  for (let ri = maxRowIdx; ri >= 0; ri--) {
                    if (canOpaqueRowConsumeEntry(ri, entry)) {
                      usedRowIndices.add(ri);
                      matchedRowY.set(ri, entry.vl.baselineY);
                      entry.explained = true;
                      maxRowIdx = ri - 1;
                      break;
                    }
                  }
                }
              }
              return vlEntries.some(
                (entry) =>
                  !entry.explained &&
                  !(entry.norms.length === 0 && nearbyOtherDisplays.length > 0),
              );
            };

            if (!hasStrictPageBreak && proseColSplitX !== null) {
              const clickedInLeftCol = proseCenter < proseColSplitX;
              const inColSide = (midX: number, colSide: 'left' | 'right'): boolean =>
                colSide === 'left' ? midX < proseColSplitX : midX >= proseColSplitX;
              const hasSyncTexRectInCol = (colSide: 'left' | 'right'): boolean =>
                Boolean(
                  hasLineRectsForMatchedLine &&
                    unrotSyncTexLineRects &&
                    unrotSyncTexLineRects.some((r) =>
                      inColSide(r.left + r.width * 0.5, colSide),
                    ),
                );
              const hasTiedOppositeColProse = (colSide: 'left' | 'right'): boolean => {
                if (
                  !displayBlockHasOpaqueMacro &&
                  (clickedHasIndependentProseWord || bestProseContextScore >= 20)
                ) {
                  return false;
                }
                if (hasLineRectsForMatchedLine && clickedInLineRects && !hasSyncTexRectInCol(colSide)) {
                  return false;
                }
                return proseWordsCache!.some((w) => {
                  if (!inColSide(w.left + w.width * 0.5, colSide)) return false;
                  if (hasLineRectsForMatchedLine && !wordInLineRects(w)) return false;
                  const act = w.splitJoinedNorm
                    ? { norm: w.norm, splitJoinedNorm: w.splitJoinedNorm }
                    : { norm: w.norm };
                  if (scoreBaseTokenPair(bestProseTok!, act, false) < 70) return false;
                  const {
                    run: wRun,
                    leftNorms: wLeftNorms,
                    rightNorms: wRightNorms,
                  } = buildProseRunAndNeighbors(w, proseColSplitX);
                  const wContextScore =
                    scoreContextAlignment(wLeftNorms, bestSrcLeft, [35, 20, 10], false) +
                    scoreContextAlignment(wRightNorms, bestSrcRight, [35, 20, 10], false);
                  const wIndependentCount = wRun.filter(
                    (rw) =>
                      rw !== w &&
                      isUnambiguousProseNorm(rw.norm) &&
                      proseSourceWordNorms.has(rw.norm),
                  ).length;
                  return (
                    wContextScore >= bestProseContextScore &&
                    wIndependentCount >= clickedIndependentProseWordCount &&
                    (hasLineRectsForMatchedLine ||
                      wContextScore >= 20 ||
                      wIndependentCount > 0 ||
                      (!clickedHasIndependentProseWord && bestProseContextScore < 20))
                  );
                });
              };

              const effBounds = getEffectiveDisplayPageBounds();
              const clickedCol: 0 | 1 = clickedInLeftCol ? 0 : 1;
              const clickedNormInDisplayBlock =
                displayBlockHasOpaqueMacro ||
                Array.from(tokensByLine.entries()).some(
                  ([ln, toks]) =>
                    ln >= displayBlock.startLine &&
                    ln <= displayBlock.endLine &&
                    toks.some(
                      (t) =>
                        t.kind !== 'macro' &&
                        scoreBaseTokenPair(t, activeClickedProse, false) >= 70,
                    ),
                );
              const proseRiskOfFormulaHijack =
                displayBlockHasOpaqueMacro ||
                (clickedNormInDisplayBlock &&
                  !clickedHasIndependentProseWord &&
                  bestProseContextScore < 20);
              const clickedLineHasEquationTag =
                (words as PdfMathToken[]).some(
                  (t) =>
                    t.isEquationTag &&
                    Math.abs(t.baselineY - clickedProseWord.baselineY) <= 6 &&
                    inClickedEffectiveCol(t.left + t.width * 0.5),
                ) ||
                unrotPageData.spans.some((s) => {
                  const trimmed = s.str.trim();
                  if (!/^\(\d+(?:\.\d+)*[a-z]?\)$/i.test(trimmed)) return false;
                  if (Math.abs(s.baselineY - clickedProseWord.baselineY) > 6) return false;
                  const sLeft = s.left;
                  const sRight = s.left + Math.max(0, s.width);
                  if (!inClickedEffectiveCol((sLeft + sRight) * 0.5)) return false;
                  return (
                    (sLeft >= runMaxRight + 24 && sRight >= colEnd - colSpan * 0.25) ||
                    (sRight <= runMinLeft - 24 && sLeft <= colStart + colSpan * 0.25)
                  );
                });
              const effectiveIsFleqn = Boolean(
                hasDisplayFleqnCtx() ||
                  displayBlock.envName === 'flalign' ||
                  displayBlock.envName === 'flalign*',
              );
              const runWidth = Math.max(0, runMaxRight - runMinLeft);
              const expectedCenteredLeft = colMid - runWidth * 0.5;
              const flushLeftRulesOutCenteredDisplay =
                !effectiveIsFleqn &&
                colSpan >= minCenterSpan &&
                !isCenteredRun &&
                runMinLeft - colStart <= Math.min(24, colSpan * 0.14) &&
                expectedCenteredLeft - runMinLeft > Math.max(18, colSpan * 0.12);
              const clickedPageSupportsOpaqueWrappedProse =
                displayBlockHasOpaqueMacro &&
                !isCenteredRun &&
                !clickedLineHasEquationTag &&
                !clickedIsMathFont &&
                !clickedRegionHasMathSym &&
                (clickedHasIndependentProseWord || bestProseContextScore >= 20) &&
                (!hasLineRectsForMatchedLine || clickedInLineRects);
              const canPreserveOpaqueNaturalWrap = (side: 'after' | 'before'): boolean => {
                if (
                  !clickedPageSupportsOpaqueWrappedProse ||
                  tokPages === null ||
                  tokPages.length === 0 ||
                  !tokPages.includes(P)
                ) {
                  return false;
                }
                if (side === 'after') {
                  const tokMax = tokPages[tokPages.length - 1];
                  if (tokMax < P + 1) return false;
                  for (let pg = P; pg <= tokMax; pg++) {
                    if (!tokPages.includes(pg)) return false;
                  }
                } else {
                  const tokMin = tokPages[0];
                  if (tokMin > P - 1) return false;
                  for (let pg = tokMin; pg <= P; pg++) {
                    if (!tokPages.includes(pg)) return false;
                  }
                }
                const tokLineRaw = lines[tokLine - 1] ?? '';
                const tokLineRanges = displayBlockAnalysis?.byLine.get(tokLine)?.proseRanges;
                const tokRange =
                  tokLineRanges && tokLineRanges.length > 0
                    ? tokLineRanges.find(
                        (r) =>
                          bestProseTok!.startCol >= r.startCol && bestProseTok!.startCol < r.endCol,
                      )
                    : undefined;
                let segStartCol = tokRange ? tokRange.startCol : 0;
                let segEndCol = tokRange ? tokRange.endCol : tokLineRaw.length;
                for (const brk of docMeta.breaks) {
                  if (brk.endLine === tokLine && brk.endCol <= bestProseTok!.startCol) {
                    segStartCol = Math.max(segStartCol, brk.endCol);
                  }
                  if (brk.line === tokLine && brk.col >= bestProseTok!.endCol) {
                    segEndCol = Math.min(segEndCol, brk.col);
                  }
                }
                const sideStartCol = side === 'after' ? bestProseTok!.endCol : segStartCol;
                const sideEndCol = side === 'after' ? segEndCol : bestProseTok!.startCol;
                if (sideEndCol <= sideStartCol) return false;
                const activeSegs = activeLineSegments(tokLine, sideStartCol, sideEndCol, false);
                if (activeSegs.length === 0) return false;

                const clickedSideCols = [...colLineBounds.entries()].sort(
                  (a, b) => a[1].baselineY - b[1].baselineY,
                );
                const clickedBandIdx = clickedSideCols.findIndex(
                  ([lineIdx]) => lineIdx === clickedProseWord.lineIndex,
                );

                const hasOppositeColDisplayEvidence = (wrapSide: 'after' | 'before'): boolean => {
                  const oppositeCol: 'left' | 'right' = wrapSide === 'after' ? 'left' : 'right';
                  const inOppCol = (midX: number): boolean => inColSide(midX, oppositeCol);
                  if (
                    unrotSyncTexLineRects &&
                    unrotSyncTexLineRects.length > 0 &&
                    matchedLine !== baseLine &&
                    unrotSyncTexLineRects.some((r) => inOppCol(r.left + r.width * 0.5))
                  ) {
                    let baseHasNonBreakProse = false;
                    if (wrapSide === 'after' && baseLine === displayBlock.startLine) {
                      const startInfo = displayBlockAnalysis?.byLine.get(displayBlock.startLine);
                      const firstBodyStart = startInfo?.segments.find((s) => s.hasBody)?.startCol;
                      for (const pr of startInfo?.proseRanges ?? []) {
                        if (
                          pr.startCol === 0 &&
                          (firstBodyStart === undefined || pr.endCol <= firstBodyStart) &&
                          sliceHasVisibleContent(
                            displayBlock.startLine,
                            pr.startCol,
                            displayBlock.startLine,
                            pr.endCol,
                            true,
                          )
                        ) {
                          baseHasNonBreakProse = true;
                          break;
                        }
                      }
                    } else if (wrapSide === 'before' && baseLine === displayBlock.endLine) {
                      const endInfo = displayBlockAnalysis?.byLine.get(displayBlock.endLine);
                      const lastBodySegs = endInfo?.segments.filter((s) => s.hasBody);
                      const lastBodyEnd =
                        lastBodySegs && lastBodySegs.length > 0
                          ? lastBodySegs[lastBodySegs.length - 1].endCol
                          : undefined;
                      for (const pr of endInfo?.proseRanges ?? []) {
                        if (
                          (lastBodyEnd !== undefined && pr.endCol > lastBodyEnd) ||
                          ((pr.startCol > 0 || displayBlock.startLine < displayBlock.endLine) &&
                            lastBodyEnd === undefined)
                        ) {
                          const sCol =
                            lastBodyEnd !== undefined
                              ? Math.max(pr.startCol, lastBodyEnd)
                              : pr.startCol;
                          if (
                            sliceHasVisibleContent(
                              displayBlock.endLine,
                              sCol,
                              displayBlock.endLine,
                              pr.endCol,
                              true,
                            )
                          ) {
                            baseHasNonBreakProse = true;
                            break;
                          }
                        }
                      }
                    }
                    if (!baseHasNonBreakProse) {
                      return true;
                    }
                  }
                  const oppIsLeftTwoCol = oppositeCol === 'left';
                  let oppObservedMinLeft = Number.POSITIVE_INFINITY;
                  let oppProseMinLeft = Number.POSITIVE_INFINITY;
                  let oppObservedMaxRight = Number.NEGATIVE_INFINITY;
                  const oppLineEntries: Array<{
                    vl: (typeof unrotVisualLines)[number];
                    minLeft: number;
                    maxRight: number;
                    hasTag: boolean;
                    isMathOnly: boolean;
                    oppWords: PdfWord[];
                  }> = [];
                  for (const vl of unrotVisualLines) {
                    const colSpans = vl.spans.filter(
                      (sp) => sp.str.trim().length > 0 && inOppCol(sp.left + Math.max(0, sp.width) * 0.5),
                    );
                    if (colSpans.length === 0) continue;
                    const oppWords = proseWordsCache!
                      .filter(
                        (w) =>
                          Math.abs(w.baselineY - vl.baselineY) <= 4 &&
                          inOppCol(w.left + w.width * 0.5),
                      )
                      .sort((a, b) => a.left - b.left);
                    const oppMathToks = (words as PdfMathToken[])
                      .filter(
                        (t) =>
                          !t.isEquationTag &&
                          Math.abs(t.baselineY - vl.baselineY) <= 4 &&
                          inOppCol(t.left + t.width * 0.5),
                      )
                      .sort((a, b) => a.left - b.left);
                    const minLeft = Math.min(...colSpans.map((sp) => sp.left));
                    const maxRight = Math.max(...colSpans.map((sp) => sp.left + Math.max(0, sp.width)));
                    if (minLeft < oppObservedMinLeft) oppObservedMinLeft = minLeft;
                    if (maxRight > oppObservedMaxRight) oppObservedMaxRight = maxRight;
                    let strongMathSymCount = 0;
                    let anyMathFontTok = false;
                    for (const t of oppMathToks) {
                      if (isStrongMathTok(t)) strongMathSymCount += 1;
                      if (mathFontRe.test(t.fontName ?? '')) anyMathFontTok = true;
                    }
                    let nonMathProseWordCount = 0;
                    let mathFontWordCount = 0;
                    for (const ow of oppWords) {
                      const overlappingToks = oppMathToks.filter(
                        (t) => t.left < ow.left + ow.width - 0.5 && t.left + t.width > ow.left + 0.5,
                      );
                      if (overlappingToks.some((t) => mathFontRe.test(t.fontName ?? ''))) {
                        mathFontWordCount += 1;
                        continue;
                      }
                      let prevT: PdfMathToken | undefined;
                      let nextT: PdfMathToken | undefined;
                      for (let ti = 0; ti < oppMathToks.length; ti++) {
                        const st = oppMathToks[ti];
                        if (st.left + st.width <= ow.left + 0.5) prevT = st;
                        else if (st.left >= ow.left + ow.width - 0.5) {
                          nextT = st;
                          break;
                        }
                      }
                      const adjStrong = Boolean(
                        (prevT && isStrongMathTok(prevT)) || (nextT && isStrongMathTok(nextT)),
                      );
                      const prevIsNum = Boolean(prevT && /^\d+(?:[.,]\d+)?$/.test(prevT.norm));
                      const isUnit =
                        prevIsNum &&
                        prevT &&
                        !hasPunctBetweenTokAndWord(prevT, ow, vl.baselineY) &&
                        (isUppercaseUnitToken(ow.text) ||
                          LOWERCASE_UNIT_NORMS.has(ow.norm) ||
                          hasCompoundUnitSuffix(ow, vl.baselineY));
                      if (!adjStrong && !isUnit && isPeerProseWord(ow.norm)) {
                        nonMathProseWordCount += 1;
                      }
                    }
                    const oppHasTaggedTok = (words as PdfMathToken[]).some(
                      (t) =>
                        t.isEquationTag &&
                        Math.abs(t.baselineY - vl.baselineY) <= 4 &&
                        inOppCol(t.left + t.width * 0.5),
                    );
                    const isMathOnly =
                      (strongMathSymCount > 0 || mathFontWordCount > 0 || anyMathFontTok) &&
                      nonMathProseWordCount === 0;
                    if (!isMathOnly && !oppHasTaggedTok && minLeft < oppProseMinLeft) {
                      oppProseMinLeft = minLeft;
                    }
                    oppLineEntries.push({
                      vl,
                      minLeft,
                      maxRight,
                      hasTag: oppHasTaggedTok,
                      isMathOnly,
                      oppWords,
                    });
                  }
                  if (oppLineEntries.length === 0) return false;
                  const oppColStart = !oppIsLeftTwoCol
                    ? Math.max(
                        proseColSplitX!,
                        Math.min(oppObservedMinLeft, Math.max(proseColSplitX! + vw * 0.04, vw * 0.54)),
                      )
                    : Math.min(oppObservedMinLeft, vw * 0.12);
                  const oppColEnd = oppIsLeftTwoCol
                    ? Math.min(
                        proseColSplitX!,
                        Math.max(oppObservedMaxRight, Math.min(proseColSplitX! - vw * 0.04, vw * 0.46)),
                      )
                    : Math.min(vw, Math.max(proseColSplitX!, oppObservedMaxRight, vw * 0.88));
                  const oppColSpan = Math.max(0, oppColEnd - oppColStart);
                  const oppColMid = oppColStart + oppColSpan * 0.5;
                  const oppProseBounds: Array<{ minLeft: number; maxRight: number; baselineY: number }> =
                    [];
                  for (const entry of oppLineEntries) {
                    if (!entry.hasTag) {
                      const nonTagSpans = entry.vl.spans.filter((sp) => {
                        if (!sp.str.trim()) return false;
                        if (!inOppCol(sp.left + Math.max(0, sp.width) * 0.5)) return false;
                        return !/^\(\d+(?:\.\d+)*[a-z]?\)$/i.test(sp.str.trim());
                      });
                      const contentLeft =
                        nonTagSpans.length > 0
                          ? Math.min(...nonTagSpans.map((sp) => sp.left))
                          : entry.minLeft;
                      const contentRight =
                        nonTagSpans.length > 0
                          ? Math.max(...nonTagSpans.map((sp) => sp.left + Math.max(0, sp.width)))
                          : entry.maxRight;
                      entry.hasTag = entry.vl.spans.some((s) => {
                        const trimmed = s.str.trim();
                        if (!/^\(\d+(?:\.\d+)*[a-z]?\)$/i.test(trimmed)) return false;
                        const sLeft = s.left;
                        const sRight = s.left + Math.max(0, s.width);
                        if (!inOppCol((sLeft + sRight) * 0.5)) return false;
                        return (
                          (sLeft >= contentRight + 24 && sRight >= oppColEnd - oppColSpan * 0.25) ||
                          (sRight <= contentLeft - 24 && sLeft <= oppColStart + oppColSpan * 0.25)
                        );
                      });
                    }
                    if (!entry.isMathOnly && !entry.hasTag) {
                      oppProseBounds.push({
                        minLeft: entry.minLeft,
                        maxRight: entry.maxRight,
                        baselineY: entry.vl.baselineY,
                      });
                    }
                  }
                  const hasOppFlushLeftPeer = (rangeMinLeft: number, excludeY: number): boolean => {
                    for (const pb of oppProseBounds) {
                      if (Math.abs(pb.baselineY - excludeY) <= 4) continue;
                      if (Number.isFinite(oppProseMinLeft) && pb.minLeft - oppProseMinLeft > 45) {
                        continue;
                      }
                      if (pb.minLeft <= rangeMinLeft + 4 && rangeMinLeft - pb.minLeft <= 45) {
                        return true;
                      }
                    }
                    return false;
                  };
                  const oppDisplayMarked = oppLineEntries.map((entry) => {
                    const isCenteredOpp =
                      !effectiveIsFleqn &&
                      !hasDisplayCenteringCtx() &&
                      !entry.isMathOnly &&
                      !entry.hasTag &&
                      oppColSpan >= minCenterSpan &&
                      !(oppObservedMinLeft < entry.minLeft && entry.minLeft - oppObservedMinLeft <= 45) &&
                      !hasOppFlushLeftPeer(entry.minLeft, entry.vl.baselineY) &&
                      entry.minLeft - oppColStart > oppColSpan * leftClearanceFrac &&
                      Math.abs((entry.minLeft + entry.maxRight) * 0.5 - oppColMid) <= oppColSpan * 0.18;
                    const isDisplayLike = entry.hasTag || entry.isMathOnly || isCenteredOpp;
                    const isProseLike =
                      !isDisplayLike && entry.oppWords.some((w) => isPeerProseWord(w.norm));
                    return { ...entry, isDisplayLike, isProseLike };
                  });
                  const betweenNorms = new Set<string>();
                  let betweenHasOpaque = false;
                  const addBetweenSlice = (ln: number, sCol: number, eCol: number): void => {
                    if (eCol <= sCol) return;
                    const segs = activeLineSegments(ln, sCol, eCol, false);
                    for (const [a, b] of segs) {
                      if (sliceMayContainOpaqueMacro(lines, ln, a, ln, b)) {
                        betweenHasOpaque = true;
                      }
                      const segToks = tokenizeLatexLine((lines[ln - 1] ?? '').slice(a, b), ln, {
                        includeMathSymbols: true,
                        mathMode: false,
                        initialInMath: false,
                        declaredLengthMacros: effectiveDeclaredLengths,
                      });
                      for (const st of segToks) {
                        if (st.kind !== 'macro' && st.norm.length > 0) {
                          betweenNorms.add(st.norm);
                        }
                      }
                    }
                  };
                  if (wrapSide === 'after') {
                    const endLineInfo = displayBlockAnalysis?.byLine.get(displayBlock.endLine);
                    const endBodySegs = endLineInfo?.segments.filter((s) => s.hasBody);
                    const lastBodyEnd =
                      endBodySegs && endBodySegs.length > 0
                        ? endBodySegs[endBodySegs.length - 1].endCol
                        : undefined;
                    let bFromLine = displayBlock.endLine + 1;
                    let bFromCol = 0;
                    if (endLineInfo?.proseRanges && endLineInfo.proseRanges.length > 0) {
                      let minTrail = Number.POSITIVE_INFINITY;
                      for (const pr of endLineInfo.proseRanges) {
                        if (lastBodyEnd !== undefined) {
                          if (pr.endCol > lastBodyEnd) {
                            minTrail = Math.min(minTrail, Math.max(pr.startCol, lastBodyEnd));
                          }
                        } else if (pr.startCol > 0 || displayBlock.startLine < displayBlock.endLine) {
                          minTrail = Math.min(minTrail, pr.startCol);
                        }
                      }
                      if (Number.isFinite(minTrail)) {
                        bFromLine = displayBlock.endLine;
                        bFromCol = minTrail;
                      }
                    }
                    const bToLine = breakInfo.nearestBreak.line;
                    const bToCol = breakInfo.nearestBreak.col;
                    for (let ln = bFromLine; ln <= bToLine; ln++) {
                      const raw = lines[ln - 1] ?? '';
                      const sCol = ln === bFromLine ? Math.max(0, bFromCol) : 0;
                      const eCol = ln === bToLine ? Math.min(raw.length, bToCol) : raw.length;
                      addBetweenSlice(ln, sCol, eCol);
                    }
                  } else {
                    const bFromLine = breakInfo.nearestBreak.endLine;
                    const bFromCol = breakInfo.nearestBreak.endCol;
                    const startLineInfo = displayBlockAnalysis?.byLine.get(displayBlock.startLine);
                    const startBodySegs = startLineInfo?.segments.filter((s) => s.hasBody);
                    const firstBodyStart =
                      startBodySegs && startBodySegs.length > 0
                        ? startBodySegs[0].startCol
                        : undefined;
                    const startRawLen = (lines[displayBlock.startLine - 1] ?? '').length;
                    let bToLine = displayBlock.startLine - 1;
                    let bToCol = bToLine >= 1 ? (lines[bToLine - 1] ?? '').length : 0;
                    if (startLineInfo?.proseRanges && startLineInfo.proseRanges.length > 0) {
                      let maxLead = -1;
                      for (const pr of startLineInfo.proseRanges) {
                        if (firstBodyStart !== undefined) {
                          if (pr.startCol < firstBodyStart) {
                            maxLead = Math.max(maxLead, Math.min(pr.endCol, firstBodyStart));
                          }
                        } else if (pr.endCol < startRawLen || displayBlock.startLine < displayBlock.endLine) {
                          maxLead = Math.max(maxLead, pr.endCol);
                        }
                      }
                      if (maxLead >= 0) {
                        bToLine = displayBlock.startLine;
                        bToCol = maxLead;
                      }
                    }
                    for (let ln = bFromLine; ln <= bToLine; ln++) {
                      const raw = lines[ln - 1] ?? '';
                      const sCol = ln === bFromLine ? Math.max(0, bFromCol) : 0;
                      const eCol = ln === bToLine ? Math.min(raw.length, bToCol) : raw.length;
                      addBetweenSlice(ln, sCol, eCol);
                    }
                  }
                  const validOppDisplayVls: Array<(typeof unrotVisualLines)[number]> = [];
                  for (const item of oppDisplayMarked) {
                    if (!item.isDisplayLike) continue;
                    let invalidBoundary = false;
                    if (!betweenHasOpaque) {
                      for (const other of oppDisplayMarked) {
                        if (!other.isProseLike) continue;
                        const onBreakSide =
                          wrapSide === 'after'
                            ? other.vl.baselineY > item.vl.baselineY + 4
                            : other.vl.baselineY < item.vl.baselineY - 4;
                        if (!onBreakSide) continue;
                        if (
                          betweenNorms.size === 0 ||
                          !other.oppWords.some((w) => betweenNorms.has(w.norm))
                        ) {
                          invalidBoundary = true;
                          break;
                        }
                      }
                    }
                    if (!invalidBoundary) {
                      validOppDisplayVls.push(item.vl);
                    }
                  }
                  if (hasUnexplainedDisplayVisualLines(validOppDisplayVls, wrapSide, inOppCol, true)) {
                    return true;
                  }
                  if (!displayBlockHasOpaqueMacro || oppDisplayMarked.length === 0) {
                    return false;
                  }
                  const oppSorted = [...oppDisplayMarked].sort(
                    (a, b) => a.vl.baselineY - b.vl.baselineY,
                  );
                  const nonBreakSideProseNorms = new Set<string>();
                  let nonBreakSideHasOpaque = false;
                  let edgeLineHasNonBreakProse = false;
                  const addNonBreakSlice = (
                    ln: number,
                    sCol: number,
                    eCol: number,
                    fromEdgeLine = false,
                  ): void => {
                    const rawLn = lines[ln - 1] ?? '';
                    const clampedEnd = Math.min(eCol, findUnescapedCommentStart(rawLn));
                    if (clampedEnd <= sCol) return;
                    for (const [a, b] of activeLineSegments(ln, sCol, clampedEnd, false)) {
                      if (b <= a) continue;
                      if (sliceMayContainOpaqueMacro(lines, ln, a, ln, b)) {
                        nonBreakSideHasOpaque = true;
                        if (fromEdgeLine) edgeLineHasNonBreakProse = true;
                      }
                      const segToks = tokenizeLatexLine(rawLn.slice(a, b), ln, {
                        includeMathSymbols: true,
                        mathMode: false,
                        initialInMath: false,
                        declaredLengthMacros: effectiveDeclaredLengths,
                      });
                      for (const st of segToks) {
                        if (st.kind !== 'macro' && st.norm.length > 0) {
                          if (fromEdgeLine) edgeLineHasNonBreakProse = true;
                          if (isPeerProseWord(st.norm)) {
                            nonBreakSideProseNorms.add(st.norm);
                          }
                        }
                      }
                    }
                  };
                  if (wrapSide === 'after') {
                    const startInfo = displayBlockAnalysis?.byLine.get(displayBlock.startLine);
                    const firstBodyStart = startInfo?.segments.find((s) => s.hasBody)?.startCol;
                    for (const pr of startInfo?.proseRanges ?? []) {
                      if (
                        pr.startCol === 0 &&
                        (firstBodyStart === undefined || pr.endCol <= firstBodyStart)
                      ) {
                        addNonBreakSlice(displayBlock.startLine, pr.startCol, pr.endCol, true);
                      }
                    }
                    const minScan = Math.max(1, displayBlock.startLine - 30);
                    for (let ln = displayBlock.startLine - 1; ln >= minScan; ln--) {
                      if (
                        docMeta.breaks.some(
                          (b) => b.certain && b.line > ln && b.endLine < displayBlock.startLine,
                        )
                      ) {
                        break;
                      }
                      const raw = lines[ln - 1] ?? '';
                      const rawCode = raw.slice(0, findUnescapedCommentStart(raw));
                      const beginDocIdx = rawCode.indexOf('\\begin{document}');
                      if (beginDocIdx !== -1) {
                        addNonBreakSlice(
                          ln,
                          beginDocIdx + '\\begin{document}'.length,
                          raw.length,
                        );
                        break;
                      }
                      const ob = findDisplayMathBlockInList(allDisplayBlocks, ln);
                      if (
                        ob &&
                        !(
                          ob.startLine === displayBlock.startLine &&
                          ob.endLine === displayBlock.endLine
                        )
                      ) {
                        if (ln > ob.startLine && ln < ob.endLine) continue;
                        const obAnalysis = analyzeDisplayMathBlock(lines, ob.startLine, ob.endLine, {
                          envName: ob.envName,
                          declaredLengthMacros: effectiveDeclaredLengths,
                        });
                        for (const pr of obAnalysis.byLine.get(ln)?.proseRanges ?? []) {
                          addNonBreakSlice(ln, pr.startCol, pr.endCol);
                        }
                        continue;
                      }
                      addNonBreakSlice(ln, 0, raw.length);
                    }
                  } else {
                    const endInfo = displayBlockAnalysis?.byLine.get(displayBlock.endLine);
                    const lastBodySegs = endInfo?.segments.filter((s) => s.hasBody);
                    const lastBodyEnd =
                      lastBodySegs && lastBodySegs.length > 0
                        ? lastBodySegs[lastBodySegs.length - 1].endCol
                        : undefined;
                    for (const pr of endInfo?.proseRanges ?? []) {
                      if (
                        (lastBodyEnd !== undefined && pr.endCol > lastBodyEnd) ||
                        ((pr.startCol > 0 || displayBlock.startLine < displayBlock.endLine) &&
                          lastBodyEnd === undefined)
                      ) {
                        const sCol =
                          lastBodyEnd !== undefined
                            ? Math.max(pr.startCol, lastBodyEnd)
                            : pr.startCol;
                        addNonBreakSlice(displayBlock.endLine, sCol, pr.endCol, true);
                      }
                    }
                    const maxScan = Math.min(lineCount, displayBlock.endLine + 30);
                    for (let ln = displayBlock.endLine + 1; ln <= maxScan; ln++) {
                      if (
                        docMeta.breaks.some(
                          (b) => b.certain && b.line > displayBlock.endLine && b.endLine < ln,
                        )
                      ) {
                        break;
                      }
                      const raw = lines[ln - 1] ?? '';
                      const rawCode = raw.slice(0, findUnescapedCommentStart(raw));
                      const endDocIdx = rawCode.indexOf('\\end{document}');
                      if (endDocIdx !== -1) {
                        addNonBreakSlice(ln, 0, endDocIdx);
                        break;
                      }
                      const ob = findDisplayMathBlockInList(allDisplayBlocks, ln);
                      if (
                        ob &&
                        !(
                          ob.startLine === displayBlock.startLine &&
                          ob.endLine === displayBlock.endLine
                        )
                      ) {
                        if (ln > ob.startLine && ln < ob.endLine) continue;
                        const obAnalysis = analyzeDisplayMathBlock(lines, ob.startLine, ob.endLine, {
                          envName: ob.envName,
                          declaredLengthMacros: effectiveDeclaredLengths,
                        });
                        for (const pr of obAnalysis.byLine.get(ln)?.proseRanges ?? []) {
                          addNonBreakSlice(ln, pr.startCol, pr.endCol);
                        }
                        continue;
                      }
                      addNonBreakSlice(ln, 0, raw.length);
                    }
                  }
                  const isExplainedByProseNorms = (
                    entry: (typeof oppSorted)[number],
                    normSet: ReadonlySet<string>,
                  ): boolean => {
                    if (normSet.size === 0) return false;
                    const peerWords = entry.oppWords.filter((w) => isPeerProseWord(w.norm));
                    if (peerWords.length === 0) return false;
                    const hits = peerWords.filter((w) => normSet.has(w.norm)).length;
                    return hits >= Math.ceil(peerWords.length * 0.6);
                  };
                  const step = wrapSide === 'after' ? -1 : 1;
                  let idx = wrapSide === 'after' ? oppSorted.length - 1 : 0;
                  while (
                    idx >= 0 &&
                    idx < oppSorted.length &&
                    isExplainedByProseNorms(oppSorted[idx], betweenNorms)
                  ) {
                    idx += step;
                  }
                  if (idx < 0 || idx >= oppSorted.length) {
                    return false;
                  }
                  const cand = oppSorted[idx];
                  if (
                    cand.isDisplayLike ||
                    !cand.isProseLike ||
                    isExplainedByProseNorms(cand, nonBreakSideProseNorms)
                  ) {
                    return false;
                  }
                  const clusterEntries = [cand];
                  idx += step;
                  while (
                    idx >= 0 &&
                    idx < oppSorted.length &&
                    !oppSorted[idx].isDisplayLike &&
                    !isExplainedByProseNorms(oppSorted[idx], nonBreakSideProseNorms) &&
                    !isExplainedByProseNorms(oppSorted[idx], betweenNorms) &&
                    Math.abs(
                      oppSorted[idx].vl.baselineY -
                        clusterEntries[clusterEntries.length - 1].vl.baselineY,
                    ) <= 22 &&
                    Math.abs(
                      oppSorted[idx].minLeft -
                        clusterEntries[clusterEntries.length - 1].minLeft,
                    ) < 10
                  ) {
                    clusterEntries.push(oppSorted[idx]);
                    idx += step;
                  }
                  const anchorIdx = idx >= 0 && idx < oppSorted.length ? idx : undefined;
                  if (
                    !hasUnexplainedDisplayVisualLines(
                      clusterEntries.map((e) => e.vl),
                      wrapSide,
                      inOppCol,
                      true,
                    )
                  ) {
                    return false;
                  }
                  if (
                    opts?.pageDisplayLines &&
                    opts.pageDisplayLines.length > 0 &&
                    !edgeLineHasNonBreakProse &&
                    (wrapSide === 'after'
                      ? opts.pageDisplayLines.every((ln) => ln >= displayBlock.startLine)
                      : opts.pageDisplayLines.every((ln) => ln <= displayBlock.endLine))
                  ) {
                    return true;
                  }
                  if (!nonBreakSideHasOpaque && nonBreakSideProseNorms.size > 0 && anchorIdx !== undefined) {
                    for (let k = anchorIdx; k >= 0 && k < oppSorted.length; k += step) {
                      if (isExplainedByProseNorms(oppSorted[k], nonBreakSideProseNorms)) {
                        return true;
                      }
                    }
                  }
                  if (!nonBreakSideHasOpaque && anchorIdx !== undefined) {
                    const anchorEntry = oppSorted[anchorIdx];
                    const nearEntry = clusterEntries[clusterEntries.length - 1];
                    const gapFromAnchor = Math.abs(
                      nearEntry.vl.baselineY - anchorEntry.vl.baselineY,
                    );
                    if (
                      gapFromAnchor > 22 ||
                      (gapFromAnchor >= 14 &&
                        anchorEntry.minLeft - oppObservedMinLeft <= 4 &&
                        clusterEntries.every(
                          (e) =>
                            e.minLeft - oppObservedMinLeft >= 10 &&
                            e.minLeft - oppObservedMinLeft <= 45,
                        ))
                    ) {
                      return true;
                    }
                  }
                  return false;
                };

                if (!flushLeftRulesOutCenteredDisplay && !hasOppositeColDisplayEvidence(side)) {
                  return false;
                }

                if (
                  activeSegs.some(([a, b]) => sliceMayContainOpaqueMacro(lines, tokLine, a, tokLine, b))
                ) {
                  return true;
                }
                const segTokensOnSide = proseEvalTokens.filter(
                  (t) =>
                    t.kind !== 'macro' &&
                    t.norm.length > 0 &&
                    (t.line ?? baseLine) === tokLine &&
                    activeSegs.some(([a, b]) => t.startCol >= a && t.endCol <= b),
                );
                if (segTokensOnSide.length === 0) return false;

                const includedLineIndices = new Set<number>([clickedProseWord.lineIndex]);
                if (clickedBandIdx !== -1) {
                  let prevY = colLineBounds.get(clickedProseWord.lineIndex)!.baselineY;
                  const step = side === 'after' ? 1 : -1;
                  for (
                    let bi = clickedBandIdx + step;
                    bi >= 0 && bi < clickedSideCols.length;
                    bi += step
                  ) {
                    const [bLineIdx, bBound] = clickedSideCols[bi];
                    const gapY = Math.abs(bBound.baselineY - prevY);
                    if (gapY > 22) break;
                    includedLineIndices.add(bLineIdx);
                    prevY = bBound.baselineY;
                  }
                }
                const renderedNormCounts = new Map<string, number>();
                const bumpNorm = (norm: string): void => {
                  if (!norm) return;
                  renderedNormCounts.set(norm, (renderedNormCounts.get(norm) ?? 0) + 1);
                };
                for (const w of proseWordsCache!) {
                  if (
                    proseColSplitX !== null &&
                    (w.left + w.width * 0.5 < proseColSplitX) !== (proseCenter < proseColSplitX)
                  ) {
                    continue;
                  }
                  if (!includedLineIndices.has(w.lineIndex)) continue;
                  if (w.lineIndex === clickedProseWord.lineIndex) {
                    if (
                      side === 'after' &&
                      w.left + w.width <= clickedProseWord.left + clickedProseWord.width + 0.5
                    ) {
                      continue;
                    }
                    if (side === 'before' && w.left >= clickedProseWord.left - 0.5) {
                      continue;
                    }
                  }
                  bumpNorm(w.norm);
                  if (w.endsWithHyphen && w.splitJoinedNorm) {
                    bumpNorm(w.splitJoinedNorm);
                  }
                }
                const sourceSideCounts = new Map<string, number>();
                for (const t of segTokensOnSide) {
                  sourceSideCounts.set(t.norm, (sourceSideCounts.get(t.norm) ?? 0) + 1);
                }
                for (const [norm, cnt] of sourceSideCounts) {
                  if (cnt > (renderedNormCounts.get(norm) ?? 0)) {
                    return true;
                  }
                }
                return false;
              };
              if (breakInfo.side === 'after') {
                const effMinP = effBounds?.minP ?? (displayPages[0] ?? 0);
                if (effBounds !== null) {
                  if (breakInfo.certainBetweenKinds.length > 0) {
                    const minAfter = advanceTwoCol(0, breakInfo.certainBetweenKinds);
                    if (
                      P < effMinP + minAfter.pageOffset ||
                      (P === effMinP + minAfter.pageOffset && clickedCol < minAfter.col)
                    ) {
                      hasBetterProseOccurrenceOnPage = true;
                    }
                  }
                  if (
                    !hasBetterProseOccurrenceOnPage &&
                    breakInfo.certainFarKinds.length > 0 &&
                    tokPages !== null &&
                    tokPages.length > 0 &&
                    tokPages[tokPages.length - 1] <
                      P + advanceTwoCol(clickedCol, breakInfo.certainFarKinds).pageOffset
                  ) {
                    hasBetterProseOccurrenceOnPage = true;
                  }
                }
                const pageCanHoldDisplayStart = effBounds === null || P <= effMinP;
                const maxFarOffsetFromLeft = advanceTwoCol(0, breakInfo.allFarKinds).pageOffset;
                const hasUnexplainedLaterFromLeft = Boolean(
                  tokPages !== null &&
                    tokPages.length > 0 &&
                    tokPages[tokPages.length - 1] >= P + 1 + maxFarOffsetFromLeft,
                );
                if (!hasBetterProseOccurrenceOnPage) {
                  if (
                    clickedInLeftCol &&
                    (breakInfo.hasCertainBreak ||
                      (proseRiskOfFormulaHijack &&
                        effBounds !== null &&
                        P === effMinP &&
                        hasUnexplainedLaterFromLeft))
                  ) {
                    if (
                      P <= 1 ||
                      (effBounds !== null && breakInfo.hasCertainBreak && P <= effMinP) ||
                      (pageCanHoldDisplayStart &&
                        ((hasSyncTexRectInCol('right') &&
                          (displayBlockHasOpaqueMacro ||
                            (!clickedHasIndependentProseWord && bestProseContextScore < 20))) ||
                          hasTiedOppositeColProse('right') ||
                          Boolean(opts?.pageDisplayLines?.some((ln) => ln < displayBlock.startLine)) ||
                          Boolean(
                            proseRiskOfFormulaHijack &&
                              effBounds !== null &&
                              P === effMinP &&
                              hasUnexplainedLaterFromLeft,
                          )))
                    ) {
                      hasBetterProseOccurrenceOnPage = true;
                    }
                  } else if (!clickedInLeftCol && effBounds !== null && P === effMinP && !hasSyncTexRectInCol('left')) {
                    const betweenKindsForFormula =
                      breakInfo.certainBetweenKinds.length > 0
                        ? breakInfo.certainBetweenKinds
                        : breakInfo.allBetweenKinds.slice(0, 1);
                    const minTokMaxIfFormula =
                      P +
                      advanceTwoCol(1, [...betweenKindsForFormula, ...breakInfo.certainFarKinds])
                        .pageOffset;
                    const formulaInRightColFeasible = Boolean(
                      tokPages !== null &&
                        tokPages.length > 0 &&
                        minTokMaxIfFormula > P &&
                        tokPages[tokPages.length - 1] >= minTokMaxIfFormula,
                    );
                    const proseInRightColExceedsBudget = Boolean(
                      tokPages !== null &&
                        tokPages.length > 0 &&
                        tokPages[tokPages.length - 1] >
                          P + advanceTwoCol(1, breakInfo.allFarKinds).pageOffset,
                    );
                    if (
                      proseRiskOfFormulaHijack &&
                      (proseInRightColExceedsBudget || formulaInRightColFeasible) &&
                      !canPreserveOpaqueNaturalWrap('after')
                    ) {
                      hasBetterProseOccurrenceOnPage = true;
                    }
                  }
                }
              } else {
                const effMaxP = effBounds?.maxP ?? (displayPages[displayPages.length - 1] ?? 0);
                if (effBounds !== null) {
                  if (breakInfo.certainBetweenKinds.length > 0) {
                    const maxBefore = retreatTwoCol(1, breakInfo.certainBetweenKinds);
                    if (
                      P > effMaxP - maxBefore.pageOffset ||
                      (P === effMaxP - maxBefore.pageOffset && clickedCol > maxBefore.col)
                    ) {
                      hasBetterProseOccurrenceOnPage = true;
                    }
                  }
                  if (
                    !hasBetterProseOccurrenceOnPage &&
                    breakInfo.certainFarKinds.length > 0 &&
                    tokPages !== null &&
                    tokPages.length > 0 &&
                    tokPages[0] >
                      P - retreatTwoCol(clickedCol, breakInfo.certainFarKinds).pageOffset
                  ) {
                    hasBetterProseOccurrenceOnPage = true;
                  }
                }
                const pageCanHoldDisplayEnd = effBounds === null || P >= effMaxP;
                const maxFarOffsetFromRight = retreatTwoCol(1, breakInfo.allFarKinds).pageOffset;
                const hasUnexplainedEarlierFromRight = Boolean(
                  tokPages !== null &&
                    tokPages.length > 0 &&
                    tokPages[0] <= P - 1 - maxFarOffsetFromRight,
                );
                if (!hasBetterProseOccurrenceOnPage) {
                  if (
                    !clickedInLeftCol &&
                    (breakInfo.hasCertainBreak ||
                      (proseRiskOfFormulaHijack &&
                        effBounds !== null &&
                        P === effMaxP &&
                        hasUnexplainedEarlierFromRight))
                  ) {
                    if (
                      (effBounds !== null && breakInfo.hasCertainBreak && P >= effMaxP) ||
                      (pageCanHoldDisplayEnd &&
                        ((hasSyncTexRectInCol('left') &&
                          (displayBlockHasOpaqueMacro ||
                            (!clickedHasIndependentProseWord && bestProseContextScore < 20))) ||
                          hasTiedOppositeColProse('left') ||
                          Boolean(opts?.pageDisplayLines?.some((ln) => ln > displayBlock.endLine)) ||
                          Boolean(
                            proseRiskOfFormulaHijack &&
                              effBounds !== null &&
                              P === effMaxP &&
                              hasUnexplainedEarlierFromRight,
                          )))
                    ) {
                      hasBetterProseOccurrenceOnPage = true;
                    }
                  } else if (clickedInLeftCol && effBounds !== null && P === effMaxP && !hasSyncTexRectInCol('right')) {
                    const betweenKindsForFormula =
                      breakInfo.certainBetweenKinds.length > 0
                        ? breakInfo.certainBetweenKinds
                        : breakInfo.allBetweenKinds.slice(0, 1);
                    const maxTokMinIfFormula =
                      P -
                      retreatTwoCol(0, [...betweenKindsForFormula, ...breakInfo.certainFarKinds])
                        .pageOffset;
                    const formulaInLeftColFeasible = Boolean(
                      tokPages !== null &&
                        tokPages.length > 0 &&
                        maxTokMinIfFormula < P &&
                        tokPages[0] <= maxTokMinIfFormula,
                    );
                    const proseInLeftColExceedsBudget = Boolean(
                      tokPages !== null &&
                        tokPages.length > 0 &&
                        tokPages[0] < P - retreatTwoCol(0, breakInfo.allFarKinds).pageOffset,
                    );
                    if (
                      proseRiskOfFormulaHijack &&
                      (proseInLeftColExceedsBudget || formulaInLeftColFeasible) &&
                      !canPreserveOpaqueNaturalWrap('before')
                    ) {
                      hasBetterProseOccurrenceOnPage = true;
                    }
                  }
                }
              }
            }

            if (!hasBetterProseOccurrenceOnPage && breakInfo.hasCertainBreak) {
              const sliceStartLine =
                breakInfo.side === 'after' ? breakInfo.nearestBreak.endLine : matchedLine;
              const sliceStartCol =
                breakInfo.side === 'after'
                  ? breakInfo.nearestBreak.endCol
                  : bestProseTok.endCol;
              const sliceEndLine =
                breakInfo.side === 'after' ? matchedLine : breakInfo.nearestBreak.line;
              const sliceEndCol =
                breakInfo.side === 'after'
                  ? bestProseTok.startCol
                  : breakInfo.nearestBreak.col;

              const sameSideNorms = new Set<string>();
              let sliceHasMultiLineOrPar = sliceEndLine > sliceStartLine;
              for (let ln = sliceStartLine; ln <= sliceEndLine; ln++) {
                const lineRaw = lines[ln - 1] ?? '';
                const sCol = ln === sliceStartLine ? Math.max(0, sliceStartCol) : 0;
                const eCol = ln === sliceEndLine ? Math.min(lineRaw.length, Math.max(sCol, sliceEndCol)) : lineRaw.length;
                if (eCol <= sCol) continue;
                const segSlice = lineRaw.slice(sCol, eCol);
                if (!sliceHasMultiLineOrPar && /(?:\\(?:par|newline|item)\b|\\\\)/.test(segSlice)) {
                  sliceHasMultiLineOrPar = true;
                }
                const segToks = tokenizeLatexLine(segSlice, ln, {
                  includeMathSymbols: true,
                  mathMode: false,
                  initialInMath: false,
                  declaredLengthMacros: effectiveDeclaredLengths,
                });
                for (const st of segToks) {
                  if (st.kind !== 'macro' && st.norm.length > 0) {
                    sameSideNorms.add(st.norm);
                  }
                }
              }
              const sameSideHasOpaqueMacro = sliceMayContainOpaqueMacro(
                lines,
                sliceStartLine,
                sliceStartCol,
                sliceEndLine,
                sliceEndCol,
              );

              let hasUnexplainedVisualLine = false;
              if (!sameSideHasOpaqueMacro) {
                for (const vl of unrotVisualLines) {
                  const inVerticalWindow =
                    dir === 'above'
                      ? vl.baselineY < clickedProseWord.baselineY - 6 &&
                        clickedProseWord.baselineY - vl.baselineY <= 120
                      : vl.baselineY > clickedProseWord.baselineY + 6 &&
                        vl.baselineY - clickedProseWord.baselineY <= 120;
                  if (!inVerticalWindow) continue;
                  const colSpans = vl.spans.filter(
                    (sp) =>
                      sp.str.trim().length > 0 &&
                      inClickedEffectiveCol(sp.left + Math.max(0, sp.width) * 0.5),
                  );
                  if (colSpans.length === 0) continue;
                  const vlNorms: string[] = [];
                  for (const pw of proseWordsCache) {
                    if (
                      Math.abs(pw.baselineY - vl.baselineY) <= 4 &&
                      inClickedEffectiveCol(pw.left + pw.width * 0.5) &&
                      pw.norm.length > 0
                    ) {
                      vlNorms.push(pw.norm);
                    }
                  }
                  for (const mt of words as PdfMathToken[]) {
                    if (
                      !mt.isEquationTag &&
                      Math.abs(mt.baselineY - vl.baselineY) <= 4 &&
                      inClickedEffectiveCol(mt.left + mt.width * 0.5) &&
                      mt.norm.length > 0
                    ) {
                      vlNorms.push(mt.norm);
                    }
                  }
                  if (vlNorms.length === 0) {
                    const fallbackText = colSpans.map((sp) => sp.str).join(' ');
                    const nKey = normalizeMatchKey(fallbackText);
                    if (nKey) {
                      vlNorms.push(nKey);
                    } else {
                      const symOnly = fallbackText.replace(/\s+/g, '');
                      if (symOnly) vlNorms.push(symOnly);
                    }
                  }
                  if (vlNorms.length > 0 && vlNorms.every((n) => !sameSideNorms.has(n))) {
                    hasUnexplainedVisualLine = true;
                    break;
                  }
                }
              }

              const clickedLineNorms = new Set<string>();
              for (const pw of proseWordsCache) {
                if (
                  pw.lineIndex === clickedProseWord.lineIndex &&
                  inClickedEffectiveCol(pw.left + pw.width * 0.5) &&
                  pw.norm.length > 0
                ) {
                  clickedLineNorms.add(pw.norm);
                }
              }
              const hasSameSideMultiLineOrExtraNorm =
                sliceHasMultiLineOrPar ||
                Array.from(sameSideNorms).some((n) => !clickedLineNorms.has(n));
              const hasUnexplainedSyncTexRect =
                !sameSideHasOpaqueMacro &&
                (dir === 'above' ? sameSideNorms.size === 0 : !hasSameSideMultiLineOrExtraNorm) &&
                syncTexRectOnSide();

              const centeredOutsideCenterEnv = isCenteredRun && !hasDisplayCenteringCtx();

              if (hasUnexplainedVisualLine || hasUnexplainedSyncTexRect || centeredOutsideCenterEnv) {
                hasBetterProseOccurrenceOnPage = true;
              }
            } else if (
              !hasBetterProseOccurrenceOnPage &&
              !breakInfo.hasCertainBreak &&
              breakInfo.allStrictSteps > 0
            ) {
              const centeredOutsideCenterEnv = isCenteredRun && !hasDisplayCenteringCtx();
              if (centeredOutsideCenterEnv) {
                hasBetterProseOccurrenceOnPage = true;
              } else if (displayBlockHasOpaqueMacro) {
                let hasSamePageFormulaSideEvidence = false;
                if (!isCenteredRun) {
                  if (hasLineRectsForMatchedLine && clickedInLineRects && syncTexRectOnSide()) {
                    hasSamePageFormulaSideEvidence = true;
                  } else {
                    const formulaSideDisplayVls = unrotVisualLines.filter((vl) => {
                    const onFormulaSide =
                      dir === 'above'
                        ? vl.baselineY < clickedProseWord.baselineY - 6 &&
                          clickedProseWord.baselineY - vl.baselineY <= 60
                        : vl.baselineY > clickedProseWord.baselineY + 6 &&
                          vl.baselineY - clickedProseWord.baselineY <= 60;
                    if (!onFormulaSide) return false;
                    const colSpans = vl.spans.filter((sp) => {
                      if (!sp.str.trim()) return false;
                      return inClickedEffectiveCol(sp.left + Math.max(0, sp.width) * 0.5);
                    });
                    if (colSpans.length === 0) return false;
                    if (isMathOnlyVisualLine(vl.baselineY)) return true;
                    const vlMinLeft = Math.min(...colSpans.map((sp) => sp.left));
                    const vlMaxRight = Math.max(
                      ...colSpans.map((sp) => sp.left + Math.max(0, sp.width)),
                    );
                    return isSpanRangeCenteredInCol(
                      vlMinLeft,
                      vlMaxRight,
                      colStart,
                      colSpan,
                      colMid,
                      colObservedMinLeft,
                      vl.baselineY,
                    );
                  });
                  if (hasUnexplainedDisplayVisualLines(formulaSideDisplayVls, breakInfo.side, inClickedEffectiveCol, false)) {
                    hasSamePageFormulaSideEvidence = true;
                  }
                  }
                }
                if (!hasSamePageFormulaSideEvidence) {
                  hasBetterProseOccurrenceOnPage = true;
                }
              }
            }
          }
        }

        if (!hasBetterProseOccurrenceOnPage && displayBlockHasOpaqueMacro) {
          proseAmbiguousOccurrence = true;
        }

        if (hasBetterProseOccurrenceOnPage) {
          regionPassesMathGuard = false;
        } else if (clickedRegionHasMathSym) {
          regionPassesMathGuard = clickedHasIndependentProseWord && proseRegionHasMathSym;
        } else if (hasOtherSourceProseWord) {
          regionPassesMathGuard = clickedHasIndependentProseWord || hasAdjacentWrappedProseMatch;
        } else {
          regionPassesMathGuard = !isCenteredIsolatedRun && !clickedIsMathFont;
        }
      }

      const proseRegionValid =
        bestProseTok !== null &&
        bestProseScore >= 65 &&
        regionPassesMathGuard &&
        (bestProseContextScore >= 20 ||
          (bestProseBaseScore >= 70 && isUnambiguousProseNorm(clickedProseWord.norm)));
      const chosenTokLine = chosenEval.bestTok?.line ?? baseLine;
      const chosenIsDisplayFormulaTok =
        chosenEval.bestTok !== null &&
        chosenTokLine >= displayBlock.startLine &&
        chosenTokLine <= displayBlock.endLine;
      const formulaHasLexical =
        chosenIsDisplayFormulaTok &&
        chosenEval.bestScore >= 65 &&
        chosenEval.bestTok!.kind !== 'macro';

      if (
        proseRegionValid &&
        bestProseTok !== null &&
        (!formulaHasLexical ||
          (bestProseContextScore > chosenEval.bestContextScore &&
            bestProseScore > chosenEval.bestScore))
      ) {
        const proseCharIdx = closestCharIdxFor(clickedProseWord);
        const proseGeom = buildClickedGeometry(clickedProseWord, proseCharIdx);
        const proseHyphen = clickedProseWord.splitJoinedNorm ? clickedProseWord : null;
        return {
          line: bestProseTok.line ?? baseLine,
          fromCol: bestProseTok.startCol,
          toCol: bestProseTok.endCol,
          cursorCol: computeInverseCursorCol(
            bestProseTok,
            clickedProseWord,
            proseCharIdx,
            proseHyphen,
            proseWordsCache,
          ),
          matchedWord: true,
          matchQuality:
            bestProseBaseScore >= 70 && !proseAmbiguousOccurrence ? 'exact' : 'context',
          ...proseGeom,
        };
      }
      if (!regionPassesMathGuard && bestProseTok !== null && !chosenIsDisplayFormulaTok) {
        return collapsedFallbackFor(
          baseIsPureDelimiter
            ? pickBestBodyLine(
                chosenEval.rowScoreByLine,
                chosenEval.constrainedLines ?? chosenEval.pageLines ?? displayPageHintLines,
              )
            : baseLine,
          chosenGeom,
        );
      }
    }
  }

  if (windowTokens.length === 0) {
    return collapsedFallbackFor(
      baseIsPureDelimiter
        ? pickBestBodyLine(
            chosenEval.rowScoreByLine,
            chosenEval.constrainedLines ?? chosenEval.pageLines ?? displayPageHintLines,
          )
        : baseLine,
      chosenGeom,
    );
  }

  const buildPairResult = (
    pair: NonNullable<InverseCandidateEval['bestPair']>,
  ): RefinedInverseTarget => {
    const tokL = windowTokens[pair.iL];
    const tokR = windowTokens[pair.iR];
    const between = windowTokens.slice(pair.iL + 1, pair.iR);

    if (between.length > 0) {
      const rep = between.find((t) => t.kind !== 'macro' && t.norm.length > 0) ?? between[0];
      return {
        line: rep.line ?? baseLine,
        fromCol: rep.startCol,
        toCol: rep.endCol,
        cursorCol: rep.startCol,
        matchedWord: true,
        matchQuality: 'context',
        ...chosenGeom,
      };
    }

    const useRightLine = tokL.line !== tokR.line && tokR.line === baseLine;
    const gapLine = useRightLine ? (tokR.line ?? baseLine) : (tokL.line ?? baseLine);
    const gapCol = useRightLine ? tokR.startCol : tokL.endCol;
    return {
      line: gapLine,
      fromCol: gapCol,
      toCol: gapCol,
      cursorCol: gapCol,
      matchedWord: false,
      matchQuality: 'context',
      ...chosenGeom,
    };
  };

  if (chosenEval.bestTok !== null && chosenEval.bestScore >= 65) {
    const isOffLineWeakContext =
      !baseIsPureDelimiter &&
      chosenEval.bestTokLine !== baseLine &&
      chosenEval.bestContextScore < 34;
    const immediateBaseGapPair =
      isOffLineWeakContext &&
      chosenEval.bestPair &&
      (windowTokens[chosenEval.bestPair.iL].line ?? baseLine) === baseLine &&
      (windowTokens[chosenEval.bestPair.iR].line ?? baseLine) === baseLine &&
      chosenEval.bestPair.leftIdx === 0 &&
      chosenEval.bestPair.rightIdx === 0 &&
      chosenEval.bestPair.iR - chosenEval.bestPair.iL <= 2
        ? chosenEval.bestPair
        : null;
    if (immediateBaseGapPair) {
      return buildPairResult(immediateBaseGapPair);
    }

    const bestTok = chosenEval.bestTok;
    const activeWord = chosenEval.word;
    const activeCharIdx = chosenEval.charIdx;
    const activeHyphen = activeWord === clickedWord ? hyphenProseWord : null;
    const cursorCol = computeInverseCursorCol(
      bestTok,
      activeWord,
      activeCharIdx,
      activeHyphen,
      proseWordsCache ?? words,
    );

    const isExactLexical =
      bestTok.kind !== 'macro' &&
      chosenEval.bestBaseScore >= 70 &&
      !chosenEval.ambiguousDisplayRow &&
      !chosenEval.matchedOutsideConstraint;
    return {
      line: bestTok.line ?? baseLine,
      fromCol: bestTok.startCol,
      toCol: bestTok.endCol,
      cursorCol,
      matchedWord: true,
      matchQuality: isExactLexical ? 'exact' : 'context',
      ...chosenGeom,
    };
  }

  // \DIFdel / absent-word context fallback: anchor between matching leftWord and rightWord
  if (chosenEval.bestPair) {
    return buildPairResult(chosenEval.bestPair);
  }

  return collapsedFallbackFor(
    baseIsPureDelimiter
      ? pickBestBodyLine(
          chosenEval.rowScoreByLine,
          chosenEval.constrainedLines ?? chosenEval.pageLines ?? displayPageHintLines,
        )
      : baseLine,
    chosenGeom,
  );
}
