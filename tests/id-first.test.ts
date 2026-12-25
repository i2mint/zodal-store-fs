/** Every call checks an id before it looks at the folder, so its answer to an unusable id is always the same. */

import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DataProvider } from '@zodal/store';
import { createFsBlobProvider, createFsContentProvider, createFsProvider } from '../src/index.js';

type Row = { id: string; name?: string; body?: string };

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'zodal-fs-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const path = () => join(dir, 's');
const providers: Record<string, () => DataProvider<Row>> = {
  directory: () => createFsProvider<Row>({ path: path() }),
  'directory, portable ids': () => createFsProvider<Row>({ path: path(), ids: 'portable' }),
  content: () => createFsContentProvider<Row>({ path: path(), contentFields: ['body'] }),
  blob: () => createFsBlobProvider<Row>({ path: path(), contentFields: ['body'] }),
};

it.each(Object.entries(providers))('%s', async (name, make) => {
  const p = make();
  await p.create({ id: 'a', body: 'text' });
  writeFileSync(join(dir, 'other.json'), '{"id":"other"}');
  const before = readdirSync(dir, { recursive: true }).sort();
  for (const id of ['../other', '../none', '..', '', 'a/b']) {
    const calls = [() => p.create({ id, body: 'text' }), () => p.getOne(id), () => p.update(id, { body: 'text' }), () => p.updateMany([id], { body: 'text' }), () => p.delete(id), () => p.deleteMany([id]), ...(p.upsert ? [() => p.upsert!({ id })] : []),
      ...(name === 'blob' ? [] : [() => p.create({ id })])];
    for (const call of calls) await expect(call()).rejects.toThrow(`Unsafe id ${JSON.stringify(id)}`);
  }
  expect(readdirSync(dir, { recursive: true }).sort()).toEqual(before);
});
