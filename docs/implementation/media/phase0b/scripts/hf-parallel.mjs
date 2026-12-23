// Parallel range downloader for Hugging Face model files, with sha256 verification against the HF API LFS oid.
// Usage: node hf-parallel.mjs <modelId> <outDir> <path1> [path2...]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

const [modelId, outDir, ...paths] = process.argv.slice(2);
if (!modelId || !outDir || !paths.length) { console.error('usage: hf-parallel.mjs <modelId> <outDir> <path...>'); process.exit(2); }
const CHUNK = Number(process.env.CHUNK_MB || 4) * 1024 * 1024, CONCURRENCY = Number(process.env.CONCURRENCY || 4);
const api = await (await fetch('https://huggingface.co/api/models/' + modelId + '/tree/main?recursive=true')).json();
const meta = Object.fromEntries(api.map(e => [e.path, { size: e.size, sha256: e.lfs?.oid || null }]));
const files = paths.length === 1 && paths[0] === 'ALL' ? api.filter(e => e.type === 'file' && e.path !== '.gitattributes' && e.path !== 'README.md').map(e => e.path) : paths;
const sha256 = (p) => new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(p).on('data', d => h.update(d)).on('error', rej).on('end', () => res(h.digest('hex'))); });

async function downloadFile(rel) {
  const m = meta[rel]; if (!m) throw new Error('not in HF tree: ' + rel);
  const dest = path.join(outDir, rel); fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.statSync(dest).size === m.size && (!m.sha256 || (await sha256(dest)) === m.sha256)) { console.log('SKIP verified', rel, m.size); return; }
  const url = 'https://huggingface.co/' + modelId + '/resolve/main/' + rel.split('/').map(encodeURIComponent).join('/');
  const tmp = dest + '.dlpart';
  const fd = fs.openSync(tmp, 'w');
  const nChunks = Math.ceil(m.size / CHUNK);
  let next = 0, done = 0; const start = Date.now();
  async function worker() {
    while (true) {
      const idx = next++; if (idx >= nChunks) return;
      const from = idx * CHUNK, to = Math.min(m.size - 1, from + CHUNK - 1);
      let ok = false, lastErr;
      for (let attempt = 0; attempt < 6 && !ok; attempt++) {
        try {
          const ac = new AbortController(); const to_ = setTimeout(() => ac.abort(), 120000);
          const r = await fetch(url, { headers: { Range: 'bytes=' + from + '-' + to }, redirect: 'follow', signal: ac.signal });
          if (r.status !== 206 && !(r.status === 200 && from === 0 && to === m.size - 1)) throw new Error('status ' + r.status);
          const buf = Buffer.from(await r.arrayBuffer()); clearTimeout(to_);
          if (buf.length !== to - from + 1) throw new Error('short read ' + buf.length + ' != ' + (to - from + 1));
          fs.writeSync(fd, buf, 0, buf.length, from); ok = true;
        } catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 1000 * (attempt + 1))); }
      }
      if (!ok) throw new Error('chunk ' + idx + ' failed: ' + lastErr);
      done++; if (done % 5 === 0 || done === nChunks) console.log('PROGRESS', rel, done + '/' + nChunks, ((Date.now() - start) / 1000).toFixed(0) + 's');
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, nChunks) }, worker));
  fs.closeSync(fd);
  const digest = await sha256(tmp);
  if (m.sha256 && digest !== m.sha256) { fs.rmSync(tmp, { force: true }); throw new Error('sha256 mismatch ' + rel + ' got ' + digest + ' expected ' + m.sha256); }
  fs.renameSync(tmp, dest);
  console.log('DONE', rel, m.size, digest, ((Date.now() - start) / 1000).toFixed(1) + 's');
}

for (const rel of files) {
  try { await downloadFile(rel); } catch (e) { console.error('FAILED', rel, e.message); process.exitCode = 1; }
}