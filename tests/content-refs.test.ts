/**
 * An item that is read and written back keeps its content. `getOne` gives a content field as a
 * `ContentRef`: the item's own reference in a write means "unchanged", any other is refused, and
 * nothing is written then. Also the content contract of `@zodal/store/testing`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentContract, type ContractRow } from '@zodal/store/testing';
import { createFsBlobProvider, createFsContentProvider } from '../src/index.js';

let path: string;
beforeEach(() => {
  path = mkdtempSync(join(tmpdir(), 'zodal-fs-refs-'));
});
afterEach(() => rmSync(path, { recursive: true, force: true }));

const ref = (itemId: string, field = 'body') => ({ _tag: 'ContentRef' as const, field, itemId });
const text = async (p: any, id: string, field = 'body') => String(await p.getContent(id, field));

describe('content provider: a reference in a write', () => {
  const make = async () => {
    const p = createFsContentProvider<any>({ path, contentFields: ['body', 'cover'] });
    await p.create({ id: 'a', title: 'A', body: 'body of a', cover: 'cover of a' });
    await p.create({ id: 'b', title: 'B', body: 'body of b' });
    return p;
  };

  it('an item read, changed and written back keeps its content', async () => {
    const p = await make();
    await p.update('a', { ...(await p.getOne('a')), title: 'Changed' });
    expect((await p.getOne('a')).title).toBe('Changed');
    expect(await text(p, 'a')).toBe('body of a');
    expect(await text(p, 'a', 'cover')).toBe('cover of a');
  });

  it('new content beside an own reference is written', async () => {
    const p = await make();
    await p.update('a', { ...(await p.getOne('a')), body: 'new body' });
    expect(await text(p, 'a')).toBe('new body');
    expect(await text(p, 'a', 'cover')).toBe('cover of a');
  });

  it.each([
    ['another item', ref('b')],
    ['another field', ref('a', 'cover')],
  ])('update refuses a reference to the content of %s, and writes nothing', async (_, foreign) => {
    const p = await make();
    await expect(p.update('a', { title: 'Changed', cover: 'new', body: foreign })).rejects.toThrow(/reference/);
    expect((await p.getOne('a')).title).toBe('A');
    expect(await text(p, 'a')).toBe('body of a');
    expect(await text(p, 'a', 'cover')).toBe('cover of a');
  });

  it('updateMany refuses a reference that belongs to one of the items, before any is written', async () => {
    const p = await make();
    await expect(p.updateMany(['a', 'b'], { title: 'Changed', body: ref('a') })).rejects.toThrow(/reference/);
    expect((await p.getList({})).data.map((x: any) => x.title).sort()).toEqual(['A', 'B']);
    expect(await text(p, 'b')).toBe('body of b');
  });

  it('updateMany skips an id with no item, also beside a reference', async () => {
    const p = await make();
    await p.updateMany(['a', 'gone'], { title: 'Changed', body: ref('a') });
    expect((await p.getOne('a')).title).toBe('Changed');
    expect(await text(p, 'a')).toBe('body of a');
  });

  it('create refuses a reference, its own id included, and leaves no item', async () => {
    const p = await make();
    for (const itemId of ['a', 'c']) await expect(p.create({ id: 'c', title: 'C', body: ref(itemId) })).rejects.toThrow(/reference/);
    await expect(p.getOne('c')).rejects.toMatchObject({ name: 'NotFound' });
    expect(readdirSync(path).filter((name) => name.startsWith('c'))).toEqual([]);
  });

  it('setContent takes an own reference as "unchanged" and refuses another', async () => {
    const p = await make();
    expect(await p.setContent!('a', 'body', ref('a'))).toEqual(ref('a'));
    expect(await text(p, 'a')).toBe('body of a');
    await expect(p.setContent!('a', 'body', ref('b'))).rejects.toThrow(/reference/);
    expect(await text(p, 'a')).toBe('body of a');
  });
});

describe('blob provider: a reference in a write', () => {
  const stored = (id: string) => readFileSync(join(path, id, 'body.bin'), 'utf-8');
  const make = async () => {
    const p = createFsBlobProvider<any>({ path, contentFields: ['body', 'cover'] });
    await p.create({ id: 'a', body: 'body of a' });
    await p.create({ id: 'b', body: 'body of b' });
    return p;
  };

  it('leaves the content as it is for its own, and refuses any other', async () => {
    const p = await make();
    await p.update('a', { body: ref('a') });
    expect(stored('a')).toBe('body of a');
    await expect(p.update('a', { cover: 'new', body: ref('b') })).rejects.toThrow(/reference/);
    await expect(p.updateMany(['a', 'b'], { body: ref('a') })).rejects.toThrow(/reference/);
    await expect(p.create({ id: 'c', cover: 'new', body: ref('c') })).rejects.toThrow(/reference/);
    expect([stored('a'), stored('b')]).toEqual(['body of a', 'body of b']);
    expect(readdirSync(path).sort()).toEqual(['a', 'b']);
    expect(readdirSync(join(path, 'a'))).toEqual(['body.bin']);
  });
});

const folders: string[] = [];
const cases = await contentContract({
  make: async (seed) => {
    const folder = mkdtempSync(join(tmpdir(), 'zodal-fs-content-'));
    folders.push(folder);
    const p = createFsContentProvider<ContractRow>({ path: folder, contentFields: ['body'] });
    for (const row of seed) await p.create(row);
    return p;
  },
  dispose: () => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  },
});
describe('content provider: content contract', () => {
  for (const c of cases) (c.skip ? it.skip : it)(c.name, c.run);
});
