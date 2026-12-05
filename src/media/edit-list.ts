/** Правка moov: несколько записей edit list, чтобы скрыть lead-in GOP. */

export interface MediaSpan {
  mediaStart: number;
  duration: number;
}

interface BoxRef {
  type: string;
  offset: number;
  size: number;
  header: number;
  content: number;
}

export function patchMoovEditList(moov: Uint8Array, spans: readonly MediaSpan[]): Uint8Array {
  const merged = mergeSpans(spans);
  if (merged.length === 0) return moov.slice();
  if (merged.length === 1 && merged[0].mediaStart <= 1e-4) return moov.slice();

  const file = moov.slice();
  const root = readBoxes(file, 0, file.length);
  const moovBox = root.find((box) => box.type === 'moov') ?? root[0];
  if (!moovBox || (moovBox.type !== 'moov' && root[0]?.type !== 'moov')) {
    if (file.length >= 8 && typeAt(file, 4) !== 'moov' && !root.some((box) => box.type === 'moov')) {
      throw new Error('В выходе нет moov, edit list некуда записать.');
    }
  }
  const moovRef = root.find((box) => box.type === 'moov') ?? {
    type: 'moov',
    offset: 0,
    size: file.length,
    header: headerSize(file, 0),
    content: headerSize(file, 0),
  };
  const movie = readMvhd(file, moovRef);
  const traks = readBoxes(file, moovRef.content, moovRef.offset + moovRef.size).filter((box) => box.type === 'trak');
  const video = traks.find((trak) => trakIsVideo(file, trak));
  if (!video) throw new Error('В moov нет видеодорожки для edit list.');
  const mdia = readBoxes(file, video.content, video.offset + video.size).find((box) => box.type === 'mdia');
  if (!mdia) throw new Error('В видеодорожке нет mdia.');
  const mediaTimescale = readMdhdTimescale(file, mdia);
  const edts = buildEdts(merged, movie.timescale, mediaTimescale);
  const inserted = insertBytes(file, mdia.offset, edts);
  addBoxSize(inserted, moovRef.offset, edts.length);
  addBoxSize(inserted, video.offset, edts.length);
  const presentation = merged.reduce((sum, span) => sum + span.duration, 0);
  writeDuration(inserted, movie.durationOffset, movie.durationBytes, Math.round(presentation * movie.timescale));
  const tkhd = readBoxes(inserted, video.content, video.offset + video.size + edts.length).find((box) => box.type === 'tkhd');
  if (!tkhd) throw new Error('В видеодорожке нет tkhd.');
  const trackDuration = readTkhd(inserted, tkhd);
  writeDuration(inserted, trackDuration.offset, trackDuration.bytes, Math.round(presentation * movie.timescale));
  return inserted;
}

export function replaceFileTail(file: Uint8Array, position: number, tail: Uint8Array): Uint8Array {
  const out = new Uint8Array(position + tail.length);
  out.set(file.subarray(0, position), 0);
  out.set(tail, position);
  return out;
}

function mergeSpans(spans: readonly MediaSpan[]): MediaSpan[] {
  const merged: MediaSpan[] = [];
  for (const span of spans) {
    if (!(span.duration > 1e-4)) continue;
    const previous = merged[merged.length - 1];
    if (previous && Math.abs(previous.mediaStart + previous.duration - span.mediaStart) < 0.002) {
      previous.duration += span.duration;
      continue;
    }
    merged.push({ mediaStart: span.mediaStart, duration: span.duration });
  }
  return merged;
}

function buildEdts(spans: readonly MediaSpan[], movieScale: number, mediaScale: number): Uint8Array {
  const elst = new Uint8Array(16 + spans.length * 12);
  const view = new DataView(elst.buffer);
  view.setUint32(0, elst.length);
  writeType(elst, 4, 'elst');
  view.setUint32(12, spans.length);
  let offset = 16;
  for (const span of spans) {
    const duration = Math.max(0, Math.round(span.duration * movieScale));
    const mediaTime = Math.max(0, Math.round(span.mediaStart * mediaScale));
    view.setUint32(offset, duration);
    view.setInt32(offset + 4, mediaTime);
    view.setUint32(offset + 8, 0x00010000);
    offset += 12;
  }
  const edts = new Uint8Array(8 + elst.length);
  new DataView(edts.buffer).setUint32(0, edts.length);
  writeType(edts, 4, 'edts');
  edts.set(elst, 8);
  return edts;
}

