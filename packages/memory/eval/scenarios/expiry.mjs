import { createDeterministicIds, createManualClock, mountEvalMemory } from '../lib/doubles.mjs';
import { cleanupDir, makeTempDir } from './common.mjs';

export async function runExpiry(fixture) {
  const fx = fixture.expiry;
  const DAY = fx.dayMs;
  const observations = {};

  const home = makeTempDir('dsh-memory-eval-expiry-');
  const clock = createManualClock(fixture.clock.start);
  const mounted = await mountEvalMemory({ home, clock, idGenerator: createDeterministicIds() });
  try {
    const service = mounted.service;
    const caller = fx.caller;
    const candidate = await service.rememberCandidate(fx.candidate, caller);
    const activeSeed = await service.rememberCandidate(fx.activeSeed, caller);
    const active = await service.confirm(activeSeed.record.id, '确认用于保留期评估', caller, 'user');
    const candidateId = candidate.record.id;
    const activeId = activeSeed.record.id;
    const activeEvidenceId = activeSeed.record.evidence.id;

    const initial = await service.runRetention();
    observations.initial = { expiredCandidates: initial.expiredCandidateCount, expiredEvidence: initial.expiredEvidenceCount };

    clock.advance(14 * DAY - 1000);
    const before14 = await service.runRetention();
    const searchBefore14 = await service.search({ query: fx.markerQuery, scope: 'user' }, caller);
    observations.before14d = {
      expiredCandidates: before14.expiredCandidateCount,
      expiredEvidence: before14.expiredEvidenceCount,
      searchCount: searchBefore14.items.length,
    };

    clock.advance(2000);
    const at14 = await service.runRetention();
    const candidateDefault = await service.get(candidateId, caller, { scope: 'user' });
    const candidateHistory = await service.get(candidateId, caller, { scope: 'user', includeHistory: true });
    const candidateSearchAfter = await service.search({ query: fx.markerQuery, scope: 'user' }, caller);
    observations.at14d = {
      expiredCandidates: at14.expiredCandidateCount,
      expiredEvidence: at14.expiredEvidenceCount,
      candidateSearchCount: candidateSearchAfter.items.length,
      candidateGetDefaultFound: candidateDefault !== undefined,
      historyStatus: candidateHistory?.status,
      historyFlagsExpired: candidateHistory?.flags.expired,
      historyRetentionStatus: candidateHistory?.retentionStatus,
      historyActionable: candidateHistory?.actionable,
      lastRevisionDecision: candidateHistory?.revisions?.at(-1)?.decisionCode,
      lastRevisionToStatus: candidateHistory?.revisions?.at(-1)?.toStatus,
    };

    const before30 = await service.runRetention();
    const activeBefore30 = await service.get(activeId, caller, { scope: 'user' });
    observations.before30d = {
      activeStatus: activeBefore30?.status,
      activeActionable: activeBefore30?.actionable,
      activeFlagsExpired: activeBefore30?.flags.expired,
      activeExcerptNonEmpty: (activeBefore30?.evidence.excerpt.length ?? 0) > 0,
      expiredCandidates: before30.expiredCandidateCount,
    };

    clock.advance(16 * DAY);
    const at30 = await service.runRetention();
    const activeAfter30 = await service.get(activeId, caller, { scope: 'user' });
    const activeEvidenceAfter30 = await service.getEvidence(activeEvidenceId, caller, { scope: 'user' });
    observations.at30d = {
      expiredCandidates: at30.expiredCandidateCount,
      expiredEvidence: at30.expiredEvidenceCount,
      activeStatus: activeAfter30?.status,
      activeActionable: activeAfter30?.actionable,
      activeFlagsExpired: activeAfter30?.flags.expired,
      activeRetentionStatus: activeAfter30?.retentionStatus,
      activeExcerptEmpty: activeAfter30?.evidence.excerpt === '',
      activeEvidenceRetentionStatus: activeEvidenceAfter30?.retentionStatus,
      activeFlagsStale: activeAfter30?.flags.stale,
      lastRevisionDecision: activeAfter30?.revisions?.at(-1)?.decisionCode,
      activeContentUnchanged: activeAfter30?.content === fx.activeSeed.content,
    };

    clock.advance(370 * DAY);
    const at400 = await service.runRetention();
    const activeAt400 = await service.get(activeId, caller, { scope: 'user' });
    observations.at400d = {
      expiredCandidates: at400.expiredCandidateCount,
      expiredEvidence: at400.expiredEvidenceCount,
      activeFound: activeAt400 !== undefined,
      activeStatus: activeAt400?.status,
      activeActionable: activeAt400?.actionable,
      activeFlagsExpired: activeAt400?.flags.expired,
    };
  } finally {
    await mounted.dispose();
    cleanupDir(home);
  }

  const home2 = makeTempDir('dsh-memory-eval-expiry-config-');
  const clock2 = createManualClock(fixture.clock.start);
  const configured = await mountEvalMemory({
    home: home2, clock: clock2, idGenerator: createDeterministicIds(),
    config: { candidateRetentionDays: fx.expected.configured.candidateRetentionDays, evidenceRetentionDays: fx.expected.configured.evidenceRetentionDays },
  });
  try {
    const service = configured.service;
    const caller = fx.caller;
    const created = await service.rememberCandidate({ kind: 'fact', content: 'configured retention marker quokka-eval', scope: 'user' }, caller);
    clock2.advance(2 * DAY + 1000);
    const after2 = await service.runRetention();
    const evidenceAfter2 = await service.getEvidence(created.record.evidence.id, caller, { scope: 'user' });
    clock2.advance(3 * DAY);
    const after5 = await service.runRetention();
    const evidenceAfter5 = await service.getEvidence(created.record.evidence.id, caller, { scope: 'user' });
    observations.configured = {
      candidateRetentionDays: service.getStatus().retention.candidateRetentionDays,
      evidenceRetentionDays: service.getStatus().retention.evidenceRetentionDays,
      after2dExpiredCandidates: after2.expiredCandidateCount,
      after2dExpiredEvidence: after2.expiredEvidenceCount,
      after5dExpiredCandidates: after5.expiredCandidateCount,
      after5dExpiredEvidence: after5.expiredEvidenceCount,
      evidenceExcerptCleared: evidenceAfter5?.excerpt === '' && evidenceAfter2?.excerpt.length > 0,
    };
  } finally {
    await configured.dispose();
    cleanupDir(home2);
  }
  return observations;
}
