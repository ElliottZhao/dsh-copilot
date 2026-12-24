/** Media worker wire protocol v1: frames are 4-byte BE length + 1-byte flags + canonical CBOR. */
import {
  DomainError,
  isDomainErrorCode,
  MEDIA_WORKER_CAPABILITIES,
  MEDIA_WORKER_DEFAULT_PULL_MAX_BYTES,
  MEDIA_WORKER_MAX_ARTIFACT_BYTES,
  MEDIA_WORKER_MAX_FRAME_BYTES,
  MEDIA_WORKER_MAX_PROTOCOL_VERSION,
  MEDIA_WORKER_MIN_PROTOCOL_VERSION,
  MEDIA_WORKER_PROTOCOL_VERSION,
  MEDIA_WORKER_REQUIRED_CAPABILITIES,
  MEDIA_WORKER_SCHEMA_VERSION,
} from 'dsh-copilot-contracts';
import type { DomainErrorInfo, HostInferOperation, JsonValue } from 'dsh-copilot-contracts';
import { CborError, decodeCbor, encodeCbor } from './cbor.ts';

export {
  MEDIA_WORKER_CAPABILITIES,
  MEDIA_WORKER_DEFAULT_PULL_MAX_BYTES,
  MEDIA_WORKER_MAX_ARTIFACT_BYTES,
  MEDIA_WORKER_MAX_FRAME_BYTES,
  MEDIA_WORKER_MAX_PROTOCOL_VERSION,
  MEDIA_WORKER_MIN_PROTOCOL_VERSION,
  MEDIA_WORKER_PROTOCOL_VERSION,
  MEDIA_WORKER_REQUIRED_CAPABILITIES,
  MEDIA_WORKER_SCHEMA_VERSION,
};

export const FLAG_DATA = 0;
export const FLAG_CONTROL = 1;
export const KNOWN_FLAGS_MASK = FLAG_CONTROL;
/** Worker-side request/response budgets for reverse host inference (mirror the Rust constants). */
export const MEDIA_WORKER_MAX_HOST_INFER_REQUEST_BYTES = 256 * 1024;
export const MEDIA_WORKER_MAX_HOST_INFER_RESPONSE_BYTES = 256 * 1024;
export const MEDIA_WORKER_MAX_HOST_INFER_TIMEOUT_MS = 600_000;
export const MEDIA_WORKER_DEFAULT_HOST_INFER_TIMEOUT_MS = 120_000;

export type ReqId = number;

export interface HelloMessage {
  readonly type: 'hello';
  readonly token: string;
  readonly protocolMin: number;
  readonly protocolMax: number;
  readonly schemaVersion: number;
  readonly capabilities: readonly string[];
  readonly requiredCapabilities?: readonly string[];
  readonly client?: { readonly name: string; readonly version: string };
}

export interface ReadyMessage {
  readonly type: 'ready';
  readonly protocolVersion: number;
  readonly schemaVersion: number;
  readonly build: { readonly name: string; readonly version: string; readonly target: string };
  readonly capabilities: readonly string[];
  readonly workerPid: number;
}

export interface ReqMessage {
  readonly type: 'req';
  readonly id: ReqId;
  readonly method: string;
  readonly params?: JsonValue;
  readonly jobId?: string;
  readonly deadlineMs?: number;
  readonly idempotencyKey?: string;
}

