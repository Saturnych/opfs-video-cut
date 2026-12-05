# Srez

[Русский](README.ru.md)

A browser editing prototype. The page is titled «Срез». It opens a local file of 1–10 GB and cuts about 10 seconds out of the middle without rewriting the source and without re-encoding the picture.

This answers [Timur Shemsedinov's challenge](https://x.com/tshemsedinov/status/2128947000817156404). There is no server, no Electron, and no ffmpeg.wasm: that runtime has a heap ceiling and a slow software encoder.

A GitHub mark in the corner of the page opens [Saturnych/opfs-video-cut](https://github.com/Saturnych/opfs-video-cut) in a new tab.

## How it is built

The source stays a file on disk. The edit is an EDL: a list of spans `[sourceIn, sourceOut)`. Changing the timeline does not read media. The player is an ordinary `<video>` with an object URL of the same `File` (a reference, not a copy in the JS heap). When playback reaches a hole, the page seeks `currentTime` to the next kept span. Space and «Пуск» / «Пауза» start and pause. A drag on the timeline ignores play until the pointer is released.

| Layer | Where it lives | What it does |
| --- | --- | --- |
| Timeline, GOP plan, I/O estimate | main tab, pure functions | milliseconds, no file |
| Preview | `<video>` plus the time readout | the browser reads ranges from disk |
| Demux, packet copy, mux | Dedicated Worker | mediabunny, `Blob` slices, streamed write |
| Random 4–8 KB write | the same Dedicated Worker | `FileSystemSyncAccessHandle`, OPFS only |
| Waveform | the same Dedicated Worker | at most 64 audio packets, no video decode |

`createSyncAccessHandle()` exists, by specification, only in a Dedicated Worker and only for an OPFS file. It cannot be hung on the tab, a Service Worker, a SharedWorker, or a file the user picked on disk. The source is read through `Blob.slice` / a stream. The output is a new file.

## On the page

«Открыть файл» calls `showOpenFilePicker` (`.mp4`, `.mov`, `.mkv`, `.webm`, `.m4v`). «Выбрать через input» is the fallback, `input[type=file]`. If the picker is missing, «Открыть файл» uses that input. Opening reads the index, not the whole file, and builds an EDL that keeps the entire source.

**Cuts.** «Вырезать 10 с из середины» removes ten seconds from the middle of the timeline the viewer sees now, so a second press cuts the middle of what is left. «Вырезать диапазон» removes the intersection of the in/out fields with the spans that remain. A new cut is added to the previous ones; the source file is not rewritten, and the cut itself does not read media. «Сбросить монтаж» restores one span covering the whole source and clears export results. Holes are listed as source in–out times and drawn on the source bar. The bar under «Таймлайн после склейки» is what remains, abutted.

**Marks.** I sets the in point and O sets the out point at the source time on screen. Both are ignored while an input or textarea is focused. The fields «Вход, с» and «Выход, с» do the same and draw the marks on the source bar.

**Scrub.** Drag the source bar or the joined timeline. Playback pauses for the gesture and resumes afterwards if it was playing. While the pointer moves, the player uses `fastSeek` when the element has it; otherwise it seeks to the previous keyframe, which does not walk the GOP. If `fastSeek` is missing and the keyframe index is not ready, the picture waits until release. The exact `currentTime` is set once, on release. A click without a drag seeks exactly. A drag that lands inside a hole moves to the next kept span (or to the end of the last one). Only one seek is in flight; a newer target waits.

**Waveform.** A canvas under the source bar. The worker decodes at most 64 audio packets, spread evenly across the duration, and does not decode video. The sample count does not grow with the file. No audio track: the caption is «Нет звука». A failed or empty decode: «Волна не посчиталась». While it runs: «Считаю волну…». Holes are tinted on the same canvas.

The side panel shows the file name, size, duration, video and audio codecs, GOP interval, whether there are B-frames, bytes read for the index, timeline length, hole count, and warnings.

## Two exports, and the hole

**Fast path** copies compressed packets as whole GOPs. The window starts and ends on a keyframe, so B-frames are not torn. If the cut falls between keyframes, the hole grows past the request, by at most one GOP on each edge. This path is not frame-accurate.

On the test clip the keyframes stood exactly once a second, the 10 s cut landed on them, and the output was exactly 10 s shorter.

**Accurate path** does not re-encode either. The checkbox «Точный рез (edit list, без перекодирования)» copies packets from the previous keyframe and hides the extra frames with an MP4 edit list: the decoder sees them, the viewer does not. With B-frames the file also keeps the tail of the GOP, or the reference frames would be missing. If the edges already sit on keyframes, the edit list is unnecessary and the result is the same packet copy. «Экспорт в OPFS», «Сохранить как…», and «Скачать cut.mp4» follow this checkbox. «Скачать hole.mp4» does not.

Why not WebCodecs. Splicing a re-encoded GOP into the original H.264 needs the same SPS/PPS. A check in this Chrome: the encoder `avc1.42c00b` / `avc1.42001f` / `avc1.4d001f` writes a frame the original decoder rejects. That file would be broken, so the encoder is not part of export. The edit list stays an honest packet copy and, on the check clip, yields exactly the requested 10 s (`ffprobe`).

Read limitation: the mediabunny demuxer understands only the first edit-list entry. After an accurate cut it reports 10.5 s (including the hidden lead-in), while Chrome and ffmpeg report 10 s. A player that ignores the edit list shows the extra frames at the join.

**«Скачать hole.mp4»** packet-copies every hole with the same GOP rule as the fast path, writes `hole.mp4` in OPFS, and downloads it. It does not replace the export of what remains. If nothing has been cut, the page shows «Ничего не вырезано. Дырку скачивать не из чего.» and writes neither an empty file nor a copy of the source. A cut that misses a keyframe lengthens each piece by at most one GOP on each edge. Overlapping snapped ranges are merged. A hole that contains no whole GOP is skipped; if none remain, the export stops and says so. B-frames get the same warning as the fast path: the copy is not frame-accurate.

«Экспорт в OPFS» writes a new MP4 named `cut.mp4` through a sync handle. «Сохранить как…» calls `showSaveFilePicker` and suggests `cut.mp4`. The worker tries a sync handle on that file and, when the handle is refused because the file is not in OPFS, writes with `createWritable`. If the save picker is missing, the same button writes `cut.mp4` into OPFS. «Скачать cut.mp4» is enabled only after an export that stayed in OPFS.

The output MP4 is written with `moov` at the end. For a local file that is fine and does not hold the media in memory. For progressive HTTP delivery that file is worse than faststart.

The bottom panel is a separate measurement, not a video cut. It creates a file in OPFS and overwrites a few kilobytes in the middle from the Dedicated Worker through `FileSystemSyncAccessHandle.write` at an offset. Next to it, the same payload goes through `createWritable({ keepExistingData: true })`, which in Chromium copies the file to a temporary one. The default size is 256 MB, the default payload is 5120 bytes, the sync write is one warmup plus five measured rounds, and «Удалить файл после замера» is on. «1 ГБ» sets the size to 1024 MB. This is not an insert that shifts the tail.

## Run

Node 22+ and a current Chromium.

```bash
npm install
npm test
npm run dev
```

Open http://127.0.0.1:5173/ .

Benchmark (ffmpeg, Vite already running, Chrome on `PATH`):

```bash
bash scripts/make-bench-video.sh /tmp/nle-fixtures
npm run bench
```

`npm run bench` waits for a server on port 5173. The numbers from the last run are in `bench/last-report.json`. `npm run bench:scale` repeats the 10 s cut at about 1, 5, and 10 GB and writes `bench/scale-report.json`. It needs those three files (the 5 GB and 10 GB files are 4× and 8× stream copies of the 1 GB file) and a Chrome profile on a large disk; see Measurement.

## Measurement

Headless Chrome on Linux. Two profiles showed two quotas. Playwright’s throwaway profile reported about 2.4–2.9 GB, which is why the first cut stopped near 1.27 GB. A persistent profile on the 254 GB disk reported `navigator.storage.estimate().quota` of 247,000,313,856 bytes. `navigator.storage.persist()` returned false; the large quota was the temporary pool of that disk, not persistent storage. The 10 GB export below used that profile and OPFS. «Сохранить как…» was not needed.

A random 5120 bytes in the middle of a file. Sync is `FileSystemSyncAccessHandle.write` at an offset, five runs after warmup, median. Writable is `createWritable({ keepExistingData: true })`, one write and `close`. Both runs then read the bytes back: the payload is in place, the first and last byte of the file are untouched, and the size is the same.

| File | Sync, median | Writable keepExistingData |
| --- | --- | --- |
| 32 MiB | 0.2 ms | 82.5 ms |
| 1 GiB | 0.1 ms | 2895 ms |

Sync did not grow with the file. Writable grew about 35 times while the file grew 32 times: in this Chromium `keepExistingData` copies the file. The specification does not require a copy. Creating that gigabyte file by sync writes took 3.2 s.

The same clip, and two longer ones made by stream-copying it 4× and 8×. H.264, GOP of 1 s, no B-frames, no audio. Each run cuts 10 s from the middle onto a new OPFS file through `FileSystemSyncAccessHandle` in the Dedicated Worker, then deletes that file.

| Source | Export | Read / written | Packets |
| --- | --- | --- | --- |
| 1,272,076,410 bytes, 256 s | 6.94 s, 176 MB/s | 1.223 GB / 1.223 GB | 7380 copied, 0 re-encoded, out 246 s |
| 5,088,323,466 bytes, 1024 s | 54.6 s, 92 MB/s | 5.039 GB / 5.039 GB | 30420 copied, 0 re-encoded, out 1014 s |
| 10,176,646,090 bytes, 2048 s | 87.4 s, 116 MB/s | 10.127 GB / 10.127 GB | 61140 copied, 0 re-encoded, out 2038 s |

MB/s is decimal (`bytes / 1e6 / seconds`) for the unique bytes read. Each output is exactly 10 s shorter than the source. The EDL change was 0.1 ms, 0 ms, and 0 ms. The keyframe plan was 7–13 ms.

Memory during the export, sampled every 300 ms. The worker figure is CDP `Runtime.getHeapUsage.usedSize` on the Dedicated Worker target. `performance.memory` and `performance.measureUserAgentSpecificMemory` are not functions in this worker, so they could not be used. Steady is the median of the middle 70% of samples; peak is the maximum. The page column is the same CDP call on the tab. RSS is `VmRSS` summed across Chrome processes and is an upper bound: it includes the browser and file-backed pages, not just the JS heap.

| Source | Worker steady | Worker peak | Page peak | Chrome RSS, sum peak |
| --- | --- | --- | --- | --- |
| 1.27 GB | 7.0 MiB | 7.6 MiB | 4.3 MiB | 1.16 GiB |
| 5.09 GB | 8.7 MiB | 10.0 MiB | 4.3 MiB | 1.20 GiB |
| 10.18 GB | 10.2 MiB | 24.6 MiB | 3.8 MiB | 1.23 GiB |

The copy plateau stays near 10 MiB while the file grows eight times. The 24.6 MiB peak on the 10 GB run is the last sample, at finalize, with the sample table for 61,140 packets still live. It is not proportional to the file. The tab heap stays around 4 MiB. Process RSS stays around 1.2 GiB and does not follow the file size either.

I/O for the 10.18 GB export, counted in the worker: 61,148 source `read()` calls, 10,127,311,051 unique bytes (raw reads were 10,127,477,767, so almost nothing was read twice). The muxer reported 61,236 writes. The sync handle saw 2,416 writes after 4 MB chunking, 10,127,091,126 bytes. Read calls track the packet count, about one range per frame, not a second copy of the file. The read cache is still capped at 1 MB.

An accurate cut of a 12-second clip from 5.5 s to 7.5 s: `ffprobe` reports 10.000 s, the frame hash at the first second matches the source, and no packets were re-encoded. The hidden lead-in is 15 frames (half a second of GOP).

## Browsers

| | Chromium | Firefox | Safari |
| --- | --- | --- | --- |
| `showOpenFilePicker` / `showSaveFilePicker` | yes | no, only `input[type=file]` | no, only the input |
| OPFS | yes | since 111 | since 16.4 |
| `createSyncAccessHandle` | since 102, worker + OPFS only | since 111, the same limits | since 15.2, the same limits |
| WebCodecs | yes | since 130 | partial since 16.4, fuller since 26 |
| Checked here | yes, the numbers above | no | no |

The check was done in Chrome. Firefox and Safari are from the support table, not from a run of this repository.

## Why not IndexedDB

IndexedDB stores values, not a file. Writing the middle of 10 GB means reading and writing the record whole. Large Blobs in Safari have had separate limits and errors, a transaction does not give `pwrite`, and the quota is shared with the rest of the origin. This prototype does not need IndexedDB: reads are slices of the picked file, and the random write is an OPFS sync handle.

## Limits

- A random write into the user's file on disk is not available from the browser. The sync handle is OPFS only, and only while it is open in one worker (exclusive lock).
- Cutting 10 s out of 10 GB still reads and writes almost all of the file that remains. On this disk that was 87 s at about 116 MB/s, not tens of minutes of an encoder. The worker JS heap stayed under 25 MiB.
- The copy path is not frame-accurate. A long GOP (one keyframe for the whole clip) cannot be cut in the middle: the kept piece does not contain a whole GOP, and the export says so instead of silently damaging the picture. The same rule applies to `hole.mp4`: a hole with no whole GOP is skipped, and a cut off a keyframe grows by at most one GOP on each edge.
- The accurate path depends on the edit list. A player that ignores it shows the lead-in. Mediabunny, reading the result, sees only the first entry of the list.
- A codec that cannot be placed in MP4 is rejected. The prototype takes the primary video track and the primary audio track. Extra tracks (subtitles, a second camera) are dropped with a warning. An unrecognized audio codec, or one the muxer refuses, is skipped with a warning rather than re-encoded.
- OPFS quota follows the disk Chrome sees for the profile. A throwaway Playwright profile here reported about 2.5 GB. A profile on the 254 GB disk reported about 230 GiB, and a 10.18 GB export fit. «Сохранить как…» still writes to the user's disk and does not spend the origin quota. Another machine can be tighter.
- `createWritable({ keepExistingData: true })` copies the file in this Chrome. The flag is not used for a new export. It is there only in the measurement, to show the contrast.
- An output with `moov` at the end plays locally. Serving that MP4 as a stream waits for the index.
- Scrub is exact only on release. During the drag the picture follows `fastSeek` or the previous keyframe.
- The waveform is a sketch of at most 64 audio packets. It is not a full decode, and a file with no audio, or a decode that fails, leaves the canvas empty with a caption.
