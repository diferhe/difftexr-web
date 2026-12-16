import type { WorkerProjectInput, WorkerRequest, WorkerResponse } from './diff-worker';
import type { SyncTexIndex } from './synctex';
import type { DiffOptions, DiffResult, ProjectTree } from './types';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type WorkerPayload = DistributiveOmit<WorkerRequest, 'id'>;

interface QueuedDiffJob {
  kind: 'diff' | 'diffProject';
  timeoutMs: number;
  buildRequest: () => { payload: WorkerPayload; transferables: Transferable[] };
  resolve: (value: DiffResult & { diffMs: number }) => void;
  reject: (reason: Error) => void;
}

interface ActiveDiffJob {
  id: number;
  job: QueuedDiffJob;
  timer: ReturnType<typeof setTimeout>;
}

interface QueuedUtilJob {
  request: WorkerPayload;
  transferables: Transferable[];
  timeoutMs: number;
  resolve: (value: WorkerResponse) => void;
  reject: (reason: Error) => void;
  cleanup?: () => void;
}

interface ActiveUtilJob {
  id: number;
  job: QueuedUtilJob;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_WATCHDOG_MS = 15_000;
const UTIL_WATCHDOG_MS = 10_000;
const utf8Encoder = new TextEncoder();

function encodeProjectForWorker(project: ProjectTree): {
  payload: WorkerProjectInput;
  transferables: Transferable[];
} {
  const transferables: Transferable[] = [];
  const files = project.files.map((file) => {
    let bytes: Uint8Array;
    if (file.kind === 'text') {
      bytes = utf8Encoder.encode(file.text ?? '');
    } else {
      // Clone binary buffers only when sending them to the worker so that the UI's ProjectTree buffers are not detached.
      bytes = file.bytes ? new Uint8Array(file.bytes) : new Uint8Array();
    }
    transferables.push(bytes.buffer);
    return {
      path: file.path,
      bytes,
    };
  });

  return {
    payload: {
      mainFile: project.mainFile,
      files,
    },
    transferables,
  };
}

export class DiffClient {
  private diffWorker: Worker | null = null;
  private utilWorker: Worker | null = null;
  private syncTexWorker: Worker | null = null;
  private nextId = 1;
  private disposed = false;

  // Coalescing diff queue: at most 1 running diff + 1 replaceable pending diff.
  private activeDiff: ActiveDiffJob | null = null;
  private pendingDiff: QueuedDiffJob | null = null;

  // Separate sequential queue for rewriteLog/version, isolated from diff and SyncTeX lanes.
  private activeUtil: ActiveUtilJob | null = null;
  private utilQueue: QueuedUtilJob[] = [];

  // Dedicated cancellable single-slot worker lane for SyncTeX decoding, rewriting, and indexing.
  private activeSyncTex: {
    id: number;
    timer: ReturnType<typeof setTimeout>;
    resolve: (value: {
      sourceIndex: SyncTexIndex | null;
      diffIndex: SyncTexIndex | null;
      pageMediaBoxes: Array<[number, number, number, number] | null>;
      mediaBoxesIncomplete: boolean;
    }) => void;
    reject: (reason: Error) => void;
    cleanup?: () => void;
  } | null = null;

