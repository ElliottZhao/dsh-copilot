/** Versioned controlled predicate policies and the deterministic auto-activation gate. */
import type {
  AutoActivationDecision,
  AutoActivationReason,
  MemoryKind,
  MemorySensitivity,
  PredicatePolicy,
} from './contracts.ts';

const POLICY_VERSIONS: readonly PredicatePolicy[] = [
  {
    predicate: 'project.package_manager',
    version: '1',
    description: 'Package manager used by the project. Version 1 never auto-activated.',
    cardinality: 'functional',
    timeSemantics: 'state',
    conflictPolicy: 'authoritative-update',
    retentionPolicy: 'indefinite',
    allowInference: false,
    sensitivity: 'normal',
    applicableKinds: ['fact'],
    autoActivation: 'never',
    lowRisk: false,
  },
  {
    predicate: 'project.package_manager',
    version: '2',
    description: 'Package manager used by the project; explicit low-risk user statements may activate.',
    cardinality: 'functional',
    timeSemantics: 'state',
    conflictPolicy: 'authoritative-update',
    retentionPolicy: 'indefinite',
    allowInference: false,
    sensitivity: 'normal',
    applicableKinds: ['fact'],
    autoActivation: 'explicit-low-risk-user-direct',
    lowRisk: true,
  },
  {
    predicate: 'project.test_command',
    version: '1',
    description: 'Canonical test command for the project; explicit user instructions may activate.',
    cardinality: 'functional',
    timeSemantics: 'state',
    conflictPolicy: 'user-correction',
    retentionPolicy: 'indefinite',
    allowInference: false,
    sensitivity: 'normal',
    applicableKinds: ['constraint'],
    autoActivation: 'explicit-low-risk-user-direct',
    lowRisk: true,
  },
  {
    predicate: 'user.response_style',
    version: '1',
    description: 'User response-style preference; only an explicit user instruction may activate.',
    cardinality: 'multi',
    timeSemantics: 'state',
    conflictPolicy: 'user-correction',
    retentionPolicy: 'indefinite',
    allowInference: false,
    sensitivity: 'normal',
    applicableKinds: ['preference'],
    autoActivation: 'explicit-low-risk-user-direct',
    lowRisk: true,
  },
  {
    predicate: 'user.working_language',
    version: '1',
    description: 'Preferred working language for answers and artifacts.',
    cardinality: 'functional',
    timeSemantics: 'state',
    conflictPolicy: 'authoritative-update',
    retentionPolicy: 'indefinite',
    allowInference: false,
    sensitivity: 'normal',
    applicableKinds: ['fact', 'preference'],
    autoActivation: 'explicit-low-risk-user-direct',
    lowRisk: true,
  },
  {
    predicate: 'project.architecture_decision',
    version: '1',
    description: 'Project architecture decision; model inference may only propose candidates.',
    cardinality: 'multi',
    timeSemantics: 'interval',
    conflictPolicy: 'dispute',
    retentionPolicy: 'indefinite',
    allowInference: true,
    sensitivity: 'normal',
    applicableKinds: ['decision'],
    autoActivation: 'never',
    lowRisk: false,
  },
  {
    predicate: 'user.inferred_preference',
    version: '1',
    description: 'Model-inferred preference; remains a candidate for review and is private.',
    cardinality: 'multi',
    timeSemantics: 'state',
    conflictPolicy: 'dispute',
    retentionPolicy: 'candidate-14d',
    allowInference: true,
    sensitivity: 'private',
    applicableKinds: ['preference'],
    autoActivation: 'never',
    lowRisk: false,
  },
  {
    predicate: 'task.prediction',
    version: '1',
    description: 'Prediction about future task state; never a confirmed fact.',
    cardinality: 'multi',
    timeSemantics: 'event',
    conflictPolicy: 'dispute',
    retentionPolicy: 'candidate-14d',
    allowInference: true,
    sensitivity: 'normal',
    applicableKinds: ['fact'],
    autoActivation: 'never',
    lowRisk: false,
  },
  {
    predicate: 'user.contact_email',
    version: '1',
    description: 'User contact detail; private and never auto-activated.',
    cardinality: 'functional',
    timeSemantics: 'state',
    conflictPolicy: 'dispute',
    retentionPolicy: 'indefinite',
    allowInference: false,
    sensitivity: 'private',
    applicableKinds: ['fact'],
    autoActivation: 'never',
    lowRisk: false,
  },
];

