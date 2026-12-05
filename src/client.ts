import type { Timeline } from './lib/edl';
import type { PlanDescription } from './media/describe';
import type { ExportMode, ExportReport } from './media/export-timeline';
import type { MediaInfo } from './media/inspect';
import type { WaveformSample } from './media/waveform';
import type { MidWriteResult } from './opfs/mid-write';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onProgress?: (progress: unknown) => void;
}

export interface ExportResult {
  report: ExportReport;
  writer: 'sync-access-handle' | 'create-writable';
  outputName: string;
  outputBytes: number;
  savedToDisk: boolean;
  measuredDuration: number;
  measuredUniqueBytes: number;
  /** Writes the sink actually issued (OPFS sync handle or createWritable), after chunking. */
  sinkWrites: number;
  sinkBytes: number;
}

/** Мост к Dedicated Worker. Sync access handle живёт только там. */
export class EditorBackend {
  private readonly worker: Worker;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  constructor() {
    this.worker = new Worker(new URL('./worker/media-worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (event: MessageEvent<{
      id: number;
      kind: 'progress' | 'done' | 'error';
      progress?: unknown;
      result?: unknown;
      message?: string;
      code?: string;
    }>) => {
      const pending = this.pending.get(event.data.id);
      if (!pending) return;
      if (event.data.kind === 'progress') {
        pending.onProgress?.(event.data.progress);
        return;
      }
      this.pending.delete(event.data.id);
      if (event.data.kind === 'error') {
        const error = new Error(event.data.message || 'Ошибка worker');
        if (event.data.code) (error as Error & { code?: string }).code = event.data.code;
        pending.reject(error);
        return;
      }
      pending.resolve(event.data.result);
    };
    this.worker.onerror = (event) => {
      for (const [, pending] of this.pending) pending.reject(new Error(event.message || 'Worker упал'));
      this.pending.clear();
    };
  }

  inspect(file: File): Promise<MediaInfo> {
    return this.request({ type: 'inspect', file });
  }

  plan(file: File, timeline: Timeline): Promise<PlanDescription> {
    return this.request({ type: 'plan', file, timeline });
  }

  exportFile(
    file: File,
    timeline: Timeline,
    mode: ExportMode,
    handle: FileSystemFileHandle | undefined,
    onProgress: (progress: { phase: string; packets: number; bytesRead: number; bytesWritten: number }) => void,
  ): Promise<ExportResult> {
    return this.request({ type: 'export', file, timeline, mode, handle }, onProgress);
  }

  createBenchFile(bytes: number, onProgress: (progress: { written: number; total: number }) => void): Promise<{ elapsedMs: number; size: number }> {
    return this.request({ type: 'bench-create', bytes }, onProgress);
  }

  syncWrite(payload: number, rounds = 5): Promise<MidWriteResult> {
    return this.request({ type: 'bench-sync', payload, rounds });
  }

  writableWrite(payload: number): Promise<MidWriteResult> {
    return this.request({ type: 'bench-writable', payload });
  }

  dropBench(): Promise<{ dropped: boolean }> {
    return this.request({ type: 'bench-drop' });
  }

  waveform(file: File): Promise<WaveformSample> {
    return this.request({ type: 'waveform', file });
  }

  private request<T>(body: object, onProgress?: (progress: never) => void): Promise<T> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        onProgress: onProgress as Pending['onProgress'],
      });
      this.worker.postMessage({ ...body, id });
    });
  }
}
