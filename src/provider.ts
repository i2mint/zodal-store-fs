/**
 * Filesystem DataProvider for zodal.
 *
 * Two storage modes:
 * - 'directory': Each item is a separate JSON file ({id}.json) in a folder
 * - 'file': All items in a single JSON array file
 *
 * All query operations are client-side.
 */

import { readFileSync, writeFileSync, readdirSync, unlinkSync, mkdirSync, existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { DataProvider, GetListParams, GetListResult, ProviderCapabilities } from '@zodal/store';
import { applyQuery } from '@zodal/store';
import { isNoSuchFile, notFound, unreachable, writeError } from './not-found.js';
import { assertIdUnchanged, assertSafeId, assertSafeIds } from './safe-id.js';
import type { IdPolicy } from './safe-id.js';

export interface FsProviderOptions {
  /**
   * Path to the storage location.
   * - In 'directory' mode: path to a directory where each item is a JSON file.
   * - In 'file' mode: path to a single JSON file containing an array.
   */
  path: string;
  /** Storage mode. Default: 'directory'. */
  mode?: 'directory' | 'file';
  /** Field name used as the unique identifier. Default: 'id'. */
  idField?: string;
  /** Fields to include in text search. Default: all string-valued fields. */
  searchFields?: string[];
  /**
   * Which ids to accept: `'any'` safe path segment (default), or only `'portable'` ones
   * that are a distinct file on macOS and Windows too (lowercase `[a-z0-9._-]`, no
   * trailing dot, no device name). See {@link IdPolicy}.
   */
  ids?: IdPolicy;
}

export function createFsProvider<T extends Record<string, any>>(
  options: FsProviderOptions,
): DataProvider<T> {
  const { path: storagePath, searchFields } = options;
  const mode = options.mode ?? 'directory';
  const idField = options.idField ?? 'id';
  const idPolicy = options.ids ?? 'any';
  let nextId = Date.now();

  // Ensure storage location exists
  if (mode === 'directory') {
    if (!existsSync(storagePath)) {
      mkdirSync(storagePath, { recursive: true });
    }
  } else {
    if (!existsSync(storagePath)) {
      writeFileSync(storagePath, '[]', 'utf-8');
    }
  }

  /** Where the link `file` leads, one step. */
  function linkTarget(file: string): string {
    const target = readlinkSync(file);
    if (process.platform === 'win32') return resolve(realpathSync(dirname(file)), target);
    // Not `resolve` or `join`: they drop `alias/..` as text, and when `alias` is itself a link, the system
    // goes to the parent of the folder it leads to.
    return isAbsolute(target) ? target : `${dirname(file)}/${target}`;
  }

  /** The folder that holds the store's file or files; for a file that is a link, the one its target is in. */
  function folderOf(): string {
    if (mode === 'directory') return storagePath;
    let file = storagePath;
    while (existsSync(dirname(file)) && lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
      file = linkTarget(file);
    }
    return dirname(file);
  }

  /** The error of a filesystem call, unless the store's folder is gone: then every call says so. */
  function reachError(err: unknown): unknown {
    if (!isNoSuchFile(err)) return err;
    const folder = folderOf();
    return existsSync(folder) ? err : unreachable(folder, err);
  }

  // --- Storage helpers ---

  /** Directory mode: the file holding item `id`. Throws on an id that could escape the store. */
  function itemPath(id: string): string {
    return join(storagePath, `${assertSafeId(id, idPolicy)}.json`);
  }

  function readAllItems(): T[] {
    if (mode === 'file') {
      let raw: string;
      try {
        raw = readFileSync(storagePath, 'utf-8');
      } catch (err) {
        // A file that was removed is an empty store. One that cannot be read is not, nor is a corrupt
        // one: the next write would replace it.
        const why = reachError(err);
        if (!isNoSuchFile(why)) throw why;
        return [];
      }
      return raw.trim() ? JSON.parse(raw) : [];
    }
    // directory mode
    try {
      const files = readdirSync(storagePath).filter(f => f.endsWith('.json'));
      return files.flatMap(f => {
        let raw: string;
        try {
          raw = readFileSync(join(storagePath, f), 'utf-8');
        } catch (err) {
          // A link to nothing, or a file removed since the listing: no item.
          if (isNoSuchFile(err) && existsSync(storagePath)) return [];
          throw err;
        }
        return [JSON.parse(raw) as T];
      });
    } catch (err) {
      throw reachError(err);
    }
  }

  function writeItem(item: T): void {
    if (mode === 'file') {
      const items = readAllItems();
      const id = getItemId(item);
      const index = items.findIndex(i => getItemId(i) === id);
      if (index === -1) {
        items.push(item);
      } else {
        items[index] = item;
      }
      writeFileSync(storagePath, JSON.stringify(items, null, 2), 'utf-8');
      return;
    }
    // directory mode
    try {
      writeFileSync(itemPath(getItemId(item)), JSON.stringify(item, null, 2), 'utf-8');
    } catch (err) {
      throw writeError(reachError(err), getItemId(item));
    }
  }

  function removeItem(id: string): void {
    if (mode === 'file') {
      const items = readAllItems().filter(i => getItemId(i) !== id);
      writeFileSync(storagePath, JSON.stringify(items, null, 2), 'utf-8');
      return;
    }
    // directory mode
    const path = itemPath(id);
    statSync(path); // a link to nothing is no item, and is left alone
    unlinkSync(path);
  }

  /**
   * Why a call on item `id`'s file failed: `NotFound` when the file is not there. The folder is made
   * with the provider, so when it is gone the store is out of reach, not empty.
   */
  function itemError(err: unknown, id: string): unknown {
    const why = reachError(err);
    return isNoSuchFile(why) ? notFound(id) : why;
  }

  function getItemId(item: T): string {
    return String((item as any)[idField]);
  }

  function exists(id: string): boolean {
    if (mode === 'directory') return existsSync(join(storagePath, `${id}.json`));
    return readAllItems().some(i => getItemId(i) === id);
  }

  // --- Local getOne to avoid `this` issues ---

  async function getOneItem(id: string): Promise<T> {
    if (mode === 'directory') {
      const filePath = itemPath(id);
      let raw: string;
      try {
        raw = readFileSync(filePath, 'utf-8');
      } catch (err) {
        throw itemError(err, id);
      }
      return JSON.parse(raw);
    }
    const items = readAllItems();
    const item = items.find(i => getItemId(i) === id);
    if (!item) throw notFound(id);
    return { ...item };
  }

  // --- DataProvider implementation ---

  return {
    async getList(params: GetListParams): Promise<GetListResult<T>> {
      // Items are parsed fresh from disk on every call, so they are already copies.
      return applyQuery(readAllItems(), params, { searchFields });
    },

    async getOne(id: string): Promise<T> {
      return getOneItem(id);
    },

    async create(data: Partial<T>): Promise<T> {
      const given = (data as any)[idField];
      if (given != null && exists(String(given))) {
        throw new Error(`Item already exists: ${given}`);
      }
      let id = given;
      if (id == null) {
        do id = String(nextId++); while (exists(id));
      }
      const newItem = { ...data, [idField]: id } as T;
      writeItem(newItem);
      return { ...newItem };
    },

    async update(id: string, data: Partial<T>): Promise<T> {
      assertIdUnchanged(id, data, idField);
      const existing = await getOneItem(id);
      // The stored id wins: the check above reads data once, the spread would read it again.
      const updated = { ...existing, ...data, [idField]: (existing as any)[idField] };
      writeItem(updated);
      return { ...updated };
    },

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      if (mode === 'directory') assertSafeIds(ids, idPolicy);
      for (const id of ids) assertIdUnchanged(id, data, idField);
      const updated: T[] = [];
      for (const id of ids) {
        try {
          const existing = await getOneItem(id);
          const item = { ...existing, ...data, [idField]: (existing as any)[idField] };
          writeItem(item);
          updated.push({ ...item });
        } catch (err) {
          // Ids with no item are skipped; an item that cannot be read or written is an error.
          if ((err as Error).name !== 'NotFound') throw err;
        }
      }
      return updated;
    },

    async delete(id: string): Promise<void> {
      if (mode === 'file' && !exists(id)) throw notFound(id);
      try {
        removeItem(id);
      } catch (err) {
        throw itemError(err, id);
      }
    },

    async deleteMany(ids: string[]): Promise<void> {
      if (mode === 'file') {
        // Batch operation for file mode: read once, filter, write once
        const items = readAllItems();
        const idSet = new Set(ids);
        const remaining = items.filter(i => !idSet.has(getItemId(i)));
        writeFileSync(storagePath, JSON.stringify(remaining, null, 2), 'utf-8');
        return;
      }
      assertSafeIds(ids, idPolicy);
      for (const id of ids) {
        try {
          removeItem(id);
        } catch (err) {
          const why = itemError(err, id);
          if ((why as Error).name !== 'NotFound') throw why;
        }
      }
    },

    async upsert(data: T): Promise<T> {
      // Keyed by the data's own id, so without one it would write `undefined.json`.
      if ((data as any)[idField] == null) throw new Error(`upsert needs data.${idField}`);
      const item = { ...data };
      writeItem(item);
      return { ...item };
    },

    getCapabilities(): ProviderCapabilities {
      return {
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canBulkUpdate: true,
        canBulkDelete: true,
        canUpsert: true,
        serverSort: false,
        serverFilter: false,
        serverSearch: false,
        serverPagination: false,
      };
    },
  };
}
