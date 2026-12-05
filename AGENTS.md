# Brief for agents

Follow this brief when working in the repository. This is the original task text for the browser NLE.

## Work order

First write the plan out in text (architecture, API, tests, risks). Do not write code until the plan is complete. Then implement it, run the tests and the benchmark yourself, and fix the code from the results. Do not leave anything "as an exercise for the reader."

## Task

Build a client-side prototype of a browser video editor (NLE) that opens a local file of 1–10 GB and can cut about 10 seconds out of the middle without a 10–20 minute wait. This answers Timur Shemsedinov's challenge: https://x.com/tshemsedinov/status/2128947000817156404

The author's constraints: any browser where possible; storage in browser APIs (OPFS, File System Access; IndexedDB only if there is no other way, and with an explanation of why that is bad for 10 GB); arbitrary read/write of large files; the "cut 10 s from the middle" operation must be fast.

## Requirements

1. Non-destructive editing: the source is not rewritten. The timeline is an EDL (in/out, with no media copy while editing). Preview of timeline operations is nearly instant.
2. Import through the File System Access API (or `input[type=file]` as a fallback). Do not load the whole file into RAM; read it in slices or as a stream.
3. Export MP4 (H.264/AAC, when the container allows it):
   - fast path: packet-copy / transmux from the nearest keyframe, with no full re-encode;
   - accurate path (optional, behind a flag): re-encode only the affected GOP through WebCodecs, and copy the rest.
4. Separately, demonstrate random I/O: in a Dedicated Worker, through `FileSystemSyncAccessHandle`, overwrite 4–8 KB in the middle of a large file in OPFS without copying the whole file. Show the contrast with `createWritable({ keepExistingData: true })`, which in Chromium copies the file to a temporary one.
5. README: how to run it, which browsers, known limitations (quotas, exclusive lock, Safari/Firefox, non-standard codecs, a trim that is not on a keyframe). State the blockers honestly.
6. Tests for EDL logic, keyframe selection, and the I/O estimate. Benchmark: create a file of at least 1 GB (or ask for one to be specified), measure a 5 KB mid-write and a "cut 10 s"; the report should include time, bytes of I/O, and peak memory. Mid-write goal: not proportional to the file size. Preview-cut goal: milliseconds. Copy-path export: seconds, not tens of minutes, on an ordinary disk.

## Architecture

The tab: timeline UI. Dedicated Worker: demux/mux and synchronous OPFS.

Do not put the sync handle in the main tab, a Service Worker, or a SharedWorker: by specification, `createSyncAccessHandle()` is available only in a Dedicated Worker, and only for OPFS, not for the user's file on disk. For a source on disk, read through a blob or a stream, and write a new output file.

Stack: HTML + JS/TS, with as few dependencies as possible. mediabunny (demux/mux) is acceptable, or a minimal MP4 parser of your own if you cannot do without one.

Do not bring in ffmpeg.wasm as the main path (heap limit, slow software encode). Do not build a server backend, and do not present one as "an editor in the browser." Do not use Electron.

Note: a mediabunny trim with a non-zero start has historically been able to force a transcode. Do not rely on that blindly. For the copy path, cut on a keyframe and copy the packets yourself if the library cannot do that.

## Do not

- Do not insert 5 KB into the middle of a 10 GB file by shifting the tail and call that "cutting video."
- Do not promise a frame-accurate cut on the copy path.
- Do not ignore GOP, B-frames, or exotic codecs.
- Plan first, then patches, then tests and the benchmark.