export interface AcceptedMessage { readonly type: 'accepted'; readonly id: ReqId; readonly jobId: string; }
export interface EventMessage { readonly type: 'event'; readonly id: ReqId; readonly jobId: string; readonly seq: number; readonly data: JsonValue; }
export interface CreditMessage { readonly type: 'credit'; readonly jobId: string; readonly events: number; readonly bytes: number; }
export interface CancelMessage { readonly type: 'cancel'; readonly id?: ReqId; readonly jobId?: string; readonly reason?: string; }
export interface PullMessage { readonly type: 'pull'; readonly id: ReqId; readonly jobId: string; readonly artifactId: string; readonly offset: number; readonly maxBytes: number; readonly deadlineMs?: number; }
export interface BlobMessage { readonly type: 'blob'; readonly id: ReqId; readonly artifactId: string; readonly offset: number; readonly totalBytes: number; readonly data: Uint8Array; readonly eof: boolean; }
export interface DoneMessage { readonly type: 'done'; readonly id: ReqId; readonly jobId?: string; readonly result: JsonValue; }
export interface FailMessage { readonly type: 'fail'; readonly id?: ReqId; readonly jobId?: string; readonly error: DomainErrorInfo; }
/** Worker -> host reverse inference request; ctx carries the originating call context (without signal). */
export interface InferReqMessage {
  readonly type: 'inferReq';
  readonly id: number;
  /** Worker-issued request id of the request whose handler waits for this inference. The
   *  supervisor binds host identity from its own pending-request snapshot for this id. */
  readonly parentRequestId: number;
  readonly operation: HostInferOperation;
  readonly input: JsonValue;
  readonly timeoutMs?: number;
  readonly deadlineMs?: number;
  readonly ctx: JsonValue;
}
export interface InferUsage { readonly inputTokens?: number; readonly outputTokens?: number; }
export interface InferResMessage { readonly type: 'inferRes'; readonly id: number; readonly result: { readonly output: JsonValue; readonly usage?: InferUsage }; }
export interface InferFailMessage { readonly type: 'inferFail'; readonly id: number; readonly error: DomainErrorInfo; }
export interface InferCancelMessage { readonly type: 'inferCancel'; readonly id: number; readonly reason?: string; }

export type WireMessage =
  | HelloMessage | ReadyMessage | ReqMessage | AcceptedMessage | EventMessage | CreditMessage
  | CancelMessage | PullMessage | BlobMessage | DoneMessage | FailMessage
  | InferReqMessage | InferResMessage | InferFailMessage | InferCancelMessage;
export type WireMessageType = WireMessage['type'];

const MESSAGE_TYPES: readonly WireMessageType[] = [
  'hello', 'ready', 'req', 'accepted', 'event', 'credit', 'cancel', 'pull', 'blob', 'done', 'fail',
  'inferReq', 'inferRes', 'inferFail', 'inferCancel',
];
const INFER_OPERATIONS: readonly HostInferOperation[] = ['complete', 'embed', 'rerank', 'classify'];

export function protocolMismatch(message: string): DomainError {
  return new DomainError('PROTOCOL_MISMATCH', message);
}

function invalid(message: string): never {
  throw protocolMismatch(message);
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
}

function hasUnknownKeys(record: UnknownRecord, allowed: readonly string[]): string | undefined {
  for (const key of Object.keys(record)) if (!allowed.includes(key)) return key;
  return undefined;
}

function assertKeys(record: UnknownRecord, allowed: readonly string[], required: readonly string[], name: string): void {
  const unknown = hasUnknownKeys(record, allowed);
  if (unknown !== undefined) invalid(`media worker ${name} message has an unknown field`);
  for (const key of required) if (!Object.prototype.hasOwnProperty.call(record, key)) invalid(`media worker ${name} message is missing a required field`);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return isNonNegativeInt(value) && value > 0;
}

function assertString(value: unknown, name: string, maxLength = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) invalid(`media worker ${name} must be a bounded non-empty string`);
  return value;
}

function assertNonNegative(value: unknown, name: string): number {
  if (!isNonNegativeInt(value)) invalid(`media worker ${name} must be a non-negative integer`);
  return value;
}

function assertStringArray(value: unknown, name: string): readonly string[] {
  if (!Array.isArray(value) || value.length > 128) invalid(`media worker ${name} must be a bounded string array`);
  for (const item of value) assertString(item, name, 128);
  return value as readonly string[];
}

