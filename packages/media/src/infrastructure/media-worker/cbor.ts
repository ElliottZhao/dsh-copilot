/** Minimal canonical CBOR codec for the media worker protocol (definite lengths, sorted text keys). */

export type CborValue =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | readonly CborValue[]
  | { readonly [key: string]: CborValue };

export class CborError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CborError';
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const MAX_DEPTH = 64;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function utf8Compare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function writeTypeAndLength(out: Uint8Array[], major: number, input: number | bigint): void {
  const value = typeof input === 'bigint' ? input : BigInt(input);
  const prefix = major << 5;
  if (value < 0n) throw new CborError('negative length');
  if (value < 24n) {
    out.push(Uint8Array.of(prefix | Number(value)));
  } else if (value <= 0xffn) {
    out.push(Uint8Array.of(prefix | 24, Number(value)));
  } else if (value <= 0xffffn) {
    const head = Buffer.alloc(3);
    head[0] = prefix | 25;
    head.writeUInt16BE(Number(value), 1);
    out.push(head);
  } else if (value <= 0xffffffffn) {
    const head = Buffer.alloc(5);
    head[0] = prefix | 26;
    head.writeUInt32BE(Number(value), 1);
    out.push(head);
  } else if (value <= 0xffffffffffffffffn) {
    const head = Buffer.alloc(9);
    head[0] = prefix | 27;
    head.writeBigUInt64BE(value, 1);
    out.push(head);
  } else {
    throw new CborError('integer out of range');
  }
}

function encodeInto(out: Uint8Array[], value: CborValue, depth: number): void {
  if (depth > MAX_DEPTH) throw new CborError('nesting too deep');
  if (value === null) { out.push(Uint8Array.of(0xf6)); return; }
  if (value === false) { out.push(Uint8Array.of(0xf4)); return; }
  if (value === true) { out.push(Uint8Array.of(0xf5)); return; }
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) {
      if (value >= 0) writeTypeAndLength(out, 0, value);
      else writeTypeAndLength(out, 1, -1 - value);
      return;
    }
    if (!Number.isFinite(value)) throw new CborError('non-finite float');
    const head = Buffer.alloc(9);
    head[0] = 0xfb;
    head.writeDoubleBE(value, 1);
    out.push(head);
    return;
  }
  if (typeof value === 'string') {
    const bytes = textEncoder.encode(value);
    writeTypeAndLength(out, 3, bytes.length);
    out.push(bytes);
    return;
  }
  if (value instanceof Uint8Array) {
    writeTypeAndLength(out, 2, value.length);
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    writeTypeAndLength(out, 4, value.length);
    for (const item of value) encodeInto(out, item, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, CborValue | undefined>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort(utf8Compare);
    writeTypeAndLength(out, 5, keys.length);
    for (const key of keys) {
      encodeInto(out, key, depth + 1);
      encodeInto(out, record[key] as CborValue, depth + 1);
    }
    return;
  }
  throw new CborError('unsupported CBOR value');
}

/** Encode a value as canonical CBOR: definite lengths, shortest integers, UTF-8-sorted text keys. */
export function encodeCbor(value: CborValue): Uint8Array {
  const parts: Uint8Array[] = [];
  encodeInto(parts, value, 0);
  return new Uint8Array(Buffer.concat(parts));
}

/** Byte length of the canonical CBOR encoding of a value (used for credit accounting). */
export function cborByteLength(value: CborValue): number {
  return encodeCbor(value).length;
}

