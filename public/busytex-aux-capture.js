(function () {
  if (typeof self === 'undefined' || self.__difftexrAuxCaptureInstalled) {
    return;
  }
  self.__difftexrAuxCaptureInstalled = true;

  const CACHEABLE_AUX_RE = /\.(?:aux|bbl|toc|lof|lot|out|nav|snm|vrb)$/i;
  const MAIN_AUX_EXTENSIONS = ['.aux', '.bbl', '.toc', '.lof', '.lot', '.out', '.nav', '.snm', '.vrb'];
  const MAX_DEPTH = 32;
  const DEFAULT_MAX_FILES = 32;
  const DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
  const DEFAULT_MAX_VISITS = 512;
  const MAX_RECORDED_AUX = 128;
  const HAS_WEAK_REF = typeof WeakRef === 'function';

  const hookedModules = new WeakSet();
  let activeRecord = null;
  let lastCompileRecord = null;

  function derefEntry(entry) {
    return HAS_WEAK_REF ? entry.deref() : entry;
  }

  function pruneDeadEntries(record) {
    if (!HAS_WEAK_REF || !record || !record.entries) return;
    for (const entry of record.entries) {
      if (entry.deref() === undefined) {
        record.entries.delete(entry);
      }
    }
  }

  function untrackMemfsNode(node, record) {
    const target = record || (activeRecord && activeRecord.active ? activeRecord : lastCompileRecord);
    if (!target || !node) return;
    const entry = target.refByNode.get(node);
    if (entry !== undefined) {
      target.entries.delete(entry);
      target.refByNode.delete(node);
    }
    target.seen.delete(node);
  }

  function normalizeAuxRelPath(raw) {
    if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return null;
    const slashNorm = String(raw).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    if (!slashNorm || slashNorm.startsWith('/')) return null;

    const segments = [];
    for (const seg of slashNorm.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') return null;
      segments.push(seg);
    }
    if (segments.length === 0) return null;
    return segments.join('/');
  }

  function extractMainStem(mainTexPath) {
    if (typeof mainTexPath !== 'string' || !mainTexPath) return null;
    const norm = normalizeAuxRelPath(mainTexPath);
    if (!norm) return null;
    const stem = norm.replace(/\.(?:tex|ltx)$/i, '');
    return stem || null;
  }

  function recordMemfsNode(FS, node, nameOverride) {
    if (!activeRecord || !activeRecord.active || !node) return;
    if (typeof FS.isLink === 'function' && FS.isLink(node.mode)) {
      return;
    }
    if (typeof FS.isFile === 'function' ? !FS.isFile(node.mode) : FS.isDir(node.mode)) {
      return;
    }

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
    const entry = HAS_WEAK_REF ? new WeakRef(node) : node;
    activeRecord.entries.add(entry);
    activeRecord.refByNode.set(node, entry);
    activeRecord.seen.add(node);
  }

  function resolveNodeRelPath(FS, node, root, rootMount) {
    if (!node) {
      return { path: null, tooDeep: false };
    }
    if (typeof FS.isLink === 'function' && FS.isLink(node.mode)) {
      return { path: null, tooDeep: false };
    }
    if (typeof FS.isFile === 'function' ? !FS.isFile(node.mode) : FS.isDir(node.mode)) {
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
    const segments = [];
    let cur = node;
    let depth = 0;

    while (cur && cur !== mountRoot && cur.parent && cur.parent !== cur && depth < MAX_DEPTH) {
      const parent = cur.parent;
      if (typeof FS.isLink === 'function' && parent.mode !== undefined && FS.isLink(parent.mode)) {
        return { path: null, tooDeep: false };
      }
      if (
        parent.contents &&
        typeof parent.contents === 'object' &&
        !ArrayBuffer.isView(parent.contents) &&
        parent.contents[cur.name] !== cur
      ) {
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

  function installMemfsRecorder(Module) {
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

    const wrapRename = (container) => {
      if (!container || typeof container.rename !== 'function' || container.__difftexrRenameHooked) {
        return;
      }
      const origRename = container.rename;
      const wrappedRename = function (oldNode, newDir, newName) {
        const overwritten =
          newDir &&
          newDir.contents &&
          typeof newDir.contents === 'object' &&
          !ArrayBuffer.isView(newDir.contents)
            ? newDir.contents[newName]
            : null;
        origRename.call(this, oldNode, newDir, newName);
        if (overwritten && overwritten !== oldNode) {
          untrackMemfsNode(overwritten);
        }
        const effectiveName =
          typeof newName === 'string' && newName ? newName : oldNode && oldNode.name;
        const isFile =
          oldNode &&
          !(typeof FS.isLink === 'function' && FS.isLink(oldNode.mode)) &&
          (typeof FS.isFile === 'function' ? FS.isFile(oldNode.mode) : !FS.isDir(oldNode.mode));
        if (isFile && (!effectiveName || !CACHEABLE_AUX_RE.test(effectiveName))) {
          untrackMemfsNode(oldNode);
        } else {
          recordMemfsNode(FS, oldNode, newName);
        }
      };
      container.rename = wrappedRename;
      container.__difftexrRenameHooked = wrappedRename;
    };

    const wrapUnlink = (container) => {
      if (!container || typeof container.unlink !== 'function' || container.__difftexrUnlinkHooked) {
        return;
      }
      const origUnlink = container.unlink;
      const wrappedUnlink = function (parent, name) {
        const victim =
          parent &&
          parent.contents &&
          typeof parent.contents === 'object' &&
          !ArrayBuffer.isView(parent.contents)
            ? parent.contents[name]
            : null;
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

  function installPipelineHooks() {
    const pipeline = self.pipeline;
    if (!pipeline || pipeline.__difftexrCompileHooked) return;
    pipeline.__difftexrCompileHooked = true;

    if (typeof pipeline.reload_module_if_needed === 'function') {
      const origReload = pipeline.reload_module_if_needed.bind(pipeline);
      pipeline.reload_module_if_needed = (...args) => {
        const res = origReload(...args);
        if (res && typeof res.then === 'function') {
          return res.then((mod) => {
            installMemfsRecorder(mod);
            return mod;
          });
        }
        installMemfsRecorder(res);
        return res;
      };
    }

    if (typeof pipeline.compile === 'function') {
      const origCompile = pipeline.compile.bind(pipeline);
      pipeline.compile = async (...args) => {
        lastCompileRecord = null;
        const root = String(pipeline.project_dir || '').replace(/\/+$/, '') || '/';
        let preMod = null;
        if (pipeline.Module) {
          try {
            preMod = await pipeline.Module;
            installMemfsRecorder(preMod);
          } catch {
            preMod = null;
          }
        }
        const rec = {
          root,
          entries: new Set(),
          seen: new WeakSet(),
          refByNode: new WeakMap(),
          overflow: false,
          active: true,
          usedRecorder: Boolean(preMod && hookedModules.has(preMod)),
        };
        activeRecord = rec;
        try {
          return await origCompile(...args);
        } finally {
          rec.active = false;
          if (!rec.usedRecorder && pipeline.Module) {
            try {
              const postMod = await pipeline.Module;
              installMemfsRecorder(postMod);
              if (postMod && hookedModules.has(postMod)) {
                rec.usedRecorder = true;
              }
            } catch {
              // ignore
            }
          }
          if (activeRecord === rec) {
            activeRecord = null;
          }
          lastCompileRecord = rec;
        }
      };
    }
  }

  installPipelineHooks();

  async function readBoundedAuxFiles(opts) {
    installPipelineHooks();
    const pipeline = self.pipeline;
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
      if (lastCompileRecord && lastCompileRecord.root === root) {
        lastCompileRecord.entries.clear();
        lastCompileRecord = null;
      }
      return { files: [], transferables: [], truncated: false };
    }

    let rootInfo;
    try {
      rootInfo = FS.analyzePath(root);
    } catch {
      if (lastCompileRecord && lastCompileRecord.root === root) {
        lastCompileRecord.entries.clear();
        lastCompileRecord = null;
      }
      return { files: [], transferables: [], truncated: false };
    }
    if (!rootInfo || !rootInfo.exists) {
      if (lastCompileRecord && lastCompileRecord.root === root) {
        lastCompileRecord.entries.clear();
        lastCompileRecord = null;
      }
      return { files: [], transferables: [], truncated: false };
    }

    const mainStem = extractMainStem(opts && opts.mainTexPath);
    const mainStemLower = mainStem ? mainStem.toLowerCase() : null;
    const candidatesByLower = new Map();
    let visits = 0;
    let truncated = false;

    function isMainPriorityRel(normLower) {
      if (!mainStemLower) return false;
      return (
        normLower.startsWith(`${mainStemLower}.`) &&
        normLower.indexOf('/', mainStemLower.length) === -1
      );
    }

    function considerFile(full, relRaw, priority, preloadedStat) {
      const norm = normalizeAuxRelPath(relRaw);
      if (!norm || !CACHEABLE_AUX_RE.test(norm)) {
        return;
      }

      let stat = preloadedStat;
      if (!stat) {
        try {
          stat = typeof FS.lstat === 'function' ? FS.lstat(full) : FS.stat(full);
        } catch {
          return;
        }
      }
      if (!stat) return;
      if (typeof FS.isLink === 'function' && FS.isLink(stat.mode)) {
        return;
      }
      if (FS.isDir(stat.mode)) {
        return;
      }
      if (typeof FS.isFile === 'function' && !FS.isFile(stat.mode)) {
        return;
      }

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
    }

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
          if (!node) {
            continue;
          }
          const resolved = resolveNodeRelPath(FS, node, root, rootMount);
          if (resolved.tooDeep) {
            truncated = true;
            continue;
          }
          if (!resolved.path) {
            continue;
          }
          const priority = isMainPriorityRel(resolved.path.toLowerCase()) ? 0 : 1;
          considerFile(PATH.join(root, resolved.path), resolved.path, priority);
        }
      } else {
        function walk(dir, depth) {
          if (depth > MAX_DEPTH) {
            truncated = true;
            return;
          }
          if (visits >= maxVisits) {
            truncated = true;
            return;
          }
          let entries;
          try {
            entries = FS.readdir(dir);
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
            let stat;
            try {
              stat = typeof FS.lstat === 'function' ? FS.lstat(full) : FS.stat(full);
            } catch {
              continue;
            }
            if (!stat) continue;
            if (typeof FS.isLink === 'function' && FS.isLink(stat.mode)) {
              continue;
            }
            if (FS.isDir(stat.mode)) {
              walk(full, depth + 1);
              if (visits >= maxVisits) {
                truncated = true;
                return;
              }
              continue;
            }
            if (typeof FS.isFile === 'function' && !FS.isFile(stat.mode)) {
              continue;
            }

            const rel = full.startsWith(rootPrefix) ? full.slice(rootPrefix.length) : full;
            const norm = normalizeAuxRelPath(rel);
            if (!norm || !CACHEABLE_AUX_RE.test(norm)) {
              continue;
            }
            const priority = isMainPriorityRel(norm.toLowerCase()) ? 0 : 1;
            considerFile(full, norm, priority, stat);
          }
        }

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
    const files = [];
    const transferables = [];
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

      let raw;
      try {
        raw = FS.readFile(item.full, { encoding: 'binary' });
      } catch {
        truncated = true;
        continue;
      }
      if (!raw || typeof raw.byteLength !== 'number') {
        truncated = true;
        continue;
      }
      if (totalBytes + raw.byteLength > maxTotalBytes) {
        truncated = true;
        continue;
      }

      const view =
        raw instanceof Uint8Array
          ? raw
          : ArrayBuffer.isView(raw)
            ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
            : null;
      if (!view) {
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

  const prevOnMessage = typeof self.onmessage === 'function' ? self.onmessage : null;
  self.onmessage = async (event) => {
    const data = event && event.data;
    if (data && data.difftexr_read_aux_files) {
      const req = data.difftexr_read_aux_files;
      const requestId = req && req.requestId !== undefined ? req.requestId : null;
      try {
        const { files, transferables, truncated } = await readBoundedAuxFiles(req);
        self.postMessage(
          { requestId, difftexr_aux_files: files, truncated: Boolean(truncated) },
          transferables,
        );
      } catch (err) {
        self.postMessage({
          requestId,
          difftexr_aux_error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (prevOnMessage) {
      return prevOnMessage.call(self, event);
    }
  };
})();
