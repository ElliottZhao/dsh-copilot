/** Streaming pinned download, SHA-256 verification and path-safe ZIP extraction. No URL or destination comes from a Settings client. */
import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, createReadStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { MediaError, type MediaFetch } from './contracts.ts';

export const defaultMediaFetch: MediaFetch = async (url, init) => globalThis.fetch(url, init) as unknown as Awaited<ReturnType<MediaFetch>>;

export async function hashFile(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    if (signal?.aborted === true) throw new MediaError('MEDIA_CANCELLED', 'hash verification was cancelled');
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

function cancelled(signal?: AbortSignal): boolean { return signal?.aborted === true; }

/**
 * Download a manifest-pinned URL to a brand-new temp file. The file is written with exclusive-create,
 * capped at the pinned byte size, hashed while streaming, and deleted on any mismatch/abort/error.
 */
export async function downloadPinnedFile(input: {
  readonly fetchImpl: MediaFetch;
  readonly url: string;
  readonly tempPath: string;
  readonly expectedSha256: string;
  readonly expectedSizeBytes: number;
  readonly signal: AbortSignal;
  readonly onProgress: (receivedBytes: number) => void;
}): Promise<string> {
  const { fetchImpl, url, tempPath, expectedSha256, expectedSizeBytes, signal, onProgress } = input;
  try { rmSync(tempPath, { force: true }); } catch { /* new temp name; exclusive create below is authoritative */ }
  let response: Awaited<ReturnType<MediaFetch>>;
  try {
    response = await fetchImpl(url, { signal, redirect: 'follow', headers: { 'user-agent': 'dsh-copilot-media/0.0.0 (pinned model manager)' } });
  } catch (error) {
    if (cancelled(signal)) throw new MediaError('MEDIA_CANCELLED', 'download cancelled', { retryable: true });
    throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'model download request failed', { retryable: true, cause: error });
  }
  if (!response.ok) throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'model download returned HTTP ' + String(response.status), { retryable: true });
  let handle: Awaited<ReturnType<typeof openFile>> | undefined;
  try {
    handle = await openFile(tempPath, 'wx');
    const hash = createHash('sha256');
    let received = 0;
    const writeChunk = async (chunk: Uint8Array): Promise<void> => {
      if (cancelled(signal)) throw new MediaError('MEDIA_CANCELLED', 'download cancelled', { retryable: true });
      received += chunk.byteLength;
      if (received > expectedSizeBytes) throw new MediaError('MEDIA_HASH_MISMATCH', 'downloaded bytes exceed the pinned manifest size');
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.byteLength) {
        const result = await handle!.write(chunk, offset, chunk.byteLength - offset);
        if (result.bytesWritten <= 0) throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'model download could not be written', { retryable: true });
        offset += result.bytesWritten;
      }
      onProgress(received);
    };
    const body = response.body;
    if (body !== null && body !== undefined && (typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === 'function')) {
      for await (const raw of body as AsyncIterable<Uint8Array>) {
        await writeChunk(raw instanceof Uint8Array ? raw : Buffer.from(raw as ArrayBufferLike));
      }
    } else if (body !== null && body !== undefined && typeof (body as { getReader?: unknown }).getReader === 'function') {
      const reader = (body as ReadableStream<Uint8Array>).getReader();
      try {
        for (;;) {
          if (cancelled(signal)) throw new MediaError('MEDIA_CANCELLED', 'download cancelled', { retryable: true });
          const part = await reader.read();
          if (part.done) break;
          await writeChunk(part.value);
        }
      } finally { try { reader.releaseLock(); } catch { /* stream may already be closed */ } }
    } else if (typeof response.arrayBuffer === 'function') {
      const buffer = Buffer.from(await response.arrayBuffer());
      await writeChunk(buffer);
    } else {
      throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'model download response had no readable body', { retryable: true });
    }
    await handle.sync();
    await handle.close(); handle = undefined;
    if (cancelled(signal)) throw new MediaError('MEDIA_CANCELLED', 'download cancelled', { retryable: true });
    if (received !== expectedSizeBytes) throw new MediaError('MEDIA_HASH_MISMATCH', 'downloaded size does not match the pinned manifest');
    const actual = hash.digest('hex');
    const expectedBuffer = Buffer.from(expectedSha256.toLowerCase(), 'hex');
    const actualBuffer = Buffer.from(actual, 'hex');
    if (expectedBuffer.length !== actualBuffer.length || !timingSafeEqual(expectedBuffer, actualBuffer)) {
      throw new MediaError('MEDIA_HASH_MISMATCH', 'SHA-256 verification failed for the downloaded artifact');
    }
    return actual;
  } catch (error) {
    if (handle !== undefined) { try { await handle.close(); } catch { /* already closed */ } }
    try { rmSync(tempPath, { force: true }); } catch { /* best-effort partial cleanup */ }
    if (error instanceof MediaError) throw error;
    if (cancelled(signal)) throw new MediaError('MEDIA_CANCELLED', 'download cancelled', { retryable: true });
    throw new MediaError('MEDIA_DOWNLOAD_FAILED', 'model download stream failed', { retryable: true, cause: error });
  }
}

