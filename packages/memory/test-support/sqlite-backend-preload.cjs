/**
 * Test-only preload: simulates a runtime where selected optional/native SQLite modules cannot be
 * loaded. Enable with DSH_MEMORY_TEST_DISABLE_SQLITE=node:sqlite,better-sqlite3 in the child env.
 * It does not alter production code or the real module files.
 */
const Module = require('node:module');
const originalLoad = Module._load;
const disabled = new Set(String(process.env.DSH_MEMORY_TEST_DISABLE_SQLITE || '').split(',').map((name) => name.trim()).filter(Boolean));
Module._load = function load(request, parent, isMain) {
  if (disabled.has(request)) {
    const error = new Error('simulated unavailable module: ' + request);
    error.code = 'ERR_UNKNOWN_BUILTIN_MODULE';
    throw error;
  }
  return originalLoad.call(this, request, parent, isMain);
};