/**
 * Filesystem Content-Aware Provider: Sidecar files pattern.
 *
 * Layout (directory mode):
 *   {basePath}/{id}.json              — metadata (JSON)
 *   {basePath}/{id}.{field}.bin       — content (raw binary)
 *
 * Metadata is stored as JSON, content fields are stored as separate
 * binary files alongside the metadata. This keeps the directory browsable
 * and the metadata files small and fast to parse.
 */

import { promises as fs } from 'node:fs';
import { join, basename } from 'node:path';
import type { DataProvider, GetListParams, GetListResult } from '@zodal/store';
import type { ProviderCapabilities } from '@zodal/store';
import { applyQuery, compareBinary } from '@zodal/store';
import { bytesOfEach } from './content-bytes.js';
import { contentToWrite } from './content-refs.js';
import { isNoSuchFile, notFound, unlinkAll, writeError } from './not-found.js';
import { storeFolder } from './store-folder.js';
import { assertIdUnchanged, assertSafeId, assertSafeIds, assertPortableNameParts } from './safe-id.js';
import type { IdPolicy } from './safe-id.js';
import { inTurn, replaceFile } from './write-file.js';

/** Content reference — matches @zodal/core ContentRef (available in >= 0.2.0). */
export interface ContentRef {
  readonly _tag: 'ContentRef';
  field: string;
  itemId: string;
  hash?: string;
  url?: string;
  mimeType?: string;
  size?: number;
}

export interface FsContentProviderOptions {
  /** Base directory path. */
  path: string;
  /** Content field names. */
  contentFields: string[];
  /** ID field. Default: 'id'. */
  idField?: string;
  /** Fields for text search. Default: all string metadata fields. */
  searchFields?: string[];
  /** How content fields appear in getList. Default: 'reference'. */
  listStrategy?: 'reference' | 'omit';
  /** File extension for content sidecar files. Default: 'bin'. */
  contentExtension?: string;
  /**
   * Which ids to accept: `'any'` safe path segment (default), or only `'portable'` ones
   * that are a distinct file on macOS and Windows too (lowercase `[a-z0-9._-]`, no
   * trailing dot, no device name). See {@link IdPolicy}.
   */
  ids?: IdPolicy;
}

/** The fields of `data`; throws when it is none (`{ ...null }` does not). */
const copyOf = <T extends object>(data: T): T => Object.fromEntries(Object.entries(data)) as T;

