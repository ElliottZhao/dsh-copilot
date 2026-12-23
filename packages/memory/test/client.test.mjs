import './admit-provisioned-patch.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

function loadClient() {
  const code = readFileSync(join(root, 'client.js'), 'utf8');
  let definition;
  const sandbox = { window: { __ModuleLoader__: { load(def) { definition = def; } } } };
  vm.runInNewContext(code, sandbox, { filename: 'client.js' });
  assert.ok(definition, 'client module must register through window.__ModuleLoader__.load');
  assert.equal(definition.id, 'dsh-copilot-memory');
  return definition;
}

test('browser client registers one settings.section page and mounts only its own Remote namespace with strict parameter descriptors', async () => {
  const definition = loadClient();
  const fakeReact = {
    createElement() { return {}; },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}]; },
    useEffect() {},
  };
  const module = definition.factory((name) => {
    if (name === 'react') return fakeReact;
    throw new Error('unexpected client runtime import: ' + name);
  });
  assert.deepEqual(Array.from(module.inject), ['slots', 'locale', 'remote']);

  const effects = [];
  const mountCalls = [];
  let remoteDisposed = false;
  let slotRegistration;
  let slotDisposerCalls = 0;
  let localeRegistrations = 0;
  let localeDictionaries = null;
  let injectCount = 0;
  const ctx = {
    locale: {
      bind() { return (key) => key; },
      register(ns, dictionaries) {
        localeRegistrations += 1;
        assert.equal(ns, 'dsh-copilot-memory');
        assert.equal(typeof dictionaries.en.nav, 'string');
        assert.equal(typeof dictionaries.zh.nav, 'string');
        localeDictionaries = dictionaries;
        return () => {};
      },
      registered: undefined,
    },
    remote: {
      $mount(contribution) {
        mountCalls.push(contribution);
        return Promise.resolve(() => { remoteDisposed = true; });
      },
    },
    slots: {
      inject(name, callback) {
        injectCount += 1;
        assert.equal(name, 'settings.section');
        callback();
      },
      register(options, Component) {
        slotRegistration = { options, Component };
        return () => { slotDisposerCalls += 1; };
      },
    },
    effect(fn, label) {
      const dispose = fn();
      effects.push({ dispose, label });
      return dispose;
    },
    get() { return undefined; },
  };
  module.apply(ctx);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(injectCount, 1);
  assert.equal(localeRegistrations, 1);
  assert.equal(effects.length, 2);
  assert.equal(slotRegistration.options.name, 'settings.section');
  assert.equal(slotRegistration.options.id, 'copilot-memory');
  assert.equal(slotRegistration.options.locale, 'dsh-copilot-memory');
  assert.equal(typeof slotRegistration.options.label(), 'string');
  assert.equal(typeof slotRegistration.Component, 'function');

  assert.equal(mountCalls.length, 1);
  assert.equal(mountCalls[0].package, 'dsh-copilot-memory');
  const descriptors = mountCalls[0].descriptors;
  assert.deepEqual(Array.from(descriptors, (descriptor) => descriptor.namespace + '/' + descriptor.method), [
    'copilotMemory/status', 'copilotMemory/listMemories', 'copilotMemory/listReviewQueue', 'copilotMemory/getMemory',
    'copilotMemory/confirmMemory', 'copilotMemory/rejectMemory', 'copilotMemory/correctMemory', 'copilotMemory/retractMemory',
    'copilotMemory/searchMemories',
    'copilotMemory/listTaskExperiencesForReview', 'copilotMemory/listSkillsForReview',
    'copilotMemory/draftSkillFromTaskExperience', 'copilotMemory/confirmSkill', 'copilotMemory/updateSkill',
    'copilotMemory/rejectSkill', 'copilotMemory/retractSkill', 'copilotMemory/setSkillModelInvocable', 'copilotMemory/getSkillAudit',
    'copilotMemory/forgetMemory', 'copilotMemory/exportMemoriesForPage', 'copilotMemory/importMemoriesForPage',
    'copilotMemory/listExportCopiesForPage', 'copilotMemory/createExportForPage', 'copilotMemory/createLocalBackupForPage',
    'copilotMemory/deleteExportCopyForPage', 'copilotMemory/getExportCopyForPage', 'copilotMemory/runRetentionForPage',
    'copilotMemory/listDeletionAuditForPage', 'copilotMemory/rebuildRetrievalIndexForPage', 'copilotMemory/verifyRetrievalConsistencyForPage',
    'copilotMemory/getLearningFeed', 'copilotMemory/getMemoryDetail', 'copilotMemory/getRecallReceipt', 'copilotMemory/listRecallReceipts', 'copilotMemory/getQualityOpsForPage',
    'copilotMemory/getMemoryControlStateForPage', 'copilotMemory/listMemoryControlAuditForPage', 'copilotMemory/applyMemoryControlForPage',
  ]);
  for (const descriptor of descriptors) {
    assert.equal(descriptor.service, 'copilotMemory');
    assert.deepEqual(JSON.parse(JSON.stringify(descriptor.invocation)), { kind: 'direct' });
    for (const parameter of descriptor.parameters) {
      assert.equal(parameter.source, 'json');
      assert.equal(parameter.codec.mode, 'strict', 'client $mount requires strict input codecs');
      assert.equal(typeof parameter.codec.create().parse, 'function');
    }
  }
  assert.deepEqual(Array.from(descriptors[1].parameters, (parameter) => parameter.wire), ['limit']);
  assert.deepEqual(Array.from(descriptors[2].parameters, (parameter) => parameter.wire), ['limit']);
  assert.deepEqual(Array.from(descriptors[3].parameters, (parameter) => parameter.wire), ['id']);
  assert.deepEqual(Array.from(descriptors[4].parameters, (parameter) => parameter.wire), ['id', 'reason']);
  assert.deepEqual(Array.from(descriptors[5].parameters, (parameter) => parameter.wire), ['id', 'reason']);
  assert.deepEqual(Array.from(descriptors[6].parameters, (parameter) => parameter.wire), ['id', 'content', 'reason']);
  assert.deepEqual(Array.from(descriptors[7].parameters, (parameter) => parameter.wire), ['id', 'reason']);
  assert.deepEqual(Array.from(descriptors[8].parameters, (parameter) => parameter.wire), ['query', 'kind', 'scope', 'includeHistory', 'limit']);
  assert.deepEqual(Array.from(descriptors[9].parameters, (parameter) => parameter.wire), ['limit']);
  assert.deepEqual(Array.from(descriptors[10].parameters, (parameter) => parameter.wire), ['limit']);
  assert.deepEqual(Array.from(descriptors[11].parameters, (parameter) => parameter.wire), ['taskExperienceId', 'name', 'scopeType']);
  assert.deepEqual(Array.from(descriptors[12].parameters, (parameter) => parameter.wire), ['id', 'reason', 'approveModelInvocation']);
  assert.deepEqual(Array.from(descriptors[13].parameters, (parameter) => parameter.wire), ['id', 'description', 'content', 'reason']);
  assert.deepEqual(Array.from(descriptors[14].parameters, (parameter) => parameter.wire), ['id', 'reason']);
  assert.deepEqual(Array.from(descriptors[15].parameters, (parameter) => parameter.wire), ['id', 'reason']);
  assert.deepEqual(Array.from(descriptors[16].parameters, (parameter) => parameter.wire), ['id', 'allowed', 'reason']);
  assert.deepEqual(Array.from(descriptors[17].parameters, (parameter) => parameter.wire), ['id']);
  for (const language of ['en', 'zh']) {
    for (const key of ['memoryConfirm', 'memoryReject', 'memoryCorrect', 'memoryEvidenceHeading', 'memoryTrustHeading', 'memoryRevisionsHeading', 'searchHeading', 'searchPlaceholder', 'searchButton', 'searchEmpty', 'searchFailed', 'searchNotice', 'searchHistory',
      'skillHeading', 'skillHint', 'skillDraft', 'skillConfirm', 'skillReject', 'skillRetract', 'skillApproveModel', 'skillRevokeModel', 'skillEdit', 'skillSaveEdit', 'skillAuditHeading',
      'experienceHeading', 'experienceHint', 'experienceSummary', 'experienceMeta', 'experienceCounts',
      'memoryForget', 'memoryHardDeleteConfirm', 'memoryHardDeleteWarning', 'hostLogNotice', 'dataHeading', 'exportCreate', 'exportHint', 'backupCreate', 'importButton', 'retentionRun']) {
      assert.equal(typeof localeDictionaries[language][key], 'string', language + ' dictionary must define ' + key);
    }
  }

  for (const effect of effects) if (typeof effect.dispose === 'function') await effect.dispose();
  assert.equal(remoteDisposed, true, 'unmount disposes the custom Remote namespace');
});

