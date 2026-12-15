import type { DemoPreset } from './types';

export const DEMO_PRESETS: DemoPreset[] = [
  {
    id: 'prose-title',
    name: 'Prose & Title',
    description: 'Article title, abstract, emphasis, and paragraph edits.',
    oldTex: String.raw`\documentclass[11pt]{article}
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
    newTex: String.raw`\documentclass[11pt]{article}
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
milliseconds—fast enough for live browser previews while preserving the
author's original typography.
\end{document}
`,
  },
  {
    id: 'fine-math',
    name: 'Fine Math Diff',
    description: 'Term-by-term equation changes with \\cancel markup.',
    defaultOptions: {
      mathMarkup: 'fine',
    },
    oldTex: String.raw`\documentclass[11pt]{article}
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
    newTex: String.raw`\documentclass[11pt]{article}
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
  },
  {
    id: 'tables-lists',
    name: 'Tables & Lists',
    description: 'Booktabs table cells and structured itemize/enumerate edits.',
    oldTex: String.raw`\documentclass[11pt]{article}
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
    newTex: String.raw`\documentclass[11pt]{article}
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
  },
  {
    id: 'hyperlinks-refs',
    name: 'Hyperlinks & Cross-refs',
    description: 'Hyperref links, labels, and cross-references resolved across passes.',
    oldTex: String.raw`\documentclass[11pt]{article}
\usepackage{amsmath}
\usepackage[colorlinks=true,linkcolor=blue,urlcolor=blue]{hyperref}

\title{Cross-References and Links}
\date{}

\begin{document}
\maketitle

\section{Overview}\label{sec:overview}
As shown in Section~\ref{sec:method}, the update rule in
Equation~\eqref{eq:step} converges in a finite number of iterations.
Source code is available at \url{https://example.org/project}.

\section{Method}\label{sec:method}
We advance the iterate $x_k$ according to
\begin{equation}\label{eq:step}
  x_{k+1} = x_k - \eta \nabla F(x_k).
\end{equation}
Return to Section~\ref{sec:overview} for background motivation.
\end{document}
`,
    newTex: String.raw`\documentclass[11pt]{article}
\usepackage{amsmath}
\usepackage[colorlinks=true,linkcolor=blue,urlcolor=blue]{hyperref}

\title{Cross-References and Live Links}
\date{}

\begin{document}
\maketitle

\section{Overview}\label{sec:overview}
As proved in Section~\ref{sec:method}, the damped update rule in
Equation~\eqref{eq:step} converges linearly under standard smoothness
assumptions. Documentation is hosted at
\href{https://example.org/difftexr}{the project homepage}.

\section{Method}\label{sec:method}
We advance the iterate $x_k$ using a momentum-stabilized step:
\begin{equation}\label{eq:step}
  x_{k+1} = x_k - \eta_k \nabla F(x_k) + \beta (x_k - x_{k-1}).
\end{equation}
See Section~\ref{sec:overview} for notation and Section~\ref{sec:summary}
for closing remarks.

\section{Summary}\label{sec:summary}
Multiple \LaTeX{} passes ensure every reference resolves without warning.
\end{document}
`,
  },
  {
    id: 'latex-fragment',
    name: 'LaTeX Fragment',
    description: 'Bare fragment without \\begin{document}; auto-wrapped for PDF preview.',
    oldTex: String.raw`\section*{Experimental Notes}
We measured the optical cavity linewidth at room temperature ($T = 295\,\mathrm{K}$)
using a tunable diode laser. The observed full width at half maximum was
$\Delta\nu = 14.2\,\mathrm{kHz}$, limited by acoustic vibration on the optical table.

Repeating the scan with passive isolation reduced low-frequency drift by a factor
of two.
`,
    newTex: String.raw`\section*{Experimental Notes}
We measured the optical cavity linewidth at room temperature ($T = 296\,\mathrm{K}$)
using a phase-locked diode laser. The observed full width at half maximum was
$\Delta\nu = 8.6\,\mathrm{kHz}$, primarily limited by thermal coating noise rather
than acoustic vibration on the optical table.

Repeating the scan with active piezo stabilization reduced low-frequency drift
by an order of magnitude.
`,
  },
];
