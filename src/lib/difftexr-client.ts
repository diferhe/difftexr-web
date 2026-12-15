import type { WorkerProjectInput, WorkerRequest, WorkerResponse } from './diff-worker';
import type { DiffOptions, DiffResult, ProjectTree } from './types';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type WorkerPayload = DistributiveOmit<WorkerRequest, 'id'>;

interface PendingRequest {
  resolve: (value: WorkerResponse) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_WATCHDOG_MS = 15_000;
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
      // Clone binary bytes so the UI's ProjectTree buffer is never neutered on transfer.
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
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private disposed = false;

  private ensureWorker(): Worker {
    if (this.disposed) {
      throw new Error('DiffClient has been disposed');
    }
    if (!this.worker) {
      const worker = new Worker(new URL('./diff-worker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) {
          entry.resolve(msg);
        } else {
          entry.reject(new Error(msg.error));
        }
      };
      worker.onerror = (event: ErrorEvent) => {
        const err = new Error(event.message || 'difftexr Web Worker error');
        this.resetWorker(err);
      };
      this.worker = worker;
    }
    return this.worker;
  }

  private resetWorker(reason: Error): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
  }

  private send(
    request: WorkerPayload,
    timeoutMs: number,
    transferables: Transferable[] = [],
  ): Promise<WorkerResponse> {
    const worker = this.ensureWorker();
    const id = this.nextId++;

    return new Promise<WorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const err = new Error(`difftexr worker timed out after ${timeoutMs} ms`);
        this.resetWorker(err);
        reject(err);
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      if (transferables.length > 0) {
        worker.postMessage({ ...request, id } as WorkerRequest, transferables);
      } else {
        worker.postMessage({ ...request, id } as WorkerRequest);
      }
    });
  }

  async diff(
    oldTex: string,
    newTex: string,
    options: DiffOptions,
  ): Promise<DiffResult & { diffMs: number }> {
    const timeoutMs =
      options.timeLimitMs != null
        ? Math.max(DEFAULT_WATCHDOG_MS, options.timeLimitMs + 5_000)
        : 30_000;

    const response = await this.send(
      {
        type: 'diff',
        oldTex,
        newTex,
        options: {
          ...options,
          textCommands: [...options.textCommands],
        },
      },
      timeoutMs,
    );

    if (!response.ok || response.type !== 'diff') {
      throw new Error('Unexpected response from difftexr worker');
    }

    return {
      ...response.result,
      diffMs: response.diffMs,
    };
  }

  async diffProject(
    oldProject: ProjectTree,
    newProject: ProjectTree,
    options: DiffOptions,
  ): Promise<DiffResult & { diffMs: number }> {
    const timeoutMs =
      options.timeLimitMs != null
        ? Math.max(DEFAULT_WATCHDOG_MS, options.timeLimitMs + 5_000)
        : 30_000;

    const encodedOld = encodeProjectForWorker(oldProject);
    const encodedNew = encodeProjectForWorker(newProject);
    const transferables = [...encodedOld.transferables, ...encodedNew.transferables];

    const response = await this.send(
      {
        type: 'diffProject',
        oldProject: encodedOld.payload,
        newProject: encodedNew.payload,
        options: {
          ...options,
          textCommands: [...options.textCommands],
        },
      },
      timeoutMs,
      transferables,
    );

    if (!response.ok || response.type !== 'diffProject') {
      throw new Error('Unexpected project diff response from difftexr worker');
    }

    return {
      ...response.result,
      diffMs: response.diffMs,
    };
  }

  async rewriteLog(rawLog: string, lineMapText: string): Promise<string> {
    if (!rawLog || !lineMapText) {
      return rawLog;
    }
    const response = await this.send(
      {
        type: 'rewriteLog',
        rawLog,
        lineMapText,
      },
      10_000,
    );

    if (!response.ok || response.type !== 'rewriteLog') {
      return rawLog;
    }

    return response.rewritten;
  }

  async version(): Promise<string> {
    const response = await this.send({ type: 'version' }, 10_000);
    if (!response.ok || response.type !== 'version') {
      throw new Error('Unexpected version response from difftexr worker');
    }
    return response.version;
  }

  dispose(): void {
    this.disposed = true;
    this.resetWorker(new Error('DiffClient disposed'));
  }
}
