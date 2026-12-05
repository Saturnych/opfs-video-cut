import './styles.css';
import { EditorBackend, type ExportResult } from './client';
import {
  cutMiddle,
  cutRange,
  holes,
  mapSourceToTimeline,
  mapTimelineToSource,
  nextKeepAfter,
  timelineDuration,
  timelineFromSource,
  type Timeline,
} from './lib/edl';
import { formatBytes, formatMs, formatTime } from './lib/format';
import type { PlanDescription } from './media/describe';
import type { MediaInfo } from './media/inspect';
import { decidePlayback } from './lib/preview';

const backend = new EditorBackend();
const appQuery = document.querySelector<HTMLDivElement>('#app');
if (!appQuery) throw new Error('Нет корня приложения');
const app: HTMLDivElement = appQuery;

const state: {
  file: File | null;
  info: MediaInfo | null;
  timeline: Timeline | null;
  url: string | null;
  plan: PlanDescription | null;
  cutMs: number | null;
  planMs: number | null;
  busy: string | null;
  error: string | null;
  exportResult: ExportResult | null;
  bench: string;
} = {
  file: null,
  info: null,
  timeline: null,
  url: null,
  plan: null,
  cutMs: null,
  planMs: null,
  busy: null,
  error: null,
  exportResult: null,
  bench: '',
};

app.innerHTML = `
  <div class="app">
    <header>
      <h1>Срез</h1>
      <p>
        Неразрушающий монтаж локального файла на 1–10 ГБ. Таймлайн — это список
        отрезков, исходник не переписывается. Ответ на
        <a href="https://x.com/tshemsedinov/status/2128947000817156404">вызов Тимура Шемсединова</a>.
      </p>
    </header>
    <div class="banner" data-error hidden></div>
    <div class="toolbar">
      <button type="button" data-open>Открыть файл</button>
      <button type="button" class="quiet" data-fallback>Выбрать через input</button>
      <input data-file-input type="file" accept="video/*,.mp4,.mov,.mkv,.webm,.m4v" hidden />
    </div>
    <div class="layout">
      <section class="panel">
        <video data-video playsinline preload="metadata"></video>
        <div class="toolbar">
          <button type="button" data-play disabled>Пуск</button>
          <button type="button" data-cut-middle disabled>Вырезать 10 с из середины</button>
          <button type="button" class="quiet" data-reset disabled>Сбросить монтаж</button>
        </div>
        <div class="times">
          <span>Таймлайн <strong data-tl-time>00:00.000</strong></span>
          <span>Исходник <strong data-src-time>00:00.000</strong></span>
          <span>Срез EDL <strong data-cut-ms>—</strong></span>
        </div>
        <div class="bar-block">
          <h2>Исходник</h2>
          <div class="bar" data-source-bar></div>
        </div>
        <div class="bar-block">
          <h2>Таймлайн после склейки</h2>
          <div class="bar" data-output-bar></div>
        </div>
        <div class="toolbar">
          <label class="field">От, с<input data-range-in type="number" min="0" step="0.001" value="0" /></label>
          <label class="field">До, с<input data-range-out type="number" min="0" step="0.001" value="10" /></label>
          <button type="button" class="quiet" data-cut-range disabled>Вырезать диапазон</button>
        </div>
      </section>
      <aside class="panel">
        <div class="meta" data-meta>
          <div><span>Файл</span><strong>—</strong></div>
        </div>
        <ul class="warnings" data-warnings></ul>
      </aside>
    </div>
    <h2 class="section-title">Экспорт MP4</h2>
    <p class="note">
      Быстрый путь копирует сжатые пакеты от ближайшего keyframe и не обещает рез до кадра.
      Точный путь тоже копирует пакеты, но с предыдущего keyframe, и прячет лишние кадры
      edit list'ом MP4. WebCodecs-вклейка GOP сюда не входит: энкодер браузера пишет другой SPS.
    </p>
    <div class="export-row">
      <label class="check"><input data-precise type="checkbox" /> Точный рез (edit list, без перекодирования)</label>
      <button type="button" data-export-opfs disabled>Экспорт в OPFS</button>
      <button type="button" class="quiet" data-export-save disabled>Сохранить как…</button>
      <button type="button" class="quiet" data-download disabled>Скачать cut.mp4</button>
    </div>
    <p class="note" data-export-status></p>
    <pre data-report hidden></pre>
    <h2 class="section-title">Случайные 5 КБ в середине файла</h2>
    <p class="note">
      Файл создаётся в OPFS. Запись идёт из Dedicated Worker через
      <code>FileSystemSyncAccessHandle.write</code> по смещению. Рядом — тот же объём через
      <code>createWritable({ keepExistingData: true })</code>, который в Chromium копирует файл во временный.
      Это не вырезание видео и не вставка со сдвигом хвоста.
    </p>
    <div class="bench-row">
      <label class="field">Размер, МБ<input data-bench-size type="number" min="1" step="1" value="256" /></label>
      <label class="field">Байты<input data-bench-payload type="number" min="1" step="1" value="5120" /></label>
      <button type="button" data-bench-run>Замерить</button>
      <button type="button" class="quiet" data-bench-1gb>1 ГБ</button>
      <label class="check"><input data-bench-drop type="checkbox" checked /> Удалить файл после замера</label>
    </div>
    <pre data-bench hidden></pre>
  </div>
`;

