/**
 * A file of the store is always whole, and calls made at once do not undo each other: overlapping writes, a
 * write that fails half way, and what a replaced file keeps (its link, its permissions).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import nodeFs, {
  existsSync,
  chmodSync, closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, promises, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DataProvider } from '@zodal/store';
import { createFsBlobProvider, createFsContentProvider, createFsProvider } from '../src/index.js';

type Row = { id: string; title?: string; done?: boolean; note?: string; body?: string };

const noPermissionBits = process.platform === 'win32' || process.getuid?.() === 0;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'zodal-fs-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const at = (name: string) => join(dir, name);
const stores: Record<string, (name?: string) => DataProvider<Row>> = {
  directory: (name = 's') => createFsProvider<Row>({ path: at(name) }),
  file: (name = 's') => createFsProvider<Row>({ path: at(`${name}.json`), mode: 'file' }),
  content: (name = 's') => createFsContentProvider<Row>({ path: at(name), contentFields: ['body'] }),
};
const blobs = (name = 's') => createFsBlobProvider<Row>({ path: at(name), contentFields: ['body'] });
const leftovers = (folder: string) => readdirSync(folder, { recursive: true }).map(String).filter((name) => name.includes('.tmp'));

describe.each(Object.entries(stores))('%s: calls made at once', (_name, make) => {
  it('two updates of one item both count', async () => {
    for (let n = 0; n < 30; n++) {
      const p = make(`s${n}`);
      await p.create({ id: 'a', title: 'old', done: false });
      await Promise.all([p.update('a', { title: 'new' }), p.update('a', { done: true })]);
      expect(await p.getOne('a')).toMatchObject({ title: 'new', done: true });
    }
  });

  it('a long and a short save leave the last one, whole, and a list always has every item', async () => {
    const p = make();
    for (const id of ['a', 'b', 'c']) await p.create({ id, note: 'start' });
    for (let n = 0; n < 60; n++) {
      const [, , { total }] = await Promise.all([p.update('a', { note: 'L'.repeat(3000) }), p.update('a', { note: 'short' }), p.getList({})]);
      expect(total).toBe(3);
      expect((await p.getOne('a')).note).toBe('short');
    }
    expect(leftovers(dir)).toEqual([]);
  });

  it('of two creates of one id, one is refused', async () => {
    for (let n = 0; n < 30; n++) {
      const p = make(`s${n}`);
      const results = await Promise.allSettled([p.create({ id: 'a', title: 'one' }), p.create({ id: 'a', title: 'two' })]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
      expect((await p.getOne('a')).title).toBe('one');
    }
  });

  it('an item deleted while it is saved stays deleted', async () => {
    for (let n = 0; n < 30; n++) {
      const p = make(`s${n}`);
      await p.create({ id: 'a', title: 'old' });
      const [, deleted] = await Promise.allSettled([p.update('a', { title: 'new' }), p.delete('a'), p.updateMany(['a'], { done: true })]);
      expect(deleted!.status).toBe('fulfilled');
      expect((await p.getList({})).total).toBe(0);
    }
  });

  it('a call that fails does not stop the ones after it', async () => {
    const p = make();
    const [missing, made] = await Promise.allSettled([p.update('x', { title: 'b' }), p.create({ id: 'a' })]);
    expect([missing.status, made.status]).toEqual(['rejected', 'fulfilled']);
  });

  it('a call writes what it was given, also when the caller changes it afterwards', async () => {
    const p = make();
    await p.create({ id: 'a' });
    await p.create({ id: 'b' });
    const [data, ids] = [{ title: 'given' }, ['a']];
    const calls = [p.update('a', { done: true }), p.updateMany(ids, data)];
    data.title = 'changed';
    ids.push('b');
    await Promise.all(calls);
    expect((await p.getOne('a')).title).toBe('given');
    expect((await p.getOne('b')).title).toBeUndefined();
  });
});

describe('arguments', () => {
  it('content: an id that a class computes is used', async () => {
    class Doc { title = 'a'; get id() { return 'doc1'; } }
    const p = stores.content!();
    expect((await p.create(new Doc())).id).toBe('doc1');
    await expect(p.create(new Doc())).rejects.toThrow('Item already exists: doc1');
  });

  it.each(Object.entries(stores))('%s: arguments that are none reject, and store nothing', async (name, make) => {
    const p = make() as any;
    await p.create({ id: 'a', title: 'old' });
    const calls = [() => p.update('a', null), () => p.updateMany(undefined, {})];
    if (name !== 'file') calls.push(() => p.deleteMany(null)); // there it deletes nothing
    if (name === 'content') calls.push(() => p.create(null), () => p.updateMany(['a'], null));
    for (const call of calls) await expect(call()).rejects.toThrow(TypeError); // and does not throw at once
    expect((await p.getList({})).data).toMatchObject([{ id: 'a', title: 'old' }]);
  });

  it('blob: a write with no content does nothing, whatever the id', async () => {
    const p = blobs();
    expect(await p.create({ id: 'posts/hello', title: 'a' })).toEqual({ id: 'posts/hello' });
    expect(await p.update('posts/hello', { title: 'a' })).toEqual({ id: 'posts/hello' });
  });
});

describe('content written at once', () => {
  const [long, short] = ['A'.repeat(400_000), 'b'.repeat(100_000)];

  it.each(['content', 'blob'] as const)('%s: the last of two contents stays, whole', async (kind) => {
    const p = kind === 'content' ? stores.content!() : blobs();
    await p.create({ id: 'a' });
    const file = kind === 'content' ? at('s/a.body.bin') : at('s/a/body.bin');
    for (let n = 0; n < 20; n++) {
      await Promise.all([p.update('a', { body: long }), p.update('a', { body: short })]);
      expect(readFileSync(file, 'utf-8') === short).toBe(true);
    }
    expect(leftovers(dir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('blob: deletes an item in a folder that may not be listed', async () => {
    const p = blobs();
    await p.create({ id: 'a', body: short });
    const folder = join(at('s'), 'a');
    chmodSync(folder, 0o333);
    await p.delete('a');
    expect(existsSync(folder)).toBe(false);
  });

  it('blob: content still being written when its item is deleted goes too', async () => {
    const p = blobs();
    await p.create({ id: 'a', body: short });
    await Promise.all([p.update('a', { body: long }), p.delete('a')]);
    expect(await p.getOne('a')).toEqual({ id: 'a' });
    expect(readdirSync(at('s'))).toEqual([]);
  });

  it('blob: what a stopped process was writing goes with the item', async () => {
    const p = blobs();
    await p.create({ id: 'a', body: short });
    writeFileSync(at('s/a/.zodal-1b4e28ba-2fa1-11d2-883f-0016d3cca427.tmp'), 'half');
    await p.delete('a');
    expect(readdirSync(at('s'))).toEqual([]);
  });

  it('content: two copies of the package share the turns', async () => {
    vi.resetModules();
    const other = await import('../src/index.js');
    expect(other.createFsContentProvider).not.toBe(createFsContentProvider);
    const [p, q] = [stores.content!(), other.createFsContentProvider<Row>({ path: at('s'), contentFields: ['body'] })];
    for (let n = 0; n < 20; n++) {
      await p.create({ id: `a${n}` });
      await Promise.all([p.update(`a${n}`, { title: 'new' }), q.update(`a${n}`, { done: true })]);
      expect(await p.getOne(`a${n}`)).toMatchObject({ title: 'new', done: true });
    }
  });

  it.skipIf(process.platform === 'win32')('content: providers of one folder, one of them through a link, share the turns', async () => {
    mkdirSync(at('real'));
    symlinkSync('real', at('alias'));
    for (let n = 0; n < 30; n++) {
      const [p, q] = [stores.content!(`real/s${n}`), stores.content!(`alias/s${n}`)]; // no folder s{n} yet
      const made = await Promise.allSettled([p.create({ id: 'a' }), q.create({ id: 'a' })]);
      expect(made.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
      await Promise.all([p.update('a', { title: 'new' }), q.update('a', { done: true })]);
      expect(await p.getOne('a')).toMatchObject({ title: 'new', done: true });
    }
  });
});

describe('a write that fails half way leaves what was there', () => {
  /** Every write of a file stops half way, as on a full disk. */
  const plain = { sync: nodeFs.writeFileSync, async: promises.writeFile };
  const full = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  const half = (content: string | Uint8Array) => content.slice(0, content.length / 2);
  function fillDisk(): void {
    nodeFs.writeFileSync = ((path: string, content: string, options: any) => { plain.sync(path, half(content), options); throw full(); }) as any;
    promises.writeFile = (async (path: string, content: string, options: any) => { await plain.async(path, half(content), options); throw full(); }) as any;
    syncBuiltinESMExports();
  }
  function restore(): void {
    nodeFs.writeFileSync = plain.sync;
    promises.writeFile = plain.async;
    syncBuiltinESMExports();
  }
  afterEach(restore);

  it.each([...Object.entries(stores), ['blob', blobs] as const])('%s', async (_name, make) => {
    const p = make();
    await p.create({ id: 'a', title: 'precious', body: 'precious' });
    const files = () => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => [f.name, readFileSync(join(f.parentPath, f.name), 'utf-8')]).sort();
    const before = files();
    fillDisk();
    const calls = [() => p.update('a', { title: 'new' }), () => p.update('a', { body: 'new' }), () => p.create({ id: 'b', title: 'b', body: 'b' })];
    const errors = [];
    for (const call of calls) errors.push(await call().then(() => undefined, (err) => err.code));
    restore();
    expect(errors).toEqual([_name === 'blob' ? undefined : 'ENOSPC', 'ENOSPC', 'ENOSPC']);
    expect(files()).toEqual(before);
  });
});

