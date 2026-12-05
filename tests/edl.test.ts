import { describe, expect, it } from 'vitest';
import {
  cloneTimeline,
  cutMiddle,
  cutRange,
  holes,
  mapSourceToTimeline,
  mapTimelineToSource,
  removedDuration,
  timelineDuration,
  timelineFromSource,
} from '../src/lib/edl';
import { decidePlayback } from '../src/lib/preview';

describe('EDL', () => {
  it('строит таймлайн на весь исходник и не мутирует его при вырезке', () => {
    const timeline = timelineFromSource(100);
    const cut = cutMiddle(timeline, 10);
    expect(timelineDuration(timeline)).toBe(100);
    expect(timeline.keeps).toEqual([{ sourceIn: 0, sourceOut: 100 }]);
    expect(cut).not.toBe(timeline);
    expect(timelineDuration(cut)).toBeCloseTo(90);
    expect(holes(cut)).toEqual([{ sourceIn: 45, sourceOut: 55 }]);
    expect(removedDuration(cut)).toBeCloseTo(10);
  });

  it('вырезает середину длинного файла за доли миллисекунды', () => {
    const timeline = timelineFromSource(3 * 60 * 60);
    const started = performance.now();
    let current = timeline;
    for (let i = 0; i < 1000; i += 1) current = cutMiddle(timeline, 10);
    const perCall = (performance.now() - started) / 1000;
    expect(perCall).toBeLessThan(1);
    expect(timelineDuration(current)).toBeCloseTo(timeline.sourceDuration - 10, 5);
    expect(mapTimelineToSource(current, 0)).toBeCloseTo(0);
    const afterHole = mapTimelineToSource(current, (timeline.sourceDuration - 10) / 2);
    expect(afterHole).toBeGreaterThan(timeline.sourceDuration / 2);
  });

  it('пропускает дырку при переводе времени', () => {
    const timeline = cutRange(timelineFromSource(20), 8, 12);
    expect(mapTimelineToSource(timeline, 8)).toBeCloseTo(12);
    expect(mapSourceToTimeline(timeline, 9)).toBeNull();
    expect(mapSourceToTimeline(timeline, 12)).toBeCloseTo(8);
    expect(mapSourceToTimeline(timeline, 20)).toBeCloseTo(16);
  });

  it('режет произвольный диапазон, в том числе у краёв и повторно', () => {
    let timeline = cutRange(timelineFromSource(30), 25, 40);
    expect(holes(timeline)).toEqual([{ sourceIn: 25, sourceOut: 30 }]);
    timeline = cutRange(timeline, 0, 2);
    expect(timeline.keeps[0]).toEqual({ sourceIn: 2, sourceOut: 25 });
    timeline = cutRange(timeline, 10, 12);
    expect(timeline.keeps).toEqual([
      { sourceIn: 2, sourceOut: 10 },
      { sourceIn: 12, sourceOut: 25 },
    ]);
    expect(cloneTimeline(timeline).keeps).not.toBe(timeline.keeps);
  });

  it('пустой вырез и отрицательная длина не портят лист', () => {
    const timeline = timelineFromSource(10);
    expect(cutRange(timeline, 4, 4)).toEqual(timeline);
    expect(() => cutMiddle(timeline, 0)).toThrow(RangeError);
    expect(timelineDuration(cutMiddle(timeline, 50))).toBeCloseTo(0);
  });

  it('во время проигрывания перескакивает дырку и останавливается в конце', () => {
    const timeline = cutRange(timelineFromSource(20), 5, 15);
    expect(decidePlayback(timeline, 4.99, 0.05).seekTo).toBeCloseTo(15);
    expect(decidePlayback(timeline, 4, 0.05)).toMatchObject({ seekTo: null, ended: false });
    expect(decidePlayback(timeline, 9).seekTo).toBeCloseTo(15);
    expect(decidePlayback(timeline, 19.99, 0.05).ended).toBe(true);
  });
});