function assertJsonValue(value: unknown, name: string, depth = 0): JsonValue {
  if (depth > 64) invalid(`media worker ${name} exceeds the nesting limit`);
  if (value === null || value === true || value === false) return value;
  if (typeof value === 'string') {
    if (value.length > 4 * 1024 * 1024) invalid(`media worker ${name} string is too large`);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid(`media worker ${name} must not contain non-finite numbers`);
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 1024 * 1024) invalid(`media worker ${name} array is too large`);
    return value.map((item) => assertJsonValue(item, name, depth + 1));
  }
  if (isRecord(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      out[key] = assertJsonValue(entry, name, depth + 1);
    }
    return out;
  }
  invalid(`media worker ${name} must be a JSON value`);
}

function assertErrorInfo(value: unknown): DomainErrorInfo {
  if (!isRecord(value)) invalid('media worker fail message has no error envelope');
  assertKeys(value, ['code', 'message', 'retryable', 'details'], ['code', 'message', 'retryable'], 'fail');
  if (!isDomainErrorCode(value.code)) invalid('media worker fail message has an unknown error code');
  if (typeof value.message !== 'string' || value.message.length > 1024) invalid('media worker fail message has an invalid message');
  if (typeof value.retryable !== 'boolean') invalid('media worker fail message has an invalid retryable flag');
  const info: DomainErrorInfo = { code: value.code, message: value.message, retryable: value.retryable };
  if (value.details !== undefined) {
    if (!isRecord(value.details)) invalid('media worker fail message has invalid details');
    return { ...info, details: assertJsonValue(value.details, 'fail details') as Readonly<Record<string, JsonValue>> };
  }
  return info;
}

