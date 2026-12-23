/** Compile-only deterministic port skeletons. Future suites replace these with real adapters. */
import type {
  AttachmentSink,
  Clock,
  HostInfer,
  Ids,
  MediaAnalyzers,
  MediaInputs,
  MemoryModels,
  OutboundPolicy,
  PublicationGate,
  SessionEvents,
  StoreFactory,
} from '../../src/ports.ts';

const fail = async (): Promise<never> => { throw new Error('contract skeleton'); };

const clock: Clock = { now: () => '2026-12-23T00:00:00.000Z', monotonicNowMs: () => 0 };
const ids: Ids = { next: (prefix) => prefix + '-1' };
const storeFactory: StoreFactory = { resolve: fail };
const sessionEvents: SessionEvents = { read: fail };
const mediaInputs: MediaInputs = { resolve: fail };
const hostInfer: HostInfer = { infer: fail };
const memoryModels: MemoryModels = { extractCandidates: fail, embed: fail, rerank: fail };
const outboundPolicy: OutboundPolicy = { check: fail };
const publicationGate: PublicationGate = { publish: fail };
const attachmentSink: AttachmentSink = { saveImages: fail };
const mediaAnalyzers: MediaAnalyzers = {
  probe: fail,
  extractFrames: fail,
  transcribe: fail,
  tag: fail,
  diarize: fail,
  embedAudio: fail,
};

export const portSkeletons = [
  clock, ids, storeFactory, sessionEvents, mediaInputs, hostInfer, memoryModels,
  outboundPolicy, publicationGate, attachmentSink, mediaAnalyzers,
] as const;
