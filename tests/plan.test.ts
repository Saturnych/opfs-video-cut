import { describe, expect, it } from 'vitest';
import { cutRange, timelineFromSource } from '../src/lib/edl';
import { PlanError } from '../src/lib/errors';
import {
  firstKeyAtOrAfter,
  lastKeyAtOrBefore,
  normalizeKeyframes,
  planEditList,
  planPrecise,
  planShrink,
  sparseIndexForShrink,
  type KeyframeIndex,
} from '../src/lib/plan';

function keys(step: number, end: number): KeyframeIndex {
  const times: number[] = [];
  for (let time = 0; time < end - 1e-6; time += step) times.push(time);
  return normalizeKeyframes(times, end);
}

describe('keyframes and export plan', () => {
  it('режет ровно по keyframe без потери', () => {
    const index = keys(1, 12);
    const timeline = cutRange(timelineFromSource(12), 5, 7);
    const plan = planShrink(timeline, index);
    expect(plan.windows).toEqual([
      { packetStart: 0, packetEnd: 5, outputStart: 0 },
      { packetStart: 7, packetEnd: 12, outputStart: 5 },
    ]);
    expect(plan.actualRemoved).toBeCloseTo(2);
    expect(plan.edgeError).toBeCloseTo(0);
    expect(plan.snapLoss).toBeCloseTo(0);
  });

  it('сжимает разрез до границ GOP и честно считает лишние секунды', () => {
    const index = keys(2, 10);
    const timeline = cutRange(timelineFromSource(10), 4.5, 6.5);
    const plan = planShrink(timeline, index);
    expect(plan.windows).toEqual([
      { packetStart: 0, packetEnd: 4, outputStart: 0 },
      { packetStart: 8, packetEnd: 10, outputStart: 4 },
    ]);
    expect(plan.requestedRemoved).toBeCloseTo(2);
    expect(plan.snapLoss).toBeCloseTo(2);
    expect(plan.actualRemoved).toBeCloseTo(4);
    expect(plan.edgeError).toBeGreaterThan(0.4);
  });

  it('разреженный индекс даёт тот же shrink, что и полный', () => {
    const full = keys(1, 120);
    const timeline = cutRange(cutRange(timelineFromSource(120), 20.2, 30.8), 70.4, 80.1);
    const sparse = sparseIndexForShrink(full, timeline.keeps);
    expect(sparse.times.length).toBeLessThan(full.times.length / 2);
    expect(planShrink(timeline, sparse).windows).toEqual(planShrink(timeline, full).windows);
  });

  it('точный план копирует целые GOP и помечает только края', () => {
    const index = keys(1, 12);
    const timeline = cutRange(timelineFromSource(12), 5.5, 7.5);
    const plan = planPrecise(timeline, index);
    expect(plan.outputDuration).toBeCloseTo(10);
    expect(plan.reencodeSeconds).toBeCloseTo(1);
    expect(plan.copySeconds).toBeCloseTo(9);
    expect(plan.pieces.map((piece) => [piece.kind, piece.start, piece.end])).toEqual([
      ['copy', 0, 5],
      ['reencode', 5, 5.5],
      ['reencode', 7.5, 8],
      ['copy', 8, 12],
    ]);
  });

  it('точный edit list прячет только lead-in и не перекодирует', () => {
    const index = keys(1, 12);
    const timeline = cutRange(timelineFromSource(12), 5.5, 7.5);
    const plan = planEditList(timeline, index, false);
    expect(plan.presentationDuration).toBeCloseTo(10);
    expect(plan.hiddenSeconds).toBeCloseTo(0.5);
    expect(plan.windows.map((window) => [window.packetStart, window.packetEnd, window.presentSourceStart])).toEqual([
      [0, 5.5, 0],
      [7, 12, 7.5],
    ]);
    const withBFrames = planEditList(timeline, index, true);
    expect(withBFrames.presentationDuration).toBeCloseTo(10);
    expect(withBFrames.hiddenSeconds).toBeGreaterThan(plan.hiddenSeconds);
  });

  it('отказывается перекодировать GOP длиннее лимита', () => {
    const index = normalizeKeyframes([0], 600);
    const timeline = cutRange(timelineFromSource(600), 100, 110);
    expect(() => planPrecise(timeline, index, { maxReencodeSeconds: 30 })).toThrow(PlanError);
  });

  it('не выдумывает keyframe, если их нет', () => {
    expect(() => normalizeKeyframes([], 10)).toThrow(PlanError);
    const index = keys(1, 10);
    expect(lastKeyAtOrBefore(index.times, 4.2)).toBe(4);
    expect(firstKeyAtOrAfter(index.times, 4.2)).toBe(5);
    expect(firstKeyAtOrAfter(index.times, 4)).toBe(4);
  });
});
