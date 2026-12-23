<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-wordmark-dark.svg" />
  <img src="assets/logo-wordmark-light.svg" alt="difftexr" height="44" />
</picture>

# difftexr web demo

[Open the browser demo](https://diferhe.github.io/difftexr-web/).

The first visit downloads about 395 MB of assets.

The demo uses difftexr 0.1.0-rc.1.

This repository contains a browser-only web demo for
[difftexr](https://github.com/diferhe/difftexr). It compares two
versions of a LaTeX document or multi-file project with difftexr compiled to
WebAssembly (`crates/difftexr-wasm`) and compiles the marked-up output to PDF
in the browser with [texlyre-busytex](https://www.npmjs.com/package/texlyre-busytex).
There is no backend server: every file, diff, and compilation stays in your
browser.

## Setup and commands

The flake provides a development shell with Rust, `lld`, `wasm-bindgen-cli`,
`wasm-pack`, `binaryen`, and Node.js:

```sh
nix develop
```

Without Nix, you need Node.js, Rust with the `wasm32-unknown-unknown` target,
and `wasm-bindgen-cli` matching the version pinned in
`crates/difftexr-wasm/Cargo.toml` (`0.2.130`).

From a clean checkout, install dependencies, build the WebAssembly bindings,
and download the TeX Live assets:

```sh
npm ci
npm run build:wasm
npm run download-assets
```

To build against a local `difftexr` checkout instead of the upstream git
dependency, add a gitignored `.cargo/config.toml` override:

```toml
[patch."https://github.com/diferhe/difftexr"]
difftexr = { path = "../difftex" }
```

Available scripts (run from the repository root):

- `npm run build:hook`: bundle `src/worker/busytex-hook/` into
  `public/busytex-aux-capture.js` (runs automatically before `dev`, `build`,
  `test`, `test:parity`, and `test:all`).
- `npm run dev`: build the BusyTeX worker hook and start the Vite development
  server on localhost.
- `npm run dev -- --host 0.0.0.0`: expose the development server on your local
  network.
- `npm run test`: build the BusyTeX worker hook and run the Node unit tests for
  archive unpacking, path limits, bibliography merging, SyncTeX parsing, PDF text
  extraction, Live Preview, and preamble acceleration (`scripts/tests/*.test.mjs`).
- `npm run check`: run `svelte-check` and TypeScript type-checking.
- `npm run check:assets`: verify that the generated WASM bindings and BusyTeX
  runtime files exist and are non-empty.
- `npm run build`: run `build:hook` and `check:assets`, then build the static
  bundle into `dist/`. Set `DIFFTEXR_SKIP_ASSET_CHECK=1` to build without
  downloading the BusyTeX assets (for example, in CI).
- `npm run build:pages`: build the static bundle and package its BusyTeX
  assets for GitHub Pages. The browser streams the full TeX Live package
  from smaller files within the Pages site.
- `npm run preview`: serve the built `dist/` bundle locally.

## Asset footprint and manifest check

Both `public/core/` and `src/lib/difftexr-wasm/` are ignored by git
and generated locally:

- `src/lib/difftexr-wasm/` (from `npm run build:wasm`): 836 KiB total
  (`difftexr_wasm_bg.wasm` is 802 KiB; `difftexr_wasm.js` is 21 KiB).
- `public/core/busytex/` (from `npm run download-assets`): 686 MiB total on
  disk. The largest files are:
  - `texlive-extra.data` (326 MiB) — preloaded by the demo at startup; it is a
    superset of `texlive-basic` and `texlive-recommended`
  - `texlive-recommended.data` (192 MiB) and `texlive-basic.data` (89 MiB)
  - `busytex.wasm` (32 MiB)
  - `biber.data` (21 MiB) and `biber.wasm` (9.2 MiB)
  - `texlive-extra.js` (7.1 MiB)

Before each production build, `scripts/check-assets.mjs` checks that all
required files exist and are non-empty:

- `src/lib/difftexr-wasm/`: `difftexr_wasm.js`, `difftexr_wasm_bg.wasm`
- `public/core/busytex/`: `busytex.js`, `busytex.wasm`, `busytex_worker.js`,
  `busytex_pipeline.js`, `busytex_biber.js`, `biber.js`, `biber.wasm`,
  `biber.data`, `texlive-extra.js`, `texlive-extra.data`

Set `DIFFTEXR_SKIP_ASSET_CHECK=1` to skip this check.

## Static hosting

`npm run build` outputs a static site in `dist/` that needs no server-side
code:

- **Relative base path**: `vite.config.ts` sets `base: './'`, so the same build
  works at a domain root or under a subpath (such as GitHub Pages).
- **MIME types**: configure your static host to serve `.wasm` as
  `application/wasm`, `.js` as `text/javascript`, and `.data` as
  `application/octet-stream`.
- **No COOP/COEP headers required**: the bundled BusyTeX build runs
  single-threaded inside a Web Worker and does not use `SharedArrayBuffer`, so
  `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` headers are
  not needed.
- **Privacy**: the app sends no telemetry and never uploads documents or images
  to a server.

## Features and limits

- **TeX engines**: compiles with `pdflatex` or `xelatex`.
- **Bibliography support**: choose `auto`, `bibtex8`, `biber`, or `none`.
  - In `auto` mode, the demo strips `%` comments from reachable `.tex` files
    and chooses `biber` for `biblatex` (unless `backend=bibtex`, `bibtex8`, or
    `bibtexu` is set), or `bibtex8` for `\bibliography{...}` when at least one
    citation command is present.
  - Prebuilt `.bbl` files are preserved and staged alongside the diff output
    when no `.bib` file is present or when the backend is set to `none`.
  - **Old-key supplementation**: if a citation key was removed from the revised
    `.bib` file so that it appears only in deleted diff text, the demo copies
    the missing entry and any `@string` definitions that it uses from the old
    `.bib` file into the staged copy for compilation, without modifying your
    files in the editor.
  - **Distinct `.bib` basenames under Biber**: BusyTeX's Biber worker stages
    `.bib` inputs by basename, so active `.bib` files in a Biber build must
    have distinct basenames (ignoring letter case). If two active `.bib` files
    share a basename, such as `a/refs.bib` and `b/refs.bib`, compilation stops
    with an error naming the colliding files.
- **Graphics diffing**: `--graphics-markup` (`new-only`, `both`, `none`)
  compares image files by their contents using BLAKE3 hashing. With `both`,
  changed images are shown next to their crossed-out old versions, and the old
  images are copied into a collision-free `difftexr-old-images/` directory for
  compilation and `.zip` export.
- **Multi-file projects and archives**: upload or drag and drop `.zip`, `.tar`,
  `.tar.gz`, and `.tgz` archives, project folders, or individual `.tex`,
  `.bib`, `.bbl`, `.sty`, `.cls`, and image files. Common build outputs and OS
  metadata files (such as `.aux`, `.log`, `.synctex.gz`, `__MACOSX`, and
  `.git`) are skipped on import.
- **SyncTeX**: BusyTeX compiles with `-synctex=1`, and difftexr in WebAssembly
  rewrites the SyncTeX data back to the `New .tex` files (including
  `--flatten` projects and wrapped fragments). Because the bundled BusyTeX
  pipeline passes `-synctex=1` rather than `-synctex=5`, PDF XForms defined via
  `\pdfxform` / `\pdfrefxform` sync to their placement line rather than inside
  the form definition (though the SyncTeX parser also resolves nested
  `SyncTeX Version:5` form blocks when present). From `New .tex` or `Diff
  Source`, click **Sync → PDF**, press `Ctrl/Cmd+Click`, or press
  `Alt+Shift+J` to jump to the matching spot in the PDF. From the PDF,
  press `Ctrl/Cmd+Click`, `Enter` or `Space` on a focused page, or use **Sync → Source** to jump back to the source line.
- **Live Preview & Compilation Acceleration**: turn on **Live** in the toolbar
  for fast updates as you type. Across both regular builds and Live Preview
  (for `pdflatex` and `xelatex`), the worker reuses its initial WebAssembly
  memory snapshot across compilations instead of copying the heap on every
  compile, and final builds run another pass whenever auxiliary files
  (`.aux`, `.toc`, `.out`, etc.) change or rerun warnings remain, stopping once
  they stabilize. During **Live** edits, when cached auxiliary files (`.aux`, `.bbl`,
  `.toc`) exist for the current project, BusyTeX runs a single fast pass and
  swaps offscreen-rendered canvases without clearing the page. For `pdflatex`,
  the worker also builds a precompiled `.fmt` dump of safe, self-contained
  preambles (verified against recorder-tracked project dependencies before
  reuse, falling back to a standard compile automatically if needed). If
  cross-references, sections, or citations change, a full finalize build runs
  automatically after a short pause. While **Live** is active, **Follow** keeps
  the preview near your `New .tex` cursor via SyncTeX without jumping if the
  line is already in view. If you introduce a TeX error while typing, the
  previous PDF stays visible with a clickable status pill instead of opening the
  diagnostics drawer.

Enforced project and archive limits:

| Limit | Value |
| --- | --- |
| Compressed archive size | 50 MiB |
| Expanded or total project size | 50 MiB |
| Single file size | 25 MiB |
| Files per project | 500 |
| Path length (UTF-8) | 512 bytes |
| Path nesting depth | 32 segments |
| Flattened source size | 16 MiB |

Text files with known extensions (`.tex`, `.bib`, `.bbl`, `.sty`, and similar)
must be valid UTF-8 with no NUL bytes. Absolute paths, Windows drive prefixes,
`..` traversal, ASCII control characters, duplicate paths, and conflicts
between file and directory names are rejected.
