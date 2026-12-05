/**
 * План экспорта по таймлайну и keyframe-индексу.
 *
 * shrink — packet copy только целыми GOP. Режет по keyframe, поэтому дырка
 * может стать длиннее запроса на величину до одного GOP с каждого края.
 * B-кадры при этом не рвутся: каждый кусок начинается с keyframe и кончается
 * на границе keyframe.
 *
 * precise — packet copy с lead-in от предыдущего keyframe. Лишние кадры
 * остаются в файле и скрываются edit list. Это не перекодирование:
 * WebCodecs-энкодер браузера пишет другой SPS и в исходный поток не вклеивается.
 *
 * removed — packet copy только дырки, тем же правилом GOP, что и shrink.
 * Окно начинается с keyframe, который накрывает начало дырки, и кончается
 * на границе keyframe после её конца. Если ничего не вырезано, плана нет:
 * пустой файл и копия исходника не отдаются.
 */

import { holes, removedDuration, timelineDuration, type KeepSpan, type Timeline } from './edl';
import { PlanError } from './errors';
import { refuseGopFrames } from './frame-budget';

export const TIME_EPS = 1e-4;

/** Показывается, если скачивать дырку не из чего. Пустой файл и исходник целиком не отдаются. */
export const NOTHING_REMOVED_MESSAGE = 'Ничего не вырезано. Дырку скачивать не из чего.';

/** Тот же предел, что у shrink: copy-path не покадровый. */
export const COPY_BFRAME_WARNING = 'В файле есть B-кадры. Copy-path режет только по keyframe и не является покадровым.';

export interface KeyframeIndex {
  /** Отсортированные PTS ключевых кадров, строго меньше `end`. */
  times: number[];
  /** Конец дорожки: PTS последнего пакета плюс его длительность. */
  end: number;
}

export interface CopyWindow {
  packetStart: number;
  packetEnd: number;
  outputStart: number;
}

export interface ShrinkPlan {
  policy: 'shrink';
  windows: CopyWindow[];
  requestedRemoved: number;
  snapLoss: number;
  actualRemoved: number;
  edgeError: number;
  outputDuration: number;
  warnings: string[];
}

export interface PrecisePiece {
  kind: 'copy' | 'reencode';
  start: number;
  end: number;
  outputStart: number;
  /** С этого keyframe надо начать декодирование. Для copy совпадает со start. */
  decodeFrom: number;
  /** Не включая следующий keyframe (или конец дорожки). */
  decodeTo: number;
}

export interface PrecisePlan {
  policy: 'precise';
  pieces: PrecisePiece[];
  requestedRemoved: number;
  reencodeSeconds: number;
  copySeconds: number;
  outputDuration: number;
  warnings: string[];
}

export function normalizeKeyframes(times: readonly number[], end: number): KeyframeIndex {
  if (!Number.isFinite(end) || !(end > 0)) {
    throw new PlanError('BAD_DURATION', 'Конец дорожки должен быть больше нуля');
  }
  const sorted = times.filter((time) => Number.isFinite(time)).slice().sort((a, b) => a - b);
  const unique: number[] = [];
  for (const time of sorted) {
    if (time < -TIME_EPS || time >= end - TIME_EPS) continue;
    if (unique.length === 0 || time - unique[unique.length - 1] > TIME_EPS) unique.push(time);
  }
  if (unique.length === 0) {
    throw new PlanError(
      'NO_KEYFRAMES',
      'В видео нет keyframe. Packet copy невозможен: декодер не сможет начать кадр посередине.',
    );
  }
  return { times: unique, end };
}

export function lastKeyAtOrBefore(times: readonly number[], time: number): number | null {
  let lo = 0;
  let hi = times.length - 1;
  let answer: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= time + TIME_EPS) {
      answer = times[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return answer;
}

export function firstKeyAtOrAfter(times: readonly number[], time: number): number | null {
  let lo = 0;
  let hi = times.length - 1;
  let answer: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] >= time - TIME_EPS) {
      answer = times[mid];
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return answer;
}

