/** Spec #37 T15: CAP-01..17 AC test-run -> evidence matrix. Fail-closed: only a fully passing mapped AC is verified. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const CAPABILITY_ACCEPTANCE_MANIFEST_PATH = fileURLToPath(new URL('../fixtures/capability-acceptance.json', import.meta.url));

export function loadCapabilityAcceptanceManifest(path = CAPABILITY_ACCEPTANCE_MANIFEST_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function normalizeResults(testResults) {
  const list = Array.isArray(testResults) ? testResults
    : Array.isArray(testResults?.tests) ? testResults.tests
      : Array.isArray(testResults?.results) ? testResults.results : [];
  return list.map((entry) => ({
    file: String(entry.file ?? entry.testFile ?? entry.path ?? '').replace(/\\/gu, '/').split('/').pop() ?? '',
    name: String(entry.name ?? entry.testName ?? entry.title ?? ''),
    status: String(entry.status ?? entry.outcome ?? 'unknown').toLowerCase(),
  })).filter((entry) => entry.file.length > 0 && entry.name.length > 0);
}

function basename(file) {
  return String(file).replace(/\\/gu, '/').split('/').pop() ?? '';
}

export function buildCapabilityAcceptanceMatrix(manifest, testResults, options = {}) {
  const results = normalizeResults(testResults);
  const evidenceExists = typeof options.evidenceExists === 'function' ? options.evidenceExists : () => true;
  const byFile = new Map();
  for (const result of results) {
    if (!byFile.has(result.file)) byFile.set(result.file, []);
    byFile.get(result.file).push(result);
  }
  const capabilities = [];
  for (const cap of manifest.capabilities ?? []) {
    const acs = [];
    for (const ac of cap.acs ?? []) {
      const refs = Array.isArray(ac.tests) ? ac.tests : [];
      const matched = new Map();
      const missingRefs = [];
      for (const ref of refs) {
        const file = basename(ref.file);
        const includes = Array.isArray(ref.nameIncludes) ? ref.nameIncludes : (typeof ref.nameIncludes === 'string' ? [ref.nameIncludes] : []);
        const fileResults = byFile.get(file) ?? [];
        const hits = fileResults.filter((result) => includes.length === 0 || includes.some((needle) => result.name.includes(needle)));
        if (hits.length === 0) missingRefs.push({ file, nameIncludes: includes });
        for (const hit of hits) matched.set(hit.file + '\u0000' + hit.name, hit);
      }
      const matchedTests = [...matched.values()];
      const failedTests = matchedTests.filter((result) => result.status !== 'pass');
      const evidence = Array.isArray(ac.evidence) ? ac.evidence : [];
      const evidenceOk = evidence.length > 0 && evidence.every((path) => evidenceExists(path) === true);
      const covered = refs.length > 0 && matchedTests.length > 0 && missingRefs.length === 0;
      const passed = covered && failedTests.length === 0 && evidenceOk;
      const status = refs.length === 0 ? 'not-covered' : passed ? 'passed' : 'not-passed';
      acs.push({
        id: ac.id, scope: ac.scope ?? '', status, passed,
        matchedTestCount: matchedTests.length,
        matchedTests: matchedTests.map((result) => ({ file: result.file, name: result.name, status: result.status })),
        missingRefs, failedTests: failedTests.map((result) => ({ file: result.file, name: result.name, status: result.status })),
        evidence, evidenceOk, covered,
      });
    }
    const allPassed = acs.length > 0 && acs.every((ac) => ac.passed === true);
    const verified = cap.implemented === true && allPassed;
    capabilities.push({
      capability: cap.capability, priority: cap.priority, title: cap.title, implemented: cap.implemented === true,
      status: verified ? 'verified' : 'not-verified', verified,
      acsPassed: acs.filter((ac) => ac.passed).length, acsTotal: acs.length,
      failedAcs: acs.filter((ac) => !ac.passed).map((ac) => ac.id),
      acs, evidence: Array.isArray(cap.evidence) ? cap.evidence : [],
    });
  }
  const verifiedCapabilities = capabilities.filter((cap) => cap.verified).map((cap) => cap.capability);
  const notVerifiedCapabilities = capabilities.filter((cap) => !cap.verified).map((cap) => cap.capability);
  const allVerified = capabilities.length > 0 && capabilities.every((cap) => cap.verified === true);
  const p0 = capabilities.filter((cap) => cap.priority === 'P0');
  const p1 = capabilities.filter((cap) => cap.priority === 'P1');
  return {
    policyVersion: manifest.policyVersion ?? 'capability-acceptance/r0-v1',
    testRun: {
      testsTotal: results.length,
      passed: results.filter((result) => result.status === 'pass').length,
      failed: results.filter((result) => result.status !== 'pass').length,
      files: [...byFile.keys()].sort(),
      ...(options.testRun ?? {}),
    },
    capabilities,
    summary: {
      capabilitiesTotal: capabilities.length,
      verifiedCount: verifiedCapabilities.length,
      notVerifiedCount: notVerifiedCapabilities.length,
      p0Total: p0.length, p0Verified: p0.filter((cap) => cap.verified).length,
      p1Total: p1.length, p1Verified: p1.filter((cap) => cap.verified).length,
      acsTotal: capabilities.reduce((sum, cap) => sum + cap.acs.length, 0),
      acsPassed: capabilities.reduce((sum, cap) => sum + cap.acsPassed, 0),
      verifiedCapabilities, notVerifiedCapabilities,
    },
    verifiedCapabilities,
    notVerifiedCapabilities,
    overallClaim: allVerified ? 'verified' : 'none',
    parityClaim: allVerified ? 'parity' : 'none',
    claimRule: 'A CAP is verified only when every AC has a matched passing test-run result and existing evidence; unverified CAPs are never marked verified or parity.',
  };
}

export function formatCapabilityMatrixSummary(matrix) {
  const lines = [
    'capability matrix ' + matrix.policyVersion + ': ' + matrix.summary.verifiedCount + '/' + matrix.summary.capabilitiesTotal + ' verified, '
      + matrix.summary.acsPassed + '/' + matrix.summary.acsTotal + ' ACs passed, overallClaim=' + matrix.overallClaim + ', parityClaim=' + matrix.parityClaim,
  ];
  for (const cap of matrix.capabilities) {
    lines.push('- ' + cap.capability + ' (' + cap.priority + ') ' + cap.status + ' ' + cap.acsPassed + '/' + cap.acsTotal + (cap.failedAcs.length > 0 ? ' failed=' + cap.failedAcs.join(',') : ''));
  }
  return lines.join('\n');
}
