import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFsContentProvider, createFsProvider } from '../src/index.js';

type Row = { id: string; name: string; body?: string };

/** `isNotFound` of @zodal/store 0.3.0 knows the error by its name (zodal#183). */
describe('a missing item rejects with NotFound', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'zodal-fs-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const providers = {
    directory: () => createFsProvider<Row>({ path: join(dir, 's') }),
    file: () => createFsProvider<Row>({ path: join(dir, 's.json'), mode: 'file' }),
    content: () => createFsContentProvider<Row>({ path: join(dir, 's'), contentFields: ['body'] } as any),
  };

  it.each(Object.entries(providers))('%s: getOne, update, delete', async (_name, make) => {
    const p = make();
    const expected = { name: 'NotFound', id: 'x', message: 'Item not found: x' };
    for (const call of [() => p.getOne('x'), () => p.update('x', { name: 'b' }), () => p.delete('x')]) {
      await expect(call()).rejects.toMatchObject(expected);
    }
    await p.create({ id: '1', name: 'a' });
    expect((await p.updateMany(['x', '1'], { name: 'b' })).map((r) => r.id)).toEqual(['1']);
    await p.deleteMany(['x', '1']);
    expect((await p.getList({})).total).toBe(0);
  });

  it.each(['directory', 'file', 'content'] as const)('%s: when the folder is gone the store is out of reach, not empty', async (name) => {
    mkdirSync(join(dir, 'share'));
    const path = join(dir, 'share', name === 'file' ? 's.json' : 's');
    const p = name === 'content' ? createFsContentProvider<Row>({ path, contentFields: ['body'] } as any) : createFsProvider<Row>({ path, mode: name });
    await p.create({ id: '1', name: 'a' });
    renameSync(join(dir, 'share'), join(dir, 'moved'));
    const calls = [() => p.getList({}), () => p.create({ id: '1', name: 'new' }), () => p.create({ name: 'new' }), () => p.getOne('1'), () => p.update('1', { name: 'b' }), () => p.updateMany(['1'], { name: 'b' }), () => p.delete('1'), () => p.deleteMany(['1']), ...(p.upsert ? [() => p.upsert!({ id: '1', name: 'u' })] : []), ...(p.getContent ? [() => p.getContent!('1', 'body')] : [])];
    for (const call of calls) {
      const error = await call().then(() => undefined, (err) => err);
      expect(error?.message).toMatch(/folder is gone/);
      expect([error.name, error.code, error.cause.code]).toEqual(['Error', undefined, 'ENOENT']); // nothing reads it as "no such item"
    }
    renameSync(join(dir, 'moved'), join(dir, 'share'));
    expect((await p.getOne('1')).name).toBe('a');
  });

  it('file: a corrupt or unreadable file is not an empty store, and is never replaced', async () => {
    const p = providers.file();
    const path = join(dir, 's.json');
    const damaged = '[{"id":"1","name":"precious"},{"id":"2"';
    writeFileSync(path, damaged);
    for (const call of [() => p.getOne('1'), () => p.delete('1'), () => p.updateMany(['1'], {}), () => p.deleteMany(['1']), () => p.create({ id: '1', name: 'new' }), () => p.getList({})]) {
      await expect(call()).rejects.toThrow(SyntaxError);
    }
    expect(readFileSync(path, 'utf-8')).toBe(damaged);
    writeFileSync(path, ''); // no content at all is no items
    expect((await p.getList({})).total).toBe(0);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a folder it may not read is an error for bulk calls too', async () => {
    for (const make of [providers.directory, providers.content]) {
      const p = make();
      await p.create({ id: '1', name: 'a' });
      chmodSync(join(dir, 's'), 0o000);
      try {
        for (const call of [() => p.getOne('1'), () => p.updateMany(['1'], { name: 'b' }), () => p.deleteMany(['1'])]) {
          await expect(call()).rejects.toMatchObject({ code: 'EACCES' });
        }
      } finally {
        chmodSync(join(dir, 's'), 0o755);
      }
      await p.delete('1');
    }
  });

  it('content: first calls made at once all succeed, though one of them makes the folder', async () => {
    for (let n = 0; n < 150; n++) {
      const p = createFsContentProvider<Row>({ path: join(dir, `store${n}`), contentFields: ['body'] } as any);
      await Promise.all([p.getList({}), ...Array.from({ length: 10 }, (_, i) => p.create({ id: String(i), name: 'a' })), p.getList({})]);
      expect((await p.getList({})).total).toBe(10);
    }
  }, 60_000); // about 2 s of file writes, more than the default 5 s on a busy machine

  it('content: reading content is having seen the folder', async () => {
    const path = join(dir, 's');
    await createFsContentProvider<Row>({ path, contentFields: ['body'] } as any).create({ id: '1', name: 'a', body: 'text' } as any);
    const p = createFsContentProvider<Row>({ path, contentFields: ['body'] } as any);
    await p.getContent!('1', 'body');
    renameSync(path, join(dir, 'moved'));
    await expect(p.create({ id: '1', name: 'new' })).rejects.toThrow(/folder is gone/);
    expect(existsSync(path)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('links: one to nothing is no item and is left alone; a store file whose target folder is gone is out of reach', async () => {
    const p = providers.directory();
    symlinkSync(join(dir, 'nothing'), join(dir, 's', '1.json'));
    await expect(p.delete('1')).rejects.toMatchObject({ name: 'NotFound' });
    await p.deleteMany(['1']);
    expect((await p.getList({})).total).toBe(0);
    expect(lstatSync(join(dir, 's', '1.json')).isSymbolicLink()).toBe(true);
    const content = providers.content();
    writeFileSync(join(dir, 's', '1.body.bin'), 'kept');
    await expect(content.delete('1')).rejects.toMatchObject({ name: 'NotFound' });
    expect(readFileSync(join(dir, 's', '1.body.bin'), 'utf-8')).toBe('kept');
    symlinkSync(join(dir, 'gone', 'x.json'), join(dir, 's', '2.json'));
    const write = await p.create({ id: '2', name: 'a' }).then(() => undefined, (e) => e);
    expect([write.name, write.code, write.cause.code]).toEqual(['Error', undefined, 'ENOENT']);

    mkdirSync(join(dir, 'real'));
    writeFileSync(join(dir, 'real', 'data.json'), '[{"id":"1","name":"a"}]');
    symlinkSync(join('real', 'data.json'), join(dir, 'link.json'));
    const file = createFsProvider<Row>({ path: join(dir, 'link.json'), mode: 'file' });
    expect((await file.getOne('1')).name).toBe('a');
    renameSync(join(dir, 'real', 'data.json'), join(dir, 'kept.json'));
    expect((await file.getList({})).total).toBe(0); // the file alone was removed
    renameSync(join(dir, 'real'), join(dir, 'moved'));
    await expect(file.getList({})).rejects.toThrow(/folder is gone/);
  });

  it.skipIf(process.platform === 'win32')('links to links, and a link read through a linked folder, lead to the real folder', async () => {
    mkdirSync(join(dir, 'g', 'x', 'phys'), { recursive: true });
    mkdirSync(join(dir, 'g', 'x', 'real'));
    symlinkSync(join('g', 'x', 'phys'), join(dir, 'alias'));
    symlinkSync(join('..', 'real', 'data.json'), join(dir, 'g', 'x', 'phys', 'two.json'));
    symlinkSync('two.json', join(dir, 'g', 'x', 'phys', 'one.json'));
    writeFileSync(join(dir, 'g', 'x', 'real', 'data.json'), '[]');
    const p = createFsProvider<Row>({ path: join(dir, 'alias', 'one.json'), mode: 'file' });
    renameSync(join(dir, 'g', 'x', 'real', 'data.json'), join(dir, 'kept.json'));
    expect((await p.getList({})).total).toBe(0);
    await p.create({ id: '1', name: 'a' });
    renameSync(join(dir, 'g', 'x', 'real'), join(dir, 'moved'));
    await expect(p.getList({})).rejects.toThrow(/folder is gone/);
    await expect(p.create({ id: '2', name: 'b' })).rejects.toThrow(/folder is gone/);
  });

  it.skipIf(process.platform === 'win32')('a store file linked through another linked folder and its parent leads to the real folder', async () => {
    mkdirSync(join(dir, 'g', 'phys'), { recursive: true });
    symlinkSync(join('g', 'phys'), join(dir, 'alias'));
    symlinkSync('alias/../data.json', join(dir, 'rel.json')); // g/data.json, not data.json here
    symlinkSync(`${dir}/alias/../data.json`, join(dir, 'abs.json'));
    writeFileSync(join(dir, 'g', 'data.json'), '[{"id":"1","name":"a"}]');
    const stores = ['rel.json', 'abs.json'].map((name) => createFsProvider<Row>({ path: join(dir, name), mode: 'file' }));
    for (const p of stores) expect((await p.getOne('1')).name).toBe('a');
    renameSync(join(dir, 'g'), join(dir, 'moved'));
    for (const p of stores) {
      await expect(p.getList({})).rejects.toThrow(/folder is gone/);
      await expect(p.create({ id: '2', name: 'b' })).rejects.toThrow(/folder is gone/);
    }
    mkdirSync(join(dir, 'g', 'phys'), { recursive: true }); // the folder is back, the file is not
    for (const p of stores) expect((await p.getList({})).total).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('content: a write through a link into a folder that is gone is a failed write, not a missing item', async () => {
    const p = providers.content();
    await p.create({ id: '1', name: 'a' });
    symlinkSync(join(dir, 'gone', 'x.json'), join(dir, 's', '2.json'));
    symlinkSync(join(dir, 'gone', 'x.bin'), join(dir, 's', '1.body.bin'));
    for (const call of [() => p.create({ id: '2', name: 'b' }), () => p.update('1', { body: 'text' }), () => p.setContent!('1', 'body', 'text')]) {
      const error = await call().then(() => undefined, (err) => err);
      expect([error?.name, error.code, error.cause.code]).toEqual(['Error', undefined, 'ENOENT']);
      expect(error.message).toMatch(/^Cannot write item/);
    }
  });

  it('content: an id with no item gets no content, so a later item with that id starts without any', async () => {
    const p = providers.content();
    await expect(p.setContent!('1', 'body', 'stray')).rejects.toMatchObject({ name: 'NotFound', id: '1' });
    await p.create({ id: '1', name: 'a' });
    expect(existsSync(join(dir, 's', '1.body.bin'))).toBe(false);
    await p.setContent!('1', 'body', 'text');
    expect(String(await p.getContent!('1', 'body'))).toBe('text');
    await p.delete('1');
    expect(existsSync(join(dir, 's', '1.body.bin'))).toBe(false);
  });

  it('an id too long for a file name has no item', async () => {
    const long = 'x'.repeat(300);
    for (const make of [providers.directory, providers.content]) {
      const p = make();
      await p.create({ id: '1', name: 'a' });
      await expect(p.getOne(long)).rejects.toMatchObject({ name: 'NotFound' });
      expect(await p.updateMany([long, '1'], { name: 'b' })).toHaveLength(1);
      await p.deleteMany([long, '1']);
    }
  });

  it('directory: updateMany does not pass over an item it cannot read', async () => {
    const p = providers.directory();
    writeFileSync(join(dir, 's', '1.json'), '{not json');
    await expect(p.updateMany(['1'], { name: 'b' })).rejects.toThrow(SyntaxError);
  });
});
