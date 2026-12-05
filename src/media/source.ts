import { CustomSource } from 'mediabunny';
import { RangeCounter } from '../lib/ranges';

/** Чтение файла слайсами. В счётчик попадает каждый запрошенный диапазон, файл целиком в кучу не кладётся. */
export function createCountingSource(file: Blob, counter: RangeCounter): CustomSource {
  return new CustomSource({
    prefetchProfile: 'none',
    maxCacheSize: 1024 * 1024,
    getSize: () => file.size,
    read: async (start, end) => {
      counter.add(start, end);
      const buffer = await file.slice(start, end).arrayBuffer();
      return new Uint8Array(buffer);
    },
  });
}
