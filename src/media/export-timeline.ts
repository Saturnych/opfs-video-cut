import {
  ALL_FORMATS,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output,
  type AudioCodec,
  type EncodedPacket as EncodedPacketType,
  type InputAudioTrack,
  type Target,
  type VideoCodec,
} from 'mediabunny';
import { ExportError } from '../lib/errors';
import type { Timeline } from '../lib/edl';
import { HeapSampler } from '../lib/heap';
import {
  COPY_BFRAME_WARNING,
  planEditList,
  planRemoved,
  planShrink,
  TIME_EPS,
  type CopyWindow,
  type EditListPlan,
  type RemovedPlan,
  type ShrinkPlan,
} from '../lib/plan';
import { RangeCounter } from '../lib/ranges';
import { patchMoovEditList, replaceFileTail } from './edit-list';
import { detectBFrames, listKeyframeTimes, probeRemovedIndex, probeShrinkIndex } from './keyframes';
import { createCountingSource } from './source';

export interface ExportProgress {
  phase: 'index' | 'video' | 'audio' | 'reencode' | 'finalize';
  packets: number;
  bytesRead: number;
  bytesWritten: number;
}

export type ExportMode = 'shrink' | 'precise' | 'removed';

export interface ExportReport {
  mode: ExportMode;
  elapsedMs: number;
  bytesRead: number;
  uniqueBytesRead: number;
  /** How many times the source `read()` ran, including repeats. */
  readCalls: number;
  bytesWritten: number;
  /** Muxer `onwrite` calls, before the sink coalesces them into larger chunks. */
  writeCalls: number;
  outputBytes: number;
  sourceDuration: number;
  outputDuration: number;
  requestedRemoved: number;
  actualRemoved: number;
  edgeError: number;
  packetsCopied: number;
  packetsReencoded: number;
  reencodeSeconds: number;
  heapPeak: number | null;
  warnings: string[];
  windows: CopyWindow[];
  headPacketBytes: number;
  headPacketHash: number;
  hiddenSeconds: number;
}

export interface ExportOptions {
  file: Blob;
  timeline: Timeline;
  mode: ExportMode;
  target: Target;
  signal?: AbortSignal;
  onProgress?: (progress: ExportProgress) => void;
  /** Дописывает хвост файла, если edit list удлинил moov. Для OPFS это sync handle. */
  rewriteTail?: (position: number, bytes: Uint8Array) => Promise<void>;
}

