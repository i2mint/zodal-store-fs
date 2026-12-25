/** A content value is stored as its bytes or as JSON that holds it, or the write rejects and changes nothing. */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createBifurcatedProvider, createInMemoryProvider } from '@zodal/store';
import type { DataProvider } from '@zodal/store';
import { createFsBlobProvider, createFsContentProvider } from '../src/index.js';

type Doc = { id: string; name?: string; body?: unknown; thumb?: unknown };

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'zodal-fs-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const options = () => ({ path: join(dir, 's'), contentFields: ['body', 'thumb'] });
const providers: Record<string, () => DataProvider<Doc>> = {
  content: () => createFsContentProvider<Doc>(options()),
  blob: () => createFsBlobProvider<Doc>(options()),
  bifurcated: () => createBifurcatedProvider<Doc>({
    metadataProvider: createInMemoryProvider<Doc>([]) as any, contentProvider: createFsBlobProvider<Doc>(options()) as any, contentFields: ['body', 'thumb'],
  }),
};

/** Every file under the store, with what is in it. */
const files = () => Object.fromEntries(readdirSync(join(dir, 's'), { recursive: true, withFileTypes: true })
  .filter((f) => f.isFile()).map((f) => [join(f.parentPath, f.name), readFileSync(join(f.parentPath, f.name))]));
const stored = (field = 'body') => Object.entries(files()).find(([name]) => name.endsWith(`${field}.bin`))?.[1];