/**
 * Индекс, в котором гарантированно есть ответы на запросы границ keep.
 * Для shrink этого достаточно: промежуточные keyframe на окна не влияют.
 */
export function sparseIndexForShrink(full: KeyframeIndex, keeps: readonly KeepSpan[]): KeyframeIndex {
  const needed: number[] = [];
  const push = (time: number | null) => {
    if (time == null) return;
    if (needed.every((existing) => Math.abs(existing - time) > TIME_EPS)) needed.push(time);
  };
  push(full.times[0] ?? null);
  for (const keep of keeps) {
    push(firstKeyAtOrAfter(full.times, keep.sourceIn));
    push(lastKeyAtOrBefore(full.times, keep.sourceOut));
  }
  return normalizeKeyframes(needed, full.end);
}

/** Индекс границ дырки. Промежуточные keyframe на окна removed не влияют. */
export function sparseIndexForRemoved(full: KeyframeIndex, timeline: Timeline): KeyframeIndex {
  const needed: number[] = [];
  const push = (time: number | null) => {
    if (time == null) return;
    if (needed.every((existing) => Math.abs(existing - time) > TIME_EPS)) needed.push(time);
  };
  push(full.times[0] ?? null);
  for (const hole of holes(timeline)) {
    push(lastKeyAtOrBefore(full.times, hole.sourceIn));
    if (hole.sourceOut < full.end - TIME_EPS) push(firstKeyAtOrAfter(full.times, hole.sourceOut));
  }
  return normalizeKeyframes(needed, full.end);
}

export function planShrink(timeline: Timeline, keys: KeyframeIndex): ShrinkPlan {
  const warnings: string[] = [];
  const windows: CopyWindow[] = [];
  let output = 0;

  for (const keep of timeline.keeps) {
    const startKey = firstKeyAtOrAfter(keys.times, keep.sourceIn);
    const end = keep.sourceOut >= keys.end - TIME_EPS
      ? keys.end
      : lastKeyAtOrBefore(keys.times, keep.sourceOut);
    if (startKey == null || end == null || startKey >= end - TIME_EPS) {
      warnings.push(
        `Кусок ${keep.sourceIn.toFixed(3)}–${keep.sourceOut.toFixed(3)} с не содержит целого GOP и будет пропущен на copy-path.`,
      );
      continue;
    }
    windows.push({ packetStart: startKey, packetEnd: end, outputStart: output });
    output += end - startKey;
  }

  if (windows.length === 0) {
    throw new PlanError(
      'NOTHING_TO_COPY',
      'Copy-path не нашёл ни одного целого GOP внутри таймлайна. Нужен точный путь или более длинный сохраняемый кусок.',
    );
  }

  const outputDuration = output;
  const requestedRemoved = Math.max(0, removedDuration(timeline));
  const snapLoss = Math.max(0, timelineDuration(timeline) - outputDuration);
  return {
    policy: 'shrink',
    windows,
    requestedRemoved,
    snapLoss,
    actualRemoved: requestedRemoved + snapLoss,
    edgeError: edgeError(timeline, windows),
    outputDuration,
    warnings,
  };
}

function edgeError(timeline: Timeline, windows: readonly CopyWindow[]): number {
  let maxError = 0;
  for (const keep of timeline.keeps) {
    const covering = windows.filter(
      (window) => window.packetEnd > keep.sourceIn + TIME_EPS && window.packetStart < keep.sourceOut - TIME_EPS,
    );
    if (covering.length === 0) {
      maxError = Math.max(maxError, keep.sourceOut - keep.sourceIn);
      continue;
    }
    const presentedStart = Math.min(...covering.map((window) => window.packetStart));
    const presentedEnd = Math.max(...covering.map((window) => window.packetEnd));
    maxError = Math.max(maxError, Math.max(0, presentedStart - keep.sourceIn), Math.max(0, keep.sourceOut - presentedEnd));
  }
  return maxError;
}

