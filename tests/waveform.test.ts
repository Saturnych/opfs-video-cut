import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bucketPeaks,
  normalizePeaks,
  peakFromPlane,
  sampleTimestamps,
  WAVEFORM_BUCKETS,
  WAVEFORM_SAMPLE_BUDGET,
} from '../src/lib/waveform';
import { sampleWaveform } from '../src/media/waveform';

const fixtureDir = mkdtempSync(join(tmpdir(), 'nle-wave-'));

function fileOf(path: string): File {
  const bytes = readFileSync(path);
  return new File([bytes], path.split('/').pop() || 'video.mp4', { type: 'video/mp4' });
}

describe('короткая волна', () => {
  it('не размножает отсчёты вместе с длительностью', () => {
    expect(WAVEFORM_BUCKETS).toBe(WAVEFORM_SAMPLE_BUDGET);
    const hour = sampleTimestamps(3 * 60 * 60, 10_000);
    const clip = sampleTimestamps(12, WAVEFORM_SAMPLE_BUDGET);
    expect(hour).toHaveLength(WAVEFORM_SAMPLE_BUDGET);
    expect(clip).toHaveLength(WAVEFORM_SAMPLE_BUDGET);
    expect(hour[0]).toBeGreaterThan(0);
    expect(hour[hour.length - 1]).toBeLessThan(3 * 60 * 60);
    for (let i = 1; i < hour.length; i += 1) expect(hour[i]).toBeGreaterThan(hour[i - 1]);
  });

  it('кладёт пик в свою корзину и не выходит за 0…1', () => {
    expect(peakFromPlane([])).toBe(0);
    expect(peakFromPlane([0, -0.5, 0.25])).toBeCloseTo(0.5);
    expect(peakFromPlane([4])).toBe(1);
    const peaks = bucketPeaks(
      [{ time: 1, peak: 0.2 }, { time: 1.1, peak: 0.8 }, { time: 9, peak: 0.4 }],
      10,
      10,
    );
    expect(peaks).toHaveLength(10);
    expect(peaks[1]).toBeCloseTo(0.8);
    expect(peaks[9]).toBeCloseTo(0.4);
    expect(peaks[0]).toBe(0);
    expect(normalizePeaks([0, 0.25, 0.5])).toEqual([0, 0.5, 1]);
    expect(normalizePeaks([0, 0])).toEqual([0, 0]);
  });

  it('без звука отдаёт пустую дорожку и не читает файл целиком', async () => {
    const path = join(fixtureDir, 'silent.mp4');
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=30',
      '-t', '2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-an',
      path,
    ], { stdio: 'inherit' });
    const file = fileOf(path);
    const result = await sampleWaveform(file, 8);
    expect(result.hasAudio).toBe(false);
    expect(result.peaks).toEqual([]);
    expect(result.decoded).toBe(0);
    expect(result.bytesRead).toBeGreaterThan(0);
    expect(result.bytesRead).toBeLessThanOrEqual(file.size);
  });

  it('звук семплирует не больше бюджета, видео целиком не декодирует', async () => {
    const path = join(fixtureDir, 'tone.mp4');
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '4',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k',
      path,
    ], { stdio: 'inherit' });
    const file = fileOf(path);
    const budget = 8;
    const result = await sampleWaveform(file, budget);
    expect(result.hasAudio).toBe(true);
    expect(result.decoded).toBeLessThanOrEqual(budget);
    expect(result.bytesRead).toBeLessThanOrEqual(file.size);
    const decoder = (globalThis as { AudioDecoder?: unknown }).AudioDecoder;
    if (decoder == null) {
      expect(result.decoded).toBe(0);
      expect(result.peaks).toEqual([]);
      return;
    }
    expect(result.decoded).toBeGreaterThan(0);
    expect(result.peaks).toHaveLength(budget);
    expect(Math.max(...result.peaks)).toBeGreaterThan(0);
  });
});