const bytes = Uint8Array.from([0, 255, 1, 128, 37, 80]);
const kept: Record<string, [value: () => unknown, stored: Uint8Array | string]> = {
  Blob: [() => new Blob([bytes]), bytes],
  File: [() => new File([bytes], 'a.pdf', { type: 'application/pdf' }), bytes],
  'an empty Blob': [() => new Blob([]), ''],
  ArrayBuffer: [() => bytes.slice().buffer, bytes],
  SharedArrayBuffer: [() => { const b = new SharedArrayBuffer(6); new Uint8Array(b).set(bytes); return b; }, bytes],
  Buffer: [() => Buffer.from(bytes), bytes],
  'a DataView of a part': [() => new DataView(bytes.slice().buffer, 1, 3), bytes.slice(1, 4)],
  Float32Array: [() => new Float32Array([1, 2]), new Uint8Array(new Float32Array([1, 2]).buffer)],
  string: [() => 'é', 'é'],
  'an empty string': [() => '', ''],
  'an object': [() => ({ a: [1, { b: new Date(0) }], e: {}, f: [] }), '{"a":[1,{"b":"1970-01-01T00:00:00.000Z"}],"e":{},"f":[]}'],
  'an instance with fields': [() => new (class Note { text = 'x'; })(), '{"text":"x"}'],
  'an object without a prototype': [() => Object.create(null), '{}'],
  'a typed array inside JSON': [() => ({ v: new Uint8Array([7]), none: new Uint8Array() }), '{"v":{"0":7},"none":{}}'],
  'boxed values': [() => [new Number(5), new Boolean(false), new String('')], '[5,false,""]'],
  null: [() => null, 'null'],
  'a number': [() => 0, '0'],
};
const refused: Record<string, () => unknown> = {
  ReadableStream: () => new Blob(['x']).stream(),
  'a Node stream': () => Readable.from(['x']),
  Map: () => new Map([['a', 1]]),
  Set: () => new Set([1]),
  Promise: () => Promise.resolve('x'),
  'a function': () => () => 'x',
  'a symbol': () => Symbol('x'),
  'a File inside an object': () => ({ files: [new File(['x'], 'a')] }),
  'an ArrayBuffer inside an object': () => ({ data: new ArrayBuffer(3) }),
  'a circle': () => { const a: any = {}; a.a = a; return a; },
  Response: () => new Response('x'),
  'a Response of node-fetch': () => ({ size: 0, arrayBuffer: () => new Promise(() => {}) }),
  'a Response whose body never comes': () => new Response(new ReadableStream()),
  'a File with fields of its own, inside an object': () => ({ files: [Object.assign(new File(['x'], 'a'), { path: './a' })] }),
  'a Map with a field of its own': () => Object.assign(new Map([['a', 1]]), { size_: 1 }),
  'a Proxy of a typed array': () => new Proxy(new Uint8Array([65]), {}),
  'an instance that shows nothing': () => new (class Box { #x = 1; get x() { return this.#x; } })(),
  'a Blob that cannot be read': () => Object.assign(new Blob(['x']), { arrayBuffer: () => Promise.reject(new TypeError('gone')) }),
};

describe.each(Object.entries(providers))('%s', (name, make) => {
  it.each(Object.entries(kept))('keeps %s', async (_what, [value, expected]) => {
    const p = make();
    await p.create({ id: 'a', body: value() });
    expect(stored()).toEqual(Buffer.from(expected as any));
    await p.update('a', { body: 'other' });
    await p.update('a', { body: value() });
    expect(stored()).toEqual(Buffer.from(expected as any));
    if (!p.setContent) return;
    await p.setContent('a', 'body', 'other');
    await p.setContent('a', 'body', value());
    expect(Buffer.from(await p.getContent!('a', 'body') as any)).toEqual(Buffer.from(expected as any));
  });

  it.each(Object.entries(refused))('refuses %s, and changes nothing', async (_what, value) => {
    const p = make();
    for (const id of ['a', 'c', 'd']) await p.create({ id, name: id, body: 'precious', thumb: 'small' });
    const before = files();
    const calls = [() => p.create({ id: 'b', name: 'b', thumb: 'first', body: value() }), ...(name === 'bifurcated' ? [] : [
      () => p.update('a', { name: 'new', thumb: 'new', body: value() }), () => p.updateMany(['a', 'c', 'd'], { name: 'new', thumb: 'new', body: value() })])];
    if (p.setContent) calls.push(() => p.setContent!('a', 'body', value()) as any);
    for (const call of calls) await expect(call()).rejects.toThrow(TypeError);
    if (name !== 'bifurcated') await p.update('d', { thumb: 'small' }); // comes after what the calls before may still be writing
    expect(files()).toEqual(before);
  });
});

it.each(['content', 'blob'])('%s: updateMany reads a value once, and gives it to every item', async (name) => {
  const p = providers[name]!();
  for (const id of ['a', 'b', 'c']) await p.create({ id, body: 'old' });
  let reads = 0;
  const once = Object.assign(new Blob(['new']), { arrayBuffer: async () => { reads++; return new TextEncoder().encode('new').buffer; } });
  expect((await p.updateMany(['a', 'b', 'c'], { body: once })).map(({ id }) => id)).toEqual(['a', 'b', 'c']);
  expect([reads, ...Object.entries(files()).filter(([file]) => file.endsWith('.bin')).map(([, text]) => String(text))]).toEqual([1, 'new', 'new', 'new']);
});

it.each(['content', 'blob'])('%s: a value refused while an earlier write is under way rejects its own call only', async (name) => {
  const p = providers[name]!();
  await p.create({ id: 'a' });
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', note);
  try {
    const ids = ['a'];
    const calls = [p.update('a', { body: Buffer.alloc(5_000_000) }), p.update('a', { body: new Map() }), p.updateMany(ids, { body: 'last' })];
    ids[0] = 'z';
    const results = await Promise.allSettled(calls);
    await new Promise((done) => { setTimeout(done, 20); });
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect((results[2] as any).value).toMatchObject([{ id: 'a' }]);
  } finally {
    process.off('unhandledRejection', note);
  }
  expect(unhandled).toEqual([]);
  expect(String(stored())).toBe('last');
});

it('content: an id that is not usable, taken or unknown is said before the value is read', async () => {
  const p = providers.content!();
  await p.create({ id: 'a' });
  const body = new Map();
  await expect(p.update('../x', { body })).rejects.toThrow('Unsafe id');
  await expect(p.update('b', { body })).rejects.toThrow('not found');
  await expect(p.create({ id: 'a', body })).rejects.toThrow('already exists');
});

it('content: setContent refuses undefined', async () => {
  const p = providers.content!();
  await p.create({ id: 'a', body: 'precious' });
  await expect(p.setContent!('a', 'body', undefined)).rejects.toThrow("Field 'body': undefined cannot be stored as content");
  expect(String(stored())).toBe('precious');
});

it.each(['content', 'blob'])('%s: a File and then a string, given at once: the string stays', async (name) => {
  const p = providers[name]!();
  await p.create({ id: 'a' });
  await Promise.all([p.update('a', { body: new File([new Uint8Array(300_000)], 'a') }), p.update('a', { body: 'last' })]);
  expect(String(stored())).toBe('last');
});
