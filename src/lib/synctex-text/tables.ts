import type { SyncTexRect } from '../types.ts';
import type { SkipMacroSpec, WrapMacroSpec } from './types.ts';
import {
  findMatchingDelim,
  findUnescapedCommentStart,
  skipInlineVerbatim,
} from '../tex-scan.ts';

export const LIGATURE_MAP: Record<string, string> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
};

export const SPECIAL_CHAR_FOLD: Record<string, string> = {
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

export const NARROW_CHARS = new Set(['i', 'l', 'I', 'j', 't', 'f', 'r', '.', "'", ':', ';', '!', '1']);
export const WIDE_CHARS = new Set(['m', 'w', 'M', 'W', '@', '\u2014']);
export const THIN_PUNCT_CHARS = new Set([
  ',', '-', '(', ')', '[', ']', '{', '}', '/', '\\', '|', '"', '`',
  '\u00AD', '\u2010', '\u2013', '\u2212',
]);

export const LETTER_RE = /\p{L}/u;
export const COMBINING_MARK_RE = /\p{M}/u;
export const WORD_CHAR_OR_MARK_RE = /[\p{L}\p{M}0-9]/u;
export const ALNUM_RE = /[\p{L}0-9]/u;
export const DIGIT_RE = /^[0-9]$/;
export const HYPHEN_CHAR_RE = /^[-\u00AD\u2010]$/;
export const WHITESPACE_CHAR_RE = /^\s$/;

export const LOGO_MACROS: Record<string, string> = {
  LaTeX: 'LaTeX',
  TeX: 'TeX',
  BibTeX: 'BibTeX',
  pdfLaTeX: 'pdfLaTeX',
  XeLaTeX: 'XeLaTeX',
  LuaLaTeX: 'LuaLaTeX',
};

export const SPECIAL_TEXT_LETTERS: Record<string, string> = {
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

export const SYMBOL_ACCENTS = new Set(["'", '`', '^', '"', '~', '=', '.']);
export const LETTER_ACCENTS = new Set(['c', 'v', 'H', 'r', 'u', 'd', 'b', 't', 'k']);

export const CITE_REF_MACROS = new Set([
  'cite', 'citep', 'citet', 'citealp', 'citealt', 'citeauthor', 'citeyear', 'cites',
  'parencite', 'textcite', 'autocite', 'footcite', 'fullcite', 'supercite',
  'ref', 'eqref', 'pageref', 'autoref', 'nameref', 'cref', 'Cref', 'vref', 'subref',
  'fref', 'Fref',
]);

export const ZERO_ARG_SKIP_MACROS = new Set([
  'DIFaddbegin', 'DIFaddend', 'DIFdelbegin', 'DIFdelend',
  'DIFaddbeginFL', 'DIFaddendFL', 'DIFdelbeginFL', 'DIFdelendFL',
  'and', 'hline', 'newline', 'par', 'noindent', 'indent',
  'centering', 'raggedright', 'raggedleft',
  'clearpage', 'cleardoublepage', 'newpage', 'maketitle',
  'tableofcontents', 'listoffigures', 'listoftables', 'appendix',
  'medskip', 'bigskip', 'smallskip', 'quad', 'qquad', 'hfill', 'vfill',
  'nonumber', 'notag', 'phantomsection', 'protect', 'relax', 'break', 'nobreak',
  'left', 'right',
]);

export const WRAP_MACRO_SPECS = new Map<string, WrapMacroSpec>([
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

export const SKIP_MACRO_SPECS = new Map<string, SkipMacroSpec>([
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

export const ENV_WITH_SECOND_ARG = new Set([
  'tabular', 'tabular*', 'tabularx', 'longtable', 'array', 'minipage', 'wrapfigure',
]);
export const ENV_WITH_OPT_OPTION = new Set([
  'figure', 'figure*', 'table', 'table*', 'itemize', 'enumerate', 'description',
  'lstlisting', 'algorithm', 'minipage', 'tabular', 'tabular*', 'array',
]);

export const PDF_SPLIT_PUNCT = new Set([
  '\u2014', '\u2013', '-', '\u00AD', '\u2010', '\u2212', '/', ',', ':', ';',
  '(', ')', '[', ']', '{', '}', '"', '\u201C', '\u201D', '`', '!', '?', '*',
  '+', '=', '<', '>', '~', '^', '_', '|', '\\', '&', '$', '#', '%', '@',
]);

export const VERBATIM_ENVS = new Set(['verbatim', 'verbatim*', 'lstlisting', 'minted']);

export const DISPLAY_MATH_ENVS = new Set([
  'equation', 'equation*', 'displaymath',
  'align', 'align*', 'gather', 'gather*', 'multline', 'multline*',
  'flalign', 'flalign*', 'alignat', 'alignat*', 'xalignat', 'xalignat*',
  'xxalignat', 'eqnarray', 'eqnarray*',
]);

export const UNNUMBERED_DISPLAY_MATH_ENVS = new Set([
  'equation*', 'displaymath', 'align*', 'gather*', 'multline*', 'flalign*',
  'alignat*', 'xalignat*', 'xxalignat', 'eqnarray*', '\\[', '$$',
]);

/**
 * Return whether a display-math environment can produce equation tags on its margins.
 */
export function displayBlockCanHaveTags(envName: string, hasExplicitTag: boolean): boolean {
  if (hasExplicitTag) return true;
  return !UNNUMBERED_DISPLAY_MATH_ENVS.has(envName) && !envName.endsWith('*');
}

export const MULTI_ROW_MATH_ENVS = new Set([
  'align', 'align*', 'gather', 'gather*', 'multline', 'multline*',
  'flalign', 'flalign*', 'alignat', 'alignat*', 'xalignat', 'xalignat*',
  'xxalignat', 'eqnarray', 'eqnarray*',
]);

export const DISPLAY_MATH_ENV_REQUIRED_ARGS = new Map<string, number>([
  ['alignat', 1],
  ['alignat*', 1],
  ['xalignat', 1],
  ['xalignat*', 1],
  ['xxalignat', 1],
]);

export const MATH_COMMAND_TO_CANONICAL: Record<string, string> = {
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

export const MATH_WORD_OPERATORS = new Set([
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
  'sinh', 'cosh', 'tanh', 'coth', 'exp', 'log', 'ln', 'lg',
  'lim', 'limsup', 'liminf', 'sup', 'inf', 'max', 'min',
  'arg', 'deg', 'det', 'dim', 'gcd', 'hom', 'ker', 'Pr', 'Tr', 'tr',
  'rank', 'sgn', 'supp', 'span', 'diag', 'curl', 'grad', 'Re', 'Im',
]);

export const MATH_UNICODE_FOLD: Record<string, string> = {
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

export const MATH_SYMBOL_CHARS = new Set([
  '=', '+', '-', '<', '>', ':', '|', '∥', '≤', '≥', '≠', '≈', '≡', '∼', '≃', '≅',
  '∝', '≪', '≫', '≺', '≻', '∈', '∉', '∋', '⊂', '⊃', '⊆', '⊇', '∪', '∩', '∖',
  '∇', '∂', '∞', '∅', 'ℓ', 'ℏ', 'ℵ', '∫', '∮', '∑', '∏', '∐', '⋃', '⋂', '⨁',
  '⨂', '±', '∓', '×', '·', '÷', '∗', '⋆', '∘', '•', '⊗', '⊕', '∧', '∨', '¬',
  '→', '←', '↔', '⇒', '⇐', '⇔', '↦', '↑', '↓', '∀', '∃', '⊥', '∠', '†',
]);

export const TEXT_IN_MATH_MACROS = new Set([
  'text', 'textrm', 'textbf', 'textit', 'textsf', 'texttt',
  'textnormal', 'textup', 'mbox', 'hbox', 'operatorname',
  'mathrm', 'mathsf', 'mathtt',
]);

export const GREEK_CHAR_RE = /[\u0370-\u03FF]/;
export const ASCII_LETTER_ONLY_SPAN_RE = /^[A-Za-z]+$/;
export const C0_CONTROL_STRIP_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export const DISPLAY_MATH_METADATA_ZERO_ARG = new Set([
  'DIFaddbegin', 'DIFaddend', 'DIFdelbegin', 'DIFdelend',
  'DIFaddbeginFL', 'DIFaddendFL', 'DIFdelbeginFL', 'DIFdelendFL',
  'nonumber', 'notag', 'phantomsection', 'relax', 'protect',
  'break', 'nobreak', 'smallskip', 'medskip', 'bigskip',
]);

export const DISPLAY_MATH_METADATA_SPECS = new Map<string, SkipMacroSpec>([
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

export const LITERAL_PAREN_TAG_RE =
  /(?:\\(?:left|big[lr]?|Big[lr]?|bigg[lr]?|Bigg[lr]?)\s*)?\(\s*(\d+(?:\.\d+)*[a-z]?)\s*(?:\\(?:right|big[lr]?|Big[lr]?|bigg[lr]?|Bigg[lr]?)\s*)?\)/gi;

export const STANDALONE_PAREN_TAG_RE =
  /^(?:\\(?:left|big[lr]?|Big[lr]?|bigg[lr]?|Bigg[lr]?)\s*)?\(\s*(\d+(?:\.\d+)*[a-z]?)\s*(?:\\(?:right|big[lr]?|Big[lr]?|bigg[lr]?|Bigg[lr]?)\s*)?\)$/i;

export const ROW_SPACING_NUMERIC_DIMEN_RE =
  /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*(?:true\s*)?(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|mu)(?:\s+(?:plus|minus)\s+[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*(?:true\s*)?(?:pt|bp|pc|in|cm|mm|em|ex|dd|cc|sp|mu|fil{1,3}))*$/i;

export const ROW_SPACING_MACRO_DIMEN_RE =
  /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*|[+-]\s*)?\\([a-zA-Z@]+)$/;

export const SPACE_SKIPPING_ROW_BREAK_ENVS = new Set(['eqnarray', 'eqnarray*', 'array']);

export const TAG_TEXT_WRAPPER_CMDS = new Set([
  'text', 'textrm', 'textbf', 'textit', 'mathrm', 'mathbf', 'mathsf', 'mathtt',
  'mathit', 'operatorname', 'emph', 'mbox', 'hbox', 'scriptstyle', 'textstyle', 'displaystyle',
]);

export const TAG_EXTRA_SYMBOL_MACROS: Record<string, string> = {
  star: '⋆',
  ast: '*',
  dagger: '†',
  ddagger: '‡',
  prime: "'",
};

export const STANDARD_NON_OPAQUE_MATH_MACROS = new Set([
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

export const RELATION_SYMBOLS = new Set([
  '=', '≤', '≥', '<', '>', '≠', '≈', '≡', '∼', '≃', '≅', '∝', '→', '⇒', '⇐', '⇔',
]);

export const BIG_OP_NORMS = new Set([
  '∫', '∑', '∏', '∮', '∐', '⋃', '⋂', '⨁', '⨂', 'z', 'p', 'q',
]);

export const GENERIC_MATH_OP_CHARS = new Set([
  '=', '+', '-', '*', '/', ',', '.', ';', ':', '(', ')', '[', ']', '{', '}', '<', '>', '|', '~', '!', "'", '\\',
  '\u2212', '±', '∓', '×', '·', '\u22c5', '÷', '∗', '⋆', '∘', '•', '⊗', '⊕', '∧', '∨', '¬', '∖', '∪', '∩',
  '≤', '≥', '≠', '≈', '≡', '∼', '≃', '≅', '∝', '≪', '≫', '≺', '≻', '∈', '∉', '∋', '⊂', '⊃', '⊆', '⊇', '∥', '\u2223', '\u2016', '⊥',
  '→', '←', '↔', '⇒', '⇐', '⇔', '↦', '↑', '↓',
  '⟨', '⟩', '⌈', '⌉', '⌊', '⌋', '\u2032', '\u2033', '…', '⋯', '⋮', '⋱',
]);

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

export function isAsciiLetter(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

export function skipSpaces(text: string, pos: number, end: number): number {
  let i = pos;
  while (i < end && (text[i] === ' ' || text[i] === '\t')) {
    i++;
  }
  return i;
}

export function foldMathChar(ch: string): string {
  return MATH_UNICODE_FOLD[ch] ?? ch;
}

export function hasInlineMathSyntax(lineText: string): boolean {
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
      if (
        i + 1 < end &&
        (lineText[i + 1] === '(' ||
          lineText[i + 1] === ')' ||
          lineText[i + 1] === '[' ||
          lineText[i + 1] === ']')
      ) {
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

export function readBracedEnvName(
  text: string,
  posAfterCmd: number,
  end: number,
): { envName: string; nextPos: number } | null {
  const braceStart = skipSpaces(text, posAfterCmd, end);
  if (braceStart >= end || text[braceStart] !== '{') return null;
  const close = findMatchingDelim(text, braceStart, end, '{', '}');
  if (close === -1) return null;
  const envName = text.slice(braceStart + 1, close).trim();
  if (!envName) return null;
  return { envName, nextPos: close + 1 };
}

export function normalizeEquationTagText(raw: string): string {
  let out = '';
  for (const ch of raw) {
    if (WHITESPACE_CHAR_RE.test(ch)) continue;
    out += foldMathChar(ch);
  }
  return out.toLowerCase();
}

export function medianOf(nums: ReadonlyArray<number>): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

export function isGenericMathOp(norm: string): boolean {
  if (!norm) return true;
  for (const ch of norm) {
    if (!GENERIC_MATH_OP_CHARS.has(ch)) return false;
  }
  return true;
}

export function isCmexAliasMatch(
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

export function rectsOverlapWithPadding(
  a: SyncTexRect,
  b: SyncTexRect,
  padX: number,
  padY: number,
): boolean {
  return (
    a.left <= b.left + b.width + padX &&
    a.left + a.width >= b.left - padX &&
    a.top <= b.top + b.height + padY &&
    a.top + a.height >= b.top - padY
  );
}

export function canonicalizeExactMathRaw(s: string): string {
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