export async function exportTimeline(options: ExportOptions): Promise<ExportReport> {
  const started = performance.now();
  const counter = new RangeCounter();
  const heap = new HeapSampler();
  heap.sample();
  const input = new Input({
    formats: ALL_FORMATS,
    source: createCountingSource(options.file, counter),
  });
  let bytesWritten = 0;
  let writeCalls = 0;
  let outputHighWater = 0;
  options.target.onwrite = (start, end) => {
    writeCalls += 1;
    bytesWritten += Math.max(0, end - start);
    outputHighWater = Math.max(outputHighWater, end);
  };

  try {
    throwIfAborted(options.signal);
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) throw new ExportError('NO_VIDEO', 'В файле нет видеодорожки, резать нечего.');
    const audioTrack = await input.getPrimaryAudioTrack();
    const videoCodec = await videoTrack.getCodec();
    if (!videoCodec) {
      throw new ExportError('UNKNOWN_VIDEO', 'Видеокодек не распознан. Packet copy в MP4 невозможен.');
    }
    const sourceDuration = await videoTrack.computeDuration({ metadataOnly: true });
    const sink = new EncodedPacketSink(videoTrack);
    report(options, 'index', 0, counter, bytesWritten);

    const warnings: string[] = [];
    const hasBFrames = await detectBFrames(sink, sourceDuration / 2);
    if (hasBFrames && options.mode === 'shrink') {
      warnings.push(COPY_BFRAME_WARNING);
    }

    let shrinkPlan: ShrinkPlan | null = null;
    let removedPlan: RemovedPlan | null = null;
    let editPlan: EditListPlan | null = null;
    if (options.mode === 'shrink') {
      const index = await probeShrinkIndex(sink, options.timeline, sourceDuration);
      shrinkPlan = planShrink(options.timeline, index);
      warnings.push(...shrinkPlan.warnings);
    } else if (options.mode === 'removed') {
      const index = await probeRemovedIndex(sink, options.timeline, sourceDuration);
      removedPlan = planRemoved(options.timeline, index, { hasBFrames });
      warnings.push(...removedPlan.warnings);
    } else {
      const index = await listKeyframeTimes(sink, sourceDuration);
      editPlan = planEditList(options.timeline, index, hasBFrames);
      warnings.push(...editPlan.warnings);
      if (editPlan.hiddenSeconds <= TIME_EPS) {
        warnings.push('Границы уже лежат на keyframe: edit list не нужен, это тот же packet copy.');
      }
    }

    const videoConfig = await videoTrack.getDecoderConfig();
    if (!videoConfig) {
      throw new ExportError('NO_DECODER_CONFIG', 'Нет decoder config видео. Muxer не сможет описать дорожку.');
    }

    const videoSource = new EncodedVideoPacketSource(videoCodec as VideoCodec);
    const rotation = await videoTrack.getRotation();
    const flip = await videoTrack.getFlip();
    let moovCapture: { data: Uint8Array; position: number } | null = null;
    const output = new Output({
      format: new Mp4OutputFormat({
        fastStart: false,
        onMoov: (data, position) => {
          moovCapture = { data: data.slice(), position };
        },
      }),
      target: options.target,
    });
    output.addVideoTrack(videoSource, { rotation, flip });

    let audioSource: EncodedAudioPacketSource | null = null;
    let audioSink: EncodedPacketSink | null = null;
    let audioConfig: AudioDecoderConfig | null = null;
    if (audioTrack) {
      const prepared = await prepareAudio(audioTrack, warnings);
      audioSource = prepared.source;
      audioSink = prepared.sink;
      audioConfig = prepared.config;
      if (audioSource) output.addAudioTrack(audioSource);
    }

    await output.start();
    let packetsCopied = 0;
    let packetsReencoded = 0;
    let headPacketBytes = 0;
    let headPacketHash = 0;
    let videoMetaSent = false;
    let audioMetaSent = false;
    const editSpans: { mediaStart: number; duration: number }[] = [];

    const rememberHead = (packet: EncodedPacketType) => {
      if (headPacketBytes > 0) return;
      headPacketBytes = packet.byteLength;
      headPacketHash = fnv1a(packet.data);
    };

    const copyPlan = shrinkPlan ?? removedPlan;
    if (copyPlan) {
      for (const window of copyPlan.windows) {
        throwIfAborted(options.signal);
        packetsCopied += await copyVideoWindow({
          sink,
          window,
          trackEnd: sourceDuration,
          videoSource,
          videoConfig,
          metaSent: () => videoMetaSent,
          markMeta: () => { videoMetaSent = true; },
          onPacket: rememberHead,
          signal: options.signal,
          counter,
          bytesWritten: () => bytesWritten,
          onProgress: options.onProgress,
        });
        heap.sample();
      }
      if (audioSink && audioSource && audioConfig) {
        for (const window of copyPlan.windows) {
          throwIfAborted(options.signal);
          await copyAudioWindow({
            sink: audioSink,
            window,
            source: audioSource,
            config: audioConfig,
            metaSent: () => audioMetaSent,
            markMeta: () => { audioMetaSent = true; },
            signal: options.signal,
          });
        }
        report(options, 'audio', packetsCopied, counter, bytesWritten);
      }
    } else if (editPlan) {
      const spans: { mediaStart: number; duration: number }[] = [];
      for (const window of editPlan.windows) {
        throwIfAborted(options.signal);
        let spanStart = Number.POSITIVE_INFINITY;
        let spanEnd = 0;
        packetsCopied += await copyVideoWindow({
          sink,
          window: { packetStart: window.packetStart, packetEnd: window.packetEnd, outputStart: window.mediaStart },
          trackEnd: sourceDuration,
          videoSource,
          videoConfig,
          metaSent: () => videoMetaSent,
          markMeta: () => { videoMetaSent = true; },
          onPacket: rememberHead,
          onSample: (sample) => {
            if (sample.sourceTime < window.presentSourceStart - TIME_EPS) return;
            if (sample.sourceTime >= window.presentSourceEnd - TIME_EPS) return;
            spanStart = Math.min(spanStart, sample.mediaTime);
            spanEnd = Math.max(spanEnd, sample.mediaTime + sample.duration);
          },
          signal: options.signal,
          counter,
          bytesWritten: () => bytesWritten,
          onProgress: options.onProgress,
        });
        if (spanEnd > spanStart) spans.push({ mediaStart: spanStart, duration: spanEnd - spanStart });
        heap.sample();
      }
      if (audioSink && audioSource && audioConfig) {
        let presentation = 0;
        for (const keep of options.timeline.keeps) {
          throwIfAborted(options.signal);
          await copyAudioWindow({
            sink: audioSink,
            window: { packetStart: keep.sourceIn, packetEnd: keep.sourceOut, outputStart: presentation },
            source: audioSource,
            config: audioConfig,
            metaSent: () => audioMetaSent,
            markMeta: () => { audioMetaSent = true; },
            signal: options.signal,
          });
          presentation += keep.sourceOut - keep.sourceIn;
        }
      }
      editSpans.push(...spans);
    }

    report(options, 'finalize', packetsCopied, counter, bytesWritten);
    await output.finalize();
    heap.sample();
    await applyEditList(options, moovCapture, editSpans);

    const presentationDuration = editSpans.reduce((sum, span) => sum + span.duration, 0);
    const copyDuration = (shrinkPlan ?? removedPlan)?.outputDuration;
    const outputDuration = copyDuration != null
      ? copyDuration
      : presentationDuration || editPlan?.presentationDuration || 0;
    const requestedRemoved = removedPlan
      ? removedPlan.requestedRemoved
      : Math.max(0, sourceDuration - timelineKept(options.timeline));
    const actualRemoved = removedPlan
      ? removedPlan.outputDuration
      : shrinkPlan
        ? shrinkPlan.actualRemoved
        : Math.max(0, sourceDuration - outputDuration);

    let outputBytes = outputHighWater;
    if (options.target instanceof BufferTarget && options.target.buffer) {
      outputBytes = options.target.buffer.byteLength;
    }

    return {
      mode: options.mode,
      elapsedMs: performance.now() - started,
      bytesRead: counter.rawBytes,
      uniqueBytesRead: counter.uniqueBytes,
      readCalls: counter.calls,
      bytesWritten,
      writeCalls,
      outputBytes,
      sourceDuration,
      outputDuration,
      requestedRemoved,
      actualRemoved,
      edgeError: removedPlan?.snapExtra
        ?? shrinkPlan?.edgeError
        ?? Math.abs((editPlan?.presentationDuration ?? outputDuration) - outputDuration),
      packetsCopied,
      packetsReencoded,
      reencodeSeconds: 0,
      heapPeak: heap.peak,
      warnings,
      windows: (shrinkPlan ?? removedPlan)?.windows ?? (editPlan?.windows.map((window) => ({
        packetStart: window.packetStart,
        packetEnd: window.packetEnd,
        outputStart: window.mediaStart,
      })) ?? []),
      headPacketBytes,
      headPacketHash,
      hiddenSeconds: editPlan?.hiddenSeconds ?? 0,
    };
  } finally {
    input.dispose();
  }
}