export interface RemovedPlan {
  policy: 'removed';
  windows: CopyWindow[];
  requestedRemoved: number;
  /** Насколько copy-path длиннее запрошенной дырки из-за привязки к keyframe. */
  snapExtra: number;
  outputDuration: number;
  warnings: string[];
}

/**
 * План packet-copy только вырезанного куска.
 * Дырка расширяется до границ GOP так же, как shrink укорачивает сохраняемые куски:
 * начало — keyframe, который накрывает sourceIn, конец — следующий keyframe после sourceOut.
 * Без вырезки это не пустой файл и не копия исходника.
 */
export function planRemoved(
  timeline: Timeline,
  keys: KeyframeIndex,
  options?: { hasBFrames?: boolean },
): RemovedPlan {
  const warnings: string[] = [];
  const requestedRemoved = Math.max(0, removedDuration(timeline));
  if (!(requestedRemoved > TIME_EPS)) {
    throw new PlanError('NOTHING_REMOVED', NOTHING_REMOVED_MESSAGE);
  }
  if (options?.hasBFrames) warnings.push(COPY_BFRAME_WARNING);

  const ranges: { start: number; end: number }[] = [];
  for (const hole of holes(timeline)) {
    const snapped = snapHole(hole, keys);
    if (snapped == null) {
      warnings.push(
        `Дырка ${hole.sourceIn.toFixed(3)}–${hole.sourceOut.toFixed(3)} с не содержит целого GOP и будет пропущена на copy-path.`,
      );
      continue;
    }
    if (snapped.start < hole.sourceIn - TIME_EPS || snapped.end > hole.sourceOut + TIME_EPS) {
      warnings.push(
        `Разрез ${hole.sourceIn.toFixed(3)}–${hole.sourceOut.toFixed(3)} с не на keyframe. Copy-path берёт ${snapped.start.toFixed(3)}–${snapped.end.toFixed(3)} с, до одного GOP с каждого края.`,
      );
    }
    ranges.push(snapped);
  }

  const merged = mergeRanges(ranges);
  if (merged.length === 0) {
    throw new PlanError(
      'NOTHING_TO_COPY',
      warnings.find((warning) => warning.includes('GOP'))
        ?? 'Copy-path не нашёл ни одного целого GOP внутри вырезанного фрагмента.',
    );
  }

  let output = 0;
  const windows: CopyWindow[] = [];
  for (const range of merged) {
    windows.push({ packetStart: range.start, packetEnd: range.end, outputStart: output });
    output += range.end - range.start;
  }
  return {
    policy: 'removed',
    windows,
    requestedRemoved,
    snapExtra: Math.max(0, output - requestedRemoved),
    outputDuration: output,
    warnings,
  };
}

function snapHole(hole: KeepSpan, keys: KeyframeIndex): { start: number; end: number } | null {
  let start = lastKeyAtOrBefore(keys.times, hole.sourceIn);
  if (start == null) {
    const first = keys.times[0];
    if (first == null || !(first < hole.sourceOut - TIME_EPS)) return null;
    start = first;
  }
  const end = hole.sourceOut >= keys.end - TIME_EPS
    ? keys.end
    : (firstKeyAtOrAfter(keys.times, hole.sourceOut) ?? keys.end);
  if (!(end > start + TIME_EPS)) return null;
  return { start, end };
}

function mergeRanges(ranges: readonly { start: number; end: number }[]): { start: number; end: number }[] {
  const sorted = ranges.slice().sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end + TIME_EPS) {
      previous.end = Math.max(previous.end, range.end);
      continue;
    }
    merged.push({ start: range.start, end: range.end });
  }
  return merged;
}

interface Gop {
  start: number;
  end: number;
}

function gops(keys: KeyframeIndex): Gop[] {
  const result: Gop[] = [];
  for (let i = 0; i < keys.times.length; i += 1) {
    const start = keys.times[i];
    const end = i + 1 < keys.times.length ? keys.times[i + 1] : keys.end;
    if (end > start + TIME_EPS) result.push({ start, end });
  }
  return result;
}

