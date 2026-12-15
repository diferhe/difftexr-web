<script lang="ts">
  import type { Diagnostic } from '../lib/types';

  interface Props {
    open: boolean;
    diagnostics: Diagnostic[];
    rewrittenLog: string;
    rawLog: string;
    ontoggleOpen: () => void;
    onjumpToLine: (line: number) => void;
  }

  let {
    open,
    diagnostics,
    rewrittenLog,
    rawLog,
    ontoggleOpen,
    onjumpToLine,
  }: Props = $props();

  let activeTab = $state<'diagnostics' | 'log'>('diagnostics');
  let logMode = $state<'rewritten' | 'raw'>('rewritten');

  let errorCount = $derived(diagnostics.filter((d) => d.severity === 'error').length);
  let warningCount = $derived(diagnostics.filter((d) => d.severity === 'warning').length);
  let displayedLog = $derived(logMode === 'rewritten' ? rewrittenLog : rawLog);
</script>

<section
  class="diagnostics-panel"
  class:expanded={open}
  data-testid="diagnostics-panel"
  aria-label="TeX Diagnostics and Log"
>
  <div class="diag-bar">
    <button
      type="button"
      class="diag-toggle-btn"
      aria-expanded={open}
      data-testid="diagnostics-toggle-btn"
      onclick={ontoggleOpen}
    >
      <span class="chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
      <span class="diag-heading">Diagnostics &amp; TeX Log</span>

      {#if errorCount > 0}
        <span class="pill err" data-testid="diagnostics-error-count">
          {errorCount} {errorCount === 1 ? 'error' : 'errors'}
        </span>
      {/if}
      {#if warningCount > 0}
        <span class="pill warn" data-testid="diagnostics-warning-count">
          {warningCount} {warningCount === 1 ? 'warning' : 'warnings'}
        </span>
      {/if}
      {#if errorCount === 0 && warningCount === 0}
        <span class="pill ok" data-testid="diagnostics-clean-badge">0 errors</span>
      {/if}
    </button>

    {#if open}
      <div class="diag-tabs">
        <div class="seg-group" role="tablist" aria-label="Diagnostics view">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'diagnostics'}
            class="ctrl-btn compact"
            class:active={activeTab === 'diagnostics'}
            data-testid="diag-tab-issues"
            onclick={() => (activeTab = 'diagnostics')}
          >
            Issues ({diagnostics.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'log'}
            class="ctrl-btn compact"
            class:active={activeTab === 'log'}
            data-testid="diag-tab-log"
            onclick={() => (activeTab = 'log')}
          >
            TeX Log
          </button>
        </div>

        {#if activeTab === 'log'}
          <div class="seg-group" aria-label="Log line-number mapping">
            <button
              type="button"
              class="ctrl-btn compact"
              class:active={logMode === 'rewritten'}
              data-testid="log-mode-rewritten"
              title="Line numbers rewritten by difftexr to point at new.tex"
              onclick={() => (logMode = 'rewritten')}
            >
              Mapped to new.tex
            </button>
            <button
              type="button"
              class="ctrl-btn compact"
              class:active={logMode === 'raw'}
              data-testid="log-mode-raw"
              title="Unmodified pdflatex/xelatex log pointing at diff.tex"
              onclick={() => (logMode = 'raw')}
            >
              Raw diff.log
            </button>
          </div>
        {/if}
      </div>
    {/if}
  </div>

  {#if open}
    <div class="diag-body">
      {#if activeTab === 'diagnostics'}
        {#if diagnostics.length === 0}
          <div class="diag-empty">
            No TeX errors or warnings reported in the latest compilation.
          </div>
        {:else}
          <ul class="diag-list" data-testid="diagnostics-list">
            {#each diagnostics as diag, idx (idx)}
              <li class="diag-item">
                {#if diag.line !== null}
                  <button
                    type="button"
                    class="diag-row clickable"
                    data-testid="diagnostic-jump-btn"
                    data-line={diag.line}
                    title={`Jump to New .tex line ${diag.line}`}
                    onclick={() => {
                      if (diag.line !== null) {
                        onjumpToLine(diag.line);
                      }
                    }}
                  >
                    <span class="pill" class:err={diag.severity === 'error'} class:warn={diag.severity === 'warning'}>
                      {diag.severity === 'error' ? 'ERROR' : 'WARN'}
                    </span>
                    <span class="diag-loc mono">new.tex:{diag.line}</span>
                    <span class="diag-msg">{diag.message}</span>
                    <span class="jump-hint mono">Jump →</span>
                  </button>
                {:else}
                  <div class="diag-row">
                    <span class="pill" class:err={diag.severity === 'error'} class:warn={diag.severity === 'warning'}>
                      {diag.severity === 'error' ? 'ERROR' : 'WARN'}
                    </span>
                    <span class="diag-loc mono">diff.tex</span>
                    <span class="diag-msg">{diag.message}</span>
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      {:else}
        <pre class="log-viewer mono" data-testid="tex-log-output">{displayedLog || 'No TeX log captured yet.'}</pre>
      {/if}
    </div>
  {/if}
</section>

<style>
  .diagnostics-panel {
    background: var(--surface);
    border-top: 1px solid var(--rule);
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
  }

  .diagnostics-panel.expanded {
    height: 215px;
    max-height: 38vh;
  }

  .diag-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    height: 34px;
    padding: 0 12px;
    background: var(--bg);
    flex-shrink: 0;
  }

  .diagnostics-panel.expanded .diag-bar {
    border-bottom: 1px solid var(--rule);
  }

  .diag-toggle-btn {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    border: none;
    background: transparent;
    padding: 4px 0;
    cursor: pointer;
    color: var(--fg);
    font-weight: 600;
    font-size: 12.5px;
  }

  .diag-toggle-btn:focus-visible {
    outline: 2px solid var(--bar);
    outline-offset: 2px;
    border-radius: 4px;
  }

  .chevron {
    font-size: 12px;
    color: var(--muted);
    width: 10px;
  }

  .diag-tabs,
  .seg-group {
    display: flex;
    align-items: center;
    gap: 5px;
  }

  .ctrl-btn.compact {
    height: 23px;
    padding: 0 8px;
    font-size: 11.5px;
  }

  .diag-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }

  .diag-empty {
    padding: 16px 14px;
    font-size: 12.5px;
    color: var(--muted);
  }

  .diag-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .diag-item {
    border-bottom: 1px solid var(--rule);
  }

  .diag-row {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 12px;
    text-align: left;
    border: none;
    background: transparent;
    font-size: 12.5px;
    color: var(--fg);
  }

  .diag-row.clickable {
    cursor: pointer;
  }

  .diag-row.clickable:hover {
    background: var(--surface-2);
  }

  .diag-loc {
    font-size: 12px;
    color: var(--bar);
    white-space: nowrap;
    min-width: 84px;
  }

  .diag-msg {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .jump-hint {
    font-size: 11.5px;
    color: var(--muted);
    white-space: nowrap;
  }

  .log-viewer {
    margin: 0;
    padding: 10px 12px;
    font-size: 12px;
    line-height: 1.48;
    color: var(--fg-2);
    white-space: pre-wrap;
    word-break: break-word;
  }
</style>