async function applyEditList(
  options: ExportOptions,
  moov: { data: Uint8Array; position: number } | null,
  spans: readonly { mediaStart: number; duration: number }[],
): Promise<void> {
  if (options.mode !== 'precise' || spans.length === 0) return;
  if (!moov) throw new ExportError('NO_MOOV', 'Muxer не отдал moov, edit list не записан.');
  const patched = patchMoovEditList(moov.data, spans);
  if (patched.length === moov.data.length) return;
  if (options.target instanceof BufferTarget && options.target.buffer) {
    const file = new Uint8Array(options.target.buffer);
    const next = replaceFileTail(file, moov.position, patched);
    const copy = new ArrayBuffer(next.byteLength);
    new Uint8Array(copy).set(next);
    options.target.buffer = copy;
    return;
  }
  if (!options.rewriteTail) {
    throw new ExportError(
      'EDIT_LIST',
      'Точный путь удлинил moov, а у приёмника нет записи по смещению. Экспортируйте в OPFS: там это делает sync handle.',
    );
  }
  await options.rewriteTail(moov.position, patched);
}

function timelineKept(timeline: Timeline): number {
  return timeline.keeps.reduce((sum, span) => sum + (span.sourceOut - span.sourceIn), 0);
}

async function prepareAudio(
  track: InputAudioTrack,
  warnings: string[],
): Promise<{ source: EncodedAudioPacketSource | null; sink: EncodedPacketSink | null; config: AudioDecoderConfig | null }> {
  const codec = await track.getCodec();
  if (!codec) {
    warnings.push('Аудиокодек не распознан, дорожка пропущена.');
    return { source: null, sink: null, config: null };
  }
  const config = await track.getDecoderConfig();
  if (!config) {
    warnings.push('Нет decoder config аудио, дорожка пропущена.');
    return { source: null, sink: null, config: null };
  }
  try {
    const source = new EncodedAudioPacketSource(codec as AudioCodec);
    return { source, sink: new EncodedPacketSink(track), config };
  } catch (error) {
    warnings.push(`Аудио ${codec} не добавлено в MP4: ${error instanceof Error ? error.message : String(error)}`);
    return { source: null, sink: null, config: null };
  }
}

interface CopyVideoArgs {
  sink: EncodedPacketSink;
  window: CopyWindow;
  trackEnd: number;
  videoSource: EncodedVideoPacketSource;
  videoConfig: VideoDecoderConfig;
  metaSent: () => boolean;
  markMeta: () => void;
  onPacket: (packet: EncodedPacketType) => void;
  onSample?: (sample: { sourceTime: number; mediaTime: number; duration: number }) => void;
  signal?: AbortSignal;
  counter: RangeCounter;
  bytesWritten: () => number;
  onProgress?: (progress: ExportProgress) => void;
}