/** Размер кадра для отказа до декодирования краевого GOP. Сам декодер сюда не входит. */
export interface PreciseFrameBudget {
  width: number;
  height: number;
  bytesPerPixel: number;
  frameRate: number;
  deviceMemoryGib: number | null;
}

export function planPrecise(
  timeline: Timeline,
  keys: KeyframeIndex,
  options?: { maxReencodeSeconds?: number; frames?: PreciseFrameBudget },
): PrecisePlan {
  const maxReencodeSeconds = options?.maxReencodeSeconds ?? 30;
  const warnings: string[] = [];
  const raw: PrecisePiece[] = [];

  if (keys.times[0] > TIME_EPS) {
    warnings.push(
      `Первый keyframe стоит на ${keys.times[0].toFixed(3)} с. Кадры до него нельзя ни скопировать, ни декодировать.`,
    );
  }

  for (const gop of gops(keys)) {
    for (const keep of timeline.keeps) {
      const start = Math.max(gop.start, keep.sourceIn);
      const end = Math.min(gop.end, keep.sourceOut);
      if (end - start <= TIME_EPS) continue;
      const full = start <= gop.start + TIME_EPS && end >= gop.end - TIME_EPS;
      raw.push({
        kind: full ? 'copy' : 'reencode',
        start,
        end,
        outputStart: 0,
        decodeFrom: gop.start,
        decodeTo: gop.end,
      });
    }
  }

  const pieces = mergePieces(raw);
  let output = 0;
  let reencodeSeconds = 0;
  let copySeconds = 0;
  for (const piece of pieces) {
    piece.outputStart = output;
    const length = piece.end - piece.start;
    output += length;
    if (piece.kind === 'reencode') {
      reencodeSeconds += length;
      const decodeLength = piece.decodeTo - piece.decodeFrom;
      if (options?.frames) {
        const refusal = refuseGopFrames({
          width: options.frames.width,
          height: options.frames.height,
          bytesPerPixel: options.frames.bytesPerPixel,
          frameCount: options.frames.frameRate * decodeLength,
          deviceMemoryGib: options.frames.deviceMemoryGib,
        });
        if (refusal) throw new PlanError('FRAMES_EXCEED_BUDGET', refusal.message);
      }
      if (decodeLength > maxReencodeSeconds) {
        throw new PlanError(
          'GOP_TOO_LONG',
          `Обрезанный GOP длится ${decodeLength.toFixed(1)} с. Точный путь перекодирует весь этот GOP, это уже не быстрая операция. Уменьшите шаг ключевых кадров в источнике или используйте copy-path.`,
        );
      }
      if (decodeLength > 5) {
        warnings.push(
          `Граница попадает в GOP на ${decodeLength.toFixed(2)} с. Перекодируется только он, остальное копируется.`,
        );
      }
    } else {
      copySeconds += length;
    }
  }

  if (pieces.length === 0) {
    throw new PlanError('NOTHING_TO_COPY', 'Таймлайн пуст: точный экспорт нечего писать.');
  }

  return {
    policy: 'precise',
    pieces,
    requestedRemoved: Math.max(0, removedDuration(timeline)),
    reencodeSeconds,
    copySeconds,
    outputDuration: output,
    warnings,
  };
}

/**
 * Текст отказа, если покадровый край этого таймлайна не влезает в бюджет.
 * План без перекодируемых краёв отказ не даёт: декодировать там нечего.
 */
export function preciseFrameRefusal(
  timeline: Timeline,
  keys: KeyframeIndex,
  frames: PreciseFrameBudget,
): string | null {
  try {
    planPrecise(timeline, keys, { frames, maxReencodeSeconds: Number.POSITIVE_INFINITY });
    return null;
  } catch (error) {
    if (error instanceof PlanError && error.code === 'FRAMES_EXCEED_BUDGET') return error.message;
    if (error instanceof PlanError) return null;
    throw error;
  }
}

