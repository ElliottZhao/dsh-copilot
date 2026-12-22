/** Pure five-type conflict adjudication table for T11 (#48). Deterministic and recomputable; no linear total score exists. */
import type {
  ConflictAdjudicationInput, ConflictClaimInput, ConflictCriterion, ConflictEvaluation, ConflictOutcome, ConflictPolicyTable,
  ConflictRelation, ConflictResolution, ConflictType,
} from './entities-conflicts-contracts.ts';
import { CONFLICT_POLICY_VERSION } from './entities-conflicts-contracts.ts';

export const CONFLICT_POLICY_TABLE: ConflictPolicyTable = Object.freeze({
  policyVersion: CONFLICT_POLICY_VERSION,
  types: {
    normative: {
      precedence: ['host_policy', 'user_directive', 'user_preference', 'project_rule', 'provisional_hint'],
      unresolved: 'same-authority explicit directives: most recent wins and history is retained; parallel preferences retain both and are marked conflicted; model inference never overrides an explicit norm',
      linearScore: false,
    },
    factual: {
      precedence: [
        'current_primary_evidence_covering_claim', 'multiple_independent_original_evidence',
        'single_original_evidence', 'user_world_statement', 'model_inference',
      ],
      unresolved: 'both sides remain disputed/provisional and cannot drive high-impact actions; schedule verification/experiment',
      linearScore: false,
    },
    procedural: {
      precedence: ['verified_with_applicable_conditions', 'more_specific_conditions', 'provisional_rule'],
      unresolved: 'coexist provisional; modelInvocable is blocked; run a discriminating experiment',
      linearScore: false,
    },
    temporal: {
      precedence: ['new_valid_observation_closes_old_validTo', 'non_overlapping_windows', 'window_overlap_disputed'],
      unresolved: 'overlapping validity windows are disputed; neither is selected as the unique current fact',
      linearScore: false,
    },
    value: {
      precedence: ['explicit_user_priority', 'user_explicit_decision'],
      unresolved: 'no explicit user priority: keep alternatives; never vote by task success rate',
      linearScore: false,
    },
  },
});