function validateMessage(value: unknown): WireMessage {
  if (!isRecord(value) || typeof value.type !== 'string' || !MESSAGE_TYPES.includes(value.type as WireMessageType)) invalid('media worker sent an unknown message type');
  const type = value.type as WireMessageType;
  switch (type) {
    case 'hello': {
      assertKeys(value, ['type', 'token', 'protocolMin', 'protocolMax', 'schemaVersion', 'capabilities', 'requiredCapabilities', 'client'], ['type', 'token', 'protocolMin', 'protocolMax', 'schemaVersion', 'capabilities'], 'hello');
      const message: HelloMessage = {
        type: 'hello', token: assertString(value.token, 'hello token'),
        protocolMin: assertNonNegative(value.protocolMin, 'hello protocolMin'), protocolMax: assertNonNegative(value.protocolMax, 'hello protocolMax'),
        schemaVersion: assertNonNegative(value.schemaVersion, 'hello schemaVersion'), capabilities: assertStringArray(value.capabilities, 'hello capabilities'),
        ...(value.requiredCapabilities === undefined ? {} : { requiredCapabilities: assertStringArray(value.requiredCapabilities, 'hello requiredCapabilities') }),
        ...(value.client === undefined ? {} : { client: validateClient(value.client) }),
      };
      return message;
    }
    case 'ready': {
      assertKeys(value, ['type', 'protocolVersion', 'schemaVersion', 'build', 'capabilities', 'workerPid'], ['type', 'protocolVersion', 'schemaVersion', 'build', 'capabilities', 'workerPid'], 'ready');
      if (!isRecord(value.build)) invalid('media worker ready message has no build info');
      assertKeys(value.build, ['name', 'version', 'target'], ['name', 'version', 'target'], 'ready build');
      return {
        type: 'ready',
        protocolVersion: assertNonNegative(value.protocolVersion, 'ready protocolVersion'),
        schemaVersion: assertNonNegative(value.schemaVersion, 'ready schemaVersion'),
        build: { name: assertString(value.build.name, 'ready build name', 128), version: assertString(value.build.version, 'ready build version', 128), target: assertString(value.build.target, 'ready build target', 128) },
        capabilities: assertStringArray(value.capabilities, 'ready capabilities'),
        workerPid: isPositiveInt(value.workerPid) ? value.workerPid : invalid('media worker ready workerPid must be positive'),
      };
    }
    case 'req': {
      assertKeys(value, ['type', 'id', 'method', 'params', 'jobId', 'deadlineMs', 'idempotencyKey'], ['type', 'id', 'method'], 'req');
      return {
        type: 'req', id: assertNonNegative(value.id, 'req id'), method: assertString(value.method, 'req method', 256),
        ...(value.params === undefined ? {} : { params: assertJsonValue(value.params, 'req params') }),
        ...(value.jobId === undefined ? {} : { jobId: assertString(value.jobId, 'req jobId', 256) }),
        ...(value.deadlineMs === undefined ? {} : { deadlineMs: assertNonNegative(value.deadlineMs, 'req deadlineMs') }),
        ...(value.idempotencyKey === undefined ? {} : { idempotencyKey: assertString(value.idempotencyKey, 'req idempotencyKey', 512) }),
      };
    }
    case 'accepted': {
      assertKeys(value, ['type', 'id', 'jobId'], ['type', 'id', 'jobId'], 'accepted');
      return { type: 'accepted', id: assertNonNegative(value.id, 'accepted id'), jobId: assertString(value.jobId, 'accepted jobId', 256) };
    }
    case 'event': {
      assertKeys(value, ['type', 'id', 'jobId', 'seq', 'data'], ['type', 'id', 'jobId', 'seq', 'data'], 'event');
      return { type: 'event', id: assertNonNegative(value.id, 'event id'), jobId: assertString(value.jobId, 'event jobId', 256), seq: assertNonNegative(value.seq, 'event seq'), data: assertJsonValue(value.data, 'event data') };
    }
    case 'credit': {
      assertKeys(value, ['type', 'jobId', 'events', 'bytes'], ['type', 'jobId', 'events', 'bytes'], 'credit');
      return { type: 'credit', jobId: assertString(value.jobId, 'credit jobId', 256), events: assertNonNegative(value.events, 'credit events'), bytes: assertNonNegative(value.bytes, 'credit bytes') };
    }
    case 'cancel': {
      assertKeys(value, ['type', 'id', 'jobId', 'reason'], ['type'], 'cancel');
      const id = value.id === undefined ? undefined : assertNonNegative(value.id, 'cancel id');
      const jobId = value.jobId === undefined ? undefined : assertString(value.jobId, 'cancel jobId', 256);
      if (id === undefined && jobId === undefined) invalid('media worker cancel message must target a request or job');
      return {
        type: 'cancel', ...(id === undefined ? {} : { id }), ...(jobId === undefined ? {} : { jobId }),
        ...(value.reason === undefined ? {} : { reason: assertString(value.reason, 'cancel reason', 256) }),
      };
    }
    case 'pull': {
      assertKeys(value, ['type', 'id', 'jobId', 'artifactId', 'offset', 'maxBytes', 'deadlineMs'], ['type', 'id', 'jobId', 'artifactId', 'offset', 'maxBytes'], 'pull');
      const maxBytes = assertNonNegative(value.maxBytes, 'pull maxBytes');
      if (maxBytes === 0) invalid('media worker pull maxBytes must be positive');
      return { type: 'pull', id: assertNonNegative(value.id, 'pull id'), jobId: assertString(value.jobId, 'pull jobId', 256), artifactId: assertString(value.artifactId, 'pull artifactId', 256), offset: assertNonNegative(value.offset, 'pull offset'), maxBytes, ...(value.deadlineMs === undefined ? {} : { deadlineMs: assertNonNegative(value.deadlineMs, 'pull deadlineMs') }) };
    }
    case 'blob': {
      assertKeys(value, ['type', 'id', 'artifactId', 'offset', 'totalBytes', 'data', 'eof'], ['type', 'id', 'artifactId', 'offset', 'totalBytes', 'data', 'eof'], 'blob');
      if (!(value.data instanceof Uint8Array)) invalid('media worker blob data must be CBOR bytes');
      if (typeof value.eof !== 'boolean') invalid('media worker blob eof must be boolean');
      return { type: 'blob', id: assertNonNegative(value.id, 'blob id'), artifactId: assertString(value.artifactId, 'blob artifactId', 256), offset: assertNonNegative(value.offset, 'blob offset'), totalBytes: assertNonNegative(value.totalBytes, 'blob totalBytes'), data: value.data, eof: value.eof };
    }
    case 'done': {
      assertKeys(value, ['type', 'id', 'jobId', 'result'], ['type', 'id', 'result'], 'done');
      return { type: 'done', id: assertNonNegative(value.id, 'done id'), ...(value.jobId === undefined ? {} : { jobId: assertString(value.jobId, 'done jobId', 256) }), result: assertJsonValue(value.result, 'done result') };
    }
    case 'fail': {
      assertKeys(value, ['type', 'id', 'jobId', 'error'], ['type', 'error'], 'fail');
      return { type: 'fail', ...(value.id === undefined ? {} : { id: assertNonNegative(value.id, 'fail id') }), ...(value.jobId === undefined ? {} : { jobId: assertString(value.jobId, 'fail jobId', 256) }), error: assertErrorInfo(value.error) };
    }
    case 'inferReq': {
      assertKeys(value, ['type', 'id', 'parentRequestId', 'operation', 'input', 'timeoutMs', 'deadlineMs', 'ctx'], ['type', 'id', 'parentRequestId', 'operation', 'input', 'ctx'], 'inferReq');
      if (typeof value.operation !== 'string' || !INFER_OPERATIONS.includes(value.operation as HostInferOperation)) invalid('media worker inferReq operation is not supported');
      if (!isRecord(value.ctx)) invalid('media worker inferReq ctx must be an object');
      assertKeys(value.ctx, ['actor', 'purpose', 'requestId', 'deadline'], ['actor', 'purpose', 'requestId'], 'inferReq ctx');
      if (!isRecord(value.ctx.actor)) invalid('media worker inferReq ctx actor must be an object');
      assertString(value.ctx.purpose, 'inferReq ctx purpose', 32);
      assertString(value.ctx.requestId, 'inferReq ctx requestId', 128);
      if (value.ctx.deadline !== undefined) assertString(value.ctx.deadline, 'inferReq ctx deadline', 64);
      return {
        type: 'inferReq', id: assertNonNegative(value.id, 'inferReq id'), parentRequestId: assertNonNegative(value.parentRequestId, 'inferReq parentRequestId'), operation: value.operation as HostInferOperation,
        input: assertJsonValue(value.input, 'inferReq input'),
        ...(value.timeoutMs === undefined ? {} : { timeoutMs: assertNonNegative(value.timeoutMs, 'inferReq timeoutMs') }),
        ...(value.deadlineMs === undefined ? {} : { deadlineMs: assertNonNegative(value.deadlineMs, 'inferReq deadlineMs') }),
        ctx: assertJsonValue(value.ctx, 'inferReq ctx'),
      };
    }
    case 'inferRes': {
      assertKeys(value, ['type', 'id', 'result'], ['type', 'id', 'result'], 'inferRes');
      if (!isRecord(value.result)) invalid('media worker inferRes result must be an object');
      assertKeys(value.result, ['output', 'usage'], ['output'], 'inferRes result');
      const output = assertJsonValue(value.result.output, 'inferRes output');
      let usage: InferUsage | undefined;
      if (value.result.usage !== undefined) {
        if (!isRecord(value.result.usage)) invalid('media worker inferRes usage must be an object');
        assertKeys(value.result.usage, ['inputTokens', 'outputTokens'], [], 'inferRes usage');
        usage = {
          ...(value.result.usage.inputTokens === undefined ? {} : { inputTokens: assertNonNegative(value.result.usage.inputTokens, 'inferRes inputTokens') }),
          ...(value.result.usage.outputTokens === undefined ? {} : { outputTokens: assertNonNegative(value.result.usage.outputTokens, 'inferRes outputTokens') }),
        };
      }
      return { type: 'inferRes', id: assertNonNegative(value.id, 'inferRes id'), result: { output, ...(usage === undefined ? {} : { usage }) } };
    }
    case 'inferFail': {
      assertKeys(value, ['type', 'id', 'error'], ['type', 'id', 'error'], 'inferFail');
      return { type: 'inferFail', id: assertNonNegative(value.id, 'inferFail id'), error: assertErrorInfo(value.error) };
    }
    case 'inferCancel': {
      assertKeys(value, ['type', 'id', 'reason'], ['type', 'id'], 'inferCancel');
      return { type: 'inferCancel', id: assertNonNegative(value.id, 'inferCancel id'), ...(value.reason === undefined ? {} : { reason: assertString(value.reason, 'inferCancel reason', 128) }) };
    }
  }
}