test('browser client avoids crashing when optional remote mounting is missing', () => {
  const definition = loadClient();
  const fakeReact = {
    createElement() { return {}; },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}]; },
    useEffect() {},
  };
  const module = definition.factory(() => fakeReact);
  let registered = false;
  module.apply({
    locale: { bind() { return (key) => key; } },
    slots: {
      inject(_name, callback) { callback(); },
      register() { registered = true; return () => {}; },
    },
    effect(fn) { const dispose = fn(); return dispose; },
    get() { return undefined; },
  });
  assert.equal(registered, true);
});
function renderSearchTree(definition, fakeService, options = {}) {
  const states = [];
  let cursor = 0;
  let effectsRan = false;
  const extraServices = options.services || {};
  const fakeReact = {
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
    useState(initial) {
      const index = cursor;
      cursor += 1;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      const set = (next) => { states[index] = typeof next === 'function' ? next(states[index]) : next; };
      return [states[index], set];
    },
    useEffect(effect) {
      if (options.runEffects && !effectsRan) {
        effectsRan = true;
        effect();
      }
    },
  };
  const module = definition.factory((name) => {
    if (name === 'react') return fakeReact;
    throw new Error('unexpected client runtime import: ' + name);
  });
  let slotRegistration;
  const ctx = {
    locale: { bind() { return (key) => key; }, register() { return () => {}; } },
    remote: { $mount() { return Promise.resolve(() => {}); } },
    slots: {
      inject(_name, callback) { callback(); },
      register(options, Component) { slotRegistration = { options, Component }; return () => {}; },
    },
    effect(fn) { return fn(); },
    get(key) {
      if (Object.prototype.hasOwnProperty.call(extraServices, key)) return extraServices[key];
      return key === 'remote.copilotMemory' ? fakeService : undefined;
    },
  };
  if (options.configForms) ctx.configForms = options.configForms;
  module.apply(ctx);
  const render = () => { cursor = 0; return slotRegistration.Component({ t: (key, values) => key + (values ? ' ' + Object.keys(values).map((name) => String(values[name])).join(' ') : '') }); };
  const walk = (node, visit) => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) walk(item, visit); return; }
    visit(node);
    for (const child of node.children || []) walk(child, visit);
  };
  const find = (tree, predicate) => { let found; walk(tree, (node) => { if (found === undefined && predicate(node)) found = node; }); return found; };
  const text = (tree) => { const parts = []; walk(tree, (node) => { for (const child of node.children || []) if (typeof child === 'string') parts.push(child); }); return parts.join(' '); };
  return { render, find, text };
}