function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc ^= buffer[index] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  readonly name: string;
  readonly segments: readonly string[];
  readonly directory: boolean;
  readonly method: number;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  readonly crc: number;
  readonly localOffset: number;
}

function unsafeEntry(message: string): never { throw new MediaError('MEDIA_EXTRACT_FAILED', message); }

function safeSegments(name: string): { segments: string[]; directory: boolean } {
  if (name.length === 0 || name.length > 1024 || name.includes('\0')) unsafeEntry('archive entry name is invalid');
  if (name.startsWith('/') || /^[A-Za-z]:/u.test(name) || name.includes('\\')) unsafeEntry('archive entry uses an absolute or non-portable path');
  const directory = name.endsWith('/');
  const raw = directory ? name.slice(0, -1) : name;
  if (raw.length === 0) unsafeEntry('archive entry has an empty path');
  const segments = raw.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..' || segment.length > 255 || /[\u0000-\u001f<>:"|?*]/u.test(segment) || /[. ]$/u.test(segment)) {
      unsafeEntry('archive entry has an unsafe path segment');
    }
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(segment)) unsafeEntry('archive entry has a reserved device name');
  }
  return { segments, directory };
}

function readZipEntries(zipPath: string, maxEntries: number, maxTotalBytes: number): ZipEntry[] {
  const fd = openSync(zipPath, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size < 22 || size > 64 * 1024 ** 3) unsafeEntry('archive size is not supported');
    const tailLength = Math.min(size, 65_557);
    const tail = Buffer.alloc(tailLength);
    readSync(fd, tail, 0, tailLength, size - tailLength);
    let eocd = -1;
    for (let index = tailLength - 22; index >= 0; index -= 1) {
      if (tail.readUInt32LE(index) === 0x06054b50) { eocd = index; break; }
    }
    if (eocd < 0) unsafeEntry('archive has no ZIP end record');
    const disk = tail.readUInt16LE(eocd + 4);
    const cdDisk = tail.readUInt16LE(eocd + 6);
    const diskEntries = tail.readUInt16LE(eocd + 8);
    const entries = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (disk !== 0 || cdDisk !== 0 || diskEntries !== entries) unsafeEntry('multi-disk ZIP archives are not supported');
    if (entries < 1 || entries > maxEntries) unsafeEntry('archive entry count is outside the allowed limit');
    if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) unsafeEntry('ZIP64 archives are not supported');
    if (cdOffset + cdSize > size) unsafeEntry('archive central directory is out of range');
    const cd = Buffer.alloc(cdSize);
    readSync(fd, cd, 0, cdSize, cdOffset);
    const result: ZipEntry[] = [];
    let cursor = 0;
    let total = 0;
    for (let index = 0; index < entries; index += 1) {
      if (cursor + 46 > cd.length || cd.readUInt32LE(cursor) !== 0x02014b50) unsafeEntry('archive central directory is corrupt');
      const madeBy = cd.readUInt16LE(cursor + 4);
      const flags = cd.readUInt16LE(cursor + 8);
      const method = cd.readUInt16LE(cursor + 10);
      const crc = cd.readUInt32LE(cursor + 16);
      const compressedBytes = cd.readUInt32LE(cursor + 20);
      const uncompressedBytes = cd.readUInt32LE(cursor + 24);
      const nameLength = cd.readUInt16LE(cursor + 28);
      const extraLength = cd.readUInt16LE(cursor + 30);
      const commentLength = cd.readUInt16LE(cursor + 32);
      const startDisk = cd.readUInt16LE(cursor + 34);
      const attrs = cd.readUInt16LE(cursor + 38);
      const externalAttrs = cd.readUInt32LE(cursor + 38);
      const localOffset = cd.readUInt32LE(cursor + 42);
      if (cursor + 46 + nameLength + extraLength + commentLength > cd.length) unsafeEntry('archive central directory entry is truncated');
      if ((flags & 0x0001) !== 0) unsafeEntry('encrypted ZIP entries are not supported');
      if (startDisk !== 0) unsafeEntry('multi-disk ZIP archives are not supported');
      if (method !== 0 && method !== 8) unsafeEntry('archive compression method is not supported');
      if (compressedBytes === 0xffffffff || uncompressedBytes === 0xffffffff || localOffset === 0xffffffff) unsafeEntry('ZIP64 entries are not supported');
      const unixMode = madeBy >> 8 === 3 ? externalAttrs >>> 16 : (attrs >>> 0);
      if (unixMode !== 0 && (unixMode & 0o170000) === 0o120000) unsafeEntry('symbolic links in archives are not allowed');
      const name = cd.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
      const { segments, directory } = safeSegments(name);
      if (!directory && unixMode !== 0 && (unixMode & 0o170000) !== 0 && (unixMode & 0o170000) !== 0o100000) unsafeEntry('special files in archives are not allowed');
      if (directory && uncompressedBytes !== 0) unsafeEntry('archive directory entry carries data');
      total += uncompressedBytes;
      if (total > maxTotalBytes || uncompressedBytes > maxTotalBytes) unsafeEntry('archive expands beyond the allowed size');
      const local = Buffer.alloc(30);
      const localRead = readSync(fd, local, 0, 30, localOffset);
      if (localRead !== 30 || local.readUInt32LE(0) !== 0x04034b50) unsafeEntry('archive local header is corrupt');
      const localName = local.readUInt16LE(26);
      const localExtra = local.readUInt16LE(28);
      const dataOffset = localOffset + 30 + localName + localExtra;
      if (dataOffset + compressedBytes > size) unsafeEntry('archive entry data is out of range');
      result.push({ name, segments, directory, method, compressedBytes, uncompressedBytes, crc, localOffset: dataOffset });
      cursor += 46 + nameLength + extraLength + commentLength;
    }
    return result;
  } finally { closeSync(fd); }
}

