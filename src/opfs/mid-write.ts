/**
 * Случайная запись в середину файла OPFS.
 * Эти функции вызываются только из Dedicated Worker: createSyncAccessHandle()
 * по спецификации недоступен на вкладке, в Service Worker и в SharedWorker,
 * и только для файла OPFS, не для файла, выбранного пользователем на диске.
 */

export interface MidWriteResult {
  mode: 'sync' | 'writable-keep';
  fileBytes: number;
  payloadBytes: number;
  offset: number;
  elapsedMs: number;
  samplesMs: number[];
  medianMs: number;
  verified: boolean;
  sizeAfter: number;
  headPreserved: boolean;
  tailPreserved: boolean;
}

const CHUNK = 1024 * 1024;

export function makePayload(length: number, seed: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (seed + i * 13) & 255;
  return bytes;
}

export async function createBenchFile(
  name: string,
  size: number,
  onProgress?: (written: number) => void,
): Promise<{ elapsedMs: number; size: number }> {
  if (!Number.isInteger(size) || size < 1) throw new Error('Размер файла должен быть целым числом байт');
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(name, { create: true });
  const access = await handle.createSyncAccessHandle();
  const chunk = new Uint8Array(CHUNK);
  for (let i = 0; i < CHUNK; i += 1) chunk[i] = (i * 17 + 3) & 255;
  const started = performance.now();
  try {
    let offset = 0;
    while (offset < size) {
      const count = Math.min(CHUNK, size - offset);
      const slice = count === CHUNK ? chunk : chunk.subarray(0, count);
      const written = access.write(slice, { at: offset });
      if (written !== count) throw new Error(`Короткая запись при создании файла: ${written} из ${count}`);
      offset += count;
      if (offset % (64 * CHUNK) === 0 || offset === size) onProgress?.(offset);
    }
    access.truncate(size);
    access.flush();
    return { elapsedMs: performance.now() - started, size: access.getSize() };
  } finally {
    access.close();
  }
}

export async function syncMidWrite(
  name: string,
  payloadBytes: number,
  rounds = 5,
): Promise<MidWriteResult> {
  const payload = makePayload(payloadBytes, 0xa5);
  const samples: number[] = [];
  let fileBytes = 0;
  let offset = 0;
  let verified = false;
  let sizeAfter = 0;
  let headPreserved = false;
  let tailPreserved = false;
  for (let round = 0; round < rounds + 1; round += 1) {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(name);
    const access = await handle.createSyncAccessHandle();
    try {
      fileBytes = access.getSize();
      offset = Math.max(0, Math.floor(fileBytes / 2) - Math.floor(payloadBytes / 2));
      const expectedHead = new Uint8Array(1);
      const expectedTail = new Uint8Array(1);
      access.read(expectedHead, { at: 0 });
      if (fileBytes > 0) access.read(expectedTail, { at: fileBytes - 1 });
      const started = performance.now();
      const written = access.write(payload, { at: offset });
      access.flush();
      const elapsed = performance.now() - started;
      if (written !== payloadBytes) throw new Error(`Записано ${written} байт вместо ${payloadBytes}`);
      if (round > 0) samples.push(elapsed);
      const back = new Uint8Array(payloadBytes);
      access.read(back, { at: offset });
      verified = bytesEqual(back, payload);
      const head = new Uint8Array(1);
      const tail = new Uint8Array(1);
      access.read(head, { at: 0 });
      if (fileBytes > 0) access.read(tail, { at: fileBytes - 1 });
      sizeAfter = access.getSize();
      const headIsPayload = offset === 0;
      headPreserved = headIsPayload ? bytesEqual(head, payload.subarray(0, 1)) : head[0] === expectedHead[0];
      tailPreserved = offset + payloadBytes >= fileBytes
        ? true
        : tail[0] === expectedTail[0];
    } finally {
      access.close();
    }
  }
  return {
    mode: 'sync',
    fileBytes,
    payloadBytes,
    offset,
    elapsedMs: samples[samples.length - 1] ?? 0,
    samplesMs: samples,
    medianMs: median(samples),
    verified,
    sizeAfter,
    headPreserved,
    tailPreserved,
  };
}

export async function writableKeepMidWrite(
  name: string,
  payloadBytes: number,
): Promise<MidWriteResult> {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(name);
  const before = await handle.getFile();
  const fileBytes = before.size;
  const offset = Math.max(0, Math.floor(fileBytes / 2) - Math.floor(payloadBytes / 2));
  const payload = makePayload(payloadBytes, 0x5c);
  const started = performance.now();
  const writable = await handle.createWritable({ keepExistingData: true });
  await writable.write({ type: 'write', position: offset, data: payload });
  await writable.close();
  const elapsedMs = performance.now() - started;

  const access = await handle.createSyncAccessHandle();
  try {
    const back = new Uint8Array(payloadBytes);
    access.read(back, { at: offset });
    const verified = bytesEqual(back, payload);
    const sizeAfter = access.getSize();
    const head = new Uint8Array(1);
    const tail = new Uint8Array(1);
    access.read(head, { at: 0 });
    if (sizeAfter > 0) access.read(tail, { at: sizeAfter - 1 });
    const expectedHead = (0 * 17 + 3) & 255;
    const expectedTailIndex = (fileBytes - 1) % CHUNK;
    const expectedTail = ((expectedTailIndex * 17) + 3) & 255;
    return {
      mode: 'writable-keep',
      fileBytes,
      payloadBytes,
      offset,
      elapsedMs,
      samplesMs: [elapsedMs],
      medianMs: elapsedMs,
      verified,
      sizeAfter,
      headPreserved: sizeAfter === fileBytes && (offset === 0 || head[0] === expectedHead),
      tailPreserved: sizeAfter === fileBytes && (offset + payloadBytes >= fileBytes || tail[0] === expectedTail),
    };
  } finally {
    access.close();
  }
}

export async function dropBenchFile(name: string): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(name).catch(() => undefined);
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
