/** Pinned model/runtime manifest loader. The manifest is host-owned data; clients only ever send IDs. */
import { readFileSync } from 'node:fs';
import type {
  MediaArtifactSpec, MediaExcludedSpec, MediaModelManifest, MediaRuntimeSpec, MediaTierSpec,
} from './contracts.ts';

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/iu;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('manifest value must be an object');
  return value as Record<string, unknown>;
}
function array(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error('manifest.' + field + ' must be an array');
  return value;
}
function text(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== 'string' || value.length > 4096 || (!allowEmpty && value.length === 0)) throw new Error('manifest.' + field + ' must be a bounded string');
  return value;
}
function integer(value: unknown, field: string, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error('manifest.' + field + ' must be a bounded integer');
  return value;
}
function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new Error('manifest.' + field + ' must be boolean');
  return value;
}
function sha(value: unknown, field: string): string {
  const result = text(value, field);
  if (!SHA256_PATTERN.test(result)) throw new Error('manifest.' + field + ' must be a lowercase SHA-256');
  return result;
}
function httpsUrl(value: unknown, field: string): string {
  const result = text(value, field);
  let url: URL;
  try { url = new URL(result); } catch { throw new Error('manifest.' + field + ' must be an absolute URL'); }
  if (url.protocol !== 'https:' || url.username.length > 0 || url.password.length > 0 || url.hash.length > 0) throw new Error('manifest.' + field + ' must be an official https URL without credentials');
  return url.href;
}
function baseName(value: unknown, field: string): string {
  const result = text(value, field);
  if (result === '.' || result === '..' || result.includes('/') || result.includes('\\') || result.includes('\0') || /[:*?"<>|]/u.test(result)) throw new Error('manifest.' + field + ' must be a plain file name');
  return result;
}
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function artifact(raw: unknown, index: number): MediaArtifactSpec {
  const item = record(raw);
  const prefix = 'artifacts[' + index + ']';
  const id = text(item.id, prefix + '.id');
  if (!ID_PATTERN.test(id)) throw new Error('manifest.' + prefix + '.id is invalid');
  const kind = item.kind;
  if (kind !== 'model' && kind !== 'runtime' && kind !== 'component') throw new Error('manifest.' + prefix + '.kind is invalid');
  const licenseRaw = record(item.license);
  const licenseUrl = licenseRaw.url === null ? null : httpsUrl(licenseRaw.url, prefix + '.license.url');
  const installRaw = record(item.install);
  let install: MediaArtifactSpec['install'];
  if (installRaw.kind === 'file') {
    install = {
      kind: 'file',
      fileName: baseName(installRaw.fileName, prefix + '.install.fileName'),
      installedBytes: integer(installRaw.installedBytes, prefix + '.install.installedBytes', 1, 64 * 1024 ** 3),
    };
  } else if (installRaw.kind === 'zip') {
    install = {
      kind: 'zip',
      entryFileName: baseName(installRaw.entryFileName, prefix + '.install.entryFileName'),
      entrySha256: sha(installRaw.entrySha256, prefix + '.install.entrySha256'),
      entrySizeBytes: integer(installRaw.entrySizeBytes, prefix + '.install.entrySizeBytes', 1, 64 * 1024 ** 3),
      installedBytes: integer(installRaw.installedBytes, prefix + '.install.installedBytes', 1, 64 * 1024 ** 3),
    };
  } else throw new Error('manifest.' + prefix + '.install.kind must be file or zip');
  const vramRaw = item.vramObservedPeakIncrementBytes;
  return {
    id, kind,
    component: text(item.component, prefix + '.component'),
    version: text(item.version, prefix + '.version'),
    sourceUrl: httpsUrl(item.sourceUrl, prefix + '.sourceUrl'),
    sha256: sha(item.sha256, prefix + '.sha256'),
    sizeBytes: integer(item.sizeBytes, prefix + '.sizeBytes', 1, 64 * 1024 ** 3),
    license: { name: text(licenseRaw.name, prefix + '.license.name'), url: licenseUrl, ...(licenseRaw.note === undefined ? {} : { note: text(licenseRaw.note, prefix + '.license.note') }) },
    verified: boolean(item.verified, prefix + '.verified'),
    optional: boolean(item.optional, prefix + '.optional'),
    install,
    ...(vramRaw === undefined ? {} : { vramObservedPeakIncrementBytes: integer(vramRaw, prefix + '.vramObservedPeakIncrementBytes', 0, 1024 * 1024 ** 3) }),
    ...(item.vramBasis === undefined ? {} : { vramBasis: text(item.vramBasis, prefix + '.vramBasis') }),
    notes: text(item.notes, prefix + '.notes'),
  };
}

/** Validate a manifest and return a deeply frozen copy. Accepts only https source URLs and 64-hex SHA-256 pins. */
export function parseMediaManifest(input: unknown): MediaModelManifest {
  const raw = record(input);
  if (raw.schemaVersion !== 1) throw new Error('unsupported media manifest schemaVersion');
  const sourceDocuments = array(raw.sourceDocuments, 'sourceDocuments').map((value, index) => text(value, 'sourceDocuments[' + index + ']'));
  const artifacts = array(raw.artifacts, 'artifacts').map(artifact);
  const artifactById = new Map<string, MediaArtifactSpec>();
  for (const item of artifacts) { if (artifactById.has(item.id)) throw new Error('duplicate artifact id in manifest'); artifactById.set(item.id, item); }
  const runtimes: MediaRuntimeSpec[] = array(raw.runtimes, 'runtimes').map((value, index) => {
    const item = record(value); const prefix = 'runtimes[' + index + ']';
    const id = text(item.id, prefix + '.id'); if (!ID_PATTERN.test(id)) throw new Error('manifest.' + prefix + '.id is invalid');
    const artifactId = text(item.artifactId, prefix + '.artifactId');
    if (artifactById.get(artifactId)?.kind !== 'runtime') throw new Error('manifest runtime must reference a runtime artifact');
    const compatible = array(item.compatibleModelIds, prefix + '.compatibleModelIds').map((modelId, i) => {
      const value = text(modelId, prefix + '.compatibleModelIds[' + i + ']');
      if (artifactById.get(value)?.kind !== 'model') throw new Error('manifest runtime compatibility must reference a model artifact');
      return value;
    });
    return {
      id, title: text(item.title, prefix + '.title'), artifactId,
      requiresGpu: boolean(item.requiresGpu, prefix + '.requiresGpu'), verified: boolean(item.verified, prefix + '.verified'),
      experimental: boolean(item.experimental, prefix + '.experimental'), preferred: boolean(item.preferred, prefix + '.preferred'),
      compatibleModelIds: compatible,
      runtimeArgs: array(item.runtimeArgs, prefix + '.runtimeArgs').map((arg, i) => text(arg, prefix + '.runtimeArgs[' + i + ']')),
      notes: text(item.notes, prefix + '.notes'),
    };
  });
  const runtimeById = new Map<string, MediaRuntimeSpec>();
  for (const item of runtimes) { if (runtimeById.has(item.id)) throw new Error('duplicate runtime id in manifest'); runtimeById.set(item.id, item); }
  const tierIds = new Set(['light', 'balanced', 'high-quality']);
  const tiers: MediaTierSpec[] = array(raw.tiers, 'tiers').map((value, index) => {
    const item = record(value); const prefix = 'tiers[' + index + ']';
    const id = item.id;
    if (id !== 'light' && id !== 'balanced' && id !== 'high-quality') throw new Error('manifest tier id is invalid');
    tierIds.delete(id);
    const requires = array(item.requires, prefix + '.requires').map((v, i) => {
      const artifactId = text(v, prefix + '.requires[' + i + ']');
      if (!artifactById.has(artifactId)) throw new Error('manifest tier requires an unknown artifact');
      return artifactId;
    });
    const runtimeIds = array(item.runtimeIds, prefix + '.runtimeIds').map((v, i) => {
      const runtimeId = text(v, prefix + '.runtimeIds[' + i + ']');
      if (!runtimeById.has(runtimeId)) throw new Error('manifest tier references an unknown runtime');
      return runtimeId;
    });
    const modelId = item.modelId === null ? null : text(item.modelId, prefix + '.modelId');
    if (modelId !== null && artifactById.get(modelId)?.kind !== 'model') throw new Error('manifest tier modelId must reference a model artifact');
    const downloadBytes = integer(item.downloadBytes, prefix + '.downloadBytes', 0, 64 * 1024 ** 3);
    const diskEstimateBytes = integer(item.diskEstimateBytes, prefix + '.diskEstimateBytes', 0, 64 * 1024 ** 3);
    const expectedDownload = requires.reduce((sum, id) => sum + (artifactById.get(id)?.sizeBytes ?? 0), 0);
    const expectedDisk = requires.reduce((sum, id) => sum + (artifactById.get(id)?.install.installedBytes ?? 0), 0);
    if (downloadBytes !== expectedDownload || diskEstimateBytes !== expectedDisk) throw new Error('manifest tier byte estimates do not match pinned artifacts');
    return {
      id, title: text(item.title, prefix + '.title'), summary: text(item.summary, prefix + '.summary'), rationale: text(item.rationale, prefix + '.rationale'),
      capabilities: array(item.capabilities, prefix + '.capabilities').map((v, i) => text(v, prefix + '.capabilities[' + i + ']')),
      requires, modelId, runtimeIds, downloadBytes, diskEstimateBytes,
      vramEstimateBytes: integer(item.vramEstimateBytes, prefix + '.vramEstimateBytes', 0, 1024 ** 4),
      vramBasis: text(item.vramBasis, prefix + '.vramBasis'), licenseSummary: text(item.licenseSummary, prefix + '.licenseSummary'),
      verified: boolean(item.verified, prefix + '.verified'), recommended: boolean(item.recommended, prefix + '.recommended'), optInQuality: boolean(item.optInQuality, prefix + '.optInQuality'),
    };
  });
  if (tierIds.size !== 0) throw new Error('manifest must define exactly light, balanced and high-quality tiers');
  const excluded: MediaExcludedSpec[] = array(raw.excluded, 'excluded').map((value, index) => {
    const item = record(value); const prefix = 'excluded[' + index + ']';
    return { id: text(item.id, prefix + '.id'), reason: text(item.reason, prefix + '.reason'), evidence: text(item.evidence, prefix + '.evidence') };
  });
  return deepFreeze({ schemaVersion: 1, sourceDocuments, artifacts, tiers, runtimes, excluded, notice: text(raw.notice, 'notice') });
}

let cachedBuiltIn: MediaModelManifest | undefined;

/** Load the manifest shipped with the plugin. The file is immutable package data, not user config. */
export function loadBuiltInMediaManifest(): MediaModelManifest {
  if (cachedBuiltIn === undefined) {
    const raw = readFileSync(new URL('../model-manifest.json', import.meta.url), 'utf8');
    cachedBuiltIn = parseMediaManifest(JSON.parse(raw));
  }
  return cachedBuiltIn;
}
