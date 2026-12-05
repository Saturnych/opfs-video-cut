import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const base = process.env.BENCH_URL ?? 'http://127.0.0.1:5173/';
const port = 9333;
const profile = '/tmp/nle-chrome-scale';
const artifactDir = '/opt/cursor/artifacts';
mkdirSync(profile, { recursive: true });
mkdirSync(artifactDir, { recursive: true });

const files = [
  { label: '1gb', path: '/tmp/nle-fixtures/bench-1gb.mp4' },
  { label: '5gb', path: '/tmp/nle-fixtures/bench-5gb.mp4' },
  { label: '10gb', path: '/tmp/nle-fixtures/bench-10gb.mp4' },
];

const context = await chromium.launchPersistentContext(profile, {
  executablePath: '/usr/local/bin/google-chrome',
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--headless=new',
    '--enable-precise-memory-info',
    '--unlimited-storage',
    `--remote-debugging-port=${port}`,
  ],
});
const page = context.pages()[0] ?? await context.newPage();
page.setDefaultTimeout(900_000);
const logs = [];
page.on('console', (message) => logs.push(`${message.type()}: ${message.text()}`));
page.on('pageerror', (error) => logs.push(`pageerror: ${error.message}`));

const report = {
  startedAt: new Date().toISOString(),
  methodology: {
    workerHeap: 'CDP Runtime.getHeapUsage on the Dedicated Worker target (webSocketDebuggerUrl). performance.memory and performance.measureUserAgentSpecificMemory are not implemented in this worker.',
    pageHeap: 'The same CDP call on the page target. This is the figure the previous README reported via JSHeapUsedSize.',
    steady: 'Median of worker usedSize samples from the middle 70% of the export. Peak is the max sample.',
    rss: 'VmRSS of chrome processes while the export runs. RSS includes the renderer and file-backed pages, so it is an upper bound, not the JS heap.',
    quota: 'Persistent Chrome profile on the large disk. The earlier ~2.5 GB quota belonged to Playwright’s default temporary profile.',
    sink: 'Export goes to OPFS through FileSystemSyncAccessHandle in the worker. The output is deleted after each size.',
  },
  runs: [],
};

try {
  await page.goto(base);
  await page.waitForSelector('[data-open]');
  await page.waitForTimeout(400);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const workerTarget = targets.find((target) => target.type === 'worker');
  const pageTarget = targets.find((target) => target.type === 'page' && target.url.startsWith(base));
  if (!workerTarget?.webSocketDebuggerUrl || !pageTarget?.webSocketDebuggerUrl) {
    throw new Error(`Нет CDP-целей: ${targets.map((target) => target.type).join(', ')}`);
  }
  const worker = await openCdp(workerTarget.webSocketDebuggerUrl);
  const tab = await openCdp(pageTarget.webSocketDebuggerUrl);
  await worker.send('Runtime.enable');
  await tab.send('Runtime.enable');
  report.apis = await worker.send('Runtime.evaluate', {
    expression: `({
      memory: typeof performance.memory,
      measure: typeof performance.measureUserAgentSpecificMemory,
    })`,
    returnByValue: true,
  }).then((message) => message.result?.result?.value);

  report.storage = await page.evaluate(async () => {
    const persisted = await navigator.storage.persist();
    const estimate = await navigator.storage.estimate();
    return { persisted, quota: estimate.quota ?? null, usage: estimate.usage ?? null };
  });

  for (const file of files) {
    const size = statSync(file.path).size;
    const run = { label: file.label, fileBytes: size, error: null };
    try {
      await openFile(page, file.path);
      await page.uncheck('[data-precise]');
      const samples = [];
      let polling = true;
      const poll = (async () => {
        while (polling) {
          try {
            const [workerHeap, pageHeap] = await Promise.all([
              heapUsage(worker),
              heapUsage(tab),
            ]);
            samples.push({
              at: Date.now(),
              workerUsed: workerHeap?.usedSize ?? null,
              workerTotal: workerHeap?.totalSize ?? null,
              pageUsed: pageHeap?.usedSize ?? null,
              pageTotal: pageHeap?.totalSize ?? null,
              ...chromeRss(),
            });
          } catch (error) {
            samples.push({ at: Date.now(), error: error instanceof Error ? error.message : String(error), workerUsed: null, pageUsed: null, rssMax: 0, rssSum: 0 });
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
      })();
      await clickAndWait(page, '[data-cut-middle]', '[data-report]');
      const exportStarted = Date.now();
      await clickAndWait(page, '[data-export-opfs]', '[data-report]', 'measuredDuration');
      const wallMs = Date.now() - exportStarted;
      polling = false;
      await poll;
      const duringExport = samples.filter((sample) => sample.at >= exportStarted);
      const error = await visibleError(page);
      const body = JSON.parse(await page.locator('[data-report]').textContent());
      if (error) throw new Error(error);
      const exported = body.export;
      const workerSamples = duringExport.map((sample) => sample.workerUsed).filter((value) => value != null);
      const pageSamples = duringExport.map((sample) => sample.pageUsed).filter((value) => value != null);
      run.wallMs = wallMs;
      run.edlCutMs = body.cutMs;
      run.planMs = body.planMs;
      run.exportMs = exported.report.elapsedMs;
      run.outputBytes = exported.outputBytes;
      run.outputDuration = exported.report.outputDuration;
      run.measuredDuration = exported.measuredDuration;
      run.bytesRead = exported.report.bytesRead;
      run.uniqueBytesRead = exported.report.uniqueBytesRead;
      run.readCalls = exported.report.readCalls;
      run.bytesWritten = exported.report.bytesWritten;
      run.writeCalls = exported.report.writeCalls;
      run.sinkWrites = exported.sinkWrites;
      run.sinkBytes = exported.sinkBytes;
      run.packetsCopied = exported.report.packetsCopied;
      run.packetsReencoded = exported.report.packetsReencoded;
      run.writer = exported.writer;
      run.worker = summarize(workerSamples);
      run.page = summarize(pageSamples);
      run.rss = summarizeRss(duringExport);
      run.sampleCount = duringExport.length;
      run.readThroughputMBps = exported.report.uniqueBytesRead / (exported.report.elapsedMs / 1000) / 1e6;
      run.writeThroughputMBps = exported.report.bytesWritten / (exported.report.elapsedMs / 1000) / 1e6;
      await page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry('cut.mp4').catch(() => undefined);
      });
    } catch (error) {
      run.error = error instanceof Error ? error.message : String(error);
    }
    report.runs.push(run);
    writeFileSync('bench/scale-report.json', JSON.stringify(report, null, 2));
    console.log(JSON.stringify(run, null, 2));
    if (run.error) break;
  }
} finally {
  report.console = logs.slice(-30);
  report.finishedAt = new Date().toISOString();
  writeFileSync('bench/scale-report.json', JSON.stringify(report, null, 2));
  await context.close();
}

