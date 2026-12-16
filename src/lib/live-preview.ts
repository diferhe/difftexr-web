import { extractCitedKeys } from './bib-merge.ts';
import type { BibBackend, EngineKind } from './types';

export const LIVE_DIFF_DEBOUNCE_MS = 90;
export const LIVE_DRAFT_COMPILE_DEBOUNCE_MS = 180;
export const LIVE_FINALIZE_IDLE_MS = 1500;
export const LIVE_CURSOR_FOLLOW_DEBOUNCE_MS = 120;
export const MAX_AUX_CACHE_FILES = 32;
export const MAX_AUX_CACHE_TOTAL_BYTES = 4 * 1024 * 1024;

export interface CachedAuxFile {
  path: string;
  bytes: Uint8Array;
}

const CACHEABLE_AUX_RE = /\.(?:aux|bbl|toc|lof|lot|out|nav|snm|vrb)$/i;
const BBL_EXT_RE = /\.bbl$/i;
const RERUN_PATTERNS: ReadonlyArray<RegExp> = [
  /Rerun to get/i,
  /Label\(s\) may have changed/i,
  /There were undefined references/i,
  /There were undefined citations/i,
  /Citation [`'"]?[^\n`'"\]]+[`'"]?(?: on page \d+)? undefined/i,
  /No file [^\s)]+\.bbl\b/i,
  /Package biblatex Warning: Please \(re\)run/i,
  /Table widths have changed/i,
  /Rerun LaTeX/i,
];

const utf8Encoder = new TextEncoder();

function normalizeAuxRelPath(raw: string): string | null {
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return null;
  const slashNorm = raw.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!slashNorm || slashNorm.startsWith('/')) return null;

  const segments: string[] = [];
  for (const seg of slashNorm.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return null;
    segments.push(seg);
  }
  if (segments.length === 0) return null;
  return segments.join('/');
}