/**
 * Extract a ZIP under destDir with no path traversal, no absolute paths, no symlinks/special files,
 * no device names, bounded entries/output and CRC verification. Used only after archive SHA-256 verification.
 */
export function safeExtractZip(input: {
  readonly zipPath: string;
  readonly destDir: string;
  readonly maxEntries?: number;
  readonly maxTotalBytes: number;
  readonly signal?: AbortSignal;
  readonly onEntry?: (name: string) => void;
}): { files: number; bytes: number } {
  const root = resolve(input.destDir);
  const entries = readZipEntries(input.zipPath, input.maxEntries ?? 512, input.maxTotalBytes);
  const fd = openSync(input.zipPath, 'r');
  const files = new Set<string>();
  let bytes = 0;
  let fileCount = 0;
  try {
    mkdirSync(root, { recursive: true });
    for (const entry of entries) {
      if (cancelled(input.signal)) throw new MediaError('MEDIA_CANCELLED', 'archive extraction was cancelled');
      if (entry.directory) {
        const dir = resolve(root, ...entry.segments);
        if (dir !== root && !dir.startsWith(root + sep)) unsafeEntry('archive entry escapes the extraction root');
        mkdirSync(dir, { recursive: true });
        continue;
      }
      const target = resolve(root, ...entry.segments);
      if (!target.startsWith(root + sep)) unsafeEntry('archive entry escapes the extraction root');
      if (files.has(target)) unsafeEntry('archive contains duplicate entry paths');
      for (const segment of entry.segments) {
        if (!/^[A-Za-z0-9._ @()+~-]+$/u.test(segment)) unsafeEntry('archive entry contains unsupported characters');
      }
      const compressed = Buffer.alloc(entry.compressedBytes);
      if (compressed.length > 0) readSync(fd, compressed, 0, compressed.length, entry.localOffset);
      let data: Buffer;
      if (entry.method === 0) {
        if (compressed.length !== entry.uncompressedBytes) unsafeEntry('stored archive entry has inconsistent sizes');
        data = compressed;
      } else {
        try { data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.uncompressedBytes) }); }
        catch { unsafeEntry('archive entry could not be decompressed within its declared size'); }
        if (data.length !== entry.uncompressedBytes) unsafeEntry('archive entry expanded to an unexpected size');
      }
      if (crc32(data) !== entry.crc) unsafeEntry('archive entry failed CRC verification');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
      files.add(target);
      bytes += data.length;
      fileCount += 1;
      input.onEntry?.(entry.name);
    }
    return { files: fileCount, bytes };
  } catch (error) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* caller also removes staging */ }
    if (error instanceof MediaError) throw error;
    throw new MediaError('MEDIA_EXTRACT_FAILED', 'archive extraction failed', { cause: error });
  } finally { closeSync(fd); }
}

