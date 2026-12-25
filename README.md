# zodal-store-fs

zodal DataProvider adapter for local filesystem (Node.js).

Two storage modes:

- **Directory mode** (default): Each item is a separate `{id}.json` file in a folder. Good for larger datasets and concurrent reads.
- **Single-file mode**: All items stored in one JSON array file. Simpler for small datasets.

All query operations (sort, filter, search, pagination) are evaluated client-side.

## Install

```bash
npm install @zodal/store-fs @zodal/core @zodal/store zod
```

## Quick Start

### Directory mode (default)

Each item becomes a separate JSON file:

```typescript
import { createFsProvider } from '@zodal/store-fs';

const provider = createFsProvider<Project>({
  path: './data/projects',
});

// Creates ./data/projects/{id}.json for each item
await provider.create({ name: 'My Project', status: 'active' });

const { data, total } = await provider.getList({
  filter: { field: 'status', operator: 'eq', value: 'active' },
  sort: [{ id: 'name', desc: false }],
  pagination: { page: 1, pageSize: 25 },
});
```

### Single-file mode

All items in one JSON file:

```typescript
import { createFsProvider } from '@zodal/store-fs';

const provider = createFsProvider<Project>({
  path: './data/projects.json',
  mode: 'file',
});

// All items stored in ./data/projects.json as a JSON array
await provider.create({ name: 'My Project', status: 'active' });
```

## Use from a menu

Each provider is also exported as a descriptor (`@zodal/store` ≥ 0.2.2): its name, runtime, options as a Zod schema, and capabilities, so an app, a playground or an agent can list it and create it by name. `create` loads the provider module only when called.

```typescript
import { createFromDescriptor } from '@zodal/store/descriptor';
import { descriptor, contentDescriptor, blobDescriptor } from '@zodal/store-fs';

const menu = [descriptor, contentDescriptor, blobDescriptor]; // 'fs', 'fsContent', 'fsBlob'; runtime 'node'

// Options are validated first; a bad one fails with `Invalid options for provider "fs": ...`.
const provider = await createFromDescriptor(descriptor, { path: './data/projects', mode: 'directory' });
```

No option is a secret or a live object, so options can be saved and shared as they are. `contentDescriptor` (metadata + content files) is marked `composite`; for a cross-backend split, give `blobDescriptor` to `bifurcatedDescriptor` from `@zodal/store/descriptor`.

## What content can be

`createFsContentProvider` and `createFsBlobProvider` store the bytes of a string (as UTF-8), a `Blob` or `File` (what an upload form gives), an `ArrayBuffer`, and a `Buffer` or any other view of one. Any other value is stored as JSON, and read back as the bytes of that JSON. A value that JSON would lose rejects with a `TypeError` before anything is written: a stream, a `Response`, a `Map`, a function, a `Blob` inside an object, or an instance of a class that has no fields to show. Of a stream, give the bytes: `await new Response(stream).arrayBuffer()`. Inside an object, JSON's own rules hold: a function is left out, and `NaN` is `null`. The type and the name of a `File` are not kept: put them in fields of the item.

## Editing an item keeps its content

`getOne` gives a content field as a `ContentRef`, so an item that is read, changed and written back carries references. In a write (`create`, `update`, `updateMany`, `setContent`), the item's own reference means "unchanged" and is left out; any other reference rejects before anything is written: read the content first, and write that. `createFsBlobProvider` follows the same rule. Earlier versions replaced the content file by the JSON of the reference.

## When a file cannot be read

"There is no such file" is the only failure that means "no item" or "no content". Any other one (no permission, an I/O error, a folder that was there and is gone) rejects, so nothing that writes only what is absent can replace content it could not read. `createFsBlobProvider` reads every content field in `getOne`: one field that cannot be read rejects the call, for the other fields too, and so does `getContent` of `createBifurcatedProvider`, which goes through it. Its `getList` answers only whether it holds an id; any other filter is an error. `getList` of `createFsContentProvider` passes over a `.json` file that is not valid JSON. `delete` rejects as well when a content file cannot be deleted, after trying the others; `createFsContentProvider` then keeps the item, so the call can be repeated; its `deleteMany` stops there. Behind `createBifurcatedProvider` of `@zodal/store` up to 0.2, `delete` and `update` pass over a failure of the content provider: the item goes, or is updated, and the content stays as it was. From 0.3 on they reject.