function summarize(values) {
  if (values.length === 0) return null;
  const peak = Math.max(...values);
  const start = Math.floor(values.length * 0.15);
  const end = Math.max(start + 1, Math.ceil(values.length * 0.85));
  const middle = values.slice(start, end).slice().sort((a, b) => a - b);
  const median = middle[Math.floor(middle.length / 2)];
  return { peak, steadyMedian: median, samples: values.length, first: values[0], last: values[values.length - 1] };
}

function summarizeRss(samples) {
  const maxes = samples.map((sample) => sample.rssMax).filter((value) => value > 0);
  const sums = samples.map((sample) => sample.rssSum).filter((value) => value > 0);
  if (maxes.length === 0) return null;
  return {
    processMaxPeak: Math.max(...maxes),
    processSumPeak: Math.max(...sums),
    processSumSteady: summarize(sums)?.steadyMedian ?? null,
  };
}

function chromeRss() {
  try {
    const text = execFileSync('ps', ['-eo', 'rss=,cmd='], { encoding: 'utf8' });
    const rows = text.split('\n')
      .filter((line) => line.includes('chrome') || line.includes('chromium'))
      .map((line) => Number(line.trim().split(/\s+/)[0]))
      .filter((value) => value > 0);
    return {
      rssMax: rows.length ? Math.max(...rows) * 1024 : 0,
      rssSum: rows.reduce((sum, value) => sum + value, 0) * 1024,
    };
  } catch {
    return { rssMax: 0, rssSum: 0 };
  }
}

async function heapUsage(session) {
  const message = await session.send('Runtime.getHeapUsage');
  return message.result;
}

async function openFile(page, path) {
  const name = path.split('/').pop();
  await page.setInputFiles('[data-file-input]', path);
  await page.waitForFunction((fileName) => {
    const text = document.querySelector('[data-meta]')?.textContent ?? '';
    return text.includes(fileName) && text.includes('avc');
  }, name);
}

async function clickAndWait(page, selector, probe, needle = '') {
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

async function visibleError(page) {
  const box = page.locator('[data-error]');
  if (await box.isHidden()) return null;
  const text = (await box.textContent())?.trim() ?? '';
  return text || null;
}

function openCdp(url) {
  const ws = new WebSocket(url);
  let next = 1;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve({ send }));
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id || !pending.has(message.id)) return;
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message || JSON.stringify(message.error)));
      else waiter.resolve(message);
    });
    ws.addEventListener('error', () => reject(new Error(`CDP websocket failed for ${url}`)));
  });
}