export function createFsContentProvider<T extends Record<string, any>>(
  options: FsContentProviderOptions,
): DataProvider<T> {
  const {
    path: basePath, contentFields, searchFields,
    listStrategy = 'reference',
    contentExtension = 'bin',
  } = options;
  const idField = options.idField ?? 'id';
  const idPolicy = options.ids ?? 'any';
  // Item metadata lives in `{id}.json`, so a sidecar `{id}.{field}.{ext}` must never end in
  // `.json` (it would be the metadata of item `{id}.{field}`), and an extension must be one
  // plain name: no dots, separators or spaces that a filesystem could strip or interpret.
  if (!/^[A-Za-z0-9_-]+$/.test(contentExtension) || contentExtension.toLowerCase() === 'json') {
    throw new Error(
      `createFsContentProvider: contentExtension ${JSON.stringify(contentExtension)} must be letters, digits, '_' or '-' ` +
        `and not 'json' (sidecars would collide with item metadata files, {id}.json)`,
    );
  }
  // A sidecar is `{id}.{field}.{ext}`, so a dot in a field name lets two items share one:
  // field `b.c` of item `a` and field `c` of item `a.b` are both `a.b.c.{ext}` (#8).
  for (const field of contentFields) {
    if (!/^[A-Za-z0-9_-]+$/.test(field)) {
      throw new Error(
        `createFsContentProvider: content field ${JSON.stringify(field)} must be letters, digits, '_' or '-' ` +
          `(it is part of the sidecar file name {id}.{field}.${contentExtension}, where a dot would let two items share a file)`,
      );
    }
  }
  assertPortableNameParts([...contentFields, contentExtension], idPolicy, 'createFsContentProvider');
  const contentSet = new Set(contentFields);
  let nextId = Date.now();

  // Both path builders validate the id, so no id can name a file outside basePath.
  function metaPath(id: string): string {
    return join(basePath, `${assertSafeId(id, idPolicy)}.json`);
  }
  const folder = storeFolder(basePath);

  /** `NotFound` when item `id`'s file is not there; throws when the whole folder is gone. */
  async function itemError(err: unknown, id: string): Promise<unknown> {
    if (!isNoSuchFile(err)) return err;
    await folder.isThere();
    return notFound(id);
  }

  async function exists(id: string): Promise<boolean> {
    try {
      await fs.access(metaPath(id));
      folder.saw();
      return true;
    } catch (err) {
      const why = await itemError(err, id);
      if ((why as Error).name !== 'NotFound') throw why;
      return false;
    }
  }

  function contentPath(id: string, field: string): string {
    return join(basePath, `${assertSafeId(id, idPolicy)}.${field}.${contentExtension}`);
  }

  function toContentRef(id: string, field: string): ContentRef {
    return { _tag: 'ContentRef', field, itemId: id };
  }

  async function readMeta(id: string): Promise<Record<string, any>> {
    let raw: string;
    try {
      raw = await fs.readFile(metaPath(id), 'utf-8');
      folder.saw();
    } catch (err) {
      throw await itemError(err, id);
    }
    return JSON.parse(raw);
  }

  /** Write one of item `id`'s files. */
  async function writeItemFile(id: string, path: string, content: string | Uint8Array): Promise<void> {
    await folder.ensure();
    try {
      await replaceFile(path, content);
    } catch (err) {
      throw writeError(err, id);
    }
  }

  async function writeMeta(id: string, meta: Record<string, any>): Promise<void> {
    await writeItemFile(id, metaPath(id), JSON.stringify(meta, null, 2));
  }

  async function readContent(id: string, field: string): Promise<Buffer> {
    try {
      const content = await fs.readFile(contentPath(id, field));
      folder.saw();
      return content;
    } catch (err) {
      if (isNoSuchFile(err)) await folder.isThere(); // throws when it is gone
      throw err;
    }
  }

  async function writeContents(id: string, contents: [field: string, bytes: string | Uint8Array][]): Promise<void> {
    for (const [field, bytes] of contents) await writeItemFile(id, contentPath(id, field), bytes);
  }

  async function deleteContentFiles(id: string): Promise<void> {
    await unlinkAll(contentFields.map((field) => contentPath(id, field)));
  }

  function splitFields(data: Record<string, any>): { meta: Record<string, any>; content: Record<string, any> } {
    const meta: Record<string, any> = {};
    const content: Record<string, any> = {};
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (contentSet.has(key)) content[key] = value;
      else meta[key] = value;
    }
    return { meta, content };
  }

  function applyContentStrategy(item: Record<string, any>): Record<string, any> {
    const result = { ...item };
    for (const field of contentFields) {
      if (listStrategy === 'omit') delete result[field];
      else result[field] = toContentRef(String(item[idField]), field);
    }
    return result;
  }

  async function listAllMeta(): Promise<Record<string, any>[]> {
    await folder.ensure();
    const entries = await fs.readdir(basePath, { withFileTypes: true });
    const items: Record<string, any>[] = [];
    for (const entry of entries) {
      const file = entry.name;
      if (file.endsWith('.json') && !entry.isDirectory()) {
        let raw: string;
        try {
          raw = await fs.readFile(join(basePath, file), 'utf-8');
        } catch (err) {
          if (!isNoSuchFile(err)) throw err; // left out, it would read as "no such item"
          await folder.isThere(); // throws when the whole folder is gone
          continue; // a link to nothing, or a file removed since the listing
        }
        try {
          items.push(JSON.parse(raw));
        } catch { /* not JSON, so not an item of this store */ }
      }
    }
    return items;
  }

  // --- The writes. Each reads before it writes, so they go one after the other (`inTurn`, below) ---

  async function createItem(data: Partial<T>): Promise<T> {
    const toWrite = contentToWrite(splitFields(data as Record<string, any>).content);
    const given = (data as any)[idField];
    if (given != null && (await exists(String(given)))) {
      throw new Error(`Item already exists: ${given}`);
    }
    let id = given != null ? String(given) : String(nextId++);
    while (given == null && (await exists(id))) id = String(nextId++);
    const withId = { ...data, [idField]: id };
    const { meta } = splitFields(withId as Record<string, any>);
    const content = await bytesOfEach(toWrite);

    await writeMeta(id, meta);
    await writeContents(id, content);

    return meta as T;
  }

  async function updateItem(id: string, data: Partial<T>): Promise<T> {
    assertIdUnchanged(id, data, idField);
    const { meta, content } = splitFields(data as Record<string, any>);
    const toWrite = contentToWrite(content, id);
    await readMeta(id); // throws when there is no such item
    return change(id, meta, await bytesOfEach(toWrite));
  }

  /** Write the fields `meta` and the bytes of the content fields to item `id`. */
  async function change(id: string, meta: Record<string, any>, content: Awaited<ReturnType<typeof bytesOfEach>>): Promise<T> {
    const existing = await readMeta(id);
    const result = { ...existing, ...meta, [idField]: existing[idField] };
    if (Object.keys(meta).length > 0) await writeMeta(id, result);
    await writeContents(id, content);
    return result as T;
  }

  async function updateItems(ids: string[], data: Partial<T>): Promise<T[]> {
    // Validate every id first (an unsafe id rejects the whole call), then skip ids with
    // no item (the DataProvider contract).
    assertSafeIds(ids, idPolicy);
    for (const id of ids) assertIdUnchanged(id, data, idField);
    const found: string[] = [];
    for (const id of ids) if (await exists(id)) found.push(id);
    // Before any is written too: a reference that belongs to one of the items is refused for the others,
    // so what is left to write is the same for each. Its bytes are read once.
    const { meta, content } = splitFields(data as Record<string, any>);
    const [toWrite = {}] = found.map((id) => contentToWrite(content, id));
    const bytes = await bytesOfEach(toWrite);
    const updated: T[] = [];
    for (const id of found) updated.push(await change(id, meta, bytes));
    return updated;
  }

  async function deleteItem(id: string): Promise<void> {
    try {
      await fs.access(metaPath(id)); // no item (nor a link to nothing): leave everything as it is
      folder.saw();
      await deleteContentFiles(id); // first: when it fails the item stays, and can be deleted again
      await fs.unlink(metaPath(id));
    } catch (err) {
      throw await itemError(err, id);
    }
  }

  async function deleteItems(ids: string[]): Promise<void> {
    // Validate every id first (an unsafe id rejects the whole call), then skip ids with
    // no item (the DataProvider contract).
    assertSafeIds(ids, idPolicy);
    for (const id of ids) {
      if (await exists(id)) await deleteItem(id);
    }
  }

  async function setItemContent(id: string, field: string, content: unknown): Promise<ContentRef> {
    if (!contentSet.has(field)) throw new Error(`'${field}' is not a content field`);
    // Content of no item would outlive `delete(id)`, which finds none, and go to a later item with this id.
    if (!(await exists(id))) throw notFound(id);
    await writeContents(id, await bytesOfEach(contentToWrite({ [field]: content }, id)));
    return toContentRef(id, field);
  }

  return {
    async getList(params: GetListParams): Promise<GetListResult<T>> {
      // compareBinary keeps this provider's historical code-unit string order.
      const { data, total } = applyQuery(await listAllMeta(), params, {
        searchFields,
        excludeFromSearch: contentSet,
        compare: compareBinary,
      });
      return { data: data.map(applyContentStrategy) as T[], total };
    },

    async getOne(id: string): Promise<T> {
      const meta = await readMeta(id);
      return applyContentStrategy(meta) as T;
    },

    // Each takes which fields and ids it was given now: the caller may change the object or the list before the call's turn comes.
    async create(data: Partial<T>): Promise<T> {
      const given = { ...data, [idField]: (data as any)[idField] }; // an id that a class computes is not copied by the spread
      return inTurn(basePath, () => createItem(given));
    },

    async update(id: string, data: Partial<T>): Promise<T> {
      const given = copyOf(data);
      return inTurn(basePath, () => updateItem(id, given));
    },

    async updateMany(ids: string[], data: Partial<T>): Promise<T[]> {
      const [all, given] = [[...ids], copyOf(data)];
      return inTurn(basePath, () => updateItems(all, given));
    },

    async delete(id: string): Promise<void> {
      return inTurn(basePath, () => deleteItem(id));
    },

    async deleteMany(ids: string[]): Promise<void> {
      const all = [...ids];
      return inTurn(basePath, () => deleteItems(all));
    },

    getCapabilities(): ProviderCapabilities {
      return {
        canCreate: true, canUpdate: true, canDelete: true,
        canBulkUpdate: true, canBulkDelete: true, canUpsert: false,
        serverSort: false, serverFilter: false, serverSearch: false, serverPagination: false,
        // bifurcated + contentFields available when @zodal/store >= 0.2.0
        ...({ bifurcated: true, contentFields } as any),
      };
    },

    // getContent/setContent: available when @zodal/store >= 0.2.0 types are installed
    async getContent(id: string, field: string): Promise<Buffer> {
      if (!contentSet.has(field)) throw new Error(`'${field}' is not a content field`);
      return readContent(id, field);
    },

    async setContent(id: string, field: string, content: unknown): Promise<ContentRef> {
      return inTurn(basePath, () => setItemContent(id, field, content));
    },
  } as DataProvider<T>;
}