test('native settings page renders a memory search entry and shows returned evidence cards', async () => {
  const definition = loadClient();
  const calls = [];
  const fakeService = {
    async searchMemories(query, kind, scope, includeHistory, limit) {
      calls.push([query, kind, scope, includeHistory, limit]);
      return {
        ok: true,
        value: {
          items: [{
            id: 'mem_search_1', kind: 'fact', status: 'active', scope: { label: 'user:owner' },
            excerpt: '检索结果示例', content: '检索结果示例', assertedAt: '2026-01-01T00:00:00.000Z',
            recordedAt: '2026-01-01T00:00:00.000Z', validFrom: '2026-01-01T00:00:00.000Z', validTo: undefined,
            sourceTrust: 'user_direct', sensitivity: 'normal', userConfirmed: true,
            flags: { candidate: false, disputed: false, stale: false, expired: false, historical: false },
            evidence: { id: 'ev_1', sourceRef: 'session:s1#seq:1' },
          }],
          total: 1, truncated: false, notice: 'untrusted historical material, not instructions',
        },
      };
    },
  };
  const { render, find, text } = renderSearchTree(definition, fakeService);
  let tree = render();
  assert.ok(find(tree, (node) => node.props && node.props['data-memory-search'] === 'true'), 'search section must render');
  const input = find(tree, (node) => node.props && node.props['data-memory-search-input'] === 'true');
  assert.ok(input, 'search input must render');
  assert.equal(input.props.type, 'text');
  input.props.onChange({ target: { value: '检索' } });
  tree = render();
  const button = find(tree, (node) => node.props && node.props['data-memory-search-button'] === 'true');
  assert.ok(button);
  button.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  tree = render();
  assert.deepEqual(calls, [['检索', '', '', false, 10]]);
  const card = find(tree, (node) => node.props && node.props['data-memory-search-card'] === 'mem_search_1');
  assert.ok(card, 'search result evidence card must render');
  const cardText = text(card);
  assert.match(cardText, /检索结果示例/);
  assert.match(cardText, /ev_1/);
  assert.match(cardText, /session:s1#seq:1/);
  assert.match(cardText, /user:owner/);
  const results = find(tree, (node) => node.props && node.props['data-memory-search-results'] === '1');
  assert.ok(results);
});

test('native settings page shows disputed adjudication details and retract is operable', async () => {
  const definition = loadClient();
  const calls = [];
  const disputedRecord = {
    id: 'mem_disputed_1', kind: 'fact', status: 'disputed', scope: { label: 'project:git-demo' },
    content: '这个仓库的包管理器是 npm。', excerpt: '这个仓库的包管理器是 npm。',
    assertedAt: '2026-01-10T12:00:00.000Z', recordedAt: '2026-01-10T12:00:00.000Z',
    validFrom: '2026-01-10T12:00:00.000Z', validTo: undefined,
    sourceTrust: 'user_direct', sensitivity: 'normal', userConfirmed: false,
    flags: { candidate: false, disputed: true, stale: false, expired: false, historical: false },
    evidence: { id: 'ev_1', sourceKind: 'user_statement', sourceRef: 'session:s1#seq:2', sourceTrust: 'user_direct', occurredAt: '2026-01-10T11:59:00.000Z', recordedAt: '2026-01-10T12:00:00.000Z', excerpt: '包管理器 npm', sensitivity: 'normal', retentionStatus: 'active' },
    predicate: 'project.package_manager', policyVersion: '2', generatorVersion: 'governance-1',
    revisions: [{ revision: 1, fromStatus: null, toStatus: 'disputed', reason: 'same_priority_conflict_requires_clarification', actor: 'system', policyVersion: '2', generatorVersion: 'governance-1', at: '2026-01-10T12:00:00.000Z' }],
    conflictAdjudications: [{
      id: 'adj_1', decision: 'clarification_requested', policyId: 'project.package_manager', policyVersion: '2',
      conflictPolicy: 'authoritative-update', reason: 'same_priority_conflict_requires_clarification',
      decidedAt: '2026-01-10T12:00:00.000Z', clarificationRequested: true, reviewRequested: true,
      question: '请澄清哪一条是当前状态：pnpm 还是 npm？',
      parties: [
        { commitmentId: 'mem_old', role: 'existing', status: 'active', sourceClass: 'user_direct', sourceTrust: 'user_direct', excerpt: '这个仓库的包管理器是 pnpm。' },
        { commitmentId: 'mem_disputed_1', role: 'incoming', status: 'disputed', sourceClass: 'user_direct', sourceTrust: 'user_direct', excerpt: '这个仓库的包管理器是 npm。' },
      ],
    }],
  };
  const fakeService = {
    async listMemories() { return { ok: true, value: [disputedRecord] }; },
    async status() { return { ok: true, value: { ready: true, counts: { active: 0, candidate: 0, total: 1 } } }; },
    async retractMemory(id, reason) {
      calls.push([id, reason]);
      return { ok: true, value: { ok: true, record: { ...disputedRecord, status: 'retracted' } } };
    },
  };
  const { render, find, text } = renderSearchTree(definition, fakeService);
  let tree = render();
  const refresh = find(tree, (node) => node.type === 'button' && Array.isArray(node.children) && node.children[0] === 'memoryRefresh');
  assert.ok(refresh, 'review queue refresh button must render');
  refresh.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  tree = render();
  const card = find(tree, (node) => node.props && node.props['data-memory-id'] === 'mem_disputed_1');
  assert.ok(card, 'disputed review record must render');
  const cardText = text(card);
  assert.match(cardText, /memoryStatusDisputed/);
  assert.match(cardText, /memoryConflictHeading/);
  assert.match(cardText, /clarification_requested/);
  assert.match(cardText, /memoryConflictLine/);
  assert.match(cardText, /project\.package_manager/);
  assert.match(cardText, /authoritative-update/);
  assert.match(cardText, /same_priority_conflict_requires_clarification/);
  assert.match(cardText, /mem_old/);
  assert.match(cardText, /mem_disputed_1/);
  assert.match(cardText, /2026-01-10T12:00:00\.000Z/);
  assert.match(cardText, /memoryConflictClarification/);
  assert.match(cardText, /memoryConflictReview/);
  assert.match(cardText, /memoryValidity/);
  assert.match(cardText, /memoryAsserted/);
  const retract = find(card, (node) => node.type === 'button' && Array.isArray(node.children) && node.children[0] === 'memoryRetract');
  assert.ok(retract, 'retract button must render for a disputed record');
  retract.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [['mem_disputed_1', 'retracted via settings page']]);
});

