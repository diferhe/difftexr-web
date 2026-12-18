export interface MemfsMount {
  mountpoint?: string;
  root?: MemfsNode | null;
}

export interface MemfsNode {
  name: string;
  parent?: MemfsNode | null;
  mode: number;
  mount?: MemfsMount | null;
  contents?: Record<string, MemfsNode> | ArrayBufferView | string | null;
}

export interface MemfsStat {
  mode: number;
  size?: number;
}

export type MemfsRenameFn = (oldNode: MemfsNode, newDir: MemfsNode, newName: string) => void;
export type MemfsUnlinkFn = (parent: MemfsNode, name: string) => void;

export interface MemfsDirNodeOps {
  rename?: MemfsRenameFn;
  unlink?: MemfsUnlinkFn;
  __difftexrRenameHooked?: MemfsRenameFn;
  __difftexrUnlinkHooked?: MemfsUnlinkFn;
}

export interface MemfsOpsTable {
  dir?: {
    node?: MemfsDirNodeOps;
  };
}

export interface MemfsFilesystem {
  createNode: (parent: MemfsNode | null, name: string, mode: number, dev?: number) => MemfsNode;
  node_ops?: MemfsDirNodeOps;
  ops_table?: MemfsOpsTable;
}

export interface EmscriptenAnalyzePathResult {
  exists: boolean;
  object?: {
    mount?: MemfsMount | null;
  } | null;
}

export interface EmscriptenFS {
  filesystems?: {
    MEMFS?: MemfsFilesystem;
    [key: string]: unknown;
  };
  analyzePath: (path: string) => EmscriptenAnalyzePathResult;
  readdir?: (dir: string) => string[];
  lstat?: (path: string) => MemfsStat;
  stat: (path: string) => MemfsStat;
  isDir: (mode: number) => boolean;
  isLink?: (mode: number) => boolean;
  isFile?: (mode: number) => boolean;
  readFile: (path: string, opts?: { encoding?: 'binary' | 'utf8' }) => Uint8Array | ArrayBufferView | string;
  writeFile: (path: string, contents: string | ArrayBufferView) => void;
  unlink: (path: string) => void;
  rmdir?: (path: string) => void;
  rename?: (oldPath: string, newPath: string) => void;
  mount: (type: unknown, opts: Record<string, unknown>, mountpoint: string) => void;
  unmount: (mountpoint: string) => void;
  chdir: (path: string) => void;
}

export interface EmscriptenPath {
  join: (...parts: string[]) => string;
  basename: (path: string) => string;
  dirname: (path: string) => string;
}

export interface BusytexAppletResult {
  exit_code: number;
  stdout: string;
  stderr: string;
}

export interface BusytexModule {
  FS: EmscriptenFS;
  PATH: EmscriptenPath;
  HEAPU8: Uint8Array;
  ENV: Record<string, string>;
  callMainWithRedirects: (cmd: string[], doPrint: boolean) => BusytexAppletResult;
}

export interface BusytexProjectFile {
  path: string;
  contents?: string | ArrayBufferView | null;
}

export interface BusytexLogEntry {
  cmd: string;
  texmflog: string;
  missfontlog: string;
  log: string;
  aux: string;
  stdout: string;
  stderr: string;
  exit_code: number;
  _raw_exit_code?: number;
}

export interface BusytexCompileResult {
  pdf: Uint8Array | null;
  synctex: Uint8Array | null;
  log: string;
  exit_code: number;
  logs: BusytexLogEntry[];
}

export interface BusytexDataPackageResolvedEntry {
  used?: boolean;
  source?: string | null;
}

export interface BusytexBibtexResolver {
  resolve: (files: BusytexProjectFile[]) => boolean;
  resolve_backend: (files: BusytexProjectFile[]) => string;
}

export interface BusytexDataPackageResolver {
  data_packages_js?: string[];
  resolve: (
    files: BusytexProjectFile[],
    mainTexPath: string,
    dataPackagesJs: string[],
  ) => Promise<Record<string, BusytexDataPackageResolvedEntry>> | Record<string, BusytexDataPackageResolvedEntry>;
}

export interface BusytexPipelineConstructor {
  VerboseInfo?: string;
  VerboseDebug?: string;
  VerboseSilent?: string;
}

export type BusytexCompileArgs = [
  files: BusytexProjectFile[],
  main_tex_path: string,
  bibtex: boolean | null,
  biber?: boolean | null,
  makeindex?: boolean | null,
  rerun?: boolean | null,
  verbose?: string,
  driver?: string,
  data_packages_js?: string[] | null,
  remote_endpoint?: string,
  shell_escape?: boolean,
];

