import './styles.css';
import { EditorBackend, type ExportResult } from './client';
import {
  cutMiddle,
  cutRange,
  holes,
  mapSourceToTimeline,
  mapTimelineToSource,
  nextKeepAfter,
  removedDuration,
  timelineDuration,
  timelineFromSource,
  type Timeline,
} from './lib/edl';
import { formatBytes, formatMs, formatTime } from './lib/format';
import {
  GOP_FRAME_BYTES_PER_PIXEL,
  deviceMemoryGibFrom,
} from './lib/frame-budget';
import { clampMark, markGeometry } from './lib/marks';
import { normalizePeaks } from './lib/waveform';
import { NOTHING_REMOVED_MESSAGE, TIME_EPS, normalizeKeyframes, preciseFrameRefusal } from './lib/plan';
import type { PlanDescription } from './media/describe';
import type { MediaInfo } from './media/inspect';
import { decidePlayback } from './lib/preview';
import {
  beginScrub,
  endScrub,
  idleScrub,
  moveScrub,
  settleScrub,
  type IssuedSeek,
  type ScrubState,
  type ScrubStep,
} from './lib/scrub';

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
  holeResult: ExportResult | null;
  statusFocus: 'timeline' | 'hole' | null;
  removedWarning: string | null;
  bench: string;
  frameRefusal: string | null;
  markIn: number | null;
  markOut: number | null;
  waveformToken: number;
  waveformStatus: 'idle' | 'loading' | 'ready' | 'empty' | 'unavailable';
  waveformPeaks: number[];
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
  holeResult: null,
  statusFocus: null,
  removedWarning: null,
  bench: '',
  frameRefusal: null,
  markIn: null,
  markOut: null,
  waveformToken: 0,
  waveformStatus: 'idle',
  waveformPeaks: [],
};

let scrub: ScrubState = idleScrub();
let scrubPreview: number | null = null;
let applyingSeek = false;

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
          <div class="bar-head">
            <h2>Исходник</h2>
            <p class="hint">Клавиши I и O ставят вход и выход. Новый вырез добавляется к прежним.</p>
          </div>
          <div class="bar" data-source-bar></div>
          <canvas class="waveform" data-waveform width="640" height="46"></canvas>
          <p class="waveform-caption" data-waveform-caption></p>
        </div>
        <div class="bar-block">
          <h2>Таймлайн после склейки</h2>
          <div class="bar" data-output-bar></div>
        </div>
        <div class="holes-wrap" data-holes-wrap hidden>
          <h2>Дырки</h2>
          <ul class="holes" data-holes></ul>
        </div>
        <div class="toolbar range-row">
          <label class="field">Вход, с<input data-range-in type="number" min="0" step="0.001" value="0" /></label>
          <label class="field">Выход, с<input data-range-out type="number" min="0" step="0.001" value="10" /></label>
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
    <section class="block">
    <h2 class="section-title">Экспорт MP4</h2>
    <p class="note">
      Быстрый путь копирует сжатые пакеты от ближайшего keyframe и не обещает рез до кадра.
      Точный путь тоже копирует пакеты, но с предыдущего keyframe, и прячет лишние кадры
      edit list'ом MP4. WebCodecs-вклейка GOP сюда не входит: энкодер браузера пишет другой SPS.
      «Скачать hole.mp4» собирает все вырезанные куски тем же copy-path и не заменяет экспорт
      того, что осталось. Разрез мимо keyframe удлиняет каждый кусок максимум на один GOP с каждого края.
    </p>
    <div class="export-row">
      <div class="action-group">
        <p class="group-label">Остаток таймлайна</p>
        <div class="toolbar">
          <button type="button" data-export-opfs disabled>Экспорт в OPFS</button>
          <button type="button" class="quiet" data-export-save disabled>Сохранить как…</button>
          <button type="button" class="quiet" data-download disabled>Скачать cut.mp4</button>
        </div>
        <label class="check"><input data-precise type="checkbox" /> Точный рез (edit list, без перекодирования)</label>
      </div>
      <div class="action-group action-group-hole">
        <p class="group-label">Все вырезанные куски</p>
        <div class="toolbar">
          <button type="button" class="download-hole" data-download-hole disabled>Скачать hole.mp4</button>
        </div>
      </div>
    </div>
    <p class="note" data-export-status></p>
    <pre data-report hidden></pre>
    </section>
    <section class="block">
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
    </section>
    <a
      class="repo-link"
      data-repo
      href="https://github.com/Saturnych/opfs-video-cut"
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Репозиторий на GitHub"
      title="Репозиторий на GitHub"
    >
      <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true">
        <path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z"/>
      </svg>
    </a>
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
  clearExports();
  render();
  void refreshPlan();
});
$('[data-cut-range]').addEventListener('click', () => {
  const start = Number($<HTMLInputElement>('[data-range-in]').value);
  const end = Number($<HTMLInputElement>('[data-range-out]').value);
  applyCut((timeline) => timeline ? cutRange(timeline, start, end) : timeline);
});
$('[data-range-in]').addEventListener('input', () => {
  state.markIn = readMarkInput('[data-range-in]');
  renderBars();
});
$('[data-range-out]').addEventListener('input', () => {
  state.markOut = readMarkInput('[data-range-out]');
  renderBars();
});
$('[data-export-opfs]').addEventListener('click', () => { void runExport(undefined); });
$('[data-export-save]').addEventListener('click', () => { void saveAs(); });
$('[data-download]').addEventListener('click', () => { void downloadCut(); });
$('[data-download-hole]').addEventListener('click', () => { void downloadHole(); });
$('[data-bench-run]').addEventListener('click', () => { void runBench(readBenchBytes()); });
$('[data-bench-1gb]').addEventListener('click', () => {
  $<HTMLInputElement>('[data-bench-size]').value = '1024';
  void runBench(1024 * 1024 * 1024);
});
bindScrub('[data-source-bar]', 'source');
bindScrub('[data-output-bar]', 'output');

