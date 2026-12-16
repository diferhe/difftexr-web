import init, {
  rewrite_log,
  rewrite_synctex,
  run_diff,
  run_project_diff,
  version,
} from './difftexr-wasm/difftexr_wasm.js';
import { extractPdfPageMediaBoxesDetailed } from './pdf-boxes';
import { decodeSyncTexPayload, parseSyncTex, type SyncTexIndex } from './synctex';
import type { DiffOptions, DiffResult, OldImageAsset } from './types';

export interface WorkerProjectFile {
  path: string;
  bytes: Uint8Array;
}

export interface WorkerProjectInput {
  mainFile: string;
  files: WorkerProjectFile[];
}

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
      type: 'diffProject';
      oldProject: WorkerProjectInput;
      newProject: WorkerProjectInput;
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
      type: 'rewriteSyncTex';
      rawSyncTex: string;
      lineMapText: string;
    }
  | {
      id: number;
      type: 'processSyncTex';
      rawSyncTexBytes: Uint8Array;
      pdfBytes?: Uint8Array;
      lineMapText: string;
      mainDir: string;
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
      type: 'diffProject';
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
      type: 'rewriteSyncTex';
      rewritten: string;
    }
  | {
      id: number;
      ok: true;
      type: 'processSyncTex';
      sourceIndex: SyncTexIndex | null;
      diffIndex: SyncTexIndex | null;
      pageMediaBoxes: Array<[number, number, number, number] | null>;
      mediaBoxesIncomplete: boolean;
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

function normalizeDiffResult(raw: unknown): DiffResult {
  const res = raw as Partial<DiffResult> & {
    oldImages?: Array<{ path: string; bytes: Uint8Array | number[] }>;
  };
  const oldImages: OldImageAsset[] = Array.isArray(res.oldImages)
    ? res.oldImages.map((img) => ({
        path: img.path,
        bytes: img.bytes instanceof Uint8Array ? img.bytes : new Uint8Array(img.bytes),
      }))
    : [];

  return {
    text: res.text ?? '',
    compilableText: res.compilableText ?? res.text ?? '',
    isFragment: Boolean(res.isFragment),
    usesGraphics: Boolean(res.usesGraphics),
    wrapperHeaderLines: res.wrapperHeaderLines ?? 0,
    lineMap: Array.isArray(res.lineMap) ? res.lineMap : [],
    lineMapText: res.lineMapText ?? '',
    oldImages,
    flattenWarnings: Array.isArray(res.flattenWarnings) ? res.flattenWarnings : [],
    sourceFiles: Array.isArray(res.sourceFiles) ? res.sourceFiles : [],
    lineMapFileIndices: Array.isArray(res.lineMapFileIndices) ? res.lineMapFileIndices : [],
  };
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  try {
    await ensureInit();

    if (req.type === 'diff') {
      const start = performance.now();
      const raw = run_diff(req.oldTex, req.newTex, req.options);
      const diffMs = performance.now() - start;
      const result = normalizeDiffResult(raw);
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

    if (req.type === 'diffProject') {
      const start = performance.now();
      const raw = run_project_diff(req.oldProject, req.newProject, req.options);
      const diffMs = performance.now() - start;
      const result = normalizeDiffResult(raw);
      const response: WorkerResponse = {
        id: req.id,
        ok: true,
        type: 'diffProject',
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

    if (req.type === 'rewriteSyncTex') {
      const rewritten = rewrite_synctex(req.rawSyncTex, req.lineMapText);
      const response: WorkerResponse = {
        id: req.id,
        ok: true,
        type: 'rewriteSyncTex',
        rewritten,
      };
      self.postMessage(response);
      return;
    }

    if (req.type === 'processSyncTex') {
      let pageMediaBoxes: Array<[number, number, number, number] | null> = [];
      let mediaBoxesIncomplete = false;
      try {
        if (req.pdfBytes) {
          const boxResult = extractPdfPageMediaBoxesDetailed(req.pdfBytes);
          pageMediaBoxes = boxResult.boxes;
          mediaBoxesIncomplete = boxResult.incomplete;
        }
      } catch {
        pageMediaBoxes = [];
        mediaBoxesIncomplete = true;
      }

      const rawSyncTex = decodeSyncTexPayload(req.rawSyncTexBytes);
      if (!rawSyncTex) {
        const response: WorkerResponse = {
          id: req.id,
          ok: true,
          type: 'processSyncTex',
          sourceIndex: null,
          diffIndex: null,
          pageMediaBoxes,
          mediaBoxesIncomplete,
        };
        self.postMessage(response);
        return;
      }

      const diffIndex = parseSyncTex(rawSyncTex, req.mainDir);
      let sourceIndex: SyncTexIndex | null = null;
      if (req.lineMapText) {
        try {
          const rewritten = rewrite_synctex(rawSyncTex, req.lineMapText);
          sourceIndex = parseSyncTex(rewritten, req.mainDir);
        } catch {
          sourceIndex = null;
        }
      }

      const response: WorkerResponse = {
        id: req.id,
        ok: true,
        type: 'processSyncTex',
        sourceIndex,
        diffIndex,
        pageMediaBoxes,
        mediaBoxesIncomplete,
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
