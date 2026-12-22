import { promises as fs } from 'node:fs';

/**
 * "No item has this id", as `isNotFound` of `@zodal/store` 0.3.0 reads it: by its name. The
 * `NotFound` class itself is not in the 0.2 versions this package accepts, so it is not imported.
 */
export function notFound(id: string): Error & { id: string } {
  return Object.assign(new Error(`Item not found: ${id}`), { name: 'NotFound', id });
}

/** Did a filesystem call fail because there is no such file (or no file can have so long a name)? */
export const isNoSuchFile = (err: unknown): boolean => ['ENOENT', 'ENAMETOOLONG'].includes(String((err as { code?: unknown } | null)?.code));

/**
 * The error of a failed write to item `id`: a link into a folder that is not there, or a name too long, is
 * a failed write, not a missing item, so the filesystem's error is the `cause` there too.
 */
export const writeError = (err: unknown, id: string): unknown =>
  isNoSuchFile(err) ? new Error(`Cannot write item ${id}: ${(err as Error).message}`, { cause: err }) : err;

/**
 * Delete each file, passing over those that are not there. A file that cannot be deleted does not keep
 * the others: the first such failure is thrown once all were tried.
 */
export async function unlinkAll(paths: string[]): Promise<void> {
  const failures: unknown[] = [];
  for (const path of paths) {
    try {
      await fs.unlink(path);
    } catch (err) {
      if (!isNoSuchFile(err)) failures.push(err);
    }
  }
  if (failures.length > 0) throw failures[0];
}

/**
 * The store's folder is gone (renamed, or below a share that was unmounted): out of reach, not empty. The
 * filesystem's error is the `cause`, not the error itself, whose `ENOENT` reads as "no such item".
 */
export const unreachable = (path: string, cause?: unknown): Error => new Error(`The store's folder is gone: ${path}`, { cause });
