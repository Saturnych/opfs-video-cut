/**
 * Неразрушающий монтажный лист.
 * Хранит только отрезки исходника, которые остаются на таймлайне.
 * Исходный файл не читается и не меняется.
 */

export interface KeepSpan {
  /** Начало в исходнике, секунды, включительно. */
  sourceIn: number;
  /** Конец в исходнике, секунды, не включая. */
  sourceOut: number;
}

export interface Timeline {
  sourceDuration: number;
  keeps: KeepSpan[];
}

const EPS = 1e-6;

export function timelineFromSource(duration: number): Timeline {
  if (!Number.isFinite(duration) || !(duration > 0)) {
    throw new RangeError('Длительность источника должна быть конечным числом больше нуля');
  }
  return { sourceDuration: duration, keeps: [{ sourceIn: 0, sourceOut: duration }] };
}

export function cloneTimeline(timeline: Timeline): Timeline {
  return {
    sourceDuration: timeline.sourceDuration,
    keeps: timeline.keeps.map((span) => ({ sourceIn: span.sourceIn, sourceOut: span.sourceOut })),
  };
}

export function timelineDuration(timeline: Timeline): number {
  let total = 0;
  for (const span of timeline.keeps) total += span.sourceOut - span.sourceIn;
  return total;
}

/** Дырки исходника: то, что таймлайн больше не показывает. */
export function holes(timeline: Timeline): KeepSpan[] {
  const result: KeepSpan[] = [];
  let cursor = 0;
  for (const span of timeline.keeps) {
    if (span.sourceIn > cursor + EPS) {
      result.push({ sourceIn: cursor, sourceOut: span.sourceIn });
    }
    cursor = span.sourceOut;
  }
  if (timeline.sourceDuration > cursor + EPS) {
    result.push({ sourceIn: cursor, sourceOut: timeline.sourceDuration });
  }
  return result;
}

export function removedDuration(timeline: Timeline): number {
  return timeline.sourceDuration - timelineDuration(timeline);
}

/**
 * Удаляет из таймлайна пересечение с [cutIn, cutOut).
 * Возвращает новый объект. Предыдущий таймлайн не меняется.
 */
export function cutRange(timeline: Timeline, cutIn: number, cutOut: number): Timeline {
  const start = Math.max(0, Math.min(cutIn, cutOut));
  const end = Math.min(timeline.sourceDuration, Math.max(cutIn, cutOut));
  if (!(end > start + EPS)) return cloneTimeline(timeline);

  const keeps: KeepSpan[] = [];
  for (const span of timeline.keeps) {
    if (span.sourceOut <= start + EPS || span.sourceIn >= end - EPS) {
      keeps.push({ sourceIn: span.sourceIn, sourceOut: span.sourceOut });
      continue;
    }
    if (span.sourceIn < start - EPS) {
      keeps.push({ sourceIn: span.sourceIn, sourceOut: Math.min(span.sourceOut, start) });
    }
    if (span.sourceOut > end + EPS) {
      keeps.push({ sourceIn: Math.max(span.sourceIn, end), sourceOut: span.sourceOut });
    }
  }
  return { sourceDuration: timeline.sourceDuration, keeps };
}

/**
 * Вырезает `seconds` из середины текущего таймлайна (не из «файла на диске» повторно:
 * середина считается по тому, что зритель сейчас видит).
 */
export function cutMiddle(timeline: Timeline, seconds: number): Timeline {
  if (!Number.isFinite(seconds) || !(seconds > 0)) {
    throw new RangeError('Длина вырезки должна быть больше нуля');
  }
  const duration = timelineDuration(timeline);
  if (!(duration > EPS)) return cloneTimeline(timeline);
  const remove = Math.min(seconds, duration);
  const start = (duration - remove) / 2;
  const end = start + remove;
  const sourceIn = mapTimelineToSource(timeline, start);
  const sourceOut = mapTimelineToSource(timeline, end);
  if (sourceIn == null || sourceOut == null) {
    throw new RangeError('Середина таймлайна не попала в исходник');
  }
  return cutRange(timeline, sourceIn, sourceOut);
}

/** Время таймлайна → время исходника. `time === duration` попадает на конец последнего куска. */
export function mapTimelineToSource(timeline: Timeline, time: number): number | null {
  if (!Number.isFinite(time) || time < -EPS) return null;
  if (timeline.keeps.length === 0) return null;
  let cursor = 0;
  for (let i = 0; i < timeline.keeps.length; i += 1) {
    const span = timeline.keeps[i];
    const length = span.sourceOut - span.sourceIn;
    const next = cursor + length;
    const last = i === timeline.keeps.length - 1;
    if (time < next || (last && time <= next + EPS)) {
      const local = Math.min(Math.max(time, cursor), next) - cursor;
      return span.sourceIn + local;
    }
    cursor = next;
  }
  return null;
}

/** Время исходника → время таймлайна. Внутри вырезанной дырки возвращает null. */
export function mapSourceToTimeline(timeline: Timeline, sourceTime: number): number | null {
  if (!Number.isFinite(sourceTime)) return null;
  let cursor = 0;
  for (const span of timeline.keeps) {
    if (sourceTime >= span.sourceIn - EPS && sourceTime < span.sourceOut) {
      return cursor + (sourceTime - span.sourceIn);
    }
    cursor += span.sourceOut - span.sourceIn;
  }
  const last = timeline.keeps[timeline.keeps.length - 1];
  if (last && Math.abs(sourceTime - last.sourceOut) <= EPS) return cursor;
  return null;
}

export function keepContaining(timeline: Timeline, sourceTime: number): KeepSpan | null {
  for (const span of timeline.keeps) {
    if (sourceTime >= span.sourceIn - EPS && sourceTime < span.sourceOut) return span;
  }
  return null;
}

export function nextKeepAfter(timeline: Timeline, sourceTime: number): KeepSpan | null {
  for (const span of timeline.keeps) {
    if (span.sourceIn >= sourceTime - EPS) return span;
  }
  return null;
}