function toBytes(content: string | Uint8Array): Uint8Array {
  return content instanceof Uint8Array ? new Uint8Array(content) : utf8Encoder.encode(content);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function fnv1a32Hex(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Return `true` if `path` is a safe relative TeX auxiliary artifact eligible for
 * reuse across Live Preview single-pass draft compilations.
 */
export function isCacheableAuxPath(path: string): boolean {
  const norm = normalizeAuxRelPath(path);
  return norm !== null && CACHEABLE_AUX_RE.test(norm);
}

/**
 * Extract, normalize, clone, and size-bound cacheable `.aux`/`.bbl`/`.toc`/etc. files
 * produced inside BusyTeX's MEMFS working directory.
 */
export function extractCacheableAuxFiles(
  files: ReadonlyArray<{ path: string; content: string | Uint8Array }>,
  maxFiles = MAX_AUX_CACHE_FILES,
  maxTotalBytes = MAX_AUX_CACHE_TOTAL_BYTES,
): CachedAuxFile[] {
  if (!files || files.length === 0 || maxFiles <= 0 || maxTotalBytes <= 0) {
    return [];
  }

  const deduped = new Map<string, CachedAuxFile>();
  for (const entry of files) {
    const norm = normalizeAuxRelPath(entry.path);
    if (!norm || !CACHEABLE_AUX_RE.test(norm)) continue;
    deduped.set(norm.toLowerCase(), {
      path: norm,
      bytes: toBytes(entry.content),
    });
  }

  const sorted = Array.from(deduped.values()).sort((a, b) => a.path.localeCompare(b.path));
  const accepted: CachedAuxFile[] = [];
  let totalBytes = 0;

  for (const item of sorted) {
    if (accepted.length >= maxFiles) break;
    if (totalBytes + item.bytes.byteLength > maxTotalBytes) continue;
    totalBytes += item.bytes.byteLength;
    accepted.push(item);
  }

  return accepted;
}

/**
 * Merge cached auxiliary files into `baseFiles` without overriding any user-provided file,
 * cloning each cached `Uint8Array` so worker transfers never detach cached buffers.
 */
export function mergeCachedAuxFiles(
  baseFiles: ReadonlyArray<{ path: string; content: string | Uint8Array }>,
  cachedAux: ReadonlyArray<CachedAuxFile>,
): Array<{ path: string; content: string | Uint8Array }> {
  if (!cachedAux || cachedAux.length === 0) {
    return [...baseFiles];
  }

  const existingLower = new Set<string>();
  for (const file of baseFiles) {
    const norm = normalizeAuxRelPath(file.path);
    if (norm) {
      existingLower.add(norm.toLowerCase());
    }
  }

  const merged = [...baseFiles];
  for (const aux of cachedAux) {
    const norm = normalizeAuxRelPath(aux.path);
    if (!norm) continue;
    if (existingLower.has(norm.toLowerCase())) continue;
    existingLower.add(norm.toLowerCase());
    merged.push({
      path: norm,
      content: new Uint8Array(aux.bytes),
    });
  }

  return merged;
}

/**
 * Update the Live Preview auxiliary cache after a compilation completes, preserving cached
 * `.bbl` outputs across single-pass draft compiles and detecting non-`.bbl` aux changes.
 */
export function mergeUpdatedAuxCache(
  prevCache: ReadonlyArray<CachedAuxFile>,
  freshFiles: ReadonlyArray<CachedAuxFile>,
  wasDraft: boolean,
): { nextCache: CachedAuxFile[]; auxChanged: boolean } {
  const nextByLower = new Map<string, CachedAuxFile>();
  for (const item of freshFiles) {
    const norm = normalizeAuxRelPath(item.path);
    if (!norm || !CACHEABLE_AUX_RE.test(norm)) continue;
    nextByLower.set(norm.toLowerCase(), {
      path: norm,
      bytes: new Uint8Array(item.bytes),
    });
  }

  if (wasDraft) {
    for (const prev of prevCache) {
      if (!BBL_EXT_RE.test(prev.path)) continue;
      const lower = prev.path.toLowerCase();
      if (!nextByLower.has(lower)) {
        nextByLower.set(lower, {
          path: prev.path,
          bytes: new Uint8Array(prev.bytes),
        });
      }
    }
  }

  const prevNonBbl = new Map<string, Uint8Array>();
  for (const prev of prevCache) {
    if (!BBL_EXT_RE.test(prev.path)) {
      prevNonBbl.set(prev.path.toLowerCase(), prev.bytes);
    }
  }

  const nextNonBbl = new Map<string, Uint8Array>();
  for (const [lower, item] of nextByLower) {
    if (!BBL_EXT_RE.test(item.path)) {
      nextNonBbl.set(lower, item.bytes);
    }
  }

  let auxChanged = prevNonBbl.size !== nextNonBbl.size;
  if (!auxChanged) {
    for (const [lower, nextBytes] of nextNonBbl) {
      const prevBytes = prevNonBbl.get(lower);
      if (!prevBytes || !bytesEqual(prevBytes, nextBytes)) {
        auxChanged = true;
        break;
      }
    }
  }

  const nextCache = Array.from(nextByLower.values()).sort((a, b) => a.path.localeCompare(b.path));
  return { nextCache, auxChanged };
}

/**
 * Return `true` when the TeX log reports cross-reference/citation warnings or requests a rerun.
 */
export function logIndicatesRerunOrUnresolved(rawLog: string): boolean {
  if (!rawLog) return false;
  return RERUN_PATTERNS.some((pattern) => pattern.test(rawLog));
}

/**
 * Return `true` when a compile failure occurred while reading stale/corrupted cached aux files
 * (`.aux`, `.toc`, `.out`, `.lof`, `.lot`, `.bbl`), so the runner can cleanly invalidate and rebuild.
 */
export function logIndicatesAuxError(rawLog: string): boolean {
  if (!rawLog) return false;
  if (/File ended while scanning[^!\n]*\.(?:aux|toc|out|lof|lot|bbl)\b/i.test(rawLog)) {
    return true;
  }
  if (/!\s*Undefined control sequence[^\n]*[\r\n]+[^\n]*(?:Hy@|@fifthoffive|new@label)/i.test(rawLog)) {
    return true;
  }

  const lines = rawLog.split(/\r?\n/);
  let inAuxFile = false;
  for (const line of lines) {
    if (/\([^()\r\n]*\.(?:aux|toc|out|lof|lot|bbl)\b/i.test(line)) {
      const lastOpen = line.lastIndexOf('(');
      const lastClose = line.lastIndexOf(')');
      if (lastClose < lastOpen) {
        inAuxFile = true;
      }
    }
    if (inAuxFile && /^!\s+/.test(line)) {
      return true;
    }
    if (inAuxFile && line.includes(')')) {
      inAuxFile = false;
    }
  }

  return false;
}

/**
 * Compute a deterministic fingerprint covering bibliography backend, sorted cited keys, and
 * all `.bib` database contents so edits to citations or `.bib` files trigger a full rebuild.
 */
export function computeBibFingerprint(
  additionalFiles: ReadonlyArray<{ path: string; content: string | Uint8Array }>,
  texSources: string | ReadonlyArray<string>,
  bibBackend: BibBackend,
): string {
  const citedKeys = Array.from(extractCitedKeys(texSources)).sort();
  const bibEntries: string[] = [];

  for (const file of additionalFiles) {
    const norm = normalizeAuxRelPath(file.path) ?? file.path.replace(/\\/g, '/');
    if (!/\.bib$/i.test(norm)) continue;
    const bytes = toBytes(file.content);
    bibEntries.push(`${norm}:${bytes.byteLength}:${fnv1a32Hex(bytes)}`);
  }
  bibEntries.sort();

  return `${bibBackend}|cites:${citedKeys.join(',')}|bibs:${bibEntries.join(';')}`;
}

/**
 * Determine whether an intermediate Live Preview PDF whose compile finished after newer edits
 * arrived should still be published while the next draft compile runs.
 */
export function shouldPublishIntermediateLivePdf(params: {
  targetRevision: number;
  currentPdfRevision: number;
  activeEngine: EngineKind;
  currentEngine: EngineKind;
  activeBibBackend: BibBackend;
  currentBibBackend: BibBackend;
  targetProjectGen: number;
  currentProjectGen: number;
}): boolean {
  return (
    params.targetProjectGen === params.currentProjectGen &&
    params.activeEngine === params.currentEngine &&
    params.activeBibBackend === params.currentBibBackend &&
    params.targetRevision > params.currentPdfRevision
  );
}
