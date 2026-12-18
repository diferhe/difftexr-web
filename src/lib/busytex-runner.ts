import { BusyTexRunner, ensureCacheVersion } from 'texlyre-busytex';

export const DEFAULT_BUSY_INIT_TIMEOUT_MS = 120_000;
const EM_CACHE_DB = 'EM_PRELOAD_CACHE';
const PACKAGES_STORE = 'PACKAGES';
const METADATA_STORE = 'METADATA';
const DOWNLOAD_PROGRESS_REGEX = /^(?:Preparing|Downloading data)\.\.\. \((\d+)\/(\d+)\)$/;

function resolveAppAssetBaseUrl(): URL {
  const base = (import.meta.env?.BASE_URL as string | undefined) || './';
  const href = typeof window !== 'undefined' ? window.location.href : 'http://localhost/';
  return new URL(base, href);
}

/**
 * Resolve the absolute URL for `<BASE_URL>/core/busytex` without a trailing slash,
 * so that Web Workers find assets under relative base paths (`base: './'`).
 */
export function resolveBusyTexBaseUrl(): string {
  return new URL('core/busytex', resolveAppAssetBaseUrl()).href.replace(/\/+$/, '');
}

/**
 * Resolve the absolute URL for the BusyTeX auxiliary-capture shell handler script.
 */
export function resolveAuxCaptureScriptUrl(): string {
  return new URL('busytex-aux-capture.js', resolveAppAssetBaseUrl()).href;
}

/**
 * Error thrown when TeX initialization or compilation is aborted due to cancellation
 * or a hard timeout.
 */
export class CompileAbortedError extends Error {
  readonly isCancellation: boolean;

  constructor(message: string, isCancellation: boolean) {
    super(message);
    this.name = 'CompileAbortedError';
    this.isCancellation = isCancellation;
  }
}

/**
 * Parse BusyTeX worker `print` status lines into asset download progress percentages.
 */
export function parseBusyTexDownloadProgress(
  message: string,
): { loaded: number; total: number; percent: number } | null {
  if (message === 'All downloads complete.') {
    return { loaded: 1, total: 1, percent: 100 };
  }
  const match = DOWNLOAD_PROGRESS_REGEX.exec(message);
  if (!match) return null;
  const loaded = Number(match[1]);
  const total = Number(match[2]);
  return {
    loaded,
    total,
    percent: total > 0 ? Math.round((loaded / total) * 100) : 0,
  };
}

type BusyTexRunnerInternals = {
  initialized: boolean;
  worker: Worker | null;
  getBiberAssetPaths: () => { biberJs: string; biberWasm: string; biberData: string };
  getEngineAssetNames: () => { jsFile: string; wasmFile: string };
};

/**
 * BusyTexRunner subclass whose worker initialization timer, retry loop, and shared
 * preload cache invalidation halt immediately when `terminate()` is called.
 */
export class CancellableBusyTexRunner extends BusyTexRunner {
  private disposed = false;
  private activeInitAbort: (() => void) | null = null;
  private readonly initTimeoutMs: number;

  constructor(config: ConstructorParameters<typeof BusyTexRunner>[0], initTimeoutMs?: number) {
    super(config);
    this.initTimeoutMs = initTimeoutMs ?? DEFAULT_BUSY_INIT_TIMEOUT_MS;
  }

  terminate(): void {
    this.disposed = true;
    const abortInit = this.activeInitAbort;
    this.activeInitAbort = null;
    if (abortInit) {
      abortInit();
    }
    super.terminate();
  }

  async initialize(useWorker = true): Promise<void> {
    if (this.disposed) {
      throw new CompileAbortedError('TeX initialization cancelled', true);
    }
    if (this.isInitialized()) {
      return;
    }
    if (!useWorker) {
      return super.initialize(false);
    }

    const config = this.getConfig();
    const internals = this as unknown as BusyTexRunnerInternals;

    // Match BusyTexRunner startup by running ensureCacheVersion() directly, bounded by initTimeoutMs and Cancel.
    await this.runWithInitGuard(
      Promise.resolve()
        .then(() => ensureCacheVersion())
        .catch(() => {
          // Restricted browser contexts (e.g. sandboxed iframes or blocked storage) can throw
          // SecurityError on localStorage/indexedDB access; treat cache version checks as nonfatal
          // while still enforcing initTimeoutMs and Cancel via runWithInitGuard.
        }),
      'Timeout waiting for BusyTeX cache initialization',
    );
    if (this.disposed) {
      throw new CompileAbortedError('TeX initialization cancelled', true);
    }

    const maxAttempts = config.initRetries + 1;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.disposed) {
        throw new CompileAbortedError('TeX initialization cancelled', true);
      }

