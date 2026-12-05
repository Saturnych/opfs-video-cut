import { ALL_FORMATS, EncodedPacketSink, Input } from 'mediabunny';
import { removedDuration, type Timeline } from '../lib/edl';
import {
  planEditList,
  planRemoved,
  planShrink,
  TIME_EPS,
  type EditListPlan,
  type RemovedPlan,
  type ShrinkPlan,
} from '../lib/plan';
import { PlanError } from '../lib/errors';
import { RangeCounter } from '../lib/ranges';
import { detectBFrames, listKeyframeTimes, probeShrinkIndex } from './keyframes';
import { createCountingSource } from './source';

export interface PlanDescription {
  shrink: ShrinkPlan | null;
  shrinkError: string | null;
  precise: EditListPlan | null;
  preciseError: string | null;
  removed: RemovedPlan | null;
  removedError: string | null;
  keyframeCount: number;
  /** PTS ключевых кадров. Нужен дешёвой перемотке, в отчёт не копируется целиком. */
  keyframeTimes: number[];
  indexMs: number;
  bytesRead: number;
  uniqueBytesRead: number;
}

/** Считает окна экспорта, не читая сжатые кадры. */
export async function describePlans(file: Blob, timeline: Timeline): Promise<PlanDescription> {
  const counter = new RangeCounter();
  const input = new Input({
    formats: ALL_FORMATS,
    source: createCountingSource(file, counter),
  });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) {
      return empty('В файле нет видеодорожки');
    }
    const end = await video.computeDuration({ metadataOnly: true });
    const sink = new EncodedPacketSink(video);
    const started = performance.now();
    const full = await listKeyframeTimes(sink, end);
    const indexMs = performance.now() - started;
    let shrink: ShrinkPlan | null = null;
    let shrinkError: string | null = null;
    try {
      const sparse = await probeShrinkIndex(sink, timeline, end);
      shrink = planShrink(timeline, sparse);
    } catch (error) {
      shrinkError = error instanceof Error ? error.message : String(error);
    }
    let hasBFrames = false;
    let precise: EditListPlan | null = null;
    let preciseError: string | null = null;
    try {
      hasBFrames = await detectBFrames(sink, end / 2);
      precise = planEditList(timeline, full, hasBFrames);
    } catch (error) {
      preciseError = error instanceof PlanError || error instanceof Error ? error.message : String(error);
    }
    let removed: RemovedPlan | null = null;
    let removedError: string | null = null;
    if (removedDuration(timeline) > TIME_EPS) {
      try {
        removed = planRemoved(timeline, full, { hasBFrames });
      } catch (error) {
        removedError = error instanceof Error ? error.message : String(error);
      }
    }
    return {
      shrink,
      shrinkError,
      precise,
      preciseError,
      removed,
      removedError,
      keyframeCount: full.times.length,
      keyframeTimes: full.times,
      indexMs,
      bytesRead: counter.rawBytes,
      uniqueBytesRead: counter.uniqueBytes,
    };
  } finally {
    input.dispose();
  }
}

function empty(message: string): PlanDescription {
  return {
    shrink: null,
    shrinkError: message,
    precise: null,
    preciseError: message,
    removed: null,
    removedError: message,
    keyframeCount: 0,
    keyframeTimes: [],
    indexMs: 0,
    bytesRead: 0,
    uniqueBytesRead: 0,
  };
}
