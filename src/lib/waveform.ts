/** Короткая волна: фиксированное число отсчётов, не декод всего ролика. */

export const WAVEFORM_BUCKETS = 64;

/** Сколько пакетов звука вообще можно декодировать. Часы видео сюда не входят. */
export const WAVEFORM_SAMPLE_BUDGET = 64;

/**
 * Равномерные метки строго внутри ролика.
 * Число меток не растёт вместе с длительностью: у многочасового файла их столько же.
 */
export function sampleTimestamps(duration: number, count: number): number[] {
  if (!Number.isFinite(duration) || !(duration > 0) || !Number.isFinite(count) || !(count >= 1)) return [];
  const n = Math.min(WAVEFORM_SAMPLE_BUDGET, Math.floor(count));
  const times: number[] = [];
  for (let i = 0; i < n; i += 1) {
    times.push(((i + 0.5) / n) * duration);
  }
  return times;
}

/** Пик одной плоскости PCM, 0…1. Тишина и пустой буфер дают 0. */
export function peakFromPlane(samples: ArrayLike<number>): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = samples[i];
    if (!Number.isFinite(value)) continue;
    peak = Math.max(peak, Math.abs(value));
  }
  return Math.min(1, peak);
}

/**
 * Раскладывает измеренные пики по корзинам шкалы.
 * Время — запрошенная метка, не случайный PTS пакета, чтобы соседние отсчёты не схлопывались.
 */
export function bucketPeaks(
  points: readonly { time: number; peak: number }[],
  duration: number,
  buckets: number,
): number[] {
  const width = Math.max(0, Math.floor(buckets));
  const result = new Array<number>(width).fill(0);
  if (!(duration > 0) || width === 0) return result;
  for (const point of points) {
    if (!Number.isFinite(point.time) || !Number.isFinite(point.peak)) continue;
    const index = Math.min(width - 1, Math.max(0, Math.floor((point.time / duration) * width)));
    result[index] = Math.max(result[index], Math.min(1, Math.max(0, point.peak)));
  }
  return result;
}

/** Делит на самый громкий отсчёт, чтобы тихий ролик не схлопывался в линию. Тишина остаётся нулями. */
export function normalizePeaks(peaks: readonly number[]): number[] {
  let max = 0;
  for (const peak of peaks) {
    if (Number.isFinite(peak) && peak > max) max = peak;
  }
  if (!(max > 0)) return peaks.map((peak) => (Number.isFinite(peak) ? peak : 0));
  return peaks.map((peak) => (Number.isFinite(peak) && peak > 0 ? peak / max : 0));
}