function norm(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function authorityOf(claim: ConflictClaimInput): string {
  return norm(String(claim.authorityClass ?? 'model_inference'));
}

function isUserWorldStatement(claim: ConflictClaimInput): boolean {
  const authority = authorityOf(claim);
  if (authority === 'user_world_statement' || authority === 'user_directive' || authority === 'user_preference' || authority === 'user_explicit') return true;
  return norm(String(claim.sourceTrust ?? '')) === 'user_direct';
}

const NORMATIVE_TIERS: Readonly<Record<string, { readonly tier: number; readonly label: string; readonly directive: boolean; readonly preference: boolean }>> = {
  host_policy: { tier: 5, label: 'host_policy', directive: false, preference: false },
  user_directive: { tier: 4, label: 'user_directive', directive: true, preference: false },
  user_direct: { tier: 4, label: 'user_directive', directive: true, preference: false },
  user_explicit: { tier: 4, label: 'user_directive', directive: true, preference: false },
  user_explicit_instruction: { tier: 4, label: 'user_directive', directive: true, preference: false },
  user_preference: { tier: 3, label: 'user_preference', directive: false, preference: true },
  user_explicit_preference: { tier: 3, label: 'user_preference', directive: false, preference: true },
  user_commitment: { tier: 3, label: 'user_preference', directive: false, preference: true },
  recent_commitment: { tier: 3, label: 'user_preference', directive: false, preference: true },
  project_rule: { tier: 2, label: 'project_rule', directive: false, preference: false },
  project: { tier: 2, label: 'project_rule', directive: false, preference: false },
  procedural_advice: { tier: 1, label: 'provisional_hint', directive: false, preference: false },
  provisional_hint: { tier: 1, label: 'provisional_hint', directive: false, preference: false },
  provisional: { tier: 1, label: 'provisional_hint', directive: false, preference: false },
  provisional_advice: { tier: 1, label: 'provisional_hint', directive: false, preference: false },
};
const UNCLASSIFIED_TIER = { tier: 0, label: 'model_inference_or_untrusted', directive: false, preference: false };

function normativeTier(claim: ConflictClaimInput) {
  const authority = authorityOf(claim);
  if (authority === 'untrusted_observation' || authority === 'prediction') return { tier: 0, label: authority, directive: false, preference: false };
  return NORMATIVE_TIERS[authority] ?? UNCLASSIFIED_TIER;
}

function timeOf(claim: ConflictClaimInput): string | null {
  return claim.assertedAt ?? claim.occurredAt ?? claim.systemTime ?? null;
}

function later(a: string | null, b: string | null): 'a' | 'b' | 'same' | 'unknown' {
  if (a === null || b === null) return 'unknown';
  const am = Date.parse(a);
  const bm = Date.parse(b);
  if (!Number.isFinite(am) || !Number.isFinite(bm)) return 'unknown';
  if (am > bm) return 'a';
  if (bm > am) return 'b';
  return 'same';
}

function criterion(dimension: string, left: string, right: string, result: ConflictCriterion['result'], reason: string): ConflictCriterion {
  return { dimension, left, right, result, reason };
}

function evidenceKeys(claim: ConflictClaimInput): readonly string[] {
  if (claim.independentKeys !== undefined) return [...new Set(claim.independentKeys.filter((entry) => entry.length > 0))];
  if (claim.evidenceRefs !== undefined) return [...new Set(claim.evidenceRefs.filter((entry) => entry.length > 0))];
  return [];
}

function factualTier(claim: ConflictClaimInput): { readonly tier: number; readonly label: string } {
  const coverage = typeof claim.coverage === 'number' && Number.isFinite(claim.coverage) ? claim.coverage : 1;
  const keys = evidenceKeys(claim);
  if (claim.coveringPrimary === true && coverage >= 1) return { tier: 5, label: 'current_primary_evidence_covering_claim' };
  if (keys.length >= 2) return { tier: 4, label: 'multiple_independent_original_evidence' };
  if (keys.length === 1 || claim.coveringPrimary === true) return { tier: 3, label: 'single_original_evidence' };
  if (isUserWorldStatement(claim)) return { tier: 2, label: 'user_world_statement' };
  return { tier: 1, label: 'model_inference' };
}

function makeResolution(input: {
  rule: string; outcome: ConflictOutcome; left: ConflictClaimInput; right: ConflictClaimInput;
  winnerRef?: string | null; loserRef?: string | null; retainedRefs?: readonly string[];
  closedValidTo?: ConflictResolution['closedValidTo']; reason: string; criteria: readonly ConflictCriterion[];
  residualRisk: string; blocksHighImpact: boolean; modelInvocableBlocked?: boolean;
  assertedAt?: string; systemTime?: string; retroactive?: boolean;
}): { readonly resolution: ConflictResolution; readonly residualRisk: string; readonly relation: ConflictRelation } {
  const winnerRef = input.winnerRef ?? null;
  const loserRef = input.loserRef ?? null;
  const retained = input.retainedRefs ?? (winnerRef === null ? [input.left.ref, input.right.ref] : [winnerRef]);
  const priorValidity: Record<string, { readonly validFrom: string | null; readonly validTo: string | null }> = {};
  for (const claim of [input.left, input.right]) {
    priorValidity[claim.ref] = { validFrom: claim.validFrom ?? null, validTo: claim.validTo ?? null };
  }
  const resolution: ConflictResolution = {
    rule: input.rule,
    winnerRef,
    loserRef,
    retainedRefs: retained,
    closedValidTo: input.closedValidTo ?? null,
    reason: input.reason,
    criteria: input.criteria,
    blocksHighImpact: input.blocksHighImpact,
    modelInvocableBlocked: input.modelInvocableBlocked === true,
    ...(input.assertedAt === undefined ? {} : { assertedAt: input.assertedAt }),
    ...(input.systemTime === undefined ? {} : { systemTime: input.systemTime }),
    ...(input.retroactive === undefined ? {} : { retroactive: input.retroactive }),
    priorValidity,
  };
  const relation: ConflictRelation = input.outcome === 'winner' ? 'supersedes'
    : input.outcome === 'no_conflict' ? 'independent' : 'contradicts';
  return { resolution, residualRisk: input.residualRisk, relation };
}

function adjudicateNormative(left: ConflictClaimInput, right: ConflictClaimInput) {
  const lt = normativeTier(left);
  const rt = normativeTier(right);
  const criteria: ConflictCriterion[] = [
    criterion('authority', lt.label, rt.label, lt.tier > rt.tier ? 'left' : rt.tier > lt.tier ? 'right' : 'equal', 'per-type normative authority table; host policy > current user directive > recent explicit commitment > project rule > provisional hint'),
  ];
  if (lt.tier !== rt.tier) {
    const leftWins = lt.tier > rt.tier;
    const winner = leftWins ? left : right;
    const loser = leftWins ? right : left;
    const explicitNorm = Math.max(lt.tier, rt.tier) >= 1;
    const rule = explicitNorm && Math.min(lt.tier, rt.tier) === 0 ? 'normative_model_inference_never_overrides_explicit_norm' : 'normative_authority_table';
    return makeResolution({
      rule, outcome: 'winner', left, right, winnerRef: winner.ref, loserRef: loser.ref,
      reason: 'higher normative authority class wins; the loser is retained as history (never deleted)', criteria,
      residualRisk: 'none', blocksHighImpact: false,
    });
  }
  // Same authority tier.
  if (lt.preference) {
    return makeResolution({
      rule: 'normative_parallel_preference_tie_retain_both', outcome: 'tie', left, right,
      reason: 'equal-authority user preferences are parallel preferences: both retained and marked conflicted; newer is not silently treated as a directive',
      criteria: [...criteria, criterion('recency', timeOf(left) ?? 'unknown', timeOf(right) ?? 'unknown', 'incomparable', 'recency does not break a parallel-preference tie')],
      residualRisk: 'parallel_preferences_retained_marked_conflict', blocksHighImpact: true,
    });
  }
  if (lt.directive) {
    const order = later(timeOf(left), timeOf(right));
    let newer: 'left' | 'right' | null = order === 'a' ? 'left' : order === 'b' ? 'right' : null;
    if (newer === null && left.isNew !== right.isNew) newer = left.isNew === true ? 'left' : 'right';
    if (newer !== null) {
      const winner = newer === 'left' ? left : right;
      const loser = newer === 'left' ? right : left;
      return makeResolution({
        rule: 'normative_recent_explicit_directive_wins_retain_history', outcome: 'winner', left, right,
        winnerRef: winner.ref, loserRef: loser.ref,
        criteria: [...criteria, criterion('recency', timeOf(left) ?? 'unknown', timeOf(right) ?? 'unknown', newer, 'most recent explicit user directive wins within the same authority tier; history is retained')],
        reason: 'the more recent explicit user directive wins; the earlier directive stays in history', residualRisk: 'none', blocksHighImpact: false,
      });
    }
  }
  return makeResolution({
    rule: 'normative_same_authority_unresolved', outcome: 'disputed', left, right,
    criteria, reason: 'same-authority normative conflict with no deterministic resolution; both retained as disputed and blocked from high-impact use',
    residualRisk: 'unresolved_conflict_high_impact_blocked', blocksHighImpact: true,
  });
}

function adjudicateFactual(left: ConflictClaimInput, right: ConflictClaimInput) {
  const lt = factualTier(left);
  const rt = factualTier(right);
  const criteria: ConflictCriterion[] = [
    criterion('evidence_class', lt.label, rt.label, lt.tier > rt.tier ? 'left' : rt.tier > lt.tier ? 'right' : 'equal', 'per-type factual evidence table (coverage/recency/independence); a test proves only the claim it covers'),
  ];
  if (lt.tier !== rt.tier) {
    const leftWins = lt.tier > rt.tier;
    return makeResolution({
      rule: 'factual_evidence_tier_table', outcome: 'winner', left, right,
      winnerRef: leftWins ? left.ref : right.ref, loserRef: leftWins ? right.ref : left.ref,
      criteria, reason: 'higher factual evidence class wins (primary evidence covering the claim > independent originals > single original > user world statement > model inference)',
      residualRisk: 'none', blocksHighImpact: false,
    });
  }
  // Same tier: compare coverage, recency, independence count in order (strictly better only).
  const lcov = typeof left.coverage === 'number' ? left.coverage : (lt.tier >= 3 ? 1 : null);
  const rcov = typeof right.coverage === 'number' ? right.coverage : (rt.tier >= 3 ? 1 : null);
  let decisive: 'left' | 'right' | null = null;
  if (lcov !== null && rcov !== null && lcov !== rcov) decisive = lcov > rcov ? 'left' : 'right';
  criteria.push(criterion('coverage', lcov === null ? 'unknown' : String(lcov), rcov === null ? 'unknown' : String(rcov), decisive ?? (lcov === rcov ? 'equal' : 'incomparable'), 'claim coverage only; unknown is never implicit coverage'));
  if (decisive === null) {
    const order = later(left.occurredAt ?? left.assertedAt ?? null, right.occurredAt ?? right.assertedAt ?? null);
    if (order === 'a' || order === 'b') decisive = order === 'a' ? 'left' : 'right';
    criteria.push(criterion('recency', left.occurredAt ?? left.assertedAt ?? 'unknown', right.occurredAt ?? right.assertedAt ?? 'unknown', decisive ?? (order === 'same' ? 'equal' : 'incomparable'), 'more current evidence wins among the same evidence class'));
  }
  if (decisive === null && lt.tier >= 3) {
    const lcount = evidenceKeys(left).length;
    const rcount = evidenceKeys(right).length;
    if (lcount !== rcount) decisive = lcount > rcount ? 'left' : 'right';
    criteria.push(criterion('independence', String(lcount), String(rcount), decisive ?? (lcount === rcount ? 'equal' : 'incomparable'), 'more independent original sources win among the same evidence class'));
  }
  if (decisive !== null) {
    return makeResolution({
      rule: 'factual_same_tier_coverage_recency_independence', outcome: 'winner', left, right,
      winnerRef: decisive === 'left' ? left.ref : right.ref, loserRef: decisive === 'left' ? right.ref : left.ref,
      criteria, reason: 'same factual evidence class resolved by strictly better coverage, then recency, then independence',
      residualRisk: 'none', blocksHighImpact: false,
    });
  }
  return makeResolution({
    rule: 'factual_unresolved_disputed_provisional_coexist', outcome: 'disputed', left, right,
    criteria, reason: 'factual conflict cannot be resolved: both remain disputed/provisional, are not a certain premise and cannot drive high-impact actions; schedule verification/experiment',
    residualRisk: 'unresolved_factual_conflict_requires_experiment', blocksHighImpact: true,
  });
}

function untrustedProcedural(claim: ConflictClaimInput): boolean {
  const authority = claim.authorityClass === undefined ? '' : norm(String(claim.authorityClass));
  return claim.trusted === false || authority === 'untrusted_observation' || authority === 'prediction' || authority === 'model_inference';
}

function isMoreSpecific(left: readonly string[], right: readonly string[]): 'left' | 'right' | 'equal' | 'incomparable' {
  const l = new Set(left.map(norm).filter((entry) => entry.length > 0));
  const r = new Set(right.map(norm).filter((entry) => entry.length > 0));
  let lOnly = false;
  let rOnly = false;
  for (const entry of l) if (!r.has(entry)) lOnly = true;
  for (const entry of r) if (!l.has(entry)) rOnly = true;
  if (lOnly && !rOnly) return 'left';
  if (rOnly && !lOnly) return 'right';
  if (l.size === r.size) return 'equal';
  return 'incomparable';
}

function adjudicateProcedural(left: ConflictClaimInput, right: ConflictClaimInput) {
  const lUntrusted = untrustedProcedural(left);
  const rUntrusted = untrustedProcedural(right);
  const criteria: ConflictCriterion[] = [
    criterion('trusted', String(!lUntrusted), String(!rUntrusted), lUntrusted === rUntrusted ? 'equal' : lUntrusted ? 'right' : 'left', 'untrusted observations never enter procedural adjudication'),
  ];
  if (lUntrusted !== rUntrusted) {
    const winner = lUntrusted ? right : left;
    const loser = lUntrusted ? left : right;
    return makeResolution({
      rule: 'procedural_untrusted_observation_excluded', outcome: 'winner', left, right,
      winnerRef: winner.ref, loserRef: loser.ref, criteria,
      reason: 'an untrusted observation cannot enter as a procedural rule; the trusted rule wins', residualRisk: 'none', blocksHighImpact: false,
    });
  }
  if (lUntrusted && rUntrusted) {
    return makeResolution({
      rule: 'procedural_no_trusted_rule', outcome: 'disputed', left, right, criteria,
      reason: 'neither side is a trusted rule; both are excluded from procedural adjudication and marked conflicted',
      residualRisk: 'procedural_rules_coexist_model_invocation_blocked', blocksHighImpact: true, modelInvocableBlocked: true,
    });
  }
  const lConditions = left.conditions ?? [];
  const rConditions = right.conditions ?? [];
  const lVerified = left.verified === true && lConditions.length > 0;
  const rVerified = right.verified === true && rConditions.length > 0;
  criteria.push(criterion('verified_with_applicable_conditions', String(lVerified), String(rVerified), lVerified === rVerified ? 'equal' : lVerified ? 'left' : 'right', 'a rule with applicable conditions and verified execution beats a provisional rule'));
  if (lVerified !== rVerified) {
    const winner = lVerified ? left : right;
    const loser = lVerified ? right : left;
    return makeResolution({
      rule: 'procedural_verified_conditions_beat_provisional', outcome: 'winner', left, right,
      winnerRef: winner.ref, loserRef: loser.ref, criteria,
      reason: 'a verified rule with applicable conditions wins over a provisional rule', residualRisk: 'none', blocksHighImpact: false,
    });
  }
  if (lVerified && rVerified) {
    const specificity = isMoreSpecific(lConditions, rConditions);
    criteria.push(criterion('condition_specificity', lConditions.join(' & '), rConditions.join(' & '), specificity === 'equal' ? 'equal' : specificity, 'the narrower, more specific applicable condition wins'));
    if (specificity === 'left' || specificity === 'right') {
      return makeResolution({
        rule: 'procedural_more_specific_conditions_win', outcome: 'winner', left, right,
        winnerRef: specificity === 'left' ? left.ref : right.ref, loserRef: specificity === 'left' ? right.ref : left.ref,
        criteria, reason: 'both rules are verified; the more specific applicable conditions win', residualRisk: 'none', blocksHighImpact: false,
      });
    }
  }
  return makeResolution({
    rule: 'procedural_coexist_provisional_model_invocation_blocked', outcome: 'disputed', left, right, criteria,
    reason: 'procedural rules cannot be ordered deterministically; coexist as provisional/disputed, modelInvocable is blocked and a discriminating experiment is scheduled',
    residualRisk: 'procedural_rules_coexist_model_invocation_blocked', blocksHighImpact: true, modelInvocableBlocked: true,
  });
}

function adjudicateTemporal(left: ConflictClaimInput, right: ConflictClaimInput) {
  const sameSubject = (left.subject === undefined && right.subject === undefined) || (left.subject !== undefined && right.subject !== undefined && norm(left.subject) === norm(right.subject));
  const sameAttribute = (left.attribute === undefined && right.attribute === undefined) || (left.attribute !== undefined && right.attribute !== undefined && norm(left.attribute) === norm(right.attribute));
  if (!sameSubject || !sameAttribute) {
    return makeResolution({
      rule: 'temporal_requires_same_subject_attribute_scope', outcome: 'no_conflict', left, right,
      criteria: [criterion('subject_attribute', (left.subject ?? '') + '|' + (left.attribute ?? ''), (right.subject ?? '') + '|' + (right.attribute ?? ''), 'incomparable', 'only the same subject/attribute/scope can be a temporal conflict')],
      reason: 'different subject/attribute: records are independent histories, not a conflict', residualRisk: 'none', blocksHighImpact: false,
    });
  }
  // New side: explicit isNew, else later assertion.
  let newClaim: ConflictClaimInput;
  let oldClaim: ConflictClaimInput;
  if (left.isNew === true && right.isNew !== true) { newClaim = left; oldClaim = right; }
  else if (right.isNew === true && left.isNew !== true) { newClaim = right; oldClaim = left; }
  else {
    const order = later(timeOf(left), timeOf(right));
    if (order === 'a') { newClaim = left; oldClaim = right; }
    else if (order === 'b') { newClaim = right; oldClaim = left; }
    else { newClaim = right; oldClaim = left; }
  }
  const oldStart = oldClaim.validFrom ?? oldClaim.assertedAt ?? null;
  const oldEnd = oldClaim.validTo ?? null;
  const newStartRaw = newClaim.validFrom ?? newClaim.assertedAt ?? newClaim.occurredAt ?? null;
  const newEnd = newClaim.validTo ?? null;
  const criteria: ConflictCriterion[] = [
    criterion('validity_window', (oldClaim.validFrom ?? 'open') + '..' + (oldClaim.validTo ?? 'open'), (newClaim.validFrom ?? 'open') + '..' + (newClaim.validTo ?? 'open'), 'incomparable', 'validity windows use validFrom/validTo; assertedAt and systemTime are kept separately'),
    criterion('assertion_order', timeOf(oldClaim) ?? 'unknown', timeOf(newClaim) ?? 'unknown', newClaim === left ? 'left' : 'right', 'newer assertion can close an older open validity window'),
  ];
  const newStartsBeforeOldStart = newStartRaw !== null && oldStart !== null && Date.parse(newStartRaw) < Date.parse(oldStart);
  const newEndsAfterOldStart = newEnd !== null && oldStart !== null && Date.parse(newEnd) > Date.parse(oldStart);
  const retroactiveOverlap = newStartsBeforeOldStart && (newEnd === null ? (newStartRaw !== null && oldEnd !== null && Date.parse(oldEnd) > Date.parse(newStartRaw)) : newEndsAfterOldStart);
  const explicitOverlap = oldEnd !== null && newStartRaw !== null && Date.parse(newStartRaw) < Date.parse(oldEnd)
    && !(newEnd !== null && oldStart !== null && Date.parse(newEnd) <= Date.parse(oldStart));
  const overlap = retroactiveOverlap || explicitOverlap;
  const retroactive = newStartsBeforeOldStart;
  const systemTime = newClaim.systemTime ?? newClaim.assertedAt ?? null;
  if (overlap) {
    return makeResolution({
      rule: 'temporal_overlapping_windows_disputed', outcome: 'disputed', left, right, criteria,
      reason: 'validity windows overlap (including retroactive correction over an existing window): disputed, no unique current fact is chosen, both windows and assertedAt/systemTime are preserved',
      residualRisk: 'temporal_window_overlap_disputed', blocksHighImpact: true,
      ...(systemTime === null ? {} : { systemTime }), ...(newClaim.assertedAt === undefined ? {} : { assertedAt: newClaim.assertedAt }), retroactive,
    });
  }
  const disjointEarlier = newEnd !== null && oldStart !== null && Date.parse(newEnd) <= Date.parse(oldStart);
  if (disjointEarlier) {
    return makeResolution({
      rule: 'temporal_disjoint_backdated_history', outcome: 'no_conflict', left, right, criteria,
      reason: 'the new observation covers an earlier disjoint validity window; the old window stays intact as history',
      residualRisk: 'none', blocksHighImpact: false,
      ...(systemTime === null ? {} : { systemTime }), retroactive,
    });
  }
  const closeAt = newStartRaw ?? newClaim.assertedAt ?? newClaim.systemTime ?? null;
  const oldAlreadyClosed = oldEnd !== null && closeAt !== null && Date.parse(oldEnd) <= Date.parse(closeAt);
  const resolution = makeResolution({
    rule: 'temporal_new_valid_observation_closes_old_validTo', outcome: 'winner',
    left, right, winnerRef: newClaim.ref, loserRef: oldClaim.ref,
    closedValidTo: oldAlreadyClosed ? null : { ref: oldClaim.ref, from: oldClaim.validTo ?? null, to: closeAt },
    criteria, reason: 'the new valid observation closes the old validity window (validTo); the old version and window remain in history and assertedAt/systemTime are preserved',
    residualRisk: 'none', blocksHighImpact: false,
    ...(systemTime === null ? {} : { systemTime }), ...(newClaim.assertedAt === undefined ? {} : { assertedAt: newClaim.assertedAt }), retroactive,
  });
  return resolution;
}

function adjudicateValue(left: ConflictClaimInput, right: ConflictClaimInput) {
  const lPriority = typeof left.explicitPriority === 'number' && Number.isFinite(left.explicitPriority) ? left.explicitPriority : null;
  const rPriority = typeof right.explicitPriority === 'number' && Number.isFinite(right.explicitPriority) ? right.explicitPriority : null;
  const criteria: ConflictCriterion[] = [
    criterion('explicit_user_priority', lPriority === null ? 'none' : String(lPriority), rPriority === null ? 'none' : String(rPriority), lPriority === null && rPriority === null ? 'incomparable' : lPriority === rPriority ? 'equal' : lPriority !== null && (rPriority === null || lPriority > rPriority) ? 'left' : 'right', 'value tradeoffs use only explicit user priority; task success rate is never a vote'),
  ];
  if (lPriority !== null && rPriority !== null && lPriority !== rPriority) {
    const leftWins = lPriority > rPriority;
    return makeResolution({
      rule: 'value_explicit_user_priority_wins', outcome: 'winner', left, right,
      winnerRef: leftWins ? left.ref : right.ref, loserRef: leftWins ? right.ref : left.ref,
      criteria, reason: 'the explicit user priority decides the value tradeoff; no success-rate voting', residualRisk: 'none', blocksHighImpact: false,
    });
  }
  if ((lPriority === null) !== (rPriority === null)) {
    const hasPriority = lPriority !== null ? left : right;
    const other = lPriority !== null ? right : left;
    return makeResolution({
      rule: 'value_explicit_user_priority_beats_unprioritized', outcome: 'winner', left, right,
      winnerRef: hasPriority.ref, loserRef: other.ref, criteria,
      reason: 'an explicit user priority beats an alternative without explicit priority', residualRisk: 'none', blocksHighImpact: false,
    });
  }
  if (lPriority !== null && rPriority !== null && lPriority === rPriority) {
    return makeResolution({
      rule: 'value_parallel_priority_tie_retain_both', outcome: 'tie', left, right, criteria,
      reason: 'equal explicit user priorities: both alternatives are retained and marked conflicted; no recent-wins rule is applied to value tradeoffs',
      residualRisk: 'value_priority_tie_alternatives_retained', blocksHighImpact: true,
    });
  }
  return makeResolution({
    rule: 'value_no_explicit_priority_keep_alternatives', outcome: 'coexist', left, right, criteria,
    reason: 'no explicit user priority: keep both alternatives and mark the conflict; never vote by task success rate', residualRisk: 'value_no_explicit_priority_alternatives_retained', blocksHighImpact: false,
  });
}

/** Evaluate the unique per-type table. Pure and deterministic: identical input yields identical output. */
export function evaluateConflict(input: ConflictAdjudicationInput): ConflictEvaluation {
  if (input === null || typeof input !== 'object') throw new Error('conflict input must be an object');
  const claims = input.claims;
  if (!Array.isArray(claims) || claims.length !== 2) throw new Error('a conflict adjudication requires exactly two claims');
  if (claims[0].ref === claims[1].ref) throw new Error('conflict claim refs must be distinct');
  const type: ConflictType = input.type;
  if (!['normative', 'factual', 'procedural', 'temporal', 'value'].includes(type)) throw new Error('unknown conflict type');
  let decided: { readonly resolution: ConflictResolution; readonly residualRisk: string; readonly relation: ConflictRelation };
  let outcome: ConflictOutcome;
  switch (type) {
    case 'normative': decided = adjudicateNormative(claims[0], claims[1]); break;
    case 'factual': decided = adjudicateFactual(claims[0], claims[1]); break;
    case 'procedural': decided = adjudicateProcedural(claims[0], claims[1]); break;
    case 'temporal': decided = adjudicateTemporal(claims[0], claims[1]); break;
    case 'value': decided = adjudicateValue(claims[0], claims[1]); break;
  }
  outcome = decided.resolution.winnerRef !== null ? 'winner'
    : decided.resolution.rule.includes('tie') ? 'tie'
      : decided.resolution.rule.includes('no_explicit_priority') ? 'coexist'
        : decided.resolution.rule.includes('requires_same_subject') || decided.resolution.rule.includes('disjoint_backdated') ? 'no_conflict'
          : 'disputed';
  return { type, outcome, relation: decided.relation, resolution: decided.resolution, residualRisk: decided.residualRisk };
}