export interface EditWindow {
  packetStart: number;
  packetEnd: number;
  mediaStart: number;
  presentSourceStart: number;
  presentSourceEnd: number;
}

export interface EditListPlan {
  windows: EditWindow[];
  hiddenSeconds: number;
  presentationDuration: number;
  warnings: string[];
}

/**
 * Точный рез без перекодирования.
 * Пакеты копируются с предыдущего keyframe, а кадры до запрошенной границы
 * остаются в файле и не показываются: их отрезает edit list MP4.
 * При B-кадрах в файл также попадает хвост GOP, иначе опорные кадры пропадают.
 */
export function planEditList(timeline: Timeline, keys: KeyframeIndex, hasBFrames: boolean): EditListPlan {
  const warnings: string[] = [];
  if (hasBFrames) {
    warnings.push('В файле есть B-кадры. Хвост GOP остаётся в файле как скрытые опорные кадры.');
  }
  const windows: EditWindow[] = [];
  let media = 0;
  let hidden = 0;
  for (const keep of timeline.keeps) {
    const packetStart = lastKeyAtOrBefore(keys.times, keep.sourceIn);
    if (packetStart == null) {
      throw new PlanError('NO_KEYFRAMES', 'Перед границей вырезки нет keyframe, декодировать кадр не с чего.');
    }
    let packetEnd = keep.sourceOut;
    if (keep.sourceOut >= keys.end - TIME_EPS) {
      packetEnd = keys.end;
    } else if (hasBFrames) {
      packetEnd = firstKeyAtOrAfter(keys.times, keep.sourceOut + TIME_EPS) ?? keys.end;
    }
    if (!(packetEnd > packetStart + TIME_EPS)) {
      warnings.push(`Кусок ${keep.sourceIn.toFixed(3)}–${keep.sourceOut.toFixed(3)} с не попал в декодируемый диапазон.`);
      continue;
    }
    const presentEnd = Math.min(keep.sourceOut, packetEnd);
    hidden += Math.max(0, keep.sourceIn - packetStart) + Math.max(0, packetEnd - presentEnd);
    windows.push({
      packetStart,
      packetEnd,
      mediaStart: media,
      presentSourceStart: keep.sourceIn,
      presentSourceEnd: presentEnd,
    });
    media += packetEnd - packetStart;
  }
  if (windows.length === 0) {
    throw new PlanError('NOTHING_TO_COPY', 'Точный путь не нашёл ни одного пакета внутри таймлайна.');
  }
  const presentationDuration = windows.reduce(
    (sum, window) => sum + (window.presentSourceEnd - window.presentSourceStart),
    0,
  );
  if (hidden > TIME_EPS) {
    warnings.push(
      'Энкодер WebCodecs пишет другой SPS/PPS, и перекодированный GOP нельзя вклеить в исходный поток. Лишние кадры до keyframe остаются в файле и скрыты edit list.',
    );
  }
  return { windows, hiddenSeconds: hidden, presentationDuration, warnings };
}

function mergePieces(pieces: readonly PrecisePiece[]): PrecisePiece[] {
  const merged: PrecisePiece[] = [];
  for (const piece of pieces) {
    const previous = merged[merged.length - 1];
    const touches = previous != null && Math.abs(previous.end - piece.start) <= TIME_EPS;
    if (previous && touches && previous.kind === 'copy' && piece.kind === 'copy') {
      previous.end = piece.end;
      previous.decodeTo = piece.decodeTo;
      continue;
    }
    if (
      previous
      && touches
      && previous.kind === 'reencode'
      && piece.kind === 'reencode'
      && Math.abs(previous.decodeTo - piece.decodeFrom) <= TIME_EPS
    ) {
      previous.end = piece.end;
      previous.decodeTo = piece.decodeTo;
      continue;
    }
    merged.push({ ...piece });
  }
  return merged;
}
