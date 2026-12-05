import { describe, expect, it } from 'vitest';
import { cutMiddle, cutRange, timelineFromSource } from '../src/lib/edl';
import { PlanError } from '../src/lib/errors';
import {
  firstKeyAtOrAfter,
  lastKeyAtOrBefore,
  NOTHING_REMOVED_MESSAGE,
  normalizeKeyframes,
  planEditList,
  planPrecise,
  planRemoved,
  planShrink,
  sparseIndexForRemoved,
  sparseIndexForShrink,
  type CopyWindow,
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

describe('removed range plan', () => {
  it('на keyframe отдаёт ровно дырку и не трогает план остатка', () => {
    const index = keys(1, 12);
    const timeline = cutRange(timelineFromSource(12), 5, 7);
    const removed = planRemoved(timeline, index);
    const shrink = planShrink(timeline, index);
    expect(removed.windows).toEqual([
      { packetStart: 5, packetEnd: 7, outputStart: 0 },
    ]);
    expect(removed.requestedRemoved).toBeCloseTo(2);
    expect(removed.snapExtra).toBeCloseTo(0);
    expect(removed.outputDuration).toBeCloseTo(2);
    expect(removed.warnings).toEqual([]);
    expect(shrink.windows).toEqual([
      { packetStart: 0, packetEnd: 5, outputStart: 0 },
      { packetStart: 7, packetEnd: 12, outputStart: 5 },
    ]);
    expect(gaps(12, shrink.windows)).toEqual([[5, 7]]);
  });

  it('вне keyframe удлиняет дырку до GOP, как shrink укорачивает остаток', () => {
    const index = keys(2, 10);
    const timeline = cutRange(timelineFromSource(10), 4.5, 6.5);
    const removed = planRemoved(timeline, index);
    const shrink = planShrink(timeline, index);
    expect(removed.windows).toEqual([
      { packetStart: 4, packetEnd: 8, outputStart: 0 },
    ]);
    expect(removed.requestedRemoved).toBeCloseTo(2);
    expect(removed.snapExtra).toBeCloseTo(2);
    expect(removed.outputDuration).toBeCloseTo(4);
    expect(removed.warnings.some((warning) => warning.includes('не на keyframe'))).toBe(true);
    expect(gaps(10, shrink.windows)).toEqual([[4, 8]]);
  });

  it('без вырезки не отдаёт пустой план и не отдаёт весь файл', () => {
    const index = keys(1, 12);
    const timeline = timelineFromSource(12);
    expect(removedDurationOf(timeline)).toBe(0);
    let thrown: unknown;
    try {
      planRemoved(timeline, index);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PlanError);
    expect((thrown as PlanError).code).toBe('NOTHING_REMOVED');
    expect((thrown as PlanError).message).toBe(NOTHING_REMOVED_MESSAGE);
  });

  it('целиком вырезанный ролик — это дырка, а не отказ', () => {
    const index = keys(1, 10);
    const timeline = cutMiddle(timelineFromSource(10), 10);
    expect(timeline.keeps).toEqual([]);
    const plan = planRemoved(timeline, index);
    expect(plan.windows).toEqual([{ packetStart: 0, packetEnd: 10, outputStart: 0 }]);
    expect(plan.snapExtra).toBeCloseTo(0);
  });

  it('склеивает соседние дырки, которые попали в один GOP', () => {
    const index = keys(2, 10);
    const timeline = cutRange(cutRange(timelineFromSource(10), 2.2, 3), 3.2, 3.8);
    const plan = planRemoved(timeline, index);
    expect(plan.windows).toEqual([{ packetStart: 2, packetEnd: 4, outputStart: 0 }]);
    expect(plan.outputDuration).toBeCloseTo(2);
    expect(plan.requestedRemoved).toBeCloseTo(1.4);
  });

  it('держит несколько дырок отдельными окнами', () => {
    const index = keys(1, 20);
    const timeline = cutRange(cutRange(timelineFromSource(20), 2, 4), 10.2, 11.2);
    const plan = planRemoved(timeline, index);
    expect(plan.windows).toEqual([
      { packetStart: 2, packetEnd: 4, outputStart: 0 },
      { packetStart: 10, packetEnd: 12, outputStart: 2 },
    ]);
    expect(plan.warnings.some((warning) => warning.includes('10.200'))).toBe(true);
  });

  it('разреженный индекс даёт тот же вырез, что и полный', () => {
    const full = keys(1, 120);
    const timeline = cutRange(cutRange(timelineFromSource(120), 20.2, 30.8), 70.4, 80.1);
    const sparse = sparseIndexForRemoved(full, timeline);
    expect(sparse.times.length).toBeLessThan(full.times.length / 2);
    expect(planRemoved(timeline, sparse).windows).toEqual(planRemoved(timeline, full).windows);
  });

  it('вместе со shrink покрывает ролик без перекрытия', () => {
    const index = keys(1, 30);
    const timeline = cutRange(cutRange(timelineFromSource(30), 4.2, 9.8), 20, 21);
    const shrink = planShrink(timeline, index);
    const removed = planRemoved(timeline, index);
    const all = [...shrink.windows, ...removed.windows].sort((a, b) => a.packetStart - b.packetStart);
    expect(all[0].packetStart).toBeCloseTo(0);
    expect(all[all.length - 1].packetEnd).toBeCloseTo(30);
    for (let i = 1; i < all.length; i += 1) {
      expect(all[i].packetStart).toBeCloseTo(all[i - 1].packetEnd);
    }
  });

  it('длинный GOP забирает дырку до границы keyframe и говорит об этом', () => {
    const index = normalizeKeyframes([0], 10);
    const timeline = cutRange(timelineFromSource(10), 4, 5);
    const plan = planRemoved(timeline, index);
    expect(plan.windows).toEqual([{ packetStart: 0, packetEnd: 10, outputStart: 0 }]);
    expect(plan.requestedRemoved).toBeCloseTo(1);
    expect(plan.snapExtra).toBeCloseTo(9);
    expect(plan.warnings.some((warning) => warning.includes('не на keyframe'))).toBe(true);
  });

  it('стартует с первого keyframe, если дырка началась раньше него', () => {
    const index = normalizeKeyframes([1, 2, 3], 4);
    const timeline = cutRange(timelineFromSource(4), 0.2, 1.5);
    const plan = planRemoved(timeline, index);
    expect(plan.windows).toEqual([{ packetStart: 1, packetEnd: 2, outputStart: 0 }]);
  });

  it('дырку целиком раньше первого keyframe не превращает в файл', () => {
    const index = normalizeKeyframes([1, 2, 3], 4);
    const timeline = cutRange(timelineFromSource(4), 0.1, 0.4);
    expect(() => planRemoved(timeline, index)).toThrow(PlanError);
  });

  it('помечает B-кадры той же фразой, что copy-path остатка', () => {
    const index = keys(1, 12);
    const plan = planRemoved(cutRange(timelineFromSource(12), 5, 7), index, { hasBFrames: true });
    expect(plan.warnings).toEqual([
      'В файле есть B-кадры. Copy-path режет только по keyframe и не является покадровым.',
    ]);
  });
});

function removedDurationOf(timeline: { sourceDuration: number; keeps: { sourceIn: number; sourceOut: number }[] }): number {
  const kept = timeline.keeps.reduce((sum, span) => sum + (span.sourceOut - span.sourceIn), 0);
  return timeline.sourceDuration - kept;
}

function gaps(end: number, windows: readonly CopyWindow[]): [number, number][] {
  const sorted = windows.slice().sort((a, b) => a.packetStart - b.packetStart);
  const result: [number, number][] = [];
  let cursor = 0;
  for (const window of sorted) {
    if (window.packetStart > cursor + 1e-4) result.push([cursor, window.packetStart]);
    cursor = Math.max(cursor, window.packetEnd);
  }
  if (end > cursor + 1e-4) result.push([cursor, end]);
  return result;
}