function readMvhd(file: Uint8Array, moov: BoxRef): { timescale: number; durationOffset: number; durationBytes: number } {
  const mvhd = readBoxes(file, moov.content, moov.offset + moov.size).find((box) => box.type === 'mvhd');
  if (!mvhd) throw new Error('В moov нет mvhd.');
  const version = file[mvhd.content];
  if (version === 1) {
    return {
      timescale: view(file).getUint32(mvhd.content + 20),
      durationOffset: mvhd.content + 24,
      durationBytes: 8,
    };
  }
  return {
    timescale: view(file).getUint32(mvhd.content + 12),
    durationOffset: mvhd.content + 16,
    durationBytes: 4,
  };
}

function readMdhdTimescale(file: Uint8Array, mdia: BoxRef): number {
  const mdhd = readBoxes(file, mdia.content, mdia.offset + mdia.size).find((box) => box.type === 'mdhd');
  if (!mdhd) throw new Error('В mdia нет mdhd.');
  const version = file[mdhd.content];
  return view(file).getUint32(mdhd.content + (version === 1 ? 20 : 12));
}

function readTkhd(file: Uint8Array, tkhd: BoxRef): { offset: number; bytes: number } {
  const version = file[tkhd.content];
  if (version === 1) return { offset: tkhd.content + 28, bytes: 8 };
  return { offset: tkhd.content + 20, bytes: 4 };
}

function trakIsVideo(file: Uint8Array, trak: BoxRef): boolean {
  const children = readBoxes(file, trak.content, trak.offset + trak.size);
  const mdia = children.find((box) => box.type === 'mdia');
  if (!mdia) return false;
  const hdlr = readBoxes(file, mdia.content, mdia.offset + mdia.size).find((box) => box.type === 'hdlr');
  if (!hdlr) return false;
  return typeAt(file, hdlr.content + 8) === 'vide';
}

function writeDuration(file: Uint8Array, offset: number, bytes: number, value: number): void {
  if (bytes === 8) view(file).setBigUint64(offset, BigInt(value));
  else view(file).setUint32(offset, value);
}

function addBoxSize(file: Uint8Array, offset: number, delta: number): void {
  const size = view(file).getUint32(offset);
  if (size === 1) {
    const large = view(file).getBigUint64(offset + 8);
    view(file).setBigUint64(offset + 8, large + BigInt(delta));
    return;
  }
  view(file).setUint32(offset, size + delta);
}

function insertBytes(file: Uint8Array, position: number, extra: Uint8Array): Uint8Array {
  const out = new Uint8Array(file.length + extra.length);
  out.set(file.subarray(0, position), 0);
  out.set(extra, position);
  out.set(file.subarray(position), position + extra.length);
  return out;
}

function readBoxes(file: Uint8Array, start: number, end: number): BoxRef[] {
  const boxes: BoxRef[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const header = headerSize(file, offset);
    const size = boxSize(file, offset);
    if (size < header || offset + size > end + 1) break;
    boxes.push({
      type: typeAt(file, offset + 4),
      offset,
      size,
      header,
      content: offset + header,
    });
    offset += size;
  }
  return boxes;
}

function boxSize(file: Uint8Array, offset: number): number {
  const size = view(file).getUint32(offset);
  if (size === 1) return Number(view(file).getBigUint64(offset + 8));
  if (size === 0) return file.length - offset;
  return size;
}

function headerSize(file: Uint8Array, offset: number): number {
  return view(file).getUint32(offset) === 1 ? 16 : 8;
}

function typeAt(file: Uint8Array, offset: number): string {
  return String.fromCharCode(file[offset], file[offset + 1], file[offset + 2], file[offset + 3]);
}

function writeType(file: Uint8Array, offset: number, type: string): void {
  for (let i = 0; i < 4; i += 1) file[offset + i] = type.charCodeAt(i);
}

function view(file: Uint8Array): DataView {
  return new DataView(file.buffer, file.byteOffset, file.byteLength);
}
