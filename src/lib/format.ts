export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return '—';
  const sign = bytes < 0 ? '-' : '';
  let value = Math.abs(bytes);
  if (value < 1024) return `${sign}${Math.round(value)} Б`;
  const units = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  let unit = 0;
  value /= 1024;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 10 ? 1 : 2;
  return `${sign}${value.toFixed(digits)} ${units[unit]}`;
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return '—';
  const sign = seconds < 0 ? '-' : '';
  const abs = Math.abs(seconds);
  const hours = Math.floor(abs / 3600);
  const minutes = Math.floor((abs % 3600) / 60);
  const secs = abs % 60;
  const body = `${String(minutes).padStart(2, '0')}:${secs.toFixed(3).padStart(6, '0')}`;
  return hours > 0 ? `${sign}${hours}:${body}` : `${sign}${body}`;
}

export function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1) return `${ms.toFixed(3)} мс`;
  if (ms < 10_000) return `${ms.toFixed(1)} мс`;
  return `${(ms / 1000).toFixed(2)} с`;
}
