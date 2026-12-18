import { createZipArchive } from './archive.ts';
import { resolveActiveBibPathsForTree, supplementBibFiles } from './bib-merge.ts';
import { collectReachableTexSources } from './busytex.ts';
import { dirnameOf } from './tex-scan.ts';
import type { BibBackend, DiffResult, ProjectFile, ProjectTree } from './types.ts';

export interface DiffProjectSnapshot {
  revision: number;
  result: DiffResult;
  oldSnap: ProjectTree;
  newSnap: ProjectTree;
  mainDir: string;
  outputName: string;
}

export type ResolvedDiagnosticTarget =
  | { kind: 'project-file'; path: string; line: number; label: string }
  | { kind: 'diff-source'; line: number; label: string };

export interface ResolveDiagnosticTargetOptions {
  mainFile: string;
  outputName: string;
  files: ReadonlyArray<ProjectFile>;
}

const RESERVED_JOB_EXTS = [
  'tex',
  'ltx',
  'pdf',
  'bbl',
  'aux',
  'log',
  'blg',
  'bcf',
  'run.xml',
  'out',
  'toc',
  'lof',
  'lot',
  'fls',
  'fdb_latexmk',
  'idx',
  'ind',
  'ilg',
  'nav',
  'snm',
  'vrb',
  'xdv',
  'dvi',
  'synctex.gz',
] as const;

/**
 * Shallow-clone a project tree while preserving immutable `ProjectFile.bytes` references.
 */
export function cloneProjectTree(tree: ProjectTree): ProjectTree {
  return {
    mainFile: tree.mainFile,
    sourceLabel: tree.sourceLabel,
    files: tree.files.map((f) => ({
      path: f.path,
      kind: f.kind,
      text: f.text,
      // ProjectFile.bytes is treated as immutable (replaced on upload and cloned only when sent
      // to a worker) to avoid copying large buffers on every keystroke or option change.
      bytes: f.bytes,
    })),
  };
}

/**
 * Return the parent directory of a project's main TeX file, or `''` when at the root.
 */
export function getMainDir(mainFile: string): string {
  return dirnameOf(mainFile);
}

/**
 * Check case-insensitively whether `candidatePath` collides with any existing path or directory prefix.
 */
