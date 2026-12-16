import type { ProjectFile, ProjectTree } from './types';

export interface BibEntry {
  type: string;
  key: string;
  raw: string;
}

export interface BibStringDef {
  name: string;
  raw: string;
}

export interface ParsedBibDatabase {
  entries: BibEntry[];
  strings: BibStringDef[];
}

const IGNORED_ENTRY_TYPES = new Set(['comment', 'preamble']);

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  let i = index - 1;
  while (i >= 0 && text.charCodeAt(i) === 92) {
    backslashes++;
    i--;
  }
  return (backslashes & 1) === 1;
}

function stripComments(texSource: string): string {
  const lines = texSource.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    let commentIdx = -1;
    for (let i = 0; i < line.length; i++) {
      if (line.charCodeAt(i) === 37 /* '%' */ && !isEscaped(line, i)) {
        commentIdx = i;
        break;
      }
    }
    out.push(commentIdx === -1 ? line : line.slice(0, commentIdx));
  }
  return out.join('\n');
}

/**
 * Parse a BibTeX/BibLaTeX `.bib` file into citation entries (`@type{key, ...}` / `@type(key, ...)`)
 * and `@string{name = value}` macro definitions using delimiter-balanced scanning.
 * Skips `@comment` and `@preamble`.
 */
export function parseBibDatabase(bibText: string): ParsedBibDatabase {
  const entries: BibEntry[] = [];
  const strings: BibStringDef[] = [];
  const len = bibText.length;
  let pos = 0;

  while (pos < len) {
    const atIdx = bibText.indexOf('@', pos);
    if (atIdx === -1) break;

    let typeStart = atIdx + 1;
    while (typeStart < len && /\s/.test(bibText[typeStart])) {
      typeStart++;
    }
    let typeEnd = typeStart;
    while (typeEnd < len && /[A-Za-z0-9_-]/.test(bibText[typeEnd])) {
      typeEnd++;
    }
    if (typeEnd === typeStart) {
      pos = atIdx + 1;
      continue;
    }

    const entryType = bibText.slice(typeStart, typeEnd);
    const lowerType = entryType.toLowerCase();

    let delimIdx = typeEnd;
    while (delimIdx < len && /\s/.test(bibText[delimIdx])) {
      delimIdx++;
    }
    if (delimIdx >= len) break;

    const openChar = bibText[delimIdx];
    if (openChar !== '{' && openChar !== '(') {
      pos = typeEnd;
      continue;
    }

    const closeChar = openChar === '{' ? '}' : ')';
    let braceDepth = openChar === '{' ? 1 : 0;
    let inQuotes = false;
    let cursor = delimIdx + 1;
    let endIdx = -1;

    while (cursor < len) {
      const ch = bibText[cursor];
      if (ch === '\\') {
        cursor += 2;
        continue;
      }

      if (openChar === '{') {
        if (ch === '"' && braceDepth === 1 && !isEscaped(bibText, cursor)) {
          inQuotes = !inQuotes;
        } else if (ch === '{') {
          braceDepth++;
        } else if (ch === '}') {
          braceDepth--;
          if (braceDepth === 0) {
            endIdx = cursor;
            break;
          }
        }
      } else {
        if (ch === '"' && braceDepth === 0 && !isEscaped(bibText, cursor)) {
          inQuotes = !inQuotes;
        } else if (ch === '{') {
          braceDepth++;
        } else if (ch === '}') {
          if (braceDepth > 0) braceDepth--;
        } else if (ch === closeChar && braceDepth === 0 && !inQuotes) {
          endIdx = cursor;
          break;
        }
      }

      cursor++;
    }

    if (endIdx === -1) {
      break;
    }

    pos = endIdx + 1;

    if (IGNORED_ENTRY_TYPES.has(lowerType)) {
      continue;
    }

    const body = bibText.slice(delimIdx + 1, endIdx);
    const raw = bibText.slice(atIdx, endIdx + 1);

    if (lowerType === 'string') {
      const eqIdx = body.indexOf('=');
      if (eqIdx > 0) {
        const name = body.slice(0, eqIdx).trim();
        if (name && !/[\s,{}()=]/.test(name)) {
          strings.push({ name, raw });
        }
      }
      continue;
    }

    const commaIdx = body.indexOf(',');
    if (commaIdx === -1) {
      continue;
    }
    const key = body.slice(0, commaIdx).trim();
    if (!key || /[\s,{}]/.test(key)) {
      continue;
    }

    entries.push({
      type: lowerType,
      key,
      raw,
    });
  }

  return { entries, strings };
}

