import { EncodedPacketSink } from 'mediabunny';
import { holes, type Timeline } from '../lib/edl';
import { TIME_EPS, normalizeKeyframes, type KeyframeIndex } from '../lib/plan';

const META = { metadataOnly: true } as const;

export async function lastKeyAtOrBeforeTime(sink: EncodedPacketSink, time: number): Promise<number | null> {
  const packet = await sink.getKeyPacket(time, META);
  return packet ? packet.timestamp : null;
}

export async function firstKeyAtOrAfterTime(sink: EncodedPacketSink, time: number): Promise<number | null> {
  const atOrBefore = await sink.getKeyPacket(time, META);
  if (!atOrBefore) {
    const first = await sink.getFirstKeyPacket(META);
    return first ? first.timestamp : null;
  }
  if (Math.abs(atOrBefore.timestamp - time) <= TIME_EPS || atOrBefore.timestamp >= time - TIME_EPS) {
    return atOrBefore.timestamp;
  }
  const next = await sink.getNextKeyPacket(atOrBefore, META);
  return next ? next.timestamp : null;
}

/** Достаточно для shrink: только keyframe на границах сохраняемых кусков. */
export async function probeShrinkIndex(
  sink: EncodedPacketSink,
  timeline: Timeline,
  end: number,
): Promise<KeyframeIndex> {
  const times: number[] = [];
  const push = (time: number | null) => {
    if (time == null || !Number.isFinite(time)) return;
    if (times.every((existing) => Math.abs(existing - time) > TIME_EPS)) times.push(time);
  };
  const first = await sink.getFirstKeyPacket(META);
  push(first ? first.timestamp : null);
  for (const keep of timeline.keeps) {
    push(await firstKeyAtOrAfterTime(sink, keep.sourceIn));
    push(await lastKeyAtOrBeforeTime(sink, keep.sourceOut));
  }
  return normalizeKeyframes(times, end);
}

/** Достаточно для выреза: keyframe на границах дырки, не весь индекс. */
export async function probeRemovedIndex(
  sink: EncodedPacketSink,
  timeline: Timeline,
  end: number,
): Promise<KeyframeIndex> {
  const times: number[] = [];
  const push = (time: number | null) => {
    if (time == null || !Number.isFinite(time)) return;
    if (times.every((existing) => Math.abs(existing - time) > TIME_EPS)) times.push(time);
  };
  const first = await sink.getFirstKeyPacket(META);
  push(first ? first.timestamp : null);
  for (const hole of holes(timeline)) {
    push(await lastKeyAtOrBeforeTime(sink, hole.sourceIn));
    if (hole.sourceOut < end - TIME_EPS) push(await firstKeyAtOrAfterTime(sink, hole.sourceOut));
  }
  return normalizeKeyframes(times, end);
}

/** Полный список PTS ключевых кадров. Читает метаданные пакетов, не их сжатые байты. */
export async function listKeyframeTimes(sink: EncodedPacketSink, end: number): Promise<KeyframeIndex> {
  const times: number[] = [];
  let packet = await sink.getFirstKeyPacket(META);
  let guard = 0;
  while (packet) {
    const time = packet.timestamp;
    if (time < end - TIME_EPS && (times.length === 0 || time - times[times.length - 1] > TIME_EPS)) {
      times.push(time);
    }
    packet = await sink.getNextKeyPacket(packet, META);
    guard += 1;
    if (guard > 2_000_000) {
      throw new Error('Слишком много keyframe, индекс оборван на двух миллионах');
    }
  }
  return normalizeKeyframes(times, end);
}

/** Короткий проход в порядке декодирования: падение PTS означает B-кадры. */
export async function detectBFrames(sink: EncodedPacketSink, around: number): Promise<boolean> {
  let packet = await sink.getKeyPacket(Math.max(0, around), META);
  if (!packet) packet = await sink.getFirstKeyPacket(META);
  let previous = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < 90 && packet; i += 1) {
    if (packet.timestamp < previous - TIME_EPS) return true;
    previous = packet.timestamp;
    packet = await sink.getNextPacket(packet, META);
  }
  return false;
}
