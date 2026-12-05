import { formatBytes } from './format';

/** Запас на служебные буферы декодера поверх сырых кадров. */
export const GOP_FRAME_SLACK = 1.1;

/** Потолок бюджета: четверть RAM, но не больше 4 ГиБ. */
export const GOP_FRAME_BUDGET_CAP_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * Вкладка, если `navigator.deviceMemory` прочитать нельзя.
 * Это не четверть неизвестной RAM, а отдельный фиксированный потолок.
 */
export const GOP_FRAME_BUDGET_UNKNOWN_BYTES = 512 * 1024 * 1024;

/**
 * Байт на пиксель декодированного 8-bit 4:2:0 кадра.
 * 4K, 240 кадров без запаса — около 3 ГБ. Это не RGBA и не кольцо кадров.
 */
export const GOP_FRAME_BYTES_PER_PIXEL = 1.5;

export interface GopFrameBudget {
  width: number;
  height: number;
  bytesPerPixel: number;
  frameCount: number;
  /** Гигабайты из `navigator.deviceMemory`. null, если API нет или значение негодное. */
  deviceMemoryGib: number | null;
}

export interface GopFrameRefusal {
  bytes: number;
  budget: number;
  message: string;
}

export function decodedGopBytes(
  width: number,
  height: number,
  bytesPerPixel: number,
  frameCount: number,
): number {
  return width * height * bytesPerPixel * frameCount * GOP_FRAME_SLACK;
}

/**
 * Бюджет декодированного GOP.
 * Четверть RAM и никогда не больше 4 ГиБ. Без чтения памяти устройства — 512 МиБ.
 */
export function frameDecodeBudgetBytes(deviceMemoryGib: number | null | undefined): number {
  if (typeof deviceMemoryGib !== 'number' || !Number.isFinite(deviceMemoryGib) || deviceMemoryGib <= 0) {
    return GOP_FRAME_BUDGET_UNKNOWN_BYTES;
  }
  const quarter = (deviceMemoryGib * 1024 * 1024 * 1024) / 4;
  return Math.min(quarter, GOP_FRAME_BUDGET_CAP_BYTES);
}

export function deviceMemoryGibFrom(source: { deviceMemory?: number } | null | undefined): number | null {
  const value = source?.deviceMemory;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

/**
 * Отказ до того, как GOP начнут раскладывать в кадры.
 * Сравнение одно: оценка больше бюджета. Четверть RAM и 4 ГиБ — не два независимых порога.
 */
export function refuseGopFrames(request: GopFrameBudget): GopFrameRefusal | null {
  const { width, height, bytesPerPixel, frameCount } = request;
  if (![width, height, bytesPerPixel, frameCount].every((value) => Number.isFinite(value) && value > 0)) {
    return null;
  }
  const bytes = decodedGopBytes(width, height, bytesPerPixel, frameCount);
  const budget = frameDecodeBudgetBytes(request.deviceMemoryGib);
  if (!(bytes > budget)) return null;
  return {
    bytes,
    budget,
    message: `Покадровый декод GOP не запускается: кадры займут ${formatBytes(bytes)} при бюджете ${formatBytes(budget)}.`,
  };
}