export interface BusytexPipeline {
  project_dir: string;
  Module: Promise<BusytexModule> | BusytexModule | null;
  mem_header_size: number;
  fmt: {
    pdftex: string;
    xetex: string;
    [key: string]: string;
  };
  env: Record<string, string>;
  texmflog: string;
  missfontlog: string;
  biber?: unknown;
  max_tex_passes?: number;
  preload?: boolean;
  verbose_args: Record<string, Record<string, string[]>>;
  error_messages_fatal: string[];
  error_messages_all: string[];
  rerun_patterns: string[];
  supported_drivers: string[];
  bibtex_resolver: BusytexBibtexResolver;
  data_package_resolver: BusytexDataPackageResolver;
  constructor: BusytexPipelineConstructor;
  __difftexrCompileHooked?: boolean;
  mkdir_p: (FS: EmscriptenFS, PATH: EmscriptenPath, dir: string, dirs?: Set<string>) => void;
  remove: (FS: EmscriptenFS, path: string) => void;
  read_all_text: (FS: EmscriptenFS, path: string) => string;
  read_all_bytes: (FS: EmscriptenFS, path: string) => Uint8Array;
  reload_module_if_needed: (
    forceReload: boolean,
    env: Record<string, string>,
    projectDir: string,
    dataPackagesJs: string[],
  ) => Promise<BusytexModule> | BusytexModule;
  print: (msg: string) => void;
  _run_biber?: (
    FS: EmscriptenFS,
    texPath: string,
    files: BusytexProjectFile[],
    verboseArgs: string[],
    logs: BusytexLogEntry[],
  ) => Promise<number> | number;
  compile?: (...args: BusytexCompileArgs) => Promise<BusytexCompileResult>;
}

export type MemfsEntryRef = WeakRef<MemfsNode> | MemfsNode;

export interface CompileMemfsRecord {
  root: string;
  entries: Set<MemfsEntryRef>;
  seen: WeakSet<MemfsNode>;
  refByNode: WeakMap<MemfsNode, MemfsEntryRef>;
  overflow: boolean;
  active: boolean;
  usedRecorder: boolean;
}

export interface ResolveNodeRelPathResult {
  path: string | null;
  tooDeep: boolean;
}

export interface AuxFileEntry {
  path: string;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface ReadAuxFilesOptions {
  requestId?: unknown;
  dir?: string;
  mainTexPath?: string;
  maxFiles?: number;
  maxTotalBytes?: number;
  maxVisits?: number;
}

export interface ReadAuxFilesResult {
  files: AuxFileEntry[];
  transferables: ArrayBuffer[];
  truncated: boolean;
}

export interface ConvergenceAuxSnapshot {
  map: Map<string, Uint8Array>;
  complete: boolean;
}

export interface CompileControlPlan {
  accelerate?: boolean;
  allowBuildFmt?: boolean;
  expectedDriver?: string;
  expectedMainTexPath?: string;
}

export interface PrecompiledPreamblePlan {
  preambleHash: string;
  preambleText: string;
  paddedBody: string;
  jobStem: string;
  prefixNewlines: number;
  normMain: string;
}

export type FlsParseErrorReason =
  | 'missing_fls'
  | 'unexpected_output'
  | 'external_input'
  | 'missing_pre_input';

export interface FlsParseResult {
  ok: boolean;
  reason?: FlsParseErrorReason;
  path?: string;
  projectInputs: string[];
}

export interface LogStackFrame {
  isFile: boolean;
  label: string | null;
}

export interface FmtDepFingerprint {
  relPath: string;
  byteLength: number;
  hash: string;
}

export interface FmtCacheEntry {
  fmtPath: string;
  size: number;
  projectPathSetHash: string;
  recordedInputs: FmtDepFingerprint[];
  preambleWarningLog: string;
}

export interface FmtBlacklistEntry {
  depFingerprints: FmtDepFingerprint[] | null;
}

export interface FmtStats {
  hits: number;
  misses: number;
  builds: number;
  buildFailures: number;
  fallbacks: number;
  headerCaptures: number;
}

export interface ModuleFmtState {
  cache: Map<string, FmtCacheEntry>;
  totalBytes: number;
  blacklist: Map<string, FmtBlacklistEntry>;
  seen: Set<string>;
  buildSeq: number;
  stats: FmtStats;
}

export interface FmtStatsSnapshot {
  hits: number;
  misses: number;
  builds: number;
  buildFailures: number;
  fallbacks: number;
  headerCaptures: number;
  cacheSize: number;
  cacheTotalBytes: number;
  cachedKeys: string[];
  blacklistedKeys: string[];
  seenKeys: string[];
}

export interface FmtBuildResult {
  fmtPath: string | null;
  entry: FmtCacheEntry | null;
  modulePoisoned: boolean;
  error?: unknown;
}

export interface ProjectFileLookup {
  sortedFiles: BusytexProjectFile[];
  fileMap: Map<string, BusytexProjectFile>;
}

export interface PreambleTools {
  PRECOMPILED_FMT_DIR: string;
  MAX_PREAMBLE_BYTES: number;
  fnv1a64Hex: (input: string | ArrayBufferView | null | undefined) => string;
  stripTexLineComments: (texSource: string) => string;
  findDocumentBeginOffset: (texSource: string, maxScanOffset?: number) => number;
  hasUnsafePreambleConstruct: (preambleText: string) => boolean;
  isUnsafeLoadedDependencyContent: (text: string, relPath?: string) => boolean;
  parseFlsRecorder: (
    flsText: string,
    projectDir: string,
    sourceDir: string,
    buildSubDir: string,
    preFile: string,
    jobStem: string,
  ) => FlsParseResult;
  extractPreambleWarningLog: (builtLog: string, preFileAbs: string, texPath: string) => string;
  extractPrecompiledPreamblePlan: (
    texSource: string,
    mainTexPath?: string,
    driver?: string,
  ) => PrecompiledPreamblePlan | null;
}

export interface WorkerHookGlobal {
  __difftexrAuxCaptureInstalled?: boolean;
  __difftexrPreambleTools?: PreambleTools;
  pipeline?: BusytexPipeline;
  onmessage?: ((event: MessageEvent) => unknown) | null;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
}
