/**
 * Учёт прочитанных или записанных байтовых диапазонов.
 * `rawBytes` — сколько байт запросили, включая повторы.
 * `uniqueBytes` — объединение диапазонов, без двойного счёта перекрытий.
 */
export class RangeCounter {
  ranges: [number, number][] = [];
  calls = 0;
  rawBytes = 0;

  add(start: number, end: number): void {
    if (!(end > start) || !Number.isFinite(start) || !Number.isFinite(end)) return;
    this.calls += 1;
    this.rawBytes += end - start;
    const ranges = this.ranges;
    let i = 0;
    while (i < ranges.length && ranges[i][1] < start) i += 1;
    let mergedStart = start;
    let mergedEnd = end;
    let j = i;
    while (j < ranges.length && ranges[j][0] <= mergedEnd) {
      mergedStart = Math.min(mergedStart, ranges[j][0]);
      mergedEnd = Math.max(mergedEnd, ranges[j][1]);
      j += 1;
    }
    ranges.splice(i, j - i, [mergedStart, mergedEnd]);
  }

  get uniqueBytes(): number {
    let total = 0;
    for (const [start, end] of this.ranges) total += end - start;
    return total;
  }
}
