/**
 * Cargo job policy for the Strategy Lab crates.
 *
 * libduckdb-sys (DuckDB 1.20001.0, `bundled`) unpacks and compiles DuckDB's C++ sources in its
 * build script. On Windows the parallel build of that bundled source is not reliable: with
 * CARGO_BUILD_JOBS=2 (the CI workspace default) the extraction races and fails with
 * PermissionDenied on the generated DuckDB source tree. Strategy crates therefore always use
 * exactly one cargo job on Windows, even when the caller sets CARGO_BUILD_JOBS. Other
 * platforms keep the caller's override (default 1 when unset).
 */
export function cargoJobPolicy(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    return { jobs: '1', extraArgs: ['-j', '1'], forcedSingleJob: true };
  }
  const jobs = env.CARGO_BUILD_JOBS && env.CARGO_BUILD_JOBS.trim() !== '' ? env.CARGO_BUILD_JOBS : '1';
  return { jobs, extraArgs: [], forcedSingleJob: false };
}

export function cargoEnvWithPolicy(env, policy) {
  return { ...env, CARGO_BUILD_JOBS: policy.jobs };
}
