import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5173/';
const stage = process.argv[2] ?? 'all';
const artifactDir = '/opt/cursor/artifacts';
mkdirSync(artifactDir, { recursive: true });

const browser = await chromium.launch({
  executablePath: '/usr/local/bin/google-chrome',
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--headless=new',
    '--enable-precise-memory-info',
    '--unlimited-storage',
  ],
});
const page = await browser.newPage();
page.setDefaultTimeout(600_000);
const logs = [];
page.on('console', (message) => logs.push(`${message.type()}: ${message.text()}`));
page.on('pageerror', (error) => logs.push(`pageerror: ${error.message}`));

const report = {
  startedAt: new Date().toISOString(),
  stages: {},
};

try {
  await page.goto(base);
  await page.waitForSelector('[data-open]');
  report.storage = await page.evaluate(async () => {
    const persisted = await navigator.storage.persist?.();
    const estimate = await navigator.storage.estimate();
    return { persisted: Boolean(persisted), quota: estimate.quota ?? null, usage: estimate.usage ?? null };
  });
  if (stage === 'all' || stage === 'small') await runSmall();
  if (stage === 'all' || stage === 'precise') await runPrecise();
  if (stage === 'all' || stage === 'io') await runIo();
  if (stage === 'all' || stage === 'large') await runLarge();
} finally {
  report.console = logs.slice(-40);
  writeFileSync('bench/last-report.json', JSON.stringify(report, null, 2));
  await browser.close();
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function openFile(path) {
  await page.setInputFiles('[data-file-input]', path);
  await page.waitForFunction(() => {
    const text = document.querySelector('[data-meta]')?.textContent ?? '';
    return text.includes('avc');
  });
}

async function readJson() {
  const text = await page.locator('[data-report]').innerText();
  return JSON.parse(text);
}

async function clickAndWait(selector, probe, needle = '') {
  const before = await page.locator(probe).textContent().catch(() => '') ?? '';
  await page.click(selector);
  await page.waitForFunction(({ probeSelector, beforeText, needleText }) => {
    const text = document.querySelector(probeSelector)?.textContent ?? '';
    const errorText = (document.querySelector('[data-error]')?.textContent ?? '').trim();
    if (errorText.length > 0 && !beforeText.includes(errorText)) return true;
    if (needleText) return text.includes(needleText) && text !== beforeText;
    return text.length > 0 && text !== beforeText;
  }, { probeSelector: probe, beforeText: before, needleText: needle });
}

async function visibleError() {
  const box = page.locator('[data-error]');
  if (await box.isHidden()) return null;
  return (await box.innerText()).trim();
}

async function runSmall() {
  await openFile('/tmp/nle-fixtures/sample-12s.mp4');
  await page.screenshot({ path: `${artifactDir}/01-opened.png` });
  const before = await readJson();
  const started = Date.now();
  await clickAndWait('[data-cut-middle]', '[data-cut-ms]');
  const cutMs = Date.now() - started;
  await page.screenshot({ path: `${artifactDir}/02-cut-middle.png` });
  await clickAndWait('[data-export-opfs]', '[data-report]', 'measuredDuration');
  const after = await readJson();
  const error = await visibleError();
  assert(!error, `Экспорт маленького файла: ${error}`);
  assert(after.export.writer === 'sync-access-handle', 'Маленький экспорт должен писаться sync handle в OPFS');
  assert(after.export.report.packetsReencoded === 0, 'Shrink не должен перекодировать пакеты');
  assert(after.cutMs < 20, `EDL среза занял ${after.cutMs} мс`);
  report.stages.small = {
    uiCutRoundtripMs: cutMs,
    edlCutMs: after.cutMs,
    planMs: after.planMs,
    inspectUniqueBytes: before.plan?.uniqueBytesRead ?? null,
    export: summarizeExport(after.export),
  };
  await deleteOpfs('cut.mp4');
}

async function runPrecise() {
  await openFile('/tmp/nle-fixtures/sample-12s.mp4');
  await page.fill('[data-range-in]', '5.5');
  await page.fill('[data-range-out]', '7.5');
  await clickAndWait('[data-cut-range]', '[data-report]');
  const planned = await readJson();
  await page.check('[data-precise]');
  await clickAndWait('[data-export-opfs]', '[data-report]', 'measuredDuration');
  const error = await visibleError();
  const body = await readJson();
  let decoded = null;
  if (!error && body.export) {
    const bytes = await readOpfs('cut.mp4');
    writeFileSync('/tmp/nle-fixtures/precise-out.mp4', bytes);
    const duration = Number(execFileSync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0',
      '/tmp/nle-fixtures/precise-out.mp4',
    ], { encoding: 'utf8' }).trim());
    execFileSync('ffmpeg', ['-v', 'error', '-i', '/tmp/nle-fixtures/precise-out.mp4', '-f', 'null', '-'], { stdio: 'ignore' });
    decoded = { duration, bytes: bytes.byteLength };
    await deleteOpfs('cut.mp4');
  }
  report.stages.precise = {
    plan: {
      reencodeSeconds: planned.plan?.precise?.reencodeSeconds ?? null,
      copySeconds: planned.plan?.precise?.copySeconds ?? null,
      preciseError: planned.plan?.preciseError ?? null,
    },
    error,
    export: body.export ? summarizeExport(body.export) : null,
    decoded,
  };
  if (error) throw new Error(`Точный путь не собрал файл: ${error}`);
  assert(decoded && decoded.duration > 9.8 && decoded.duration < 10.3, `Длительность точного среза ${decoded?.duration}`);
}

