import { unpackArchiveBytes, type UnpackArchiveReport } from './archive';

interface ArchiveWorkerRequest {
  fileName: string;
  buffer: ArrayBuffer;
}

type ArchiveWorkerResponse =
  | { ok: true; report: UnpackArchiveReport }
  | { ok: false; error: string };

self.onmessage = (event: MessageEvent<ArchiveWorkerRequest>) => {
  const { fileName, buffer } = event.data;
  try {
    const report = unpackArchiveBytes(new Uint8Array(buffer), fileName);
    const transferables: Transferable[] = [];
    for (const file of report.tree.files) {
      if (file.kind === 'binary' && file.bytes) {
        transferables.push(file.bytes.buffer);
      }
    }
    const response: ArchiveWorkerResponse = { ok: true, report };
    (
      self as unknown as { postMessage(message: unknown, transfer?: Transferable[]): void }
    ).postMessage(response, transferables);
  } catch (err) {
    const response: ArchiveWorkerResponse = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(response);
  }
};
