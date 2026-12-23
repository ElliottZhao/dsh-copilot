/** Internal seam between the MemoryService facade and its cohesive collaborators. Not part of the public package contract. */
import type { ExternalInferenceEvent, MemoryRerankProvider, MemoryRetrievalStatus, ResolvedMemoryConfig } from './contracts.ts';
import type { MemoryLedger } from './ledger.ts';
import type { RetrievalIndex } from './retrieval.ts';
import type { BackgroundLlmRuntime } from './background-llm.ts';
import type { MemoryControlPauseKind } from './views-control-contracts.ts';

/** Members of MemoryService that the extracted internal collaborators may use. */
export interface MemoryServiceHost {
  readonly config: ResolvedMemoryConfig;
  readonly clock: () => Date;
  readonly idGenerator: (prefix?: string) => string;
  ledger: MemoryLedger | undefined;
  readonly retrieval: RetrievalIndex | undefined;
  rerankProvider: MemoryRerankProvider | undefined;
  backgroundLlmRuntime: BackgroundLlmRuntime | undefined;
  readonly skillsDir: string | undefined;
  readonly ledgerFailureCode: string | undefined;
  invalidateSkills: (() => void) | undefined;
  newId(prefix: string): string;
  requireLedger(): MemoryLedger;
  scheduleRetrievalSync(): void;
  getDeletionEpoch(): number;
  fenceRetrievalSync(): void;
  addDegraded(reason: string): void;
  recordExternalInference(event: ExternalInferenceEvent): void;
  getRetrievalStatus(): MemoryRetrievalStatus;
  /** Optional durable scope pause hook used by evaluation, retrieval and prediction collaborators. */
  isMemoryControlPaused?(kind: MemoryControlPauseKind, scope?: unknown): boolean;
  /** T16 P1 operations seam: optional content-free webhook sink and event enqueue hook. */
  memoryWebhookSink?: import('./ops-contracts.ts').MemoryWebhookSink | undefined;
  enqueueMemoryWebhookEvent?(type: string, data: Readonly<Record<string, unknown>>): number;
}
