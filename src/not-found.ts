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
 * The store's folder is gone (renamed, or below a share that was unmounted): out of reach, not empty. The
 * filesystem's error is the `cause`, not the error itself, whose `ENOENT` reads as "no such item".
 */
export const unreachable = (path: string, cause?: unknown): Error => new Error(`The store's folder is gone: ${path}`, { cause });
