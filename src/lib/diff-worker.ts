import init, { rewrite_log, run_diff, version } from './difftexr-wasm/difftexr_wasm.js';
import type { DiffOptions, DiffResult } from './types';

export type WorkerRequest =
  | {
      id: number;
      type: 'diff';
      oldTex: string;
      newTex: string;
      options: DiffOptions;
    }
  | {
      id: number;
      type: 'rewriteLog';
      rawLog: string;
      lineMapText: string;
    }
  | {
      id: number;
      type: 'version';
    };

export type WorkerResponse =
  | {
      id: number;
      ok: true;
      type: 'diff';
      result: DiffResult;
      diffMs: number;
    }
  | {
      id: number;
      ok: true;
      type: 'rewriteLog';
      rewritten: string;
    }
  | {
      id: number;
      ok: true;
      type: 'version';
      version: string;
    }
  | {
      id: number;
      ok: false;
      error: string;
    };

let initPromise: Promise<unknown> | null = null;

function ensureInit(): Promise<unknown> {
  if (!initPromise) {
    initPromise = init().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  try {
    await ensureInit();

    if (req.type === 'diff') {
      const start = performance.now();
      const result = run_diff(req.oldTex, req.newTex, req.options) as DiffResult;
      const diffMs = performance.now() - start;
      const response: WorkerResponse = {
        id: req.id,
        ok: true,
        type: 'diff',
        result,
        diffMs,
      };
      self.postMessage(response);
      return;
    }

    if (req.type === 'rewriteLog') {
      const rewritten = rewrite_log(req.rawLog, req.lineMapText);
      const response: WorkerResponse = {
        id: req.id,
        ok: true,
        type: 'rewriteLog',
        rewritten,
      };
      self.postMessage(response);
      return;
    }

    if (req.type === 'version') {
      const response: WorkerResponse = {
        id: req.id,
        ok: true,
        type: 'version',
        version: version(),
      };
      self.postMessage(response);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const response: WorkerResponse = {
      id: req.id,
      ok: false,
      error: message,
    };
    self.postMessage(response);
  }
};
