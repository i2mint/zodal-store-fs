/**
 * Content references in a write. A read gives a `ContentRef` where the content was, so an item that is
 * read, changed and written back carries references. Stored as it is, a reference would replace the very
 * content it stands for: the item's own is left out of the write ("unchanged"), any other is refused.
 *
 * The rule is `contentToWrite` of `@zodal/store` 0.3, which the 0.2 versions this package accepts lack.
 */

import { isContentRef } from '@zodal/core';

/**
 * The content fields to store out of those given in a write to item `id` (none for a new item, which has
 * no content yet). Throws for a reference that is not the item's own. Call it before anything is written.
 */
export function contentToWrite(content: Record<string, unknown>, id?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(content)) {
    if (!isContentRef(value)) out[field] = value;
    else if (id === undefined || String(value.itemId) !== String(id) || value.field !== field) {
      throw new TypeError(`Field '${field}' was given a reference to the content of item ${value.itemId}, not content`);
    }
  }
  return out;
}