/**
 * Interruptible variant used by the Host download path: yields to the event loop between entries and
 * after each inflation, so a cancel/dispose request can abort a large runtime archive mid-extraction.
 */
export async function safeExtractZipAsync(input: {
  readonly zipPath: string;
  readonly destDir: string;
  readonly maxEntries?: number;
  readonly maxTotalBytes: number;
  readonly signal?: AbortSignal;
  readonly onEntry?: (name: string) => void;
}): Promise<{ files: number; bytes: number }> {
  const root = resolve(input.destDir);
  const entries = readZipEntries(input.zipPath, input.maxEntries ?? 512, input.maxTotalBytes);
  const fd = openSync(input.zipPath, 'r');
  const files = new Set<string>();
  let bytes = 0;
  let fileCount = 0;
  const yieldEventLoop = async (): Promise<void> => { await new Promise<void>((resolveYield) => setImmediate(resolveYield)); };
  try {
    mkdirSync(root, { recursive: true });
    for (const entry of entries) {
      await yieldEventLoop();
      if (cancelled(input.signal)) throw new MediaError('MEDIA_CANCELLED', 'archive extraction was cancelled');
      if (entry.directory) {
        const dir = resolve(root, ...entry.segments);
        if (dir !== root && !dir.startsWith(root + sep)) unsafeEntry('archive entry escapes the extraction root');
        mkdirSync(dir, { recursive: true });
        continue;
      }
      const target = resolve(root, ...entry.segments);
      if (!target.startsWith(root + sep)) unsafeEntry('archive entry escapes the extraction root');
      if (files.has(target)) unsafeEntry('archive contains duplicate entry paths');
      for (const segment of entry.segments) {
        if (!/^[A-Za-z0-9._ @()+~-]+$/u.test(segment)) unsafeEntry('archive entry contains unsupported characters');
      }
      const compressed = Buffer.alloc(entry.compressedBytes);
      if (compressed.length > 0) readSync(fd, compressed, 0, compressed.length, entry.localOffset);
      let data: Buffer;
      if (entry.method === 0) {
        if (compressed.length !== entry.uncompressedBytes) unsafeEntry('stored archive entry has inconsistent sizes');
        data = compressed;
      } else {
        try { data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.uncompressedBytes) }); }
        catch { unsafeEntry('archive entry could not be decompressed within its declared size'); }
        if (data.length !== entry.uncompressedBytes) unsafeEntry('archive entry expanded to an unexpected size');
      }
      await yieldEventLoop();
      if (cancelled(input.signal)) throw new MediaError('MEDIA_CANCELLED', 'archive extraction was cancelled');
      if (crc32(data) !== entry.crc) unsafeEntry('archive entry failed CRC verification');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
      files.add(target);
      bytes += data.length;
      fileCount += 1;
      input.onEntry?.(entry.name);
    }
    return { files: fileCount, bytes };
  } catch (error) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* caller also removes staging */ }
    if (error instanceof MediaError) throw error;
    throw new MediaError('MEDIA_EXTRACT_FAILED', 'archive extraction failed', { cause: error });
  } finally { closeSync(fd); }
}

