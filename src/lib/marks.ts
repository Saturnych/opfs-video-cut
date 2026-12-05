/** Вход и выход на шкале исходника. Время в секундах исходника, не таймлайна. */

export interface MarkGeometry {
  inRatio: number | null;
  outRatio: number | null;
  spanLeft: number | null;
  spanWidth: number | null;
}

export function clampMark(time: number, duration: number): number | null {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || !(duration > 0)) return null;
  return Math.min(duration, Math.max(0, time));
}

/** Доли шкалы для меток. Одинаковые вход и выход полосу не рисуют. */
export function markGeometry(
  markIn: number | null,
  markOut: number | null,
  duration: number,
): MarkGeometry {
  if (!(duration > 0)) {
    return { inRatio: null, outRatio: null, spanLeft: null, spanWidth: null };
  }
  const inRatio = ratio(markIn, duration);
  const outRatio = ratio(markOut, duration);
  if (inRatio == null || outRatio == null || Math.abs(outRatio - inRatio) < 1e-6) {
    return { inRatio, outRatio, spanLeft: null, spanWidth: null };
  }
  const spanLeft = Math.min(inRatio, outRatio);
  return { inRatio, outRatio, spanLeft, spanWidth: Math.abs(outRatio - inRatio) };
}

function ratio(time: number | null, duration: number): number | null {
  if (time == null || !Number.isFinite(time)) return null;
  return Math.min(1, Math.max(0, time / duration));
}