function validateClient(value: unknown): { readonly name: string; readonly version: string } {
  if (!isRecord(value)) invalid('media worker hello client must be an object');
  assertKeys(value, ['name', 'version'], ['name', 'version'], 'hello client');
  return { name: assertString(value.name, 'hello client name', 128), version: assertString(value.version, 'hello client version', 128) };
}

export function messageFlagsFor(type: WireMessageType): number {
  return type === 'event' || type === 'blob' ? FLAG_DATA : FLAG_CONTROL;
}

/** Assemble a frame without validation; exported for fault-injection tests that need malformed frames. */
export function encodeRawFrame(flags: number, payload: Uint8Array): Buffer {
  const body = Buffer.alloc(5 + payload.length);
  body.writeUInt32BE(1 + payload.length, 0);
  body[4] = flags;
  Buffer.from(payload).copy(body, 5);
  return body;
}

export function encodeMessage(message: WireMessage, maxFrameBytes: number = MEDIA_WORKER_MAX_FRAME_BYTES): Buffer {
  if (!MESSAGE_TYPES.includes(message.type)) invalid('media worker cannot encode an unknown message type');
  const payload = encodeCbor(message as unknown as Parameters<typeof encodeCbor>[0]);
  const length = 1 + payload.length;
  if (length > maxFrameBytes) throw protocolMismatch('media worker outbound frame exceeds the configured maximum');
  return encodeRawFrame(messageFlagsFor(message.type), payload);
}

