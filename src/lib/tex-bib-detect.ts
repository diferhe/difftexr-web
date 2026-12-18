import { PROJECT_LIMITS } from './archive.ts';
import { dirnameOf, stripTexComments } from './tex-scan.ts';
import type { BibBackend } from './types.ts';

function normalizeTexLookupPath(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack.join('/');
}

/**
 * Collect comment-stripped LaTeX source text for `texSource` plus all reachable
 * `\input`, `\include`, `\subfile`, and `\import`/`\subimport` files in `additionalFiles`.
 */
export function collectReachableTexSources(
  texSource: string,
  additionalFiles?: ReadonlyArray<{ path: string; content: string | Uint8Array }>,
  mainTexPath?: string,
): string[] {
  const cleanRoot = stripTexComments(texSource);
  if (!additionalFiles || additionalFiles.length === 0) {
    return [cleanRoot];
  }

  const textFiles = new Map<string, string>();
  for (const file of additionalFiles) {
    if (typeof file.content !== 'string') continue;
    const norm = normalizeTexLookupPath(file.path);
    if (norm) {
      textFiles.set(norm, file.content);
    }
  }

  if (textFiles.size === 0) {
    return [cleanRoot];
  }

  const normalizedMain = mainTexPath ? normalizeTexLookupPath(mainTexPath) : '';
  const mainDir = dirnameOf(mainTexPath ?? 'diff.tex');
  const visited = new Set<string>();
  if (normalizedMain) {
    visited.add(normalizedMain);
  }

  const collected: string[] = [cleanRoot];
  const queue: Array<{ dir: string; clean: string }> = [{ dir: mainDir, clean: cleanRoot }];

  const tryEnqueue = (rawTarget: string, currentDir: string) => {
    const trimmed = rawTarget.trim().replace(/^"+|"+$/g, '');
    if (!trimmed) return;

    const baseCandidates: string[] = [];
    if (mainDir) baseCandidates.push(`${mainDir}/${trimmed}`);
    if (currentDir && currentDir !== mainDir) baseCandidates.push(`${currentDir}/${trimmed}`);
    baseCandidates.push(trimmed);

    for (const candidate of baseCandidates) {
      const variants =
        candidate.endsWith('.tex') || candidate.endsWith('.ltx')
          ? [candidate]
          : [candidate, `${candidate}.tex`, `${candidate}.ltx`];
      for (const variant of variants) {
        const norm = normalizeTexLookupPath(variant);
        if (!norm) continue;
        // Stop on the first existing match (even if already visited) so a repeated
        // include never falls through to a lower-priority directory candidate.
        if (textFiles.has(norm) || (normalizedMain && norm === normalizedMain)) {
          if (visited.has(norm)) return;
          const content = textFiles.get(norm);
          if (content === undefined) return;
          visited.add(norm);
          const clean = stripTexComments(content);
          collected.push(clean);
          if (visited.size <= PROJECT_LIMITS.MAX_PROJECT_FILES) {
            queue.push({ dir: dirnameOf(norm), clean });
          }
          return;
        }
      }
    }
  };

  const includeRegex = /\\(?:input|include|subfile)\s*\{([^}]+)\}/g;
  const importRegex = /\\(?:sub)?import\*?\s*\{([^}]+)\}\s*\{([^}]+)\}/g;

  while (queue.length > 0) {
    const item = queue.shift()!;

    includeRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = includeRegex.exec(item.clean)) !== null) {
      tryEnqueue(match[1], item.dir);
    }

    importRegex.lastIndex = 0;
    while ((match = importRegex.exec(item.clean)) !== null) {
      const dirPart = match[1].trim().replace(/\/+$/, '');
      const filePart = match[2].trim().replace(/^\/+/, '');
      tryEnqueue(dirPart ? `${dirPart}/${filePart}` : filePart, item.dir);
    }
  }

  return collected;
}

