import {
  SETUP_UNCHANGED_PNG,
  SPECTRUM_NEW_PNG,
  SPECTRUM_OLD_PNG,
} from './demo-images';
import type { DemoPreset, ProjectFile, ProjectTree } from './types';

function textFile(path: string, text: string): ProjectFile {
  return { path, kind: 'text', text };
}

function binaryFile(path: string, bytes: Uint8Array): ProjectFile {
  return { path, kind: 'binary', bytes };
}

function singleFileProject(mainFile: string, text: string): ProjectTree {
  return {
    mainFile,
    files: [textFile(mainFile, text)],
  };
}

const SHARED_REFS_BIB_OLD = String.raw`@book{knuth1984,
  author    = {Donald E. Knuth},
  title     = {The {\TeX}book},
  publisher = {Addison-Wesley},
  year      = {1984}
}

@book{lamport1994,
  author    = {Leslie Lamport},
  title     = {{\LaTeX}: A Document Preparation System},
  edition   = {2nd},
  publisher = {Addison-Wesley},
  year      = {1994}
}

@book{mittelbach2023,
  author    = {Frank Mittelbach and Ulrike Fischer},
  title     = {The {\LaTeX} Companion},
  edition   = {3rd},
  publisher = {Addison-Wesley},
  year      = {2023}
}
`;

const SHARED_REFS_BIB_NEW = String.raw`@book{knuth1984,
  author    = {Donald E. Knuth},
  title     = {The {\TeX}book},
  publisher = {Addison-Wesley},
  year      = {1984}
}

@book{lamport1994,
  author    = {Leslie Lamport},
  title     = {{\LaTeX}: A Document Preparation System},
  edition   = {2nd},
  publisher = {Addison-Wesley},
  year      = {1994}
}

@book{mittelbach2023,
  author    = {Frank Mittelbach and Ulrike Fischer},
  title     = {The {\LaTeX} Companion},
  edition   = {3rd},
  publisher = {Addison-Wesley},
  year      = {2023}
}
`;

