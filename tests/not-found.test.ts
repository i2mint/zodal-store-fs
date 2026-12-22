import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

  it('directory: when the folder is gone (an unmounted share) the store is out of reach, not empty', async () => {
    const p = providers.directory();
    await p.create({ id: '1', name: 'a' });
    renameSync(join(dir, 's'), join(dir, 'moved'));
    for (const call of [() => p.getOne('1'), () => p.update('1', { name: 'b' }), () => p.updateMany(['1'], { name: 'b' }), () => p.delete('1')]) {
      await expect(call()).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('directory: updateMany does not pass over an item it cannot read', async () => {
    const p = providers.directory();
    writeFileSync(join(dir, 's', '1.json'), '{not json');
    await expect(p.updateMany(['1'], { name: 'b' })).rejects.toThrow(SyntaxError);
  });
});