video.addEventListener('play', () => requestAnimationFrame(tick));
video.addEventListener('seeked', () => {
  if (applyingSeek) return;
  if (scrub.inFlight) applyScrubStep(settleScrub(scrub));
  if (!scrub.inFlight && !scrub.dragging) scrubPreview = null;
  if (!state.timeline) return;
  renderTimes();
});
video.addEventListener('timeupdate', () => renderTimes());

document.addEventListener('keydown', (event) => {
  const target = event.target as HTMLElement | null;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
  if (event.code === 'Space') {
    event.preventDefault();
    togglePlay();
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.code === 'KeyI') {
    event.preventDefault();
    placeMark('in');
  } else if (event.code === 'KeyO') {
    event.preventDefault();
    placeMark('out');
  }
});

function applyCut(change: (timeline: Timeline | null) => Timeline | null): void {
  if (!state.timeline) return;
  const started = performance.now();
  const next = change(state.timeline);
  state.cutMs = performance.now() - started;
  state.timeline = next;
  clearExports();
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
  if (!state.file || scrub.dragging) return;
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
  clearExports();
  state.markIn = null;
  state.markOut = null;
  state.cutMs = null;
  startWaveform(file);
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
  if (!state.file || !state.timeline) {
    state.frameRefusal = null;
    return;
  }
  const started = performance.now();
  try {
    state.plan = await backend.plan(state.file, state.timeline);
    state.planMs = performance.now() - started;
    state.frameRefusal = frameRefusalForCurrent();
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
    state.statusFocus = 'timeline';
    state.busy = null;
    render();
  } catch (error) {
    state.busy = null;
    showError(error);
    render();
  }
}

async function downloadCut(): Promise<void> {
  await downloadStored('cut.mp4');
}

async function downloadHole(): Promise<void> {
  if (!state.file || !state.timeline) return;
  if (!(removedDuration(state.timeline) > TIME_EPS)) {
    state.removedWarning = NOTHING_REMOVED_MESSAGE;
    state.error = null;
    render();
    return;
  }
  state.removedWarning = null;
  state.busy = 'Экспорт выреза…';
  state.error = null;
  render();
  try {
    const result = await backend.exportFile(state.file, state.timeline, 'removed', undefined, (progress) => {
      state.busy = `вырез ${progress.phase}: пакетов ${progress.packets}, прочитано ${formatBytes(progress.bytesRead)}, записано ${formatBytes(progress.bytesWritten)}`;
      $('[data-export-status]').textContent = state.busy;
    });
    state.holeResult = result;
    state.statusFocus = 'hole';
    state.busy = null;
    render();
    await downloadStored(result.outputName);
  } catch (error) {
    state.busy = null;
    if (errorCode(error) === 'NOTHING_REMOVED') {
      state.removedWarning = error instanceof Error ? error.message : NOTHING_REMOVED_MESSAGE;
      state.error = null;
      render();
      return;
    }
    showError(error);
    render();
  }
}