export const DEMO_PRESETS: DemoPreset[] = [
  {
    id: 'prose-title',
    name: 'Prose & Title',
    description: 'Article title, abstract, emphasis, and paragraph edits.',
    oldProject: singleFileProject(
      'main.tex',
      String.raw`\documentclass[11pt]{article}
\usepackage[T1]{fontenc}

\title{Fast Structural Diffing for \LaTeX{} Manuscripts}
\author{A. Researcher \and B. Collaborator}
\date{Draft 1}

\begin{document}
\maketitle

\begin{abstract}
We present a prototype tool for comparing revisions of \LaTeX{} documents.
The pipeline parses source files into tokens and highlights inserted and
removed words in the rendered PDF.
\end{abstract}

\section{Introduction}
Reviewing changes across drafts of a scientific paper is tedious when only
raw source diffs are available. A \emph{typeset} diff lets co-authors inspect
edits directly in the final layout without guessing how macros expand.

Our initial implementation relied on regular expressions, which occasionally
broke nested environments and fragile commands.

\section{Design Goals}
The diff engine should produce clean, compilable \LaTeX{} output quickly enough
for interactive editing while preserving the author's original formatting.
\end{document}
`,
    ),
    newProject: singleFileProject(
      'main.tex',
      String.raw`\documentclass[11pt]{article}
\usepackage[T1]{fontenc}

\title{Fast, Syntax-Aware Diffing for \LaTeX{} Manuscripts}
\author{A. Researcher \and B. Collaborator \and C. Reviewer}
\date{Revised Draft}

\begin{document}
\maketitle

\begin{abstract}
We present \texttt{difftexr}, a fast tool for comparing revisions of \LaTeX{}
documents directly in the browser. The pipeline parses source files into a
structured syntax tree and highlights inserted and removed passages in the
rendered PDF.
\end{abstract}

\section{Introduction}
Reviewing changes across drafts of a scientific paper is error-prone when only
line-based source diffs are available. A \emph{typeset} diff lets co-authors
inspect revisions directly in the final layout without guessing how macros or
equations expand.

Our current implementation uses a dedicated \LaTeX{} lexer and parser, safely
handling nested environments, tables, and fragile commands.

\section{Design Goals}
The diff engine produces clean, compilable \LaTeX{} output in a few
milliseconds---fast enough for live browser previews while preserving the
author's original typography.
\end{document}
`,
    ),
  },
  {
    id: 'citations-refs',
    name: 'Citations & References',
    description: 'BibTeX citations with natbib, cross-references, and live hyperlinks.',
    defaultOptions: {
      citationMarkup: 'keys',
    },
    oldProject: {
      mainFile: 'main.tex',
      files: [
        textFile(
          'main.tex',
          String.raw`\documentclass[11pt]{article}
\usepackage[T1]{fontenc}
\usepackage{amsmath}
\usepackage[numbers]{natbib}
\usepackage[colorlinks=true,linkcolor=blue,citecolor=blue,urlcolor=blue]{hyperref}

\title{Typeset Citations and Cross-References}
\author{A. Researcher}
\date{}

\begin{document}
\maketitle

\section{Overview}\label{sec:overview}
Foundational typography rules are documented in \cite{knuth1984,lamport1994}.
In particular, \citet{lamport1994} introduced structured document preparation,
while detailed macro conventions are summarized \citep[p.~42]{knuth1984}.

As shown in Section~\ref{sec:method}, the update rule in
Equation~\eqref{eq:step} converges in a finite number of iterations.
Source code is available at \href{https://example.org/project}{the project repository}.

\section{Method}\label{sec:method}
We advance the iterate $x_k$ according to
\begin{equation}\label{eq:step}
  x_{k+1} = x_k - \eta \nabla F(x_k).
\end{equation}
Return to Section~\ref{sec:overview} for background motivation.

\bibliographystyle{plainnat}
\bibliography{refs}
\end{document}
`,
        ),
        textFile('refs.bib', SHARED_REFS_BIB_OLD),
      ],
    },
    newProject: {
      mainFile: 'main.tex',
      files: [
        textFile(
          'main.tex',
          String.raw`\documentclass[11pt]{article}
\usepackage[T1]{fontenc}
\usepackage{amsmath}
\usepackage[numbers]{natbib}
\usepackage[colorlinks=true,linkcolor=blue,citecolor=blue,urlcolor=blue]{hyperref}

\title{Typeset Citations and Cross-References}
\author{A. Researcher}
\date{}

\begin{document}
\maketitle

\section{Overview}\label{sec:overview}
Foundational typography rules are documented in \cite{knuth1984,mittelbach2023}.
In particular, \citet{mittelbach2023} surveys modern \LaTeX{} packages and
workflows, while detailed macro conventions are summarized
\citep[p.~42]{mittelbach2023}.

As proved in Section~\ref{sec:method}, the damped update rule in
Equation~\eqref{eq:step} converges linearly under standard smoothness
assumptions. Documentation is hosted at
\href{https://example.org/difftexr}{the difftexr homepage}.

\section{Method}\label{sec:method}
We advance the iterate $x_k$ using a momentum-stabilized step:
\begin{equation}\label{eq:step}
  x_{k+1} = x_k - \eta_k \nabla F(x_k) + \beta (x_k - x_{k-1}).
\end{equation}
See Section~\ref{sec:overview} for background and Section~\ref{sec:summary}
for closing remarks.

\section{Summary}\label{sec:summary}
Running \texttt{bibtex8} alongside multiple \LaTeX{} passes resolves every
citation and cross-reference automatically.

\bibliographystyle{plainnat}
\bibliography{refs}
\end{document}
`,
        ),
        textFile('refs.bib', SHARED_REFS_BIB_NEW),
      ],
    },
  },
  {
    id: 'graphics-figures',
    name: 'Graphics & Figures',
    description: 'Content-hashed image diffing: changed plot framed side-by-side, unchanged diagram untouched.',
    defaultOptions: {
      graphicsMarkup: 'both',
    },
    oldProject: {
      mainFile: 'main.tex',
      files: [
        textFile(
          'main.tex',
          String.raw`\documentclass[11pt]{article}
\usepackage[T1]{fontenc}
\usepackage{graphicx}

\title{Optical Cavity Linewidth Measurements}
\author{L. Physicist}
\date{}

\begin{document}
\maketitle

\section{Transmission Spectrum}
Figure~\ref{fig:spectrum} shows the measured cavity transmission profile.
Under passive vibration isolation, the observed linewidth was
$14.2\,\mathrm{kHz}$ with a signal-to-noise ratio of $18\,\mathrm{dB}$.

\begin{figure}[h]
\centering
\includegraphics[width=0.45\linewidth]{figures/spectrum.png}
\caption{Measured cavity transmission spectrum around resonance.}
\label{fig:spectrum}
\end{figure}

\section{Experimental Apparatus}
The optical layout in Figure~\ref{fig:setup} remained identical between runs,
so \texttt{difftexr} leaves the unchanged diagram unframed.

\begin{figure}[h]
\centering
\includegraphics[width=0.68\linewidth]{figures/setup.png}
\caption{Optical cavity locking apparatus (unchanged between revisions).}
\label{fig:setup}
\end{figure}
\end{document}
`,
        ),
        binaryFile('figures/spectrum.png', SPECTRUM_OLD_PNG),
        binaryFile('figures/setup.png', SETUP_UNCHANGED_PNG),
      ],
    },
    newProject: {
      mainFile: 'main.tex',
      files: [
        textFile(
          'main.tex',
          String.raw`\documentclass[11pt]{article}
\usepackage[T1]{fontenc}
\usepackage{graphicx}

\title{Optical Cavity Linewidth Measurements}
\author{L. Physicist}
\date{}

\begin{document}
\maketitle

\section{Transmission Spectrum}
Figure~\ref{fig:spectrum} shows the measured cavity transmission profile.
With active Pound--Drever--Hall locking enabled, the observed linewidth
narrowed to $6.4\,\mathrm{kHz}$ with a signal-to-noise ratio of
$31\,\mathrm{dB}$.

\begin{figure}[h]
\centering
\includegraphics[width=0.45\linewidth]{figures/spectrum.png}
\caption{Measured cavity transmission spectrum around resonance.}
\label{fig:spectrum}
\end{figure}

\section{Experimental Apparatus}
The optical layout in Figure~\ref{fig:setup} remained identical between runs,
so \texttt{difftexr} leaves the unchanged diagram unframed.

\begin{figure}[h]
\centering
\includegraphics[width=0.68\linewidth]{figures/setup.png}
\caption{Optical cavity locking apparatus (unchanged between revisions).}
\label{fig:setup}
\end{figure}
\end{document}
`,
        ),
        binaryFile('figures/spectrum.png', SPECTRUM_NEW_PNG),
        binaryFile('figures/setup.png', SETUP_UNCHANGED_PNG),
      ],
    },
  },
  {
    id: 'fine-math',
    name: 'Fine Math Diff',
    description: 'Term-by-term equation changes with \\cancel markup.',
    defaultOptions: {
      mathMarkup: 'fine',
    },
    oldProject: singleFileProject(
      'main.tex',
      String.raw`\documentclass[11pt]{article}
\usepackage{amsmath,amssymb}

\title{Spectral Error Bounds}
\date{}

\begin{document}
\maketitle

\section{Energy Estimate}
For a smooth solution $u(x,t)$ on $\Omega \subset \mathbb{R}^d$, the energy
functional is defined by
\begin{equation}
  E(t) = \frac{1}{2} \int_{\Omega} \left( |\nabla u|^2 + \alpha u^2 \right) dx.
\end{equation}

Differentiating in time under homogeneous Dirichlet boundary conditions yields
\begin{align}
  \frac{dE}{dt} &= -\int_{\Omega} \nu |\Delta u|^2 \, dx + \int_{\Omega} f u \, dx \\
                &\le \frac{1}{2\alpha} \|f\|_{L^2(\Omega)}^2.
\end{align}
\end{document}
`,
    ),
    newProject: singleFileProject(
      'main.tex',
      String.raw`\documentclass[11pt]{article}
\usepackage{amsmath,amssymb}

\title{Improved Spectral Error Bounds}
\date{}

\begin{document}
\maketitle

\section{Energy Estimate}
For a weak solution $u(x,t) \in H_0^1(\Omega)$ on $\Omega \subset \mathbb{R}^d$,
the weighted energy functional is defined by
\begin{equation}
  E_{\lambda}(t) = \frac{1}{2} \int_{\Omega} \left( |\nabla u|^2 + \lambda |u|^2 \right) \, dx.
\end{equation}

Differentiating in time under homogeneous Dirichlet boundary conditions yields
\begin{align}
  \frac{dE_{\lambda}}{dt} &= -\int_{\Omega} \mu |\Delta u|^2 \, dx + \int_{\Omega} f u \, dx \\
                          &\le \frac{1}{4\mu} \|f\|_{L^2(\Omega)}^2 + \gamma E_{\lambda}(t).
\end{align}
\end{document}
`,
    ),
  },
  {
    id: 'multifile-project',
    name: 'Multi-file Project',
    description: 'Flattened multi-file manuscript with \\input sections, BibTeX references, and figure diffing.',
    defaultOptions: {
      graphicsMarkup: 'both',
      flatten: true,
    },
    oldProject: {
      mainFile: 'main.tex',
      files: [
        textFile(
          'main.tex',
          String.raw`\documentclass[11pt]{article}
\usepackage[T1]{fontenc}
\usepackage{amsmath}
\usepackage{graphicx}
\usepackage[numbers]{natbib}

\title{Multi-File Cavity Stabilization Report}
\author{A. Researcher \and L. Physicist}
\date{Draft 1}

\begin{document}
\maketitle

\input{sections/intro}
\input{sections/results}

\bibliographystyle{plainnat}
\bibliography{refs}
\end{document}
`,
        ),
        textFile(
          'sections/intro.tex',
          String.raw`\section{Introduction}
Large manuscripts are typically split across modular section files included
with \verb|\input|, following classic \LaTeX{} practice
\cite{knuth1984,lamport1994}.

With \texttt{--flatten} enabled, \texttt{difftexr} expands included chapters
before comparing revisions while keeping TeX diagnostics mapped back to the
exact source file and line number.
`,
        ),
        textFile(
          'sections/results.tex',
          String.raw`\section{Measured Performance}
Before enabling active feedback, the cavity transmission resonance in
Figure~\ref{fig:mf-spectrum} had a full width at half maximum of
$\Delta\nu = 14.2\,\mathrm{kHz}$.

\begin{figure}[h]
\centering
\includegraphics[width=0.45\linewidth]{figures/spectrum.png}
\caption{Cavity transmission spectrum included from \texttt{sections/results.tex}.}
\label{fig:mf-spectrum}
\end{figure}

Acoustic vibrations dominated the noise floor above $1\,\mathrm{kHz}$.
`,
        ),
        textFile('refs.bib', SHARED_REFS_BIB_OLD),
        binaryFile('figures/spectrum.png', SPECTRUM_OLD_PNG),
      ],
    },
    newProject: {
      mainFile: 'main.tex',
      files: [
        textFile(
          'main.tex',
          String.raw`\documentclass[11pt]{article}
\usepackage[T1]{fontenc}
\usepackage{amsmath}
\usepackage{graphicx}
\usepackage[numbers]{natbib}

\title{Multi-File Cavity Stabilization Report}
\author{A. Researcher \and L. Physicist}
\date{Revised Draft}

\begin{document}
\maketitle

\input{sections/intro}
\input{sections/results}

\bibliographystyle{plainnat}
\bibliography{refs}
\end{document}
`,
        ),
        textFile(
          'sections/intro.tex',
          String.raw`\section{Introduction}
Large scientific manuscripts are typically split across modular section files
included with \verb|\input|, following modern \LaTeX{} practice
\cite{knuth1984,mittelbach2023}.

With \texttt{--flatten} enabled, \texttt{difftexr} expands included chapters
before comparing revisions while keeping TeX diagnostics mapped back to the
exact source file and line number.
`,
        ),
        textFile(
          'sections/results.tex',
          String.raw`\section{Measured Performance}
After engaging the piezo servo lock, the cavity transmission resonance in
Figure~\ref{fig:mf-spectrum} narrowed to a full width at half maximum of
$\Delta\nu = 6.4\,\mathrm{kHz}$.

\begin{figure}[h]
\centering
\includegraphics[width=0.45\linewidth]{figures/spectrum.png}
\caption{Cavity transmission spectrum included from \texttt{sections/results.tex}.}
\label{fig:mf-spectrum}
\end{figure}

Active stabilization suppressed acoustic vibrations by more than $13\,\mathrm{dB}$.
`,
        ),
        textFile('refs.bib', SHARED_REFS_BIB_NEW),
        binaryFile('figures/spectrum.png', SPECTRUM_NEW_PNG),
      ],
    },
  },
  {
    id: 'tables-lists',
    name: 'Tables & Lists',
    description: 'Booktabs table cells and structured itemize/enumerate edits.',
    oldProject: singleFileProject(
      'main.tex',
      String.raw`\documentclass[11pt]{article}
\usepackage{booktabs}

\title{Benchmark Summary}
\date{}

\begin{document}
\maketitle

\section{Runtime Measurements}
Table~1 compares diff latency across three manuscript sizes on a single CPU core.

\begin{table}[h]
\centering
\begin{tabular}{lrr}
\toprule
Document & Lines & Time (ms) \\
\midrule
Short note & 120 & 18.4 \\
Conference paper & 850 & 142.0 \\
Full thesis & 4200 & 910.5 \\
\bottomrule
\end{tabular}
\caption{Measured diff latency for the baseline implementation.}
\end{table}

\section{Key Observations}
\begin{itemize}
  \item Startup overhead dominates small documents.
  \item Alignment time grows noticeably on heavily rewritten chapters.
\end{itemize}

\begin{enumerate}
  \item Lex the old and new files.
  \item Align matching paragraphs.
  \item Emit marked-up \LaTeX{}.
\end{enumerate}
\end{document}
`,
    ),
    newProject: singleFileProject(
      'main.tex',
      String.raw`\documentclass[11pt]{article}
\usepackage{booktabs}

\title{Benchmark Summary}
\date{}

\begin{document}
\maketitle

\section{Runtime Measurements}
Table~1 compares diff latency across four manuscript sizes compiled to WebAssembly.

\begin{table}[h]
\centering
\begin{tabular}{lrr}
\toprule
Document & Lines & Time (ms) \\
\midrule
Short note & 120 & 1.2 \\
Conference paper & 850 & 6.8 \\
Journal article & 1900 & 14.3 \\
Full thesis & 4200 & 38.5 \\
\bottomrule
\end{tabular}
\caption{Measured diff latency for \texttt{difftexr} in WebAssembly.}
\end{table}

\section{Key Observations}
\begin{itemize}
  \item Sub-millisecond parsing keeps small documents instantaneous.
  \item Bounded alignment budgets prevent worst-case stalls on rewritten chapters.
  \item Output compiles cleanly with standard \texttt{pdflatex}.
\end{itemize}

\begin{enumerate}
  \item Lex and parse the old and new files.
  \item Align matching tokens with a time budget.
  \item Emit marked-up \LaTeX{} and a source line map.
\end{enumerate}
\end{document}
`,
    ),
  },
  {
    id: 'latex-fragment',
    name: 'LaTeX Fragment',
    description: 'Bare fragment without \\begin{document}; auto-wrapped for PDF preview.',
    oldProject: singleFileProject(
      'fragment.tex',
      String.raw`\section*{Experimental Notes}
We measured the optical cavity linewidth at room temperature ($T = 295\,\mathrm{K}$)
using a tunable diode laser. The observed full width at half maximum was
$\Delta\nu = 14.2\,\mathrm{kHz}$, limited by acoustic vibration on the optical table.

Repeating the scan with passive isolation reduced low-frequency drift by a factor
of two.
`,
    ),
    newProject: singleFileProject(
      'fragment.tex',
      String.raw`\section*{Experimental Notes}
We measured the optical cavity linewidth at room temperature ($T = 296\,\mathrm{K}$)
using a phase-locked diode laser. The observed full width at half maximum was
$\Delta\nu = 8.6\,\mathrm{kHz}$, primarily limited by thermal coating noise rather
than acoustic vibration on the optical table.

Repeating the scan with active piezo stabilization reduced low-frequency drift
by an order of magnitude.
`,
    ),
  },
];
