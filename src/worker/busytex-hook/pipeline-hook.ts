import {
  extractPreambleWarningLog,
  FORMAT_ERROR_RE,
  isLikelyFormatError,
  isTexLogCmd,
  needsRerunFromLog,
  parseFlsRecorder,
} from './fls-log.ts';
import {
  addBoundedKey,
  addBoundedMapEntry,
  buildPrecompiledFmt,
  buildProjectFileLookup,
  callAppletSafe,
  computeProjectPathSetHash,
  evictFmtKey,
  FMT_CACHE_DIR,
  getFmtStatsSnapshot,
  getModuleFmtState,
  getPristineMemHeader,
  hasPristineMemHeader,
  isExitStatusError,
  MAX_BLACKLISTED_KEYS,
  MAX_SEEN_KEYS,
  reloadFreshModule,
  stageProjectFiles,
  validateCachedEntryDependencies,
} from './fmt-cache.ts';
import {
  auxSnapshotsEqual,
  beginCompileMemfsRecord,
  collectInitialConvAuxMap,
  contentToString,
  finishCompileMemfsRecord,
  fnv1a64Hex,
  installMemfsRecorder,
  isModuleHooked,
  readAuxFilesFromMemfs,
  resetCompileMemfsRecord,
  snapshotConvergenceAux,
} from './memfs-aux.ts';
import {
  extractPrecompiledPreamblePlan,
  findDocumentBeginOffset,
  hasUnsafePreambleConstruct,
  isUnsafeLoadedDependencyContent,
  MAX_PREAMBLE_BYTES,
  stripTexLineComments,
} from './preamble-plan.ts';
import type {
  BusytexCompileArgs,
  BusytexCompileResult,
  BusytexDataPackageResolvedEntry,
  BusytexLogEntry,
  BusytexModule,
  BusytexPipeline,
  BusytexProjectFile,
  CompileControlPlan,
  CompileMemfsRecord,
  EmscriptenFS,
  FmtCacheEntry,
  PreambleTools,
  ReadAuxFilesOptions,
  WorkerHookGlobal,
} from './types.ts';

interface FastCmdPaths {
  log: string;
  blg: string;
  aux: string;
  bbl: string;
}

interface FastCmdResult {
  exit_code: number;
  raw_exit_code: number;
  log: string;
  stdout: string;
}

interface CompileAttemptResult {
  exitCode: number;
  logs: BusytexLogEntry[];
  usedFmt: boolean;
}

const pendingCompilePlans = new WeakMap<WorkerHookGlobal, CompileControlPlan | null>();

export function canAcceleratePipeline(
  pipeline: BusytexPipeline | null | undefined,
  args: readonly unknown[],
): boolean {
  if (!pipeline || !Array.isArray(args) || args.length < 8) return false;
  const files = args[0];
  const mainTexPath = args[1];
  const driver = args[7];
  if (!Array.isArray(files) || typeof mainTexPath !== 'string' || !mainTexPath) return false;
  if (driver !== 'pdftex_bibtex8' && driver !== 'xetex_bibtex8_dvipdfmx') return false;
  return Boolean(
    typeof pipeline.mem_header_size === 'number' &&
      pipeline.mem_header_size > 0 &&
      pipeline.fmt &&
      typeof pipeline.fmt.pdftex === 'string' &&
      typeof pipeline.fmt.xetex === 'string' &&
      typeof pipeline.mkdir_p === 'function' &&
      typeof pipeline.remove === 'function' &&
      typeof pipeline.read_all_text === 'function' &&
      typeof pipeline.read_all_bytes === 'function' &&
      typeof pipeline.reload_module_if_needed === 'function' &&
      typeof pipeline.print === 'function' &&
      pipeline.verbose_args &&
      Array.isArray(pipeline.error_messages_fatal) &&
      Array.isArray(pipeline.error_messages_all) &&
      Array.isArray(pipeline.rerun_patterns) &&
      Array.isArray(pipeline.supported_drivers) &&
      pipeline.bibtex_resolver &&
      pipeline.data_package_resolver,
  );
}