async function runIo() {
  const sizes = stage === 'io' ? [32 * 1024 * 1024, 1024 * 1024 * 1024] : [32 * 1024 * 1024, 1024 * 1024 * 1024];
  const results = [];
  for (const bytes of sizes) {
    await page.fill('[data-bench-size]', String(bytes / (1024 * 1024)));
    await page.fill('[data-bench-payload]', '5120');
    await page.check('[data-bench-drop]');
    const started = Date.now();
    await clickAndWait('[data-bench-run]', '[data-bench]', '"writable"');
    const text = await page.locator('[data-bench]').textContent() ?? '';
    if (!text.trim().startsWith('{')) {
      const errorText = await visibleError();
      const status = await page.locator('[data-export-status]').textContent();
      throw new Error(`Нет JSON бенчмарка. status=${status} error=${errorText} text=${JSON.stringify(text).slice(0, 300)}`);
    }
    const parsed = JSON.parse(text);
    results.push({
      wallMs: Date.now() - started,
      fileBytes: parsed.created.size,
      createMs: parsed.created.elapsedMs,
      syncMedianMs: parsed.sync.medianMs,
      syncSamplesMs: parsed.sync.samplesMs,
      syncVerified: parsed.sync.verified,
      syncHead: parsed.sync.headPreserved,
      syncTail: parsed.sync.tailPreserved,
      writableMs: parsed.writable.elapsedMs,
      writableVerified: parsed.writable.verified,
      writableHead: parsed.writable.headPreserved,
      writableTail: parsed.writable.tailPreserved,
      writableSizeAfter: parsed.writable.sizeAfter,
      ratio: parsed.writableToSyncMedian,
    });
    const error = await visibleError();
    assert(!error, `Бенчмарк I/O: ${error}`);
  }
  report.stages.io = results;
  const small = results[0];
  const large = results[1];
  assert(small.syncVerified && large.syncVerified, 'Sync-запись не прочиталась обратно');
  assert(large.syncMedianMs < 100, `Sync mid-write 1 ГБ занял ${large.syncMedianMs} мс`);
  assert(large.syncMedianMs < small.syncMedianMs * 8 + 20, 'Sync mid-write вырос вместе с файлом');
}

