/** Пик кучи JS в Chromium. Это не RSS процесса и в Firefox/Safari обычно недоступно. */
export function jsHeapBytes(): number | null {
  const memory = (globalThis.performance as Performance & {
    memory?: { usedJSHeapSize?: number };
  }).memory;
  const used = memory?.usedJSHeapSize;
  return typeof used === 'number' ? used : null;
}

export class HeapSampler {
  peak: number | null = null;

  sample(): void {
    const used = jsHeapBytes();
    if (used == null) return;
    this.peak = this.peak == null ? used : Math.max(this.peak, used);
  }
}
