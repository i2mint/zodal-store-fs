/**
 * "No item has this id", as `isNotFound` of `@zodal/store` 0.3.0 reads it: by its name. The
 * `NotFound` class itself is not in the 0.2 versions this package accepts, so it is not imported.
 */
export function notFound(id: string): Error & { id: string } {
  return Object.assign(new Error(`Item not found: ${id}`), { name: 'NotFound', id });
}

/** Did a filesystem call fail because the file is not there? */
export const isNoSuchFile = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === 'ENOENT';