/**
 * Choose explicit `{ bibtex, biber }` flags from `texSource`, any reachable `\input`,
 * `\include`, or `\subfile` files in `additionalFiles`, and an optional `bibBackend`
 * override. Comments are stripped first so that BusyTeX does not scan commented-out
 * commands or unrelated project files.
 */
export function detectBibBackend(
  texSource: string,
  bibBackend: BibBackend = 'auto',
  additionalFiles?: ReadonlyArray<{ path: string; content: string | Uint8Array }>,
  mainTexPath?: string,
): { bibtex: boolean; biber: boolean } {
  if (bibBackend === 'none') {
    return { bibtex: false, biber: false };
  }
  if (bibBackend === 'bibtex8') {
    return { bibtex: true, biber: false };
  }
  if (bibBackend === 'biber') {
    return { bibtex: true, biber: true };
  }

  const clean = collectReachableTexSources(texSource, additionalFiles, mainTexPath).join('\n');

  // Check BibLaTeX first: \usepackage[...]{biblatex}, \RequirePackage[...]{biblatex}, or \printbibliography
  const biblatexPkgMatch = /\\(?:usepackage|RequirePackage)\s*(?:\[([^\]]*)\])?\s*\{biblatex\}/.exec(
    clean,
  );
  const hasPrintBib = /\\printbibliography\b/.test(clean);

  if (biblatexPkgMatch || hasPrintBib) {
    const pkgOpts = biblatexPkgMatch?.[1] ?? '';
    if (/\bbackend\s*=\s*(?:bibtex8?|bibtexu)\b/i.test(pkgOpts)) {
      return { bibtex: true, biber: false };
    }
    // BibLaTeX defaults to biber unless explicitly configured for bibtex/bibtex8
    return { bibtex: true, biber: true };
  }

  // Classic BibTeX (\bibliography{...}): only run bibtex8 if at least one citation command exists,
  // because bibtex8 exits with code 2 when there are zero \citation commands in the .aux file.
  if (/\\bibliography\s*\{/.test(clean)) {
    const hasCitation = /\\(?:[A-Za-z]*[Cc]ite[A-Za-z*]*|nocite)\s*(?:\[[^\]]*\]\s*)*\{/.test(
      clean,
    );
    if (hasCitation) {
      return { bibtex: true, biber: false };
    }
  }

  return { bibtex: false, biber: false };
}

/**
 * Normalize relative additional-file paths, drop duplicates and `mainTexPath`,
 * and clone binary arrays so posting to the BusyTeX worker never detaches caller buffers.
 */
export function normalizeAdditionalFiles(
  mainTexPath: string,
  additionalFiles?: Array<{ path: string; content: string | Uint8Array }>,
): Array<{ path: string; content: string | Uint8Array }> {
  if (!additionalFiles || additionalFiles.length === 0) return [];
  const normalizedMain = mainTexPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const deduped = new Map<string, { path: string; content: string | Uint8Array }>();

  for (const file of additionalFiles) {
    const cleanPath = file.path.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleanPath || cleanPath.startsWith('/') || cleanPath === normalizedMain) continue;
    deduped.set(cleanPath, {
      path: cleanPath,
      // Clone binary arrays so that posting to the BusyTeX worker never detaches the caller's buffers.
      content: file.content instanceof Uint8Array ? new Uint8Array(file.content) : file.content,
    });
  }

  return Array.from(deduped.values());
}

/**
 * Format an actionable error message when multiple active `.bib` files share a
 * basename under Biber (which BusyTeX stages by basename, causing silent overwrites).
 */
export function formatBiberBasenameCollisionError(
  collisions: ReadonlyArray<string>,
): string | null {
  if (collisions.length === 0) return null;
  return `Cannot compile with Biber: BusyTeX's Biber worker stages .bib inputs by basename, so active databases sharing a filename would overwrite each other (${collisions.join('; ')}). Rename one of the .bib files or switch the Bib backend.`;
}