  private ensureDiffWorker(): Worker {
    if (this.disposed) {
      throw new Error('DiffClient has been disposed');
    }
    if (!this.diffWorker) {
      const worker = new Worker(new URL('./diff-worker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        const active = this.activeDiff;
        if (!active || msg.id !== active.id) return;

        this.activeDiff = null;
        clearTimeout(active.timer);

        if (msg.ok && (msg.type === 'diff' || msg.type === 'diffProject')) {
          active.job.resolve({
            ...msg.result,
            diffMs: msg.diffMs,
          });
        } else if (!msg.ok) {
          active.job.reject(new Error(msg.error));
        } else {
          active.job.reject(new Error('Unexpected response from difftexr worker'));
        }

        this.pumpDiffQueue();
      };
      worker.onerror = (event: ErrorEvent) => {
        const err = new Error(event.message || 'difftexr Web Worker error');
        this.resetDiffWorker(err, false);
        this.pumpDiffQueue();
      };
      this.diffWorker = worker;
    }
    return this.diffWorker;
  }

  private resetDiffWorker(reason: Error, rejectPending: boolean): void {
    if (this.diffWorker) {
      this.diffWorker.terminate();
      this.diffWorker = null;
    }
    if (this.activeDiff) {
      const active = this.activeDiff;
      this.activeDiff = null;
      clearTimeout(active.timer);
      active.job.reject(reason);
    }
    if (rejectPending && this.pendingDiff) {
      const pending = this.pendingDiff;
      this.pendingDiff = null;
      pending.reject(reason);
    }
  }

  private enqueueDiff(job: QueuedDiffJob): void {
    if (this.disposed) {
      job.reject(new Error('DiffClient has been disposed'));
      return;
    }

    if (this.pendingDiff) {
      this.pendingDiff.reject(new Error('Superseded by a newer diff request'));
    }
    this.pendingDiff = job;
    this.pumpDiffQueue();
  }

  private pumpDiffQueue(): void {
    if (this.disposed || this.activeDiff || !this.pendingDiff) {
      return;
    }

    const job = this.pendingDiff;
    this.pendingDiff = null;

    let worker: Worker;
    let built: { payload: WorkerPayload; transferables: Transferable[] };
    try {
      worker = this.ensureDiffWorker();
      built = job.buildRequest();
    } catch (err) {
      job.reject(err instanceof Error ? err : new Error(String(err)));
      this.pumpDiffQueue();
      return;
    }

    const id = this.nextId++;
    // Start the timeout when this job begins running rather than when it is queued.
    const timer = setTimeout(() => {
      if (this.activeDiff?.id !== id) return;
      const err = new Error(`difftexr worker timed out after ${job.timeoutMs} ms`);
      this.resetDiffWorker(err, false);
      this.pumpDiffQueue();
    }, job.timeoutMs);

    this.activeDiff = { id, job, timer };

    if (built.transferables.length > 0) {
      worker.postMessage({ ...built.payload, id } as WorkerRequest, built.transferables);
    } else {
      worker.postMessage({ ...built.payload, id } as WorkerRequest);
    }
  }

  private ensureUtilWorker(): Worker {
    if (this.disposed) {
      throw new Error('DiffClient has been disposed');
    }
    if (!this.utilWorker) {
      const worker = new Worker(new URL('./diff-worker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        const active = this.activeUtil;
        if (!active || msg.id !== active.id) return;

        this.activeUtil = null;
        clearTimeout(active.timer);

        if (msg.ok) {
          active.job.resolve(msg);
        } else {
          active.job.reject(new Error(msg.error));
        }

        this.pumpUtilQueue();
      };
      worker.onerror = (event: ErrorEvent) => {
        const err = new Error(event.message || 'difftexr utility worker error');
        this.resetUtilWorker(err, false);
        this.pumpUtilQueue();
      };
      this.utilWorker = worker;
    }
    return this.utilWorker;
  }

  private resetUtilWorker(reason: Error, rejectQueued: boolean): void {
    if (this.utilWorker) {
      this.utilWorker.terminate();
      this.utilWorker = null;
    }
    if (this.activeUtil) {
      const active = this.activeUtil;
      this.activeUtil = null;
      clearTimeout(active.timer);
      active.job.reject(reason);
    }
    if (rejectQueued && this.utilQueue.length > 0) {
      const queued = this.utilQueue.splice(0, this.utilQueue.length);
      for (const item of queued) {
        item.reject(reason);
      }
    }
  }

  private sendUtil(
    request: WorkerPayload,
    timeoutMs = UTIL_WATCHDOG_MS,
    transferables: Transferable[] = [],
    signal?: AbortSignal,
  ): Promise<WorkerResponse> {
    if (this.disposed) {
      return Promise.reject(new Error('DiffClient has been disposed'));
    }
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    return new Promise<WorkerResponse>((resolve, reject) => {
      const job: QueuedUtilJob = {
        request,
        transferables,
        timeoutMs,
        resolve: (value) => {
          job.cleanup?.();
          resolve(value);
        },
        reject: (err) => {
          job.cleanup?.();
          reject(err);
        },
      };

      if (signal) {
        const onAbort = () => {
          const abortErr = new DOMException('Aborted', 'AbortError');
          const queuedIdx = this.utilQueue.indexOf(job);
          if (queuedIdx !== -1) {
            this.utilQueue.splice(queuedIdx, 1);
            job.reject(abortErr);
            return;
          }
          if (this.activeUtil?.job === job) {
            this.resetUtilWorker(abortErr, false);
            this.pumpUtilQueue();
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        job.cleanup = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }

      this.utilQueue.push(job);
      this.pumpUtilQueue();
    });
  }

  private pumpUtilQueue(): void {
    if (this.disposed || this.activeUtil || this.utilQueue.length === 0) {
      return;
    }

    const job = this.utilQueue.shift()!;
    let worker: Worker;
    try {
      worker = this.ensureUtilWorker();
    } catch (err) {
      job.reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const id = this.nextId++;
    const timer = setTimeout(() => {
      if (this.activeUtil?.id !== id) return;
      const err = new Error(`difftexr utility worker timed out after ${job.timeoutMs} ms`);
      this.resetUtilWorker(err, false);
      this.pumpUtilQueue();
    }, job.timeoutMs);

    this.activeUtil = { id, job, timer };
    if (job.transferables.length > 0) {
      worker.postMessage({ ...job.request, id } as WorkerRequest, job.transferables);
    } else {
      worker.postMessage({ ...job.request, id } as WorkerRequest);
    }
  }

  diff(
    oldTex: string,
    newTex: string,
    options: DiffOptions,
  ): Promise<DiffResult & { diffMs: number }> {
    const timeoutMs =
      options.timeLimitMs != null
        ? Math.max(DEFAULT_WATCHDOG_MS, options.timeLimitMs + 5_000)
        : 30_000;
    const optsCopy: DiffOptions = {
      ...options,
      textCommands: [...options.textCommands],
    };

    return new Promise<DiffResult & { diffMs: number }>((resolve, reject) => {
      this.enqueueDiff({
        kind: 'diff',
        timeoutMs,
        buildRequest: () => ({
          payload: {
            type: 'diff',
            oldTex,
            newTex,
            options: optsCopy,
          },
          transferables: [],
        }),
        resolve,
        reject,
      });
    });
  }

  diffProject(
    oldProject: ProjectTree,
    newProject: ProjectTree,
    options: DiffOptions,
  ): Promise<DiffResult & { diffMs: number }> {
    const timeoutMs =
      options.timeLimitMs != null
        ? Math.max(DEFAULT_WATCHDOG_MS, options.timeLimitMs + 5_000)
        : 30_000;
    const optsCopy: DiffOptions = {
      ...options,
      textCommands: [...options.textCommands],
    };

    return new Promise<DiffResult & { diffMs: number }>((resolve, reject) => {
      this.enqueueDiff({
        kind: 'diffProject',
        timeoutMs,
        buildRequest: () => {
          const encodedOld = encodeProjectForWorker(oldProject);
          const encodedNew = encodeProjectForWorker(newProject);
          return {
            payload: {
              type: 'diffProject',
              oldProject: encodedOld.payload,
              newProject: encodedNew.payload,
              options: optsCopy,
            },
            transferables: [...encodedOld.transferables, ...encodedNew.transferables],
          };
        },
        resolve,
        reject,
      });
    });
  }

  async rewriteLog(rawLog: string, lineMapText: string, signal?: AbortSignal): Promise<string> {
    if (!rawLog || !lineMapText) {
      return rawLog;
    }
    const response = await this.sendUtil(
      {
        type: 'rewriteLog',
        rawLog,
        lineMapText,
      },
      UTIL_WATCHDOG_MS,
      [],
      signal,
    );

    if (!response.ok || response.type !== 'rewriteLog') {
      return rawLog;
    }

    return response.rewritten;
  }

  async rewriteSyncTex(
    rawSyncTex: string,
    lineMapText: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!rawSyncTex || !lineMapText) {
      return rawSyncTex;
    }
    const response = await this.sendUtil(
      {
        type: 'rewriteSyncTex',
        rawSyncTex,
        lineMapText,
      },
      UTIL_WATCHDOG_MS,
      [],
      signal,
    );

    if (!response.ok || response.type !== 'rewriteSyncTex') {
      throw new Error(!response.ok ? response.error : 'Unexpected response from difftexr worker');
    }

    return response.rewritten;
  }

  private ensureSyncTexWorker(): Worker {
    if (this.disposed) {
      throw new Error('DiffClient has been disposed');
    }
    if (!this.syncTexWorker) {
      const worker = new Worker(new URL('./diff-worker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        const active = this.activeSyncTex;
        if (!active || msg.id !== active.id) return;

        this.activeSyncTex = null;
        clearTimeout(active.timer);
        active.cleanup?.();

        if (msg.ok && msg.type === 'processSyncTex') {
          active.resolve({
            sourceIndex: msg.sourceIndex,
            diffIndex: msg.diffIndex,
            pageMediaBoxes: msg.pageMediaBoxes,
            mediaBoxesIncomplete: msg.mediaBoxesIncomplete,
          });
        } else if (!msg.ok) {
          active.reject(new Error(msg.error));
        } else {
          active.reject(new Error('Unexpected response from SyncTeX worker'));
        }
      };
      worker.onerror = (event: ErrorEvent) => {
        const err = new Error(event.message || 'difftexr SyncTeX worker error');
        this.resetSyncTexWorker(err);
      };
      this.syncTexWorker = worker;
    }
    return this.syncTexWorker;
  }

  private resetSyncTexWorker(reason: Error): void {
    if (this.syncTexWorker) {
      this.syncTexWorker.terminate();
      this.syncTexWorker = null;
    }
    if (this.activeSyncTex) {
      const active = this.activeSyncTex;
      this.activeSyncTex = null;
      clearTimeout(active.timer);
      active.cleanup?.();
      active.reject(reason);
    }
  }

  async processSyncTex(
    rawSyncTexBytes: Uint8Array,
    lineMapText: string,
    mainDir: string,
    signal?: AbortSignal,
    pdfBytes?: Uint8Array,
  ): Promise<{
    sourceIndex: SyncTexIndex | null;
    diffIndex: SyncTexIndex | null;
    pageMediaBoxes: Array<[number, number, number, number] | null>;
    mediaBoxesIncomplete: boolean;
  }> {
    if (this.disposed) {
      return Promise.reject(new Error('DiffClient has been disposed'));
    }
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    if (!rawSyncTexBytes || rawSyncTexBytes.byteLength === 0) {
      return {
        sourceIndex: null,
        diffIndex: null,
        pageMediaBoxes: [],
        mediaBoxesIncomplete: false,
      };
    }

    if (this.activeSyncTex) {
      this.resetSyncTexWorker(new DOMException('Superseded by a newer SyncTeX request', 'AbortError'));
    }

    return new Promise<{
      sourceIndex: SyncTexIndex | null;
      diffIndex: SyncTexIndex | null;
      pageMediaBoxes: Array<[number, number, number, number] | null>;
      mediaBoxesIncomplete: boolean;
    }>(
      (resolve, reject) => {
        let worker: Worker;
        try {
          worker = this.ensureSyncTexWorker();
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }

        const id = this.nextId++;
        const timer = setTimeout(() => {
          if (this.activeSyncTex?.id !== id) return;
          this.resetSyncTexWorker(
            new Error(`difftexr SyncTeX worker timed out after ${UTIL_WATCHDOG_MS} ms`),
          );
        }, UTIL_WATCHDOG_MS);

        let cleanup: (() => void) | undefined;
        if (signal) {
          const onAbort = () => {
            if (this.activeSyncTex?.id === id) {
              this.resetSyncTexWorker(new DOMException('Aborted', 'AbortError'));
            }
          };
          signal.addEventListener('abort', onAbort, { once: true });
          cleanup = () => {
            signal.removeEventListener('abort', onAbort);
          };
        }

        this.activeSyncTex = { id, timer, resolve, reject, cleanup };
        const transferBytes = new Uint8Array(rawSyncTexBytes);
        const transferPdfBytes = pdfBytes ? new Uint8Array(pdfBytes) : undefined;
        const payload: WorkerPayload = {
          type: 'processSyncTex',
          rawSyncTexBytes: transferBytes,
          pdfBytes: transferPdfBytes,
          lineMapText,
          mainDir,
        };
        const transferables: Transferable[] = [transferBytes.buffer];
        if (transferPdfBytes) {
          transferables.push(transferPdfBytes.buffer);
        }
        worker.postMessage({ ...payload, id } as WorkerRequest, transferables);
      },
    );
  }

  async version(): Promise<string> {
    const response = await this.sendUtil({ type: 'version' });
    if (!response.ok || response.type !== 'version') {
      throw new Error('Unexpected version response from difftexr worker');
    }
    return response.version;
  }

  dispose(): void {
    this.disposed = true;
    const err = new Error('DiffClient disposed');
    this.resetDiffWorker(err, true);
    this.resetUtilWorker(err, true);
    this.resetSyncTexWorker(err);
  }
}