export function hasPathOrPrefixCollision(
  existingPaths: Iterable<string>,
  candidatePath: string,
): boolean {
  const candLower = candidatePath.toLowerCase();
  for (const p of existingPaths) {
    const fLower = p.toLowerCase();
    if (
      fLower === candLower ||
      fLower.startsWith(`${candLower}/`) ||
      candLower.startsWith(`${fLower}/`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pick a collision-free diff output `.tex` filename alongside `tree.mainFile`.
 */
export function chooseOutputName(tree: ProjectTree): {
  mainDir: string;
  outputName: string;
  mainTexPath: string;
} {
  const mainDir = getMainDir(tree.mainFile);
  const joinMain = (name: string) => (mainDir ? `${mainDir}/${name}` : name);
  const existingPaths = tree.files.map((f) => f.path);

  if (mainDir) {
    const mainDirLower = mainDir.toLowerCase();
    for (const p of existingPaths) {
      const fLower = p.toLowerCase();
      if (fLower === mainDirLower || mainDirLower.startsWith(`${fLower}/`)) {
        throw new Error(
          `Conflicting file and directory path in project: "${p}" conflicts with "${mainDir}"`,
        );
      }
    }
  }

  const stemCollides = (stem: string): boolean => {
    const lowerStem = stem.toLowerCase();
    if (
      lowerStem.startsWith('difftexr-old-images') ||
      lowerStem.startsWith('__difftexr_old_images')
    ) {
      return true;
    }

    if (hasPathOrPrefixCollision(existingPaths, joinMain(stem))) {
      return true;
    }
    for (const ext of RESERVED_JOB_EXTS) {
      if (hasPathOrPrefixCollision(existingPaths, joinMain(`${stem}.${ext}`))) {
        return true;
      }
    }

    const reservedSegmentNames = new Set<string>([
      lowerStem,
      ...RESERVED_JOB_EXTS.map((ext) => `${lowerStem}.${ext}`),
    ]);

    for (const p of existingPaths) {
      for (const seg of p.split('/')) {
        if (reservedSegmentNames.has(seg.toLowerCase())) {
          return true;
        }
      }
    }
    return false;
  };

  let stem = 'diff';
  if (stemCollides(stem)) {
    stem = '__difftexr_diff';
    let suffix = 2;
    let attempts = 0;
    const maxAttempts = tree.files.length + 128;
    while (stemCollides(stem)) {
      attempts += 1;
      if (attempts > maxAttempts) {
        throw new Error(
          `Unable to select a collision-free diff output filename in "${mainDir || '/'}"`,
        );
      }
      stem = `__difftexr_diff_${suffix}`;
      suffix += 1;
    }
  }

  const outputName = `${stem}.tex`;
  return {
    mainDir,
    outputName,
    mainTexPath: joinMain(outputName),
  };
}

/**
 * Collect reachable TeX source contents from both the compiled diff and revised main document.
 */
export function collectTexSourcesForBib(snap: DiffProjectSnapshot): string[] {
  const mappedTextFiles = snap.newSnap.files
    .filter((f) => f.kind === 'text')
    .map((f) => ({
      path: f.path,
      content: f.text ?? '',
    }));
  const mainEntry = snap.newSnap.files.find((f) => f.path === snap.newSnap.mainFile);
  const newMainText = mainEntry?.kind === 'text' ? (mainEntry.text ?? '') : '';
  const mainTexPath = snap.mainDir ? `${snap.mainDir}/${snap.outputName}` : snap.outputName;

  return [
    ...collectReachableTexSources(snap.result.compilableText, mappedTextFiles, mainTexPath),
    ...collectReachableTexSources(newMainText, mappedTextFiles, snap.newSnap.mainFile),
  ];
}

/**
 * Resolve a pre-generated `.bbl` corresponding to the main document when no active `.bib` run overrides it.
 */
export function resolvePregeneratedMainBbl(
  snap: DiffProjectSnapshot,
  requestedBibBackend: BibBackend,
): {
  outputBblPath: string;
  content: string;
  effectiveBibBackend: BibBackend;
} | null {
  const mainBase = snap.newSnap.mainFile.slice(snap.newSnap.mainFile.lastIndexOf('/') + 1);
  const mainStem = mainBase.replace(/\.(tex|ltx)$/i, '');
  if (!mainStem) return null;

  const mainBblPath = snap.mainDir ? `${snap.mainDir}/${mainStem}.bbl` : `${mainStem}.bbl`;
  const preBbl = snap.newSnap.files.find((f) => f.path === mainBblPath && f.kind === 'text');
  if (!preBbl) return null;

  const hasBibDatabase = snap.newSnap.files.some(
    (f) => f.kind === 'text' && f.path.toLowerCase().endsWith('.bib'),
  );
  if (hasBibDatabase && requestedBibBackend !== 'none') {
    return null;
  }

  const outputStem = snap.outputName.replace(/\.(tex|ltx)$/i, '');
  const outputBblPath = snap.mainDir ? `${snap.mainDir}/${outputStem}.bbl` : `${outputStem}.bbl`;
  return {
    outputBblPath,
    content: preBbl.text ?? '',
    effectiveBibBackend:
      !hasBibDatabase && requestedBibBackend === 'auto' ? 'none' : requestedBibBackend,
  };
}

/**
 * Normalize a TeX/BusyTeX path against `baseDir`, collapsing `.` and `..` or returning `null` if invalid.
 */
export function collapseRelativePath(baseDir: string, rawRel: string): string | null {
  let cleaned = rawRel.trim().replace(/^"+|"+$/g, '').replace(/\\/g, '/');
  if (!cleaned) return null;

  let effectiveBase = baseDir;
  if (cleaned.startsWith('/home/web_user/project_dir/')) {
    cleaned = cleaned.slice('/home/web_user/project_dir/'.length);
    effectiveBase = '';
  } else if (cleaned.startsWith('/work/')) {
    cleaned = cleaned.slice('/work/'.length);
    effectiveBase = '';
  } else if (cleaned.startsWith('/')) {
    return null;
  }

  const combined = effectiveBase ? `${effectiveBase}/${cleaned}` : cleaned;
  const segments = combined.split('/');
  const stack: string[] = [];

  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(seg);
  }

  return stack.length > 0 ? stack.join('/') : null;
}

/**
 * Format a concise user notice summarizing skipped build/junk files after import.
 */
export function formatSkippedFilesNotice(skippedFiles: string[]): string | null {
  if (!skippedFiles || skippedFiles.length === 0) return null;
  const preview = skippedFiles.slice(0, 3).join(', ');
  const extra = skippedFiles.length > 3 ? ` (+${skippedFiles.length - 3} more)` : '';
  return `Skipped ${skippedFiles.length} ignored ${
    skippedFiles.length === 1 ? 'file' : 'files'
  }: ${preview}${extra}`;
}

/**
 * Return a copy of `files` with `targetPath` overlaid as a text file containing `text`.
 */
export function overlayProjectTextFiles(
  files: ReadonlyArray<ProjectFile>,
  targetPath: string,
  text: string,
): ProjectFile[] {
  let replaced = false;
  const out = files.map((f) => {
    if (f.path === targetPath) {
      replaced = true;
      return { path: targetPath, kind: 'text' as const, text };
    }
    return f;
  });
  if (!replaced) {
    out.push({ path: targetPath, kind: 'text' as const, text });
  }
  return out;
}

/**
 * Map a TeX diagnostic location to either an editable project text file or the generated diff source.
 */
export function resolveDiagnosticTarget(
  rawFile: string | null,
  line: number,
  options: ResolveDiagnosticTargetOptions,
): ResolvedDiagnosticTarget | null {
  if (!Number.isFinite(line) || line < 1 || rawFile === null) {
    return null;
  }

  const cleaned = rawFile.trim().replace(/^"+|"+$/g, '').replace(/\\/g, '/');
  if (!cleaned) {
    return null;
  }

  const canonical = collapseRelativePath('', cleaned);
  if (!canonical) {
    return null;
  }

  const mainDir = getMainDir(options.mainFile);
  const generatedDiffPath = mainDir ? `${mainDir}/${options.outputName}` : options.outputName;
  if (canonical === generatedDiffPath) {
    return {
      kind: 'diff-source',
      line,
      label: `${generatedDiffPath}:${line}`,
    };
  }

  for (const f of options.files) {
    if (f.kind === 'text' && f.path === canonical) {
      return {
        kind: 'project-file',
        path: f.path,
        line,
        label: `${f.path}:${line}`,
      };
    }
  }

  // Unknown or non-editable location (e.g. TeX Live package, generated .aux, missing file): not clickable
  return null;
}

function collectAugmentedProjectFiles(
  snap: DiffProjectSnapshot,
  requestedBibBackend: BibBackend,
  filterInactiveBib: boolean,
): {
  filesMap: Map<string, ProjectFile>;
  effectiveBibBackend: BibBackend;
} {
  const texSources = collectTexSourcesForBib(snap);
  let hasExplicitRefs = false;
  let activePaths = new Set<string>();
  if (filterInactiveBib) {
    const active = resolveActiveBibPathsForTree(snap.newSnap, texSources);
    hasExplicitRefs = active.hasExplicitRefs;
    activePaths = active.activePaths;
  }

  const isInactiveBibPath = (filePath: string): boolean => {
    if (!filterInactiveBib || !hasExplicitRefs || !/\.bib$/i.test(filePath)) {
      return false;
    }
    const norm = collapseRelativePath('', filePath) ?? filePath;
    return !activePaths.has(norm);
  };

  const bibOverrides = new Map<string, string>();
  for (const item of supplementBibFiles(snap.oldSnap, snap.newSnap, texSources)) {
    if (isInactiveBibPath(item.path)) continue;
    bibOverrides.set(item.path, item.content);
  }

  const filesMap = new Map<string, ProjectFile>();
  for (const f of snap.newSnap.files) {
    if (isInactiveBibPath(f.path)) {
      continue;
    }
    if (f.kind === 'text') {
      filesMap.set(f.path, {
        path: f.path,
        kind: 'text',
        text: bibOverrides.get(f.path) ?? f.text ?? '',
      });
    } else {
      filesMap.set(f.path, {
        path: f.path,
        kind: 'binary',
        bytes: f.bytes ?? new Uint8Array(),
      });
    }
  }

  for (const [bibPath, bibContent] of bibOverrides.entries()) {
    if (isInactiveBibPath(bibPath)) continue;
    if (!filesMap.has(bibPath)) {
      filesMap.set(bibPath, {
        path: bibPath,
        kind: 'text',
        text: bibContent,
      });
    }
  }

  const preBbl = resolvePregeneratedMainBbl(snap, requestedBibBackend);
  if (preBbl && !hasPathOrPrefixCollision(filesMap.keys(), preBbl.outputBblPath)) {
    filesMap.set(preBbl.outputBblPath, {
      path: preBbl.outputBblPath,
      kind: 'text',
      text: preBbl.content,
    });
  }

  for (const img of snap.result.oldImages) {
    const imgPath = snap.mainDir ? `${snap.mainDir}/${img.path}` : img.path;
    if (hasPathOrPrefixCollision(filesMap.keys(), imgPath)) {
      continue;
    }
    filesMap.set(imgPath, {
      path: imgPath,
      kind: 'binary',
      bytes: img.bytes,
    });
  }

  return {
    filesMap,
    effectiveBibBackend: preBbl ? preBbl.effectiveBibBackend : requestedBibBackend,
  };
}

/**
 * Assemble additional project files (bibliography supplements, `.bbl`, and old images) for BusyTeX.
 */
export function buildCompilationAdditionalFiles(
  snap: DiffProjectSnapshot,
  requestedBibBackend: BibBackend,
): {
  additionalFiles: Array<{ path: string; content: string | Uint8Array }>;
  effectiveBibBackend: BibBackend;
} {
  const { filesMap, effectiveBibBackend } = collectAugmentedProjectFiles(
    snap,
    requestedBibBackend,
    true,
  );
  const additionalFiles = Array.from(filesMap.values()).map((f) => ({
    path: f.path,
    content: f.kind === 'text' ? (f.text ?? '') : (f.bytes ?? new Uint8Array()),
  }));

  return {
    additionalFiles,
    effectiveBibBackend,
  };
}

/**
 * Build a downloadable ZIP archive containing the revised project, diff `.tex`, `.bbl`, and assets.
 */
export function buildProjectZipBytes(
  snap: DiffProjectSnapshot,
  bibBackend: BibBackend,
): Uint8Array {
  const { filesMap } = collectAugmentedProjectFiles(snap, bibBackend, false);
  const diffPath = snap.mainDir ? `${snap.mainDir}/${snap.outputName}` : snap.outputName;
  filesMap.set(diffPath, {
    path: diffPath,
    kind: 'text',
    text: snap.result.compilableText,
  });

  return createZipArchive({
    mainFile: diffPath,
    files: Array.from(filesMap.values()),
  });
}
