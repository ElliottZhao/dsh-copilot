#!/usr/bin/env node
// Optional large-file helper: resume an incomplete download as ordered HTTP
// Range chunks via curl subprocesses, then append chunks to the destination.
// All temp chunk files stay beside the destination under the external root.
// Usage: node phase0a-parallel-resume.mjs <url> <dest-file> <expected-bytes> [concurrency=8]
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const [url, dest, expectedArg, concArg] = process.argv.slice(2);
if (!url || !dest || !expectedArg) throw new Error('usage: phase0a-parallel-resume.mjs <url> <dest-file> <expected-bytes> [concurrency]');
const expected = Number(expectedArg), concurrency = Number(concArg || 8);
if (!Number.isSafeInteger(expected) || expected <= 0 || concurrency < 1) throw new Error('bad size/concurrency');
fs.mkdirSync(path.dirname(dest), { recursive: true });
let haveDest = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
if (haveDest > expected) throw new Error('existing destination larger than expected: ' + haveDest);
const remaining = expected - haveDest;
console.log(JSON.stringify({ dest, existingBytes: haveDest, expectedBytes: expected, remainingBytes: remaining, concurrency }));
if (!remaining) { console.log('already complete'); process.exit(0); }
const chunkSize = Math.ceil(remaining / concurrency);
const runCurl = (args) => new Promise((resolve, reject) => {
  const c = spawn('curl.exe', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; c.stderr.on('data', d => { stderr += d.toString(); if (stderr.length > 8000) stderr = stderr.slice(-8000); });
  c.once('error', reject); c.once('exit', (code, signal) => resolve({ code, signal, stderr }));
});

async function fetchChunk(start, end, partPath) {
  let have = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0; const total = end - start + 1;
  if (have > total) throw new Error('chunk already larger than expected: ' + partPath);
  let emptyAttempts = 0;
  while (have < total) {
    const curStart = start + have;
    const segPath = partPath + '.seg';
    fs.rmSync(segPath, { force: true });
    const res = await runCurl(['-fL', '--silent', '--show-error', '--max-time', '90', '-r', `${curStart}-${end}`, '-o', segPath, url]);
    const got = fs.existsSync(segPath) ? fs.statSync(segPath).size : 0;
    if (got > 0) {
      fs.appendFileSync(partPath, fs.readFileSync(segPath));
      fs.rmSync(segPath, { force: true }); have += got; emptyAttempts = 0;
      console.log(JSON.stringify({ chunk: path.basename(partPath), have, total, percent: Math.round(have / total * 1000) / 10 }));
    } else {
      emptyAttempts++;
      if (emptyAttempts >= 8) throw new Error('chunk failed without bytes: ' + JSON.stringify({ start, end, code: res.code, stderr: res.stderr.slice(-500) }));
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  if (fs.statSync(partPath).size !== total) throw new Error('chunk size mismatch: ' + partPath);
}

const parts = [];
for (let i = 0; i < concurrency; i++) {
  const start = haveDest + i * chunkSize;
  const end = Math.min(expected - 1, start + chunkSize - 1);
  if (start > end) break;
  parts.push({ i, start, end, partPath: dest + '.part' + i });
}
for (const p of parts) {
  const seg = p.partPath + '.seg';
  if (!fs.existsSync(p.partPath) || fs.statSync(p.partPath).size === 0) {
    if (fs.existsSync(seg) && fs.statSync(seg).size > 0) fs.renameSync(seg, p.partPath);
    else fs.writeFileSync(p.partPath, Buffer.alloc(0));
  }
  fs.rmSync(seg, { force: true });
}
try {
  await Promise.all(parts.map(p => fetchChunk(p.start, p.end, p.partPath)));
  for (const p of parts) {
    const data = fs.readFileSync(p.partPath);
    fs.appendFileSync(dest, data);
    fs.rmSync(p.partPath, { force: true });
  }
  const finalSize = fs.statSync(dest).size;
  if (finalSize !== expected) throw new Error(`final size mismatch: ${finalSize} != ${expected}`);
  console.log(JSON.stringify({ ok: true, dest, finalSize }));
} catch (err) {
  console.error('parallel-resume failed:', err?.message ?? err);
  process.exitCode = 1;
}