function runFastCmd(
  pipeline: BusytexPipeline,
  Module: BusytexModule,
  FS: EmscriptenFS,
  memHeader: Uint8Array,
  cmd: readonly string[],
  errorMessages: readonly string[],
  verbose: string | undefined,
  paths: FastCmdPaths,
  logs: BusytexLogEntry[],
): FastCmdResult {
  const isBibtex = cmd[0].startsWith('bibtex');
  const cmdLogPath = isBibtex ? paths.blg : paths.log;
  const cmdAuxPath = isBibtex ? paths.bbl : paths.aux;

  pipeline.remove(FS, pipeline.texmflog);
  pipeline.remove(FS, pipeline.missfontlog);
  pipeline.remove(FS, cmdLogPath);

  pipeline.print('$ busytex ' + cmd.join(' '));
  const verboseInfo = pipeline.constructor.VerboseInfo || 'info';
  const verboseDebug = pipeline.constructor.VerboseDebug || 'debug';
  const verboseSilent = pipeline.constructor.VerboseSilent || 'silent';
  const { exit_code, stdout, stderr } = callAppletSafe(
    pipeline,
    Module,
    memHeader,
    cmd,
    verbose != verboseSilent,
  );

  pipeline.print('$ echo $?');
  pipeline.print(`${exit_code}\n`);

  const aux = pipeline.read_all_text(FS, cmdAuxPath);
  const log = pipeline.read_all_text(FS, cmdLogPath);
  const hasFatalMessage =
    errorMessages.some((err) => stdout.includes(err)) || FORMAT_ERROR_RE.test(stdout);
  const effectiveExitCode = stdout.trim() ? (hasFatalMessage ? exit_code : 0) : exit_code;

  logs.push({
    cmd: cmd.join(' '),
    texmflog:
      verbose == verboseInfo || verbose == verboseDebug
        ? pipeline.read_all_text(FS, pipeline.texmflog)
        : '',
    missfontlog:
      verbose == verboseInfo || verbose == verboseDebug
        ? pipeline.read_all_text(FS, pipeline.missfontlog)
        : '',
    log: log.trim(),
    aux: aux.trim(),
    stdout: stdout.trim(),
    stderr: stderr.trim(),
    exit_code: effectiveExitCode,
    _raw_exit_code: exit_code,
  });

  return { exit_code: effectiveExitCode, raw_exit_code: exit_code, log, stdout };
}

async function resolveCompileDataPackages(
  pipeline: BusytexPipeline,
  files: BusytexProjectFile[],
  mainTexPath: string,
  initialPackages: string[] | null | undefined,
): Promise<string[]> {
  const resolverCatalog =
    pipeline.data_package_resolver && Array.isArray(pipeline.data_package_resolver.data_packages_js)
      ? pipeline.data_package_resolver.data_packages_js
      : [];
  const hasInput = Array.isArray(initialPackages) && initialPackages.length > 0;
  if (!hasInput && resolverCatalog.length === 0) {
    return [];
  }

  const resolved = await pipeline.data_package_resolver.resolve(
    files,
    mainTexPath,
    hasInput ? initialPackages! : [],
  );
  const filterMap = (
    f: (v: BusytexDataPackageResolvedEntry) => boolean,
    returnTexPackage = true,
  ): string[] =>
    Object.entries(resolved)
      .filter(([, v]) => f(v))
      .map(([texPackage, v]) => (returnTexPackage ? texPackage : (v.source ?? '')));

  let out = Array.from(
    new Set(filterMap((v) => Boolean(v.used) && v.source != 'local' && v.source != null, false)),
  ).sort();
  if (filterMap((v) => v.source == null).length > 0) {
    out = resolverCatalog;
  }
  return out;
}