`setContent` of `createFsContentProvider` rejects with `NotFound` for an id with no item: create the item first. For content alone, with the items kept elsewhere, use `createFsBlobProvider`.

## Writes

A file of the store is replaced in one step: the new content goes to a file beside it (`.zodal-….tmp`), which then takes its place. So a reader never sees a file that is half written, and a write that fails or is cut short (a full disk, a stopped process) leaves the old file as it was.

- The file keeps its permission bits and its owner, and a link stays a link. An access control list, extended attributes and the creation date are not kept, and a second hard link keeps the old content. To follow changes, watch the folder, not the file.
- Where a second file cannot be made, or cannot take the place of the first (a folder without write permission, a file mounted by itself into a container), the file is written in place, without that protection.
- The step needs room for both files: on a full disk, file mode cannot delete an item either.
- A stopped process can leave a `.zodal-….tmp` file with what it was writing. No provider reads it; delete it when nothing writes to the store. `createFsBlobProvider` deletes those of an item with the item.

Calls made at once, without waiting for each other, do not undo each other: writes go one after the other in the order of the calls, also from several providers of one kind for the same folder. `createFsBlobProvider` orders them per item; with `createFsContentProvider` a large upload makes the other writes to the folder wait. This holds within one process (and one thread). With several, no file is ever broken, but the last write wins: two that change the same item, or the same file in file mode, can lose one of the changes.

## Capabilities

| Capability | Supported |
|---|---|
| Create / Update / Delete | Yes |
| Bulk Update / Delete | Yes |
| Upsert | Yes |
| Server-side Sort | No (client-side) |
| Server-side Filter | No (client-side) |
| Server-side Search | No (client-side) |
| Server-side Pagination | No (client-side) |
| Real-time | No |

## Options

| Option | Type | Default | Description |
|---|---|---|---|
| `path` | `string` | (required) | Directory path (directory mode) or file path (file mode) |
| `mode` | `'directory' \| 'file'` | `'directory'` | Storage mode |
| `idField` | `string` | `'id'` | Field name used as unique identifier |
| `searchFields` | `string[]` | all string fields | Fields to include in text search |

## When to use which mode

- **Directory mode**: Better for larger datasets, allows concurrent reads, individual file diffs in version control, and partial updates without rewriting everything.
- **File mode**: Simpler for small datasets, single file to back up or transfer, atomic reads of the full dataset.

## Ids and file names

Wherever an id becomes part of a file name (directory mode, `createFsContentProvider`, `createFsBlobProvider`), it must be a single ordinary path segment: non-empty, not `.` or `..`, and free of `/`, `\` and NUL. Any other id is rejected with an `Unsafe id` error before the filesystem is touched, so an id taken from a URL can never read, write or delete outside the store. (A write of `createFsBlobProvider` with no content to store does nothing, whatever the id.) File mode stores ids only inside the JSON array, so it accepts any id.

**Portable ids** (`ids: 'portable'`, every provider): on macOS's default filesystem `A` and `a` (and the NFC/NFD forms of one text) are the same file, and Windows strips a trailing dot, reads `a:b` as a data stream and reserves `con`, `nul`, `com1`.... With `ids: 'portable'` an id must be lowercase ASCII letters, digits, `.`, `_` or `-`, at most 200 characters, not end in `.` and not be a device name, and content field names and extensions must be lowercase, so no two ids can share a file on any of these systems. It checks ids as they are used; files written earlier under other names are still listed by `getList`, but reading, updating or deleting them by such an id is refused. File mode ignores it (ids are not file names there).

## License

MIT
