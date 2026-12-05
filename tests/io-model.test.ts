import { describe, expect, it } from 'vitest';
import { modelShrinkExport, modelSyncMidWrite, modelWritableKeepExisting } from '../src/lib/io-model';
import { RangeCounter } from '../src/lib/ranges';

describe('I/O model', () => {
  it('оценивает mid-write в 5 КБ независимо от размера файла', () => {
    const small = modelSyncMidWrite(32 * 1024 * 1024, 5120);
    const huge = modelSyncMidWrite(10 * 1024 * 1024 * 1024, 5120);
    expect(small.bytesWritten).toBe(5120);
    expect(huge.bytesWritten).toBe(5120);
    expect(small.bytesRead).toBe(0);
    expect(huge.scalesWithFileSize).toBe(false);
    expect(huge.ramBytes).toBeLessThan(1024 * 1024);
  });

  it('помечает keepExistingData как операцию размером с файл', () => {
    const model = modelWritableKeepExisting(10 * 1024 * 1024 * 1024, 5120);
    expect(model.scalesWithFileSize).toBe(true);
    expect(model.bytesRead).toBe(10 * 1024 * 1024 * 1024);
    expect(model.bytesWritten).toBeGreaterThan(model.bytesRead);
  });

  it('для вырезки 10 с из часа оценивает копирование почти всего файла, но не декодирование в RAM', () => {
    const fileBytes = 8 * 1024 * 1024 * 1024;
    const model = modelShrinkExport(fileBytes, 3600, [
      { packetStart: 0, packetEnd: 1795 },
      { packetStart: 1805, packetEnd: 3600 },
    ]);
    expect(model.bytesRead).toBeGreaterThan(fileBytes * 0.9);
    expect(model.bytesRead).toBeLessThan(fileBytes * 1.05);
    expect(model.ramBytes).toBeLessThan(64 * 1024 * 1024);
  });

  it('склеивает перекрывающиеся диапазоны и считает сырые повторы отдельно', () => {
    const counter = new RangeCounter();
    counter.add(0, 100);
    counter.add(50, 150);
    counter.add(150, 200);
    counter.add(0, 10);
    expect(counter.uniqueBytes).toBe(200);
    expect(counter.rawBytes).toBe(260);
    expect(counter.calls).toBe(4);
  });
});
