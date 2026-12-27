import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (relative) => readFileSync(new URL(relative, root), 'utf8');
const exists = (relative) => existsSync(new URL(relative, root));

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function importSpecifiers(source) {
  const clean = stripComments(source);
  const result = [];
  for (const match of clean.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) result.push(match[1]);
  for (const match of clean.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) result.push(match[1]);
  return result;
}

function walk(relativeDir) {
  const url = new URL(relativeDir, root);
  if (!existsSync(url)) return [];
  const files = [];
  for (const name of readdirSync(url)) {
    const rel = relativeDir.replace(/\/$/, '') + '/' + name;
    if (statSync(new URL(rel, root)).isDirectory()) files.push(...walk(rel));
    else files.push(rel);
  }
  return files;
}

test('host-free contract sources import only local modules and declare no runtime host dependency', () => {
  const files = walk('packages/contracts/src').filter((file) => file.endsWith('.ts'));
  assert.ok(files.length >= 7, 'contract sources must be present');
  for (const file of files) {
    const source = read(file);
    for (const specifier of importSpecifiers(source)) {
      assert.match(specifier, /^\.\/[A-Za-z0-9._/-]+$/, file + ' imports non-local module ' + specifier);
    }
    assert.doesNotMatch(source, /\bHarnessError\b/, file + ' must not mention/import HarnessError');
  }
  const manifest = JSON.parse(read('packages/contracts/package.json'));
  assert.equal(manifest.dependencies ?? undefined, undefined);
  assert.equal(manifest.peerDependencies ?? undefined, undefined);
  assert.equal(manifest.optionalDependencies ?? undefined, undefined);
});

