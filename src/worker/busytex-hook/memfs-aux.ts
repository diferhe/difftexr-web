import type {
  AuxFileEntry,
  BusytexModule,
  BusytexPipeline,
  BusytexProjectFile,
  CompileMemfsRecord,
  ConvergenceAuxSnapshot,
  EmscriptenFS,
  EmscriptenPath,
  MemfsDirNodeOps,
  MemfsEntryRef,
  MemfsMount,
  MemfsNode,
  MemfsStat,
  ReadAuxFilesOptions,
  ReadAuxFilesResult,
  ResolveNodeRelPathResult,
} from './types.ts';

export const CACHEABLE_AUX_RE = /\.(?:aux|bbl|toc|lof|lot|out|nav|snm|vrb)$/i;
export const CONV_AUX_RE = /\.(?:aux|toc|lof|lot|out|nav|snm|vrb)$/i;
export const MAIN_AUX_EXTENSIONS = [
  '.aux',
  '.bbl',
  '.toc',
  '.lof',
  '.lot',
  '.out',
  '.nav',
  '.snm',
  '.vrb',
] as const;
export const CONV_MAIN_EXTENSIONS = [
  '.aux',
  '.toc',
  '.lof',
  '.lot',
  '.out',
  '.nav',
  '.snm',
  '.vrb',
] as const;

export const MAX_DEPTH = 32;
export const DEFAULT_MAX_FILES = 32;
export const DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_VISITS = 512;
export const MAX_RECORDED_AUX = 128;
export const HAS_WEAK_REF = typeof WeakRef === 'function';

const FNV1A_64_OFFSET = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const FNV1A_64_MASK = 0xffffffffffffffffn;

const hookedModules = new WeakSet<BusytexModule>();
const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
const utf8Decoder = typeof TextDecoder === 'function' ? new TextDecoder() : null;

let activeRecord: CompileMemfsRecord | null = null;
let lastCompileRecord: CompileMemfsRecord | null = null;

interface AuxCandidate {
  path: string;
  full: string;
  size: number;
  priority: number;
}

type PathKind = 'file' | 'dir' | 'link' | 'other' | 'missing';

function isPlainDirContents(contents: unknown): contents is Record<string, MemfsNode> {
  return Boolean(contents && typeof contents === 'object' && !ArrayBuffer.isView(contents));
}

function getDirChild(dir: MemfsNode | null | undefined, name: string): MemfsNode | null {
  const contents = dir?.contents;
  return isPlainDirContents(contents) ? (contents[name] ?? null) : null;
}

function isMemfsRegularFileNode(FS: EmscriptenFS, node: MemfsNode | null | undefined): boolean {
  if (!node) return false;
  if (typeof FS.isLink === 'function' && FS.isLink(node.mode)) return false;
  return typeof FS.isFile === 'function' ? FS.isFile(node.mode) : !FS.isDir(node.mode);
}

function classifyMemfsPath(
  FS: EmscriptenFS,
  fullPath: string,
  preloadedStat?: MemfsStat | null,
): { kind: PathKind; stat: MemfsStat | null } {
  let stat = preloadedStat ?? null;
  if (!stat) {
    try {
      stat = typeof FS.lstat === 'function' ? FS.lstat(fullPath) : FS.stat(fullPath);
    } catch {
      return { kind: 'missing', stat: null };
    }
  }
  if (!stat) return { kind: 'missing', stat: null };
  if (typeof FS.isLink === 'function' && FS.isLink(stat.mode)) {
    return { kind: 'link', stat };
  }
  if (FS.isDir(stat.mode)) {
    return { kind: 'dir', stat };
  }
  if (typeof FS.isFile === 'function' && !FS.isFile(stat.mode)) {
    return { kind: 'other', stat };
  }
  return { kind: 'file', stat };
}

