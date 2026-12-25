/**
 * Filesystem Blob Provider: Pure content-only storage for cross-backend bifurcation.
 *
 * Stores each content field as a raw file at:
 *   {path}/{id}/{field}.{extension}
 *
 * Designed to be used as the `contentProvider` argument to
 * `createBifurcatedProvider()` from @zodal/store, paired with any
 * metadata provider (Supabase, in-memory, etc.).
 *
 * @example
 * ```typescript
 * import { createBifurcatedProvider } from '@zodal/store';
 * import { createSupabaseProvider } from '@zodal/store-supabase';
 * import { createFsBlobProvider } from '@zodal/store-fs';
 *
 * const provider = createBifurcatedProvider({
 *   metadataProvider: createSupabaseProvider({ client: supabase, table: 'docs' }),
 *   contentProvider: createFsBlobProvider({
 *     path: '/data/blobs',
 *     contentFields: ['attachment'],
 *   }),
 *   contentFields: ['attachment'],
 * });
 * ```
 */

import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { DataProvider, GetListParams, GetListResult } from '@zodal/store';
import type { ProviderCapabilities } from '@zodal/store';
import { assertSafeId, assertSafeIds, assertPortableNameParts } from './safe-id.js';
import type { IdPolicy } from './safe-id.js';
import { bytesOfEach } from './content-bytes.js';
import { contentToWrite } from './content-refs.js';
import { isNoSuchFile, unlinkAll, writeError } from './not-found.js';
import { storeFolder } from './store-folder.js';
import { inTurn, leftoversIn, replaceFile } from './write-file.js';

export interface FsBlobProviderOptions {
  /** Base directory for blob storage. */
  path: string;
  /** Content field names this provider manages. */
  contentFields: string[];
  /** Field used as unique identifier. Default: 'id'. */
  idField?: string;
  /** File extension for blob files. Default: 'bin'. */
  extension?: string;
  /**
   * Which ids to accept: `'any'` safe path segment (default), or only `'portable'` ones
   * that are a distinct file on macOS and Windows too (lowercase `[a-z0-9._-]`, no
   * trailing dot, no device name). See {@link IdPolicy}.
   */
  ids?: IdPolicy;
}