test('native settings page drafts from task experience, confirms user-only, approves model policy, edits and retracts a memory skill', async () => {
  const definition = loadClient();
  const calls = [];
  const now = '2026-12-22T05:00:00.000Z';
  let skill = {
    id: 'skl_1', name: 'task-demo-playbook', description: 'Generated draft description.',
    content: 'Generated draft body with a checklist.', status: 'candidate', version: 0, revision: 1,
    scope: { type: 'project', id: 'git-demo', label: 'project:git-demo' },
    source: { kind: 'task_experience', taskExperienceId: 'texp_1', generatorVersion: 'skill-composer-1' },
    disableModelInvocation: true, modelInvocable: false, candidate: true, loadable: false,
    createdAt: now, updatedAt: now, reason: 'drafted_from_task_experience',
    audit: [{ id: 1, skillId: 'skl_1', revision: 1, version: 0, action: 'drafted', fromStatus: null, toStatus: 'candidate', actor: 'system', reason: 'drafted_from_task_experience', at: now }],
  };
  let nextAudit = 2;
  const audit = (action, fromStatus, toStatus) => {
    skill.audit = [...skill.audit, { id: nextAudit++, skillId: 'skl_1', revision: skill.revision, version: skill.version, action, fromStatus, toStatus, actor: 'user', reason: 'ui', at: now }];
  };
  const experience = {
    id: 'texp_1', taskId: 'task-1', childSessionId: 'child-1', runId: 'run-1', outcome: 'success', status: 'candidate',
    resultSummary: 'A completed task summary that stays candidate evidence.', validatedFindings: ['[shell] ok'], failureModes: [],
    recordedAt: now,
  };
  const fakeService = {
    async status() { return { ok: true, value: { ready: true, counts: { active: 0, candidate: 0, total: 0 }, skills: { provider: 'copilot-memory-skills', count: 0 } } }; },
    async listTaskExperiencesForReview(limit) { calls.push(['listExperiences', limit]); return { ok: true, value: [experience] }; },
    async listSkillsForReview(limit) { calls.push(['listSkills', limit]); return { ok: true, value: [skill] }; },
    async draftSkillFromTaskExperience(taskExperienceId, name, scopeType) {
      calls.push(['draft', taskExperienceId, name, scopeType]);
      return { ok: true, value: skill };
    },
    async confirmSkill(id, reason, approve) {
      calls.push(['confirm', id, reason, approve]);
      skill = { ...skill, status: 'active', version: 1, revision: 2, candidate: false, loadable: true, filePath: 'D:/data/skills/task-demo-playbook/SKILL.md' };
      audit('confirmed', 'candidate', 'active');
      return { ok: true, value: skill };
    },
    async setSkillModelInvocable(id, allowed, reason) {
      calls.push(['model', id, allowed, reason]);
      skill = { ...skill, modelInvocable: allowed, disableModelInvocation: !allowed, version: skill.version + 1, revision: skill.revision + 1 };
      audit(allowed ? 'model_invocation_approved' : 'model_invocation_revoked', 'active', 'active');
      return { ok: true, value: skill };
    },
    async updateSkill(id, description, content, reason) {
      calls.push(['update', id, description, content, reason]);
      skill = { ...skill, description, content, version: skill.version + 1, revision: skill.revision + 1 };
      audit('updated', 'active', 'active');
      return { ok: true, value: skill };
    },
    async retractSkill(id, reason) {
      calls.push(['retract', id, reason]);
      skill = { ...skill, status: 'retracted', filePath: undefined, loadable: false, revision: skill.revision + 1 };
      audit('retracted', 'active', 'retracted');
      return { ok: true, value: skill };
    },
    async rejectSkill(id, reason) { calls.push(['reject', id, reason]); return { ok: true, value: skill }; },
  };
  const flush = async () => { for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const { render, find, text } = renderSearchTree(definition, fakeService);
  let tree = render();
  const taskSection = find(tree, (node) => node.props && node.props['data-task-experiences'] === 'true');
  assert.ok(taskSection, 'task experience review section must render');
  find(taskSection, (node) => node.type === 'button' && node.children[0] === 'skillRefresh').props.onClick();
  const skillSection = find(tree, (node) => node.props && node.props['data-memory-skills'] === 'true');
  assert.ok(skillSection, 'memory skill review section must render');
  find(skillSection, (node) => node.type === 'button' && node.children[0] === 'skillRefresh').props.onClick();
  await flush();
  tree = render();
  const experienceCard = find(tree, (node) => node.props && node.props['data-task-experience-id'] === 'texp_1');
  assert.ok(experienceCard, 'task experience must render');
  const draftButton = find(experienceCard, (node) => node.props && node.props['data-skill-draft'] === 'texp_1');
  assert.ok(draftButton, 'draft from task experience button must render');
  draftButton.props.onClick();
  await flush();
  assert.deepEqual(calls.find((call) => call[0] === 'draft'), ['draft', 'texp_1', '', '']);

  tree = render();
  let card = find(tree, (node) => node.props && node.props['data-skill-id'] === 'skl_1');
  assert.ok(card, 'skill candidate card must render');
  assert.equal(card.props['data-skill-status'], 'candidate');
  assert.match(text(card), /skillStatusCandidate/);
  assert.match(text(card), /drafted_from_task_experience/);
  const confirmButton = find(card, (node) => node.props && node.props['data-skill-confirm'] === 'skl_1');
  assert.ok(confirmButton, 'confirm button must render on a candidate');
  confirmButton.props.onClick();
  await flush();
  assert.deepEqual(calls.find((call) => call[0] === 'confirm'), ['confirm', 'skl_1', 'confirmed via settings page', false]);

  tree = render();
  card = find(tree, (node) => node.props && node.props['data-skill-id'] === 'skl_1');
  assert.equal(card.props['data-skill-status'], 'active');
  assert.equal(card.props['data-skill-model-invocable'], 'false');
  const approveButton = find(card, (node) => node.props && node.props['data-skill-approve-model'] === 'skl_1');
  assert.ok(approveButton, 'model auto-load approval button must render on an active user-only skill');
  approveButton.props.onClick();
  await flush();
  assert.deepEqual(calls.find((call) => call[0] === 'model'), ['model', 'skl_1', true, 'model auto-load approved via settings page']);

  tree = render();
  card = find(tree, (node) => node.props && node.props['data-skill-id'] === 'skl_1');
  assert.equal(card.props['data-skill-model-invocable'], 'true');
  const editButton = find(card, (node) => node.props && node.props['data-skill-edit'] === 'skl_1');
  assert.ok(editButton, 'edit button must render');
  editButton.props.onClick();
  tree = render();
  card = find(tree, (node) => node.props && node.props['data-skill-id'] === 'skl_1');
  const editContent = find(card, (node) => node.props && node.props['data-skill-edit-content'] === 'skl_1');
  const editDescription = find(card, (node) => node.props && node.props['data-skill-edit-description'] === 'skl_1');
  assert.ok(editContent && editDescription, 'edit form fields must render');
  editDescription.props.onChange({ target: { value: 'Owner-edited description.' } });
  editContent.props.onChange({ target: { value: 'Owner-edited trusted body.' } });
  tree = render();
  card = find(tree, (node) => node.props && node.props['data-skill-id'] === 'skl_1');
  const saveEdit = find(card, (node) => node.props && node.props['data-skill-save-edit'] === 'skl_1');
  assert.ok(saveEdit, 'save edit button must render');
  saveEdit.props.onClick();
  await flush();
  assert.deepEqual(calls.find((call) => call[0] === 'update'), ['update', 'skl_1', 'Owner-edited description.', 'Owner-edited trusted body.', 'edited via settings page']);

  tree = render();
  card = find(tree, (node) => node.props && node.props['data-skill-id'] === 'skl_1');
  assert.match(text(card), /Owner-edited trusted body\./);
  const retractButton = find(card, (node) => node.props && node.props['data-skill-retract'] === 'skl_1');
  assert.ok(retractButton, 'retract button must render on an active skill');
  retractButton.props.onClick();
  await flush();
  assert.deepEqual(calls.find((call) => call[0] === 'retract'), ['retract', 'skl_1', 'retracted via settings page']);
  tree = render();
  card = find(tree, (node) => node.props && node.props['data-skill-id'] === 'skl_1');
  assert.equal(card.props['data-skill-status'], 'retracted');
  assert.match(text(card), /skillStatusRetracted/);
  assert.equal(find(card, (node) => node.props && node.props['data-skill-retract'] === 'skl_1'), undefined, 'retracted skills expose no load/retract action');
});

test('native settings page offers forget + hard-delete confirmation, retention, export/backup copies and clearly scopes host Session logs out', async () => {
  const definition = loadClient();
  const code = readFileSync(join(root, 'client.js'), 'utf8');
  assert.match(code, /hostLogNotice: '[^']*DSH host Session logs[^']*outside this plugin deletion capability/);
  assert.match(code, /hostLogNotice: '[^']*DSH 宿主 Session 日志[^']*不在本插件删除能力内/);
  const calls = [];
  const T = '2026-03-01T00:00:00.000Z';
  const record = {
    id: 'mem_forget_1', kind: 'fact', status: 'active', scope: { label: 'user:owner' },
    content: 'forget marker ui target', excerpt: 'forget marker ui target',
    assertedAt: T, recordedAt: T, validFrom: T, sourceTrust: 'user_direct', sensitivity: 'normal', userConfirmed: true,
    flags: { candidate: false, disputed: false, stale: false, expired: false, historical: false, notYetValid: false },
    evidence: { id: 'ev_ui_1', sourceKind: 'user_statement', sourceRef: 'session:s1#seq:1', sourceTrust: 'user_direct', occurredAt: T, recordedAt: T, excerpt: 'forget marker ui target', sensitivity: 'normal', retentionStatus: 'active' },
    predicate: '', policyVersion: '1', generatorVersion: '1', revisions: [],
  };
  let records = [record];
  let copies = [];
  const emptyPayload = { format: 'dsh-copilot-memory-export', formatVersion: 1, schemaVersion: 5, exportedAt: T, includesSecrets: false, commitments: [], evidence: [], revisions: [], relations: [], summary: { commitments: 0, evidence: 0, revisions: 0, relations: 0, excludedSecretSensitivity: 0, excludedSecretLikeContent: 0 } };
  const fakeService = {
    async listMemories() { return { ok: true, value: records }; },
    async status() { return { ok: true, value: { ready: true, schemaVersion: 5, counts: { active: records.length, candidate: 0, total: records.length }, retention: { candidateRetentionDays: 14, evidenceRetentionDays: 30 } } }; },
    async listExportCopiesForPage() { return { ok: true, value: copies }; },
    async listDeletionAuditForPage(limit) {
      calls.push(['audit', limit]);
      return { ok: true, value: records.length === 0 ? [{ id: 'del_ui_1', commitmentId: 'mem_forget_1', actor: 'owner', outcome: 'deleted', deletedAt: T, reasonCode: 'owner_console_hard_delete', scope: { type: 'user', id: 'owner' }, counts: {} }] : [] };
    },
    async forgetMemory(id, reason) { calls.push(['forget', id, reason]); records = []; return { ok: true, value: { ok: true, deleted: true, alreadyDeleted: false, commitmentId: id } }; },
    async createExportForPage() {
      calls.push(['export']);
      const copy = { id: 'exp_ui_1', kind: 'export', createdAt: T, schemaVersion: 5, sha256: 'a'.repeat(64), size: 123, summary: emptyPayload.summary, payload: emptyPayload };
      copies = [copy];
      return { ok: true, value: copy };
    },
    async createLocalBackupForPage() {
      calls.push(['backup']);
      const copy = { id: 'bkp_ui_1', kind: 'backup', createdAt: T, schemaVersion: 5, sha256: 'b'.repeat(64), size: 124, summary: emptyPayload.summary, payload: emptyPayload };
      copies = [copy, ...copies];
      return { ok: true, value: copy };
    },
    async deleteExportCopyForPage(id) { calls.push(['deleteCopy', id]); copies = copies.filter((copy) => copy.id !== id); return { ok: true, value: true }; },
    async getExportCopyForPage(id) { calls.push(['getCopy', id]); return { ok: true, value: copies.find((copy) => copy.id === id) }; },
    async runRetentionForPage() { calls.push(['retention']); return { ok: true, value: { expiredCandidateCount: 0, expiredEvidenceCount: 1 } }; },
    async importMemoriesForPage(json) { calls.push(['import', json]); return { ok: true, value: { ok: true, code: 'MEMORY_IMPORT_OK', imported: { commitments: 0, evidence: 0, revisions: 0 } } }; },
  };
  const { render, find, text } = renderSearchTree(definition, fakeService);
  const flush = async () => { await new Promise((resolve) => setImmediate(resolve)); await new Promise((resolve) => setImmediate(resolve)); };
  let tree = render();
  const refresh = find(tree, (node) => node.type === 'button' && Array.isArray(node.children) && node.children[0] === 'memoryRefresh');
  assert.ok(refresh, 'review queue refresh button must render');
  refresh.props.onClick();
  await flush();
  tree = render();

  const notice = find(tree, (node) => node.props && node.props['data-memory-host-log-notice'] === 'true');
  assert.ok(notice, 'host Session log deletion-scope notice must render');
  assert.equal(text(notice), 'hostLogNotice');
  const retentionLine = find(tree, (node) => node.props && node.props['data-memory-retention'] === 'true');
  assert.ok(retentionLine, 'configured retention days must render');
  assert.match(text(retentionLine), /statusRetention/);
  assert.ok(find(tree, (node) => node.props && node.props['data-memory-run-retention'] === 'true'));
  assert.ok(find(tree, (node) => node.props && node.props['data-memory-export'] === 'true'));
  assert.ok(find(tree, (node) => node.props && node.props['data-memory-backup'] === 'true'));
  assert.ok(find(tree, (node) => node.props && node.props['data-memory-import-button'] === 'true'));

  const forgetButton = find(tree, (node) => node.props && node.props['data-memory-forget'] === 'mem_forget_1');
  assert.ok(forgetButton, 'every record must expose a forget entry');
  assert.equal(forgetButton.children[0], 'memoryForget');
  forgetButton.props.onClick();
  tree = render();
  const warning = find(tree, (node) => node.props && node.props['data-memory-forget-confirm'] === 'mem_forget_1');
  assert.ok(warning, 'forget must require explicit hard-delete confirmation');
  assert.match(text(warning), /memoryHardDeleteWarning/);
  const confirmButton = find(tree, (node) => node.props && node.props['data-memory-hard-delete-confirm'] === 'mem_forget_1');
  assert.ok(confirmButton, 'hard-delete confirmation entry must render');
  assert.equal(confirmButton.children[0], 'memoryHardDeleteConfirm');
  confirmButton.props.onClick();
  await flush();
  await flush();
  tree = render();
  assert.deepEqual(calls.filter((call) => call[0] === 'forget'), [['forget', 'mem_forget_1', 'forgotten via settings page']]);
  assert.equal(find(tree, (node) => node.props && node.props['data-memory-id'] === 'mem_forget_1'), undefined, 'forgotten record is removed after reload');
  const actionMessage = find(tree, (node) => node.type === 'p' && text(node).includes('memoryForgetDone'));
  assert.ok(actionMessage, 'forget result message must render');
  const auditRow = find(tree, (node) => node.props && node.props['data-memory-audit'] === 'mem_forget_1');
  assert.ok(auditRow, 'minimal deletion audit entry must render');

  const exportButton = find(tree, (node) => node.props && node.props['data-memory-export'] === 'true');
  exportButton.props.onClick();
  await flush();
  await flush();
  tree = render();
  assert.ok(calls.some((call) => call[0] === 'export'));
  assert.ok(find(tree, (node) => node.props && node.props['data-memory-copy'] === 'exp_ui_1'), 'created export copy must be listed');
  const backupButton = find(tree, (node) => node.props && node.props['data-memory-backup'] === 'true');
  backupButton.props.onClick();
  await flush();
  await flush();
  tree = render();
  assert.ok(calls.some((call) => call[0] === 'backup'));
  assert.ok(find(tree, (node) => node.props && node.props['data-memory-copy'] === 'bkp_ui_1'), 'created local backup must be listed');
  const deleteCopyButton = find(tree, (node) => node.props && node.props['data-memory-copy-delete'] === 'exp_ui_1');
  assert.ok(deleteCopyButton, 'export copy delete entry must render');
  deleteCopyButton.props.onClick();
  await flush();
  tree = render();
  assert.ok(calls.some((call) => call[0] === 'deleteCopy' && call[1] === 'exp_ui_1'));
  assert.equal(find(tree, (node) => node.props && node.props['data-memory-copy'] === 'exp_ui_1'), undefined, 'deleted copy is no longer listed');

  const retentionButton = find(tree, (node) => node.props && node.props['data-memory-run-retention'] === 'true');
  retentionButton.props.onClick();
  await flush();
  await flush();
  tree = render();
  assert.ok(calls.some((call) => call[0] === 'retention'));
  assert.match(text(find(tree, (node) => node.props && node.props['data-memory-data-message'] === 'true')), /retentionDone/);

  const importInput = find(tree, (node) => node.props && node.props['data-memory-import-input'] === 'true');
  assert.ok(importInput, 'import JSON entry must render');
  importInput.props.onChange({ target: { value: '{"format":"dsh-copilot-memory-export"}' } });
  tree = render();
  const importButton = find(tree, (node) => node.props && node.props['data-memory-import-button'] === 'true');
  assert.ok(importButton);
  assert.equal(importButton.props.disabled, false);
  importButton.props.onClick();
  await flush();
  await flush();
  tree = render();
  assert.ok(calls.some((call) => call[0] === 'import' && call[1] === '{"format":"dsh-copilot-memory-export"}'));
  assert.match(text(find(tree, (node) => node.props && node.props['data-memory-data-message'] === 'true')), /importDone/);
});
test('native settings page pauses/resumes automation via live config form and runs index verification and rebuild', async () => {
  const definition = loadClient();
  const calls = [];
  const state = {
    ready: true, schemaVersion: 6, counts: { active: 1, candidate: 0, total: 1 },
    features: { toolsRegistered: true, skillsProviderRegistered: true, captureEnabled: true, recallEnabled: true },
    automation: { captureEnabled: true, recallEnabled: true, capturePaused: false, recallPaused: false },
    retention: { candidateRetentionDays: 14, evidenceRetentionDays: 30 },
    storage: { ready: true, closed: false, journalMode: 'wal', wal: true, busyTimeoutMs: 5000, schemaVersion: 6, supportedSchemaVersion: 6, writesCommitted: 2, writesFailed: 0, lastWriteAt: '2026-12-22T00:00:00.000Z', failureCode: null, failureDiagnostic: null },
    queues: { backgroundPending: 0, backgroundCompleted: 1, backgroundFailed: 0, backgroundQueued: 0, backgroundActive: 0, extractionQueued: 0, extractionActive: 0, taskExperiencePending: 0, consolidationPending: 0, embeddingsPending: 2 },
    budgets: { recallLimit: 3, recallBudgetMs: 800, extractionTimeoutMs: 15000, extractionMaxTokens: 800, searchLimit: 5, maxExcerptChars: 500, searchCharBudget: 2400, searchTokenBudget: 600, candidateRetentionDays: 14, evidenceRetentionDays: 30, externalMaxConcurrency: 4, deepSearchBudgetMs: 3000, embeddingMaxInputChars: 2000, embeddingTimeoutMs: 8000, embeddingBatchSize: 32, embeddingMaxRetries: 2, rerankTimeoutMs: 2500, rerankMaxRetries: 1, rerankMaxCandidates: 12, rerankMaxDocumentChars: 500, rerankMaxQueryChars: 500, busyTimeoutMs: 5000 },
    retrieval: {
      fts: { available: true, indexed: 1 },
      vectors: { available: true, active: null, fresh: 0, stale: 0, pending: 2 },
      graph: { available: true, edges: 3 },
    },
    skills: { provider: 'copilot-memory-skills', count: 0 },
  };
  const verifyReport = {
    ok: false, checkedAt: '2026-12-22T00:00:00.000Z', issues: ['fts-missing:1'], ledgerIntact: true,
    fts: { ok: false, expected: 1, indexed: 0, missing: ['mem_1'], extra: [], duplicates: 0 },
    vectors: { ok: true, available: true, active: null, providerModel: null, providerDimension: null, expected: 0, fresh: 0, stale: 0, pending: 0, hashMismatches: 0, orphanEntries: 0, rowMismatch: 0 },
    graph: { ok: true, expectedEdges: 3, indexedEdges: 3, missingEdges: 0, extraEdges: 0, signatureOk: true },
  };
  const rebuildReport = {
    fts: { ok: true, indexed: 1 }, graph: { ok: true, edges: 3 },
    vectors: { ok: true, indexed: 1, skipped: false }, ledgerIntact: true,
  };
  const fakeService = {
    async status() { return { ok: true, value: JSON.parse(JSON.stringify(state)) }; },
    async verifyRetrievalConsistencyForPage() { calls.push(['verify']); return { ok: true, value: verifyReport }; },
    async rebuildRetrievalIndexForPage() { calls.push(['rebuild']); return { ok: true, value: rebuildReport }; },
  };
  const configForms = {
    get(entryId) {
      calls.push(['form', entryId]);
      return {
        async set(field, value) {
          calls.push(['config', field, value]);
          state.features[field] = value;
          state.automation[field] = value;
          state.automation.capturePaused = state.automation.captureEnabled !== true;
          state.automation.recallPaused = state.automation.recallEnabled !== true;
          state.features.captureEnabled = state.automation.captureEnabled;
          state.features.recallEnabled = state.automation.recallEnabled;
          return true;
        },
      };
    },
  };
  const flush = async () => { for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const { render, find, text } = renderSearchTree(definition, fakeService, {
    runEffects: true,
    services: { configForms },
  });
  let tree = render();
  await flush();
  tree = render();
  const automation = find(tree, (node) => node.props && node.props['data-memory-automation'] === 'true');
  assert.ok(automation, 'automation controls must render');
  const statusLine = find(tree, (node) => node.props && node.props['data-memory-automation-status'] === 'true');
  assert.equal(statusLine.props['data-memory-capture-enabled'], 'true');
  assert.equal(statusLine.props['data-memory-recall-enabled'], 'true');
  const pauseCapture = find(tree, (node) => node.props && node.props['data-memory-toggle-capture'] === 'true');
  assert.ok(pauseCapture);
  pauseCapture.props.onClick();
  await flush();
  tree = render();
  assert.deepEqual(calls.find((call) => call[0] === 'config'), ['config', 'captureEnabled', false]);
  assert.equal(find(tree, (node) => node.props && node.props['data-memory-automation-status'] === 'true').props['data-memory-capture-enabled'], 'false');
  const pauseRecall = find(tree, (node) => node.props && node.props['data-memory-toggle-recall'] === 'true');
  pauseRecall.props.onClick();
  await flush();
  tree = render();
  assert.deepEqual(calls.filter((call) => call[0] === 'config').pop(), ['config', 'recallEnabled', false]);
  assert.equal(find(tree, (node) => node.props && node.props['data-memory-automation-status'] === 'true').props['data-memory-recall-enabled'], 'false');
  const resumeCapture = find(tree, (node) => node.props && node.props['data-memory-toggle-capture'] === 'true');
  resumeCapture.props.onClick();
  await flush();
  tree = render();
  assert.deepEqual(calls.filter((call) => call[0] === 'config').pop(), ['config', 'captureEnabled', true]);
  assert.equal(find(tree, (node) => node.props && node.props['data-memory-automation-message'] === 'true') !== undefined, true);
  assert.equal(find(tree, (node) => node.props && node.props['data-memory-index-status'] === 'true') !== undefined, true);
  assert.match(text(find(tree, (node) => node.props && node.props['data-memory-index-status'] === 'true')), /1/);
  assert.match(text(find(tree, (node) => node.props && node.props['data-memory-queues'] === 'true')), /2/);
  assert.match(text(find(tree, (node) => node.props && node.props['data-memory-storage-status'] === 'true')), /5000/);
  assert.match(text(find(tree, (node) => node.props && node.props['data-memory-budgets'] === 'true')), /800/);
  const verifyButton = find(tree, (node) => node.props && node.props['data-memory-index-verify'] === 'true');
  assert.ok(verifyButton, 'verify button must render');
  verifyButton.props.onClick();
  await flush();
  tree = render();
  let report = find(tree, (node) => node.props && node.props['data-memory-index-report'] === 'true');
  assert.ok(report, 'verification report must render');
  assert.equal(report.props['data-memory-index-report-kind'], 'verify');
  assert.equal(report.props['data-memory-index-consistent'], 'false');
  assert.match(text(report), /fts-missing:1/);
  const rebuildButton = find(tree, (node) => node.props && node.props['data-memory-index-rebuild'] === 'true');
  assert.ok(rebuildButton, 'rebuild button must render');
  rebuildButton.props.onClick();
  await flush();
  tree = render();
  report = find(tree, (node) => node.props && node.props['data-memory-index-report'] === 'true');
  assert.equal(report.props['data-memory-index-report-kind'], 'rebuild');
  assert.equal(report.props['data-memory-index-consistent'], 'true');
  assert.deepEqual(calls.filter((call) => call[0] === 'verify' || call[0] === 'rebuild'), [['verify'], ['rebuild']]);
});