function readMemfsBinaryView(FS: EmscriptenFS, fullPath: string): Uint8Array | null {
  const raw = FS.readFile(fullPath, { encoding: 'binary' });
  if (!raw || typeof raw === 'string' || typeof raw.byteLength !== 'number') {
    return null;
  }
  if (raw instanceof Uint8Array) {
    return raw;
  }
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

export function normalizeAuxRelPath(raw: unknown): string | null {
  if (!raw) return null;
  const str = String(raw);
  if (/[\x00-\x1f\x7f]/.test(str)) return null;
  const slashNorm = str.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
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

export function normalizeLookupRelPath(raw: unknown): string | null {
  if (!raw) return null;
  const str = String(raw);
  if (/[\x00-\x1f\x7f]/.test(str)) return null;
  const parts = str.replace(/\\/g, '/').split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack.length > 0 ? stack.join('/') : null;
}

export function extractMainStem(mainTexPath: unknown): string | null {
  if (typeof mainTexPath !== 'string' || !mainTexPath) return null;
  const norm = normalizeAuxRelPath(mainTexPath);
  if (!norm) return null;
  const stem = norm.replace(/\.(?:tex|ltx)$/i, '');
  return stem || null;
}

export function fnv1a64HexBytes(bytes: Uint8Array): string {
  let hash = FNV1A_64_OFFSET;
  for (let i = 0; i < bytes.byteLength; i++) {
    hash ^= BigInt(bytes[i]);
    hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
  }
  return hash.toString(16).padStart(16, '0');
}

export function fnv1a64Hex(input: string | ArrayBufferView | null | undefined): string {
  if (typeof input === 'string') {
    const bytes = utf8Encoder
      ? utf8Encoder.encode(input)
      : Uint8Array.from(input, (c) => c.charCodeAt(0) & 0xff);
    return fnv1a64HexBytes(bytes);
  }
  if (ArrayBuffer.isView(input)) {
    return fnv1a64HexBytes(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
  }
  return fnv1a64HexBytes(new Uint8Array(0));
}

export function utf8ByteLength(text: string): number {
  return utf8Encoder ? utf8Encoder.encode(text).byteLength : text.length;
}

export function decodeUtf8(bytes: Uint8Array | null | undefined): string {
  if (!bytes || bytes.byteLength === 0) return '';
  if (utf8Decoder) {
    return utf8Decoder.decode(bytes);
  }
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

export function contentToString(contents: string | ArrayBufferView | null | undefined): string {
  if (typeof contents === 'string') return contents;
  if (ArrayBuffer.isView(contents)) {
    return decodeUtf8(new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength));
  }
  return '';
}

export function contentToBytes(contents: string | ArrayBufferView | null | undefined): Uint8Array {
  if (typeof contents === 'string') {
    return utf8Encoder
      ? utf8Encoder.encode(contents)
      : Uint8Array.from(contents, (c) => c.charCodeAt(0) & 0xff);
  }
  if (ArrayBuffer.isView(contents)) {
    const u8 = new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength);
    return new Uint8Array(u8);
  }
  return new Uint8Array(0);
}

export function bytesEqual(
  a: Uint8Array | null | undefined,
  b: Uint8Array | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function derefEntry(entry: MemfsEntryRef): MemfsNode | undefined {
  return HAS_WEAK_REF ? (entry as WeakRef<MemfsNode>).deref() : (entry as MemfsNode);
}

export function pruneDeadEntries(record: CompileMemfsRecord | null | undefined): void {
  if (!HAS_WEAK_REF || !record || !record.entries) return;
  for (const entry of record.entries) {
    if ((entry as WeakRef<MemfsNode>).deref() === undefined) {
      record.entries.delete(entry);
    }
  }
}

export function isModuleHooked(mod: BusytexModule | null | undefined): boolean {
  return Boolean(mod && hookedModules.has(mod));
}

export function beginCompileMemfsRecord(
  root: string,
  preMod: BusytexModule | null | undefined,
): CompileMemfsRecord {
  lastCompileRecord = null;
  const rec: CompileMemfsRecord = {
    root,
    entries: new Set(),
    seen: new WeakSet(),
    refByNode: new WeakMap(),
    overflow: false,
    active: true,
    usedRecorder: isModuleHooked(preMod),
  };
  activeRecord = rec;
  return rec;
}

export function resetCompileMemfsRecord(rec: CompileMemfsRecord): void {
  rec.entries.clear();
  rec.seen = new WeakSet();
  rec.refByNode = new WeakMap();
  rec.overflow = false;
  rec.active = true;
}

export function finishCompileMemfsRecord(
  rec: CompileMemfsRecord,
  postMod: BusytexModule | null | undefined,
): void {
  rec.active = false;
  if (!rec.usedRecorder && isModuleHooked(postMod)) {
    rec.usedRecorder = true;
  }
  if (activeRecord === rec) {
    activeRecord = null;
  }
  lastCompileRecord = rec;
}

export function clearLastCompileRecordForRoot(root: string): void {
  if (lastCompileRecord && lastCompileRecord.root === root) {
    lastCompileRecord.entries.clear();
    lastCompileRecord = null;
  }
}

export function untrackMemfsNode(
  node: MemfsNode | null | undefined,
  record?: CompileMemfsRecord | null,
): void {
  const target = record || (activeRecord && activeRecord.active ? activeRecord : lastCompileRecord);
  if (!target || !node) return;
  const entry = target.refByNode.get(node);
  if (entry !== undefined) {
    target.entries.delete(entry);
    target.refByNode.delete(node);
  }
  target.seen.delete(node);
}

export function recordMemfsNode(
  FS: EmscriptenFS,
  node: MemfsNode | null | undefined,
  nameOverride?: string | null,
): void {
  if (!activeRecord || !activeRecord.active || !node) return;
  if (!isMemfsRegularFileNode(FS, node)) return;

  const name = typeof nameOverride === 'string' && nameOverride ? nameOverride : node.name;
  if (!name || !CACHEABLE_AUX_RE.test(name)) {
    return;
  }

  if (node.mount && typeof node.mount.mountpoint === 'string') {
    const mp = String(node.mount.mountpoint).replace(/\/+$/, '') || '/';
    if (mp !== activeRecord.root) {
      return;
    }
  }

  if (activeRecord.seen.has(node)) {
    return;
  }
  if (activeRecord.entries.size >= MAX_RECORDED_AUX) {
    pruneDeadEntries(activeRecord);
    if (activeRecord.entries.size >= MAX_RECORDED_AUX) {
      activeRecord.overflow = true;
      return;
    }
  }
  const entry: MemfsEntryRef = HAS_WEAK_REF ? new WeakRef(node) : node;
  activeRecord.entries.add(entry);
  activeRecord.refByNode.set(node, entry);
  activeRecord.seen.add(node);
}

export function resolveNodeRelPath(
  FS: EmscriptenFS,
  node: MemfsNode | null | undefined,
  root: string,
  rootMount: MemfsMount | null,
): ResolveNodeRelPathResult {
  if (!node || !isMemfsRegularFileNode(FS, node)) {
    return { path: null, tooDeep: false };
  }

  const leafName = node.name;
  if (!leafName || !CACHEABLE_AUX_RE.test(leafName)) {
    return { path: null, tooDeep: false };
  }

  if (node.mount) {
    if (rootMount && node.mount !== rootMount) {
      return { path: null, tooDeep: false };
    }
    if (typeof node.mount.mountpoint === 'string') {
      const mp = String(node.mount.mountpoint).replace(/\/+$/, '') || '/';
      if (mp !== root) {
        return { path: null, tooDeep: false };
      }
    }
  }

  const mountRoot = (node.mount && node.mount.root) || (rootMount && rootMount.root) || null;
  const segments: string[] = [];
  let cur: MemfsNode | null | undefined = node;
  let depth = 0;

  while (cur && cur !== mountRoot && cur.parent && cur.parent !== cur && depth < MAX_DEPTH) {
    const parent: MemfsNode = cur.parent;
    if (typeof FS.isLink === 'function' && parent.mode !== undefined && FS.isLink(parent.mode)) {
      return { path: null, tooDeep: false };
    }
    if (isPlainDirContents(parent.contents) && parent.contents[cur.name] !== cur) {
      return { path: null, tooDeep: false };
    }
    if (cur.name && cur.name !== '/') {
      segments.push(cur.name);
    }
    cur = parent;
    depth += 1;
  }

  if (cur && cur !== mountRoot && cur.parent && cur.parent !== cur) {
    return { path: null, tooDeep: true };
  }
  if (mountRoot && cur !== mountRoot) {
    return { path: null, tooDeep: false };
  }

  segments.reverse();
  const norm = normalizeAuxRelPath(segments.join('/'));
  if (!norm || !CACHEABLE_AUX_RE.test(norm)) {
    return { path: null, tooDeep: false };
  }
  return { path: norm, tooDeep: false };
}

export function installMemfsRecorder(Module: BusytexModule | null | undefined): void {
  if (!Module || hookedModules.has(Module)) return;
  const FS = Module.FS;
  const MEMFS = FS && FS.filesystems && FS.filesystems.MEMFS;
  if (!FS || !MEMFS || typeof MEMFS.createNode !== 'function') {
    return;
  }
  hookedModules.add(Module);

  const origCreateNode = MEMFS.createNode.bind(MEMFS);
  MEMFS.createNode = function (parent, name, mode, dev) {
    const node = origCreateNode(parent, name, mode, dev);
    recordMemfsNode(FS, node, name);
    return node;
  };

  const wrapRename = (container: MemfsDirNodeOps | undefined): void => {
    if (!container || typeof container.rename !== 'function' || container.__difftexrRenameHooked) {
      return;
    }
    const origRename = container.rename;
    const wrappedRename = function (
      this: unknown,
      oldNode: MemfsNode,
      newDir: MemfsNode,
      newName: string,
    ): void {
      const overwritten = getDirChild(newDir, newName);
      origRename.call(this, oldNode, newDir, newName);
      if (overwritten && overwritten !== oldNode) {
        untrackMemfsNode(overwritten);
      }
      const effectiveName =
        typeof newName === 'string' && newName ? newName : oldNode && oldNode.name;
      const isFile = isMemfsRegularFileNode(FS, oldNode);
      if (isFile && (!effectiveName || !CACHEABLE_AUX_RE.test(effectiveName))) {
        untrackMemfsNode(oldNode);
      } else {
        recordMemfsNode(FS, oldNode, newName);
      }
    };
    container.rename = wrappedRename;
    container.__difftexrRenameHooked = wrappedRename;
  };

  const wrapUnlink = (container: MemfsDirNodeOps | undefined): void => {
    if (!container || typeof container.unlink !== 'function' || container.__difftexrUnlinkHooked) {
      return;
    }
    const origUnlink = container.unlink;
    const wrappedUnlink = function (this: unknown, parent: MemfsNode, name: string): void {
      const victim = getDirChild(parent, name);
      origUnlink.call(this, parent, name);
      if (victim) {
        untrackMemfsNode(victim);
      }
    };
    container.unlink = wrappedUnlink;
    container.__difftexrUnlinkHooked = wrappedUnlink;
  };

  if (MEMFS.node_ops) {
    const rawNodeOpsRename = MEMFS.node_ops.rename;
    wrapRename(MEMFS.node_ops);
    if (
      MEMFS.ops_table &&
      MEMFS.ops_table.dir &&
      MEMFS.ops_table.dir.node &&
      MEMFS.ops_table.dir.node.rename === rawNodeOpsRename
    ) {
      MEMFS.ops_table.dir.node.rename = MEMFS.node_ops.rename;
    }

    const rawNodeOpsUnlink = MEMFS.node_ops.unlink;
    wrapUnlink(MEMFS.node_ops);
    if (
      MEMFS.ops_table &&
      MEMFS.ops_table.dir &&
      MEMFS.ops_table.dir.node &&
      MEMFS.ops_table.dir.node.unlink === rawNodeOpsUnlink
    ) {
      MEMFS.ops_table.dir.node.unlink = MEMFS.node_ops.unlink;
    }
  }
}

export async function readAuxFilesFromMemfs(
  pipeline: BusytexPipeline | null | undefined,
  opts?: ReadAuxFilesOptions,
): Promise<ReadAuxFilesResult> {
  if (!pipeline) return { files: [], transferables: [], truncated: false };

  const Module = await pipeline.Module;
  if (!Module || !Module.FS || !Module.PATH) {
    return { files: [], transferables: [], truncated: false };
  }
  installMemfsRecorder(Module);

  const FS = Module.FS;
  const PATH = Module.PATH;
  const rootRaw = (opts && typeof opts.dir === 'string' && opts.dir) || pipeline.project_dir;
  if (!rootRaw) return { files: [], transferables: [], truncated: false };
  const root = String(rootRaw).replace(/\/+$/, '') || '/';
  const rootPrefix = root === '/' ? '/' : `${root}/`;

  const maxFiles =
    opts && typeof opts.maxFiles === 'number' && opts.maxFiles >= 0
      ? Math.floor(opts.maxFiles)
      : DEFAULT_MAX_FILES;
  const maxTotalBytes =
    opts && typeof opts.maxTotalBytes === 'number' && opts.maxTotalBytes >= 0
      ? Math.floor(opts.maxTotalBytes)
      : DEFAULT_MAX_TOTAL_BYTES;
  const maxVisits =
    opts && typeof opts.maxVisits === 'number' && opts.maxVisits >= 1
      ? Math.floor(opts.maxVisits)
      : DEFAULT_MAX_VISITS;
  const maxCandidates = Math.max(maxFiles * 4, 64);

  if (maxFiles === 0 || maxTotalBytes === 0) {
    clearLastCompileRecordForRoot(root);
    return { files: [], transferables: [], truncated: false };
  }

  let rootInfo;
  try {
    rootInfo = FS.analyzePath(root);
  } catch {
    clearLastCompileRecordForRoot(root);
    return { files: [], transferables: [], truncated: false };
  }
  if (!rootInfo || !rootInfo.exists) {
    clearLastCompileRecordForRoot(root);
    return { files: [], transferables: [], truncated: false };
  }

  const mainStem = extractMainStem(opts && opts.mainTexPath);
  const mainStemLower = mainStem ? mainStem.toLowerCase() : null;
  const candidatesByLower = new Map<string, AuxCandidate>();
  let visits = 0;
  let truncated = false;

  const isMainPriorityRel = (normLower: string): boolean => {
    if (!mainStemLower) return false;
    return (
      normLower.startsWith(`${mainStemLower}.`) &&
      normLower.indexOf('/', mainStemLower.length) === -1
    );
  };

  const considerFile = (
    full: string,
    relRaw: string,
    priority: number,
    preloadedStat?: MemfsStat,
  ): void => {
    const norm = normalizeAuxRelPath(relRaw);
    if (!norm || !CACHEABLE_AUX_RE.test(norm)) {
      return;
    }

    const { kind, stat } = classifyMemfsPath(FS, full, preloadedStat);
    if (kind !== 'file' || !stat) return;

    const size = typeof stat.size === 'number' && stat.size >= 0 ? stat.size : 0;
    if (size > maxTotalBytes) {
      truncated = true;
      return;
    }

    const lower = norm.toLowerCase();
    const existing = candidatesByLower.get(lower);
    if (existing) {
      if (priority < existing.priority) {
        existing.priority = priority;
      }
      return;
    }

    if (candidatesByLower.size >= maxCandidates) {
      truncated = true;
      return;
    }

    candidatesByLower.set(lower, {
      path: norm,
      full,
      size,
      priority,
    });
  };

  // Step A: prioritize the main job's artifacts before traversal/recorded iteration.
  if (mainStem) {
    const stemsToProbe = [mainStem];
    const lastSlash = mainStem.lastIndexOf('/');
    if (lastSlash !== -1) {
      const baseStem = mainStem.slice(lastSlash + 1);
      if (baseStem && baseStem !== mainStem) {
        stemsToProbe.push(baseStem);
      }
    }
    for (const stem of stemsToProbe) {
      for (const ext of MAIN_AUX_EXTENSIONS) {
        const rel = `${stem}${ext}`;
        const full = PATH.join(root, rel);
        considerFile(full, rel, 0);
      }
    }
  }

  // Step B: prefer bounded compile-time MEMFS records (zero FS.readdir allocation) when available.
  const compileRecord =
    lastCompileRecord && lastCompileRecord.root === root ? lastCompileRecord : null;
  try {
    if (compileRecord && compileRecord.usedRecorder) {
      if (compileRecord.overflow) {
        truncated = true;
      }
      const rootMount =
        rootInfo && rootInfo.object && rootInfo.object.mount ? rootInfo.object.mount : null;
      for (const entry of compileRecord.entries) {
        const node = derefEntry(entry);
        if (!node) continue;
        const resolved = resolveNodeRelPath(FS, node, root, rootMount);
        if (resolved.tooDeep) {
          truncated = true;
          continue;
        }
        if (!resolved.path) continue;
        const priority = isMainPriorityRel(resolved.path.toLowerCase()) ? 0 : 1;
        considerFile(PATH.join(root, resolved.path), resolved.path, priority);
      }
    } else {
      const walk = (dir: string, depth: number): void => {
        if (depth > MAX_DEPTH || visits >= maxVisits) {
          truncated = true;
          return;
        }
        let entries: string[];
        try {
          entries = typeof FS.readdir === 'function' ? FS.readdir(dir) : [];
        } catch {
          return;
        }

        for (const name of entries) {
          if (name === '.' || name === '..') continue;
          if (visits >= maxVisits) {
            truncated = true;
            return;
          }
          visits += 1;

          const full = PATH.join(dir, name);
          const { kind, stat } = classifyMemfsPath(FS, full);
          if (kind === 'dir') {
            walk(full, depth + 1);
            if (visits >= maxVisits) {
              truncated = true;
              return;
            }
            continue;
          }
          if (kind !== 'file' || !stat) continue;

          const rel = full.startsWith(rootPrefix) ? full.slice(rootPrefix.length) : full;
          const norm = normalizeAuxRelPath(rel);
          if (!norm || !CACHEABLE_AUX_RE.test(norm)) {
            continue;
          }
          const priority = isMainPriorityRel(norm.toLowerCase()) ? 0 : 1;
          considerFile(full, norm, priority, stat);
        }
      };

      walk(root, 0);
    }
  } finally {
    if (compileRecord) {
      compileRecord.entries.clear();
      if (lastCompileRecord === compileRecord) {
        lastCompileRecord = null;
      }
    }
  }

  // Step C: sort main artifacts first, then alphabetically, and enforce count/byte limits.
  const sorted = Array.from(candidatesByLower.values()).sort(
    (a, b) => a.priority - b.priority || a.path.localeCompare(b.path),
  );
  const files: AuxFileEntry[] = [];
  const transferables: ArrayBuffer[] = [];
  let totalBytes = 0;

  for (const item of sorted) {
    if (files.length >= maxFiles) {
      truncated = true;
      break;
    }
    if (totalBytes + item.size > maxTotalBytes) {
      truncated = true;
      continue;
    }

    let view: Uint8Array | null;
    try {
      view = readMemfsBinaryView(FS, item.full);
    } catch {
      truncated = true;
      continue;
    }
    if (!view) {
      truncated = true;
      continue;
    }
    if (totalBytes + view.byteLength > maxTotalBytes) {
      truncated = true;
      continue;
    }

    const owned = new Uint8Array(view.byteLength);
    owned.set(view);
    totalBytes += owned.byteLength;
    files.push({ path: item.path, bytes: owned });
    transferables.push(owned.buffer);
  }

  return { files, transferables, truncated };
}

export function collectInitialConvAuxMap(
  files: readonly BusytexProjectFile[],
): Map<string, Uint8Array> {
  const map = new Map<string, Uint8Array>();
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || file.contents == null) continue;
    const norm = normalizeAuxRelPath(file.path);
    if (!norm || !CONV_AUX_RE.test(norm)) continue;
    map.set(norm, contentToBytes(file.contents));
  }
  return map;
}

export function snapshotConvergenceAux(
  FS: EmscriptenFS,
  PATH: EmscriptenPath,
  root: string,
  sourceDir: string,
  cleanDir: string,
  rec: CompileMemfsRecord | null | undefined,
  stem: string,
): ConvergenceAuxSnapshot {
  const map = new Map<string, Uint8Array>();
  let complete = true;

  const tryAdd = (fullPath: string, relRaw: string): void => {
    const norm = normalizeAuxRelPath(relRaw);
    if (!norm || !CONV_AUX_RE.test(norm) || map.has(norm)) return;
    let exists = false;
    try {
      exists = Boolean(FS.analyzePath(fullPath).exists);
    } catch {
      complete = false;
      return;
    }
    if (!exists) return;

    try {
      const { kind } = classifyMemfsPath(FS, fullPath);
      if (kind === 'dir') return;
      if (kind !== 'file') {
        complete = false;
        return;
      }
      const view = readMemfsBinaryView(FS, fullPath);
      if (!view) {
        complete = false;
        return;
      }
      map.set(norm, new Uint8Array(view));
    } catch {
      complete = false;
    }
  };

  for (const ext of CONV_MAIN_EXTENSIONS) {
    const rel = cleanDir ? `${cleanDir}/${stem}${ext}` : `${stem}${ext}`;
    tryAdd(PATH.join(sourceDir, `${stem}${ext}`), rel);
  }

  if (rec && rec.usedRecorder && !rec.overflow) {
    let rootInfo = null;
    try {
      rootInfo = FS.analyzePath(root);
    } catch {
      rootInfo = null;
      complete = false;
    }
    const rootMount =
      rootInfo && rootInfo.object && rootInfo.object.mount ? rootInfo.object.mount : null;
    for (const entry of rec.entries) {
      const node = derefEntry(entry);
      if (!node) continue;
      const resolved = resolveNodeRelPath(FS, node, root, rootMount);
      if (resolved.tooDeep) {
        complete = false;
        continue;
      }
      if (!resolved.path || !CONV_AUX_RE.test(resolved.path)) {
        continue;
      }
      tryAdd(PATH.join(root, resolved.path), resolved.path);
    }
  } else {
    if (rec && rec.overflow) {
      complete = false;
    }
    if (typeof FS.readdir === 'function') {
      const rootPrefix = root === '/' ? '/' : `${root}/`;
      let visits = 0;

      const walkAux = (dir: string, depth: number): void => {
        if (depth > MAX_DEPTH || visits >= DEFAULT_MAX_VISITS) {
          complete = false;
          return;
        }
        let entries: string[];
        try {
          entries = FS.readdir!(dir);
        } catch {
          complete = false;
          return;
        }
        for (const name of entries) {
          if (name === '.' || name === '..') continue;
          if (visits >= DEFAULT_MAX_VISITS) {
            complete = false;
            return;
          }
          visits += 1;
          const full = PATH.join(dir, name);
          const { kind } = classifyMemfsPath(FS, full);
          if (kind === 'missing' || kind === 'link') {
            complete = false;
            continue;
          }
          if (kind === 'dir') {
            walkAux(full, depth + 1);
            continue;
          }
          if (kind !== 'file') continue;
          if (!CONV_AUX_RE.test(name)) continue;
          const rel = full.startsWith(rootPrefix) ? full.slice(rootPrefix.length) : full;
          tryAdd(full, rel);
        }
      };

      walkAux(root, 0);
    } else {
      complete = false;
    }
  }

  return { map, complete };
}

export function auxSnapshotsEqual(a: Map<string, Uint8Array>, b: Map<string, Uint8Array>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, bytesA] of a) {
    const bytesB = b.get(key);
    if (!bytesB || !bytesEqual(bytesA, bytesB)) {
      return false;
    }
  }
  return true;
}
