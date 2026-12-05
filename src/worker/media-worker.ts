import { StreamTarget, type StreamTargetChunk } from 'mediabunny';
import { removedDuration, type Timeline } from '../lib/edl';
import { PlanError } from '../lib/errors';
import { NOTHING_REMOVED_MESSAGE, TIME_EPS } from '../lib/plan';
import { exportTimeline, type ExportMode, type ExportProgress, type ExportReport } from '../media/export-timeline';
import { describePlans, type PlanDescription } from '../media/describe';
import { inspectMedia, type MediaInfo } from '../media/inspect';
import { sampleWaveform, type WaveformSample } from '../media/waveform';
import {
  createBenchFile,
  dropBenchFile,
  syncMidWrite,
  writableKeepMidWrite,
  type MidWriteResult,
} from '../opfs/mid-write';

interface InspectRequest {
  id: number;
  type: 'inspect';
  file: File;
}

interface ExportRequest {
  id: number;
  type: 'export';
  file: File;
  timeline: Timeline;
  mode: ExportMode;
  handle?: FileSystemFileHandle;
}

interface PlanRequest {
  id: number;
  type: 'plan';
  file: File;
  timeline: Timeline;
}

interface BenchCreateRequest {
  id: number;
  type: 'bench-create';
  bytes: number;
}

interface BenchWriteRequest {
  id: number;
  type: 'bench-sync' | 'bench-writable';
  payload: number;
  rounds?: number;
}

interface BenchDropRequest {
  id: number;
  type: 'bench-drop';
}

interface WaveformRequest {
  id: number;
  type: 'waveform';
  file: File;
}

type RequestMessage =
  | InspectRequest
  | ExportRequest
  | PlanRequest
  | BenchCreateRequest
  | BenchWriteRequest
  | BenchDropRequest
  | WaveformRequest;

const BENCH_NAME = 'mid-write.bin';
const EXPORT_NAME = 'cut.mp4';
const HOLE_NAME = 'hole.mp4';

self.onmessage = (event: MessageEvent<RequestMessage>) => {
  const message = event.data;
  void handle(message).catch((error: unknown) => {
    const code = typeof error === 'object' && error && 'code' in error ? String((error as { code: unknown }).code) : undefined;
    self.postMessage({
      id: message.id,
      kind: 'error',
      message: error instanceof Error ? error.message : String(error),
      code,
    });
  });
};

async function handle(message: RequestMessage): Promise<void> {
  switch (message.type) {
    case 'inspect': {
      const info = await inspectMedia(message.file);
      done(message.id, info satisfies MediaInfo);
      return;
    }
    case 'plan': {
      const description = await describePlans(message.file, message.timeline);
      done(message.id, description satisfies PlanDescription);
      return;
    }
    case 'export': {
      if (message.mode === 'removed' && !(removedDuration(message.timeline) > TIME_EPS)) {
        throw new PlanError('NOTHING_REMOVED', NOTHING_REMOVED_MESSAGE);
      }
      const outputName = message.mode === 'removed' ? HOLE_NAME : EXPORT_NAME;
      const opened = await openExportTarget(message.handle, outputName);
      try {
        const report = await exportTimeline({
          file: message.file,
          timeline: message.timeline,
          mode: message.mode,
          target: opened.target,
          rewriteTail: (position, bytes) => rewriteTail(opened.handle, position, bytes),
          onProgress: (progress: ExportProgress) => {
            self.postMessage({ id: message.id, kind: 'progress', progress });
          },
        });
        opened.released = true;
        const stored = await navigator.storage.getDirectory();
        const outputHandle = message.handle ?? await stored.getFileHandle(outputName);
        const outputFile = await outputHandle.getFile();
        const checked = await inspectMedia(outputFile);
        done(message.id, {
          report: report satisfies ExportReport,
          writer: opened.writer,
          outputName: message.handle ? (outputFile.name || outputName) : outputName,
          outputBytes: outputFile.size,
          savedToDisk: Boolean(message.handle),
          measuredDuration: checked.duration,
          measuredUniqueBytes: checked.uniqueBytesRead,
          sinkWrites: opened.sink.writes,
          sinkBytes: opened.sink.bytes,
        });
      } catch (error) {
        opened.close();
        throw error;
      }
      return;
    }
    case 'bench-create': {
      const created = await createBenchFile(BENCH_NAME, message.bytes, (written) => {
        self.postMessage({ id: message.id, kind: 'progress', progress: { written, total: message.bytes } });
      });
      done(message.id, created);
      return;
    }
    case 'bench-sync': {
      const result: MidWriteResult = await syncMidWrite(BENCH_NAME, message.payload, message.rounds ?? 5);
      done(message.id, result);
      return;
    }
    case 'bench-writable': {
      const result = await writableKeepMidWrite(BENCH_NAME, message.payload);
      done(message.id, result);
      return;
    }
    case 'bench-drop': {
      await dropBenchFile(BENCH_NAME);
      done(message.id, { dropped: true });
      return;
    }
    case 'waveform': {
      const waveform = await sampleWaveform(message.file);
      done(message.id, waveform satisfies WaveformSample);
      return;
    }
    default:
      throw new Error('Неизвестная команда worker');
  }
}

