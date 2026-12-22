import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupDir, makeTempDir } from '../test-support/harness.mjs';
import { MediaError, findVerifiedExtractedEntry, removeOwnedArtifactPath, safeExtractZip, safeExtractZipAsync } from '../dist/index.js';

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) { crc ^= byte; for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  return (crc ^ 0xffffffff) >>> 0;
}
/** Minimal stored ZIP writer for path-safety and extraction tests only. */
function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data ?? '');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8); central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32); central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36); central.writeUInt32LE(0, 38); central.writeUInt32LE(offset, 42);
    if (entry.mode !== undefined) central.writeUInt32LE((entry.mode << 16) >>> 0, 38);
    centralParts.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(centralSize, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

test('safeExtractZip writes verified regular files only under the destination and locates the pinned entry', () => {
  const dir = makeTempDir('dsh-zip-good-');
  try {
    const zipPath = join(dir, 'archive.zip');
    const payload = Buffer.from('whisper-runtime-test-binary');
    writeFileSync(zipPath, makeZip([{ name: 'Release/', data: '' }, { name: 'Release/whisper-cli.exe', data: payload, mode: 0o100755 }, { name: 'Release/whisper.dll', data: 'dll' }]));
    const dest = join(dir, 'extract');
    const result = safeExtractZip({ zipPath, destDir: dest, maxTotalBytes: 1024 * 1024 });
    assert.equal(result.files, 2);
    assert.equal(readFileSync(join(dest, 'Release', 'whisper-cli.exe'), 'utf8'), payload.toString());
    const hash = createHash('sha256').update(payload).digest('hex');
    const rel = findVerifiedExtractedEntry(dest, 'whisper-cli.exe', payload.length, hash);
    assert.equal(rel, 'Release/whisper-cli.exe');
    assert.throws(() => findVerifiedExtractedEntry(dest, 'whisper-cli.exe', payload.length, '0'.repeat(64)), (error) => error instanceof MediaError && error.code === 'MEDIA_HASH_MISMATCH');
  } finally { cleanupDir(dir); }
});

test('safeExtractZip refuses traversal, absolute/drive paths, backslashes, device names, symlinks and excess expansion', () => {
  const dir = makeTempDir('dsh-zip-bad-');
  try {
    const outside = join(dir, 'escaped.txt');
    const badNames = ['../escaped.txt', 'folder/../../escaped.txt', '/absolute.txt', 'C:/drive.txt', 'C:\\drive.txt', 'folder\\escaped.txt', 'CON', 'nul.txt'];
    for (const [index, name] of badNames.entries()) {
      const zipPath = join(dir, 'bad-' + index + '.zip');
      writeFileSync(zipPath, makeZip([{ name, data: 'never write this' }]));
      const dest = join(dir, 'dest-' + index);
      assert.throws(() => safeExtractZip({ zipPath, destDir: dest, maxTotalBytes: 1024 * 1024 }), (error) => error instanceof MediaError && error.code === 'MEDIA_EXTRACT_FAILED', name);
      assert.equal(existsSync(outside), false, 'path traversal must not create a file outside extraction root');
      assert.equal(existsSync(dest), false, 'failed extraction cleans its staging directory');
    }
    const linkZip = join(dir, 'link.zip');
    writeFileSync(linkZip, makeZip([{ name: 'link', data: 'target', mode: 0o120777 }]));
    assert.throws(() => safeExtractZip({ zipPath: linkZip, destDir: join(dir, 'link-dest'), maxTotalBytes: 1024 * 1024 }), (error) => error.code === 'MEDIA_EXTRACT_FAILED');
    const bigZip = join(dir, 'big.zip');
    writeFileSync(bigZip, makeZip([{ name: 'big.bin', data: 'x'.repeat(2048) }]));
    assert.throws(() => safeExtractZip({ zipPath: bigZip, destDir: join(dir, 'big-dest'), maxTotalBytes: 1024 }), (error) => error.code === 'MEDIA_EXTRACT_FAILED');
  } finally { cleanupDir(dir); }
});

test('cleanup refuses a junction ancestor instead of following it outside the plugin-owned root', () => {
  const dir = makeTempDir('dsh-cleanup-link-');
  try {
    const root = join(dir, 'owned');
    const outside = join(dir, 'outside');
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const victim = join(outside, 'victim.txt');
    writeFileSync(victim, 'must survive');
    try { symlinkSync(outside, join(root, 'linked'), 'junction'); }
    catch (error) { if (error.code === 'EPERM' || error.code === 'ENOTSUP') return; throw error; }
    assert.throws(() => removeOwnedArtifactPath(root, join(root, 'linked', 'victim.txt')), (error) => error instanceof MediaError && error.code === 'MEDIA_CLEANUP_REFUSED');
    assert.equal(readFileSync(victim, 'utf8'), 'must survive');
    assert.equal(existsSync(victim), true);
  } finally { cleanupDir(dir); }
});

test('interruptible extraction yields and aborts cleanly before installing entries', async () => {
  const dir = makeTempDir('dsh-zip-abort-');
  try {
    const zipPath = join(dir, 'archive.zip');
    writeFileSync(zipPath, makeZip([{ name: 'Release/whisper-cli.exe', data: 'binary' }, { name: 'Release/whisper.dll', data: 'dll' }]));
    const dest = join(dir, 'extract');
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => safeExtractZipAsync({ zipPath, destDir: dest, maxTotalBytes: 1024 * 1024, signal: controller.signal }), (error) => error instanceof MediaError && error.code === 'MEDIA_CANCELLED');
    assert.equal(existsSync(dest), false, 'cancelled extraction cleans its staging directory');
  } finally { cleanupDir(dir); }
});
