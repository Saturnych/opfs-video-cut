/**
 * Модель объёма I/O до реального замера.
 * Для createWritable это гипотеза про Chromium, а не результат бенчмарка:
 * отчёт бенчмарка обязан сравнивать её со временем на файлах разного размера.
 */

export interface IoModel {
  label: string;
  bytesRead: number;
  bytesWritten: number;
  scalesWithFileSize: boolean;
  ramBytes: number;
  note: string;
}

export function modelSyncMidWrite(_fileBytes: number, writeBytes: number): IoModel {
  return {
    label: 'FileSystemSyncAccessHandle.write',
    bytesRead: 0,
    bytesWritten: writeBytes,
    scalesWithFileSize: false,
    ramBytes: writeBytes,
    note: 'Запись по смещению в уже открытый файл OPFS. Объём I/O равен полезной нагрузке, файл целиком не читается и не копируется.',
  };
}

export function modelWritableKeepExisting(fileBytes: number, writeBytes: number): IoModel {
  return {
    label: 'createWritable({ keepExistingData: true })',
    bytesRead: fileBytes,
    bytesWritten: fileBytes + writeBytes,
    scalesWithFileSize: true,
    ramBytes: 1024 * 1024,
    note: 'Спецификация не требует копировать файл. В Chromium keepExistingData долгое время реализовывали как копию во временный файл и подмену. Это модель для сравнения с замером, не обещание текущего движка.',
  };
}

export function modelShrinkExport(
  fileBytes: number,
  sourceDuration: number,
  windows: readonly { packetStart: number; packetEnd: number }[],
  indexBytes = 4 * 1024 * 1024,
): IoModel {
  const kept = windows.reduce((sum, window) => sum + Math.max(0, window.packetEnd - window.packetStart), 0);
  const fraction = sourceDuration > 0 ? Math.min(1, Math.max(0, kept / sourceDuration)) : 0;
  const media = Math.round(fileBytes * fraction);
  return {
    label: 'packet-copy',
    bytesRead: media + indexBytes,
    bytesWritten: media + Math.min(indexBytes, 16 * 1024 * 1024),
    scalesWithFileSize: fraction > 0.25,
    ramBytes: 16 * 1024 * 1024,
    note: 'Читается индекс контейнера и сжатые пакеты сохраняемых кусков. Кадры не декодируются. Вырезание 10 с из многогигабайтного файла всё равно последовательно копирует почти весь оставшийся файл в новый выход.',
  };
}