async function runLarge() {
  await openFile('/tmp/nle-fixtures/bench-1gb.mp4');
  const opened = await readJson();
  await page.screenshot({ path: `${artifactDir}/03-large-opened.png` });
  const started = Date.now();
  await clickAndWait('[data-cut-middle]', '[data-cut-ms]');
  const uiMs = Date.now() - started;
  await page.screenshot({ path: `${artifactDir}/04-large-cut.png` });
  const planned = await readJson();
  await page.uncheck('[data-precise]');
  const session = await page.context().newCDPSession(page);
  await session.send('Performance.enable');
  let jsHeapPeak = 0;
  const heapTimer = setInterval(() => {
    session.send('Performance.getMetrics').then((metrics) => {
      const heap = metrics.metrics.find((metric) => metric.name === 'JSHeapUsedSize')?.value ?? 0;
      if (heap > jsHeapPeak) jsHeapPeak = heap;
    }).catch(() => undefined);
  }, 400);
  await clickAndWait('[data-export-opfs]', '[data-report]', 'measuredDuration');
  clearInterval(heapTimer);
  const error = await visibleError();
  const body = await readJson();
  await page.screenshot({ path: `${artifactDir}/05-large-exported.png` });
  report.stages.large = {
    uiPlanMs: uiMs,
    edlCutMs: body.cutMs,
    planMs: body.planMs,
    inspectUniqueBytes: opened.plan?.uniqueBytesRead ?? null,
    fileBytes: 1272076410,
    sourceDuration: 256,
    error,
    export: body.export ? summarizeExport(body.export) : null,
    warnings: body.plan?.shrink?.warnings ?? [],
    actualRemoved: body.plan?.shrink?.actualRemoved ?? null,
    jsHeapPeak,
  };
  if (error) throw new Error(`Экспорт 1 ГБ: ${error}`);
  assert(body.cutMs < 5, `Превью-срез занял ${body.cutMs} мс`);
  assert(body.export.report.elapsedMs < 180_000, `Copy-path занял ${body.export.report.elapsedMs} мс`);
  assert(body.export.report.packetsReencoded === 0, 'Большой экспорт перекодировал пакеты');
  assert(body.export.measuredDuration > 240 && body.export.measuredDuration < 250, `Длительность выхода ${body.export.measuredDuration}`);
  const heap = body.export.report.heapPeak ?? jsHeapPeak;
  if (heap > 0) assert(heap < 512 * 1024 * 1024, `Пик кучи ${heap}`);
  await deleteOpfs('cut.mp4');
}

function summarizeExport(result) {
  return {
    writer: result.writer,
    outputBytes: result.outputBytes,
    measuredDuration: result.measuredDuration,
    measuredUniqueBytes: result.measuredUniqueBytes,
    elapsedMs: result.report.elapsedMs,
    bytesRead: result.report.bytesRead,
    uniqueBytesRead: result.report.uniqueBytesRead,
    bytesWritten: result.report.bytesWritten,
    packetsCopied: result.report.packetsCopied,
    packetsReencoded: result.report.packetsReencoded,
    outputDuration: result.report.outputDuration,
    actualRemoved: result.report.actualRemoved,
    edgeError: result.report.edgeError,
    heapPeak: result.report.heapPeak,
    warnings: result.report.warnings,
  };
}

async function readOpfs(name) {
  const parts = await page.evaluate(async (fileName) => {
    const handle = await (await navigator.storage.getDirectory()).getFileHandle(fileName);
    const file = await handle.getFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const encoded = [];
    const size = 0x4000;
    for (let offset = 0; offset < bytes.length; offset += size) {
      let text = '';
      const slice = bytes.subarray(offset, offset + size);
      for (let index = 0; index < slice.length; index += 1) text += String.fromCharCode(slice[index]);
      encoded.push(btoa(text));
    }
    return encoded;
  }, name);
  const buffers = parts.map((part) => Buffer.from(part, 'base64'));
  return Buffer.concat(buffers);
}

async function deleteOpfs(name) {
  await page.evaluate(async (fileName) => {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(fileName).catch(() => undefined);
  }, name);
}

console.log(JSON.stringify(report, null, 2));
