(function () {
  if (typeof self === 'undefined' || self.__difftexrAuxCaptureInstalled) {
    return;
  }
  self.__difftexrAuxCaptureInstalled = true;

  const CACHEABLE_AUX_RE = /\.(?:aux|bbl|toc|lof|lot|out|nav|snm|vrb)$/i;
  const CONV_AUX_RE = /\.(?:aux|toc|lof|lot|out|nav|snm|vrb)$/i;
  const MAIN_AUX_EXTENSIONS = ['.aux', '.bbl', '.toc', '.lof', '.lot', '.out', '.nav', '.snm', '.vrb'];
  const CONV_MAIN_EXTENSIONS = ['.aux', '.toc', '.lof', '.lot', '.out', '.nav', '.snm', '.vrb'];
  const MAX_DEPTH = 32;
  const DEFAULT_MAX_FILES = 32;
  const DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
  const DEFAULT_MAX_VISITS = 512;
  const MAX_RECORDED_AUX = 128;
  const HAS_WEAK_REF = typeof WeakRef === 'function';

  const FMT_CACHE_DIR = '/tmp/difftexr_fmt';
  const FMT_BUILD_DIR = '/tmp/difftexr_fmt_build';
  const MAX_PREAMBLE_BYTES = 512 * 1024;
  const MAX_CACHED_FMTS = 3;
  const MAX_CACHED_FMT_TOTAL_BYTES = 20 * 1024 * 1024;
  const MAX_BLACKLISTED_KEYS = 64;
  const MAX_SEEN_KEYS = 64;
  const VALID_FMT_KEY_RE = /^v[12]_[0-9a-f]{16}$/;
  const SAFE_JOB_STEM_RE = /^[A-Za-z0-9._-]{1,120}$/;
  const FNV1A_64_OFFSET = 0xcbf29ce484222325n;
  const FNV1A_64_PRIME = 0x100000001b3n;
  const FNV1A_64_MASK = 0xffffffffffffffffn;

  const NON_CONDITIONAL_IF_MACROS = new Set([
    'iff',
    'ifthenelse',
    'iflanguage',
    'ifpdfstringunicode',
    'ifdef',
    'ifundef',
    'ifstrequal',
    'ifstrempty',
    'ifblank',
    'ifcsdef',
    'ifcsundef',
    'ifcsvoid',
    'ifnumcomp',
    'ifnumequal',
    'ifnumgreater',
    'ifnumless',
    'ifdimcomp',
    'ifdimequal',
    'ifdimgreater',
    'ifdimless',
    'ifboolexpr',
    'ifbool',
    'iftoggle',
    'ifpatchable',
    'ifempty',
    'ifnotempty',
    'ifnotblank',
    'ifdefvoid',
    'ifdefmacro',
    'ifdefstring',
    'ifdefequal',
    'ifdefstrequal',
    'ifcsequal',
    'ifcsstring',
    'ifpackagewith',
    'ifclasswith',
    'ifclassloaded',
    'ifpackageloaded',
  ]);
  const SKIP1_DEF_MACROS = new Set([
    'newif',
    'def',
    'edef',
    'gdef',
    'xdef',
    'newcommand',
    'renewcommand',
    'providecommand',
    'DeclareRobustCommand',
    'DeclareDocumentCommand',
    'ProvideDocumentCommand',
    'RenewDocumentCommand',
  ]);
  const SKIP2_DEF_MACROS = new Set(['let', 'futurelet']);
  const DEPTH0_FORBIDDEN_MACROS = new Set([
    'includegraphics',
    'pgfdeclareimage',
    'sbox',
    'savebox',
    'setbox',
    'special',
  ]);
  const UNSAFE_SHARED_PATTERNS = [
    /\^\^/,
    /\\catcode(?![A-Za-z])/,
    /\\begin\s*\{filecontents\*?\}/,
    /\\(?:immediate|write|openout|closeout|dump|DocumentMetadata|nofiles|makeindex|makeglossary|makenomenclature)(?![A-Za-z])/,
    /\\(?:IfFileExists|InputIfFileExists|openin|closein|ifeof|read|readline|@input@?)(?![A-Za-z])/,
    /\\(?:file|ior|iow|sys|pdf)_[A-Za-z0-9_]+:[A-Za-z]*/,
    /\\(?:pdfinfo|pdfcatalog|pdfnames|pdftrailer|pdftrailerid|pdfoutput|pdfpageattr|pdfpagesattr|pdfpageresources|pdfobj|pdfxform|pdfximage|pdfliteral|pdfdest|pdfannot|pdfstartlink|pdfendlink|pdfoutline|pdfthread|pdfstartthread|pdfendthread|pdfmapfile|pdfmapline|pdfglyphtounicode|pdfgentounicode|pdffontattr|pdfincludechars|pdfnoligatures|pdfcopyfont|pdfpkmode|pdfcolorstackinit|pdfcolorstack|pdfsetmatrix|pdfsave|pdfrestore|pdfextension|pdfvariable|pdfprimitive|pdffilesize|pdffilemoddate|pdffiledump|pdfmdfivesum|pdfsetrandomseed|pdfrandomseed|pdfuniformdeviate|pdfnormaldeviate|pdfcreationdate|pdfelapsedtime|pdfresettimer)(?![A-Za-z])/,
    /\\(?:MakeOther|MakePercentIgnore|MakePercentComment|MakeActive|MakeShortVerb|DefineShortVerb|DeclareActiveCharacter|@sanitize|obeylines|obeyspaces)(?![A-Za-z])/,
  ];
  const UNSAFE_COMPUTED_PATTERNS = [
    /\\(?:csname|UseName|ExpandArgs|csuse|csletcs|letcs|nameuse|@nameuse|scantokens|everyeof)(?![A-Za-z])/,
    /\\DIF@linkcolor@(?:flag|bool)(?![A-Za-z])/,
    /\\(?:ExplSyntaxOn|ProvidesExplPackage|ProvidesExplClass|ProvidesExplFile)(?![A-Za-z])/,
    /\\(?:exp_args|exp_not|cs_[A-Za-z0-9_]+|use(?:_[A-Za-z0-9_]+)?|tl_rescan|char_set_catcode[A-Za-z0-9_]*|cctab_[A-Za-z0-9_]+):[A-Za-z]*/,
  ];
  const PDFSTATE_PROBE_CMD =
    '\\immediate\\write-1{__DIFFTEXR_PDFSTATE__:\\the\\pdfpageattr|\\the\\pdfpagesattr|\\the\\pdfpageresources|\\the\\pdflastobj|\\the\\pdflastxform|\\the\\pdflastximage|\\the\\pdflastannot|}';
  const PDFSTATE_CLEAN_MARKER = '__DIFFTEXR_PDFSTATE__:|||0|0|0|0|';
  const PDFSTATE_NONZERO_OBJ_RE =
    /[1-9]\d*\s+(?:indirect objects|PDF objects out of|named destinations out of)/;
  const UNSAFE_PREAMBLE_EXTRA_PATTERNS = [
    /\\endinput(?![A-Za-z])/,
    /\\end\s*\{document\}/,
  ];
  const INCOMPLETE_DUMP_RE = /\(\\end occurred (?:when|inside)/i;
  const LOG_FILE_EXT_RE =
    /\.(?:tex|ltx|bib|bbl|sty|cls|clo|def|cfg|fd|aux|bbl|out|toc|lof|lot|nav|snm|idx|ind|png|jpe?g|pdf)$/i;

  const EXTRA_RERUN_PATTERNS = [
    /No file [^\s)]+\.(?:bbl|toc|lof|lot|out|nav|snm|vrb)\b/i,
    /Table widths have changed/i,
    /Please \(re\)run/i,
    /There were undefined citations/i,
    /Citation [`'"]?[^\n`'"\]]+[`'"]?(?: on page \d+)? undefined/i,
    /Package rerunfilecheck Warning:/i,
  ];
  const FORMAT_ERROR_RE =
    /Fatal format file error|I'm stymied|can't find the format|doesn't match the pool|format file .* (?:error|corrupt)/i;

  const hookedModules = new WeakSet();
  const pristineMemHeaders = new WeakMap();
  const moduleFmtStates = new WeakMap();
  const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
  const utf8Decoder = typeof TextDecoder === 'function' ? new TextDecoder() : null;
  let activeRecord = null;
  let lastCompileRecord = null;
  let pendingCompilePlan = null;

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

  function normalizeLookupRelPath(raw) {
    if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return null;
    const parts = String(raw).replace(/\\/g, '/').split('/');
    const stack = [];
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

  function addBoundedKey(set, key, maxSize) {
    if (set.has(key)) {
      set.delete(key);
    } else if (set.size >= maxSize) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(key);
  }

  function addBoundedMapEntry(map, key, val, maxSize) {
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, val);
  }

  function fnv1a64HexBytes(bytes) {
    let hash = FNV1A_64_OFFSET;
    for (let i = 0; i < bytes.byteLength; i++) {
      hash ^= BigInt(bytes[i]);
      hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK;
    }
    return hash.toString(16).padStart(16, '0');
  }

  function fnv1a64Hex(input) {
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

  function contentToString(contents) {
    if (typeof contents === 'string') return contents;
    if (ArrayBuffer.isView(contents)) {
      return decodeUtf8(new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength));
    }
    return '';
  }

  function contentToBytes(contents) {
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

  function decodeUtf8(bytes) {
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

  function bytesEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function isAsciiLetter(code) {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  }

  function isWhitespace(code) {
    return code === 32 || code === 9 || code === 10 || code === 13;
  }

  function isHorizontalWhitespace(code) {
    return code === 32 || code === 9;
  }

  function stripTexLineComments(texSource) {
    const lines = String(texSource || '').split(/\r\n|\r|\n/);
    const stripped = [];
    for (const line of lines) {
      let commentIdx = -1;
      for (let i = 0; i < line.length; i++) {
        if (line.charCodeAt(i) === 37 /* '%' */) {
          let backslashes = 0;
          let j = i - 1;
          while (j >= 0 && line.charCodeAt(j) === 92 /* '\\' */) {
            backslashes += 1;
            j -= 1;
          }
          if ((backslashes & 1) === 0) {
            commentIdx = i;
            break;
          }
        }
      }
      stripped.push(commentIdx === -1 ? line : line.slice(0, commentIdx));
    }
    return stripped.join('\n');
  }

  function skipWhitespaceAndComments(src, idx) {
    let pos = idx;
    while (pos < src.length) {
      const ch = src.charCodeAt(pos);
      if (isWhitespace(ch)) {
        pos += 1;
        continue;
      }
      if (ch === 37 /* '%' */) {
        while (pos < src.length) {
          const c = src.charCodeAt(pos);
          pos += 1;
          if (c === 10 /* '\n' */) break;
          if (c === 13 /* '\r' */) {
            if (pos < src.length && src.charCodeAt(pos) === 10) pos += 1;
            break;
          }
        }
        continue;
      }
      break;
    }
    return pos;
  }

  function skipVerbSpan(src, afterVerb) {
    let pos = afterVerb;
    if (pos < src.length && src.charCodeAt(pos) === 42 /* '*' */) {
      pos += 1;
    }
    if (pos >= src.length) return pos;
    const delim = src.charCodeAt(pos);
    if (delim === 10 || delim === 13) return pos;
    pos += 1;
    while (pos < src.length) {
      const c = src.charCodeAt(pos);
      if (c === delim) {
        return pos + 1;
      }
      if (c === 10 || c === 13) {
        return pos;
      }
      pos += 1;
    }
    return pos;
  }

  function parseBracedGroupWord(src, idx) {
    let pos = skipWhitespaceAndComments(src, idx);
    if (pos >= src.length || src.charCodeAt(pos) !== 123 /* '{' */) {
      return null;
    }
    pos = skipWhitespaceAndComments(src, pos + 1);
    const nameStart = pos;
    while (pos < src.length) {
      const c = src.charCodeAt(pos);
      if (isWhitespace(c) || c === 125 /* '}' */ || c === 37 /* '%' */) break;
      pos += 1;
    }
    const name = src.slice(nameStart, pos);
    if (!name) return null;
    pos = skipWhitespaceAndComments(src, pos);
    if (pos >= src.length || src.charCodeAt(pos) !== 125 /* '}' */) {
      return null;
    }
    return { name, end: pos + 1 };
  }

  function isLineAnchoredEndComment(src, endIdx, afterBraceIdx) {
    let p = endIdx - 1;
    while (p >= 0) {
      const c = src.charCodeAt(p);
      if (c === 10 || c === 13) break;
      if (!isHorizontalWhitespace(c)) return null;
      p -= 1;
    }
    let q = afterBraceIdx;
    while (q < src.length) {
      const c = src.charCodeAt(q);
      if (c === 10 || c === 13) {
        if (c === 13 && q + 1 < src.length && src.charCodeAt(q + 1) === 10) {
          return q + 2;
        }
        return q + 1;
      }
      if (!isHorizontalWhitespace(c)) return null;
      q += 1;
    }
    return q;
  }

  function findMatchingEndEnv(src, fromIdx, envName, maxScanOffset = Infinity) {
    let pos = fromIdx;
    const limit = Math.min(src.length, maxScanOffset);
    while (pos < limit) {
      const idx = src.indexOf('\\end', pos);
      if (idx === -1 || idx >= limit) {
        return maxScanOffset < src.length && src.length > maxScanOffset ? limit + 1 : src.length;
      }

      if (envName === 'comment') {
        const afterCmd = idx + 4;
        if (afterCmd < src.length && isAsciiLetter(src.charCodeAt(afterCmd))) {
          pos = afterCmd;
          continue;
        }
        const parsed = parseBracedGroupWord(src, afterCmd);
        if (parsed && parsed.name === 'comment') {
          const anchoredEnd = isLineAnchoredEndComment(src, idx, parsed.end);
          if (anchoredEnd !== null) {
            return anchoredEnd;
          }
        }
        pos = afterCmd;
        continue;
      }

      let backslashes = 0;
      let b = idx - 1;
      while (b >= 0 && src.charCodeAt(b) === 92 /* '\\' */) {
        backslashes += 1;
        b -= 1;
      }
      if ((backslashes & 1) === 1) {
        pos = idx + 4;
        continue;
      }

      const afterCmd = idx + 4;
      if (afterCmd < src.length && isAsciiLetter(src.charCodeAt(afterCmd))) {
        pos = afterCmd;
        continue;
      }

      const parsed = parseBracedGroupWord(src, afterCmd);
      if (parsed && parsed.name === envName) {
        return parsed.end;
      }
      pos = afterCmd;
    }
    return maxScanOffset < src.length && src.length > maxScanOffset ? limit + 1 : src.length;
  }

  function findDocumentBeginOffset(texSource, maxScanOffset = Infinity) {
    if (!texSource) return -1;

    let depth = 0;
    let ifDepth = 0;
    let atLetter = false;
    let skipTokens = 0;
    let skipEquals = false;
    let i = 0;
    const len = texSource.length;
    const scanLimit = Number.isFinite(maxScanOffset) ? Math.min(len, maxScanOffset) : len;

    while (i < len) {
      if (i > scanLimit) {
        return -1;
      }
      const ch = texSource.charCodeAt(i);

      if (ch === 37 /* '%' */) {
        while (i < len && texSource.charCodeAt(i) !== 10 && texSource.charCodeAt(i) !== 13) {
          i += 1;
        }
        continue;
      }

      if (isWhitespace(ch)) {
        i += 1;
        continue;
      }

      if (ch === 123 /* '{' */) {
        skipTokens = 0;
        skipEquals = false;
        depth += 1;
        i += 1;
        continue;
      }

      if (ch === 125 /* '}' */) {
        skipTokens = 0;
        skipEquals = false;
        if (depth > 0) depth -= 1;
        i += 1;
        continue;
      }

      if (ch === 92 /* '\\' */) {
        if (i + 1 >= len) break;
        const next = texSource.charCodeAt(i + 1);
        const isCmdStart = isAsciiLetter(next) || (atLetter && next === 64 /* '@' */);

        if (!isCmdStart) {
          if (depth === 0 && skipTokens > 0) {
            skipTokens -= 1;
            skipEquals = skipTokens === 1 && skipEquals;
          }
          i += 2;
          continue;
        }

        const cmdStart = i + 1;
        let cmdEnd = cmdStart;
        while (cmdEnd < len) {
          const c = texSource.charCodeAt(cmdEnd);
          if (!isAsciiLetter(c) && !(atLetter && c === 64 /* '@' */)) break;
          cmdEnd += 1;
        }
        const cmd = texSource.slice(cmdStart, cmdEnd);

        if (cmd === 'verb') {
          skipTokens = 0;
          skipEquals = false;
          i = skipVerbSpan(texSource, cmdEnd);
          continue;
        }

        if (depth === 0 && skipTokens > 0) {
          skipTokens -= 1;
          if (skipTokens === 0) skipEquals = false;
          i = cmdEnd;
          continue;
        }

        if (cmd === 'begin') {
          const env = parseBracedGroupWord(texSource, cmdEnd);
          if (env) {
            if (env.name === 'document' && depth === 0) {
              if (ifDepth === 0) {
                return i;
              }
              i = env.end;
              continue;
            }
            if (
              depth === 0 &&
              (env.name === 'comment' || env.name === 'verbatim' || env.name === 'verbatim*')
            ) {
              i = findMatchingEndEnv(texSource, env.end, env.name, maxScanOffset);
              continue;
            }
          }
        }

        if (depth === 0) {
          if (cmd === 'makeatletter') {
            atLetter = true;
          } else if (cmd === 'makeatother') {
            atLetter = false;
          } else if (SKIP2_DEF_MACROS.has(cmd)) {
            skipTokens = 2;
            skipEquals = true;
          } else if (SKIP1_DEF_MACROS.has(cmd)) {
            skipTokens = 1;
            skipEquals = false;
          } else if (cmd === 'fi') {
            if (ifDepth === 0) return -1;
            ifDepth -= 1;
          } else if (cmd === 'else' || cmd === 'or') {
            if (ifDepth === 0) return -1;
          } else if (cmd.startsWith('if') && !NON_CONDITIONAL_IF_MACROS.has(cmd)) {
            ifDepth += 1;
            if (cmd === 'ifdefined') {
              skipTokens = 1;
            } else if (cmd === 'ifx') {
              skipTokens = 2;
            }
          }
        }

        i = cmdEnd;
        continue;
      }

      if (depth === 0 && skipTokens > 0) {
        if (skipEquals && ch === 61 /* '=' */) {
          skipEquals = false;
        } else {
          skipTokens -= 1;
          if (skipTokens === 0) skipEquals = false;
        }
      }

      i += 1;
    }

    return -1;
  }

  function hasForbiddenDepth0Construct(cleanText, checkBracesAndExplSyntax, initialAtLetter = false) {
    let depth = 0;
    let explSyntaxDepth = 0;
    let atLetter = Boolean(initialAtLetter);
    let i = 0;
    const len = cleanText.length;

    while (i < len) {
      const ch = cleanText.charCodeAt(i);
      if (ch === 123 /* '{' */) {
        depth += 1;
        i += 1;
        continue;
      }
      if (ch === 125 /* '}' */) {
        if (depth > 0) depth -= 1;
        i += 1;
        continue;
      }
      if (ch === 92 /* '\\' */) {
        if (i + 1 >= len) break;
        const next = cleanText.charCodeAt(i + 1);
        if (!isAsciiLetter(next) && !(atLetter && next === 64 /* '@' */)) {
          i += 2;
          continue;
        }
        const cmdStart = i + 1;
        let cmdEnd = cmdStart;
        while (cmdEnd < len) {
          const c = cleanText.charCodeAt(cmdEnd);
          if (!isAsciiLetter(c) && !(atLetter && c === 64 /* '@' */)) break;
          cmdEnd += 1;
        }
        const cmd = cleanText.slice(cmdStart, cmdEnd);
        if (cmd === 'makeatletter') {
          atLetter = true;
          i = cmdEnd;
          continue;
        }
        if (cmd === 'makeatother') {
          atLetter = false;
          i = cmdEnd;
          continue;
        }
        if (cmd === 'verb') {
          i = skipVerbSpan(cleanText, cmdEnd);
          continue;
        }
        if (cmd === 'begin') {
          const env = parseBracedGroupWord(cleanText, cmdEnd);
          if (env && (env.name === 'comment' || env.name === 'verbatim' || env.name === 'verbatim*')) {
            i = findMatchingEndEnv(cleanText, env.end, env.name);
            continue;
          }
        }
        if (depth === 0) {
          if (DEPTH0_FORBIDDEN_MACROS.has(cmd)) {
            return true;
          }
          if (checkBracesAndExplSyntax) {
            if (cmd === 'ExplSyntaxOn') {
              explSyntaxDepth += 1;
            } else if (cmd === 'ExplSyntaxOff' && explSyntaxDepth > 0) {
              explSyntaxDepth -= 1;
            }
          }
        }
        i = cmdEnd;
        continue;
      }
      i += 1;
    }

    if (checkBracesAndExplSyntax && (depth !== 0 || explSyntaxDepth !== 0)) {
      return true;
    }
    return false;
  }

  function stripKnownDifftexrCsnameDefs(cleanText) {
    return cleanText
      .replace(
        /\\def\\DIF@linkcolor@set#1\{\\hypersetup\{allcolors=#1\}\\ifcsname\s+color_if_exist:nT\\endcsname\s*\\csname\s+color_if_exist:nT\\endcsname\{hyp\/color\/cite\}\{\\hypersetup\{citecolor=#1\}\}\\fi\}/g,
        '',
      )
      .replace(
        /\\def\\DIF@linkcolor@flag#1\{\\@ifundefined\{#1\}\{\}\{\\csname\s+#1\\endcsname\\@tempswatrue\\fi\}\}/g,
        '',
      )
      .replace(
        /\\def\\DIF@linkcolor@bool#1\{\\@ifundefined\{#1\}\{\}\{\\ifnum\\csname\s+#1\\endcsname=1\s*\\@tempswatrue\\fi\}\}/g,
        '',
      )
      .replace(
        /\\def\\DIF@linkcolor@generic#1\{\\@tempswafalse\s*\\@for\\DIF@type:=url,link,file,menu,run\\do\{\s*\\DIF@linkcolor@bool\{l_hyp_annot_color\\DIF@type\s*_bool\}\s*\\DIF@linkcolor@bool\{l_hyp_annot_ocgcolor\\DIF@type\s*_bool\}\}\s*\\if@tempswa\\DIF@linkcolor@set\{#1\}\\fi\}/g,
        '',
      )
      .replace(
        /\\AtBeginDocument\{\\ifdefined\\hypersetup\s*\\@ifundefined\{l_hyp_annot_colorlink_bool\}\{\\@tempswafalse\s*\\DIF@linkcolor@flag\{ifHy@colorlinks\}\\DIF@linkcolor@flag\{ifHy@ocgcolorlinks\}\s*\\if@tempswa\\let\\DIF@linkcolor\\DIF@linkcolor@set\\fi\}\{\s*\\let\\DIF@linkcolor\\DIF@linkcolor@generic\}\\fi\}/g,
        '',
      );
  }

  function hasUnsafePreambleConstruct(preambleText) {
    if (!preambleText || preambleText.length > MAX_PREAMBLE_BYTES) {
      return true;
    }
    if (utf8Encoder && utf8Encoder.encode(preambleText).byteLength > MAX_PREAMBLE_BYTES) {
      return true;
    }

    const clean = stripTexLineComments(preambleText);
    if (!/\\document(?:class|style)\b/.test(clean)) {
      return true;
    }

    for (const re of UNSAFE_SHARED_PATTERNS) {
      if (re.test(clean)) return true;
    }
    for (const re of UNSAFE_PREAMBLE_EXTRA_PATTERNS) {
      if (re.test(clean)) return true;
    }
    const cleanForComputed = stripKnownDifftexrCsnameDefs(clean);
    for (const re of UNSAFE_COMPUTED_PATTERNS) {
      if (re.test(cleanForComputed)) return true;
    }

    return hasForbiddenDepth0Construct(clean, true, false);
  }

  function isUnsafeLoadedDependencyContent(text, relPath = '') {
    if (typeof text !== 'string') return false;
    const clean = stripTexLineComments(text);
    for (const re of UNSAFE_SHARED_PATTERNS) {
      if (re.test(clean)) return true;
    }
    for (const re of UNSAFE_COMPUTED_PATTERNS) {
      if (re.test(clean)) return true;
    }
    const initialAtLetter = /\.(?:sty|cls|clo|def)$/i.test(String(relPath || ''));
    return hasForbiddenDepth0Construct(clean, false, initialAtLetter);
  }

  function dirnameOf(normPath) {
    const idx = normPath.lastIndexOf('/');
    return idx === -1 ? '' : normPath.slice(0, idx);
  }

  function extractPrecompiledPreamblePlan(texSource, mainTexPath = 'diff.tex', driver = 'pdftex_bibtex8') {
    if (driver !== 'pdftex_bibtex8' || typeof texSource !== 'string' || !texSource) {
      return null;
    }

    const normMain = normalizeLookupRelPath(mainTexPath) || 'diff.tex';
    const mainDir = dirnameOf(normMain);
    const baseName = normMain.slice(normMain.lastIndexOf('/') + 1);
    const jobStem = baseName.replace(/\.(?:tex|ltx)$/i, '');
    if (!SAFE_JOB_STEM_RE.test(jobStem)) {
      return null;
    }

    const beginOffset = findDocumentBeginOffset(texSource, MAX_PREAMBLE_BYTES);
    if (beginOffset <= 0) {
      return null;
    }

    const preambleText = texSource.slice(0, beginOffset);
    if (hasUnsafePreambleConstruct(preambleText)) {
      return null;
    }

    const prefixNewlines = (preambleText.match(/\r\n|\r|\n/g) || []).length;
    const paddedBody = '%\n'.repeat(prefixNewlines) + texSource.slice(beginOffset);
    const preamblePayload = [
      'v2',
      driver,
      mainDir,
      jobStem,
      String(preambleText.length),
      preambleText,
    ].join('\0');

    return {
      preambleHash: fnv1a64Hex(preamblePayload),
      preambleText,
      paddedBody,
      jobStem,
      prefixNewlines,
      normMain,
    };
  }

  function resolveAbsPath(baseDir, rawPath) {
    if (!rawPath) return null;
    const clean = String(rawPath).replace(/\r$/, '').replace(/\\/g, '/');
    if (!clean) return null;
    const combined = clean.startsWith('/') ? clean : `${baseDir || '/'}/${clean}`;
    const stack = [];
    for (const seg of combined.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (stack.length > 0) stack.pop();
        continue;
      }
      stack.push(seg);
    }
    return '/' + stack.join('/');
  }

  function parseFlsRecorder(flsText, projectDir, sourceDir, buildSubDir, preFile, jobStem) {
    if (!flsText || typeof flsText !== 'string') {
      return { ok: false, reason: 'missing_fls', projectInputs: [] };
    }

    const normProjectDir = resolveAbsPath('/', projectDir) || '/';
    const normSourceDir = resolveAbsPath('/', sourceDir) || normProjectDir;
    const normBuildSubDir = resolveAbsPath('/', buildSubDir) || '/tmp/difftexr_fmt_build';
    const normPreFile = resolveAbsPath('/', preFile) || '';
    const projectPrefix = normProjectDir === '/' ? '/' : `${normProjectDir}/`;
    const buildPrefix = normBuildSubDir === '/' ? '/' : `${normBuildSubDir}/`;

    const allowedOutputs = new Set([
      `${normBuildSubDir}/${jobStem}.fmt`,
      `${normBuildSubDir}/${jobStem}.log`,
      `${normBuildSubDir}/${jobStem}.fls`,
    ]);

    let pwd = normSourceDir;
    let sawPreFile = false;
    let firstError = null;
    const projectInputs = new Set();

    for (const rawLine of flsText.split(/\r\n|\r|\n/)) {
      const line = rawLine.replace(/\r$/, '');
      if (!line) continue;

      if (line.startsWith('PWD ')) {
        const resolved = resolveAbsPath('/', line.slice(4));
        if (resolved) pwd = resolved;
        continue;
      }

      if (line.startsWith('OUTPUT ')) {
        const abs = resolveAbsPath(pwd, line.slice(7));
        if (!abs || !allowedOutputs.has(abs)) {
          if (!firstError) {
            firstError = {
              reason: 'unexpected_output',
              path: abs || line.slice(7),
            };
          }
        }
        continue;
      }

      if (line.startsWith('INPUT ')) {
        const abs = resolveAbsPath(pwd, line.slice(6));
        if (!abs) continue;
        if (abs === normPreFile) {
          sawPreFile = true;
          continue;
        }
        if (abs.startsWith(buildPrefix)) {
          continue;
        }
        if (abs.startsWith('/texlive/') || abs.startsWith('/texmf/')) {
          continue;
        }
        if (abs.startsWith(projectPrefix)) {
          const rel = normalizeLookupRelPath(abs.slice(projectPrefix.length));
          if (rel) {
            projectInputs.add(rel);
          }
          continue;
        }
        if (!firstError) {
          firstError = {
            reason: 'external_input',
            path: abs,
          };
        }
      }
    }

    const sortedInputs = Array.from(projectInputs).sort();
    if (firstError) {
      return {
        ok: false,
        reason: firstError.reason,
        path: firstError.path,
        projectInputs: sortedInputs,
      };
    }

    if (!sawPreFile) {
      return {
        ok: false,
        reason: 'missing_pre_input',
        projectInputs: sortedInputs,
      };
    }

    return {
      ok: true,
      projectInputs: sortedInputs,
    };
  }

  function scanLogFileStack(line, stack, preFileAbs, texPath) {
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === '(') {
        const rest = line.slice(i + 1);
        let token = '';
        let consumed = 1;
        if (rest.startsWith('"')) {
          const endQuote = rest.indexOf('"', 1);
          if (endQuote > 1) {
            token = rest.slice(1, endQuote);
            consumed = endQuote + 2;
          }
        } else {
          const m = /^([^\s()]+)/.exec(rest);
          if (m) {
            token = m[1];
            consumed = 1 + token.length;
          }
        }

        const isPreFile =
          token === preFileAbs || (preFileAbs && token.endsWith('/' + preFileAbs.replace(/^\/+/, '')));
        const looksLikeFile =
          isPreFile ||
          token.startsWith('/work/') ||
          token.startsWith('/home/') ||
          token.startsWith('/texlive/') ||
          token.startsWith('/texmf/') ||
          token.startsWith('./') ||
          token.startsWith('../') ||
          LOG_FILE_EXT_RE.test(token);

        if (looksLikeFile) {
          stack.push({
            isFile: true,
            label: isPreFile ? `./${texPath}` : token,
          });
          i += consumed;
          continue;
        }
        stack.push({ isFile: false, label: null });
        i += 1;
        continue;
      }
      if (ch === ')') {
        if (stack.length > 0) stack.pop();
        i += 1;
        continue;
      }
      i += 1;
    }
  }

  function currentStackLabel(stack) {
    for (let idx = stack.length - 1; idx >= 0; idx--) {
      if (stack[idx].isFile && stack[idx].label) {
        return stack[idx].label;
      }
    }
    return null;
  }

  function extractPreambleWarningLog(builtLog, preFileAbs, texPath) {
    if (!builtLog || typeof builtLog !== 'string') return '';
    const dumpIdx = builtLog.indexOf('\nBeginning to dump on file ');
    const relevant = dumpIdx === -1 ? builtLog : builtLog.slice(0, dumpIdx);
    const lines = relevant.split(/\r\n|\r|\n/);
    const stack = [];
    const chunks = [];
    const seen = new Set();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const warnMatch = /^(LaTeX(?:\s+Font)?|Package\s+\S+|Class\s+\S+)\s+Warning:\s*(.+)$/.exec(
        line,
      );
      if (warnMatch) {
        const label = currentStackLabel(stack) || `./${texPath}`;
        const warnLines = [line];
        for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
          const next = lines[j];
          if (/^\([a-zA-Z0-9_-]+\)\s+/.test(next) || /^\s{4,}\S/.test(next)) {
            warnLines.push(next);
            i = j;
          } else {
            break;
          }
        }
        const body = warnLines.join('\n');
        const dedupKey = `${label}\0${body}`;
        if (!seen.has(dedupKey)) {
          seen.add(dedupKey);
          chunks.push(`(${label}\n${body}\n)`);
        }
        continue;
      }
      if (line.includes('(') || line.includes(')')) {
        scanLogFileStack(line, stack, preFileAbs, texPath);
      }
    }

    return chunks.join('\n');
  }

  function unlinkSafe(FS, fullPath) {
    try {
      if (FS.analyzePath(fullPath).exists) {
        FS.unlink(fullPath);
      }
    } catch {
      // ignore missing/unlinked paths
    }
  }

  function removeRecursive(FS, PATH, targetPath) {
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

  function getPristineMemHeader(pipeline, Module) {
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

  function resetWasmHeapFast(Module, memHeader) {
    if (!Module || !Module.HEAPU8 || !memHeader) return;
    const heapLen = Module.HEAPU8.byteLength;
    const headerLen = memHeader.byteLength;
    if (heapLen > headerLen) {
      Module.HEAPU8.fill(0, headerLen);
    }
    Module.HEAPU8.set(heapLen >= headerLen ? memHeader : memHeader.subarray(0, heapLen));
  }

  function callAppletSafe(pipeline, Module, memHeader, cmd, doPrint) {
    let trap = false;
    try {
      return Module.callMainWithRedirects([...cmd], doPrint);
    } catch (err) {
      const recoverable = Boolean(err && typeof err === 'object' && err.name === 'ExitStatus');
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

  function getModuleFmtState(Module) {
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

  function evictFmtKey(FS, fmtState, key) {
    const entry = fmtState.cache.get(key);
    if (!entry) return;
    fmtState.cache.delete(key);
    fmtState.totalBytes = Math.max(0, fmtState.totalBytes - entry.size);
    unlinkSafe(FS, entry.fmtPath);
  }

  function evictFmtForCapacity(FS, fmtState, incomingBytes) {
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

  function canAcceleratePipeline(pipeline, args) {
    if (!pipeline || !Array.isArray(args) || args.length < 8) return false;
    const files = args[0];
    const mainTexPath = args[1];
    const driver = args[7];
    if (!Array.isArray(files) || typeof mainTexPath !== 'string' || !mainTexPath) return false;
    if (driver !== 'pdftex_bibtex8' && driver !== 'xetex_bibtex8_dvipdfmx') return false;
    return (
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
      pipeline.data_package_resolver
    );
  }

  function buildProjectFileLookup(files) {
    const fileMap = new Map();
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

  function computeProjectPathSetHash(sortedFiles, normMainTexPath) {
    const paths = [];
    for (const file of sortedFiles) {
      if (!file || typeof file.path !== 'string' || file.contents == null) continue;
      const norm = normalizeLookupRelPath(file.path);
      if (!norm || norm === normMainTexPath) continue;
      paths.push(norm);
    }
    paths.sort();
    return fnv1a64Hex(paths.join('\0'));
  }

  function stageProjectFiles(
    pipeline,
    FS,
    PATH,
    sortedFiles,
    sourceDir,
    mainTexPath,
    mainContentOverride,
  ) {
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
    FS.mount(FS.filesystems.MEMFS, {}, pipeline.project_dir);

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

  function runFastCmd(pipeline, Module, FS, memHeader, cmd, errorMessages, verbose, paths, logs) {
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

  function collectInitialConvAuxMap(files) {
    const map = new Map();
    for (const file of files) {
      if (!file || typeof file.path !== 'string' || file.contents == null) continue;
      const norm = normalizeAuxRelPath(file.path);
      if (!norm || !CONV_AUX_RE.test(norm)) continue;
      map.set(norm, contentToBytes(file.contents));
    }
    return map;
  }

  function snapshotConvergenceAux(FS, PATH, root, sourceDir, cleanDir, rec, stem) {
    const map = new Map();
    let complete = true;

    const tryAdd = (fullPath, relRaw) => {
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
        const stat = typeof FS.lstat === 'function' ? FS.lstat(fullPath) : FS.stat(fullPath);
        if (!stat) {
          complete = false;
          return;
        }
        if (typeof FS.isLink === 'function' && FS.isLink(stat.mode)) {
          complete = false;
          return;
        }
        if (FS.isDir(stat.mode)) return;
        if (typeof FS.isFile === 'function' && !FS.isFile(stat.mode)) {
          complete = false;
          return;
        }
        const raw = FS.readFile(fullPath, { encoding: 'binary' });
        if (!raw || typeof raw.byteLength !== 'number') {
          complete = false;
          return;
        }
        const u8 = ArrayBuffer.isView(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : null;
        if (!u8) {
          complete = false;
          return;
        }
        map.set(norm, new Uint8Array(u8));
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

        function walkAux(dir, depth) {
          if (depth > MAX_DEPTH || visits >= DEFAULT_MAX_VISITS) {
            complete = false;
            return;
          }
          let entries;
          try {
            entries = FS.readdir(dir);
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
            let stat;
            try {
              stat = typeof FS.lstat === 'function' ? FS.lstat(full) : FS.stat(full);
            } catch {
              complete = false;
              continue;
            }
            if (!stat) {
              complete = false;
              continue;
            }
            if (typeof FS.isLink === 'function' && FS.isLink(stat.mode)) {
              complete = false;
              continue;
            }
            if (FS.isDir(stat.mode)) {
              walkAux(full, depth + 1);
              continue;
            }
            if (typeof FS.isFile === 'function' && !FS.isFile(stat.mode)) {
              continue;
            }
            if (!CONV_AUX_RE.test(name)) continue;
            const rel = full.startsWith(rootPrefix) ? full.slice(rootPrefix.length) : full;
            tryAdd(full, rel);
          }
        }

        walkAux(root, 0);
      } else {
        complete = false;
      }
    }

    return { map, complete };
  }

  function auxSnapshotsEqual(a, b) {
    if (a.size !== b.size) return false;
    for (const [key, bytesA] of a) {
      const bytesB = b.get(key);
      if (!bytesB || !bytesEqual(bytesA, bytesB)) {
        return false;
      }
    }
    return true;
  }

  function needsRerunFromLog(pipeline, logText) {
    if (!logText) return false;
    if (pipeline.rerun_patterns.some((p) => p !== 'rerunfilecheck' && logText.includes(p))) {
      return true;
    }
    return EXTRA_RERUN_PATTERNS.some((re) => re.test(logText));
  }

  function isLikelyFormatError(logs, texPath, mainTexPath, missingPdf = false) {
    const texLogs = logs.filter(
      (entry) =>
        !entry.cmd.startsWith('bibtex') &&
        !entry.cmd.startsWith('biber') &&
        !entry.cmd.startsWith('makeindex') &&
        !entry.cmd.startsWith('xdvipdfmx'),
    );
    if (texLogs.length === 0) return true;

    for (const entry of texLogs) {
      const combined = `${entry.stdout || ''}\n${entry.log || ''}\n${entry.stderr || ''}`;
      if (FORMAT_ERROR_RE.test(combined)) {
        return true;
      }
    }

    const lastTex = texLogs[texLogs.length - 1];
    if (lastTex.exit_code !== 0 || missingPdf) {
      if (!lastTex.log || !lastTex.log.trim()) {
        return true;
      }
      const hasFileOpen = lastTex.log.includes('(');
      const mentionsMain =
        (lastTex.stdout && (lastTex.stdout.includes(texPath) || lastTex.stdout.includes(mainTexPath))) ||
        lastTex.log.includes(texPath);
      if (!hasFileOpen && !mentionsMain) {
        return true;
      }
    }

    return false;
  }

  function validateCachedEntryDependencies(entry, fileMap) {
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

  function collectBlacklistDepFingerprints(projectInputs, fileMap) {
    if (!Array.isArray(projectInputs) || projectInputs.length === 0) return null;
    const deps = [];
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

  function buildPrecompiledFmt(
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
    mainTexPath,
    texPath,
  ) {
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

    let blacklistDepFingerprints = null;
    const recordBuildFailure = () => {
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

      const recordedInputs = [];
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
      if (typeof FS.rename === 'function') {
        try {
          FS.rename(builtFmtPath, targetFmtPath);
        } catch {
          const bytes = FS.readFile(builtFmtPath, { encoding: 'binary' });
          FS.writeFile(targetFmtPath, bytes);
          unlinkSafe(FS, builtFmtPath);
        }
      } else {
        const bytes = FS.readFile(builtFmtPath, { encoding: 'binary' });
        FS.writeFile(targetFmtPath, bytes);
        unlinkSafe(FS, builtFmtPath);
      }

      const preambleWarningLog = extractPreambleWarningLog(builtLog, preFile, texPath);
      const entry = {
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
      const isRecoverable = Boolean(err && typeof err === 'object' && err.name === 'ExitStatus');
      if (isRecoverable) {
        return recordBuildFailure();
      }
      return { fmtPath: null, entry: null, modulePoisoned: true, error: err };
    } finally {
      removeRecursive(FS, PATH, buildSubDir);
    }
  }

  async function reloadFreshModule(pipeline, rec, data_packages_js, remote_endpoint) {
    pipeline.Module = pipeline.reload_module_if_needed(
      true,
      pipeline.env,
      pipeline.project_dir,
      data_packages_js,
    );
    const nextModule = await pipeline.Module;
    installMemfsRecorder(nextModule);
    rec.usedRecorder = Boolean(nextModule && hookedModules.has(nextModule));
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

  async function runAcceleratedCompile(pipeline, rec, args, controlPlan, origCompile) {
    let [
      files,
      main_tex_path,
      bibtex,
      biber = null,
      makeindex = null,
      rerun = null,
      verbose,
      driver,
      data_packages_js = [],
      remote_endpoint = '',
      shell_escape = false,
    ] = args;

    if (!pipeline.supported_drivers.includes(driver)) {
      throw new Error(
        `Driver [${driver}] is not supported, only [${pipeline.supported_drivers}] are supported`,
      );
    }
    pipeline.print(`New compilation started: [${main_tex_path}]`);

    if (bibtex === null) {
      bibtex = pipeline.bibtex_resolver.resolve(files);
    }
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

    const resolverCatalog =
      pipeline.data_package_resolver &&
      Array.isArray(pipeline.data_package_resolver.data_packages_js)
        ? pipeline.data_package_resolver.data_packages_js
        : [];
    if (
      (Array.isArray(data_packages_js) && data_packages_js.length > 0) ||
      resolverCatalog.length > 0
    ) {
      const resolved = await pipeline.data_package_resolver.resolve(
        files,
        main_tex_path,
        data_packages_js,
      );
      const filterMap = (f, returnTexPackage = true) =>
        Object.entries(resolved)
          .filter(([, v]) => f(v))
          .map(([texPackage, v]) => (returnTexPackage ? texPackage : v.source));
      data_packages_js = Array.from(
        new Set(filterMap((v) => v.used && v.source != 'local' && v.source != null, false)),
      ).sort();
      if (filterMap((v) => v.source == null).length > 0) {
        data_packages_js = resolverCatalog;
      }
    } else {
      data_packages_js = [];
    }

    pipeline.Module = pipeline.reload_module_if_needed(
      pipeline.Module == null,
      pipeline.env,
      pipeline.project_dir,
      data_packages_js,
    );
    let Module = await pipeline.Module;
    installMemfsRecorder(Module);
    rec.usedRecorder = Boolean(Module && hookedModules.has(Module));

    if (remote_endpoint) {
      Module.ENV.TEXLIVE_REMOTE_ENDPOINT = remote_endpoint;
    }

    let { FS, PATH } = Module;
    const hadHeader = pristineMemHeaders.has(Module);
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

    let activeFmtPath = null;
    let activeFmtEntry = null;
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
          controlPlan.allowBuildFmt || bibtex || fmtState.seen.has(cacheKey),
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
    const verboseArgsFor = (key) =>
      (pipeline.verbose_args[verbose] || pipeline.verbose_args[silentVerboseKey] || {})[key] || [];
    const shellEscapeArgs = shell_escape ? ['--shell-escape'] : ['--no-shell-escape'];
    const paths = {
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

    const runCompileAttempt = async (useFmtPath) => {
      rec.entries.clear();
      rec.seen = new WeakSet();
      rec.refByNode = new WeakMap();
      rec.overflow = false;
      rec.active = true;

      stageProjectFiles(
        pipeline,
        FS,
        PATH,
        sortedFiles,
        sourceDir,
        main_tex_path,
        useFmtPath ? plan.paddedBody : null,
      );

      const auxBefore1 = rerunEnabled
        ? { map: collectInitialConvAuxMap(files), complete: true }
        : { map: new Map(), complete: true };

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

      const logs = [];
      let exitCode = 0;
      let lastLog = '';
      let bibActive = bibtex;
      let bibtexRan = false;

      const pass1 = runFastCmd(
        pipeline,
        Module,
        FS,
        memHeader,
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
          : { map: new Map(), complete: true };

      if (exitCode == 0 && bibActive) {
        if (bib_backend == 'biber' && pipeline.biber != null) {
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
            memHeader,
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
        makeindexEnabled &&
        exitCode == 0 &&
        FS.analyzePath(idxPath).exists &&
        pipeline.read_all_text(FS, idxPath).trim() != '';
      if (makeindexActive) {
        ({ exit_code: exitCode } = runFastCmd(
          pipeline,
          Module,
          FS,
          memHeader,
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
          const errMsgs = isLastPass
            ? pipeline.error_messages_all
            : pipeline.error_messages_fatal;
          const stepRes = runFastCmd(
            pipeline,
            Module,
            FS,
            memHeader,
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
        let lastTexEntry = null;
        for (let i = logs.length - 1; i >= 0; i--) {
          const e = logs[i];
          if (
            !e.cmd.startsWith('bibtex') &&
            !e.cmd.startsWith('biber') &&
            !e.cmd.startsWith('makeindex') &&
            !e.cmd.startsWith('xdvipdfmx')
          ) {
            lastTexEntry = e;
            break;
          }
        }
        if (lastTexEntry && lastTexEntry._raw_exit_code !== 0) {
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
          memHeader,
          dviCmd,
          pipeline.error_messages_all,
          verbose,
          paths,
          logs,
        ));
      }

      return { exitCode, logs, usedFmt: Boolean(useFmtPath) };
    };

    let attempt;
    let attemptTrapped = false;
    try {
      attempt = await runCompileAttempt(activeFmtPath);
    } catch (err) {
      if (!activeFmtPath) {
        throw err;
      }
      attemptTrapped = true;
      const isRecoverable = Boolean(err && typeof err === 'object' && err.name === 'ExitStatus');
      if (!isRecoverable) {
        const fresh = await reloadFreshModule(pipeline, rec, data_packages_js, remote_endpoint);
        if (!fresh) {
          return await origCompile(...args);
        }
        ({ Module, FS, PATH, memHeader, fmtState } = fresh);
      }
      attempt = { exitCode: 1, logs: [], usedFmt: true };
    }

    const missingPdf =
      !attemptTrapped &&
      attempt.exitCode === 0 &&
      driver === 'pdftex_bibtex8' &&
      (!FS.analyzePath(pdfPath).exists || pipeline.read_all_bytes(FS, pdfPath).byteLength === 0);

    if (activeFmtPath && cacheKey && (attemptTrapped || attempt.exitCode !== 0 || missingPdf)) {
      const fallback = await runCompileAttempt(null);
      const fallbackMissingPdf =
        fallback.exitCode === 0 &&
        driver === 'pdftex_bibtex8' &&
        (!FS.analyzePath(pdfPath).exists || pipeline.read_all_bytes(FS, pdfPath).byteLength === 0);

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
    const isTexLog = (entry) =>
      !entry.cmd.startsWith('bibtex') &&
      !entry.cmd.startsWith('biber') &&
      !entry.cmd.startsWith('makeindex') &&
      !entry.cmd.startsWith('xdvipdfmx');
    const lastTexIdx = logs.reduce((acc, entry, i) => (isTexLog(entry) ? i : acc), -1);
    for (let i = 0; i < logs.length; i++) {
      delete logs[i]._raw_exit_code;
      if (isTexLog(logs[i]) && i !== lastTexIdx) {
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
    const logcat = logs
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

    pipeline.Module = pipeline.preload == false ? null : pipeline.Module;

    return {
      pdf,
      synctex,
      log: logcat,
      exit_code: exitCode,
      logs,
    };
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
        const controlPlan = pendingCompilePlan;
        pendingCompilePlan = null;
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
          if (
            controlPlan &&
            controlPlan.accelerate === true &&
            canAcceleratePipeline(pipeline, args)
          ) {
            return await runAcceleratedCompile(pipeline, rec, args, controlPlan, origCompile);
          }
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

  self.__difftexrPreambleTools = {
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
    if (data && typeof data === 'object' && Object.prototype.hasOwnProperty.call(data, 'difftexr_compile_plan')) {
      pendingCompilePlan = data.difftexr_compile_plan || null;
      return;
    }

    if (data && data.difftexr_get_fmt_stats) {
      const req = data.difftexr_get_fmt_stats;
      const requestId = req && req.requestId !== undefined ? req.requestId : null;
      try {
        installPipelineHooks();
        const mod = self.pipeline && self.pipeline.Module ? await self.pipeline.Module : null;
        const st = mod ? moduleFmtStates.get(mod) : null;
        self.postMessage({
          requestId,
          difftexr_fmt_stats: st
            ? {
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
              }
            : null,
        });
      } catch (err) {
        self.postMessage({
          requestId,
          difftexr_fmt_stats: null,
          difftexr_fmt_error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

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
