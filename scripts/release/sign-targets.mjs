#!/usr/bin/env node
/**
 * Project-owned native binaries that are signed for a release.
 *
 * The memory addon and the media worker are built by this repository. Third-party
 * payloads that ride along in the tarballs (sqlite-vec's vec0 shared library) are
 * redistributed unmodified and are intentionally NOT re-signed: signing another
 * vendor's binary with our certificate would misrepresent its origin.
 */
export const RELEASE_SIGN_PLATFORMS = ['win32', 'darwin'];

export function signTargets(platform = process.platform, arch = process.arch) {
  if (!RELEASE_SIGN_PLATFORMS.includes(platform)) {
    throw new Error('release code signing is only defined for win32 and darwin, got ' + platform);
  }
  const worker = 'packages/media/bin/' + platform + '-' + arch + '/dsh-copilot-media-worker' + (platform === 'win32' ? '.exe' : '');
  const strategyWorker = 'packages/strategy/bin/' + platform + '-' + arch + '/dsh-copilot-strategy-worker' + (platform === 'win32' ? '.exe' : '');
  return ['packages/memory/native/dsh_copilot_memory_core.node', worker, strategyWorker];
}
