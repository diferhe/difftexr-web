import {
  extractPreambleWarningLog,
  INCOMPLETE_DUMP_RE,
  parseFlsRecorder,
} from './fls-log.ts';
import {
  contentToBytes,
  contentToString,
  fnv1a64Hex,
  fnv1a64HexBytes,
  installMemfsRecorder,
  isModuleHooked,
  normalizeLookupRelPath,
} from './memfs-aux.ts';
import { isUnsafeLoadedDependencyContent } from './preamble-plan.ts';
import type {
  BusytexAppletResult,
  BusytexModule,
  BusytexPipeline,
  BusytexProjectFile,
  CompileMemfsRecord,
  EmscriptenFS,
  EmscriptenPath,
  FmtBuildResult,
  FmtCacheEntry,
  FmtDepFingerprint,
  FmtStatsSnapshot,
  ModuleFmtState,
  PrecompiledPreamblePlan,
  ProjectFileLookup,
} from './types.ts';

export const FMT_CACHE_DIR = '/tmp/difftexr_fmt';
export const FMT_BUILD_DIR = '/tmp/difftexr_fmt_build';
export const MAX_CACHED_FMTS = 3;
export const MAX_CACHED_FMT_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_BLACKLISTED_KEYS = 64;
export const MAX_SEEN_KEYS = 64;
export const VALID_FMT_KEY_RE = /^v[12]_[0-9a-f]{16}$/;

export const PDFSTATE_PROBE_CMD =
  '\\immediate\\write-1{__DIFFTEXR_PDFSTATE__:\\the\\pdfpageattr|\\the\\pdfpagesattr|\\the\\pdfpageresources|\\the\\pdflastobj|\\the\\pdflastxform|\\the\\pdflastximage|\\the\\pdflastannot|}';
export const PDFSTATE_CLEAN_MARKER = '__DIFFTEXR_PDFSTATE__:|||0|0|0|0|';
export const PDFSTATE_NONZERO_OBJ_RE =
  /[1-9]\d*\s+(?:indirect objects|PDF objects out of|named destinations out of)/;

const pristineMemHeaders = new WeakMap<BusytexModule, Uint8Array>();
const moduleFmtStates = new WeakMap<BusytexModule, ModuleFmtState>();

export function isExitStatusError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'ExitStatus');
}

export function unlinkSafe(FS: EmscriptenFS, fullPath: string): void {
  try {
    if (FS.analyzePath(fullPath).exists) {
      FS.unlink(fullPath);
    }
  } catch {
    // ignore missing/unlinked paths
  }
}

export function removeRecursive(FS: EmscriptenFS, PATH: EmscriptenPath, targetPath: string): void {
  try {
    const info = FS.analyzePath(targetPath);
    if (!info || !info.exists) return;
    const stat = typeof FS.lstat === 'function' ? FS.lstat(targetPath) : FS.stat(targetPath);
    if (stat && FS.isDir(stat.mode)) {
      if (typeof FS.readdir === 'function') {
        for (const entry of FS.readdir(targetPath)) {
          if (entry === '.' || entry === '..') continue;
          removeRecursive(FS, PATH, PATH.join(targetPath, entry));
        }
      }
      if (typeof FS.rmdir === 'function') {
        FS.rmdir(targetPath);
      }
    } else {
      FS.unlink(targetPath);
    }
  } catch {
    // ignore cleanup errors on temporary scratch directories
  }
}