function isMissingPdfOutput(
  FS: EmscriptenFS,
  pipeline: BusytexPipeline,
  driver: string | undefined,
  pdfPath: string,
  exitCode: number,
  attemptTrapped = false,
): boolean {
  return (
    !attemptTrapped &&
    exitCode === 0 &&
    driver === 'pdftex_bibtex8' &&
    (!FS.analyzePath(pdfPath).exists || pipeline.read_all_bytes(FS, pdfPath).byteLength === 0)
  );
}

function formatCompileLogcat(logs: readonly BusytexLogEntry[]): string {
  return logs
    .map(({ cmd, texmflog, missfontlog, log, exit_code: ec, stdout, stderr }) =>
      [
        `$ ${cmd}`,
        `EXITCODE: ${ec}`,
        '',
        'TEXMFLOG:',
        texmflog,
        '==',
        'MISSFONTLOG:',
        missfontlog,
        '==',
        'LOG:',
        log,
        '==',
        'STDOUT:',
        stdout,
        '==',
        'STDERR:',
        stderr,
        '======',
      ].join('\n'),
    )
    .join('\n\n');
}

export async function runAcceleratedCompile(
  pipeline: BusytexPipeline,
  rec: CompileMemfsRecord,
  args: BusytexCompileArgs,
  controlPlan: CompileControlPlan,
  origCompile: (...args: BusytexCompileArgs) => Promise<BusytexCompileResult>,
): Promise<BusytexCompileResult> {
  const [
    files,
    main_tex_path,
    rawBibtex,
    biber = null,
    makeindex = null,
    rerun = null,
    verbose,
    driver,
    rawDataPackages = [],
    remote_endpoint = '',
    shell_escape = false,
  ] = args;

  if (!driver || !pipeline.supported_drivers.includes(driver)) {
    throw new Error(
      `Driver [${driver}] is not supported, only [${pipeline.supported_drivers}] are supported`,
    );
  }
  pipeline.print(`New compilation started: [${main_tex_path}]`);

  let bibtex = rawBibtex === null ? pipeline.bibtex_resolver.resolve(files) : rawBibtex;
  const bib_backend =
    biber === null
      ? pipeline.bibtex_resolver.resolve_backend(files)
      : biber
        ? 'biber'
        : 'bibtex8';
  if (biber === true) bibtex = true;
  if (bib_backend == 'biber' && pipeline.biber == null) {
    pipeline.print(
      'biber backend requested but no biber module was configured, falling back to bibtex8',
    );
  }

  const data_packages_js = await resolveCompileDataPackages(
    pipeline,
    files,
    main_tex_path,
    rawDataPackages,
  );

  pipeline.Module = pipeline.reload_module_if_needed(
    pipeline.Module == null,
    pipeline.env,
    pipeline.project_dir,
    data_packages_js,
  );
  let Module = await pipeline.Module;
  installMemfsRecorder(Module);
  rec.usedRecorder = Boolean(Module && isModuleHooked(Module));

  if (remote_endpoint) {
    Module.ENV.TEXLIVE_REMOTE_ENDPOINT = remote_endpoint;
  }

  let { FS, PATH } = Module;
  const hadHeader = hasPristineMemHeader(Module);
  let memHeader = getPristineMemHeader(pipeline, Module);
  if (!memHeader) {
    return await origCompile(...args);
  }
  let fmtState = getModuleFmtState(Module);
  if (!hadHeader) {
    fmtState.stats.headerCaptures += 1;
  }

  const texPath = PATH.basename(main_tex_path);
  const rawDir = PATH.dirname(main_tex_path);
  const cleanDir = rawDir && rawDir !== '.' ? rawDir : '';
  const sourceDir = cleanDir ? PATH.join(pipeline.project_dir, cleanDir) : pipeline.project_dir;

  const extMatch = /\.(?:tex|ltx)$/i.exec(texPath);
  const stem = extMatch ? texPath.slice(0, extMatch.index) : texPath;
  const xdvPath = `${stem}.xdv`;
  const pdfPath = `${stem}.pdf`;
  const logPath = `${stem}.log`;
  const auxPath = `${stem}.aux`;
  const blgPath = `${stem}.blg`;
  const bblPath = `${stem}.bbl`;
  const idxPath = `${stem}.idx`;
  const indPath = `${stem}.ind`;

  const { sortedFiles, fileMap } = buildProjectFileLookup(files);
  const mainEntry = files.find((f) => f && f.path === main_tex_path) || null;
  const fullMainSourceText = mainEntry ? contentToString(mainEntry.contents) : '';

  const controlMatches = Boolean(
    controlPlan &&
      typeof controlPlan === 'object' &&
      controlPlan.accelerate === true &&
      (!controlPlan.expectedDriver || controlPlan.expectedDriver === driver) &&
      (!controlPlan.expectedMainTexPath || controlPlan.expectedMainTexPath === main_tex_path),
  );
  const plan =
    controlMatches && driver === 'pdftex_bibtex8'
      ? extractPrecompiledPreamblePlan(fullMainSourceText, main_tex_path, driver)
      : null;
  const projectPathSetHash = plan ? computeProjectPathSetHash(sortedFiles, plan.normMain) : '';
  const cacheKey = plan ? `v2_${fnv1a64Hex(`${plan.preambleHash}\0${projectPathSetHash}`)}` : null;

  let activeFmtPath: string | null = null;
  let activeFmtEntry: FmtCacheEntry | null = null;
  if (plan && cacheKey) {
    const cached = fmtState.cache.get(cacheKey);
    if (cached) {
      if (
        FS.analyzePath(cached.fmtPath).exists &&
        cached.projectPathSetHash === projectPathSetHash &&
        validateCachedEntryDependencies(cached, fileMap)
      ) {
        fmtState.cache.delete(cacheKey);
        fmtState.cache.set(cacheKey, cached);
        fmtState.stats.hits += 1;
        activeFmtPath = cached.fmtPath;
        activeFmtEntry = cached;
      } else {
        evictFmtKey(FS, fmtState, cacheKey);
      }
    }

    const blEntry = fmtState.blacklist.get(cacheKey);
    if (
      blEntry &&
      blEntry.depFingerprints &&
      !validateCachedEntryDependencies({ recordedInputs: blEntry.depFingerprints }, fileMap)
    ) {
      fmtState.blacklist.delete(cacheKey);
    }

    if (!activeFmtPath && !fmtState.blacklist.has(cacheKey)) {
      fmtState.stats.misses += 1;
      const shouldBuild = Boolean(
        controlPlan?.allowBuildFmt || bibtex || fmtState.seen.has(cacheKey),
      );
      addBoundedKey(fmtState.seen, cacheKey, MAX_SEEN_KEYS);
      if (shouldBuild) {
        rec.active = false;
        const buildRes = buildPrecompiledFmt(
          pipeline,
          Module,
          FS,
          PATH,
          memHeader,
          fmtState,
          cacheKey,
          plan,
          sortedFiles,
          fileMap,
          projectPathSetHash,
          sourceDir,
          main_tex_path,
          texPath,
        );
        if (buildRes.modulePoisoned) {
          const fresh = await reloadFreshModule(pipeline, rec, data_packages_js, remote_endpoint);
          if (!fresh) {
            return await origCompile(...args);
          }
          ({ Module, FS, PATH, memHeader, fmtState } = fresh);
        } else if (buildRes.fmtPath) {
          activeFmtPath = buildRes.fmtPath;
          activeFmtEntry = buildRes.entry;
        }
      }
    }
  }

  const silentVerboseKey = pipeline.constructor.VerboseSilent || 'silent';
  const verboseArgsFor = (key: string): string[] => {
    const table =
      (verbose !== undefined ? pipeline.verbose_args[verbose] : undefined) ||
      pipeline.verbose_args[silentVerboseKey] ||
      {};
    return table[key] || [];
  };
  const shellEscapeArgs = shell_escape ? ['--shell-escape'] : ['--no-shell-escape'];
  const paths: FastCmdPaths = {
    log: logPath,
    blg: blgPath,
    aux: auxPath,
    bbl: bblPath,
  };
  const rerunEnabled = rerun === null ? true : rerun;
  const makeindexEnabled = makeindex === null ? true : makeindex;
  const maxPasses =
    typeof pipeline.max_tex_passes === 'number' && pipeline.max_tex_passes >= 1
      ? pipeline.max_tex_passes
      : 3;

  const runCompileAttempt = async (useFmtPath: string | null): Promise<CompileAttemptResult> => {
    resetCompileMemfsRecord(rec);

    stageProjectFiles(
      pipeline,
      FS,
      PATH,
      sortedFiles,
      sourceDir,
      main_tex_path,
      useFmtPath && plan ? plan.paddedBody : null,
    );

    const auxBefore1 = rerunEnabled
      ? { map: collectInitialConvAuxMap(files), complete: true }
      : { map: new Map<string, Uint8Array>(), complete: true };

    const texCmd =
      driver === 'xetex_bibtex8_dvipdfmx'
        ? [
            'xelatex',
            '-synctex=1',
            ...shellEscapeArgs,
            '--interaction=nonstopmode',
            '--halt-on-error',
            '--no-pdf',
            '--fmt',
            pipeline.fmt.xetex,
            texPath,
          ].concat(verboseArgsFor('xetex'))
        : [
            'pdflatex',
            '-synctex=1',
            ...shellEscapeArgs,
            '--interaction=nonstopmode',
            '--halt-on-error',
            '--output-format=pdf',
            '--fmt',
            useFmtPath || pipeline.fmt.pdftex,
            texPath,
          ].concat(verboseArgsFor('pdftex'));

    const bibtex8Cmd = ['bibtex8', '--8bit'].concat(verboseArgsFor('bibtex8')).concat([auxPath]);
    const makeindexCmd = ['makeindex', idxPath];
    const dviCmd =
      driver === 'xetex_bibtex8_dvipdfmx'
        ? ['xdvipdfmx'].concat(verboseArgsFor('xdvipdfmx')).concat(['-o', pdfPath, xdvPath])
        : null;

    const logs: BusytexLogEntry[] = [];
    let exitCode = 0;
    let lastLog = '';
    let bibActive = Boolean(bibtex);
    let bibtexRan = false;

    const pass1 = runFastCmd(
      pipeline,
      Module,
      FS,
      memHeader!,
      texCmd,
      pipeline.error_messages_fatal,
      verbose,
      paths,
      logs,
    );
    exitCode = pass1.exit_code;
    lastLog = pass1.log;

    const auxAfter1 =
      exitCode === 0 && rerunEnabled
        ? snapshotConvergenceAux(FS, PATH, rec.root, sourceDir, cleanDir, rec, stem)
        : { map: new Map<string, Uint8Array>(), complete: true };

    if (exitCode == 0 && bibActive) {
      if (bib_backend == 'biber' && pipeline.biber != null && typeof pipeline._run_biber === 'function') {
        exitCode = await pipeline._run_biber(
          FS,
          texPath,
          files,
          verboseArgsFor('biber'),
          logs,
        );
      } else {
        ({ exit_code: exitCode } = runFastCmd(
          pipeline,
          Module,
          FS,
          memHeader!,
          bibtex8Cmd,
          pipeline.error_messages_fatal,
          verbose,
          paths,
          logs,
        ));
      }

      if (exitCode == 0 && pipeline.read_all_text(FS, bblPath).trim() == '') {
        pipeline.print('$ # bibtex found no citation commands, skipping extra passes');
        bibActive = false;
      } else if (exitCode == 0) {
        bibtexRan = true;
      }
    }

    let makeindexActive =
      Boolean(makeindexEnabled) &&
      exitCode == 0 &&
      FS.analyzePath(idxPath).exists &&
      pipeline.read_all_text(FS, idxPath).trim() != '';
    if (makeindexActive) {
      ({ exit_code: exitCode } = runFastCmd(
        pipeline,
        Module,
        FS,
        memHeader!,
        makeindexCmd,
        pipeline.error_messages_fatal,
        verbose,
        paths,
        logs,
      ));
      if (exitCode == 0 && pipeline.read_all_text(FS, indPath).trim() == '') {
        pipeline.print('$ # makeindex produced no index entries, skipping extra passes');
        makeindexActive = false;
      }
    } else if (makeindex === false) {
      pipeline.print('$ # makeindex disabled by caller');
    }

    if (exitCode == 0 && rerunEnabled) {
      let needsAnother =
        bibtexRan ||
        makeindexActive ||
        needsRerunFromLog(pipeline, lastLog) ||
        !auxAfter1.complete ||
        !auxSnapshotsEqual(auxBefore1.map, auxAfter1.map);
      let prevAux = auxAfter1;

      for (let pass = 0; pass < maxPasses && needsAnother; pass++) {
        const isLastPass = pass === maxPasses - 1;
        const errMsgs = isLastPass ? pipeline.error_messages_all : pipeline.error_messages_fatal;
        const stepRes = runFastCmd(
          pipeline,
          Module,
          FS,
          memHeader!,
          texCmd,
          errMsgs,
          verbose,
          paths,
          logs,
        );
        exitCode = stepRes.exit_code;
        lastLog = stepRes.log;

        if (exitCode != 0) break;

        const nextAux = snapshotConvergenceAux(
          FS,
          PATH,
          rec.root,
          sourceDir,
          cleanDir,
          rec,
          stem,
        );
        needsAnother =
          needsRerunFromLog(pipeline, lastLog) ||
          !prevAux.complete ||
          !nextAux.complete ||
          !auxSnapshotsEqual(prevAux.map, nextAux.map);
        prevAux = nextAux;
      }
    }

    // Enforce error_messages_all on the last TeX pass for non-DVI drivers when convergence ended early
    if (!dviCmd && exitCode === 0) {
      let lastTexEntry: BusytexLogEntry | null = null;
      for (let i = logs.length - 1; i >= 0; i--) {
        if (isTexLogCmd(logs[i].cmd)) {
          lastTexEntry = logs[i];
          break;
        }
      }
      if (lastTexEntry && lastTexEntry._raw_exit_code !== undefined && lastTexEntry._raw_exit_code !== 0) {
        const rawStdout = lastTexEntry.stdout || '';
        const hasAllFatal =
          pipeline.error_messages_all.some((err) => rawStdout.includes(err)) ||
          FORMAT_ERROR_RE.test(rawStdout);
        if (hasAllFatal) {
          exitCode = lastTexEntry._raw_exit_code;
          lastTexEntry.exit_code = exitCode;
        }
      }
    }

    if (exitCode == 0 && dviCmd) {
      ({ exit_code: exitCode } = runFastCmd(
        pipeline,
        Module,
        FS,
        memHeader!,
        dviCmd,
        pipeline.error_messages_all,
        verbose,
        paths,
        logs,
      ));
    }

    return { exitCode, logs, usedFmt: Boolean(useFmtPath) };
  };

  let attempt: CompileAttemptResult;
  let attemptTrapped = false;
  try {
    attempt = await runCompileAttempt(activeFmtPath);
  } catch (err) {
    if (!activeFmtPath) {
      throw err;
    }
    attemptTrapped = true;
    if (!isExitStatusError(err)) {
      const fresh = await reloadFreshModule(pipeline, rec, data_packages_js, remote_endpoint);
      if (!fresh) {
        return await origCompile(...args);
      }
      ({ Module, FS, PATH, memHeader, fmtState } = fresh);
    }
    attempt = { exitCode: 1, logs: [], usedFmt: true };
  }

  const missingPdf = isMissingPdfOutput(
    FS,
    pipeline,
    driver,
    pdfPath,
    attempt.exitCode,
    attemptTrapped,
  );

  if (activeFmtPath && cacheKey && (attemptTrapped || attempt.exitCode !== 0 || missingPdf)) {
    const fallback = await runCompileAttempt(null);
    const fallbackMissingPdf = isMissingPdfOutput(
      FS,
      pipeline,
      driver,
      pdfPath,
      fallback.exitCode,
    );

    if (
      attemptTrapped ||
      (fallback.exitCode === 0 && !fallbackMissingPdf) ||
      isLikelyFormatError(attempt.logs, texPath, main_tex_path, missingPdf)
    ) {
      evictFmtKey(FS, fmtState, cacheKey);
      const depFingerprints =
        activeFmtEntry &&
        Array.isArray(activeFmtEntry.recordedInputs) &&
        activeFmtEntry.recordedInputs.length > 0
          ? activeFmtEntry.recordedInputs
          : null;
      addBoundedMapEntry(
        fmtState.blacklist,
        cacheKey,
        { depFingerprints },
        MAX_BLACKLISTED_KEYS,
      );
      fmtState.stats.fallbacks += 1;
    }
    attempt = fallback;
  }

  const { exitCode, logs, usedFmt } = attempt;
  const lastTexIdx = logs.reduce((acc, entry, i) => (isTexLogCmd(entry.cmd) ? i : acc), -1);
  for (let i = 0; i < logs.length; i++) {
    delete logs[i]._raw_exit_code;
    if (isTexLogCmd(logs[i].cmd) && i !== lastTexIdx) {
      logs[i].log = '';
    }
  }

  if (usedFmt && activeFmtEntry && activeFmtEntry.preambleWarningLog && lastTexIdx !== -1) {
    const warnPrefix = activeFmtEntry.preambleWarningLog;
    logs[lastTexIdx].log = logs[lastTexIdx].log
      ? `${warnPrefix}\n${logs[lastTexIdx].log}`
      : warnPrefix;
  }

  const synctexPath = extMatch ? `${stem}.synctex.gz` : texPath.replace('.tex', '.synctex.gz');
  const pdf = exitCode == 0 ? pipeline.read_all_bytes(FS, pdfPath) : null;
  const synctex = exitCode == 0 ? pipeline.read_all_bytes(FS, synctexPath) : null;
  const logcat = formatCompileLogcat(logs);

  pipeline.Module = pipeline.preload == false ? null : pipeline.Module;

  return {
    pdf,
    synctex,
    log: logcat,
    exit_code: exitCode,
    logs,
  };
}

