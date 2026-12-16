import { Gunzip, unzipSync, zipSync } from 'fflate';
import type { ImportUploadResult, ProjectFile, ProjectTree } from './types';

export type { ImportUploadResult };

export const PROJECT_LIMITS = {
  MAX_COMPRESSED_BYTES: 50 * 1024 * 1024,
  MAX_PROJECT_BYTES: 50 * 1024 * 1024,
  MAX_SINGLE_FILE_BYTES: 25 * 1024 * 1024,
  MAX_PROJECT_FILES: 500,
  MAX_PATH_LEN: 512,
  MAX_PATH_DEPTH: 32,
} as const;

export const MAX_COMPRESSED_BYTES = PROJECT_LIMITS.MAX_COMPRESSED_BYTES;
export const MAX_EXPANDED_BYTES = PROJECT_LIMITS.MAX_PROJECT_BYTES;
export const MAX_SINGLE_FILE_BYTES = PROJECT_LIMITS.MAX_SINGLE_FILE_BYTES;
export const MAX_ARCHIVE_FILES = PROJECT_LIMITS.MAX_PROJECT_FILES;
const MAX_TAR_METADATA_BYTES = 1 * 1024 * 1024;

const TEXT_EXTENSIONS = new Set([
  'tex',
  'ltx',
  'bib',
  'bbl',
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
const utf8Encoder = new TextEncoder();

export interface UnpackArchiveReport {
  tree: ProjectTree;
  skippedFiles: string[];
}

export interface RawArchiveEntry {
  path: string;
  bytes: Uint8Array;
}

interface WebKitFileSystemEntry {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
  readonly fullPath: string;
}

interface WebKitFileSystemFileEntry extends WebKitFileSystemEntry {
  readonly isFile: true;
  file(success: (file: File) => void, error?: (err: DOMException) => void): void;
}

interface WebKitFileSystemDirectoryReader {
  readEntries(
    success: (entries: WebKitFileSystemEntry[]) => void,
    error?: (err: DOMException) => void,
  ): void;
}

interface WebKitFileSystemDirectoryEntry extends WebKitFileSystemEntry {
  readonly isDirectory: true;
  createReader(): WebKitFileSystemDirectoryReader;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function formatMiB(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MiB`;
}

/**
 * Normalize and validate a relative project path to POSIX forward slashes.
 * Rejects empty paths, leading `/` or `\`, Windows drive prefixes (`C:...`),
 * ASCII control characters (`0x00..0x1f`, `0x7f`), `..` traversal,
 * nesting deeper than `PROJECT_LIMITS.MAX_PATH_DEPTH`, and paths longer than
 * `PROJECT_LIMITS.MAX_PATH_LEN`.
 * Strips redundant leading `./` and `.` segments.
 */
export function normalizeProjectPath(rawPath: string): string {
  if (!rawPath) {
    throw new Error('File path cannot be empty');
  }
  if (rawPath.length > PROJECT_LIMITS.MAX_PATH_LEN * 4) {
    throw new Error(
      `File path exceeds maximum length of ${PROJECT_LIMITS.MAX_PATH_LEN} characters`,
    );
  }
  if (hasControlChars(rawPath)) {
    throw new Error(`Invalid path containing control characters: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    throw new Error(`Absolute path is not allowed: ${rawPath}`);
  }
  if (/^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`Drive-qualified path is not allowed: ${rawPath}`);
  }

  const posix = rawPath.replace(/\\/g, '/');
  const parts = posix.split('/');
  const normalized: string[] = [];

  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      throw new Error(`Invalid path containing parent traversal (".."): ${rawPath}`);
    }
    if (/^[A-Za-z]:/.test(part)) {
      throw new Error(`Drive-qualified path is not allowed: ${rawPath}`);
    }
    normalized.push(part);
    if (normalized.length > PROJECT_LIMITS.MAX_PATH_DEPTH) {
      throw new Error(
        `File path exceeds maximum nesting depth of ${PROJECT_LIMITS.MAX_PATH_DEPTH}: ${rawPath}`,
      );
    }
  }

  if (normalized.length === 0) {
    throw new Error(`Invalid empty project path: ${rawPath}`);
  }

  const joined = normalized.join('/');
  if (utf8Encoder.encode(joined).byteLength > PROJECT_LIMITS.MAX_PATH_LEN) {
    throw new Error(
      `File path exceeds maximum length of ${PROJECT_LIMITS.MAX_PATH_LEN} bytes: ${joined.slice(0, 64)}...`,
    );
  }

  return joined;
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

export function isIgnoredProjectPath(path: string): boolean {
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

  const ext = getExtension(path);
  if (IGNORED_BUILD_EXTENSIONS.has(ext)) {
    return true;
  }

  return false;
}