function clearExports(): void {
  state.exportResult = null;
  state.holeResult = null;
  state.statusFocus = null;
  state.removedWarning = null;
}

async function downloadStored(name: string): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(name);
  const file = await handle.getFile();
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error && 'code' in error) return String((error as { code?: unknown }).code ?? '');
  return '';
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

function bindScrub(selector: string, kind: 'source' | 'output'): void {
  const bar = $<HTMLElement>(selector);
  let armed = false;
  bar.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    if (sourceTimeAt(kind, event) == null) return;
    event.preventDefault();
    bar.setPointerCapture(event.pointerId);
    armed = true;
  });
  bar.addEventListener('pointermove', (event) => {
    if (!armed && !scrub.dragging) return;
    if (event.pointerType === 'mouse' && event.buttons === 0) return;
    const time = sourceTimeAt(kind, event);
    if (time == null) return;
    scrubPreview = time;
    if (!scrub.dragging) applyScrubStep(beginScrub(scrub, !video.paused));
    applyScrubStep(moveScrub(scrub, time, typeof video.fastSeek === 'function', state.plan?.keyframeTimes ?? null));
    renderTimes();
  });
  const finish = (event: PointerEvent) => {
    if (!armed && !scrub.dragging) return;
    armed = false;
    const time = sourceTimeAt(kind, event);
    if (scrub.dragging) {
      if (time == null) {
        scrubPreview = null;
        applyScrubStep(endScrub(scrub, Number.NaN));
        return;
      }
      scrubPreview = time;
      applyScrubStep(endScrub(scrub, time));
      renderTimes();
      return;
    }
    if (time == null) return;
    applyScrubStep(endScrub(beginScrub(scrub, false).state, time));
  };
  bar.addEventListener('pointerup', finish);
  bar.addEventListener('pointercancel', finish);
}

function sourceTimeAt(kind: 'source' | 'output', event: PointerEvent): number | null {
  if (!state.info || !state.timeline) return null;
  const bar = event.currentTarget as HTMLElement;
  const rect = bar.getBoundingClientRect();
  const ratio = rect.width > 0 ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) : 0;
  if (kind === 'output') {
    return mapTimelineToSource(state.timeline, ratio * timelineDuration(state.timeline));
  }
  let sourceTime = ratio * state.info.duration;
  if (mapSourceToTimeline(state.timeline, sourceTime) == null) {
    const next = nextKeepAfter(state.timeline, sourceTime);
    sourceTime = next ? next.sourceIn : (state.timeline.keeps.at(-1)?.sourceOut ?? 0);
  }
  return sourceTime;
}

function applyScrubStep(step: ScrubStep): void {
  scrub = step.state;
  if (step.pause) video.pause();
  if (step.seek) {
    performSeek(step.seek);
    return;
  }
  if (step.play) {
    scrubPreview = null;
    void video.play();
  }
  render();
}

function performSeek(seek: IssuedSeek): void {
  if (seek.method === 'fastSeek' && typeof video.fastSeek !== 'function') {
    applyScrubStep(settleScrub(scrub));
    return;
  }
  applyingSeek = true;
  try {
    if (seek.method === 'fastSeek') video.fastSeek(seek.time);
    else video.currentTime = seek.time;
  } finally {
    applyingSeek = false;
  }
  if (!video.seeking) applyScrubStep(settleScrub(scrub));
}

function displayedSourceTime(): number {
  return scrubPreview ?? (video.currentTime || 0);
}

function frameRefusalForCurrent(): string | null {
  const videoInfo = state.info?.video;
  const times = state.plan?.keyframeTimes;
  if (!state.timeline || !state.info || !videoInfo || !times?.length || !videoInfo.frameRate) return null;
  try {
    const index = normalizeKeyframes(times, state.info.duration);
    return preciseFrameRefusal(state.timeline, index, {
      width: videoInfo.codedWidth,
      height: videoInfo.codedHeight,
      bytesPerPixel: GOP_FRAME_BYTES_PER_PIXEL,
      frameRate: videoInfo.frameRate,
      deviceMemoryGib: deviceMemoryGibFrom(navigator),
    });
  } catch {
    return null;
  }
}

