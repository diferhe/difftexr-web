import { gunzipSync, unzipSync, zipSync } from 'fflate';
import type { ProjectFile, ProjectTree } from './types';

const TEXT_EXTENSIONS = new Set([
  'tex',
  'ltx',
  'bib',
  'bst',
  'sty',
  'cls',
  'txt',
  'md',
  'csv',
  'def',
  'cfg',
  'clo',
  'dtx',
  'ins',
  'fd',
  'bbx',
  'cbx',
  'lbx',
  'tikz',
  'pgf',
]);

const BINARY_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'tif',
  'tiff',
  'pdf',
  'eps',
  'ps',
  'svgz',
  'ttf',
  'otf',
  'woff',
  'woff2',
  'zip',
  'gz',
  'tgz',
  'tar',
]);

const IGNORED_BUILD_EXTENSIONS = new Set([
  'aux',
  'log',
  'out',
  'bbl',
  'blg',
  'toc',
  'lof',
  'lot',
  'fls',
  'fdb_latexmk',
  'dvi',
  'xdv',
  'nav',
  'snm',
  'vrb',
  'bcf',
  'run.xml',
  'idx',
  'ilg',
  'ind',
]);

const utf8DecoderStrict = new TextDecoder('utf-8', { fatal: true });
const utf8DecoderLoose = new TextDecoder('utf-8', { fatal: false });
const utf8Encoder = new TextEncoder();

export interface ImportUploadResult {
  mode: 'archive' | 'files';
  tree?: ProjectTree;
  addedFiles?: ProjectFile[];
  label?: string;
}

/**
 * Normalize a relative project path to POSIX forward slashes.
 * Strips leading `./` and `/`, resolves redundant `.` segments, and rejects `..` traversal.
 */
export function normalizeProjectPath(rawPath: string): string {
  const posix = rawPath.replace(/\\/g, '/').trim();
  if (!posix) {
    throw new Error('File path cannot be empty');
  }
  const stripped = posix.replace(/^\/+/, '');
  const parts = stripped.split('/');
  const normalized: string[] = [];

  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      throw new Error(`Invalid path containing parent traversal (".."): ${rawPath}`);
    }
    normalized.push(part);
  }

  if (normalized.length === 0) {
    throw new Error(`Invalid empty project path: ${rawPath}`);
  }

  return normalized.join('/');
}

export function isArchiveFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.zip') ||
    lower.endsWith('.tar.gz') ||
    lower.endsWith('.tgz') ||
    lower.endsWith('.tar')
  );
}

function getExtension(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot + 1).toLowerCase();
}

function isIgnoredProjectPath(path: string): boolean {
  const segments = path.split('/');
  for (const seg of segments) {
    if (seg === '__MACOSX' || seg === '.git' || seg === '.svn' || seg === '.hg') {
      return true;
    }
    if (seg === '.DS_Store' || seg === 'Thumbs.db' || seg.startsWith('._')) {
      return true;
    }
  }

  const base = segments[segments.length - 1].toLowerCase();
  if (base.endsWith('.synctex.gz') || base.endsWith('.run.xml')) {
    return true;
  }
  if (base === 'diff.pdf' || base === 'diff.tex') {
    return true;
  }

  const ext = getExtension(path);
  if (IGNORED_BUILD_EXTENSIONS.has(ext)) {
    return true;
  }

  return false;
}