      try {
        await this.initializeWorkerCancellable(config, internals);
        if (this.disposed) {
          super.terminate();
          throw new CompileAbortedError('TeX initialization cancelled', true);
        }
        internals.initialized = true;
        return;
      } catch (error) {
        if (this.disposed || error instanceof CompileAbortedError) {
          super.terminate();
          throw new CompileAbortedError('TeX initialization cancelled', true);
        }
        lastError = error;
        super.terminate();
        if (attempt === maxAttempts) {
          break;
        }
      }

      for (const packageUrl of config.preloadDataPackages) {
        if (this.disposed) {
          throw new CompileAbortedError('TeX initialization cancelled', true);
        }
        try {
          await this.deletePackageCacheCancellable(packageUrl);
        } catch (cacheErr) {
          if (this.disposed || cacheErr instanceof CompileAbortedError) {
            throw new CompileAbortedError('TeX initialization cancelled', true);
          }
          // Ignore non-cancellation cache cleanup errors during retry preparation
        }
      }

      if (this.disposed) {
        throw new CompileAbortedError('TeX initialization cancelled', true);
      }
      await this.cancellableDelay(config.initRetryDelayMs * attempt);
    }

    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`Failed to initialize BusyTeX: ${detail}`);
  }

  private runWithInitGuard<T>(task: Promise<T>, timeoutMessage: string): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new CompileAbortedError('TeX initialization cancelled', true));
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.activeInitAbort === abortGuard) {
          this.activeInitAbort = null;
        }
      };

      const abortGuard = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new CompileAbortedError('TeX initialization cancelled', true));
      };

      this.activeInitAbort = abortGuard;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(timeoutMessage));
      }, this.initTimeoutMs);

      task.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (this.disposed) {
            reject(new CompileAbortedError('TeX initialization cancelled', true));
          } else {
            resolve(value);
          }
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (this.disposed) {
            reject(new CompileAbortedError('TeX initialization cancelled', true));
          } else {
            reject(err);
          }
        },
      );
    });
  }

  private async deletePackageCacheCancellable(packageJsUrl: string): Promise<void> {
    if (this.disposed) {
      throw new CompileAbortedError('TeX initialization cancelled', true);
    }
    const db = await this.openEmCacheCancellable();
    if (!db) return;

    try {
      if (this.disposed) {
        throw new CompileAbortedError('TeX initialization cancelled', true);
      }
      const fileName = packageJsUrl.split('/').pop() || '';
      const dataFile = fileName.replace(/\.js$/, '.data');
      const metadataKey = await this.findMetadataKeyCancellable(db, dataFile);
      if (this.disposed) {
        throw new CompileAbortedError('TeX initialization cancelled', true);
      }
      if (!metadataKey) return;

      const stores = [METADATA_STORE];
      if (db.objectStoreNames.contains(PACKAGES_STORE)) {
        stores.push(PACKAGES_STORE);
      }
      await this.deleteMetadataAndPackagesCancellable(db, stores, metadataKey);
    } finally {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }

  private openEmCacheCancellable(): Promise<IDBDatabase | null> {
    if (this.disposed) {
      return Promise.reject(new CompileAbortedError('TeX initialization cancelled', true));
    }
    let idb: IDBFactory | null = null;
    try {
      idb = typeof indexedDB === 'undefined' ? null : indexedDB;
    } catch {
      return Promise.resolve(null);
    }
    if (!idb) {
      return Promise.resolve(null);
    }

    let request: IDBOpenDBRequest;
    try {
      request = idb.open(EM_CACHE_DB);
    } catch {
      return Promise.resolve(null);
    }

    return new Promise<IDBDatabase | null>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.activeInitAbort === abortOpen) {
          this.activeInitAbort = null;
        }
      };

      const abortOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new CompileAbortedError('TeX initialization cancelled', true));
      };

      this.activeInitAbort = abortOpen;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(null);
      }, this.initTimeoutMs);

      request.onsuccess = () => {
        const db = request.result;
        if (settled || this.disposed) {
          try {
            db?.close?.();
          } catch {
            // ignore
          }
          if (!settled) {
            settled = true;
            cleanup();
            reject(new CompileAbortedError('TeX initialization cancelled', true));
          }
          return;
        }
        settled = true;
        cleanup();
        resolve(db);
      };

      request.onerror = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.disposed) {
          reject(new CompileAbortedError('TeX initialization cancelled', true));
        } else {
          resolve(null);
        }
      };

      request.onblocked = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.disposed) {
          reject(new CompileAbortedError('TeX initialization cancelled', true));
        } else {
          resolve(null);
        }
      };

      request.onupgradeneeded = () => {
        try {
          request.transaction?.abort();
        } catch {
          // ignore
        }
        if (settled) return;
        settled = true;
        cleanup();
        if (this.disposed) {
          reject(new CompileAbortedError('TeX initialization cancelled', true));
        } else {
          resolve(null);
        }
      };
    });
  }

  private findMetadataKeyCancellable(
    db: IDBDatabase,
    dataFile: string,
  ): Promise<IDBValidKey | null> {
    if (this.disposed) {
      return Promise.reject(new CompileAbortedError('TeX initialization cancelled', true));
    }
    if (!db.objectStoreNames.contains(METADATA_STORE)) {
      return Promise.resolve(null);
    }

    return new Promise<IDBValidKey | null>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const tx = db.transaction(METADATA_STORE, 'readonly');
      const req = tx.objectStore(METADATA_STORE).getAllKeys();

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.activeInitAbort === abortLookup) {
          this.activeInitAbort = null;
        }
      };

      const abortLookup = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          tx.abort?.();
        } catch {
          // ignore
        }
        reject(new CompileAbortedError('TeX initialization cancelled', true));
      };

      this.activeInitAbort = abortLookup;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          tx.abort?.();
        } catch {
          // ignore
        }
        resolve(null);
      }, this.initTimeoutMs);

      req.onsuccess = () => {
        if (settled || this.disposed) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(new CompileAbortedError('TeX initialization cancelled', true));
          }
          return;
        }
        settled = true;
        cleanup();
        const keys = Array.isArray(req.result) ? req.result : [];
        const match = keys.find((k) => String(k).endsWith(`/${dataFile}`));
        resolve(match ?? null);
      };

      const finishNull = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.disposed) {
          reject(new CompileAbortedError('TeX initialization cancelled', true));
        } else {
          resolve(null);
        }
      };

      req.onerror = finishNull;
      tx.onerror = finishNull;
      tx.onabort = finishNull;
    });
  }

  private deleteMetadataAndPackagesCancellable(
    db: IDBDatabase,
    stores: string[],
    metadataKey: IDBValidKey,
  ): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new CompileAbortedError('TeX initialization cancelled', true));
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const tx = db.transaction(stores, 'readwrite');

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.activeInitAbort === abortDelete) {
          this.activeInitAbort = null;
        }
      };

      const abortDelete = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          tx.abort?.();
        } catch {
          // ignore
        }
        reject(new CompileAbortedError('TeX initialization cancelled', true));
      };

      this.activeInitAbort = abortDelete;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          tx.abort?.();
        } catch {
          // ignore
        }
        resolve();
      }, this.initTimeoutMs);

      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.disposed) {
          reject(new CompileAbortedError('TeX initialization cancelled', true));
        } else {
          resolve();
        }
      };

      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;

      tx.objectStore(METADATA_STORE).delete(metadataKey);
      if (stores.includes(PACKAGES_STORE)) {
        const pkgPrefix = String(metadataKey).replace(/^metadata\//, 'package/');
        const store = tx.objectStore(PACKAGES_STORE);
        const cursorReq = store.openKeyCursor();
        cursorReq.onsuccess = () => {
          if (settled || this.disposed) {
            try {
              tx.abort?.();
            } catch {
              // ignore
            }
            return;
          }
          const cursor = cursorReq.result;
          if (!cursor) return;
          const k = String(cursor.key);
          if (k.startsWith(pkgPrefix + '/')) {
            store.delete(cursor.key);
          }
          cursor.continue();
        };
      }
    });
  }

  private cancellableDelay(ms: number): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new CompileAbortedError('TeX initialization cancelled', true));
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const abortDelay = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.activeInitAbort === abortDelay) {
          this.activeInitAbort = null;
        }
        reject(new CompileAbortedError('TeX initialization cancelled', true));
      };

      this.activeInitAbort = abortDelay;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timer = null;
        if (this.activeInitAbort === abortDelay) {
          this.activeInitAbort = null;
        }
        if (this.disposed) {
          reject(new CompileAbortedError('TeX initialization cancelled', true));
        } else {
          resolve();
        }
      }, ms);
    });
  }

  private initializeWorkerCancellable(
    config: ReturnType<BusyTexRunner['getConfig']>,
    internals: BusyTexRunnerInternals,
  ): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new CompileAbortedError('TeX initialization cancelled', true));
    }

    return new Promise<void>((resolve, reject) => {
      const workerPath = `${config.busytexBasePath}/busytex_worker.js`;
      const worker = new Worker(workerPath);
      internals.worker = worker;

      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | null = null;

      const cleanupListenersAndTimer = () => {
        if (timeout !== null) {
          clearTimeout(timeout);
          timeout = null;
        }
        if (this.activeInitAbort === abortAttempt) {
          this.activeInitAbort = null;
        }
        if (worker.onmessage === onMessage) {
          worker.onmessage = null;
        }
        if (worker.onerror === onError) {
          worker.onerror = null;
        }
      };

      const abortAttempt = () => {
        if (settled) return;
        settled = true;
        cleanupListenersAndTimer();
        try {
          worker.terminate();
        } catch {
          // ignore
        }
        if (internals.worker === worker) {
          internals.worker = null;
        }
        reject(new CompileAbortedError('TeX initialization cancelled', true));
      };

      const settleSuccess = () => {
        if (settled) return;
        settled = true;
        cleanupListenersAndTimer();
        if (this.disposed) {
          try {
            worker.terminate();
          } catch {
            // ignore
          }
          if (internals.worker === worker) {
            internals.worker = null;
          }
          reject(new CompileAbortedError('TeX initialization cancelled', true));
          return;
        }
        resolve();
      };

      const settleError = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanupListenersAndTimer();
        reject(err);
      };

      const resetTimeout = () => {
        if (timeout !== null) {
          clearTimeout(timeout);
        }
        timeout = setTimeout(() => {
          settleError(new Error('Timeout waiting for BusyTeX worker to initialize'));
        }, this.initTimeoutMs);
      };

      const onMessage = ({ data }: MessageEvent<Record<string, unknown>>) => {
        if (settled) return;
        if (this.disposed) {
          abortAttempt();
          return;
        }
        if (data?.initialized) {
          settleSuccess();
        } else if (data?.exception !== undefined) {
          settleError(
            new Error(
              typeof data.exception === 'string' ? data.exception : String(data.exception),
            ),
          );
        } else if (typeof data?.print === 'string') {
          const progress = parseBusyTexDownloadProgress(data.print);
          if (progress) {
            config.onDownloadProgress(progress);
            resetTimeout();
          }
        }
      };

      const onError = (error: Event) => {
        if (typeof error?.preventDefault === 'function') {
          error.preventDefault();
        }
        if (this.disposed) {
          abortAttempt();
          return;
        }
        settleError(new Error('BusyTeX worker failed to initialize'));
      };

      this.activeInitAbort = abortAttempt;
      resetTimeout();
      worker.onmessage = onMessage;
      worker.onerror = onError;

      if (this.disposed) {
        abortAttempt();
        return;
      }

      const { jsFile, wasmFile } = internals.getEngineAssetNames();
      const { biberJs, biberWasm, biberData } = internals.getBiberAssetPaths();
      try {
        worker.postMessage({
          busytex_js: `${config.busytexBasePath}/${jsFile}`,
          busytex_wasm: `${config.busytexBasePath}/${wasmFile}`,
          biber_js: biberJs,
          biber_wasm: biberWasm,
          biber_data: biberData,
          preload_data_packages_js: config.preloadDataPackages,
          data_packages_js: config.catalogDataPackages,
          texmf_local: [],
          preload: true,
        });
      } catch (postErr) {
        settleError(postErr);
      }
    });
  }
}
