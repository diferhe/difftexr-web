<script lang="ts">
  import type {
    BibBackend,
    BusyTexStage,
    CitationMarkup,
    DemoPreset,
    DiffOptions,
    DiffStyle,
    EngineKind,
    GraphicsMarkup,
    MathMarkup,
  } from '../lib/types';

  interface Props {
    presets: DemoPreset[];
    selectedPresetId: string;
    options: DiffOptions;
    wasmVersion: string | null;
    isDiffing: boolean;
    diffError: string | null;
    diffMs: number | null;
    compileMs: number | null;
    busyTexStage: BusyTexStage;
    isCompiling: boolean;
    engine: EngineKind;
    supportedEngines: EngineKind[];
    bibBackend: BibBackend;
    autoCompile: boolean;
    livePreview: boolean;
    isDraftPdf?: boolean;
    usedPrecompiledPreamble?: boolean;
    canDownloadTex: boolean;
    canDownloadZip: boolean;
    canDownloadPdf: boolean;
    isPdfStale: boolean;
    theme: 'light' | 'dark';
    onselectPreset: (presetId: string) => void;
    onupdateOption: <K extends keyof DiffOptions>(key: K, value: DiffOptions[K]) => void;
    onselectEngine: (engine: EngineKind) => void;
    onselectBibBackend: (backend: BibBackend) => void;
    ontoggleAutoCompile: (enabled: boolean) => void;
    ontoggleLivePreview: (enabled: boolean) => void;
    oncompile: () => void;
    oncancelCompile: () => void;
    ondownloadTex: () => void;
    ondownloadZip: () => void;
    ondownloadPdf: () => void;
    ontoggleTheme: () => void;
  }

  let {
    presets,
    selectedPresetId,
    options,
    wasmVersion,
    isDiffing,
    diffError,
    diffMs,
    compileMs,
    busyTexStage,
    isCompiling,
    engine,
    supportedEngines,
    bibBackend,
    autoCompile,
    livePreview,
    isDraftPdf = false,
    usedPrecompiledPreamble = false,
    canDownloadTex,
    canDownloadZip,
    canDownloadPdf,
    isPdfStale,
    theme,
    onselectPreset,
    onupdateOption,
    onselectEngine,
    onselectBibBackend,
    ontoggleAutoCompile,
    ontoggleLivePreview,
    oncompile,
    oncancelCompile,
    ondownloadTex,
    ondownloadZip,
    ondownloadPdf,
    ontoggleTheme,
  }: Props = $props();

  const XCOLOR_SWATCHES: Record<string, string> = {
    blue: '#2a78d6',
    red: '#c93b2b',
    teal: '#0d8078',
    olive: '#6b7d1e',
    orange: '#d96b1f',
    purple: '#7c3aed',
    magenta: '#c026d3',
    cyan: '#0891b2',
    green: '#1d7a46',
    brown: '#7c4a2d',
    violet: '#6d28d9',
    darkgray: '#4a515c',
    gray: '#7b828d',
    black: '#14171c',
  };

  function resolveSwatchColor(raw: string, fallback: string): string {
    const trimmed = raw.trim();
    const htmlMatch = /^HTML:([0-9a-fA-F]{6})$/.exec(trimmed);
    if (htmlMatch) {
      return `#${htmlMatch[1]}`;
    }
    const baseName = trimmed.split('!')[0]?.toLowerCase() ?? '';
    return XCOLOR_SWATCHES[baseName] ?? fallback;
  }

  function formatTiming(ms: number): string {
    if (ms >= 1000) {
      return `${(ms / 1000).toFixed(2)} s`;
    }
    if (ms >= 100) {
      return `${Math.round(ms)} ms`;
    }
    return `${ms.toFixed(1)} ms`;
  }

  const ADD_PRESETS = [
    { value: 'blue', hex: '#2a78d6', label: 'blue' },
    { value: 'teal', hex: '#0d8078', label: 'teal' },
    { value: 'HTML:1d7a46', hex: '#1d7a46', label: 'HTML:1d7a46' },
  ] as const;

  const DEL_PRESETS = [
    { value: 'red', hex: '#c93b2b', label: 'red' },
    { value: 'orange', hex: '#d96b1f', label: 'orange' },
    { value: 'HTML:7c3aed', hex: '#7c3aed', label: 'HTML:7c3aed' },
  ] as const;

  let selectedPreset = $derived(presets.find((p) => p.id === selectedPresetId));
  let isAddColorError = $derived(Boolean(diffError && /addColou?r/i.test(diffError)));
  let isDelColorError = $derived(Boolean(diffError && /delColou?r/i.test(diffError)));
  let addSwatch = $derived(resolveSwatchColor(options.addColor, '#2a78d6'));
  let delSwatch = $derived(resolveSwatchColor(options.delColor, '#c93b2b'));