function render(): void {
  app.dataset.state = state.file ? 'ready' : 'empty';
  const hasFile = Boolean(state.file && state.timeline);
  for (const selector of ['[data-play]', '[data-cut-middle]', '[data-reset]', '[data-cut-range]', '[data-export-opfs]', '[data-export-save]', '[data-download-hole]']) {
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
  status.textContent = state.busy ?? exportStatus();
  const report = $<HTMLPreElement>('[data-report]');
  report.hidden = !state.exportResult && !state.holeResult && !state.plan;
  report.textContent = JSON.stringify({
    cutMs: state.cutMs,
    planMs: state.planMs,
    plan: reportPlan(state.plan),
    frameRefusal: state.frameRefusal,
    export: state.exportResult,
    hole: state.holeResult,
  }, null, 2);
  const bench = $<HTMLPreElement>('[data-bench]');
  bench.hidden = state.bench.length === 0;
  bench.textContent = state.bench;
  renderHoles();
  drawWaveform();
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
    ...(state.plan?.removed?.warnings ?? []),
    ...(preciseOn ? state.plan?.precise?.warnings ?? [] : []),
  ];
  if (state.plan?.shrinkError) texts.push(state.plan.shrinkError);
  if (state.plan?.removedError) texts.push(state.plan.removedError);
  if (state.plan?.preciseError) texts.push(state.plan.preciseError);
  if (state.removedWarning) texts.push(state.removedWarning);
  if (state.frameRefusal) texts.push(state.frameRefusal);
  warnings.innerHTML = texts.map(() => '<li></li>').join('');
  warnings.querySelectorAll('li').forEach((item, index) => { item.textContent = texts[index]; });
}

function renderBars(): void {
  const source = $<HTMLElement>('[data-source-bar]');
  const output = $<HTMLElement>('[data-output-bar]');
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
  const shown = displayedSourceTime();
  renderMarks(source, duration);
  source.append(playhead(shown / duration));
  const mapped = mapSourceToTimeline(state.timeline, shown);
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
  const shown = displayedSourceTime();
  const timelineTime = state.timeline ? mapSourceToTimeline(state.timeline, shown) : null;
  $('[data-tl-time]').textContent = formatTime(timelineTime ?? 0);
  $('[data-src-time]').textContent = formatTime(shown);
  const snap = state.plan?.shrink;
  const snapText = snap
    ? `${formatMs(state.cutMs ?? 0)}; фактически ${snap.actualRemoved.toFixed(3)} с`
    : formatMs(state.cutMs ?? Number.NaN);
  $('[data-cut-ms]').textContent = state.cutMs == null ? '—' : snapText;
  if (state.timeline && state.info) renderBars();
}

function reportPlan(plan: PlanDescription | null): Omit<PlanDescription, 'keyframeTimes'> | null {
  if (!plan) return null;
  return {
    shrink: plan.shrink,
    shrinkError: plan.shrinkError,
    precise: plan.precise,
    preciseError: plan.preciseError,
    removed: plan.removed,
    removedError: plan.removedError,
    keyframeCount: plan.keyframeCount,
    indexMs: plan.indexMs,
    bytesRead: plan.bytesRead,
    uniqueBytesRead: plan.uniqueBytesRead,
  };
}

function exportStatus(): string {
  if (state.statusFocus === 'hole' && state.holeResult) {
    return `Вырез готов за ${formatMs(state.holeResult.report.elapsedMs)}, ${state.holeResult.writer}, ${formatBytes(state.holeResult.outputBytes)}`;
  }
  if (state.exportResult) {
    return `Готово за ${formatMs(state.exportResult.report.elapsedMs)}, ${state.exportResult.writer}, ${formatBytes(state.exportResult.outputBytes)}`;
  }
  return '';
}

function showError(error: unknown): void {
  state.error = error instanceof Error ? error.message : String(error);
  render();
}

function placeMark(which: 'in' | 'out'): void {
  if (!state.info) return;
  const time = clampMark(displayedSourceTime(), state.info.duration);
  if (time == null) return;
  const field = $<HTMLInputElement>(which === 'in' ? '[data-range-in]' : '[data-range-out]');
  field.value = time.toFixed(3);
  if (which === 'in') state.markIn = time;
  else state.markOut = time;
  render();
}

