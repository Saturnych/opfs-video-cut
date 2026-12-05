import { describe, expect, it } from 'vitest';
import { cutRange, timelineFromSource } from '../src/lib/edl';
import { PlanError } from '../src/lib/errors';
import {
  GOP_FRAME_BUDGET_CAP_BYTES,
  GOP_FRAME_BUDGET_UNKNOWN_BYTES,
  decodedGopBytes,
  deviceMemoryGibFrom,
  frameDecodeBudgetBytes,
  refuseGopFrames,
} from '../src/lib/frame-budget';
import { normalizeKeyframes, planPrecise, preciseFrameRefusal, type KeyframeIndex } from '../src/lib/plan';

function keys(step: number, end: number): KeyframeIndex {
  const times: number[] = [];
  for (let time = 0; time < end - 1e-6; time += step) times.push(time);
  return normalizeKeyframes(times, end);
}

describe('gop frame budget', () => {
  it('считает кадры как ширина × высота × байт на пиксель × кадры × 1.1', () => {
    expect(decodedGopBytes(3840, 2160, 1.5, 240)).toBeCloseTo(3840 * 2160 * 1.5 * 240 * 1.1);
  });

  it('бюджет — четверть RAM и не больше 4 ГиБ, а не оба порога сразу', () => {
    expect(frameDecodeBudgetBytes(8)).toBe(2 * 1024 ** 3);
    expect(frameDecodeBudgetBytes(64)).toBe(GOP_FRAME_BUDGET_CAP_BYTES);
    expect(frameDecodeBudgetBytes(16)).toBe(GOP_FRAME_BUDGET_CAP_BYTES);

    const threeGib = (3 * 1024 ** 3) / 1.1;
    const overQuarter = refuseGopFrames({
      width: 1,
      height: 1,
      bytesPerPixel: 1,
      frameCount: threeGib,
      deviceMemoryGib: 8,
    });
    expect(overQuarter).not.toBeNull();
    expect(overQuarter?.budget).toBe(2 * 1024 ** 3);

    const underCap = refuseGopFrames({
      width: 1,
      height: 1,
      bytesPerPixel: 1,
      frameCount: threeGib,
      deviceMemoryGib: 64,
    });
    expect(underCap).toBeNull();

    const fiveGib = (5 * 1024 ** 3) / 1.1;
    expect(refuseGopFrames({
      width: 1,
      height: 1,
      bytesPerPixel: 1,
      frameCount: fiveGib,
      deviceMemoryGib: 128,
    })?.budget).toBe(GOP_FRAME_BUDGET_CAP_BYTES);
  });

  it('без deviceMemory держит вкладку в 512 МиБ', () => {
    expect(frameDecodeBudgetBytes(null)).toBe(GOP_FRAME_BUDGET_UNKNOWN_BYTES);
    expect(frameDecodeBudgetBytes(undefined)).toBe(GOP_FRAME_BUDGET_UNKNOWN_BYTES);
    expect(frameDecodeBudgetBytes(Number.NaN)).toBe(GOP_FRAME_BUDGET_UNKNOWN_BYTES);
    expect(frameDecodeBudgetBytes(0)).toBe(GOP_FRAME_BUDGET_UNKNOWN_BYTES);
    expect(frameDecodeBudgetBytes(-4)).toBe(GOP_FRAME_BUDGET_UNKNOWN_BYTES);
    expect(deviceMemoryGibFrom(undefined)).toBeNull();
    expect(deviceMemoryGibFrom({ deviceMemory: 0 })).toBeNull();
    expect(deviceMemoryGibFrom({ deviceMemory: 8 })).toBe(8);

    const budget = frameDecodeBudgetBytes(null);
    expect(refuseGopFrames({
      width: 1,
      height: 1,
      bytesPerPixel: 1,
      frameCount: budget / 1.1,
      deviceMemoryGib: null,
    })).toBeNull();
    const over = refuseGopFrames({
      width: 1,
      height: 1,
      bytesPerPixel: 1,
      frameCount: budget / 1.1 + 1,
      deviceMemoryGib: null,
    });
    expect(over).not.toBeNull();
    expect(over?.message).toContain('не запускается');
  });

  it('до декодирования края отказывается, если GOP не влезает', () => {
    const index = keys(1, 12);
    const timeline = cutRange(timelineFromSource(12), 5.5, 7.5);
    const frames = {
      width: 3840,
      height: 2160,
      bytesPerPixel: 1.5,
      frameRate: 60,
      deviceMemoryGib: null,
    };
    expect(preciseFrameRefusal(timeline, index, frames)).toMatch(/не запускается/);
    try {
      planPrecise(timeline, index, { frames });
      expect.fail('план должен отказаться');
    } catch (error) {
      expect(error).toBeInstanceOf(PlanError);
      expect((error as PlanError).code).toBe('FRAMES_EXCEED_BUDGET');
    }
  });

  it('не отказывает, если край на keyframe или кадры влезают в четверть RAM', () => {
    const index = keys(1, 12);
    const onKey = cutRange(timelineFromSource(12), 5, 7);
    const huge = {
      width: 7680,
      height: 4320,
      bytesPerPixel: 4,
      frameRate: 120,
      deviceMemoryGib: null,
    };
    expect(preciseFrameRefusal(onKey, index, huge)).toBeNull();
    expect(planPrecise(onKey, index, { frames: huge }).reencodeSeconds).toBeCloseTo(0);

    const split = cutRange(timelineFromSource(12), 5.5, 7.5);
    const small = {
      width: 320,
      height: 240,
      bytesPerPixel: 1.5,
      frameRate: 30,
      deviceMemoryGib: 8,
    };
    expect(preciseFrameRefusal(split, index, small)).toBeNull();
    expect(planPrecise(split, index, { frames: small }).reencodeSeconds).toBeGreaterThan(0);
  });
});