/**
 * Parse BibTeX/BibLaTeX `@type{key, ...}` and `@type(key, ...)` entries
 * using delimiter-balanced scanning. Skips `@comment`, `@preamble`, and `@string`.
 */
export function parseBibEntries(bibText: string): BibEntry[] {
  return parseBibDatabase(bibText).entries;
}

/**
 * Extract lowercased citation keys referenced by citation commands across one or more
 * LaTeX sources (after stripping `%` comments). Ignores wildcard `\nocite{*}`.
 */
export function extractCitedKeys(texSources: string | ReadonlyArray<string>): Set<string> {
  const sources = typeof texSources === 'string' ? [texSources] : texSources;
  const cited = new Set<string>();
  const cmdRegex = /\\([A-Za-z]*[Cc]ite[A-Za-z*]*|nocite)(?![A-Za-z*])/g;

  for (const src of sources) {
    if (!src) continue;
    const clean = stripComments(src);
    cmdRegex.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = cmdRegex.exec(clean)) !== null) {
      const cmdName = match[1];
      const isMultiCite = /cites\*?$/i.test(cmdName);
      let cursor = match.index + match[0].length;
      const maxGroups = isMultiCite ? 32 : 1;

      for (let group = 0; group < maxGroups; group++) {
        // Skip optional whitespace and up to two optional [...] arguments
        let optCount = 0;
        while (optCount < 2) {
          while (cursor < clean.length && /\s/.test(clean[cursor])) cursor++;
          if (clean[cursor] === '[') {
            let depth = 1;
            cursor++;
            while (cursor < clean.length && depth > 0) {
              if (clean[cursor] === '\\') {
                cursor += 2;
                continue;
              }
              if (clean[cursor] === '[') depth++;
              else if (clean[cursor] === ']') depth--;
              cursor++;
            }
            optCount++;
          } else {
            break;
          }
        }

        while (cursor < clean.length && /\s/.test(clean[cursor])) cursor++;
        if (clean[cursor] !== '{') break;

        // Read balanced {...} citation key list
        const argStart = cursor + 1;
        let depth = 1;
        cursor++;
        while (cursor < clean.length && depth > 0) {
          if (clean[cursor] === '\\') {
            cursor += 2;
            continue;
          }
          if (clean[cursor] === '{') depth++;
          else if (clean[cursor] === '}') depth--;
          cursor++;
        }
        if (depth !== 0) break;

        const keyList = clean.slice(argStart, cursor - 1);
        for (const rawKey of keyList.split(',')) {
          const key = rawKey.trim();
          if (!key || key === '*') continue;
          cited.add(key.toLowerCase());
        }
      }
    }
  }

  return cited;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Find `@string` definitions from `oldStrings` referenced by `entries` (or transitively
 * by other referenced `@string` definitions) that are not already defined in `existingStringNames`.
 */
