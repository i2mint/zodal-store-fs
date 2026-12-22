import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBifurcatedProvider, createInMemoryProvider } from '@zodal/store';
import { createFsBlobProvider, createFsContentProvider } from '../src/index.js';

type Doc = { id: string; name?: string; body?: unknown; thumb?: unknown };

const noPermissionBits = process.platform === 'win32' || process.getuid?.() === 0;

/** Only "no such file" means "no content": any other failure let `ifAbsent` replace the content (zodal#211). */
describe('a file that cannot be read or deleted is not a missing one', () => {
  let dir: string;
  let store: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zodal-fs-'));
    store = join(dir, 's');
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const blobs = () => createFsBlobProvider<Doc>({ path: store, contentFields: ['body', 'thumb'] });
  const failure = (call: Promise<unknown>) => call.then(() => undefined, (err) => err);

  it('blob: a field that is not stored is left out, and one that cannot be read rejects', async () => {
    const p = blobs();
    expect(await p.getOne('1')).toEqual({ id: '1' }); // before the folder is made
    await p.create({ id: '1', thumb: 'small' });
    expect(Object.keys(await p.getOne('1'))).toEqual(['id', 'thumb']);
    mkdirSync(join(store, '1', 'body.bin')); // reading a folder fails, on every system
    const error = await failure(p.getOne('1'));
    expect(error).toBeInstanceOf(Error);
    expect(error.code).not.toBe('ENOENT');
  });

  it.skipIf(noPermissionBits)('blob: content that may not be read is reported by getOne and by a bifurcated provider', async () => {
    const p = blobs();
    await p.create({ id: '1', body: 'precious' });
    const file = join(store, '1', 'body.bin');
    chmodSync(file, 0o200); // may be written, not read: the case where an overwrite would succeed
    const both = createBifurcatedProvider<Doc>({
      metadataProvider: createInMemoryProvider([{ id: '1', name: 'a' }]) as any,
      contentProvider: p as any,
      contentFields: ['body', 'thumb'],
    });
    await expect(p.getOne('1')).rejects.toMatchObject({ code: 'EACCES' });
    await expect(both.getContent!('1', 'body')).rejects.toMatchObject({ code: 'EACCES' });
    await expect(both.headContent!('1', 'body')).rejects.toMatchObject({ code: 'EACCES' });
    await expect(both.setContent!('1', 'body', 'new', { ifAbsent: true })).rejects.toMatchObject({ code: 'EACCES' });
    chmodSync(file, 0o600);
    expect(readFileSync(file, 'utf-8')).toBe('precious');
    await both.setContent!('1', 'thumb', 'small', { ifAbsent: true }); // absent: written
    expect(String(await both.getContent!('1', 'thumb'))).toBe('small');
  });

  it('blob: getList says whether an id is held, and lists nothing', async () => {
    const p = blobs();
    const held = async (id: string) => (await p.getList({ filter: { field: 'id', operator: 'eq', value: id } })).total;
    expect(await held('1')).toBe(0);
    await p.create({ id: '1', thumb: 'small' });
    expect([await held('1'), await held('2')]).toEqual([1, 0]);
    expect((await p.getList({})).total).toBe(0);
    await expect(p.getList({ filter: { field: 'name', operator: 'eq', value: '1' } })).rejects.toThrow(/no filter but/);
  });

  it.skipIf(noPermissionBits)('blob: nor is it replaced when the bifurcated provider has another idField', async () => {
    const both = createBifurcatedProvider<any>({
      metadataProvider: createInMemoryProvider([{ slug: 'a' }], { idField: 'slug' } as any) as any,
      contentProvider: blobs() as any,
      contentFields: ['body'],
      idField: 'slug',
    });
    await both.setContent!('a', 'body', 'precious');
    const file = join(store, 'a', 'body.bin');
    chmodSync(file, 0o200);
    await expect(both.setContent!('a', 'body', 'new', { ifAbsent: true })).rejects.toMatchObject({ code: 'EACCES' });
    chmodSync(file, 0o600);
    expect(readFileSync(file, 'utf-8')).toBe('precious');
  });

  it('blob: a folder that goes while writes are under way is not made again', async () => {
    for (let n = 0; n < 40; n++) {
      const path = join(dir, `store${n}`);
      const p = createFsBlobProvider<Doc>({ path, contentFields: ['body'] });
      await p.create({ id: '1', body: 'text' });
      const writes = Array.from({ length: 8 }, (_, i) => failure(p.update(`w${i}`, { body: 'new' })));
      renameSync(path, join(dir, `moved${n}`));
      await Promise.all(writes);
      expect(existsSync(path)).toBe(false);
    }
  });

  it.skipIf(process.platform === 'win32')('a folder that cannot be made does not read as a missing item', async () => {
    symlinkSync(join(dir, 'gone', 'store'), store);
    const content = createFsContentProvider<Doc>({ path: store, contentFields: ['body'] });
    for (const call of [() => blobs().update('1', { body: 'new' }), () => content.create({ id: '1', name: 'a' })]) {
      const error = await failure(call());
      expect([error?.name, error.code, error.cause.code]).toEqual(['Error', undefined, 'ENOENT']);
    }
  });

  it('blob: when the folder is gone the store is out of reach, and is not made again', async () => {
    const p = blobs();
    await p.create({ id: '1', body: 'text' });
    const reader = blobs();
    await reader.getOne('1');
    renameSync(store, join(dir, 'moved'));
    for (const q of [p, reader]) {
      for (const call of [() => q.getOne('1'), () => q.create({ id: '1', body: 'new' }), () => q.update('1', { body: 'new' }), () => q.delete('1'), () => q.deleteMany(['1']), () => q.getList({})]) {
        const error = await failure(call());
        expect(error?.message).toMatch(/folder is gone/);
        expect([error.name, error.code]).toEqual(['Error', undefined]);
      }
    }
    expect(existsSync(store)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('blob: a write through a link into a folder that is gone does not read as a missing item', async () => {
    const p = blobs();
    await p.create({ id: '1', thumb: 'small' });
    symlinkSync(join(dir, 'gone', 'x.bin'), join(store, '1', 'body.bin'));
    const error = await failure(p.update('1', { body: 'new' }));
    expect([error.name, error.code, error.cause.code]).toEqual(['Error', undefined, 'ENOENT']);
  });

  it('blob: delete reports a file it cannot delete, after trying the others', async () => {
    const p = blobs();
    await p.delete('1'); // nothing stored: fine
    await p.create({ id: '1', thumb: 'small' });
    mkdirSync(join(store, '1', 'body.bin')); // unlink of a folder fails, on every system
    expect(await failure(p.delete('1'))).toBeInstanceOf(Error);
    expect(existsSync(join(store, '1', 'thumb.bin'))).toBe(false);
  });

  it.skipIf(noPermissionBits)('content: getList reports an item it cannot read, and passes over a folder and what is not JSON', async () => {
    const p = createFsContentProvider<Doc>({ path: store, contentFields: ['body'] });
    await p.create({ id: '1', name: 'a' });
    writeFileSync(join(store, 'notes.json'), 'not json');
    mkdirSync(join(store, 'folder.json'));
    expect((await p.getList({})).total).toBe(1);
    chmodSync(join(store, '1.json'), 0o200);
    await expect(p.getList({})).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('content: an item whose content cannot be deleted stays, and can be deleted later', async () => {
    const p = createFsContentProvider<Doc>({ path: store, contentFields: ['body', 'thumb'] });
    await p.create({ id: '1', name: 'a', thumb: 'small' });
    mkdirSync(join(store, '1.body.bin'));
    for (const call of [() => p.delete('1'), () => p.deleteMany(['1'])]) {
      expect(await failure(call())).toBeInstanceOf(Error);
      expect((await p.getOne('1')).name).toBe('a');
    }
    rmSync(join(store, '1.body.bin'), { recursive: true });
    writeFileSync(join(store, '1.body.bin'), 'text');
    await p.delete('1');
    expect(existsSync(join(store, '1.body.bin'))).toBe(false);
    await expect(p.getOne('1')).rejects.toMatchObject({ name: 'NotFound' });
  });
});