function isLikelyText(path: string, bytes: Uint8Array): boolean {
  const ext = getExtension(path);
  if (TEXT_EXTENSIONS.has(ext)) return true;
  if (BINARY_EXTENSIONS.has(ext)) return false;

  // Fallback: reject NUL bytes and require valid UTF-8
  for (let i = 0; i < Math.min(bytes.length, 8192); i++) {
    if (bytes[i] === 0) return false;
  }
  try {
    utf8DecoderStrict.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function createProjectFileFromBytes(path: string, bytes: Uint8Array): ProjectFile {
  const normalizedPath = normalizeProjectPath(path);
  if (isLikelyText(normalizedPath, bytes)) {
    return {
      path: normalizedPath,
      kind: 'text',
      text: utf8DecoderLoose.decode(bytes),
    };
  }
  return {
    path: normalizedPath,
    kind: 'binary',
    bytes: new Uint8Array(bytes),
  };
}

function stripCommonTopDir(entries: Array<{ path: string; bytes: Uint8Array }>): {
  entries: Array<{ path: string; bytes: Uint8Array }>;
  strippedRoot?: string;
} {
  if (entries.length === 0) return { entries };

  let commonRoot: string | null = null;
  for (const entry of entries) {
    const slash = entry.path.indexOf('/');
    if (slash <= 0) {
      return { entries };
    }
    const root = entry.path.slice(0, slash);
    if (commonRoot === null) {
      commonRoot = root;
    } else if (commonRoot !== root) {
      return { entries };
    }
  }

  if (!commonRoot) return { entries };
  const prefix = `${commonRoot}/`;
  return {
    strippedRoot: commonRoot,
    entries: entries.map((e) => ({
      path: e.path.slice(prefix.length),
      bytes: e.bytes,
    })),
  };
}

export function detectMainFile(files: ProjectFile[]): string {
  const texFiles = files.filter((f) => {
    if (f.kind !== 'text') return false;
    const ext = getExtension(f.path);
    return ext === 'tex' || ext === 'ltx';
  });

  if (texFiles.length === 0) {
    throw new Error('Archive does not contain any .tex source file');
  }

  // 1. Exact `main.tex` at root, or shallowest `*/main.tex`
  const exactMain = texFiles.find((f) => f.path.toLowerCase() === 'main.tex');
  if (exactMain) return exactMain.path;

  const namedMains = texFiles
    .filter((f) => {
      const base = f.path.slice(f.path.lastIndexOf('/') + 1).toLowerCase();
      return base === 'main.tex';
    })
    .sort((a, b) => pathDepth(a.path) - pathDepth(b.path) || a.path.localeCompare(b.path));
  if (namedMains.length > 0) return namedMains[0].path;

  // 2. Shallowest `.tex` containing `\begin{document}`
  const withBeginDoc = texFiles
    .filter((f) => f.text && /\\begin\s*\{document\}/.test(f.text))
    .sort((a, b) => pathDepth(a.path) - pathDepth(b.path) || a.path.localeCompare(b.path));
  if (withBeginDoc.length > 0) return withBeginDoc[0].path;

  // 3. Shallowest / first `.tex`
  const sorted = [...texFiles].sort(
    (a, b) => pathDepth(a.path) - pathDepth(b.path) || a.path.localeCompare(b.path),
  );
  return sorted[0].path;
}

function pathDepth(path: string): number {
  let depth = 0;
  for (let i = 0; i < path.length; i++) {
    if (path.charCodeAt(i) === 47) depth++;
  }
  return depth;
}

function sortProjectFiles(files: ProjectFile[], mainFile: string): ProjectFile[] {
  return [...files].sort((a, b) => {
    if (a.path === mainFile) return -1;
    if (b.path === mainFile) return 1;
    return a.path.localeCompare(b.path);
  });
}

function buildProjectTreeFromRawEntries(
  rawEntries: Array<{ path: string; bytes: Uint8Array }>,
  sourceLabel?: string,
): ProjectTree {
  const cleaned: Array<{ path: string; bytes: Uint8Array }> = [];
  const seen = new Map<string, number>();

  for (const entry of rawEntries) {
    let normalized: string;
    try {
      normalized = normalizeProjectPath(entry.path);
    } catch {
      continue;
    }
    if (isIgnoredProjectPath(normalized)) continue;

    const existingIdx = seen.get(normalized);
    if (existingIdx !== undefined) {
      cleaned[existingIdx] = { path: normalized, bytes: entry.bytes };
    } else {
      seen.set(normalized, cleaned.length);
      cleaned.push({ path: normalized, bytes: entry.bytes });
    }
  }

  if (cleaned.length === 0) {
    throw new Error('Archive contains no usable LaTeX or asset files');
  }

  const { entries: strippedEntries, strippedRoot } = stripCommonTopDir(cleaned);
  const projectFiles = strippedEntries.map((e) => createProjectFileFromBytes(e.path, e.bytes));
  const mainFile = detectMainFile(projectFiles);

  return {
    mainFile,
    files: sortProjectFiles(projectFiles, mainFile),
    sourceLabel: sourceLabel || strippedRoot,
  };
}

function readTarString(buf: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const max = Math.min(buf.length, offset + length);
  while (end < max && buf[end] !== 0) {
    end++;
  }
  return utf8DecoderLoose.decode(buf.subarray(offset, end));
}

function readTarOctal(buf: Uint8Array, offset: number, length: number): number {
  // Handle GNU base-256 binary size encoding if highest bit is set
  if (offset < buf.length && (buf[offset] & 0x80) !== 0) {
    let val = buf[offset] & 0x7f;
    for (let i = 1; i < length; i++) {
      val = val * 256 + buf[offset + i];
    }
    return val;
  }
  const str = readTarString(buf, offset, length).trim();
  if (!str) return 0;
  const parsed = Number.parseInt(str, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parsePaxHeaders(data: Uint8Array): Record<string, string> {
  const result: Record<string, string> = {};
  const text = utf8DecoderLoose.decode(data);
  let pos = 0;
  while (pos < text.length) {
    const spaceIdx = text.indexOf(' ', pos);
    if (spaceIdx === -1) break;
    const len = Number.parseInt(text.slice(pos, spaceIdx), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const recordEnd = pos + len;
    const record = text.slice(spaceIdx + 1, recordEnd).replace(/\n$/, '');
    const eqIdx = record.indexOf('=');
    if (eqIdx > 0) {
      const key = record.slice(0, eqIdx);
      const val = record.slice(eqIdx + 1);
      result[key] = val;
    }
    pos = recordEnd;
  }
  return result;
}

function parseTar(tarBytes: Uint8Array): Array<{ path: string; bytes: Uint8Array }> {
  const entries: Array<{ path: string; bytes: Uint8Array }> = [];
  let offset = 0;
  let globalPaxPath: string | null = null;
  let nextPaxPath: string | null = null;
  let nextGnuLongName: string | null = null;

  while (offset + 512 <= tarBytes.length) {
    // Check for two consecutive 512-byte zero blocks (end-of-archive)
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (tarBytes[offset + i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const name = readTarString(tarBytes, offset, 100);
    const size = readTarOctal(tarBytes, offset + 124, 12);
    const typeFlag = String.fromCharCode(tarBytes[offset + 156]);
    const magic = readTarString(tarBytes, offset + 257, 6);
    const prefix = magic.startsWith('ustar') ? readTarString(tarBytes, offset + 345, 155) : '';

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBytes.length) {
      throw new Error('Truncated or corrupted TAR archive');
    }
    const payload = tarBytes.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    if (typeFlag === 'x') {
      const pax = parsePaxHeaders(payload);
      if (pax.path) nextPaxPath = pax.path;
      continue;
    }
    if (typeFlag === 'g') {
      const pax = parsePaxHeaders(payload);
      if (pax.path) globalPaxPath = pax.path;
      continue;
    }
    if (typeFlag === 'L') {
      nextGnuLongName = readTarString(payload, 0, payload.length);
      continue;
    }

    const fullPath =
      nextPaxPath ??
      nextGnuLongName ??
      (prefix ? `${prefix}/${name}` : name) ??
      globalPaxPath ??
      '';
    nextPaxPath = null;
    nextGnuLongName = null;

    // Regular file: '0' or '\0'
    if (typeFlag === '0' || typeFlag === '\0') {
      if (fullPath && !fullPath.endsWith('/')) {
        entries.push({
          path: fullPath,
          bytes: new Uint8Array(payload),
        });
      }
    }
  }

  return entries;
}

/**
 * Unpack a `.zip`, `.tar.gz`, `.tgz`, or `.tar` archive into a `ProjectTree`.
 */
export async function unpackArchive(file: File): Promise<ProjectTree> {
  const lower = file.name.toLowerCase();
  const raw = new Uint8Array(await file.arrayBuffer());

  let entries: Array<{ path: string; bytes: Uint8Array }>;

  if (lower.endsWith('.zip')) {
    let unzipped: Record<string, Uint8Array>;
    try {
      unzipped = unzipSync(raw);
    } catch (err) {
      throw new Error(
        `Failed to unpack ZIP archive "${file.name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    entries = [];
    for (const [entryPath, bytes] of Object.entries(unzipped)) {
      if (entryPath.endsWith('/')) continue;
      entries.push({ path: entryPath, bytes });
    }
  } else if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    let gunzipped: Uint8Array;
    try {
      gunzipped = gunzipSync(raw);
    } catch (err) {
      throw new Error(
        `Failed to decompress gzip archive "${file.name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    entries = parseTar(gunzipped);
  } else if (lower.endsWith('.tar')) {
    entries = parseTar(raw);
  } else {
    throw new Error(`Unsupported archive format: ${file.name}`);
  }

  return buildProjectTreeFromRawEntries(entries, file.name);
}

/**
 * Import one or more uploaded/dropped files or a directory upload.
 * - Single `.zip`/`.tar.gz`/`.tgz`/`.tar` -> unpacks into a full `ProjectTree` (`mode: 'archive'`).
 * - Multiple files / folder upload containing `.tex` -> builds a `ProjectTree` (`mode: 'archive'`).
 * - Single non-archive file or multiple non-TeX asset files -> returns `addedFiles` (`mode: 'files'`).
 */
export async function importUploadedFiles(
  files: FileList | File[],
): Promise<ImportUploadResult> {
  const list = Array.from(files);
  if (list.length === 0) {
    throw new Error('No files selected');
  }

  if (list.length === 1 && isArchiveFileName(list[0].name)) {
    const tree = await unpackArchive(list[0]);
    return {
      mode: 'archive',
      tree,
      label: list[0].name,
    };
  }

  const rawEntries: Array<{ path: string; bytes: Uint8Array }> = [];
  let hasRelativeFolder = false;

  for (const file of list) {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
    if (rel && rel.includes('/')) {
      hasRelativeFolder = true;
    }
    const rawPath = rel && rel.trim().length > 0 ? rel : file.name;
    const bytes = new Uint8Array(await file.arrayBuffer());
    rawEntries.push({ path: rawPath, bytes });
  }

  const hasTexFile = rawEntries.some((entry) => {
    try {
      const norm = normalizeProjectPath(entry.path);
      if (isIgnoredProjectPath(norm)) return false;
      const ext = getExtension(norm);
      return ext === 'tex' || ext === 'ltx';
    } catch {
      return false;
    }
  });

  if ((list.length >= 2 || hasRelativeFolder) && hasTexFile) {
    const firstRel = (list[0] as File & { webkitRelativePath?: string }).webkitRelativePath;
    const folderLabel =
      hasRelativeFolder && firstRel && firstRel.includes('/')
        ? firstRel.split('/')[0]
        : `${list.length} files`;
    const tree = buildProjectTreeFromRawEntries(rawEntries, folderLabel);
    return {
      mode: 'archive',
      tree,
      label: tree.sourceLabel ?? folderLabel,
    };
  }

  // Single file or multiple non-TeX asset files: add/update into existing project
  const addedFiles: ProjectFile[] = [];
  for (const entry of rawEntries) {
    const normalized = normalizeProjectPath(entry.path);
    if (isIgnoredProjectPath(normalized)) continue;
    addedFiles.push(createProjectFileFromBytes(normalized, entry.bytes));
  }

  if (addedFiles.length === 0) {
    throw new Error('No usable files found in upload');
  }

  return {
    mode: 'files',
    addedFiles,
    label: list.length === 1 ? list[0].name : `${addedFiles.length} files`,
  };
}

/**
 * Package a `ProjectTree` into a `.zip` byte buffer.
 */
export function createZipArchive(tree: ProjectTree): Uint8Array {
  const zipInput: Record<string, Uint8Array> = {};
  for (const file of tree.files) {
    const path = normalizeProjectPath(file.path);
    if (file.kind === 'text') {
      zipInput[path] = utf8Encoder.encode(file.text ?? '');
    } else {
      zipInput[path] = file.bytes ? new Uint8Array(file.bytes) : new Uint8Array();
    }
  }
  return zipSync(zipInput);
}