export function addBoundedKey<T>(set: Set<T>, key: T, maxSize: number): void {
  if (set.has(key)) {
    set.delete(key);
  } else if (set.size >= maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

export function addBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  val: V,
  maxSize: number,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

export function hasPristineMemHeader(Module: BusytexModule): boolean {
  return pristineMemHeaders.has(Module);
}

export function getPristineMemHeader(
  pipeline: BusytexPipeline,
  Module: BusytexModule,
): Uint8Array | null {
  let header = pristineMemHeaders.get(Module);
  if (!header) {
    if (!Module || !Module.HEAPU8 || Module.HEAPU8.byteLength < pipeline.mem_header_size) {
      return null;
    }
    header = Module.HEAPU8.slice(0, pipeline.mem_header_size);
    pristineMemHeaders.set(Module, header);
  }
  return header;
}

export function resetWasmHeapFast(Module: BusytexModule, memHeader: Uint8Array): void {
  if (!Module || !Module.HEAPU8 || !memHeader) return;
  const heapLen = Module.HEAPU8.byteLength;
  const headerLen = memHeader.byteLength;
  if (heapLen > headerLen) {
    Module.HEAPU8.fill(0, headerLen);
  }
  Module.HEAPU8.set(heapLen >= headerLen ? memHeader : memHeader.subarray(0, heapLen));
}

export function callAppletSafe(
  pipeline: BusytexPipeline,
  Module: BusytexModule,
  memHeader: Uint8Array,
  cmd: readonly string[],
  doPrint: boolean,
): BusytexAppletResult {
  let trap = false;
  try {
    return Module.callMainWithRedirects([...cmd], doPrint);
  } catch (err) {
    const recoverable = isExitStatusError(err);
    trap = !recoverable;
    throw err;
  } finally {
    if (trap) {
      pristineMemHeaders.delete(Module);
      moduleFmtStates.delete(Module);
      if (pipeline.Module) {
        pipeline.Module = null;
      }
    } else {
      resetWasmHeapFast(Module, memHeader);
    }
  }
}

export function getModuleFmtState(Module: BusytexModule): ModuleFmtState {
  let state = moduleFmtStates.get(Module);
  if (!state) {
    state = {
      cache: new Map(),
      totalBytes: 0,
      blacklist: new Map(),
      seen: new Set(),
      buildSeq: 0,
      stats: {
        hits: 0,
        misses: 0,
        builds: 0,
        buildFailures: 0,
        fallbacks: 0,
        headerCaptures: 0,
      },
    };
    moduleFmtStates.set(Module, state);
  }
  return state;
}

export function getFmtStatsSnapshot(
  Module: BusytexModule | null | undefined,
): FmtStatsSnapshot | null {
  const st = Module ? moduleFmtStates.get(Module) : undefined;
  if (!st) return null;
  return {
    hits: st.stats.hits,
    misses: st.stats.misses,
    builds: st.stats.builds,
    buildFailures: st.stats.buildFailures,
    fallbacks: st.stats.fallbacks,
    headerCaptures: st.stats.headerCaptures,
    cacheSize: st.cache.size,
    cacheTotalBytes: st.totalBytes,
    cachedKeys: Array.from(st.cache.keys()),
    blacklistedKeys: Array.from(st.blacklist.keys()),
    seenKeys: Array.from(st.seen),
  };
}

export function evictFmtKey(FS: EmscriptenFS, fmtState: ModuleFmtState, key: string): void {
  const entry = fmtState.cache.get(key);
  if (!entry) return;
  fmtState.cache.delete(key);
  fmtState.totalBytes = Math.max(0, fmtState.totalBytes - entry.size);
  unlinkSafe(FS, entry.fmtPath);
}

export function evictFmtForCapacity(
  FS: EmscriptenFS,
  fmtState: ModuleFmtState,
  incomingBytes: number,
): void {
  while (
    fmtState.cache.size > 0 &&
    (fmtState.cache.size >= MAX_CACHED_FMTS ||
      fmtState.totalBytes + incomingBytes > MAX_CACHED_FMT_TOTAL_BYTES)
  ) {
    const oldestKey = fmtState.cache.keys().next().value;
    if (oldestKey === undefined) break;
    evictFmtKey(FS, fmtState, oldestKey);
  }
}

export function buildProjectFileLookup(files: readonly BusytexProjectFile[]): ProjectFileLookup {
  const fileMap = new Map<string, BusytexProjectFile>();
  const sortedFiles = [...files].sort((lhs, rhs) =>
    lhs.path < rhs.path ? -1 : lhs.path > rhs.path ? 1 : 0,
  );
  for (const file of sortedFiles) {
    if (!file || typeof file.path !== 'string') continue;
    const norm = normalizeLookupRelPath(file.path);
    if (!norm) continue;
    fileMap.set(norm, file);
  }
  return { sortedFiles, fileMap };
}

export function computeProjectPathSetHash(
  sortedFiles: readonly BusytexProjectFile[],
  normMainTexPath: string,
): string {
  const paths: string[] = [];
  for (const file of sortedFiles) {
    if (!file || typeof file.path !== 'string' || file.contents == null) continue;
    const norm = normalizeLookupRelPath(file.path);
    if (!norm || norm === normMainTexPath) continue;
    paths.push(norm);
  }
  paths.sort();
  return fnv1a64Hex(paths.join('\0'));
}

export function stageProjectFiles(
  pipeline: BusytexPipeline,
  FS: EmscriptenFS,
  PATH: EmscriptenPath,
  sortedFiles: readonly BusytexProjectFile[],
  sourceDir: string,
  mainTexPath: string,
  mainContentOverride: string | null,
): void {
  const rootInfo = FS.analyzePath(pipeline.project_dir);
  if (
    rootInfo &&
    rootInfo.exists &&
    rootInfo.object &&
    rootInfo.object.mount &&
    rootInfo.object.mount.mountpoint == pipeline.project_dir
  ) {
    FS.unmount(pipeline.project_dir);
  }
  FS.mount(FS.filesystems?.MEMFS, {}, pipeline.project_dir);

  const dirs = new Set(['/', pipeline.project_dir]);
  let replacedMain = false;

  for (const file of sortedFiles) {
    const contents =
      mainContentOverride !== null && file.path === mainTexPath && !replacedMain
        ? ((replacedMain = true), mainContentOverride)
        : file.contents;
    const absolutePath = PATH.join(pipeline.project_dir, file.path);
    if (contents == null) {
      pipeline.mkdir_p(FS, PATH, absolutePath, dirs);
    } else {
      pipeline.mkdir_p(FS, PATH, PATH.dirname(absolutePath), dirs);
      FS.writeFile(absolutePath, contents);
    }
  }

  pipeline.mkdir_p(FS, PATH, sourceDir, dirs);
  FS.chdir(sourceDir);
}

export function validateCachedEntryDependencies(
  entry: { recordedInputs?: readonly FmtDepFingerprint[] | null } | null | undefined,
  fileMap: ReadonlyMap<string, BusytexProjectFile>,
): boolean {
  if (!entry || !Array.isArray(entry.recordedInputs)) return false;
  for (const dep of entry.recordedInputs) {
    const cur = fileMap.get(dep.relPath);
    if (!cur || cur.contents == null) return false;
    const curBytes = contentToBytes(cur.contents);
    if (curBytes.byteLength !== dep.byteLength || fnv1a64HexBytes(curBytes) !== dep.hash) {
      return false;
    }
  }
  return true;
}

export function collectBlacklistDepFingerprints(
  projectInputs: readonly string[],
  fileMap: ReadonlyMap<string, BusytexProjectFile>,
): FmtDepFingerprint[] | null {
  if (!Array.isArray(projectInputs) || projectInputs.length === 0) return null;
  const deps: FmtDepFingerprint[] = [];
  for (const relPath of projectInputs) {
    const f = fileMap.get(relPath);
    if (!f || f.contents == null) continue;
    const bytes = contentToBytes(f.contents);
    deps.push({
      relPath,
      byteLength: bytes.byteLength,
      hash: fnv1a64HexBytes(bytes),
    });
  }
  return deps.length > 0 ? deps : null;
}

export function buildPrecompiledFmt(
  pipeline: BusytexPipeline,
  Module: BusytexModule,
  FS: EmscriptenFS,
  PATH: EmscriptenPath,
  memHeader: Uint8Array,
  fmtState: ModuleFmtState,
  cacheKey: string,
  plan: PrecompiledPreamblePlan,
  sortedFiles: readonly BusytexProjectFile[],
  fileMap: ReadonlyMap<string, BusytexProjectFile>,
  projectPathSetHash: string,
  sourceDir: string,
  mainTexPath: string,
  texPath: string,
): FmtBuildResult {
  const baseFmtNoExt = String(pipeline.fmt.pdftex).replace(/\.fmt$/, '');
  const buildDirs = new Set(['/']);
  const buildSeq = ++fmtState.buildSeq;
  const buildSubDir = `${FMT_BUILD_DIR}/b_${buildSeq}`;
  pipeline.mkdir_p(FS, PATH, buildSubDir, buildDirs);
  pipeline.mkdir_p(FS, PATH, FMT_CACHE_DIR, buildDirs);

  const preFile = `${buildSubDir}/pre.tex`;
  const builtFmtPath = `${buildSubDir}/${plan.jobStem}.fmt`;
  const builtLogPath = `${buildSubDir}/${plan.jobStem}.log`;
  const builtFlsPath = `${buildSubDir}/${plan.jobStem}.fls`;

  let blacklistDepFingerprints: FmtDepFingerprint[] | null = null;
  const recordBuildFailure = (): FmtBuildResult => {
    if (!blacklistDepFingerprints && FS.analyzePath(builtFlsPath).exists) {
      try {
        const flsText = pipeline.read_all_text(FS, builtFlsPath);
        const parsed = parseFlsRecorder(
          flsText,
          pipeline.project_dir,
          sourceDir,
          buildSubDir,
          preFile,
          plan.jobStem,
        );
        blacklistDepFingerprints = collectBlacklistDepFingerprints(parsed.projectInputs, fileMap);
      } catch {
        // Ignore recorder parse failures during build error fallback
      }
    }
    addBoundedMapEntry(
      fmtState.blacklist,
      cacheKey,
      { depFingerprints: blacklistDepFingerprints },
      MAX_BLACKLISTED_KEYS,
    );
    fmtState.stats.buildFailures += 1;
    return { fmtPath: null, entry: null, modulePoisoned: false };
  };

  try {
    stageProjectFiles(pipeline, FS, PATH, sortedFiles, sourceDir, mainTexPath, null);
    FS.writeFile(preFile, `${plan.preambleText}\n${PDFSTATE_PROBE_CMD}\n\\dump\n`);

    const iniCmd = [
      'pdftex',
      '-ini',
      '-recorder',
      '--no-shell-escape',
      '--interaction=nonstopmode',
      '--halt-on-error',
      `--output-directory=${buildSubDir}`,
      `--jobname=${plan.jobStem}`,
      `&${baseFmtNoExt}`,
      preFile,
    ];
    const iniRes = callAppletSafe(pipeline, Module, memHeader, iniCmd, false);

    const builtLog = pipeline.read_all_text(FS, builtLogPath);
    const builtStdout = iniRes.stdout || '';
    const hasIncompleteDump =
      INCOMPLETE_DUMP_RE.test(builtLog) || INCOMPLETE_DUMP_RE.test(builtStdout);
    if (iniRes.exit_code !== 0 || hasIncompleteDump || !FS.analyzePath(builtFmtPath).exists) {
      return recordBuildFailure();
    }

    if (!FS.analyzePath(builtFlsPath).exists) {
      return recordBuildFailure();
    }

    const flsText = pipeline.read_all_text(FS, builtFlsPath);
    const parsedFls = parseFlsRecorder(
      flsText,
      pipeline.project_dir,
      sourceDir,
      buildSubDir,
      preFile,
      plan.jobStem,
    );
    if (!parsedFls.ok) {
      return recordBuildFailure();
    }

    blacklistDepFingerprints = collectBlacklistDepFingerprints(parsedFls.projectInputs, fileMap);

    const hasCleanPdfState =
      builtLog.includes(PDFSTATE_CLEAN_MARKER) && !PDFSTATE_NONZERO_OBJ_RE.test(builtLog);
    if (!hasCleanPdfState) {
      return recordBuildFailure();
    }

    const recordedInputs: FmtDepFingerprint[] = [];
    for (const relPath of parsedFls.projectInputs) {
      if (relPath === plan.normMain) {
        return recordBuildFailure();
      }
      const depFile = fileMap.get(relPath);
      if (!depFile || depFile.contents == null) {
        return recordBuildFailure();
      }
      const depText = contentToString(depFile.contents);
      if (isUnsafeLoadedDependencyContent(depText, relPath)) {
        return recordBuildFailure();
      }
      const depBytes = contentToBytes(depFile.contents);
      recordedInputs.push({
        relPath,
        byteLength: depBytes.byteLength,
        hash: fnv1a64HexBytes(depBytes),
      });
    }

    const stat = FS.stat(builtFmtPath);
    const size = stat && typeof stat.size === 'number' ? stat.size : 0;
    if (size <= 0 || size > MAX_CACHED_FMT_TOTAL_BYTES) {
      return recordBuildFailure();
    }

    const existing = fmtState.cache.get(cacheKey);
    if (existing) {
      evictFmtKey(FS, fmtState, cacheKey);
    }
    evictFmtForCapacity(FS, fmtState, size);

    const targetFmtPath = `${FMT_CACHE_DIR}/${cacheKey}.fmt`;
    unlinkSafe(FS, targetFmtPath);
    const copyAndUnlinkBuiltFmt = (): void => {
      const bytes = FS.readFile(builtFmtPath, { encoding: 'binary' });
      FS.writeFile(targetFmtPath, bytes as string | ArrayBufferView);
      unlinkSafe(FS, builtFmtPath);
    };
    if (typeof FS.rename === 'function') {
      try {
        FS.rename(builtFmtPath, targetFmtPath);
      } catch {
        copyAndUnlinkBuiltFmt();
      }
    } else {
      copyAndUnlinkBuiltFmt();
    }

    const preambleWarningLog = extractPreambleWarningLog(builtLog, preFile, texPath);
    const entry: FmtCacheEntry = {
      fmtPath: targetFmtPath,
      size,
      projectPathSetHash,
      recordedInputs,
      preambleWarningLog,
    };
    fmtState.cache.set(cacheKey, entry);
    fmtState.totalBytes += size;
    fmtState.stats.builds += 1;
    return { fmtPath: targetFmtPath, entry, modulePoisoned: false };
  } catch (err) {
    if (isExitStatusError(err)) {
      return recordBuildFailure();
    }
    return { fmtPath: null, entry: null, modulePoisoned: true, error: err };
  } finally {
    removeRecursive(FS, PATH, buildSubDir);
  }
}

export async function reloadFreshModule(
  pipeline: BusytexPipeline,
  rec: CompileMemfsRecord,
  data_packages_js: string[],
  remote_endpoint: string,
): Promise<{
  Module: BusytexModule;
  FS: EmscriptenFS;
  PATH: EmscriptenPath;
  memHeader: Uint8Array;
  fmtState: ModuleFmtState;
} | null> {
  pipeline.Module = pipeline.reload_module_if_needed(
    true,
    pipeline.env,
    pipeline.project_dir,
    data_packages_js,
  );
  const nextModule = await pipeline.Module;
  installMemfsRecorder(nextModule);
  rec.usedRecorder = Boolean(nextModule && isModuleHooked(nextModule));
  if (remote_endpoint) {
    nextModule.ENV.TEXLIVE_REMOTE_ENDPOINT = remote_endpoint;
  }
  const nextHeader = getPristineMemHeader(pipeline, nextModule);
  if (!nextHeader) {
    return null;
  }
  const nextFmtState = getModuleFmtState(nextModule);
  nextFmtState.stats.headerCaptures += 1;
  return {
    Module: nextModule,
    FS: nextModule.FS,
    PATH: nextModule.PATH,
    memHeader: nextHeader,
    fmtState: nextFmtState,
  };
}