function done(id: number, result: unknown): void {
  self.postMessage({ id, kind: 'done', result });
}

async function rewriteTail(handle: FileSystemFileHandle, position: number, bytes: Uint8Array): Promise<void> {
  const access = await handle.createSyncAccessHandle();
  try {
    const payload = new Uint8Array(bytes.byteLength);
    payload.set(bytes);
    const written = access.write(payload, { at: position });
    if (written !== bytes.byteLength) throw new Error('Sync handle не дописал edit list');
    access.truncate(position + bytes.byteLength);
    access.flush();
  } finally {
    access.close();
  }
}

async function openExportTarget(handle: FileSystemFileHandle | undefined, fileName: string): Promise<{
  target: StreamTarget;
  writer: 'sync-access-handle' | 'create-writable';
  handle: FileSystemFileHandle;
  sink: { writes: number; bytes: number };
  close: () => void;
  released: boolean;
}> {
  const fileHandle = handle ?? await (await navigator.storage.getDirectory()).getFileHandle(fileName, { create: true });
  const sink = { writes: 0, bytes: 0 };
  if (!handle) {
    const sync = await openSyncTarget(fileHandle, sink);
    return { ...sync, handle: fileHandle, sink, released: false };
  }
  try {
    const sync = await openSyncTarget(fileHandle, sink);
    return { ...sync, handle: fileHandle, sink, released: false };
  } catch {
    const writable = await fileHandle.createWritable();
    const stream = new WritableStream<StreamTargetChunk>({
      async write(chunk) {
        sink.writes += 1;
        sink.bytes += chunk.data.byteLength;
        await writable.write(chunk);
      },
      close() {
        return writable.close();
      },
      abort() {
        return writable.abort();
      },
    });
    return {
      target: new StreamTarget(stream, { chunked: true, chunkSize: 4 * 1024 * 1024 }),
      writer: 'create-writable',
      handle: fileHandle,
      sink,
      released: false,
      close: () => {
        void writable.abort().catch(() => undefined);
      },
    };
  }
}

async function openSyncTarget(handle: FileSystemFileHandle, sink: { writes: number; bytes: number }): Promise<{
  target: StreamTarget;
  writer: 'sync-access-handle';
  close: () => void;
}> {
  const access = await handle.createSyncAccessHandle();
  let high = 0;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { access.truncate(high); } catch { /* файл уже закрыт */ }
    try { access.flush(); } catch { /* ignore */ }
    try { access.close(); } catch { /* ignore */ }
  };
  const stream = new WritableStream<StreamTargetChunk>({
    write(chunk) {
      const written = access.write(chunk.data, { at: chunk.position });
      if (written !== chunk.data.byteLength) {
        throw new Error(`Sync handle записал ${written} из ${chunk.data.byteLength}`);
      }
      sink.writes += 1;
      sink.bytes += written;
      high = Math.max(high, chunk.position + chunk.data.byteLength);
    },
    close,
    abort() { close(); },
  });
  return {
    writer: 'sync-access-handle',
    target: new StreamTarget(stream, { chunked: true, chunkSize: 4 * 1024 * 1024 }),
    close,
  };
}