function containsNulByte(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

/**
 * Convert raw bytes into a `ProjectFile` using strict UTF-8 and NUL validation for text files.
 * Known text extensions (`.tex`, `.bib`, `.bbl`, `.sty`, etc.) reject NUL bytes and invalid UTF-8
 * with an explicit error instead of silently corrupting source text.
 */
export function createProjectFileFromBytes(path: string, bytes: Uint8Array): ProjectFile {
  const normalizedPath = normalizeProjectPath(path);
  if (bytes.byteLength > MAX_SINGLE_FILE_BYTES) {
    throw new Error(
      `File "${normalizedPath}" exceeds maximum single-file size of ${formatMiB(MAX_SINGLE_FILE_BYTES)}`,
    );
  }

  const ext = getExtension(normalizedPath);
  if (TEXT_EXTENSIONS.has(ext)) {
    if (containsNulByte(bytes)) {
      throw new Error(
        `File "${normalizedPath}" contains NUL bytes and cannot be imported as UTF-8 text`,
      );
    }
    try {
      const text = utf8DecoderStrict.decode(bytes);
      return {
        path: normalizedPath,
        kind: 'text',
        text,
      };
    } catch {
      throw new Error(
        `File "${normalizedPath}" is not valid UTF-8 text; convert it to UTF-8 before importing`,
      );
    }
  }

  if (BINARY_EXTENSIONS.has(ext)) {
    return {
      path: normalizedPath,
      kind: 'binary',
      bytes: new Uint8Array(bytes),
    };
  }

  // Unknown extension: treat as UTF-8 text only if free of NUL bytes and valid UTF-8
  if (!containsNulByte(bytes)) {
    try {
      const text = utf8DecoderStrict.decode(bytes);
      return {
        path: normalizedPath,
        kind: 'text',
        text,
      };
    } catch {
      // Fall through to binary
    }
  }

  return {
    path: normalizedPath,
    kind: 'binary',
    bytes: new Uint8Array(bytes),
  };
}

function assertNoPathPrefixCollisions(paths: string[]): void {
  const dirPrefixes = new Set<string>();
  for (const p of paths) {
    const lower = p.toLowerCase();
    let idx = lower.indexOf('/');
    while (idx !== -1) {
      dirPrefixes.add(lower.slice(0, idx));
      idx = lower.indexOf('/', idx + 1);
    }
  }
  for (const p of paths) {
    if (dirPrefixes.has(p.toLowerCase())) {
      throw new Error(`Conflicting file and directory path in project: "${p}"`);
    }
  }
}

/**
 * Validate a project's file list against shared resource and path budgets
 * (`PROJECT_LIMITS`): file count, per-file size, total project bytes,
 * canonical path rules (length, depth, control chars, traversal), duplicate paths,
 * and file/directory prefix collisions.
 */
export function validateProjectLimits(files: ReadonlyArray<ProjectFile>): void {
  if (files.length > PROJECT_LIMITS.MAX_PROJECT_FILES) {
    throw new Error(
      `Project exceeds maximum file count of ${PROJECT_LIMITS.MAX_PROJECT_FILES}`,
    );
  }

  const seen = new Set<string>();
  const normalizedPaths: string[] = [];
  let totalBytes = 0;

  for (const file of files) {
    const normalized = normalizeProjectPath(file.path);
    if (seen.has(normalized)) {
      throw new Error(`Duplicate file path in project: "${normalized}"`);
    }
    seen.add(normalized);
    normalizedPaths.push(normalized);

    const fileBytes =
      file.kind === 'binary'
        ? (file.bytes?.byteLength ?? 0)
        : utf8Encoder.encode(file.text ?? '').byteLength;

    if (fileBytes > PROJECT_LIMITS.MAX_SINGLE_FILE_BYTES) {
      throw new Error(
        `File "${normalized}" exceeds maximum single-file size of ${formatMiB(PROJECT_LIMITS.MAX_SINGLE_FILE_BYTES)}`,
      );
    }

    totalBytes += fileBytes;
    if (totalBytes > PROJECT_LIMITS.MAX_PROJECT_BYTES) {
      throw new Error(
        `Project exceeds maximum total size of ${formatMiB(PROJECT_LIMITS.MAX_PROJECT_BYTES)}`,
      );
    }
  }

  assertNoPathPrefixCollisions(normalizedPaths);
}

function stripCommonTopDir(entries: RawArchiveEntry[]): {
  entries: RawArchiveEntry[];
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

export function buildProjectTreeFromRawEntries(
  rawEntries: RawArchiveEntry[],
  sourceLabel?: string,
): UnpackArchiveReport {
  const cleaned: RawArchiveEntry[] = [];
  const seen = new Set<string>();
  const skippedFiles: string[] = [];
  let totalBytes = 0;

  for (const entry of rawEntries) {
    if (entry.path === '.' || entry.path === './' || entry.path.endsWith('/')) {
      continue;
    }

    const normalized = normalizeProjectPath(entry.path);
    if (isIgnoredProjectPath(normalized)) {
      skippedFiles.push(normalized);
      continue;
    }

    if (seen.has(normalized)) {
      throw new Error(`Duplicate file path in archive: "${normalized}"`);
    }
    seen.add(normalized);

    if (cleaned.length + 1 > MAX_ARCHIVE_FILES) {
      throw new Error(`Archive exceeds maximum file count of ${MAX_ARCHIVE_FILES}`);
    }
    if (entry.bytes.byteLength > MAX_SINGLE_FILE_BYTES) {
      throw new Error(
        `File "${normalized}" exceeds maximum single-file size of ${formatMiB(MAX_SINGLE_FILE_BYTES)}`,
      );
    }
    totalBytes += entry.bytes.byteLength;
    if (totalBytes > MAX_EXPANDED_BYTES) {
      throw new Error(
        `Archive exceeds maximum expanded size of ${formatMiB(MAX_EXPANDED_BYTES)}`,
      );
    }

    cleaned.push({ path: normalized, bytes: entry.bytes });
  }

  if (cleaned.length === 0) {
    throw new Error('Archive contains no usable LaTeX or asset files');
  }

  assertNoPathPrefixCollisions(cleaned.map((e) => e.path));

  const { entries: strippedEntries, strippedRoot } = stripCommonTopDir(cleaned);
  assertNoPathPrefixCollisions(strippedEntries.map((e) => e.path));

  const projectFiles = strippedEntries.map((e) => createProjectFileFromBytes(e.path, e.bytes));
  const mainFile = detectMainFile(projectFiles);

  return {
    tree: {
      mainFile,
      files: sortProjectFiles(projectFiles, mainFile),
      sourceLabel: sourceLabel || strippedRoot,
    },
    skippedFiles,
  };
}

function readTarBytesString(buf: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const max = Math.min(buf.length, offset + length);
  while (end < max && buf[end] !== 0) {
    end++;
  }
  try {
    return utf8DecoderStrict.decode(buf.subarray(offset, end));
  } catch {
    throw new Error(`Invalid UTF-8 string in TAR header at offset ${offset}`);
  }
}

function readTarAsciiField(buf: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const max = Math.min(buf.length, offset + length);
  while (end < max && buf[end] !== 0) {
    end++;
  }
  let out = '';
  for (let i = offset; i < end; i++) {
    out += String.fromCharCode(buf[i]);
  }
  return out;
}

function readTarOctalStrict(
  buf: Uint8Array,
  offset: number,
  length: number,
  fieldName: string,
  allowBase256: boolean,
  allowEmptyZero: boolean,
): number {
  if (offset < 0 || offset + length > buf.length) {
    throw new Error(`Truncated TAR header reading ${fieldName}`);
  }

  if (allowBase256 && (buf[offset] & 0x80) !== 0) {
    // GNU base-256 binary encoding: bit 0x40 indicates negative two's complement
    if ((buf[offset] & 0x40) !== 0) {
      throw new Error(`Invalid negative TAR ${fieldName} field`);
    }
    let val = buf[offset] & 0x7f;
    for (let i = 1; i < length; i++) {
      val = val * 256 + buf[offset + i];
      if (!Number.isSafeInteger(val)) {
        throw new Error(`TAR ${fieldName} exceeds maximum safe integer`);
      }
    }
    return val;
  }

  const raw = readTarAsciiField(buf, offset, length).trim();
  if (raw.length === 0) {
    if (allowEmptyZero) return 0;
    throw new Error(`Missing TAR ${fieldName} field`);
  }

  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid TAR octal ${fieldName} field: "${raw}"`);
  }

  const parsed = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`TAR ${fieldName} out of valid range: "${raw}"`);
  }

  return parsed;
}

function verifyTarHeaderChecksum(buf: Uint8Array, offset: number): void {
  const expected = readTarOctalStrict(buf, offset + 148, 8, 'checksum', false, false);
  let unsignedSum = 0;
  let signedSum = 0;

  for (let i = 0; i < 512; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : buf[offset + i];
    unsignedSum += byte;
    signedSum += byte >= 128 ? byte - 256 : byte;
  }

  if (expected !== unsignedSum && expected !== signedSum) {
    throw new Error(`Invalid TAR header checksum at offset ${offset}`);
  }
}

/**
 * Parse POSIX PAX extended header records directly on the raw UTF-8 byte slice.
 * Each record has the exact format `<byte-length> <keyword>=<value>\n`.
 */
export function parsePaxHeaders(data: Uint8Array): Record<string, string> {
  const result: Record<string, string> = {};
  let pos = 0;

  while (pos < data.length) {
    let spaceIdx = pos;
    while (spaceIdx < data.length && data[spaceIdx] !== 0x20) {
      const b = data[spaceIdx];
      if (b < 0x30 || b > 0x39) {
        throw new Error(`Invalid PAX header length at byte offset ${pos}`);
      }
      spaceIdx++;
    }

    if (spaceIdx === pos || spaceIdx >= data.length) {
      throw new Error(`Malformed PAX header record at byte offset ${pos}`);
    }

    let lenStr = '';
    for (let i = pos; i < spaceIdx; i++) {
      lenStr += String.fromCharCode(data[i]);
    }
    const recordLen = Number.parseInt(lenStr, 10);
    const minLen = spaceIdx - pos + 3; // digits + ' ' + at least 1 char + '\n'
    if (!Number.isSafeInteger(recordLen) || recordLen < minLen || pos + recordLen > data.length) {
      throw new Error(`Invalid PAX header record length ${lenStr} at byte offset ${pos}`);
    }

    const recordEnd = pos + recordLen;
    if (data[recordEnd - 1] !== 0x0a) {
      throw new Error(`PAX header record missing terminating newline at byte offset ${pos}`);
    }

    const content = data.subarray(spaceIdx + 1, recordEnd - 1);
    const eqIdx = content.indexOf(0x3d); // '='
    if (eqIdx <= 0) {
      throw new Error(`Malformed PAX header key=value at byte offset ${pos}`);
    }

    let key: string;
    let val: string;
    try {
      key = utf8DecoderStrict.decode(content.subarray(0, eqIdx));
      val = utf8DecoderStrict.decode(content.subarray(eqIdx + 1));
    } catch {
      throw new Error(`Invalid UTF-8 in PAX header record at byte offset ${pos}`);
    }

    result[key] = val;
    pos = recordEnd;
  }

  return result;
}

function parsePaxSize(sizeText: string): number {
  if (!/^\d+$/.test(sizeText)) {
    throw new Error(`Invalid PAX size override: "${sizeText}"`);
  }
  const parsed = Number.parseInt(sizeText, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`PAX size override out of range: "${sizeText}"`);
  }
  return parsed;
}

function isPosixUstarHeader(tarBytes: Uint8Array, offset: number): boolean {
  // POSIX.1-1988 ustar magic is "ustar\0" at 257..263 (whereas GNU tar uses "ustar ")
  return (
    tarBytes[offset + 257] === 0x75 && // u
    tarBytes[offset + 258] === 0x73 && // s
    tarBytes[offset + 259] === 0x74 && // t
    tarBytes[offset + 260] === 0x61 && // a
    tarBytes[offset + 261] === 0x72 && // r
    tarBytes[offset + 262] === 0x00
  );
}

function isAllZero(buf: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

export function parseTar(tarBytes: Uint8Array): RawArchiveEntry[] {
  if (tarBytes.byteLength > MAX_EXPANDED_BYTES) {
    throw new Error(
      `TAR archive exceeds maximum expanded size of ${formatMiB(MAX_EXPANDED_BYTES)}`,
    );
  }

  const entries: RawArchiveEntry[] = [];
  let offset = 0;
  let globalPaxPath: string | null = null;
  let globalPaxSize: number | null = null;
  let nextPaxPath: string | null = null;
  let nextPaxSize: number | null = null;
  let nextGnuLongName: string | null = null;
  let totalExtractedBytes = 0;

  while (offset + 512 <= tarBytes.length) {
    if (isAllZero(tarBytes, offset, offset + 512)) {
      offset += 512;
      break;
    }

    verifyTarHeaderChecksum(tarBytes, offset);

    const typeByte = tarBytes[offset + 156];
    const typeFlag = String.fromCharCode(typeByte);
    const isMetadataEntry =
      typeFlag === 'x' || typeFlag === 'g' || typeFlag === 'L' || typeFlag === 'K';

    const headerSize = readTarOctalStrict(
      tarBytes,
      offset + 124,
      12,
      'size',
      true,
      typeFlag === '5',
    );

    const effectiveSize = isMetadataEntry
      ? headerSize
      : (nextPaxSize ?? globalPaxSize ?? headerSize);

    if (!Number.isSafeInteger(effectiveSize) || effectiveSize < 0) {
      throw new Error(`Invalid TAR entry size: ${effectiveSize}`);
    }

    if (isMetadataEntry && effectiveSize > MAX_TAR_METADATA_BYTES) {
      throw new Error('TAR metadata header exceeds maximum allowed size');
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + effectiveSize;
    if (!Number.isSafeInteger(dataEnd) || dataEnd < dataStart || dataEnd > tarBytes.length) {
      throw new Error('Truncated or corrupted TAR archive');
    }

    const paddedSize = Math.ceil(effectiveSize / 512) * 512;
    const nextOffset = dataStart + paddedSize;
    if (
      !Number.isSafeInteger(paddedSize) ||
      paddedSize < 0 ||
      !Number.isSafeInteger(nextOffset) ||
      nextOffset <= offset ||
      nextOffset > tarBytes.length
    ) {
      throw new Error('Truncated or corrupted TAR archive block alignment');
    }

    const payload = tarBytes.subarray(dataStart, dataEnd);
    offset = nextOffset;

    if (typeFlag === 'x') {
      const pax = parsePaxHeaders(payload);
      if (pax.path !== undefined) nextPaxPath = pax.path;
      if (pax.size !== undefined) nextPaxSize = parsePaxSize(pax.size);
      continue;
    }
    if (typeFlag === 'g') {
      const pax = parsePaxHeaders(payload);
      if (pax.path !== undefined) globalPaxPath = pax.path;
      if (pax.size !== undefined) globalPaxSize = parsePaxSize(pax.size);
      continue;
    }
    if (typeFlag === 'L') {
      nextGnuLongName = readTarBytesString(payload, 0, payload.length);
      continue;
    }
    if (typeFlag === 'K') {
      // GNU LongLink target for symlinks; ignore safely without clearing filename metadata
      continue;
    }

    // Only decode fixed-width fallback header name/prefix when no PAX or GNU LongLink
    // override is active, because GNU tar truncates fixed-width names at 100 bytes
    // which can split a multi-byte UTF-8 character across byte 100.
    let fullPath: string;
    if (nextPaxPath !== null) {
      fullPath = nextPaxPath;
    } else if (nextGnuLongName !== null) {
      fullPath = nextGnuLongName;
    } else if (globalPaxPath !== null) {
      fullPath = globalPaxPath;
    } else {
      const headerStart = dataStart - 512;
      const headerName = readTarBytesString(tarBytes, headerStart, 100);
      const prefix = isPosixUstarHeader(tarBytes, headerStart)
        ? readTarBytesString(tarBytes, headerStart + 345, 155)
        : '';
      fullPath = prefix ? `${prefix}/${headerName}` : headerName;
    }
    nextPaxPath = null;
    nextPaxSize = null;
    nextGnuLongName = null;

    // Regular file: '0' or '\0'
    if (typeFlag === '0' || typeFlag === '\0') {
      if (fullPath && !fullPath.endsWith('/')) {
        if (entries.length + 1 > MAX_ARCHIVE_FILES) {
          throw new Error(`TAR archive exceeds maximum file count of ${MAX_ARCHIVE_FILES}`);
        }
        if (effectiveSize > MAX_SINGLE_FILE_BYTES) {
          throw new Error(
            `TAR entry "${fullPath}" exceeds maximum single-file size of ${formatMiB(MAX_SINGLE_FILE_BYTES)}`,
          );
        }
        totalExtractedBytes += effectiveSize;
        if (totalExtractedBytes > MAX_EXPANDED_BYTES) {
          throw new Error(
            `TAR archive exceeds maximum expanded size of ${formatMiB(MAX_EXPANDED_BYTES)}`,
          );
        }

        entries.push({
          path: fullPath,
          bytes: new Uint8Array(payload),
        });
      }
    }
  }

  // Reject partial/truncated trailing non-zero blocks (< 512 bytes)
  if (offset < tarBytes.length) {
    const remaining = tarBytes.length - offset;
    if (remaining < 512 && !isAllZero(tarBytes, offset, tarBytes.length)) {
      throw new Error('Truncated or corrupted TAR archive: partial trailing header block');
    }
  }

  return entries;
}

function gunzipBounded(raw: Uint8Array, fileName: string): Uint8Array {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  const gunzip = new Gunzip((chunk) => {
    totalBytes += chunk.byteLength;
    if (totalBytes > MAX_EXPANDED_BYTES) {
      throw new Error(
        `Gzip archive "${fileName}" exceeds maximum expanded size of ${formatMiB(MAX_EXPANDED_BYTES)}`,
      );
    }
    chunks.push(chunk);
  });

  const CHUNK_SIZE = 65_536;
  try {
    if (raw.byteLength === 0) {
      throw new Error('Empty gzip stream');
    }
    for (let offset = 0; offset < raw.byteLength; offset += CHUNK_SIZE) {
      const end = Math.min(offset + CHUNK_SIZE, raw.byteLength);
      gunzip.push(raw.subarray(offset, end), end >= raw.byteLength);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('exceeds maximum expanded size')) {
      throw err;
    }
    throw new Error(
      `Failed to decompress gzip archive "${fileName}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const combined = new Uint8Array(totalBytes);
  let pos = 0;
  for (const chunk of chunks) {
    combined.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return combined;
}

function unzipBounded(raw: Uint8Array, fileName: string): RawArchiveEntry[] {
  let fileCount = 0;
  let declaredExpandedBytes = 0;
  const seenLiteralPaths = new Set<string>();
  const seenCanonicalPaths = new Set<string>();
  let filterError: Error | null = null;

  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(raw, {
      filter(info) {
        try {
          if (info.name === '.' || info.name === './' || info.name.endsWith('/')) {
            return false;
          }
          if (seenLiteralPaths.has(info.name)) {
            throw new Error(`Duplicate file path in ZIP archive: "${info.name}"`);
          }
          seenLiteralPaths.add(info.name);

          const normalized = normalizeProjectPath(info.name);
          if (isIgnoredProjectPath(normalized)) {
            // Skip decompressing ignored files; we still record them in skippedFiles below
            return false;
          }
          if (seenCanonicalPaths.has(normalized)) {
            throw new Error(`Duplicate file path in ZIP archive: "${normalized}"`);
          }
          seenCanonicalPaths.add(normalized);

          fileCount++;
          if (fileCount > MAX_ARCHIVE_FILES) {
            throw new Error(`ZIP archive exceeds maximum file count of ${MAX_ARCHIVE_FILES}`);
          }
          // Stored ZIP entries (compression === 0) slice info.size directly in fflate,
          // ignoring info.originalSize; reject mismatched headers before allocation.
          if (info.compression === 0 && info.size !== info.originalSize) {
            throw new Error(
              `Invalid stored ZIP entry "${normalized}": compressed size (${info.size}) does not match uncompressed size (${info.originalSize})`,
            );
          }
          if (info.size > MAX_SINGLE_FILE_BYTES || info.originalSize > MAX_SINGLE_FILE_BYTES) {
            throw new Error(
              `ZIP entry "${normalized}" exceeds maximum single-file size of ${formatMiB(MAX_SINGLE_FILE_BYTES)}`,
            );
          }
          const allocBytes =
            info.compression === 0 ? info.size : Math.max(info.size, info.originalSize);
          declaredExpandedBytes += allocBytes;
          if (declaredExpandedBytes > MAX_EXPANDED_BYTES) {
            throw new Error(
              `ZIP archive exceeds maximum expanded size of ${formatMiB(MAX_EXPANDED_BYTES)}`,
            );
          }
          return true;
        } catch (err) {
          filterError = err instanceof Error ? err : new Error(String(err));
          throw filterError;
        }
      },
    });
  } catch (err) {
    if (filterError) {
      throw filterError;
    }
    throw new Error(
      `Failed to unpack ZIP archive "${fileName}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const entries: RawArchiveEntry[] = [];
  let actualExpandedBytes = 0;

  // Include any ignored paths seen during filter so skippedFiles reports them
  for (const literalPath of seenLiteralPaths) {
    const normalized = normalizeProjectPath(literalPath);
    if (isIgnoredProjectPath(normalized)) {
      entries.push({ path: literalPath, bytes: new Uint8Array(0) });
    }
  }

  for (const [entryPath, bytes] of Object.entries(unzipped)) {
    if (entryPath.endsWith('/')) continue;
    if (bytes.byteLength > MAX_SINGLE_FILE_BYTES) {
      throw new Error(
        `ZIP entry "${entryPath}" exceeds maximum single-file size of ${formatMiB(MAX_SINGLE_FILE_BYTES)}`,
      );
    }
    actualExpandedBytes += bytes.byteLength;
    if (actualExpandedBytes > MAX_EXPANDED_BYTES) {
      throw new Error(
        `ZIP archive exceeds maximum expanded size of ${formatMiB(MAX_EXPANDED_BYTES)}`,
      );
    }
    entries.push({ path: entryPath, bytes });
  }

  return entries;
}

/**
 * Synchronous, Node-testable archive unpacker for `.zip`, `.tar.gz`, `.tgz`, and `.tar` bytes.
 */
export function unpackArchiveBytes(raw: Uint8Array, fileName: string): UnpackArchiveReport {
  if (raw.byteLength > MAX_COMPRESSED_BYTES) {
    throw new Error(
      `Archive "${fileName}" exceeds maximum compressed size of ${formatMiB(MAX_COMPRESSED_BYTES)}`,
    );
  }

  const lower = fileName.toLowerCase();
  let entries: RawArchiveEntry[];

  if (lower.endsWith('.zip')) {
    entries = unzipBounded(raw, fileName);
  } else if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    const gunzipped = gunzipBounded(raw, fileName);
    entries = parseTar(gunzipped);
  } else if (lower.endsWith('.tar')) {
    entries = parseTar(raw);
  } else {
    throw new Error(`Unsupported archive format: ${fileName}`);
  }

  return buildProjectTreeFromRawEntries(entries, fileName);
}

/**
 * Unpack an archive File off the main thread in `archive-worker.ts` when Web Workers
 * are available, falling back to inline unpacking in Node or worker environments.
 */
export async function unpackArchiveInWorker(file: File): Promise<UnpackArchiveReport> {
  if (file.size > MAX_COMPRESSED_BYTES) {
    throw new Error(
      `Archive "${file.name}" exceeds maximum compressed size of ${formatMiB(MAX_COMPRESSED_BYTES)}`,
    );
  }

  const buffer = await file.arrayBuffer();

  if (typeof Worker !== 'undefined' && typeof window !== 'undefined') {
    return new Promise<UnpackArchiveReport>((resolve, reject) => {
      const worker = new Worker(new URL('./archive-worker.ts', import.meta.url), {
        type: 'module',
      });

      const cleanup = () => {
        worker.terminate();
      };

      worker.onmessage = (
        event: MessageEvent<
          { ok: true; report: UnpackArchiveReport } | { ok: false; error: string }
        >,
      ) => {
        cleanup();
        if (event.data.ok) {
          resolve(event.data.report);
        } else {
          reject(new Error(event.data.error));
        }
      };

      worker.onerror = (event: ErrorEvent) => {
        cleanup();
        reject(new Error(event.message || `Archive worker failed unpacking "${file.name}"`));
      };

      worker.postMessage({ fileName: file.name, buffer }, [buffer]);
    });
  }

  return unpackArchiveBytes(new Uint8Array(buffer), file.name);
}

/**
 * Unpack a `.zip`, `.tar.gz`, `.tgz`, or `.tar` archive into a `ProjectTree`.
 */
export async function unpackArchive(file: File): Promise<ProjectTree> {
  const report = await unpackArchiveInWorker(file);
  return report.tree;
}

async function importPreparedEntries(
  items: Array<{ path: string; file: File }>,
  hasRelativeFolder: boolean,
): Promise<ImportUploadResult> {
  if (items.length === 0) {
    throw new Error('No files selected');
  }

  if (items.length === 1 && !hasRelativeFolder && isArchiveFileName(items[0].file.name)) {
    const report = await unpackArchiveInWorker(items[0].file);
    return {
      mode: 'archive',
      tree: report.tree,
      label: items[0].file.name,
      skippedFiles: report.skippedFiles,
    };
  }

  if (items.length > MAX_ARCHIVE_FILES * 2) {
    throw new Error(`Upload exceeds maximum file count of ${MAX_ARCHIVE_FILES}`);
  }

  const rawEntries: RawArchiveEntry[] = [];
  let totalBytes = 0;

  for (const item of items) {
    if (item.file.size > MAX_SINGLE_FILE_BYTES) {
      throw new Error(
        `File "${item.path}" exceeds maximum single-file size of ${formatMiB(MAX_SINGLE_FILE_BYTES)}`,
      );
    }
    totalBytes += item.file.size;
    if (totalBytes > MAX_EXPANDED_BYTES) {
      throw new Error(
        `Upload exceeds maximum total size of ${formatMiB(MAX_EXPANDED_BYTES)}`,
      );
    }
    const bytes = new Uint8Array(await item.file.arrayBuffer());
    rawEntries.push({ path: item.path, bytes });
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

  if ((items.length >= 2 || hasRelativeFolder) && hasTexFile) {
    const firstPath = items[0].path;
    const folderLabel =
      hasRelativeFolder && firstPath.includes('/')
        ? firstPath.split('/')[0]
        : `${items.length} files`;
    const report = buildProjectTreeFromRawEntries(rawEntries, folderLabel);
    return {
      mode: 'archive',
      tree: report.tree,
      label: report.tree.sourceLabel ?? folderLabel,
      skippedFiles: report.skippedFiles,
    };
  }

  // Single file or multiple non-TeX asset files: add/update into existing project
  const addedFiles: ProjectFile[] = [];
  const skippedFiles: string[] = [];
  const seen = new Set<string>();

  for (const entry of rawEntries) {
    const normalized = normalizeProjectPath(entry.path);
    if (isIgnoredProjectPath(normalized)) {
      skippedFiles.push(normalized);
      continue;
    }
    if (seen.has(normalized)) {
      throw new Error(`Duplicate file path in upload: "${normalized}"`);
    }
    seen.add(normalized);
    addedFiles.push(createProjectFileFromBytes(normalized, entry.bytes));
  }

  if (addedFiles.length === 0) {
    throw new Error('No usable files found in upload');
  }

  assertNoPathPrefixCollisions(addedFiles.map((f) => f.path));

  return {
    mode: 'files',
    addedFiles,
    label: items.length === 1 ? items[0].file.name : `${addedFiles.length} files`,
    skippedFiles,
  };
}

/**
 * Import one or more uploaded/dropped files or a directory upload.
 * - Single `.zip`/`.tar.gz`/`.tgz`/`.tar` -> unpacks into a full `ProjectTree` (`mode: 'archive'`).
 * - Multiple files / folder upload containing `.tex` -> builds a `ProjectTree` (`mode: 'archive'`).
 * - Single non-archive file or multiple non-TeX asset files -> returns `addedFiles` (`mode: 'files'`).
 */
export async function importUploadedFiles(files: FileList | File[]): Promise<ImportUploadResult> {
  const list = Array.from(files);
  if (list.length === 0) {
    throw new Error('No files selected');
  }

  let hasRelativeFolder = false;
  const items = list.map((file) => {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
    if (rel && rel.includes('/')) {
      hasRelativeFolder = true;
    }
    const rawPath = rel && rel.trim().length > 0 ? rel : file.name;
    return { path: rawPath, file };
  });

  return importPreparedEntries(items, hasRelativeFolder);
}

function readAllDirectoryEntries(
  reader: WebKitFileSystemDirectoryReader,
): Promise<WebKitFileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    const results: WebKitFileSystemEntry[] = [];
    const readBatch = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) {
            resolve(results);
          } else {
            results.push(...batch);
            readBatch();
          }
        },
        (err) => reject(err),
      );
    };
    readBatch();
  });
}

function readFileEntry(entry: WebKitFileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file(resolve, reject);
  });
}

async function collectDroppedEntry(
  entry: WebKitFileSystemEntry,
  parentPath: string,
  out: Array<{ path: string; file: File }>,
): Promise<void> {
  if (out.length > MAX_ARCHIVE_FILES * 2) {
    throw new Error(`Dropped folder exceeds maximum file count of ${MAX_ARCHIVE_FILES}`);
  }

  const relativePath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
  if (entry.isFile) {
    const file = await readFileEntry(entry as WebKitFileSystemFileEntry);
    out.push({ path: relativePath, file });
    return;
  }

  if (entry.isDirectory) {
    // Skip VCS/macOS metadata directories early without traversing them
    if (
      entry.name === '__MACOSX' ||
      entry.name === '.git' ||
      entry.name === '.svn' ||
      entry.name === '.hg'
    ) {
      return;
    }
    const dir = entry as WebKitFileSystemDirectoryEntry;
    const children = await readAllDirectoryEntries(dir.createReader());
    for (const child of children) {
      await collectDroppedEntry(child, relativePath, out);
    }
  }
}

/**
 * Import files or recursively traversed folders from a drag-and-drop `DataTransfer`.
 */
export async function importDroppedDataTransfer(dt: DataTransfer): Promise<ImportUploadResult> {
  // Synchronously snapshot DataTransfer entries and files before any await
  const fallbackFiles = Array.from(dt.files ?? []);
  const rootEntries: WebKitFileSystemEntry[] = [];
  let hasDirectory = false;

  if (dt.items && dt.items.length > 0) {
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i] as DataTransferItem & {
        webkitGetAsEntry?: () => WebKitFileSystemEntry | null;
      };
      if (typeof item.webkitGetAsEntry === 'function') {
        const entry = item.webkitGetAsEntry();
        if (entry) {
          if (entry.isDirectory) hasDirectory = true;
          rootEntries.push(entry);
        }
      }
    }
  }

  if (rootEntries.length > 0) {
    const collected: Array<{ path: string; file: File }> = [];
    for (const entry of rootEntries) {
      await collectDroppedEntry(entry, '', collected);
    }
    if (collected.length > 0) {
      return importPreparedEntries(collected, hasDirectory);
    }
  }

  return importUploadedFiles(fallbackFiles);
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