function readMarkInput(selector: string): number | null {
  const raw = $<HTMLInputElement>(selector).value.trim();
  if (raw === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  if (!state.info) return value;
  return clampMark(value, state.info.duration);
}

function renderMarks(bar: HTMLElement, duration: number): void {
  const geometry = markGeometry(state.markIn, state.markOut, duration);
  if (geometry.spanLeft != null && geometry.spanWidth != null) {
    const span = document.createElement('div');
    span.className = 'mark-span';
    span.style.left = `${geometry.spanLeft * 100}%`;
    span.style.width = `${geometry.spanWidth * 100}%`;
    bar.append(span);
  }
  if (geometry.inRatio != null) bar.append(markTick('in', geometry.inRatio));
  if (geometry.outRatio != null) bar.append(markTick('out', geometry.outRatio));
}

function markTick(kind: 'in' | 'out', ratio: number): HTMLDivElement {
  const node = document.createElement('div');
  node.className = `mark mark-${kind}`;
  node.style.left = `${ratio * 100}%`;
  const label = document.createElement('span');
  label.textContent = kind === 'in' ? 'вход' : 'выход';
  node.append(label);
  return node;
}

function renderHoles(): void {
  const wrap = $<HTMLElement>('[data-holes-wrap]');
  const list = $<HTMLElement>('[data-holes]');
  const spans = state.timeline ? holes(state.timeline) : [];
  wrap.hidden = spans.length === 0;
  list.replaceChildren();
  for (const span of spans) {
    const item = document.createElement('li');
    item.textContent = `${formatTime(span.sourceIn)}–${formatTime(span.sourceOut)}`;
    list.append(item);
  }
}

function startWaveform(file: File): void {
  const token = state.waveformToken + 1;
  state.waveformToken = token;
  state.waveformStatus = 'loading';
  state.waveformPeaks = [];
  void backend.waveform(file).then((result) => {
    if (token !== state.waveformToken) return;
    if (!result.hasAudio) {
      state.waveformStatus = 'empty';
      state.waveformPeaks = [];
    } else if (result.decoded === 0 || result.peaks.length === 0) {
      state.waveformStatus = 'unavailable';
      state.waveformPeaks = [];
    } else {
      state.waveformStatus = 'ready';
      state.waveformPeaks = result.peaks;
    }
    render();
  }).catch(() => {
    if (token !== state.waveformToken) return;
    state.waveformStatus = 'unavailable';
    state.waveformPeaks = [];
    render();
  });
}

function waveformCaption(): string {
  if (!state.file) return '';
  if (state.waveformStatus === 'loading') return 'Считаю волну…';
  if (state.waveformStatus === 'empty') return 'Нет звука';
  if (state.waveformStatus === 'unavailable') return 'Волна не посчиталась';
  return '';
}

function drawWaveform(): void {
  const canvas = $<HTMLCanvasElement>('[data-waveform]');
  const caption = $('[data-waveform-caption]');
  const text = waveformCaption();
  caption.textContent = text;
  canvas.setAttribute('aria-label', text || 'Волна звука');
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!(width > 0) || !(height > 0)) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const bitmapWidth = Math.max(1, Math.round(width * dpr));
  const bitmapHeight = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== bitmapWidth || canvas.height !== bitmapHeight) {
    canvas.width = bitmapWidth;
    canvas.height = bitmapHeight;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const theme = getComputedStyle(document.documentElement);
  const ink = theme.getPropertyValue('--keep').trim() || '#e6d5b6';
  const muted = theme.getPropertyValue('--line').trim() || '#3d362e';
  const mid = height / 2;
  ctx.strokeStyle = muted;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, mid);
  ctx.lineTo(width, mid);
  ctx.stroke();
  const peaks = normalizePeaks(state.waveformPeaks);
  if (peaks.length > 0) {
    const gap = 1;
    const barWidth = Math.max(1, (width - gap * (peaks.length - 1)) / peaks.length);
    ctx.fillStyle = ink;
    peaks.forEach((peak, index) => {
      const barHeight = Math.max(peak > 0 ? 2 : 0, peak * (height - 6));
      const x = index * (barWidth + gap);
      ctx.fillRect(x, mid - barHeight / 2, barWidth, barHeight);
    });
  }
  const duration = state.info?.duration ?? 0;
  if (state.timeline && duration > 0) {
    ctx.fillStyle = 'rgba(212, 83, 58, 0.28)';
    for (const hole of holes(state.timeline)) {
      const x = (hole.sourceIn / duration) * width;
      const w = ((hole.sourceOut - hole.sourceIn) / duration) * width;
      ctx.fillRect(x, 0, w, height);
    }
  }
}

const waveformCanvas = $<HTMLCanvasElement>('[data-waveform]');
if (typeof ResizeObserver !== 'undefined') {
  const waveformObserver = new ResizeObserver(() => drawWaveform());
  waveformObserver.observe(waveformCanvas);
}

render();