class CborReader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private offset = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number { return this.bytes.length - this.offset; }

  private byte(): number {
    if (this.offset >= this.bytes.length) throw new CborError('unexpected end of CBOR');
    const value = this.bytes[this.offset];
    this.offset += 1;
    return value as number;
  }

  private unsigned(width: number): bigint {
    if (this.remaining < width) throw new CborError('unexpected end of CBOR');
    let value = 0n;
    for (let index = 0; index < width; index += 1) {
      value = (value << 8n) | BigInt(this.bytes[this.offset + index] as number);
    }
    this.offset += width;
    return value;
  }

  private length(additional: number): number {
    let value: bigint;
    if (additional < 24) value = BigInt(additional);
    else if (additional === 24) value = this.unsigned(1);
    else if (additional === 25) value = this.unsigned(2);
    else if (additional === 26) value = this.unsigned(4);
    else if (additional === 27) value = this.unsigned(8);
    else throw new CborError('indefinite or reserved CBOR length');
    if (value > MAX_SAFE) throw new CborError('length exceeds safe integer');
    return Number(value);
  }

  private float(width: 2 | 4 | 8): number {
    if (this.remaining < width) throw new CborError('unexpected end of CBOR');
    const value = width === 2 ? this.half() : width === 4 ? this.view.getFloat32(this.offset, false) : this.view.getFloat64(this.offset, false);
    if (width !== 2) this.offset += width;
    if (!Number.isFinite(value)) throw new CborError('non-finite float');
    return value;
  }

  private half(): number {
    const raw = this.view.getUint16(this.offset, false);
    this.offset += 2;
    const sign = raw & 0x8000 ? -1 : 1;
    const exponent = (raw >> 10) & 0x1f;
    const fraction = raw & 0x3ff;
    if (exponent === 0) return sign * Math.pow(2, -14) * (fraction / 1024);
    if (exponent === 31) throw new CborError('non-finite float');
    return sign * Math.pow(2, exponent - 15) * (1 + fraction / 1024);
  }

  read(depth: number): CborValue {
    if (depth > MAX_DEPTH) throw new CborError('nesting too deep');
    const initial = this.byte();
    const major = initial >> 5;
    const additional = initial & 0x1f;
    switch (major) {
      case 0: return this.length(additional);
      case 1: return -1 - this.length(additional);
      case 2: {
        const length = this.length(additional);
        if (length > this.remaining) throw new CborError('unexpected end of CBOR bytes');
        const value = Uint8Array.from(this.bytes.subarray(this.offset, this.offset + length));
        this.offset += length;
        return value;
      }
      case 3: {
        const length = this.length(additional);
        if (length > this.remaining) throw new CborError('unexpected end of CBOR text');
        const slice = this.bytes.subarray(this.offset, this.offset + length);
        this.offset += length;
        try { return textDecoder.decode(slice); } catch { throw new CborError('invalid UTF-8 text'); }
      }
      case 4: {
        const length = this.length(additional);
        if (length > this.remaining) throw new CborError('array length exceeds frame');
        const items: CborValue[] = [];
        for (let index = 0; index < length; index += 1) items.push(this.read(depth + 1));
        return items;
      }
      case 5: {
        const length = this.length(additional);
        if (length * 2 > this.remaining) throw new CborError('map length exceeds frame');
        const record: Record<string, CborValue> = {};
        for (let index = 0; index < length; index += 1) {
          const key = this.read(depth + 1);
          if (typeof key !== 'string') throw new CborError('protocol map keys must be text');
          if (Object.prototype.hasOwnProperty.call(record, key)) throw new CborError('duplicate map key');
          record[key] = this.read(depth + 1);
        }
        return record;
      }
      case 6: throw new CborError('CBOR tags are not supported');
      default: {
        if (additional === 20) return false;
        if (additional === 21) return true;
        if (additional === 22) return null;
        if (additional === 25) return this.float(2);
        if (additional === 26) return this.float(4);
        if (additional === 27) return this.float(8);
        throw new CborError('unsupported CBOR simple value');
      }
    }
  }
}

/** Decode exactly one canonical CBOR value; trailing bytes and unsupported forms are rejected. */
export function decodeCbor(bytes: Uint8Array): CborValue {
  const reader = new CborReader(bytes);
  const value = reader.read(0);
  if (reader.remaining !== 0) throw new CborError('trailing bytes after CBOR value');
  return value;
}