const $ = <T extends Element>(selector: string) => {
  const node = app.querySelector<T>(selector);
  if (!node) throw new Error(`Нет элемента ${selector}`);
  return node;
};

const video = $<HTMLVideoElement>('[data-video]');
const errorBox = $<HTMLDivElement>('[data-error]');
const fileInput = $<HTMLInputElement>('[data-file-input]');

$('[data-open]').addEventListener('click', () => { void openWithPicker(); });
$('[data-fallback]').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) void loadFile(file);
});
$('[data-play]').addEventListener('click', () => togglePlay());
$('[data-cut-middle]').addEventListener('click', () => applyCut(() => {
  if (!state.timeline) return state.timeline;
  return cutMiddle(state.timeline, 10);
}));
$('[data-reset]').addEventListener('click', () => {
  if (!state.info) return;
  const started = performance.now();
  state.timeline = timelineFromSource(state.info.duration);
  state.cutMs = performance.now() - started;
  state.exportResult = null;
  render();
  void refreshPlan();
});
$('[data-cut-range]').addEventListener('click', () => {
  const start = Number($<HTMLInputElement>('[data-range-in]').value);
  const end = Number($<HTMLInputElement>('[data-range-out]').value);
  applyCut((timeline) => timeline ? cutRange(timeline, start, end) : timeline);
});
$('[data-export-opfs]').addEventListener('click', () => { void runExport(undefined); });
$('[data-export-save]').addEventListener('click', () => { void saveAs(); });
$('[data-download]').addEventListener('click', () => { void downloadCut(); });
$('[data-bench-run]').addEventListener('click', () => { void runBench(readBenchBytes()); });
$('[data-bench-1gb]').addEventListener('click', () => {
  $<HTMLInputElement>('[data-bench-size]').value = '1024';
  void runBench(1024 * 1024 * 1024);
});
$('[data-source-bar]').addEventListener('click', (event) => seekFromBar(event, 'source'));
$('[data-output-bar]').addEventListener('click', (event) => seekFromBar(event, 'output'));

video.addEventListener('play', () => requestAnimationFrame(tick));
video.addEventListener('seeked', () => {
  if (!state.timeline) return;
  renderTimes();
});
video.addEventListener('timeupdate', () => renderTimes());

document.addEventListener('keydown', (event) => {
  if (event.code !== 'Space') return;
  const target = event.target as HTMLElement | null;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
  event.preventDefault();
  togglePlay();
});

function applyCut(change: (timeline: Timeline | null) => Timeline | null): void {
  if (!state.timeline) return;
  const started = performance.now();
  const next = change(state.timeline);
  state.cutMs = performance.now() - started;
  state.timeline = next;
  state.exportResult = null;
  settlePlayhead();
  render();
  void refreshPlan();
}