async function copyVideoWindow(args: CopyVideoArgs): Promise<number> {
  const start = await args.sink.getKeyPacket(args.window.packetStart + TIME_EPS / 2);
  if (!start) throw new ExportError('NO_KEYFRAME', 'Окно copy-path не начинается с keyframe.');
  if (Math.abs(start.timestamp - args.window.packetStart) > 0.05) {
    throw new ExportError(
      'KEYFRAME_MISMATCH',
      `Ожидался keyframe на ${args.window.packetStart.toFixed(3)} с, найден ${start.timestamp.toFixed(3)} с.`,
    );
  }
  let end: EncodedPacket | null = null;
  if (args.window.packetEnd < args.trackEnd - 0.001) {
    end = await args.sink.getKeyPacket(args.window.packetEnd);
    if (end && Math.abs(end.timestamp - args.window.packetEnd) > 0.05) {
      end = await args.sink.getNextKeyPacket(end);
    }
  }
  const shift = args.window.outputStart - args.window.packetStart;
  let count = 0;
  let lastReport = 0;
  for await (const packet of args.sink.packets(start, end ?? undefined)) {
    throwIfAborted(args.signal);
    if (packet.timestamp < args.window.packetStart - TIME_EPS) continue;
    if (packet.timestamp >= args.window.packetEnd - TIME_EPS) continue;
    if (count === 0 && packet.type !== 'key') {
      throw new ExportError('OPEN_GOP', 'Первый пакет окна не ключевой. Такой поток copy-path не режет.');
    }
    const shifted = packet.clone({
      timestamp: packet.timestamp + shift,
      sequenceNumber: -1,
    });
    args.onPacket(packet);
    args.onSample?.({
      sourceTime: packet.timestamp,
      mediaTime: shifted.timestamp,
      duration: packet.duration,
    });
    if (!args.metaSent()) {
      await args.videoSource.add(shifted, { decoderConfig: args.videoConfig });
      args.markMeta();
    } else {
      await args.videoSource.add(shifted);
    }
    count += 1;
    const now = performance.now();
    if (now - lastReport > 150) {
      lastReport = now;
      args.onProgress?.({
        phase: 'video',
        packets: count,
        bytesRead: args.counter.rawBytes,
        bytesWritten: args.bytesWritten(),
      });
    }
  }
  return count;
}

interface CopyAudioArgs {
  sink: EncodedPacketSink;
  window: CopyWindow;
  source: EncodedAudioPacketSource;
  config: AudioDecoderConfig;
  metaSent: () => boolean;
  markMeta: () => void;
  signal?: AbortSignal;
}

async function copyAudioWindow(args: CopyAudioArgs): Promise<void> {
  let packet = await args.sink.getPacket(args.window.packetStart);
  if (packet && packet.timestamp < args.window.packetStart - TIME_EPS) {
    packet = await args.sink.getNextPacket(packet);
  }
  const shift = args.window.outputStart - args.window.packetStart;
  while (packet && packet.timestamp < args.window.packetEnd - TIME_EPS) {
    throwIfAborted(args.signal);
    const shifted = packet.clone({
      timestamp: Math.max(0, packet.timestamp + shift),
      sequenceNumber: -1,
    });
    if (!args.metaSent()) {
      await args.source.add(shifted, { decoderConfig: args.config });
      args.markMeta();
    } else {
      await args.source.add(shifted);
    }
    packet = await args.sink.getNextPacket(packet);
  }
}


function report(
  options: ExportOptions,
  phase: ExportProgress['phase'],
  packets: number,
  counter: RangeCounter,
  bytesWritten: number,
): void {
  options.onProgress?.({
    phase,
    packets,
    bytesRead: counter.rawBytes,
    bytesWritten,
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ExportError('ABORTED', 'Экспорт отменён.');
}

export function fnv1a(data: Uint8Array): number {
  let hash = 0x811c9dc5;
  const length = Math.min(data.length, 4096);
  for (let i = 0; i < length; i += 1) {
    hash ^= data[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export async function packetFingerprint(file: Blob, time: number): Promise<{ timestamp: number; hash: number; bytes: number } | null> {
  const input = new Input({ formats: ALL_FORMATS, source: createCountingSource(file, new RangeCounter()) });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) return null;
    const sink = new EncodedPacketSink(track);
    const packet = await sink.getPacket(time);
    if (!packet || packet.isMetadataOnly) return null;
    return { timestamp: packet.timestamp, hash: fnv1a(packet.data), bytes: packet.byteLength };
  } finally {
    input.dispose();
  }
}