export function decodeMessage(payload: Uint8Array): WireMessage {
  let raw: unknown;
  try { raw = decodeCbor(payload); } catch (error) {
    if (error instanceof CborError) invalid('media worker frame payload is not valid CBOR');
    throw error;
  }
  return validateMessage(raw);
}

export interface DecodedFrame { readonly flags: number; readonly message: WireMessage; }

/** Incremental decoder for the worker stdout stream. Enforces framing limits before buffering a body. */
export class MediaWorkerFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxFrameBytes: number;

  constructor(maxFrameBytes: number = MEDIA_WORKER_MAX_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Uint8Array): DecodedFrame[] {
    if (chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const frames: DecodedFrame[] = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length === 0) invalid('media worker frame length must include flags and payload');
      if (length > this.maxFrameBytes) invalid('media worker frame exceeds the configured maximum');
      if (this.buffer.length < 4 + length) break;
      const flags = this.buffer[4] as number;
      if ((flags & ~KNOWN_FLAGS_MASK) !== 0) invalid('media worker frame uses unknown flags');
      const payload = this.buffer.subarray(5, 4 + length);
      const message = decodeMessage(payload);
      if (flags !== messageFlagsFor(message.type)) invalid('media worker frame flags do not match the message class');
      frames.push({ flags, message });
      this.buffer = this.buffer.subarray(4 + length);
    }
    return frames;
  }

  finish(): void {
    if (this.buffer.length !== 0) invalid('media worker stdout ended inside a frame');
  }
}
