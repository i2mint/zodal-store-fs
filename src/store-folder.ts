/**
 * The folder of a store that makes it lazily, at its first write or list: until a provider has seen
 * the folder, no folder is an empty store; after that, the store is out of reach (see `unreachable`).
 */

import { promises as fs } from 'node:fs';
import { isNoSuchFile, unreachable } from './not-found.js';

export interface StoreFolder {
  /** Record that a call found something in the folder. */
  saw(): void;
  /** Is the folder there? Throws when it was seen before and is gone, or cannot be reached. */
  isThere(): Promise<boolean>;
  /** Make the folder, unless it was seen before and is gone: then throw. */
  ensure(): Promise<void>;
}

export function storeFolder(path: string): StoreFolder {
  let seen = false;
  const folder: StoreFolder = {
    saw() {
      seen = true;
    },
    async isThere() {
      const wasSeen = seen; // another call may make the folder while this one waits
      try {
        await fs.access(path);
        seen = true;
        return true;
      } catch (err) {
        if (!isNoSuchFile(err)) throw err;
        if (wasSeen) throw unreachable(path, err);
        return false;
      }
    },
    async ensure() {
      if (await folder.isThere()) return;
      try {
        await fs.mkdir(path, { recursive: true });
      } catch (err) {
        // A link to nothing, a drive that is not there, a name too long: not a missing item.
        throw isNoSuchFile(err) ? new Error(`Cannot make the store's folder: ${path}`, { cause: err }) : err;
      }
      seen = true;
    },
  };
  return folder;
}