function collectReferencedStrings(
  entries: ReadonlyArray<BibEntry>,
  oldStrings: ReadonlyArray<BibStringDef>,
  existingStringNames: ReadonlySet<string>,
): BibStringDef[] {
  if (entries.length === 0 || oldStrings.length === 0) return [];

  const candidates = oldStrings.filter((s) => !existingStringNames.has(s.name.toLowerCase()));
  if (candidates.length === 0) return [];

  const included = new Set<string>();
  const patterns = new Map<string, RegExp>();
  for (const s of candidates) {
    const lower = s.name.toLowerCase();
    if (!patterns.has(lower)) {
      patterns.set(lower, new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(s.name)}(?![A-Za-z0-9_-])`, 'i'));
    }
  }

  let frontier = entries.map((e) => e.raw);
  while (frontier.length > 0) {
    const combined = frontier.join('\n');
    const nextFrontier: string[] = [];

    for (const s of candidates) {
      const lower = s.name.toLowerCase();
      if (included.has(lower)) continue;
      const re = patterns.get(lower);
      if (re && re.test(combined)) {
        included.add(lower);
        nextFrontier.push(s.raw);
      }
    }

    frontier = nextFrontier;
  }

  if (included.size === 0) return [];
  return candidates.filter((s) => included.has(s.name.toLowerCase()));
}

function isBibFile(file: ProjectFile): boolean {
  return file.kind === 'text' && file.path.toLowerCase().endsWith('.bib');
}

function normalizeBibPath(path: string): string {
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

function dirnameOfPath(path: string): string {
  const norm = normalizeBibPath(path);
  const idx = norm.lastIndexOf('/');
  return idx === -1 ? '' : norm.slice(0, idx);
}

function basenameOfPath(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? path : path.slice(idx + 1);
}

/**
 * Deterministically resolve each explicit `\bibliography{...}` and `\addbibresource[...]{...}`
 * reference in comment-stripped `texSources` to canonical normalized `.bib` paths in `newBibPaths`:
 * 1. Exact case-insensitive match under `mainDir`
 * 2. Exact case-insensitive match at project root
 * 3. Unambiguous single case-insensitive basename match
 */
function resolveActiveBibPaths(
  texSources: string | ReadonlyArray<string>,
  mainDir: string,
  newBibPaths: ReadonlyArray<string>,
): { hasExplicitBibRefs: boolean; activePaths: Set<string> } {
  const sources = typeof texSources === 'string' ? [texSources] : texSources;
  const activePaths = new Set<string>();
  let hasExplicitBibRefs = false;

  const exactPaths = new Set<string>();
  const byLowerPath = new Map<string, string[]>();
  const byExactBase = new Map<string, string[]>();
  const byLowerBase = new Map<string, string[]>();

  const pushMap = (map: Map<string, string[]>, key: string, value: string) => {
    const list = map.get(key);
    if (list) {
      if (!list.includes(value)) list.push(value);
    } else {
      map.set(key, [value]);
    }
  };

  for (const normPath of newBibPaths) {
    exactPaths.add(normPath);
    pushMap(byLowerPath, normPath.toLowerCase(), normPath);
    const base = basenameOfPath(normPath);
    pushMap(byExactBase, base, normPath);
    pushMap(byLowerBase, base.toLowerCase(), normPath);
  }

  const bibCmdRegex = /\\bibliography\s*\{([^}]+)\}/g;
  const addResRegex = /\\addbibresource\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\}/g;
  const unbracedMacroRefRegex = /\\(?:bibliography|addbibresource)(?:\s*\[[^\]]*\])?\s*\\/;
  const dynamicRefSyntaxRegex = /\\[A-Za-z@*]|[{#]/;
  let inconclusive = false;

  const tryResolvePathCandidate = (candidate: string): 'matched' | 'ambiguous' | 'none' => {
    if (exactPaths.has(candidate)) {
      activePaths.add(candidate);
      return 'matched';
    }
    const lowerMatches = byLowerPath.get(candidate.toLowerCase());
    if (lowerMatches && lowerMatches.length === 1) {
      activePaths.add(lowerMatches[0]);
      return 'matched';
    }
    if (lowerMatches && lowerMatches.length > 1) {
      inconclusive = true;
      return 'ambiguous';
    }
    return 'none';
  };

  const resolveOneRef = (raw: string) => {
    const trimmed = raw.trim().replace(/^"+|"+$/g, '');
    if (!trimmed) return;
    if (dynamicRefSyntaxRegex.test(trimmed)) {
      inconclusive = true;
      return;
    }

    const cleaned = trimmed.replace(/\\/g, '/');
    hasExplicitBibRefs = true;

    const withExt = cleaned.toLowerCase().endsWith('.bib') ? cleaned : `${cleaned}.bib`;

    if (mainDir) {
      const mainRelative = normalizeBibPath(`${mainDir}/${withExt}`);
      const status = tryResolvePathCandidate(mainRelative);
      if (status !== 'none') return;
    }

    const rootRelative = normalizeBibPath(withExt);
    const rootStatus = tryResolvePathCandidate(rootRelative);
    if (rootStatus !== 'none') return;

    const base = basenameOfPath(rootRelative);
    const exactBaseMatches = byExactBase.get(base);
    if (exactBaseMatches && exactBaseMatches.length === 1) {
      activePaths.add(exactBaseMatches[0]);
      return;
    }
    if (exactBaseMatches && exactBaseMatches.length > 1) {
      inconclusive = true;
      return;
    }

    const lowerBaseMatches = byLowerBase.get(base.toLowerCase());
    if (lowerBaseMatches && lowerBaseMatches.length === 1) {
      activePaths.add(lowerBaseMatches[0]);
    } else if (lowerBaseMatches && lowerBaseMatches.length > 1) {
      inconclusive = true;
    }
  };

  for (const src of sources) {
    if (!src) continue;
    const clean = stripComments(src);

    if (unbracedMacroRefRegex.test(clean)) {
      inconclusive = true;
      break;
    }

    bibCmdRegex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = bibCmdRegex.exec(clean)) !== null) {
      for (const item of m[1].split(',')) {
        resolveOneRef(item);
      }
    }

    addResRegex.lastIndex = 0;
    while ((m = addResRegex.exec(clean)) !== null) {
      resolveOneRef(m[1]);
    }

    if (inconclusive) break;
  }

  if (inconclusive) {
    return { hasExplicitBibRefs: false, activePaths: new Set<string>() };
  }

  return { hasExplicitBibRefs, activePaths };
}

/**
 * Resolve active `.bib` paths for a `ProjectTree` given comment-stripped or raw `texSources`.
 * Returns `{ hasExplicitRefs, activePaths }` with canonical normalized project paths.
 */
export function resolveActiveBibPathsForTree(
  project: ProjectTree,
  texSources: string | ReadonlyArray<string>,
): { hasExplicitRefs: boolean; activePaths: Set<string> } {
  const newBibNormPaths = project.files.filter(isBibFile).map((file) => normalizeBibPath(file.path));
  if (newBibNormPaths.length === 0) {
    return { hasExplicitRefs: false, activePaths: new Set<string>() };
  }
  const mainDir = dirnameOfPath(project.mainFile);
  const { hasExplicitBibRefs, activePaths } = resolveActiveBibPaths(
    texSources,
    mainDir,
    newBibNormPaths,
  );
  return { hasExplicitRefs: hasExplicitBibRefs, activePaths };
}

/**
 * Filter staged `additionalFiles` `.bib` entries to the active referenced databases (when
 * explicit `\bibliography`/`\addbibresource` directives are present) and detect any
 * remaining active `.bib` files that share a case-insensitive basename (which collide
 * when BusyTeX's Biber adapter stages `.bib` files by basename).
 */
export function filterAdditionalBibFiles(
  additionalFiles: ReadonlyArray<{ path: string; content: string | Uint8Array }>,
  texSources: string | ReadonlyArray<string>,
  mainTexPath: string,
): {
  additionalFiles: Array<{ path: string; content: string | Uint8Array }>;
  basenameCollisions: string[];
} {
  const bibNormPaths: string[] = [];
  for (const file of additionalFiles) {
    if (file.path.toLowerCase().endsWith('.bib')) {
      bibNormPaths.push(normalizeBibPath(file.path));
    }
  }

  if (bibNormPaths.length === 0) {
    return { additionalFiles: [...additionalFiles], basenameCollisions: [] };
  }

  const mainDir = dirnameOfPath(mainTexPath);
  const { hasExplicitBibRefs, activePaths } = resolveActiveBibPaths(
    texSources,
    mainDir,
    bibNormPaths,
  );

  const kept: Array<{ path: string; content: string | Uint8Array }> = [];
  const byLowerBase = new Map<string, string[]>();

  for (const file of additionalFiles) {
    if (!file.path.toLowerCase().endsWith('.bib')) {
      kept.push(file);
      continue;
    }

    const norm = normalizeBibPath(file.path);
    if (hasExplicitBibRefs && !activePaths.has(norm)) {
      continue;
    }

    kept.push(file);
    const lowerBase = basenameOfPath(norm).toLowerCase();
    const list = byLowerBase.get(lowerBase);
    if (list) {
      if (!list.includes(norm)) list.push(norm);
    } else {
      byLowerBase.set(lowerBase, [norm]);
    }
  }

  const basenameCollisions: string[] = [];
  for (const [lowerBase, paths] of byLowerBase) {
    if (paths.length > 1) {
      basenameCollisions.push(`${lowerBase} (${paths.join(', ')})`);
    }
  }

  return { additionalFiles: kept, basenameCollisions };
}

/**
 * Ephemerally supplement `newProject`'s `.bib` files with missing citation entries (and
 * their referenced `@string` definitions) from `oldProject`'s `.bib` files so removed
 * citations resolve cleanly during diff compilation.
 *
 * - When `texSources` is provided, only keys actually cited in those LaTeX source(s)
 *   are supplemented (preventing `\nocite{*}` from pulling in uncited old entries).
 * - Deduplicates against the active bibliography database set (resolved per reference
 *   from explicit `\bibliography`/`\addbibresource` commands when present) so moving a key
 *   from `a.bib` to `b.bib` never duplicates it back into `a.bib`, while unrelated `.bib`
 *   files (even with the same basename in another directory) do not suppress supplementation
 *   or receive removed-database fallback entries.
 * - Always lets `newProject` entries and `@string` definitions take precedence without
 *   mutating `newProject`.
 */
export function supplementBibFiles(
  oldProject: ProjectTree,
  newProject: ProjectTree,
  texSources?: string | ReadonlyArray<string>,
): Array<{ path: string; content: string }> {
  const oldBibFiles = oldProject.files.filter(isBibFile);
  const newBibFiles = newProject.files.filter(isBibFile);

  if (oldBibFiles.length === 0 || newBibFiles.length === 0) {
    return [];
  }

  const citedKeys = texSources !== undefined ? extractCitedKeys(texSources) : null;
  if (citedKeys !== null && citedKeys.size === 0) {
    return [];
  }

  const mainDir = dirnameOfPath(newProject.mainFile);
  const newBibNormPaths = newBibFiles.map((file) => normalizeBibPath(file.path));
  const { hasExplicitBibRefs, activePaths } =
    texSources !== undefined
      ? resolveActiveBibPaths(texSources, mainDir, newBibNormPaths)
      : { hasExplicitBibRefs: false, activePaths: new Set<string>() };

  const oldByPath = new Map<string, { file: ProjectFile; db: ParsedBibDatabase }>();
  for (const file of oldBibFiles) {
    oldByPath.set(normalizeBibPath(file.path), {
      file,
      db: parseBibDatabase(file.text ?? ''),
    });
  }

  const newParsed = newBibFiles.map((file, idx) => {
    const normPath = newBibNormPaths[idx];
    const db = parseBibDatabase(file.text ?? '');
    return {
      file,
      normPath,
      isActive: !hasExplicitBibRefs || activePaths.has(normPath),
      db,
      keys: new Set(db.entries.map((e) => e.key.toLowerCase())),
      strings: new Set(db.strings.map((s) => s.name.toLowerCase())),
      addedEntries: [] as BibEntry[],
      addedStrings: [] as BibStringDef[],
      addedStringNames: new Set<string>(),
    };
  });

  const matchedOldPaths = new Set<string>();
  const satisfiedGlobalKeys = new Set<string>();
  for (const item of newParsed) {
    if (!item.isActive) continue;
    for (const k of item.keys) {
      satisfiedGlobalKeys.add(k);
    }
  }

  // Pass 1: supplement matched active .bib databases without re-introducing keys
  // that already exist in another active database (e.g., moved from a.bib -> b.bib).
  for (const item of newParsed) {
    if (!item.isActive) continue;

    let oldMatch = oldByPath.get(item.normPath);
    let oldMatchPath = item.normPath;
    if (!oldMatch && oldBibFiles.length === 1 && newBibFiles.length === 1) {
      oldMatchPath = normalizeBibPath(oldBibFiles[0].path);
      oldMatch = oldByPath.get(oldMatchPath);
    }
    if (!oldMatch) continue;

    matchedOldPaths.add(oldMatchPath);

    const addedHere: BibEntry[] = [];
    for (const entry of oldMatch.db.entries) {
      const lowerKey = entry.key.toLowerCase();
      if (item.keys.has(lowerKey) || satisfiedGlobalKeys.has(lowerKey)) continue;
      if (citedKeys !== null && !citedKeys.has(lowerKey)) continue;

      item.keys.add(lowerKey);
      satisfiedGlobalKeys.add(lowerKey);
      addedHere.push(entry);
    }

    if (addedHere.length > 0) {
      item.addedEntries.push(...addedHere);
      const neededStrings = collectReferencedStrings(addedHere, oldMatch.db.strings, item.strings);
      for (const s of neededStrings) {
        const lower = s.name.toLowerCase();
        if (!item.addedStringNames.has(lower)) {
          item.addedStringNames.add(lower);
          item.strings.add(lower);
          item.addedStrings.push(s);
        }
      }
    }
  }

  // Pass 2: if citedKeys is active and some cited keys came from removed/renamed old .bib files,
  // supplement them into a TeX-referenced active database (never blindly into an unrelated database).
  if (citedKeys !== null) {
    const targetDb = newParsed.find((item) => item.isActive) ?? null;
    if (targetDb) {
      for (const [oldPath, oldData] of oldByPath) {
        if (matchedOldPaths.has(oldPath)) continue;

        const addedFromUnmatched: BibEntry[] = [];
        for (const entry of oldData.db.entries) {
          const lowerKey = entry.key.toLowerCase();
          if (!citedKeys.has(lowerKey)) continue;
          if (satisfiedGlobalKeys.has(lowerKey) || targetDb.keys.has(lowerKey)) continue;

          targetDb.keys.add(lowerKey);
          satisfiedGlobalKeys.add(lowerKey);
          addedFromUnmatched.push(entry);
        }

        if (addedFromUnmatched.length > 0) {
          targetDb.addedEntries.push(...addedFromUnmatched);
          const neededStrings = collectReferencedStrings(
            addedFromUnmatched,
            oldData.db.strings,
            targetDb.strings,
          );
          for (const s of neededStrings) {
            const lower = s.name.toLowerCase();
            if (!targetDb.addedStringNames.has(lower)) {
              targetDb.addedStringNames.add(lower);
              targetDb.strings.add(lower);
              targetDb.addedStrings.push(s);
            }
          }
        }
      }
    }
  }

  const supplemented: Array<{ path: string; content: string }> = [];
  for (const item of newParsed) {
    if (item.addedEntries.length === 0) continue;

    const baseText = item.file.text ?? '';
    const separator = baseText.length === 0 ? '' : baseText.endsWith('\n') ? '\n' : '\n\n';
    const blocks = [
      ...item.addedStrings.map((s) => s.raw),
      ...item.addedEntries.map((e) => e.raw),
    ];
    const appendix =
      '% Supplemented from old revision so removed citations resolve in diff\n' +
      blocks.join('\n\n') +
      '\n';

    supplemented.push({
      path: item.file.path,
      content: `${baseText}${separator}${appendix}`,
    });
  }

  return supplemented;
}