export function listPredicatePolicies(): readonly PredicatePolicy[] {
  const latest = new Map<string, PredicatePolicy>();
  for (const policy of POLICY_VERSIONS) latest.set(policy.predicate, policy);
  return [...latest.values()].sort((left, right) => left.predicate.localeCompare(right.predicate));
}

export function listPredicatePolicyVersions(predicate: string): readonly PredicatePolicy[] {
  return POLICY_VERSIONS.filter((policy) => policy.predicate === predicate);
}

export function getPredicatePolicy(predicate: string, version?: string): PredicatePolicy | undefined {
  const versions = listPredicatePolicyVersions(predicate);
  if (versions.length === 0) return undefined;
  if (version === undefined) return versions[versions.length - 1];
  return versions.find((policy) => policy.version === version);
}

const SPECULATION_PATTERNS: readonly RegExp[] = [
  /(?:可能|也许|大概|或许|猜测|推测|预测|估计|应该会|将来会|未来会|可能会|我认为|我觉得|我感觉)/u,
  /\b(?:maybe|probably|might|possibly|perhaps|predict|prediction|guess|suspect|likely)\b/iu,
  /\bi (?:think|feel|guess|suspect)\b/iu,
];
export const QUESTION_START = /^(?:什么|为什么|怎么|如何|是否|能否|可以吗|谁|哪|几|多少|what|why|how|when|where|who|which|is|are|do|does|can|could|should)\b/iu;

