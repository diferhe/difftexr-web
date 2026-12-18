import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildBusytexHook } from '../build-busytex-hook.mjs';

export const encoder = new TextEncoder();

export function writeAscii(buf, offset, str, maxLen) {
  const bytes = encoder.encode(str);
  const len = Math.min(bytes.length, maxLen);
  buf.set(bytes.subarray(0, len), offset);
}

export function finalizeTarHeader(header, { signedChecksum = false } = {}) {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) {
    const b = header[i];
    sum += signedChecksum && b >= 128 ? b - 256 : b;
  }
  const oct = sum.toString(8).padStart(6, '0') + '\0 ';
  writeAscii(header, 148, oct, 8);
  return header;
}

export function makeTarHeader({
  name = '',
  sizeOctal,
  size = 0,
  typeFlag = '0',
  magic = 'ustar\0',
  version = '00',
  prefix = '',
  rawPrefixBytes = null,
  rawSizeBytes = null,
  signedChecksum = false,
  corruptChecksum = false,
}) {
  const header = new Uint8Array(512);
  writeAscii(header, 0, name, 100);
  writeAscii(header, 100, '0000644\0', 8);
  writeAscii(header, 108, '0000000\0', 8);
  writeAscii(header, 116, '0000000\0', 8);
  if (rawSizeBytes) {
    header.set(rawSizeBytes, 124);
  } else {
    const sizeStr = sizeOctal ?? size.toString(8).padStart(11, '0') + '\0';
    writeAscii(header, 124, sizeStr, 12);
  }
  writeAscii(header, 136, '00000000000\0', 12);
  header[156] = typeFlag.charCodeAt(0);
  writeAscii(header, 257, magic, 6);
  writeAscii(header, 263, version, 2);
  if (rawPrefixBytes) {
    header.set(rawPrefixBytes, 345);
  } else if (prefix) {
    writeAscii(header, 345, prefix, 155);
  }

  finalizeTarHeader(header, { signedChecksum });
  if (corruptChecksum) {
    header[150] = header[150] === 0x30 ? 0x31 : 0x30;
  }
  return header;
}

export function makePaxEntry(key, value) {
  const body = encoder.encode(` ${key}=${value}\n`);
  let len = body.length + 1;
  while (true) {
    const prefix = encoder.encode(String(len));
    const total = prefix.length + body.length;
    if (total === len) {
      const out = new Uint8Array(total);
      out.set(prefix, 0);
      out.set(body, prefix.length);
      return out;
    }
    len = total;
  }
}

