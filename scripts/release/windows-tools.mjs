#!/usr/bin/env node
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

/** Locate signtool.exe: explicit SIGNTOOL env, newest Windows Kits 10 SDK, then PATH. */
export function findSigntool() {
  if (process.env.SIGNTOOL) {
    if (!existsSync(process.env.SIGNTOOL)) throw new Error('SIGNTOOL does not point at an existing file: ' + process.env.SIGNTOOL);
    return process.env.SIGNTOOL;
  }
  if (process.platform !== 'win32') throw new Error('signtool.exe is only available on Windows');
  const kitsRoots = [process.env.WINDOWSSDKDIR && join(process.env.WINDOWSSDKDIR, 'bin'), 'C:/Program Files (x86)/Windows Kits/10/bin', 'C:/Program Files/Windows Kits/10/bin'].filter(Boolean);
  const versions = [];
  for (const kits of kitsRoots) {
    if (!existsSync(kits)) continue;
    for (const entry of readdirSync(kits)) {
      const candidate = join(kits, entry, 'x64', 'signtool.exe');
      if (existsSync(candidate) && statSync(candidate).isFile()) versions.push({ version: entry, candidate });
    }
  }
  versions.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
  if (versions.length > 0) return versions[0].candidate;
  const where = spawnSync('where', ['signtool.exe'], { encoding: 'utf8' });
  const first = (where.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (where.status === 0 && first) return first;
  throw new Error('signtool.exe was not found; install a Windows 10/11 SDK or set SIGNTOOL');
}

/** Helper: spawn a command and require exit code 0, returning the captured result. */
export function runOrThrow(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const err = new Error(command + ' ' + args.join(' ') + ' exited with ' + result.status);
    err.result = result;
    throw err;
  }
  return result;
}