/** Deterministic low-risk content check: questions and speculative/predictive language cannot auto-activate. */
export function looksSpeculativeOrQuestion(content: string): boolean {
  const trimmed = content.trim();
  if (/[?？]\s*$/u.test(trimmed)) return true;
  if (QUESTION_START.test(trimmed)) return true;
  return SPECULATION_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Deterministically map only explicit, low-risk user instructions to a controlled predicate.
 * Everything else remains an uncontrolled candidate; the model/LLM never chooses its own predicate.
 */
export function controlledLowRiskPredicateForUserStatement(kind: MemoryKind, content: string): string | undefined {
  const text = content.trim();
  if (text.length === 0) return undefined;
  if (kind === 'constraint'
    && /(?:(?:运行|执行|跑).{0,16}(?:测试|test)|(?:node|pnpm|npm)\s+test\b|test\.mjs|(?:run|execute).{0,16}tests?)/iu.test(text)) {
    return 'project.test_command';
  }
  if (kind === 'fact'
    && /(?:包管理器|package manager|(?:项目|仓库).{0,12}(?:使用|用)\s*(?:pnpm|npm|yarn)\b|\b(?:uses?|with)\s+(?:pnpm|npm|yarn)\b)/iu.test(text)) {
    return 'project.package_manager';
  }
  if ((kind === 'preference' || kind === 'fact')
    && /(?:(?:用|使用|以)?中文(?:回答|回复)?|回答.{0,8}中文|回复.{0,8}中文|\b(?:reply|answer|respond).{0,16}(?:in\s+)?(?:chinese|english)\b|(?:工作|回答)语言|working language)/iu.test(text)) {
    return 'user.working_language';
  }
  if (kind === 'preference'
    && /(?:先给结论|结论先行|回答简洁|回复简洁|简洁(?:回答|回复)|分点(?:回答|回复)|格式(?:清晰|简洁)|回复风格|回答风格|response style|lead with|concise (?:answer|reply)|bullet points?)/iu.test(text)) {
    return 'user.response_style';
  }
  return undefined;
}

export interface AutoActivationFacts {
  readonly predicate?: string | undefined;
  readonly policyVersion?: string | undefined;
  readonly kind: MemoryKind;
  readonly content: string;
  readonly origin: string;
  readonly sourceTrust: string;
  readonly sensitivity: MemorySensitivity;
  readonly evidenceCount: number;
  readonly evidenceTrusts?: readonly string[] | undefined;
}

function blocked(
  reasons: readonly AutoActivationReason[],
  policy: PredicatePolicy | undefined,
): AutoActivationDecision {
  return {
    requested: true,
    outcome: 'blocked',
    activated: false,
    code: 'MEMORY_AUTO_ACTIVATION_BLOCKED',
    reason: reasons.map((entry) => entry.code).join(', '),
    reasons,
    predicate: policy?.predicate,
    policyVersion: policy?.version,
  };
}

export function evaluateAutoActivation(facts: AutoActivationFacts): AutoActivationDecision {
  const reasons: AutoActivationReason[] = [];
  const add = (code: string, message: string): void => {
    if (!reasons.some((entry) => entry.code === code)) reasons.push({ code, message });
  };
  const predicate = typeof facts.predicate === 'string' ? facts.predicate.trim() : '';
  if (predicate.length === 0) {
    add('predicate_required', 'auto-activation requires a controlled predicate');
    return blocked(reasons, undefined);
  }
  const versions = listPredicatePolicyVersions(predicate);
  if (versions.length === 0) {
    add('unknown_predicate', 'the predicate has no controlled policy');
    return blocked(reasons, undefined);
  }
  let policy: PredicatePolicy | undefined;
  if (facts.policyVersion !== undefined) {
    policy = versions.find((entry) => entry.version === facts.policyVersion);
    if (policy === undefined) add('policy_version_unknown', 'the requested policy version does not exist');
  } else {
    policy = versions[versions.length - 1];
  }
  if (policy === undefined) return blocked(reasons, undefined);
  if (!policy.applicableKinds.includes(facts.kind)) {
    add('kind_not_allowed', 'the commitment kind is not allowed by this predicate policy');
  }
  if (policy.autoActivation !== 'explicit-low-risk-user-direct' || !policy.lowRisk) {
    add('policy_disallows_auto_activation', 'this predicate policy requires explicit review');
  }
  if (facts.origin !== 'user_direct') {
    add('model_inference', 'only direct user statements or instructions can auto-activate');
    if (!policy.allowInference) {
      add('inference_not_allowed', 'model inference is not allowed for this predicate; explicit user review is required');
    }
  }
  if (facts.sourceTrust !== 'user_direct') {
    add('low_trust_source', 'the proposal source is not a direct user statement');
  }
  if (facts.evidenceCount < 1) {
    add('missing_evidence', 'auto-activation requires at least one linked evidence record');
  } else if (facts.evidenceTrusts !== undefined
    && facts.evidenceTrusts.length > 0
    && !facts.evidenceTrusts.includes('user_direct')) {
    add('low_trust_evidence', 'the linked evidence is not from a trusted direct user source');
  }
  if (facts.sensitivity !== 'normal' || policy.sensitivity !== 'normal') {
    add('sensitive_content', 'sensitive conclusions stay candidates for review');
  }
  if (looksSpeculativeOrQuestion(facts.content)) {
    add('speculative_content', 'questions, predictions and speculative statements stay candidates');
  }
  if (reasons.length > 0) return blocked(reasons, policy);
  return {
    requested: true,
    outcome: 'activated',
    activated: true,
    reason: `auto_activated_low_risk_user_direct:${policy.predicate}@${policy.version}`,
    reasons: [],
    predicate: policy.predicate,
    policyVersion: policy.version,
  };
}

export const GOVERNANCE_POLICY_ID = 'memory.governance';
export const GOVERNANCE_POLICY_VERSION = 'memory-governance/v2';
export const UNCONTROLLED_POLICY_ID = 'memory.uncontrolled';
