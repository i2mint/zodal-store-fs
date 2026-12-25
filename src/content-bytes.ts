/**
 * What is stored for a content value: its bytes, or an error. A value that would be stored as something else, such as
 * a stream or a `Map`, whose JSON is `{}`, is refused, so that a write that succeeds has kept what it was given.
 */

import { types } from 'node:util';

/** Has `value` bytes to read: a `Blob` or `File`, of this realm or of a polyfill, or a `Response` or `Request`? */
const hasBytes = (value: object): value is { arrayBuffer(): Promise<ArrayBuffer> } =>
  typeof (value as { arrayBuffer?: unknown }).arrayBuffer === 'function';

/** A `Blob` or `File`: its bytes are there, and can be read again. Those of a `Response` may never come, and come once (one of node-fetch has a `size` too). */
const isBlobLike = (value: object): value is { arrayBuffer(): Promise<ArrayBuffer> } =>
  hasBytes(value) && typeof (value as { size?: unknown }).size === 'number' && typeof (value as { slice?: unknown }).slice === 'function';

/** An object literal, of any realm, or an array: what JSON is made for. */
function isPlain(value: object): boolean {
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

/** Does JSON lose `value`: a stream, a `Map`, a `Blob`..., or an object of a class that shows nothing of what it holds? */
const isLostInJson = (value: object): boolean =>
  hasBytes(value) || types.isMap(value) || types.isSet(value) || types.isPromise(value) || types.isAnyArrayBuffer(value) ||
  typeof (value as { pipe?: unknown }).pipe === 'function' || Symbol.asyncIterator in value ||
  (value instanceof Uint8Array && !types.isTypedArray(value)) || // a `Proxy` of one
  (!isPlain(value) && !types.isTypedArray(value) && !types.isBoxedPrimitive(value) && Object.keys(value).length === 0);

const nameOf = (value: unknown): string => (value === null || typeof value !== 'object' ? typeof value : value.constructor?.name ?? 'object');

/**
 * The bytes (or the text) to store for `value`, given for content field `field`: those of a string, a `Blob` or `File`,
 * an `ArrayBuffer` or a view of one; JSON for any other value that JSON can hold. Throws for the rest.
 */
async function contentBytes(field: string, value: unknown): Promise<string | Uint8Array> {
  if (typeof value === 'string') return value;
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (types.isAnyArrayBuffer(value)) return Buffer.from(value);
  if (typeof value === 'object' && value !== null && isBlobLike(value)) return Buffer.from(await value.arrayBuffer());

  const refuse = (what: unknown) => {
    throw new TypeError(`Field '${field}': ${nameOf(what)} cannot be stored as content; give a string, a Blob or File, an ArrayBuffer or typed array, or a value that JSON can hold (of a stream or a Response, the bytes)`);
  };
  const json = JSON.stringify(value, (_key, inner) => {
    if (typeof inner === 'object' && inner !== null && isLostInJson(inner)) refuse(inner);
    return inner;
  });
  if (json === undefined) refuse(value); // a function, a symbol, undefined
  return json;
}

/** {@link contentBytes} of each field. Call it before anything is written: one field that is refused keeps them all out. */
export async function bytesOfEach(content: Record<string, unknown>): Promise<[field: string, bytes: string | Uint8Array][]> {
  const out: [string, string | Uint8Array][] = [];
  for (const [field, value] of Object.entries(content)) out.push([field, await contentBytes(field, value)]);
  return out;
}