</script>

<header class="toolbar" data-testid="toolbar">
  <div class="toolbar-row primary-row">
    <div class="brand-group">
      <span class="brand-lockup">
        <svg
          class="brand-mark"
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 64 64"
          width="24"
          height="24"
          aria-hidden="true"
        >
          <rect
            x="2"
            y="2"
            width="60"
            height="60"
            rx="14"
            fill="var(--brand-tile-bg)"
            stroke="var(--brand-tile-border)"
            stroke-width="2"
          />
          <defs>
            <mask id="toolbar-dt-cut">
              <rect x="-10" y="-10" width="84" height="84" fill="white" />
              <rect
                x="4"
                y="30.6"
                width="26.5"
                height="6.8"
                rx="3.4"
                transform="rotate(-12 17 34)"
                fill="black"
              />
            </mask>
          </defs>
          <g transform="translate(32 32) scale(0.78) translate(-32 -34.5)">
            <g mask="url(#toolbar-dt-cut)">
              <path
                d="M 21.5 11.5 L 27.5 11.5 L 27.5 43.5 L 22 43.5 L 22 40.5 C 19.8 43.2 16.5 44.3 13.5 43.8 C 8.5 42.8 6.5 38.2 6.5 33.2 C 6.5 27.8 9.2 23.2 14.2 22.4 C 17.4 21.9 20.1 22.9 22 25.0 L 22 15.2 L 19.2 15.2 Z M 22 29.2 C 20.4 27.0 18.2 26.2 16.0 26.6 C 13.0 27.1 11.7 29.7 11.7 33.2 C 11.7 36.8 13.1 39.6 16.3 39.8 C 18.8 39.9 20.8 38.5 22 36.4 Z"
                fill="var(--brand-del)"
                fill-rule="evenodd"
              />
            </g>
            <rect
              x="5"
              y="32"
              width="24.5"
              height="4"
              rx="2"
              transform="rotate(-12 17 34)"
              fill="var(--brand-del)"
            />
            <path
              d="M 32.5 17.5 L 57.5 17.5 L 57.5 25.2 L 54.0 25.2 L 52.8 22.0 L 47.7 22.0 L 47.7 45.2 L 51.4 45.2 L 51.4 49.0 L 38.6 49.0 L 38.6 45.2 L 42.3 45.2 L 42.3 22.0 L 37.2 22.0 L 36.0 25.2 L 32.5 25.2 Z"
              fill="var(--fg)"
            />
            <path
              d="M 32.5 55.2 C 34.71 51.4 36.42 51.4 38.63 55.2 C 40.83 59 42.55 59 44.75 55.2 C 46.96 51.4 48.67 51.4 50.88 55.2 C 53.08 59 54.8 59 57 55.2"
              fill="none"
              stroke="var(--bar)"
              stroke-width="4.1"
              stroke-linecap="round"
            />
          </g>
        </svg>
        <span class="brand-name"
          >diff<span class="brand-tex">tex</span><span class="brand-r">r</span></span
        >
      </span>
      <span
        class="pill wasm-badge"
        class:ok={!diffError}
        class:err={Boolean(diffError)}
        class:busy={isDiffing}
        title={wasmVersion ? `difftexr ${wasmVersion} running in WebAssembly` : 'difftexr WebAssembly worker'}
        data-testid="wasm-badge"
      >
        {wasmVersion ? `WASM ${wasmVersion}` : 'WASM'}
      </span>

      <label class="field-inline">
        <span class="field-label">Preset</span>
        <select
          class="ctrl-select"
          aria-label="Preset"
          data-testid="preset-select"
          title={selectedPreset?.description ??
            (selectedPresetId === 'custom'
              ? 'Custom edited or uploaded project'
              : 'Choose a built-in LaTeX example')}
          value={selectedPresetId}
          onchange={(e) => onselectPreset((e.currentTarget as HTMLSelectElement).value)}
        >
          {#if selectedPresetId === 'custom'}
            <option value="custom" disabled>Custom project</option>
          {/if}
          {#each presets as preset (preset.id)}
            <option value={preset.id}>{preset.name}</option>
          {/each}
        </select>
      </label>
    </div>

    <div class="actions-group">
      <div class="timings-group" data-testid="timing-pills">
        {#if diffMs !== null}
          <span class="pill timing-pill timing-diff" title="Time for difftexr WASM comparison">
            diff {formatTiming(diffMs)}
          </span>
        {/if}
        {#if compileMs !== null}
          <span
            class="pill timing-pill timing-pdf"
            title={isDraftPdf
              ? usedPrecompiledPreamble
                ? 'Time for BusyTeX single-pass draft update using a precompiled preamble .fmt (full build runs when typing pauses)'
                : 'Time for BusyTeX single-pass draft update (full build runs when typing pauses)'
              : usedPrecompiledPreamble
                ? 'Time for BusyTeX PDF compilation using a precompiled preamble .fmt'
                : 'Time for BusyTeX PDF compilation'}
          >
            pdf {formatTiming(compileMs)}{#if usedPrecompiledPreamble}<span class="fmt-tag" data-testid="pdf-fmt-tag"> · fmt</span>{/if}{#if isDraftPdf}<span class="draft-tag" data-testid="pdf-draft-tag"> · draft</span>{/if}
          </span>
        {/if}
      </div>

      {#if supportedEngines.length > 1}
        <label class="field-inline">
          <span class="field-label">Engine</span>
          <select
            class="ctrl-select"
            aria-label="TeX Engine"
            data-testid="engine-select"
            value={engine}
            onchange={(e) => onselectEngine((e.currentTarget as HTMLSelectElement).value as EngineKind)}
          >
            {#each supportedEngines as eng (eng)}
              <option value={eng}>{eng}</option>
            {/each}
          </select>
        </label>
      {/if}

      <label class="field-inline">
        <span class="field-label">Bib</span>
        <select
          class="ctrl-select"
          aria-label="Bibliography backend"
          data-testid="bib-backend-select"
          title="Bibliography processor for PDF compilation"
          value={bibBackend}
          onchange={(e) =>
            onselectBibBackend((e.currentTarget as HTMLSelectElement).value as BibBackend)}
        >
          <option value="auto">auto</option>
          <option value="bibtex8">bibtex8</option>
          <option value="biber">biber</option>
          <option value="none">none</option>
        </select>
      </label>

      <label class="auto-toggle" title="Automatically recompile PDF after edits">
        <input
          type="checkbox"
          checked={autoCompile}
          data-testid="auto-compile-toggle"
          onchange={(e) => ontoggleAutoCompile((e.currentTarget as HTMLInputElement).checked)}
        />
        <span>Auto PDF</span>
      </label>

      <button
        type="button"
        class="ctrl-btn compact live-toggle"
        class:active={livePreview}
        aria-pressed={livePreview}
        data-testid="live-preview-toggle"
        title="TeXpresso-style Live Preview: fast single-pass cached builds while typing, cursor following, and full finalization on pause"
        onclick={() => ontoggleLivePreview(!livePreview)}
      >
        <span class="live-dot" aria-hidden="true"></span>
        <span>Live</span>
      </button>

      <div class="compile-group">
        <button
          type="button"
          class="ctrl-btn compile-action-btn"
          class:primary={!isCompiling}
          class:compiling-cancel-btn={isCompiling}
          data-testid={isCompiling ? 'cancel-compile-btn' : 'compile-btn'}
          disabled={!isCompiling && busyTexStage === 'loading'}
          aria-label={isCompiling
            ? 'Cancel active TeX compilation'
            : busyTexStage === 'loading'
              ? 'Loading TeX engine'
              : 'Compile PDF'}
          title={isCompiling
            ? 'Compiling PDF — click to cancel active TeX compilation and reset worker'
            : busyTexStage === 'loading'
              ? 'Loading BusyTeX WebAssembly engine…'
              : 'Compile diff.tex to PDF'}
          onclick={isCompiling ? oncancelCompile : oncompile}
        >
          <span class="btn-sizer" aria-hidden="true">
            <span class="btn-spinner"></span>
            <span>Loading…</span>
          </span>
          <span class="btn-label">
            {#if isCompiling}
              <span class="btn-spinner" aria-hidden="true"></span>
              <span>Cancel</span>
            {:else if busyTexStage === 'loading'}
              <span class="btn-spinner" aria-hidden="true"></span>
              <span>Loading…</span>
            {:else}
              <span>Compile</span>
            {/if}
          </span>
        </button>
      </div>

      <div class="download-group">
        <button
          type="button"
          class="ctrl-btn"
          data-testid="download-tex-btn"
          disabled={!canDownloadTex}
          title="Download marked-up diff.tex"
          onclick={ondownloadTex}
        >
          ↓ diff.tex
        </button>
        <button
          type="button"
          class="ctrl-btn"
          data-testid="download-zip-btn"
          disabled={!canDownloadZip}
          title="Download compilable project .zip (diff source, revised files, and old graphics)"
          onclick={ondownloadZip}
        >
          ↓ project .zip
        </button>
        <button
          type="button"
          class="ctrl-btn download-pdf-btn"
          class:stale-pdf-btn={isPdfStale && canDownloadPdf}
          class:draft-pdf-btn={!isPdfStale && isDraftPdf && canDownloadPdf}
          data-testid="download-pdf-btn"
          disabled={!canDownloadPdf}
          aria-label={isPdfStale && canDownloadPdf
            ? 'Download diff.pdf (stale)'
            : !isPdfStale && isDraftPdf && canDownloadPdf
              ? 'Download diff.pdf (draft)'
              : 'Download diff.pdf'}
          title={isPdfStale && canDownloadPdf
            ? 'Download last compiled diff.pdf (out of date — click Compile to refresh)'
            : !isPdfStale && isDraftPdf && canDownloadPdf
              ? 'Download single-pass draft diff.pdf (not yet finalized — click Compile for full build)'
              : 'Download compiled diff.pdf'}
          onclick={ondownloadPdf}
        >
          <span>↓ diff.pdf</span>
          {#if isPdfStale && canDownloadPdf}
            <span
              class="pdf-status-dot stale-dot"
              data-testid="download-pdf-stale-badge"
              aria-hidden="true"
            ></span>
          {:else if isDraftPdf && canDownloadPdf}
            <span
              class="pdf-status-dot draft-dot"
              data-testid="download-pdf-draft-badge"
              aria-hidden="true"
            ></span>
          {/if}
        </button>
      </div>

      <button
        type="button"
        class="ctrl-btn"
        data-testid="theme-toggle-btn"
        aria-label="Toggle color theme"
        title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
        onclick={ontoggleTheme}
      >
        {theme === 'dark' ? '☀ Light' : '☾ Dark'}
      </button>
    </div>
  </div>

  <div class="toolbar-row options-row">
    <div class="options-controls">
      <label class="field-inline">
        <span class="field-label mono">--style</span>
        <select
          class="ctrl-select mono"
          aria-label="Style"
          data-testid="style-select"
          value={options.style}
          onchange={(e) =>
            onupdateOption('style', (e.currentTarget as HTMLSelectElement).value as DiffStyle)}
        >
          <option value="underline">underline</option>
          <option value="cfont">cfont</option>
        </select>
      </label>

      <label class="field-inline">
        <span class="field-label mono">--math-markup</span>
        <select
          class="ctrl-select mono"
          aria-label="Math markup"
          data-testid="math-markup-select"
          value={options.mathMarkup}
          onchange={(e) =>
            onupdateOption('mathMarkup', (e.currentTarget as HTMLSelectElement).value as MathMarkup)}
        >
          <option value="whole">whole</option>
          <option value="fine">fine</option>
        </select>
      </label>

      <label class="field-inline">
        <span class="field-label mono">--citation-markup</span>
        <select
          class="ctrl-select mono"
          aria-label="Citation markup"
          data-testid="citation-markup-select"
          value={options.citationMarkup}
          onchange={(e) =>
            onupdateOption(
              'citationMarkup',
              (e.currentTarget as HTMLSelectElement).value as CitationMarkup,
            )}
        >
          <option value="whole">whole</option>
          <option value="keys">keys</option>
          <option value="off">off</option>
        </select>
      </label>

      <label class="field-inline">
        <span class="field-label mono">--graphics-markup</span>
        <select
          class="ctrl-select mono"
          aria-label="Graphics markup"
          data-testid="graphics-markup-select"
          value={options.graphicsMarkup}
          onchange={(e) =>
            onupdateOption(
              'graphicsMarkup',
              (e.currentTarget as HTMLSelectElement).value as GraphicsMarkup,
            )}
        >
          <option value="new-only">new-only</option>
          <option value="both">both</option>
          <option value="none">none</option>
        </select>
      </label>

      <label
        class="auto-toggle flatten-toggle"
        title="Inline files included with \input, \include, and \subfile before comparing (--flatten)"
      >
        <input
          type="checkbox"
          checked={options.flatten}
          data-testid="flatten-toggle"
          onchange={(e) => onupdateOption('flatten', (e.currentTarget as HTMLInputElement).checked)}
        />
        <span class="mono">--flatten</span>
      </label>

      <div class="field-inline">
        <label class="field-inline">
          <span class="field-label mono">--add-color</span>
          <span class="color-input-wrap">
            <span class="color-dot" style:background={addSwatch} aria-hidden="true"></span>
            <input
              type="text"
              list="difftexr-add-colors"
              class="ctrl-input mono-input color-text-input"
              class:invalid={isAddColorError}
              aria-label="Add color"
              data-testid="add-color-input"
              spellcheck="false"
              placeholder="blue or HTML:1f77b4"
              value={options.addColor}
              oninput={(e) => onupdateOption('addColor', (e.currentTarget as HTMLInputElement).value)}
            />
          </span>
        </label>
        <div class="swatch-presets" role="group" aria-label="Add color presets">
          {#each ADD_PRESETS as p (p.value)}
            <button
              type="button"
              class="swatch-btn"
              class:selected={options.addColor === p.value}
              aria-pressed={options.addColor === p.value}
              style:background={p.hex}
              title={`Set --add-color to ${p.label}`}
              aria-label={`Add color preset ${p.label}`}
              onclick={() => onupdateOption('addColor', p.value)}
            ></button>
          {/each}
        </div>
      </div>

      <datalist id="difftexr-add-colors">
        <option value="blue"></option>
        <option value="teal"></option>
        <option value="olive"></option>
        <option value="blue!70!black"></option>
        <option value="HTML:1f77b4"></option>
        <option value="HTML:1d7a46"></option>
      </datalist>

      <div class="field-inline">
        <label class="field-inline">
          <span class="field-label mono">--del-color</span>
          <span class="color-input-wrap">
            <span class="color-dot" style:background={delSwatch} aria-hidden="true"></span>
            <input
              type="text"
              list="difftexr-del-colors"
              class="ctrl-input mono-input color-text-input"
              class:invalid={isDelColorError}
              aria-label="Delete color"
              data-testid="del-color-input"
              spellcheck="false"
              placeholder="red or HTML:d62728"
              value={options.delColor}
              oninput={(e) => onupdateOption('delColor', (e.currentTarget as HTMLInputElement).value)}
            />
          </span>
        </label>
        <div class="swatch-presets" role="group" aria-label="Delete color presets">
          {#each DEL_PRESETS as p (p.value)}
            <button
              type="button"
              class="swatch-btn"
              class:selected={options.delColor === p.value}
              aria-pressed={options.delColor === p.value}
              style:background={p.hex}
              title={`Set --del-color to ${p.label}`}
              aria-label={`Delete color preset ${p.label}`}
              onclick={() => onupdateOption('delColor', p.value)}
            ></button>
          {/each}
        </div>
      </div>

      <datalist id="difftexr-del-colors">
        <option value="red"></option>
        <option value="orange"></option>
        <option value="purple"></option>
        <option value="red!70!black"></option>
        <option value="HTML:d62728"></option>
        <option value="HTML:b4441f"></option>
      </datalist>
    </div>

    {#if diffError}
      <div class="diff-error-wrap" role="alert" data-testid="diff-error-badge">
        <span class="pill err">{diffError}</span>
      </div>
    {:else if selectedPreset?.description}
      <span class="preset-desc">{selectedPreset.description}</span>
    {/if}
  </div>
</header>

<style>
  .toolbar {
    background: var(--surface);
    border-bottom: 1px solid var(--rule);
    padding: 7px 12px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex-shrink: 0;
  }

  .toolbar-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px 14px;
    flex-wrap: wrap;
  }

  .brand-group,
  .actions-group,
  .options-controls,
  .timings-group,
  .compile-group,
  .download-group {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .options-controls {
    gap: 6px 10px;
  }

  .compile-group,
  .download-group {
    gap: 5px;
  }

  .brand-lockup {
    display: inline-flex;
    align-items: center;
    gap: 7px;
  }

  .brand-mark {
    display: block;
    flex-shrink: 0;
  }

  .brand-name {
    font-family: var(--font-data);
    font-size: 16.5px;
    font-weight: 700;
    letter-spacing: -0.025em;
    color: var(--fg);
  }

  .brand-tex {
    color: var(--bar);
  }

  .brand-r {
    color: var(--brand-rust);
  }

  .field-inline {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .field-label {
    font-size: 11.5px;
    color: var(--muted);
    white-space: nowrap;
  }

  .auto-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12.5px;
    color: var(--fg-2);
    cursor: pointer;
    user-select: none;
    padding: 0 4px;
  }

  .auto-toggle input {
    accent-color: var(--bar);
    margin: 0;
    cursor: pointer;
  }

  .live-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-weight: 500;
  }

  .live-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--muted);
    transition: background-color 0.15s ease, box-shadow 0.15s ease;
  }

  .live-toggle.active {
    border-color: var(--bar-base);
    background: var(--bar-soft, rgba(42, 120, 214, 0.12));
    color: var(--bar);
  }

  .live-toggle.active .live-dot {
    background: var(--ok, #1d7a46);
    box-shadow: 0 0 0 2px rgba(29, 122, 70, 0.22);
  }

  .draft-tag {
    color: var(--warn);
    font-weight: 600;
  }

  .fmt-tag {
    color: var(--ok, #1d7a46);
    font-weight: 600;
  }

  .flatten-toggle {
    height: 28px;
    padding: 0 8px;
    border: 1px solid var(--rule);
    border-radius: 6px;
    background: var(--surface);
    font-size: 11.75px;
    color: var(--fg);
  }

  .flatten-toggle:hover {
    background: var(--surface-2);
    border-color: var(--bar-base);
  }

  .wasm-badge {
    transition: opacity 0.12s ease;
  }

  .wasm-badge.busy {
    opacity: 0.72;
  }

  .timing-pill {
    justify-content: center;
  }

  .timing-diff {
    min-width: 11.5ch;
  }

  .timing-pdf {
    min-width: 11ch;
  }

  .compile-action-btn {
    display: inline-grid;
    place-items: center;
  }

  .compile-action-btn > .btn-sizer,
  .compile-action-btn > .btn-label {
    grid-area: 1 / 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    white-space: nowrap;
  }

  .compile-action-btn > .btn-sizer {
    visibility: hidden;
    pointer-events: none;
    user-select: none;
  }

  .btn-spinner {
    width: 10px;
    height: 10px;
    flex-shrink: 0;
    border: 1.5px solid currentColor;
    border-top-color: transparent;
    border-radius: 50%;
    animation: toolbar-spin 0.75s linear infinite;
  }

  @keyframes toolbar-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .btn-spinner {
      animation: none;
    }
  }

  .compiling-cancel-btn {
    border-color: var(--bar);
    background: var(--bar-soft);
    color: var(--bar);
  }

  .compiling-cancel-btn:hover:not(:disabled),
  .compiling-cancel-btn:focus-visible {
    border-color: var(--slower);
    background: var(--slower-soft);
    color: var(--slower);
  }

  .download-pdf-btn {
    position: relative;
  }

  .stale-pdf-btn,
  .draft-pdf-btn {
    border-color: var(--warn);
  }

  .pdf-status-dot {
    position: absolute;
    top: -3px;
    right: -3px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    box-shadow: 0 0 0 1.5px var(--surface);
    pointer-events: none;
  }

  .pdf-status-dot.stale-dot {
    background: var(--warn);
  }

  .pdf-status-dot.draft-dot {
    background: var(--surface);
    border: 1.5px solid var(--warn);
  }

  .color-input-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }

  .color-dot {
    position: absolute;
    left: 7px;
    width: 9px;
    height: 9px;
    border-radius: 50%;
    border: 1px solid rgba(0, 0, 0, 0.18);
    pointer-events: none;
  }

  .color-text-input {
    width: 112px;
    padding-left: 21px;
  }

  .swatch-presets {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .swatch-btn {
    width: 14px;
    height: 14px;
    padding: 0;
    border-radius: 50%;
    border: 1px solid rgba(0, 0, 0, 0.22);
    cursor: pointer;
    transition: transform 0.1s ease, box-shadow 0.1s ease;
  }

  .swatch-btn:hover {
    transform: scale(1.12);
  }

  .swatch-btn.selected {
    box-shadow: 0 0 0 2px var(--surface), 0 0 0 3.5px var(--fg);
  }

  .options-row {
    padding-top: 5px;
    border-top: 1px solid var(--rule);
  }

  .preset-desc {
    font-size: 12px;
    color: var(--muted);
    margin-left: auto;
  }

  .diff-error-wrap {
    margin-left: auto;
    max-width: 100%;
  }

  .diff-error-wrap .pill {
    white-space: normal;
    height: auto;
    min-height: 22px;
    padding: 2px 9px;
    line-height: 1.35;
  }
</style>
