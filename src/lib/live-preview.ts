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

function stripTexLineComments(texSource: string): string {
  const lines = texSource.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    let commentIdx = -1;
    for (let i = 0; i < line.length; i++) {
      if (line.charCodeAt(i) === 37 /* '%' */) {
        let backslashes = 0;
        let j = i - 1;
        while (j >= 0 && line.charCodeAt(j) === 92 /* '\\' */) {
          backslashes++;
          j--;
        }
        if ((backslashes & 1) === 0) {
          commentIdx = i;
          break;
        }
      }
    }
    out.push(commentIdx === -1 ? line : line.slice(0, commentIdx));
  }
  return out.join('\n');
}

function capCacheableAuxEntries(
  sorted: ReadonlyArray<CachedAuxFile>,
  maxFiles: number,
  maxTotalBytes: number,
): CachedAuxFile[] {
  if (maxFiles <= 0 || maxTotalBytes <= 0 || sorted.length === 0) {
    return [];
  }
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

function recordPathAndAncestors(
  normLower: string,
  filesLower: Set<string>,
  dirsLower: Set<string>,
): void {
  filesLower.add(normLower);
  const parts = normLower.split('/');
  for (let i = 1; i < parts.length; i++) {
    dirsLower.add(parts.slice(0, i).join('/'));
  }
}

function hasPathOrPrefixCollisionLower(
  normLower: string,
  filesLower: ReadonlySet<string>,
  dirsLower: ReadonlySet<string>,
): boolean {
  if (filesLower.has(normLower) || dirsLower.has(normLower)) {
    return true;
  }
  const parts = normLower.split('/');
  for (let i = 1; i < parts.length; i++) {
    if (filesLower.has(parts.slice(0, i).join('/'))) {
      return true;
    }
  }
  return false;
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
  return capCacheableAuxEntries(sorted, maxFiles, maxTotalBytes);
}

/**
 * Merge cached auxiliary files into `baseFiles` without overriding any user-provided file or
 * creating file/directory prefix collisions in MEMFS, cloning each cached `Uint8Array`.
 */
export function mergeCachedAuxFiles(
  baseFiles: ReadonlyArray<{ path: string; content: string | Uint8Array }>,
  cachedAux: ReadonlyArray<CachedAuxFile>,
): Array<{ path: string; content: string | Uint8Array }> {
  if (!cachedAux || cachedAux.length === 0) {
    return [...baseFiles];
  }

  const existingFilesLower = new Set<string>();
  const existingDirsLower = new Set<string>();
  for (const file of baseFiles) {
    const norm = normalizeAuxRelPath(file.path);
    if (norm) {
      recordPathAndAncestors(norm.toLowerCase(), existingFilesLower, existingDirsLower);
    }
  }

  const merged = [...baseFiles];
  for (const aux of cachedAux) {
    const norm = normalizeAuxRelPath(aux.path);
    if (!norm) continue;
    const normLower = norm.toLowerCase();
    if (hasPathOrPrefixCollisionLower(normLower, existingFilesLower, existingDirsLower)) {
      continue;
    }
    recordPathAndAncestors(normLower, existingFilesLower, existingDirsLower);
    merged.push({
      path: norm,
      content: new Uint8Array(aux.bytes),
    });
  }

  return merged;
}

/**
 * Update the Live Preview auxiliary cache after a compilation completes, preserving cached
 * `.bbl` outputs across single-pass draft compiles, enforcing cache limits on the merged
 * result, and detecting non-`.bbl` aux changes.
 */
export function mergeUpdatedAuxCache(
  prevCache: ReadonlyArray<CachedAuxFile>,
  freshFiles: ReadonlyArray<CachedAuxFile>,
  wasDraft: boolean,
  maxFiles = MAX_AUX_CACHE_FILES,
  maxTotalBytes = MAX_AUX_CACHE_TOTAL_BYTES,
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

  const sorted = Array.from(nextByLower.values()).sort((a, b) => a.path.localeCompare(b.path));
  const nextCache = capCacheableAuxEntries(sorted, maxFiles, maxTotalBytes);

  const prevNonBbl = new Map<string, Uint8Array>();
  for (const prev of prevCache) {
    if (!BBL_EXT_RE.test(prev.path)) {
      prevNonBbl.set(prev.path.toLowerCase(), prev.bytes);
    }
  }

  const nextNonBbl = new Map<string, Uint8Array>();
  for (const item of nextCache) {
    if (!BBL_EXT_RE.test(item.path)) {
      nextNonBbl.set(item.path.toLowerCase(), item.bytes);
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

function extractBibDirectives(texSources: string | ReadonlyArray<string>): {
  styles: string[];
  dbs: string[];
  nociteAll: boolean;
} {
  const sources = typeof texSources === 'string' ? [texSources] : texSources;
  const styles: string[] = [];
  const dbs: string[] = [];
  let nociteAll = false;

  const styleRe = /\\bibliographystyle(?:\s*\[[^\]]*\])?\s*\{([^}]*)\}/g;
  const dbRe = /\\(?:bibliography|addbibresource)(?:\s*\[[^\]]*\])?\s*\{([^}]*)\}/g;
  const nociteAllRe = /\\nocite\s*\{\s*\*\s*\}/;

  for (const src of sources) {
    if (!src) continue;
    const clean = stripTexLineComments(src);

    styleRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = styleRe.exec(clean)) !== null) {
      const val = m[1].trim();
      if (val) styles.push(val);
    }

    dbRe.lastIndex = 0;
    while ((m = dbRe.exec(clean)) !== null) {
      const val = m[1].trim();
      if (val) dbs.push(val);
    }

    if (nociteAllRe.test(clean)) {
      nociteAll = true;
    }
  }

  return { styles, dbs, nociteAll };
}

