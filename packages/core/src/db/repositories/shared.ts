import type { SQLOutputValue } from 'node:sqlite';

export type SqlRow = Record<string, SQLOutputValue>;

export function asString(value: SQLOutputValue, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Expected string for column "${field}", got ${typeof value}`);
  }
  return value;
}

export function asNullableString(value: SQLOutputValue, field: string): string | null {
  if (value === null) {
    return null;
  }
  return asString(value, field);
}

export function asNumber(value: SQLOutputValue, field: string): number {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  throw new Error(`Expected number for column "${field}", got ${typeof value}`);
}

export function asNullableNumber(value: SQLOutputValue, field: string): number | null {
  if (value === null) {
    return null;
  }
  return asNumber(value, field);
}

export function asBoolean(value: SQLOutputValue, field: string): boolean {
  return asNumber(value, field) !== 0;
}

export function parseJsonColumn<T>(value: SQLOutputValue, field: string): T {
  const raw = asString(value, field);
  return JSON.parse(raw) as T;
}

/** Encodes a Float32Array into a little-endian byte array suitable for SQLite BLOB storage. */
export function encodeFloat32LittleEndian(vector: Float32Array): Uint8Array {
  const bytes = new Uint8Array(vector.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < vector.length; i += 1) {
    view.setFloat32(i * 4, vector[i]!, true);
  }
  return bytes;
}

/** Decodes a SQLite BLOB Uint8Array back into a Float32Array using explicit little-endian reads. */
export function decodeFloat32LittleEndian(blob: SQLOutputValue, dims: number): Float32Array {
  if (!(blob instanceof Uint8Array)) {
    throw new Error(`Expected Uint8Array BLOB for embedding vector, got ${typeof blob}`);
  }
  const expectedBytes = dims * 4;
  if (blob.byteLength !== expectedBytes) {
    throw new Error(
      `Corrupt embedding vector BLOB: expected ${expectedBytes} bytes for dims=${dims}, got ${blob.byteLength}`,
    );
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const result = new Float32Array(dims);
  for (let i = 0; i < dims; i += 1) {
    result[i] = view.getFloat32(i * 4, true);
  }
  return result;
}

/**
 * Converts an arbitrary natural-language query into a safe FTS5 MATCH expression.
 * Each word token is double-quoted and joined with OR so BM25 ranks multi-term matches highest
 * without ever raising an FTS5 syntax error on punctuation or reserved keywords.
 */
export function buildSafeFtsQuery(rawQuery: string): string | null {
  const tokens = rawQuery.match(/[\p{L}\p{N}_]+/gu);
  if (!tokens || tokens.length === 0) {
    return null;
  }
  const uniqueTokens = [...new Set(tokens)];
  return uniqueTokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' OR ');
}
