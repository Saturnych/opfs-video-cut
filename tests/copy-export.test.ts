import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BufferTarget, StreamTarget } from 'mediabunny';
import { beforeAll, describe, expect, it } from 'vitest';
import { cutMiddle, cutRange, timelineFromSource } from '../src/lib/edl';
import { PlanError } from '../src/lib/errors';
import { exportTimeline, packetFingerprint } from '../src/media/export-timeline';
import { inspectMedia } from '../src/media/inspect';

const fixtureDir = mkdtempSync(join(tmpdir(), 'nle-export-'));
const samplePath = join(fixtureDir, 'sample-12s.mp4');
const bframePath = join(fixtureDir, 'sample-bframes.mp4');

function ensureFixture(path: string, args: string[]): void {
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args, path], { stdio: 'inherit' });
}

function fileOf(path: string): File {
  const bytes = readFileSync(path);
  return new File([bytes], path.split('/').pop() || 'video.mp4', { type: 'video/mp4' });
}

function probeDuration(bytes: ArrayBuffer): number {
  const path = join(fixtureDir, `out-${Math.random().toString(16).slice(2)}.mp4`);
  writeFileSync(path, Buffer.from(bytes));
  const text = execFileSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'csv=p=0',
    path,
  ], { encoding: 'utf8' });
  execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-'], { stdio: 'ignore' });
  return Number(text.trim());
}

beforeAll(() => {
  ensureFixture(samplePath, [
    '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
    '-t', '12',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-bf', '0', '-g', '30', '-keyint_min', '30', '-sc_threshold', '0',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
  ]);
  ensureFixture(bframePath, [
    '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '8',
    '-c:v', 'libx264', '-preset', 'ultrafast',
    '-bf', '2', '-g', '30', '-keyint_min', '30', '-sc_threshold', '0',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
  ]);
});

