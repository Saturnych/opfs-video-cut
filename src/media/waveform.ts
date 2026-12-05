import { ALL_FORMATS, AudioSampleSink, Input } from 'mediabunny';
import {
  bucketPeaks,
  peakFromPlane,
  sampleTimestamps,
  WAVEFORM_SAMPLE_BUDGET,
} from '../lib/waveform';
import { RangeCounter } from '../lib/ranges';
import { createCountingSource } from './source';

export interface WaveformSample {
  /** Пики 0…1. Пустой массив — рисовать нечего (нет звука или отсчёт не вышел). */
  peaks: number[];
  hasAudio: boolean;
  /** Сколько пакетов реально декодировали. Не больше бюджета. */
  decoded: number;
  bytesRead: number;
}

/**
 * Короткая волна по редким пакетам звука.
 * Видео не декодируется. Звуковых пакетов не больше WAVEFORM_SAMPLE_BUDGET,
 * даже если файл на много гигабайт. Нет дорожки — пустой результат, не ошибка.
 */
export async function sampleWaveform(
  file: Blob,
  budget = WAVEFORM_SAMPLE_BUDGET,
): Promise<WaveformSample> {
  const counter = new RangeCounter();
  const input = new Input({
    formats: ALL_FORMATS,
    source: createCountingSource(file, counter),
  });
  try {
    const audio = await input.getPrimaryAudioTrack();
    if (!audio) {
      return { peaks: [], hasAudio: false, decoded: 0, bytesRead: counter.uniqueBytes };
    }
    const duration = await audio.computeDuration();
    if (!(duration > 0)) {
      return { peaks: [], hasAudio: true, decoded: 0, bytesRead: counter.uniqueBytes };
    }
    const times = sampleTimestamps(duration, budget);
    const sink = new AudioSampleSink(audio);
    const points: { time: number; peak: number }[] = [];
    let decoded = 0;
    let cursor = 0;
    try {
      for await (const sample of sink.samplesAtTimestamps(times)) {
        const time = times[cursor];
        cursor += 1;
        if (time == null) {
          sample?.close();
          continue;
        }
        if (!sample) continue;
        try {
          const frames = Math.min(sample.numberOfFrames, 2048);
          if (!(frames > 0)) continue;
          const bytes = sample.allocationSize({ planeIndex: 0, format: 'f32-planar', frameCount: frames });
          const plane = new Float32Array(Math.max(1, Math.floor(bytes / 4)));
          sample.copyTo(plane, { planeIndex: 0, format: 'f32-planar', frameCount: frames });
          points.push({ time, peak: peakFromPlane(plane) });
          decoded += 1;
        } finally {
          sample.close();
        }
      }
    } catch {
      // Декодера нет или пакет битый: пустая дорожка, файл при этом открыт.
    }
    if (decoded === 0) {
      return { peaks: [], hasAudio: true, decoded: 0, bytesRead: counter.uniqueBytes };
    }
    return {
      peaks: bucketPeaks(points, duration, times.length),
      hasAudio: true,
      decoded,
      bytesRead: counter.uniqueBytes,
    };
  } finally {
    input.dispose();
  }
}