/** Find the one extracted executable matching the pinned file name, size and SHA-256; reject ambiguity. */
export function findVerifiedExtractedEntry(rootDir: string, fileName: string, sizeBytes: number, sha256: string): string {
  const candidates: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 16) return;
    for (const name of (requireDirectoryNames(dir))) {
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) throw new MediaError('MEDIA_HASH_MISMATCH', 'extracted artifact contains an unexpected symbolic link');
      if (info.isDirectory()) walk(path, depth + 1);
      else if (info.isFile() && name === fileName && info.size === sizeBytes) candidates.push(path);
    }
  };
  walk(resolve(rootDir), 0);
  if (candidates.length !== 1) throw new MediaError('MEDIA_HASH_MISMATCH', 'pinned executable was not found exactly once after extraction');
  const candidate = candidates[0]!;
  if (hashFileSync(candidate) !== sha256) throw new MediaError('MEDIA_HASH_MISMATCH', 'pinned executable SHA-256 mismatch after extraction');
  return relative(resolve(rootDir), candidate).split(sep).join('/');
}

function requireDirectoryNames(dir: string): string[] {
  // Imported lazily here to keep the public extraction helpers cohesive.
  return readDirNames(dir);
}

function readDirNames(dir: string): string[] { return readdirSync(dir); }
function hashFileSync(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count <= 0) break;
      hash.update(buffer.subarray(0, count));
    }
  } finally { closeSync(fd); }
  return hash.digest('hex');
}

/** Guard used before destructive cleanup. Refuses symlink/junction targets and anything outside the owned root. */
export function assertOwnedArtifactPath(ownedRoot: string, candidatePath: string): void {
  const root = resolve(ownedRoot);
  const target = resolve(candidatePath);
  if (target === root || !target.startsWith(root + sep)) throw new MediaError('MEDIA_CLEANUP_REFUSED', 'cleanup target is outside the plugin-owned artifact directory');
  try {
    const rootInfo = lstatSync(root);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new MediaError('MEDIA_CLEANUP_REFUSED', 'cleanup refuses a symbolic link or non-directory owned root');
  } catch (error) {
    if (error instanceof MediaError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new MediaError('MEDIA_CLEANUP_REFUSED', 'cleanup target could not be inspected safely');
  }
  // Inspect every existing path component below the owned root. A junction/symlink in any parent
  // would make rmSync follow it outside the plugin directory even if the final entry looks regular.
  const components = relative(root, target).split(sep);
  let cursor = root;
  for (let index = 0; index < components.length; index += 1) {
    cursor = join(cursor, components[index] ?? '');
    let info;
    try { info = lstatSync(cursor); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw new MediaError('MEDIA_CLEANUP_REFUSED', 'cleanup target could not be inspected safely');
    }
    if (info.isSymbolicLink()) throw new MediaError('MEDIA_CLEANUP_REFUSED', 'cleanup refuses a symbolic link or junction in the owned path');
    if (index < components.length - 1 && !info.isDirectory()) throw new MediaError('MEDIA_CLEANUP_REFUSED', 'cleanup target parent is not a directory');
  }
}

export function removeOwnedArtifactPath(ownedRoot: string, candidatePath: string): void {
  assertOwnedArtifactPath(ownedRoot, candidatePath);
  rmSync(resolve(candidatePath), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

export function isReadableRegularFile(path: string, sizeBytes?: number): boolean {
  try { const info = lstatSync(path); return info.isFile() && !info.isSymbolicLink() && (sizeBytes === undefined || info.size === sizeBytes); }
  catch { return false; }
}