function settlePlayhead(): void {
  if (!state.timeline) return;
  const decision = decidePlayback(state.timeline, video.currentTime);
  if (decision.seekTo != null) video.currentTime = decision.seekTo;
}

function tick(): void {
  if (!state.timeline || video.paused) return;
  const decision = decidePlayback(state.timeline, video.currentTime, 0.08);
  if (decision.ended) video.pause();
  else if (decision.seekTo != null && Math.abs(video.currentTime - decision.seekTo) > 0.01) {
    video.currentTime = decision.seekTo;
  }
  renderTimes();
  if (!video.paused) requestAnimationFrame(tick);
}

function togglePlay(): void {
  if (!state.file) return;
  if (video.paused) {
    settlePlayhead();
    void video.play();
  } else {
    video.pause();
  }
  render();
}

async function openWithPicker(): Promise<void> {
  const picker = window.showOpenFilePicker;
  if (!picker) {
    fileInput.click();
    return;
  }
  try {
    const [handle] = await picker({
      multiple: false,
      types: [{
        description: 'Видео',
        accept: { 'video/*': ['.mp4', '.mov', '.mkv', '.webm', '.m4v'] },
      }],
    });
    await loadFile(await handle.getFile());
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    showError(error);
  }
}

async function loadFile(file: File): Promise<void> {
  state.busy = 'Читаю индекс, не сам файл…';
  state.error = null;
  state.file = file;
  state.plan = null;
  state.exportResult = null;
  state.cutMs = null;
  if (state.url) URL.revokeObjectURL(state.url);
  state.url = URL.createObjectURL(file);
  video.src = state.url;
  render();
  try {
    const info = await backend.inspect(file);
    state.info = info;
    const started = performance.now();
    state.timeline = timelineFromSource(info.duration);
    state.cutMs = performance.now() - started;
    state.busy = null;
    render();
    await refreshPlan();
  } catch (error) {
    state.busy = null;
    showError(error);
    render();
  }
}

async function refreshPlan(): Promise<void> {
  if (!state.file || !state.timeline) return;
  const started = performance.now();
  try {
    state.plan = await backend.plan(state.file, state.timeline);
    state.planMs = performance.now() - started;
    render();
  } catch (error) {
    state.planMs = performance.now() - started;
    showError(error);
  }
}

async function saveAs(): Promise<void> {
  const picker = window.showSaveFilePicker;
  if (!picker) {
    await runExport(undefined);
    return;
  }
  try {
    const handle = await picker({
      suggestedName: 'cut.mp4',
      types: [{ description: 'MP4', accept: { 'video/mp4': ['.mp4'] } }],
    });
    await runExport(handle);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    showError(error);
  }
}

async function runExport(handle: FileSystemFileHandle | undefined): Promise<void> {
  if (!state.file || !state.timeline) return;
  const mode = $<HTMLInputElement>('[data-precise]').checked ? 'precise' : 'shrink';
  state.busy = 'Экспорт…';
  state.error = null;
  render();
  try {
    state.exportResult = await backend.exportFile(state.file, state.timeline, mode, handle, (progress) => {
      state.busy = `${progress.phase}: пакетов ${progress.packets}, прочитано ${formatBytes(progress.bytesRead)}, записано ${formatBytes(progress.bytesWritten)}`;
      $('[data-export-status]').textContent = state.busy;
    });
    state.busy = null;
    render();
  } catch (error) {
    state.busy = null;
    showError(error);
    render();
  }
}