/**
 * Compute a deterministic fingerprint covering bibliography backend, style/database
 * directives, citation order and keys, and all `.bib` database contents so edits to
 * bibliography settings, citations, or `.bib` files trigger a full rebuild.
 */
export function computeBibFingerprint(
  additionalFiles: ReadonlyArray<{ path: string; content: string | Uint8Array }>,
  texSources: string | ReadonlyArray<string>,
  bibBackend: BibBackend,
): string {
  // JS Set preserves first-appearance order across sources, which matters for styles like unsrt.
  const citeOrder = Array.from(extractCitedKeys(texSources));
  const citedKeys = [...citeOrder].sort();
  const { styles, dbs, nociteAll } = extractBibDirectives(texSources);
  const bibEntries: string[] = [];

  for (const file of additionalFiles) {
    const norm = normalizeAuxRelPath(file.path) ?? file.path.replace(/\\/g, '/');
    if (!/\.bib$/i.test(norm)) continue;
    const bytes = toBytes(file.content);
    bibEntries.push(`${norm}:${bytes.byteLength}:${fnv1a32Hex(bytes)}`);
  }
  bibEntries.sort();

  return [
    bibBackend,
    `styles:${styles.join(',')}`,
    `dbs:${dbs.join(',')}`,
    `nociteAll:${nociteAll ? '1' : '0'}`,
    `order:${citeOrder.join(',')}`,
    `cites:${citedKeys.join(',')}`,
    `bibs:${bibEntries.join(';')}`,
  ].join('|');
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
  targetAuxGen?: number;
  currentAuxGen?: number;
}): boolean {
  const auxGenOk =
    params.targetAuxGen === undefined ||
    params.currentAuxGen === undefined ||
    params.targetAuxGen === params.currentAuxGen;
  return (
    auxGenOk &&
    params.targetProjectGen === params.currentProjectGen &&
    params.activeEngine === params.currentEngine &&
    params.activeBibBackend === params.currentBibBackend &&
    params.targetRevision > params.currentPdfRevision
  );
}

function computeAxisScrollTarget(
  scrollPos: number,
  clientExtent: number,
  boxStartInVp: number,
  boxExtent: number,
): number {
  if (clientExtent <= 0) return scrollPos;
  const effectiveExtent = Math.max(8, boxExtent);
  const isVisible =
    (boxStartInVp >= 0 && boxStartInVp + effectiveExtent <= clientExtent) ||
    (effectiveExtent >= clientExtent &&
      boxStartInVp <= 0 &&
      boxStartInVp + effectiveExtent >= clientExtent);
  if (isVisible) {
    return scrollPos;
  }
  const margin = Math.min(24, clientExtent * 0.1);
  if (boxStartInVp < 0) {
    return Math.max(0, scrollPos + boxStartInVp - margin);
  }
  return Math.max(0, scrollPos + (boxStartInVp + effectiveExtent - clientExtent) + margin);
}

/**
 * Compute independent nearest-edge scroll coordinates for gentle cursor-following so already
 * visible axes never jump and offscreen targets scroll just enough to come into view.
 */
export function computeGentleScrollTarget(params: {
  scrollTop: number;
  scrollLeft: number;
  clientHeight: number;
  clientWidth: number;
  scrollWidth: number;
  boxTopInVp: number;
  boxHeight: number;
  boxLeftInVp: number;
  boxWidth: number;
}): { top: number; left: number; changed: boolean } {
  const top = computeAxisScrollTarget(
    params.scrollTop,
    params.clientHeight,
    params.boxTopInVp,
    params.boxHeight,
  );
  const left =
    params.scrollWidth > params.clientWidth + 2
      ? computeAxisScrollTarget(
          params.scrollLeft,
          params.clientWidth,
          params.boxLeftInVp,
          params.boxWidth,
        )
      : params.scrollLeft;

  return {
    top,
    left,
    changed: Math.abs(top - params.scrollTop) >= 1 || Math.abs(left - params.scrollLeft) >= 1,
  };
}

/**
 * Classify a Live Preview compilation failure into an accurate concise badge label without
 * mislabeling timeouts, bibliography failures, or worker errors as TeX syntax errors.
 */
export function classifyLiveCompileError(params: {
  errorMessage: string;
  diagnostics: ReadonlyArray<{ severity: string; message: string }>;
  rawLog: string;
  origin: 'manual' | 'auto' | 'live-draft' | 'live-finalize';
  fromException?: boolean;
}): string {
  const { errorMessage, diagnostics, rawLog, origin, fromException = false } = params;
  if (/\btim(?:ed out|eout)\b/i.test(errorMessage)) {
    return '⚠ Compile timed out';
  }
  if (
    /\b(?:bibtex|biber|biblatex)\b/i.test(errorMessage) ||
    diagnostics.some(
      (d) => d.severity === 'error' && /\b(?:bibtex|biber|biblatex)\b/i.test(d.message),
    )
  ) {
    return '⚠ Bibliography error';
  }
  if (
    !fromException &&
    (diagnostics.some((d) => d.severity === 'error') || /^!\s+/m.test(rawLog))
  ) {
    return '⚠ Syntax error';
  }
  if (origin === 'live-finalize') {
    return '⚠ Finalize failed';
  }
  return '⚠ Preview error';
}
