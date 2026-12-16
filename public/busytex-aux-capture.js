(function () {
  if (typeof self === 'undefined' || self.__difftexrAuxCaptureInstalled) {
    return;
  }
  self.__difftexrAuxCaptureInstalled = true;

  const CACHEABLE_AUX_RE = /\.(?:aux|bbl|toc|lof|lot|out|nav|snm|vrb)$/i;
  const MAX_DEPTH = 32;
  const DEFAULT_MAX_FILES = 32;
  const DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 * 1024;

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

  async function readBoundedAuxFiles(opts) {
    const pipeline = self.pipeline;
    if (!pipeline) return { files: [], transferables: [] };

    const Module = await pipeline.Module;
    if (!Module || !Module.FS || !Module.PATH) {
      return { files: [], transferables: [] };
    }

    const FS = Module.FS;
    const PATH = Module.PATH;
    const rootRaw = (opts && typeof opts.dir === 'string' && opts.dir) || pipeline.project_dir;
    if (!rootRaw) return { files: [], transferables: [] };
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

    if (maxFiles === 0 || maxTotalBytes === 0) {
      return { files: [], transferables: [] };
    }

    let rootInfo;
    try {
      rootInfo = FS.analyzePath(root);
    } catch {
      return { files: [], transferables: [] };
    }
    if (!rootInfo || !rootInfo.exists) {
      return { files: [], transferables: [] };
    }

    const candidatesByLower = new Map();

    function walk(dir, depth) {
      if (depth > MAX_DEPTH) return;
      let entries;
      try {
        entries = FS.readdir(dir);
      } catch {
        return;
      }

      for (const name of entries) {
        if (name === '.' || name === '..') continue;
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

        const size = typeof stat.size === 'number' && stat.size >= 0 ? stat.size : 0;
        if (size > maxTotalBytes) {
          continue;
        }

        candidatesByLower.set(norm.toLowerCase(), {
          path: norm,
          full,
          size,
        });
      }
    }

    walk(root, 0);

    const sorted = Array.from(candidatesByLower.values()).sort((a, b) =>
      a.path.localeCompare(b.path),
    );
    const files = [];
    const transferables = [];
    let totalBytes = 0;

    for (const item of sorted) {
      if (files.length >= maxFiles) break;
      if (totalBytes + item.size > maxTotalBytes) continue;

      let raw;
      try {
        raw = FS.readFile(item.full, { encoding: 'binary' });
      } catch {
        continue;
      }
      if (!raw || typeof raw.byteLength !== 'number') {
        continue;
      }
      if (totalBytes + raw.byteLength > maxTotalBytes) {
        continue;
      }

      const view =
        raw instanceof Uint8Array
          ? raw
          : ArrayBuffer.isView(raw)
            ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
            : null;
      if (!view) continue;

      const owned = new Uint8Array(view.byteLength);
      owned.set(view);
      totalBytes += owned.byteLength;
      files.push({ path: item.path, bytes: owned });
      transferables.push(owned.buffer);
    }

    return { files, transferables };
  }

  const prevOnMessage = typeof self.onmessage === 'function' ? self.onmessage : null;
  self.onmessage = async (event) => {
    const data = event && event.data;
    if (data && data.difftexr_read_aux_files) {
      const req = data.difftexr_read_aux_files;
      const requestId = req && req.requestId !== undefined ? req.requestId : null;
      try {
        const { files, transferables } = await readBoundedAuxFiles(req);
        self.postMessage({ requestId, difftexr_aux_files: files }, transferables);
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