describe('what a replaced file keeps', () => {
  const each = { ...stores, blob: blobs };
  const fileOf = { directory: 's/a.json', file: 's.json', content: 's/a.json', blob: 's/a/body.bin' };
  const cases = Object.keys(fileOf) as (keyof typeof fileOf)[];
  const change = { title: 'new', body: 'new' };

  it.skipIf(process.platform === 'win32').each(cases)('%s: a reader that has the old file open reads it to its end', async (name) => {
    const p = each[name]();
    await p.create({ id: 'a', title: 'old', body: 'old' });
    const before = readFileSync(at(fileOf[name]), 'utf-8');
    const open = openSync(at(fileOf[name]), 'r');
    await p.update('a', change);
    expect(readFileSync(open, 'utf-8')).toBe(before);
    closeSync(open);
    expect(readFileSync(at(fileOf[name]), 'utf-8')).toContain('new');
  });

  it.skipIf(noPermissionBits).each(cases)('%s: its permissions; and one that may not be written is not', async (name) => {
    const p = each[name]();
    await p.create({ id: 'a', title: 'old', body: 'old' });
    const file = at(fileOf[name]);
    for (const mode of [0o600, 0o666]) { // 0o666: more than most umasks give a new file
      chmodSync(file, mode);
      await p.update('a', change);
      expect(statSync(file).mode & 0o777).toBe(mode);
    }
    chmodSync(file, 0o444);
    const before = readFileSync(file, 'utf-8');
    await expect(p.update('a', { title: 'newer', body: 'newer' })).rejects.toMatchObject({ code: 'EACCES' });
    expect(readFileSync(file, 'utf-8')).toBe(before);
  });

  it.skipIf(process.platform === 'win32').each(cases)('%s: a link stays a link, to a file that is there or not', async (name) => {
    const p = each[name]();
    await p.create({ id: 'a', title: 'old', body: 'old' });
    const file = at(fileOf[name]);
    mkdirSync(at('g/phys'), { recursive: true });
    symlinkSync('g/phys', at('alias'));
    const target = at('g/target');
    linkSync(file, target);
    rmSync(file);
    symlinkSync(`${dir}/alias/../target`, file); // g/target, not target here
    await p.update('a', change);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf-8')).toContain('new');
    if (name === 'blob' || name === 'file') { // the others read the item first
      rmSync(target);
      await (name === 'blob' ? p.update('a', change) : p.create({ id: 'a', ...change }));
      expect(lstatSync(file).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, 'utf-8')).toContain('new');
    }
    expect(readdirSync(dir).sort()).toEqual(['alias', 'g', name === 'file' ? 's.json' : 's']);
    expect(readdirSync(at('g')).sort()).toEqual(['phys', 'target']);
  });

  it.skipIf(noPermissionBits).each(cases)('%s: a folder that takes no second file: written in place', async (name) => {
    const p = each[name]();
    await p.create({ id: 'a', title: 'old', body: 'old' });
    const file = at(fileOf[name]);
    chmodSync(join(file, '..'), 0o555);
    try {
      await p.update('a', change);
      expect(readFileSync(file, 'utf-8')).toContain('new');
    } finally {
      chmodSync(join(file, '..'), 0o755);
    }
  });

  it.each(cases)('%s: a file that cannot be replaced, such as a mounted one: written in place', async (name) => {
    const p = each[name]();
    await p.create({ id: 'a', title: 'old', body: 'old' });
    const rename = nodeFs.renameSync;
    nodeFs.renameSync = () => { throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' }); };
    syncBuiltinESMExports();
    try {
      await p.update('a', change);
    } finally {
      nodeFs.renameSync = rename;
      syncBuiltinESMExports();
    }
    expect(readFileSync(at(fileOf[name]), 'utf-8')).toContain('new');
    expect(leftovers(dir)).toEqual([]);
  });

  it('content: a file named as another store would name it is not taken for an item', async () => {
    const p = stores.content!();
    await p.create({ id: 'a' });
    writeFileSync(at('s/.zodal-left-by-a-crash.tmp'), '{"id":"x"}');
    expect((await p.getList({})).total).toBe(1);
    expect((await stores.directory!().getList({})).total).toBe(1);
  });
});