async function downloadCut(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle('cut.mp4');
  const file = await handle.getFile();
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'cut.mp4';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function readBenchBytes(): number {
  const megabytes = Number($<HTMLInputElement>('[data-bench-size]').value);
  if (!Number.isFinite(megabytes) || megabytes <= 0) return 256 * 1024 * 1024;
  return Math.round(megabytes * 1024 * 1024);
}

async function runBench(bytes: number): Promise<void> {
  const payload = Math.max(1, Math.round(Number($<HTMLInputElement>('[data-bench-payload]').value) || 5120));
  const drop = $<HTMLInputElement>('[data-bench-drop]').checked;
  state.busy = 'Создаю файл в OPFS…';
  state.bench = '';
  render();
  try {
    const created = await backend.createBenchFile(bytes, (progress) => {
      state.busy = `Запись файла ${formatBytes(progress.written)} / ${formatBytes(progress.total)}`;
      $('[data-export-status]').textContent = state.busy;
    });
    state.busy = 'Перезаписываю середину sync handle…';
    render();
    const sync = await backend.syncWrite(payload, 5);
    state.busy = 'Перезаписываю середину createWritable…';
    render();
    const writable = await backend.writableWrite(payload);
    if (drop) await backend.dropBench();
    state.busy = null;
    state.bench = JSON.stringify({
      created,
      sync,
      writable,
      writableToSyncMedian: sync.medianMs > 0 ? writable.medianMs / sync.medianMs : null,
      dropped: drop,
    }, null, 2);
    render();
  } catch (error) {
    state.busy = null;
    showError(error);
    render();
  }
}

function seekFromBar(event: Event, kind: 'source' | 'output'): void {
  if (!state.info || !state.timeline) return;
  const bar = event.currentTarget as HTMLElement;
  const mouse = event as MouseEvent;
  const ratio = Math.min(1, Math.max(0, mouse.offsetX / bar.clientWidth));
  if (kind === 'output') {
    const time = ratio * timelineDuration(state.timeline);
    const source = mapTimelineToSource(state.timeline, time);
    if (source != null) video.currentTime = source;
    return;
  }
  let sourceTime = ratio * state.info.duration;
  if (mapSourceToTimeline(state.timeline, sourceTime) == null) {
    const next = nextKeepAfter(state.timeline, sourceTime);
    sourceTime = next ? next.sourceIn : (state.timeline.keeps.at(-1)?.sourceOut ?? 0);
  }
  video.currentTime = sourceTime;
}

function render(): void {
  app.dataset.state = state.file ? 'ready' : 'empty';
  const hasFile = Boolean(state.file && state.timeline);
  for (const selector of ['[data-play]', '[data-cut-middle]', '[data-reset]', '[data-cut-range]', '[data-export-opfs]', '[data-export-save]']) {
    $(selector).toggleAttribute('disabled', !hasFile || state.busy != null);
  }
  $('[data-play]').textContent = video.paused ? 'Пуск' : 'Пауза';
  $('[data-download]').toggleAttribute('disabled', !state.exportResult || state.exportResult.savedToDisk);
  errorBox.hidden = !state.error;
  errorBox.textContent = state.error ?? '';
  renderMeta();
  renderBars();
  renderTimes();
  const status = $('[data-export-status]');
  status.textContent = state.busy ?? (state.exportResult
    ? `Готово за ${formatMs(state.exportResult.report.elapsedMs)}, ${state.exportResult.writer}, ${formatBytes(state.exportResult.outputBytes)}`
    : '');
  const report = $<HTMLPreElement>('[data-report]');
  report.hidden = !state.exportResult && !state.plan;
  report.textContent = JSON.stringify({
    cutMs: state.cutMs,
    planMs: state.planMs,
    plan: state.plan,
    export: state.exportResult,
  }, null, 2);
  const bench = $<HTMLPreElement>('[data-bench]');
  bench.hidden = state.bench.length === 0;
  bench.textContent = state.bench;
}

function renderMeta(): void {
  const info = state.info;
  const rows: [string, string][] = info ? [
    ['Файл', info.fileName],
    ['Размер', formatBytes(info.fileBytes)],
    ['Длительность', formatTime(info.duration)],
    ['Видео', info.video ? `${info.video.codec} ${info.video.codedWidth}×${info.video.codedHeight}` : 'нет'],
    ['Аудио', info.audio ? info.audio.codec : 'нет'],
    ['GOP', info.video?.keyframeInterval != null ? `${info.video.keyframeInterval.toFixed(3)} с` : '—'],
    ['B-кадры', info.video?.hasBFrames ? 'да' : 'нет'],
    ['Индекс при открытии', formatBytes(info.uniqueBytesRead)],
    ['Таймлайн', state.timeline ? formatTime(timelineDuration(state.timeline)) : '—'],
    ['Дырки', state.timeline ? String(holes(state.timeline).length) : '0'],
  ] : [['Файл', 'не открыт']];
  $('[data-meta]').innerHTML = rows.map(([label]) =>
    `<div><span>${label}</span><strong></strong></div>`,
  ).join('');
  const strongs = $('[data-meta]').querySelectorAll('strong');
  rows.forEach(([, value], index) => { strongs[index].textContent = value; });
  const warnings = $('[data-warnings]');
  const preciseOn = $<HTMLInputElement>('[data-precise]').checked;
  const texts = [
    ...(info?.warnings ?? []),
    ...(state.plan?.shrink?.warnings ?? []),
    ...(preciseOn ? state.plan?.precise?.warnings ?? [] : []),
  ];
  if (state.plan?.shrinkError) texts.push(state.plan.shrinkError);
  if (state.plan?.preciseError) texts.push(state.plan.preciseError);
  warnings.innerHTML = texts.map(() => '<li></li>').join('');
  warnings.querySelectorAll('li').forEach((item, index) => { item.textContent = texts[index]; });
}

function renderBars(): void {
  const source = $('[data-source-bar]');
  const output = $('[data-output-bar]');
  source.replaceChildren();
  output.replaceChildren();
  if (!state.info || !state.timeline) return;
  const duration = state.info.duration;
  for (const hole of holes(state.timeline)) {
    source.append(segment('hole', hole.sourceIn / duration, (hole.sourceOut - hole.sourceIn) / duration));
  }
  if (state.timeline.keeps.length === 0) {
    source.append(segment('hole', 0, 1));
  } else {
    for (const keep of state.timeline.keeps) {
      source.append(segment('keep', keep.sourceIn / duration, (keep.sourceOut - keep.sourceIn) / duration));
    }
  }
  const outDuration = timelineDuration(state.timeline) || 1;
  let cursor = 0;
  for (const keep of state.timeline.keeps) {
    const length = keep.sourceOut - keep.sourceIn;
    output.append(segment('keep', cursor / outDuration, length / outDuration));
    cursor += length;
  }
  source.append(playhead(video.currentTime / duration));
  const mapped = mapSourceToTimeline(state.timeline, video.currentTime);
  const timelineTime = mapped ?? 0;
  output.append(playhead(timelineTime / outDuration));
}

function segment(kind: 'keep' | 'hole', start: number, width: number): HTMLDivElement {
  const node = document.createElement('div');
  node.className = kind;
  node.style.left = `${start * 100}%`;
  node.style.width = `${Math.max(0, width) * 100}%`;
  return node;
}

function playhead(ratio: number): HTMLDivElement {
  const node = document.createElement('div');
  node.className = 'playhead';
  node.style.left = `${Math.min(1, Math.max(0, ratio)) * 100}%`;
  return node;
}

function renderTimes(): void {
  const timelineTime = state.timeline ? mapSourceToTimeline(state.timeline, video.currentTime) : null;
  $('[data-tl-time]').textContent = formatTime(timelineTime ?? 0);
  $('[data-src-time]').textContent = formatTime(video.currentTime || 0);
  const snap = state.plan?.shrink;
  const snapText = snap
    ? `${formatMs(state.cutMs ?? 0)}; фактически ${snap.actualRemoved.toFixed(3)} с`
    : formatMs(state.cutMs ?? Number.NaN);
  $('[data-cut-ms]').textContent = state.cutMs == null ? '—' : snapText;
  if (state.timeline && state.info) renderBars();
}

function showError(error: unknown): void {
  state.error = error instanceof Error ? error.message : String(error);
  render();
}

render();