export function createFsBlobProvider<T extends Record<string, any>>(
  options: FsBlobProviderOptions,
): DataProvider<T> {
  const { path: basePath, contentFields } = options;
  const idField = options.idField ?? 'id';
  const idPolicy = options.ids ?? 'any';
  const extension = options.extension ?? 'bin';
  assertPortableNameParts([...contentFields, extension], idPolicy, 'createFsBlobProvider');
  const contentSet = new Set(contentFields);
  const folder = storeFolder(basePath);

  /** The directory holding item `id`'s blobs. Throws on an id that could escape the store. */
  function blobDir(id: string): string {
    return join(basePath, assertSafeId(id, idPolicy));
  }

  function blobPath(id: string, field: string): string {
    return join(blobDir(id), `${field}.${extension}`);
  }

  async function makeBlobDir(id: string): Promise<void> {
    try {
      await fs.mkdir(blobDir(id)); // not `recursive`, which would make a store that has just gone again, empty
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'EEXIST') throw err;
    }
  }

  /** The content fields among `data` to store (`id`: none for a new item). Throws for a reference to other content. */
  function blobsOf(data: Record<string, any>, id?: string): Record<string, unknown> {
    const given = Object.entries(data).filter(([key, value]) => contentSet.has(key) && value !== undefined);
    return contentToWrite(Object.fromEntries(given), id);
  }

  /** Write the same blobs to each item, once the writes and deletes asked for before are done: the last one asked for stays. */
  async function putBlobs(ids: string[], blobs: Record<string, unknown>): Promise<void> {
    if (Object.keys(blobs).length === 0) return;
    const dirs = ids.map(blobDir); // throws for an id that is not safe
    const reading = bytesOfEach(blobs); // once for all, so that none is written when a value is refused
    reading.catch(() => {}); // each turn below rejects with it; before they come, Node would end the process for it
    await Promise.all(ids.map((id, i) => inTurn(dirs[i]!, async () => {
      for (const [field, value] of await reading) await putBlob(id, field, value);
    })));
  }

  async function putBlob(id: string, field: string, content: string | Uint8Array): Promise<void> {
    const path = blobPath(id, field);
    await folder.ensure();
    try {
      await makeBlobDir(id);
      await replaceFile(path, content);
    } catch (err) {
      throw writeError(err, id);
    }
  }

  /**
   * The bytes of a field, or `undefined` when nothing is stored there. Any other failure is thrown:
   * read as "no content", it would let a caller that writes only what is absent replace the content.
   */
  async function getBlob(id: string, field: string): Promise<Buffer | undefined> {
    try {
      const content = await fs.readFile(blobPath(id, field));
      folder.saw();
      return content;
    } catch (err) {
      if (!isNoSuchFile(err)) throw err;
      await folder.isThere(); // throws when the whole folder is gone
      return undefined;
    }
  }

  /**
   * The id a list call asks about, or `undefined` for a call without a filter. The bifurcated provider of
   * @zodal/store 0.2 asks "do you hold this id?" when `getOne` fails, and takes a total of 0 for "no
   * content", which `ifAbsent` then replaces. So a filter that cannot be answered here (another `idField`
   * than this provider's, for one) is an error, never a 0.
   */
  function askedId(params?: GetListParams): string | undefined {
    const filter = params?.filter as { field?: unknown; operator?: unknown; value?: unknown } | undefined;
    if (filter == null) return undefined;
    if (filter.field === idField && filter.operator === 'eq' && filter.value != null) return String(filter.value);
    throw new Error(`createFsBlobProvider.getList answers no filter but { field: '${idField}', operator: 'eq' }: it holds content only`);
  }

  /** Is there anything (a link included) where item `id`'s blobs go? */
  async function holds(id: string): Promise<boolean> {
    try {
      await fs.lstat(blobDir(id));
      return true;
    } catch (err) {
      if (!isNoSuchFile(err)) throw err;
      await folder.isThere(); // throws when the whole folder is gone
      return false;
    }
  }

  async function deleteBlobs(id: string): Promise<void> {
    const dir = blobDir(id);
    const paths = contentFields.map((field) => blobPath(id, field));
    await folder.isThere(); // throws when the whole folder is gone
    await unlinkAll(paths);
    await unlinkAll(await leftoversIn(dir)); // a part of what was being written when the process stopped is content too
    // Try to remove the directory (will fail if not empty, which is fine: it holds no blob of this store)
    try { await fs.rmdir(dir); } catch { /* may have other files */ }
  }

  return {
    async getList(params?: GetListParams): Promise<GetListResult<T>> {
      // Content-only provider: the metadata provider handles listing. This one says only whether it holds an id.
      const id = askedId(params);
      if (id === undefined) await folder.isThere(); // throws when the whole folder is gone
      if (id === undefined || !(await holds(id))) return { data: [], total: 0 };
      return { data: [{ [idField]: id } as T], total: 1 };
    },

    async getOne(id: string): Promise<T> {
      assertSafeId(id, idPolicy); // with no content fields, nothing below checks it
      const result: Record<string, any> = { [idField]: id };
      for (const field of contentFields) {
        const content = await getBlob(id, field);
        if (content !== undefined) result[field] = content;
      }
      return result as T;
    },

    async create(data: Partial<T>): Promise<T> {
      // A blob store keeps no metadata to generate an id from: the paired metadata store owns it.
      if ((data as any)[idField] == null) {
        throw new Error(`createFsBlobProvider.create needs data.${idField}: blobs are stored under the item's id`);
      }
      const id = String((data as any)[idField]);
      await putBlobs([id], blobsOf(data));
      return { [idField]: id } as T;
    },

    async update(id: string, data: Partial<T>): Promise<T> {
      await putBlobs([id], blobsOf(data, id));
      return { [idField]: id } as T;
    },

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      const all = [...ids]; // the caller may change its list meanwhile
      assertSafeIds(all, idPolicy);
      const [blobs = {}] = all.map((id) => blobsOf(data, id)); // the same for each: a reference is refused for all but its own item
      await putBlobs(all, blobs);
      return all.map((id) => ({ [idField]: id }) as T);
    },

    async delete(id: string): Promise<void> {
      await inTurn(blobDir(id), () => deleteBlobs(id));
    },

    async deleteMany(ids: string[]): Promise<void> {
      assertSafeIds(ids, idPolicy);
      await Promise.all(ids.map(id => this.delete(id)));
    },

    getCapabilities(): ProviderCapabilities {
      return {
        canCreate: true,
        canUpdate: true,
        canDelete: true,
        canBulkUpdate: true,
        canBulkDelete: true,
        canUpsert: false,
        serverSort: false,
        serverFilter: false,
        serverSearch: false,
        serverPagination: false,
      };
    },
  };
}