describe('packet copy export', () => {
  it('открывает файл, не прочитывая его целиком', async () => {
    const file = fileOf(samplePath);
    const info = await inspectMedia(file);
    expect(info.duration).toBeGreaterThan(11.5);
    expect(info.video?.codec).toBe('avc');
    expect(info.audio?.codec).toBe('aac');
    expect(info.video?.hasBFrames).toBe(false);
    expect(info.uniqueBytesRead).toBeLessThan(file.size);
    expect(info.uniqueBytesRead).toBeGreaterThan(0);
  });

  it('вырезает 2 с ровно по keyframe и не перекодирует первый кадр', async () => {
    const source = fileOf(samplePath);
    const before = statSync(samplePath).size;
    const timeline = cutMiddle(timelineFromSource(12), 2);
    const target = new BufferTarget();
    const report = await exportTimeline({
      file: source,
      timeline,
      mode: 'shrink',
      target,
    });
    expect(statSync(samplePath).size).toBe(before);
    expect(report.packetsReencoded).toBe(0);
    expect(report.outputDuration).toBeCloseTo(10, 2);
    expect(report.actualRemoved).toBeCloseTo(2, 2);
    expect(report.packetsCopied).toBeGreaterThan(200);
    expect(report.uniqueBytesRead).toBeLessThan(source.size * 1.15);
    expect(report.readCalls).toBeGreaterThan(0);
    expect(report.writeCalls).toBeGreaterThan(0);
    expect(report.bytesRead).toBeGreaterThanOrEqual(report.uniqueBytesRead);
    expect(target.buffer).toBeTruthy();
    const duration = probeDuration(target.buffer!);
    expect(duration).toBeGreaterThan(9.7);
    expect(duration).toBeLessThan(10.4);
    const sourcePacket = await packetFingerprint(source, 1);
    const outputPacket = await packetFingerprint(new Blob([target.buffer!]), 1);
    expect(outputPacket?.hash).toBe(sourcePacket?.hash);
    expect(outputPacket?.bytes).toBe(sourcePacket?.bytes);
  });

  it('собирает тот же ролик через StreamTarget с записью по позиции', async () => {
    const source = fileOf(samplePath);
    const parts: { position: number; data: Uint8Array }[] = [];
    const stream = new WritableStream<{ type: 'write'; data: Uint8Array; position: number }>({
      write(chunk) {
        parts.push({ position: chunk.position, data: chunk.data.slice() });
      },
    });
    const target = new StreamTarget(stream, { chunked: true, chunkSize: 64 * 1024 });
    const report = await exportTimeline({
      file: source,
      timeline: cutMiddle(timelineFromSource(12), 2),
      mode: 'shrink',
      target,
    });
    expect(report.outputBytes).toBeGreaterThan(1000);
    let size = 0;
    for (const part of parts) size = Math.max(size, part.position + part.data.byteLength);
    const assembled = new Uint8Array(size);
    for (const part of parts) assembled.set(part.data, part.position);
    const duration = probeDuration(assembled.buffer);
    expect(duration).toBeGreaterThan(9.7);
    expect(duration).toBeLessThan(10.4);
  });

  it('на B-кадрах остаётся на границе GOP и файл декодируется', async () => {
    const source = fileOf(bframePath);
    const info = await inspectMedia(source);
    expect(info.video?.hasBFrames).toBe(true);
    const timeline = cutRange(timelineFromSource(info.duration), 3.4, 5.2);
    const target = new BufferTarget();
    const report = await exportTimeline({ file: source, timeline, mode: 'shrink', target });
    expect(report.packetsReencoded).toBe(0);
    expect(report.edgeError).toBeGreaterThan(0);
    expect(report.warnings.some((warning) => warning.includes('B-кадр'))).toBe(true);
    const duration = probeDuration(target.buffer!);
    expect(duration).toBeGreaterThan(4);
    expect(duration).toBeLessThan(info.duration);
  });

  it('точный путь прячет lead-in edit list и не перекодирует тело', async () => {
    const source = fileOf(samplePath);
    const target = new BufferTarget();
    const report = await exportTimeline({
      file: source,
      timeline: cutRange(timelineFromSource(12), 5.5, 7.5),
      mode: 'precise',
      target,
    });
    expect(report.packetsReencoded).toBe(0);
    expect(report.hiddenSeconds).toBeGreaterThan(0.4);
    expect(report.outputDuration).toBeGreaterThan(9.9);
    expect(report.outputDuration).toBeLessThan(10.1);
    expect(target.buffer).toBeTruthy();
    const duration = probeDuration(target.buffer!);
    expect(duration).toBeGreaterThan(9.85);
    expect(duration).toBeLessThan(10.15);
    const sourcePacket = await packetFingerprint(source, 1);
    const outputPacket = await packetFingerprint(new Blob([target.buffer!]), 1);
    expect(outputPacket?.hash).toBe(sourcePacket?.hash);
  });

  it('собирает только вырезанные 2 с и не переписывает исходник', async () => {
    const source = fileOf(samplePath);
    const before = statSync(samplePath).size;
    const target = new BufferTarget();
    const report = await exportTimeline({
      file: source,
      timeline: cutRange(timelineFromSource(12), 5, 7),
      mode: 'removed',
      target,
    });
    expect(statSync(samplePath).size).toBe(before);
    expect(report.mode).toBe('removed');
    expect(report.packetsReencoded).toBe(0);
    expect(report.outputDuration).toBeCloseTo(2, 2);
    expect(report.requestedRemoved).toBeCloseTo(2, 2);
    expect(target.buffer).toBeTruthy();
    const duration = probeDuration(target.buffer!);
    expect(duration).toBeGreaterThan(1.7);
    expect(duration).toBeLessThan(2.4);
    const sourcePacket = await packetFingerprint(source, 5);
    const outputPacket = await packetFingerprint(new Blob([target.buffer!]), 0);
    expect(outputPacket?.hash).toBe(sourcePacket?.hash);
    expect(outputPacket?.bytes).toBe(sourcePacket?.bytes);
  });

  it('вне keyframe copy-path удлиняет вырез и оставляет исходник на месте', async () => {
    const source = fileOf(samplePath);
    const before = statSync(samplePath).size;
    const target = new BufferTarget();
    const report = await exportTimeline({
      file: source,
      timeline: cutRange(timelineFromSource(12), 5.5, 7.5),
      mode: 'removed',
      target,
    });
    expect(statSync(samplePath).size).toBe(before);
    expect(report.packetsReencoded).toBe(0);
    expect(report.outputDuration).toBeGreaterThan(2.7);
    expect(report.outputDuration).toBeLessThan(3.4);
    expect(report.warnings.some((warning) => warning.includes('не на keyframe'))).toBe(true);
    const duration = probeDuration(target.buffer!);
    expect(duration).toBeGreaterThan(2.7);
    expect(duration).toBeLessThan(3.4);
  });

  it('две дырки попадают в hole, а остаток таймлайна экспортируется отдельно', async () => {
    const source = fileOf(samplePath);
    const before = statSync(samplePath).size;
    const timeline = cutRange(cutRange(timelineFromSource(12), 2, 4), 8, 10);
    const holeTarget = new BufferTarget();
    const hole = await exportTimeline({
      file: source,
      timeline,
      mode: 'removed',
      target: holeTarget,
    });
    expect(statSync(samplePath).size).toBe(before);
    expect(hole.packetsReencoded).toBe(0);
    expect(hole.requestedRemoved).toBeCloseTo(4, 2);
    expect(hole.outputDuration).toBeCloseTo(4, 2);
    expect(hole.windows).toEqual([
      { packetStart: 2, packetEnd: 4, outputStart: 0 },
      { packetStart: 8, packetEnd: 10, outputStart: 2 },
    ]);
    const holeFile = new Blob([holeTarget.buffer!]);
    const first = await packetFingerprint(holeFile, 0);
    const second = await packetFingerprint(holeFile, 2);
    expect(first?.hash).toBe((await packetFingerprint(source, 2))?.hash);
    expect(second?.hash).toBe((await packetFingerprint(source, 8))?.hash);
    const holeDuration = probeDuration(holeTarget.buffer!);
    expect(holeDuration).toBeGreaterThan(3.6);
    expect(holeDuration).toBeLessThan(4.4);

    const keepTarget = new BufferTarget();
    const keep = await exportTimeline({
      file: source,
      timeline,
      mode: 'shrink',
      target: keepTarget,
    });
    expect(statSync(samplePath).size).toBe(before);
    expect(keep.packetsReencoded).toBe(0);
    expect(keep.outputDuration).toBeCloseTo(8, 2);
    expect(keep.windows.map((window) => [window.packetStart, window.packetEnd])).toEqual([
      [0, 2],
      [4, 8],
      [10, 12],
    ]);
    const keepFile = new Blob([keepTarget.buffer!]);
    expect((await packetFingerprint(keepFile, 0))?.hash).toBe((await packetFingerprint(source, 0))?.hash);
    expect((await packetFingerprint(keepFile, 2))?.hash).toBe((await packetFingerprint(source, 4))?.hash);
  });

  it('без вырезки не пишет файл дырки', async () => {
    const source = fileOf(samplePath);
    const before = statSync(samplePath).size;
    const target = new BufferTarget();
    await expect(exportTimeline({
      file: source,
      timeline: timelineFromSource(12),
      mode: 'removed',
      target,
    })).rejects.toBeInstanceOf(PlanError);
    expect(statSync(samplePath).size).toBe(before);
    expect(target.buffer ?? null).toBeFalsy();
  });
});