export function createPreambleTools(): PreambleTools {
  return {
    PRECOMPILED_FMT_DIR: FMT_CACHE_DIR,
    MAX_PREAMBLE_BYTES,
    fnv1a64Hex,
    stripTexLineComments,
    findDocumentBeginOffset,
    hasUnsafePreambleConstruct,
    isUnsafeLoadedDependencyContent,
    parseFlsRecorder,
    extractPreambleWarningLog,
    extractPrecompiledPreamblePlan,
  };
}

export function installPipelineHooks(workerGlobal: WorkerHookGlobal): void {
  const pipeline = workerGlobal.pipeline;
  if (!pipeline || pipeline.__difftexrCompileHooked) return;
  pipeline.__difftexrCompileHooked = true;

  if (typeof pipeline.reload_module_if_needed === 'function') {
    const origReload = pipeline.reload_module_if_needed.bind(pipeline);
    pipeline.reload_module_if_needed = (...args) => {
      const res = origReload(...args);
      if (res && typeof (res as Promise<BusytexModule>).then === 'function') {
        return (res as Promise<BusytexModule>).then((mod) => {
          installMemfsRecorder(mod);
          return mod;
        });
      }
      installMemfsRecorder(res as BusytexModule);
      return res;
    };
  }

  if (typeof pipeline.compile === 'function') {
    const origCompile = pipeline.compile.bind(pipeline);
    pipeline.compile = async (...args: BusytexCompileArgs): Promise<BusytexCompileResult> => {
      const controlPlan = pendingCompilePlans.get(workerGlobal) ?? null;
      pendingCompilePlans.set(workerGlobal, null);
      const root = String(pipeline.project_dir || '').replace(/\/+$/, '') || '/';
      let preMod: BusytexModule | null = null;
      if (pipeline.Module) {
        try {
          preMod = await pipeline.Module;
          installMemfsRecorder(preMod);
        } catch {
          preMod = null;
        }
      }
      const rec = beginCompileMemfsRecord(root, preMod);
      try {
        if (
          controlPlan &&
          controlPlan.accelerate === true &&
          canAcceleratePipeline(pipeline, args)
        ) {
          return await runAcceleratedCompile(pipeline, rec, args, controlPlan, origCompile);
        }
        return await origCompile(...args);
      } finally {
        let postMod: BusytexModule | null = null;
        if (!rec.usedRecorder && pipeline.Module) {
          try {
            postMod = await pipeline.Module;
            installMemfsRecorder(postMod);
          } catch {
            postMod = null;
          }
        }
        finishCompileMemfsRecord(rec, postMod);
      }
    };
  }
}

