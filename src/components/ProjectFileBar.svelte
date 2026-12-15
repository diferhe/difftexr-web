<script lang="ts">
  import type { ProjectFile, ProjectTree } from '../lib/types';

  interface Props {
    project: ProjectTree;
    activeFilePath: string;
    testId: string;
    onselectFile: (path: string) => void;
    onsetMainFile: (path: string) => void;
    ondeleteFile: (path: string) => void;
  }

  let {
    project,
    activeFilePath,
    testId,
    onselectFile,
    onsetMainFile,
    ondeleteFile,
  }: Props = $props();

  function getFileBadge(file: ProjectFile): 'tex' | 'bib' | 'img' {
    const lower = file.path.toLowerCase();
    if (lower.endsWith('.bib') || lower.endsWith('.bst')) {
      return 'bib';
    }
    if (
      file.kind === 'binary' ||
      /\.(png|jpe?g|gif|webp|bmp|tiff?|pdf|eps|ps|svgz?)$/i.test(lower)
    ) {
      return 'img';
    }
    return 'tex';
  }

  function canSetAsMain(file: ProjectFile): boolean {
    return (
      file.path !== project.mainFile &&
      file.kind === 'text' &&
      /\.(tex|ltx)$/i.test(file.path)
    );
  }
</script>

<div class="project-file-bar" data-testid={`${testId}-file-bar`}>
  {#if project.sourceLabel}
    <span
      class="source-badge mono"
      data-testid={`${testId}-source-badge`}
      title={`Source archive or folder: ${project.sourceLabel}`}
    >
      {project.sourceLabel}
    </span>
  {/if}

  <div class="tabs-scroll" role="tablist" aria-label="Project files">
    {#each project.files as file (file.path)}
      {@const isActive = file.path === activeFilePath}
      {@const isMain = file.path === project.mainFile}
      {@const badge = getFileBadge(file)}
      <div
        class="file-tab"
        class:active={isActive}
        data-testid={`${testId}-file-tab`}
        data-file-path={file.path}
        data-is-main={isMain ? 'true' : undefined}
      >
        <button
          type="button"
          role="tab"
          aria-selected={isActive}
          class="tab-select-btn"
          title={file.path}
          onclick={() => onselectFile(file.path)}
        >
          <span class={`type-badge type-${badge} mono`}>{badge}</span>
          <span class="tab-path mono">{file.path}</span>
          {#if isMain}
            <span
              class="main-badge mono"
              data-testid={`${testId}-main-badge`}
              title="Main entrypoint .tex file"
            >
              main
            </span>
          {/if}
        </button>

        {#if canSetAsMain(file)}
          <button
            type="button"
            class="tab-aux-btn set-main-btn mono"
            data-testid={`${testId}-set-main-btn`}
            title={`Set ${file.path} as main .tex file`}
            aria-label={`Set ${file.path} as main .tex file`}
            onclick={() => onsetMainFile(file.path)}
          >
            set main
          </button>
        {/if}

        {#if !isMain}
          <button
            type="button"
            class="tab-aux-btn delete-btn"
            data-testid={`${testId}-delete-file-btn`}
            title={`Remove ${file.path} from project`}
            aria-label={`Remove ${file.path}`}
            onclick={() => ondeleteFile(file.path)}
          >
            ×
          </button>
        {/if}
      </div>
    {/each}
  </div>
</div>

<style>
  .project-file-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    background: var(--surface-2);
    border-bottom: 1px solid var(--rule);
    flex-shrink: 0;
    min-width: 0;
  }

  .source-badge {
    display: inline-flex;
    align-items: center;
    height: 20px;
    padding: 0 7px;
    border-radius: 4px;
    background: var(--bar-soft);
    color: var(--bar);
    font-size: 10.75px;
    font-weight: 600;
    max-width: 150px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .tabs-scroll {
    display: flex;
    align-items: center;
    gap: 4px;
    overflow-x: auto;
    min-width: 0;
    flex: 1;
    scrollbar-width: thin;
  }

  .file-tab {
    display: inline-flex;
    align-items: center;
    height: 24px;
    border-radius: 5px;
    border: 1px solid var(--rule);
    background: var(--surface);
    color: var(--fg-2);
    flex-shrink: 0;
    transition: border-color 0.12s ease, background-color 0.12s ease;
  }

  .file-tab:hover {
    border-color: var(--bar-base);
  }

  .file-tab.active {
    border-color: var(--bar);
    background: var(--surface);
    color: var(--fg);
    box-shadow: 0 0 0 1px var(--bar-soft);
  }

  .tab-select-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 100%;
    padding: 0 7px;
    border: none;
    background: transparent;
    color: inherit;
    cursor: pointer;
    font-size: 11.5px;
    white-space: nowrap;
  }

  .tab-select-btn:focus-visible,
  .tab-aux-btn:focus-visible {
    outline: 2px solid var(--bar);
    outline-offset: -1px;
    border-radius: 4px;
  }

  .file-tab.active .tab-path {
    font-weight: 600;
    color: var(--fg);
  }

  .type-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 15px;
    padding: 0 4px;
    border-radius: 3px;
    font-size: 9.5px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: lowercase;
  }

  .type-tex {
    background: var(--bar-soft);
    color: var(--bar);
  }

  .type-bib {
    background: var(--faster-soft);
    color: var(--faster);
  }

  .type-img {
    background: var(--warn-soft);
    color: var(--warn);
  }

  .main-badge {
    display: inline-flex;
    align-items: center;
    height: 15px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--bar);
    color: #ffffff;
    font-size: 9.5px;
    font-weight: 600;
  }

  .tab-aux-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 100%;
    border: none;
    border-left: 1px solid var(--rule);
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    padding: 0 5px;
    font-size: 11px;
    line-height: 1;
    transition: color 0.1s ease, background-color 0.1s ease;
  }

  .set-main-btn {
    font-size: 9.75px;
    padding: 0 5px;
  }

  .set-main-btn:hover {
    color: var(--bar);
    background: var(--bar-soft);
  }

  .delete-btn {
    font-size: 13px;
    padding: 0 6px;
    border-top-right-radius: 4px;
    border-bottom-right-radius: 4px;
  }

  .delete-btn:hover {
    color: var(--slower);
    background: var(--slower-soft);
  }
</style>