export function concatBytes(chunks) {
  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

export function padBlock(bytes) {
  const rem = bytes.byteLength % 512;
  if (rem === 0) return bytes;
  const padded = new Uint8Array(bytes.byteLength + (512 - rem));
  padded.set(bytes, 0);
  return padded;
}

export function makeTar(blocks, { trailingZeros = 1024 } = {}) {
  const parts = [...blocks];
  if (trailingZeros > 0) {
    parts.push(new Uint8Array(trailingZeros));
  }
  return concatBytes(parts);
}

export function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

const testsDir = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(testsDir, '../..');
const hookOutPath = resolve(webDir, 'public/busytex-aux-capture.js');
const hookSrcDir = resolve(webDir, 'src/worker/busytex-hook');
const hookBuildScriptPath = resolve(webDir, 'scripts/build-busytex-hook.mjs');

function isHookBundleFresh() {
  if (!existsSync(hookOutPath)) return false;
  const outStat = statSync(hookOutPath);
  if (!outStat.isFile() || outStat.size === 0) return false;
  let newestSrcMs = statSync(hookBuildScriptPath).mtimeMs;
  if (existsSync(hookSrcDir)) {
    for (const entry of readdirSync(hookSrcDir)) {
      const mtime = statSync(join(hookSrcDir, entry)).mtimeMs;
      if (mtime > newestSrcMs) newestSrcMs = mtime;
    }
  }
  return outStat.mtimeMs >= newestSrcMs;
}

let hookBuildPromise = null;

/**
 * Ensures `web/public/busytex-aux-capture.js` exists and is up to date using `buildBusytexHook`,
 * serializing parallel test processes via an advisory temp lock directory.
 */
export async function ensureBusytexHookBuilt() {
  if (!hookBuildPromise) {
    hookBuildPromise = (async () => {
      if (isHookBundleFresh()) return hookOutPath;

      const lockDir = join(tmpdir(), 'difftexr-busytex-hook-build.lock');
      const deadline = Date.now() + 15_000;
      let acquired = false;
      while (!acquired) {
        try {
          mkdirSync(lockDir);
          acquired = true;
        } catch (err) {
          if (err && err.code !== 'EEXIST') throw err;
          if (Date.now() >= deadline) {
            rmSync(lockDir, { recursive: true, force: true });
            continue;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
      }
      try {
        if (!isHookBundleFresh()) {
          await buildBusytexHook();
        }
        if (!existsSync(hookOutPath) || statSync(hookOutPath).size === 0) {
          throw new Error(`BusyTeX hook bundle was not generated at ${hookOutPath}`);
        }
      } finally {
        rmSync(lockDir, { recursive: true, force: true });
      }
      return hookOutPath;
    })();
  }
  return hookBuildPromise;
}

/**
 * Creates a lightweight MEMFS + BusyTeX worker mock environment and executes `captureScriptSrc`
 * inside a fresh VM context for testing aux capture, renames, and unlinks.
 */
export function createMockMemfsAuxEnv(
  captureScriptSrc,
  {
    compileFn,
    includeUnlink = true,
    updateParentInRename = true,
    onReaddir,
    throwOnReaddir = false,
  } = {},
) {
  let readdirCalls = 0;
  const rootNode = { name: '/', parent: null, mode: 0o040755, mount: null, contents: {} };
  rootNode.parent = rootNode;
  const projMount = { mountpoint: '/proj', root: rootNode };
  rootNode.mount = projMount;

  const MEMFS = {
    createNode(parent, name, mode) {
      const node = {
        name,
        parent,
        mode,
        mount: projMount,
        contents: (mode & 0o170000) === 0o040000 ? {} : new Uint8Array(0),
      };
      if (parent && parent.contents) {
        parent.contents[name] = node;
      }
      return node;
    },
    node_ops: {
      rename(oldNode, newDir, newName) {
        if (
          oldNode.parent &&
          oldNode.parent.contents &&
          oldNode.parent.contents[oldNode.name] === oldNode
        ) {
          delete oldNode.parent.contents[oldNode.name];
        }
        newDir.contents[newName] = oldNode;
        oldNode.name = newName;
        if (updateParentInRename) {
          oldNode.parent = newDir;
        }
      },
      ...(includeUnlink
        ? {
            unlink(parent, name) {
              delete parent.contents[name];
            },
          }
        : {}),
    },
    ops_table: { dir: { node: null } },
  };
  MEMFS.ops_table.dir.node = {
    rename: MEMFS.node_ops.rename,
    ...(includeUnlink ? { unlink: MEMFS.node_ops.unlink } : {}),
  };

  const lookupRelNode = (full) => {
    const clean = full.replace(/^\/proj\/?/, '');
    if (!clean) return rootNode;
    let cur = rootNode;
    for (const seg of clean.split('/')) {
      if (!cur || !cur.contents || typeof cur.contents !== 'object') return null;
      cur = cur.contents[seg] ?? null;
    }
    return cur;
  };

  const posted = [];
  const fs = {
    filesystems: { MEMFS },
    analyzePath: (p) => {
      const obj = lookupRelNode(p);
      return { exists: Boolean(obj), object: obj };
    },
    readdir: (dir) => {
      readdirCalls += 1;
      if (throwOnReaddir) {
        throw new Error('FS.readdir must not be called when MEMFS recorder is active');
      }
      if (onReaddir) return onReaddir(dir, rootNode);
      const node = lookupRelNode(dir) ?? rootNode;
      return Object.keys(node.contents);
    },
    lstat: (p) => {
      const node = lookupRelNode(p);
      if (!node) throw new Error(`ENOENT: ${p}`);
      return {
        mode: node.mode,
        size: node.contents instanceof Uint8Array ? node.contents.byteLength : 0,
      };
    },
    isDir: (m) => (m & 0o170000) === 0o040000,
    isLink: () => false,
    isFile: (m) => (m & 0o170000) === 0o100000,
    readFile: (p) => {
      const node = lookupRelNode(p);
      if (!node || !(node.contents instanceof Uint8Array)) throw new Error(`ENOENT: ${p}`);
      return node.contents;
    },
  };

  const envApi = {
    rootNode,
    projMount,
    MEMFS,
    lookupRelNode,
    posted,
    get readdirCalls() {
      return readdirCalls;
    },
    fsRename(oldNode, newDir, newName) {
      MEMFS.node_ops.rename(oldNode, newDir, newName);
      oldNode.parent = newDir;
    },
    fsUnlink(parent, name) {
      delete parent.contents[name];
    },
  };

  const mockWorker = {
    pipeline: {
      project_dir: '/proj',
      Module: Promise.resolve({
        FS: fs,
        PATH: { join: (a, b) => (a.endsWith('/') ? `${a}${b}` : `${a}/${b}`) },
      }),
      compile: async () => compileFn(envApi),
    },
    onmessage: null,
    postMessage: (msg) => {
      posted.push(msg);
    },
  };
  mockWorker.self = mockWorker;
  runInNewContext(captureScriptSrc, mockWorker);

  return Object.defineProperties({ mockWorker }, Object.getOwnPropertyDescriptors(envApi));
}

/**
 * Creates a mock `{ runner, pdflatex, xelatex }` session object for `TexCompiler` tests.
 */
export function createMockTexSession({
  onMessage,
  onAuxRead,
  onLoadHook,
  compileFn,
  onInitialize,
  onTerminate,
} = {}) {
  let initialized = false;
  let terminated = false;
  const worker = {
    onmessage: null,
    postMessage: (msg) => {
      onMessage?.(msg, worker);
      if (msg && typeof msg === 'object' && msg.load_shell_handler_script && onLoadHook !== 'manual') {
        if (typeof onLoadHook === 'function') {
          onLoadHook(msg, worker);
        } else {
          queueMicrotask(() => {
            worker.onmessage?.({
              data: { shell_handler_script_loaded: msg.load_shell_handler_script },
            });
          });
        }
      } else if (msg && typeof msg === 'object' && msg.difftexr_read_aux_files && onAuxRead) {
        onAuxRead(msg.difftexr_read_aux_files, worker);
      }
    },
  };
  const runner = {
    worker,
    isInitialized: () => initialized && !terminated,
    initialize: async () => {
      if (onInitialize) {
        await onInitialize({
          markInitialized: () => {
            if (!terminated) initialized = true;
          },
          isTerminated: () => terminated,
        });
      } else if (!terminated) {
        initialized = true;
      }
    },
    terminate: () => {
      terminated = true;
      initialized = false;
      onTerminate?.();
    },
  };
  const tool = { compile: compileFn };
  return { runner, pdflatex: tool, xelatex: tool };
}