test('memory and media contract surfaces do not import one another', () => {
  const memory = read('packages/contracts/src/memory.ts');
  const media = read('packages/contracts/src/media.ts');
  for (const specifier of importSpecifiers(memory)) {
    assert.doesNotMatch(specifier, /media|dsh-copilot-media/, 'memory contract crossed into media: ' + specifier);
  }
  for (const specifier of importSpecifiers(media)) {
    assert.doesNotMatch(specifier, /memory|dsh-copilot-memory/, 'media contract crossed into memory: ' + specifier);
  }
  for (const file of ['packages/contracts/src/memory.ts', 'packages/contracts/src/media.ts']) {
    assert.doesNotMatch(stripComments(read(file)), /\bexecute\s*\(/u, file + ' must not expose a single execute(command) interface');
  }
});

const ADAPTER_FORBIDDEN_IMPORTS = new Set([
  'node:child_process', 'child_process', 'node:sqlite', 'better-sqlite3', 'sqlite-vec',
  'node:http', 'node:https', 'node:net', 'node:dgram', 'undici', 'axios',
]);

function scanAdapterSource(source) {
  const issues = [];
  const clean = stripComments(source);
  for (const specifier of importSpecifiers(source)) {
    if (ADAPTER_FORBIDDEN_IMPORTS.has(specifier)) issues.push('forbidden adapter import ' + specifier);
  }
  const patterns = [
    ['business SQL', /\b(?:SELECT\s+[A-Za-z0-9_*.,`"' -]+\s+FROM|INSERT\s+INTO|UPDATE\s+[A-Za-z0-9_."`]+\s+SET|DELETE\s+FROM|CREATE\s+(?:TABLE|INDEX|VIEW|TRIGGER)|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX|VIEW)|PRAGMA\s+[A-Za-z_])/i],
    ['domain spawn', /\b(?:spawn|spawnSync|execFile|execFileSync|fork)\s*\(/],
    ['network fetch', /(?<!\.)\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\s*\(/],
  ];
  for (const [label, pattern] of patterns) {
    if (pattern.test(clean)) issues.push(label);
  }
  return issues;
}

test('adapter scanner catches SQL, spawn, and fetch but allows pure translation code', () => {
  assert.deepEqual(scanAdapterSource('export const map = (x: number) => x + 1;'), []);
  assert.ok(scanAdapterSource("const rows = db.prepare('SELECT id FROM memories').all();").some((issue) => issue === 'business SQL'));
  assert.ok(scanAdapterSource("import { spawn } from 'node:child_process'; spawn('ffmpeg', []);").includes('domain spawn'));
  assert.ok(scanAdapterSource("await fetch('https://example.com/business');").includes('network fetch'));
});

test('Cordis entries and future adapter folders contain no business SQL, spawn, or fetch', () => {
  const adapterFiles = [
    // Every thin host-adapter module is covered, not only index.ts and src/adapters/**. The separately named
    // media worker infrastructure runtime (process supervision/transport) has its own isolation test below.
    ...['src', 'packages/contracts/src', 'packages/memory/src', 'packages/media/src', 'packages/strategy/src']
      .flatMap((dir) => walk(dir))
      .filter((file) => file.endsWith('.ts') && !file.startsWith('packages/media/src/infrastructure/media-worker/') && !file.startsWith('packages/strategy/src/infrastructure/strategy-worker/')),
  ];
  assert.ok(adapterFiles.length >= 3, 'host adapter entries must be scanned');
  assert.ok(adapterFiles.includes('packages/media/src/tools.ts'), 'host tool definitions must be scanned');
  assert.ok(adapterFiles.includes('packages/media/src/host.ts'), 'host authorization helpers must be scanned');
  assert.ok(adapterFiles.includes('packages/strategy/src/tools.ts'), 'strategy tool definitions must be scanned');
  assert.ok(adapterFiles.includes('packages/strategy/src/memory-bridge.ts'), 'strategy memory bridge must be scanned');
  assert.ok(adapterFiles.includes('packages/memory/src/adapters/memory-host-service.ts'), 'memory host service must be scanned');
  for (const file of adapterFiles) {
    assert.deepEqual(scanAdapterSource(read(file)), [], file + ' contains an adapter boundary violation');
  }
});

test('strategy worker infrastructure is the only strategy module allowed to spawn, and its RPC stays fixed-binary/local', () => {
  const files = walk('packages/strategy/src/infrastructure/strategy-worker').filter((file) => file.endsWith('.ts'));
  assert.ok(files.some((file) => file.endsWith('/supervisor.ts')), 'strategy supervisor must be a named infrastructure module');
  for (const file of files) {
    const source = read(file);
    const clean = stripComments(source);
    assert.doesNotMatch(clean, WORKER_SQL, file + ' must not contain business SQL');
    assert.doesNotMatch(clean, /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\s*\(/, file + ' must not use network APIs');
    const imports = importSpecifiers(source);
    for (const specifier of imports) {
      const allowed = specifier.startsWith('./') || specifier === '../../contracts.ts' || specifier.startsWith('node:');
      assert.ok(allowed, file + ' imports unexpected module ' + specifier);
    }
  }
  const supervisor = read('packages/strategy/src/infrastructure/strategy-worker/supervisor.ts');
  assert.match(supervisor, /spawn\(this\.binaryPath, \[\]/, 'the supervisor spawns only the fixed packaged worker path with no arguments');
  assert.match(supervisor, /existsSync\(this\.binaryPath\)/, 'the fixed binary must exist before spawn');
  assert.match(supervisor, /Strategy Lab request timed out; the worker was stopped/, 'timeouts must kill stuck work rather than leaving it behind a resolved promise');
  const entry = stripComments(read('packages/strategy/src/index.ts'));
  assert.match(entry, /new StrategyWorkerSupervisor\(/, 'plugin entry owns one worker supervisor');
  assert.doesNotMatch(entry, /from\s+['"](?:node:)?child_process['"]/, 'plugin entry must not import child_process');
  const cargo = read('crates/dsh-copilot-strategy-worker/Cargo.toml');
  assert.match(cargo, /^duckdb\s*=/m, 'the Rust worker owns DuckDB');
  assert.match(cargo, /^reqwest\s*=/m, 'the Rust worker performs Hithink HTTP itself');
  assert.doesNotMatch(cargo, /\b(?:napi|napi-derive|tauri|cordis|dsh-error)\b/i, 'the strategy worker stays a local stdio child, not a host addon');
  for (const file of walk('crates/dsh-copilot-strategy-worker/src').filter((name) => name.endsWith('.rs'))) {
    assert.doesNotMatch(read(file), /\b(?:TcpListener|TcpStream|UdpSocket|UnixListener|UnixStream)\b/, file + ' must not open network listeners');
  }
});

test('Rust contract crate depends only on serde/serde_json and has no host runtime imports', () => {
  const cargo = read('crates/dsh-copilot-contracts/Cargo.toml');
  const deps = cargo.split('[dependencies]')[1].split(/\n\[/)[0];
  const crateNames = [...deps.matchAll(/^([A-Za-z0-9_-]+)\s*=/gm)].map((match) => match[1]);
  assert.deepEqual(crateNames.sort(), ['serde', 'serde_json']);
  for (const file of walk('crates/dsh-copilot-contracts/src').filter((name) => name.endsWith('.rs'))) {
    const source = read(file);
    assert.doesNotMatch(source, /\b(?:cordis|napi|tauri|dsh_error|reqwest)\b/i, file + ' references a host/runtime dependency');
  }
});

function publicClassMethods(relativeFile, className) {
  const lines = read(relativeFile).split(/\r?\n/);
  const start = lines.findIndex((line) => line === 'export class ' + className + ' {');
  assert.ok(start >= 0, 'missing class ' + className);
  let end = start + 1;
  while (end < lines.length && lines[end] !== '}') end += 1;
  assert.ok(end < lines.length, 'unterminated class ' + className);
  const methods = [];
  for (let index = start + 1; index < end; index += 1) {
    const line = lines[index];
    const match = /^  (?:async )?(?:get )?([A-Za-z_$][\w$]*)\s*(?:<[^>]+>)?\(/.exec(line);
    if (match === null) continue;
    const trimmed = line.trim();
    if (/^(private|protected|static|constructor|if|for|while|switch|catch)\b/.test(trimmed)) continue;
    methods.push(match[1]);
  }
  return methods;
}

test('legacy MediaService is still mapped; the removed MemoryService mapping remains historical record only', () => {
  const mapping = JSON.parse(read('docs/architecture/service-method-mapping.json'));
  // Targets are validated against the language-neutral contract manifest, so a mapping can never
  // point at a module/administration method that the contracts do not declare (the regex below is
  // only the coarse shape check that keeps host-adapter entries explicit).
  const manifest = JSON.parse(read('packages/contracts/golden/v1.json'));
  const declaredMethods = manifest.methods;
  const validTargets = {
    MediaService: /^(?:MediaModule\.(?:open|overview|search|read|inspect)|MediaAdministration\.(?:runtime|index|analyze|maintain|music|inspectDelivery|access|recon)|host-adapter:[a-z-]+)$/,
  };
  for (const [service, config] of Object.entries(mapping.services)) {
    assert.equal(config.source, service === 'MemoryService' ? 'packages/memory/src/service.ts' : 'packages/media/src/service.ts');
    if (service === 'MemoryService') {
      assert.equal(exists(config.source), false, 'legacy MemoryService must stay deleted after the #73 switch');
      continue;
    }
    const expected = publicClassMethods(config.source, service);
    const mapped = config.mappings.flatMap((entry) => entry.methods.map((method) => ({ method, target: entry.target })));
    for (const entry of config.mappings) {
      assert.match(entry.target, validTargets[service], service + ' has invalid target ' + entry.target);
      const domain = /^(MediaModule|MediaAdministration)\.([A-Za-z_]+)$/.exec(entry.target);
      if (domain !== null) {
        assert.ok((declaredMethods[domain[1]] ?? []).includes(domain[2]), entry.target + ' is not a declared contract method');
        if (domain[1] === 'MediaAdministration') {
          assert.ok(domain[2] !== 'recon' || entry.methods.every((method) => method === 'setReconEnabled'),
            'the host-only recon administration target carries only the settings switch, never a model tool');
        }
      }
    }
    assert.equal(mapped.length, expected.length, service + ' mapping count drifted');
    assert.equal(new Set(mapped.map((entry) => entry.method)).size, mapped.length, service + ' has duplicate method mappings');
    assert.deepEqual(mapped.map((entry) => entry.method).sort(), [...expected].sort(), service + ' mapping is not total');
  }
  assert.ok(exists('docs/architecture/domain-contracts.md'), 'domain contract ownership doc is required');
  assert.ok(exists('docs/architecture/service-method-mapping.md'), 'human-readable mapping table is required');
});

test('legacy TypeScript memory domain sources and runtime SQLite dependencies are removed after the #73 switch', () => {
  for (const removed of ['ledger.ts', 'retrieval.ts', 'recall.ts', 'memory-record-service.ts', 'memory-governance.ts', 'service.ts', 'tools.ts', 'lifecycle.ts', 'contracts.ts']) {
    if (removed === 'contracts.ts') continue; // thin host contracts (error + Config) remain; no domain types live there.
    assert.equal(exists('packages/memory/src/' + removed), false, 'legacy memory domain source must be deleted: ' + removed);
  }
  const manifest = JSON.parse(read('packages/memory/package.json'));
  for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const name of ['node:sqlite', 'better-sqlite3', 'sqlite3', 'node-sqlite3-wasm']) {
      assert.equal(manifest[group]?.[name], undefined, 'runtime/deprecated SQLite driver must not be declared: ' + name);
    }
  }
  assert.equal(manifest.optionalDependencies?.['better-sqlite3'], undefined);
  assert.equal(manifest.dependencies?.['sqlite-vec'], undefined, 'sqlite-vec is build-time staged by the Rust core only');
  const srcFiles = walk('packages/memory/src').filter((file) => file.endsWith('.ts'));
  for (const file of srcFiles) {
    const clean = stripComments(read(file));
    assert.doesNotMatch(clean, /from\s+['"](?:node:sqlite|better-sqlite3|sqlite-vec)['"]/, file + ' must not import a SQLite driver; only the Rust core opens SQLite');
    assert.doesNotMatch(clean, /new\s+DatabaseSync\b|better-sqlite3/, file + ' must not create a TypeScript SQLite connection');
  }
  assert.ok(srcFiles.some((file) => file.endsWith('/adapters/napi-memory-module.ts')), 'napi MemoryModule adapter must exist');
  assert.ok(exists('packages/memory/src/core-plugin.ts'), 'core-plugin export remains available');
});

const WORKER_SQL = /\b(?:SELECT\s+[A-Za-z0-9_*.,\x60"' -]+\s+FROM|INSERT\s+INTO|UPDATE\s+[A-Za-z0-9_."\x60]+\s+SET|DELETE\s+FROM|CREATE\s+(?:TABLE|INDEX|VIEW|TRIGGER)|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX|VIEW)|PRAGMA\s+[A-Za-z_])/i;

test('media worker process supervision lives in the separately named runtime infrastructure module with no business SQL', () => {
  const files = walk('packages/media/src/infrastructure/media-worker').filter((file) => file.endsWith('.ts'));
  assert.ok(files.length >= 5, 'media worker runtime infrastructure modules must be present');
  assert.ok(files.some((file) => file.endsWith('/supervisor.ts')), 'process supervisor must be an infrastructure module');
  assert.ok(files.some((file) => file.endsWith('/protocol.ts')), 'wire protocol codec must be an infrastructure module');
  for (const file of files) {
    const source = read(file);
    const clean = stripComments(source);
    assert.doesNotMatch(clean, WORKER_SQL, file + ' must not contain business SQL');
    assert.doesNotMatch(clean, /\bHarnessError\b|\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\s*\(/, file + ' must stay host-port and network free');
    assert.doesNotMatch(clean, /from\s+['"](?:\.\.\/)+[^'"]*(?:service|contracts|tools|host|index)\.ts['"]/, file + ' must not depend on legacy media domain modules');
    for (const specifier of importSpecifiers(source)) {
      const allowed = specifier.startsWith('./') || specifier === 'dsh-copilot-contracts' || specifier.startsWith('node:');
      assert.ok(allowed, file + ' imports unexpected module ' + specifier);
    }
  }
  // The Cordis entry only drives the supervisor lifecycle; it must not spawn directly or hold SQL.
  const entry = stripComments(read('packages/media/src/index.ts'));
  assert.match(entry, /new MediaWorkerSupervisor\(/, 'plugin instance owns a media worker supervisor');
  assert.doesNotMatch(entry, /from\s+['"](?:node:)?child_process['"]/, 'plugin entry must not import child_process');
});

test('media worker Rust binary is a local stdio child: pinned-download HTTPS client only, no listeners or host addon', () => {
  const cargo = read('crates/dsh-copilot-media-worker/Cargo.toml');
  assert.doesNotMatch(cargo, /\b(?:hyper|axum|warp|tonic|tiny_http|napi|napi-derive|tauri|cordis|dsh-error)\b/i, 'worker must stay a local stdio child, not a daemon or host addon');
  assert.match(cargo, /^reqwest\s*=/m, 'the pinned model download client is the only outbound HTTP dependency');
  const downloadSource = read('crates/dsh-copilot-media-worker/src/runtime/download.rs');
  assert.match(downloadSource, /Policy::custom\s*\(/, 'redirects must use a custom pinned-host policy');
  assert.doesNotMatch(downloadSource, /Policy::limited\s*\(/, 'limited() would follow redirects to arbitrary hosts');
  assert.match(downloadSource, /fn is_allowed_redirect\(/, 'the redirect host/scheme predicate must exist');
  assert.match(downloadSource, /next\.scheme\(\) == "https" && next\.host_str\(\) == Some\(pinned_host\)/, 'redirects must stay on https and the pinned host');
  for (const file of walk('crates/dsh-copilot-media-worker/src').filter((name) => name.endsWith('.rs') && !name.endsWith('runtime/download.rs'))) {
    assert.doesNotMatch(read(file), /reqwest::/, file + ' must not use the outbound HTTP client outside pinned download');
  }
  const workerSources = walk('crates/dsh-copilot-media-worker/src').filter((file) => file.endsWith('.rs'));
  assert.ok(workerSources.length >= 5, 'worker protocol, isolation, logging, server and entry sources are present');
  for (const file of workerSources) {
    const source = read(file);
    assert.doesNotMatch(source, /\b(?:TcpListener|TcpStream|UdpSocket|std::net|UnixListener|UnixStream)\b/, file + ' must not open network listeners/sockets');
    assert.doesNotMatch(source, /\b(?:println!|eprintln!|print!|dbg!)\s*\(/, file + ' must not bypass framing/logging via raw prints');
  }
  const logging = read('crates/dsh-copilot-media-worker/src/log.rs');
  assert.match(logging, /stderr\(\)/, 'worker diagnostics must be written to stderr');
  // Every log call may pass only string literals, the closed category variable, or error.category(); any
  // path/token/transcript value would have to be passed as an argument and is rejected here.
  let logCalls = 0;
  for (const file of ['crates/dsh-copilot-media-worker/src/server.rs', 'crates/dsh-copilot-media-worker/src/main.rs']) {
    for (const line of stripComments(read(file)).split(/\r?\n/)) {
      const marker = line.indexOf('log::event(') >= 0 ? 'log::event(' : (line.indexOf('log::error_event(') >= 0 ? 'log::error_event(' : undefined);
      if (marker === undefined) continue;
      logCalls += 1;
      const start = line.indexOf(marker) + marker.length;
      const end = line.lastIndexOf(')');
      assert.ok(end > start, file + ' has an unterminated log call: ' + line);
      const args = line.slice(start, end);
      const scrubbed = args.replace(/"(?:[^"\\]|\\.)*"/g, '').replace(/error\.category\(\)/g, '').replace(/\bcategory\b/g, '').replace(/[\s,]/g, '');
      assert.equal(scrubbed, '', file + ' passes a dynamic value to a sanitized log call: ' + line.trim());
    }
  }
  assert.ok(logCalls >= 5, 'worker logging call sites were actually scanned');
  assert.ok(exists('crates/dsh-copilot-media-worker/tests/golden-v1.json'), 'shared golden wire frames are required');
});

test('packaging keeps the napi addon, pinned sqlite-vec and Rust worker publishable', () => {
  const memory = JSON.parse(read('packages/memory/package.json'));
  assert.ok(memory.files.includes('native/*.node'), 'native addon must be in package files');
  assert.ok(memory.files.includes('native/sqlite-vec/*'), 'pinned sqlite-vec extension must be in package files');
  assert.equal(exists('packages/memory/native/.gitignore'), false, 'a nested native/.gitignore makes npm/pnpm packlist drop explicitly listed native files');
  const rootIgnore = read('.gitignore');
  assert.match(rootIgnore, /^\/packages\/memory\/native\/\*\.node$/mu, 'built addon must be ignored at repo level only');
  assert.match(rootIgnore, /^\/packages\/memory\/native\/sqlite-vec\/$/mu, 'staged sqlite-vec must be ignored at repo level only');
  assert.match(rootIgnore, /^\/packages\/media\/bin\/$/mu, 'staged worker must stay ignored by git but listed in the media package');
  const media = JSON.parse(read('packages/media/package.json'));
  assert.ok(media.files.includes('bin'), 'worker binary directory must be in package files');
  const strategy = JSON.parse(read('packages/strategy/package.json'));
  assert.ok(strategy.files.includes('bin'), 'strategy worker binary directory must be in package files');
  assert.match(rootIgnore, /^\/packages\/strategy\/bin\/$/mu, 'staged strategy worker must stay ignored by git but listed in the strategy package');
  const root = JSON.parse(read('package.json'));
  assert.match(root.scripts['build:strategy-worker'] ?? '', /build-strategy-worker\.mjs(?: --release)?$/, 'root exposes a real strategy worker build command');
  assert.ok(root.dependencies['dsh-copilot-strategy'] === 'workspace:*', 'root bundle depends on its strategy child package');
  assert.match(root.scripts['verify:package'] ?? '', /verify-package-contents\.mjs$/, 'root exposes a real tarball content check');
});

test('final legacy audit: no deleted TS domain, SQLite runtime driver, throwaway prototype or production fallback switch remains', () => {
  const removedMedia = ['store.ts', 'sqlite.ts', 'search.ts', 'speakers.ts', 'speech.ts', 'tags.ts', 'embedding.ts', 'analyzers.ts', 'probe.ts', 'inspect.ts', 'models.ts', 'runtime.ts', 'manifest.ts', 'hardware.ts', 'downloader.ts'];
  for (const removed of removedMedia) assert.equal(exists('packages/media/src/' + removed), false, 'legacy media domain source must stay deleted: ' + removed);
  assert.equal(exists('packages/memory/prototype'), false, 'the throwaway node:sqlite prototype must be removed with the final storage cutover');
  const driverImport = /(?:from\s+|require\(\s*|import\(\s*)['"](?:node:sqlite|better-sqlite3|sqlite3|node-sqlite3-wasm)['"]/;
  const runtimeDirs = ['src', 'packages/contracts/src', 'packages/memory/src', 'packages/media/src', 'packages/strategy/src', 'packages/memory/scripts', 'packages/media/scripts', 'packages/strategy/scripts'];
  for (const dir of runtimeDirs) {
    for (const file of walk(dir).filter((name) => /\.(?:ts|mjs|js|cjs)$/.test(name))) {
      const clean = stripComments(read(file));
      assert.doesNotMatch(clean, driverImport, file + ' must not import a JavaScript SQLite driver; only Rust opens SQLite');
    }
  }
  const manifests = ['package.json', 'packages/contracts/package.json', 'packages/memory/package.json', 'packages/media/package.json', 'packages/strategy/package.json'];
  for (const file of manifests) {
    const manifest = JSON.parse(read(file));
    for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of ['better-sqlite3', 'sqlite3', 'node-sqlite3-wasm', 'node:sqlite']) {
        assert.equal(manifest[group]?.[name], undefined, file + ' must not declare JavaScript SQLite driver ' + name);
      }
    }
  }
  const lock = read('pnpm-lock.yaml');
  for (const banned of ['better-sqlite3', 'node-sqlite3-wasm']) assert.equal(lock.includes(banned), false, 'lockfile must not contain removed SQLite runtime driver ' + banned);
  const fallbackEnv = /process\.env\.[A-Z0-9_]*(?:LEGACY|FALLBACK|ROLLBACK|USE_TS|OLD_IMPL)[A-Z0-9_]*/;
  for (const dir of ['src', 'packages/contracts/src', 'packages/memory/src', 'packages/media/src', 'packages/strategy/src']) {
    for (const file of walk(dir).filter((name) => name.endsWith('.ts'))) {
      assert.doesNotMatch(stripComments(read(file)), fallbackEnv, file + ' must not contain a production legacy/fallback switch');
    }
  }
});