export function installBusytexHook(workerGlobal?: WorkerHookGlobal): boolean {
  const scope =
    workerGlobal ?? (typeof self !== 'undefined' ? (self as unknown as WorkerHookGlobal) : undefined);
  if (!scope || scope.__difftexrAuxCaptureInstalled) {
    return false;
  }
  scope.__difftexrAuxCaptureInstalled = true;
  scope.__difftexrPreambleTools = createPreambleTools();

  installPipelineHooks(scope);

  const prevOnMessage = typeof scope.onmessage === 'function' ? scope.onmessage : null;
  scope.onmessage = async (event: MessageEvent) => {
    const data = event && (event.data as Record<string, unknown> | null | undefined);
    if (
      data &&
      typeof data === 'object' &&
      Object.prototype.hasOwnProperty.call(data, 'difftexr_compile_plan')
    ) {
      pendingCompilePlans.set(
        scope,
        (data.difftexr_compile_plan as CompileControlPlan | null) || null,
      );
      return;
    }

    if (data && data.difftexr_get_fmt_stats) {
      const req = data.difftexr_get_fmt_stats as { requestId?: unknown };
      const requestId = req && req.requestId !== undefined ? req.requestId : null;
      try {
        installPipelineHooks(scope);
        const mod = scope.pipeline && scope.pipeline.Module ? await scope.pipeline.Module : null;
        scope.postMessage({
          requestId,
          difftexr_fmt_stats: getFmtStatsSnapshot(mod),
        });
      } catch (err) {
        scope.postMessage({
          requestId,
          difftexr_fmt_stats: null,
          difftexr_fmt_error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (data && data.difftexr_read_aux_files) {
      const req = data.difftexr_read_aux_files as ReadAuxFilesOptions;
      const requestId = req && req.requestId !== undefined ? req.requestId : null;
      try {
        installPipelineHooks(scope);
        const { files, transferables, truncated } = await readAuxFilesFromMemfs(
          scope.pipeline,
          req,
        );
        scope.postMessage(
          { requestId, difftexr_aux_files: files, truncated: Boolean(truncated) },
          transferables,
        );
      } catch (err) {
        scope.postMessage({
          requestId,
          difftexr_aux_error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (prevOnMessage) {
      return prevOnMessage.call(scope, event);
    }
  };

  return true;
}
