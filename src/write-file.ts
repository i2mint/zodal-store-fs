/**
 * Writing the store's files so that each is always whole: the new content goes to a file beside the old one,
 * which then takes its place in one step. A reader sees the old file or the new one, never a part or a mix of
 * two, and a write that fails or is cut short leaves the old one as it was.
 *
 * Some files can only be written in place, as before: one in a folder that takes no second file, one that is
 * mounted by itself (a container's single-file volume), one whose owner cannot be kept.
 */

import {
  accessSync, chmodSync, chownSync, constants, existsSync, lstatSync, promises as fs, readlinkSync, realpathSync, renameSync, statSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isNoSuchFile } from './not-found.js';

/** Where the link `file` leads, one step. */
function linkTarget(file: string): string {
  const target = readlinkSync(file);
  if (process.platform === 'win32') return resolve(realpathSync(dirname(file)), target);
  // Not `resolve` or `join`: they drop `alias/..` as text, and when `alias` is itself a link, the system
  // goes to the parent of the folder it leads to.
  return isAbsolute(target) ? target : `${dirname(file)}/${target}`;
}

/** The file that `path` is or, for a link, leads to in the end, which need not be there. */
export function endOfLinks(path: string): string {
  try {
    return realpathSync.native(path); // the plain one drops `alias/..` as text too
  } catch (err) {
    if (!isNoSuchFile(err)) throw err; // links in a circle, for one
  }
  let file = path;
  while (existsSync(dirname(file)) && lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) file = linkTarget(file);
  return file;
}

/** One replacement: the file to replace, as it is now (`undefined` when it is not there), and the one beside it. */
interface Replacement {
  target: string;
  now?: Stats;
  /** `undefined` for what is not a plain file (a device, a pipe): it can only be written to. */
  temp?: string;
}

/** The name of a file beside: it must not end in `.json`, which makes an item. */
const [TEMP_PREFIX, TEMP_SUFFIX] = ['.zodal-', '.tmp'];

function planFor(path: string): Replacement {
  const target = endOfLinks(path);
  const now = statSync(target, { throwIfNoEntry: false });
  if (now && !now.isFile()) return { target };
  if (now) accessSync(target, constants.W_OK); // the last step asks for the folder's permission only
  // Not `join`, for the same reason as in `linkTarget`.
  return { target, now, temp: `${dirname(target)}/${TEMP_PREFIX}${randomUUID()}${TEMP_SUFFIX}` };
}

/** The files that writes to `folder` left when the process was stopped (or are writing now, from another process). */
export async function leftoversIn(folder: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(folder);
  } catch (err) {
    // A folder that may be written to but not listed: what is in it by its name can still be removed.
    if (isNoSuchFile(err) || ['EACCES', 'EPERM'].includes((err as NodeJS.ErrnoException).code ?? '')) return [];
    throw err;
  }
  return names.filter((name) => name.startsWith(TEMP_PREFIX) && name.endsWith(TEMP_SUFFIX)).map((name) => join(folder, name));
}

/** Made with no more permissions than the file it replaces has, and only where nothing is. */
const making = ({ now }: Replacement) => ({ flag: 'wx', mode: now ? now.mode & 0o777 : 0o666 });

/** The last step: give the new file the owner and the permissions of the old one, and its place. */
function putInPlace({ target, temp, now }: Replacement): void {
  if (now) {
    const made = statSync(temp!);
    if (made.uid !== now.uid || made.gid !== now.gid) chownSync(temp!, now.uid, now.gid);
    if ((made.mode & 0o777) !== (now.mode & 0o777)) chmodSync(temp!, now.mode & 0o777);
  }
  renameSync(temp!, target);
}

/** Failures that say "not in this folder", "not under that name" or "not this file", where writing in place may still do. */
const IN_PLACE_INSTEAD = new Set(['EACCES', 'EPERM', 'EROFS', 'EBUSY', 'EXDEV', 'ENAMETOOLONG', 'EINVAL', 'ENOTSUP', 'ENOSYS']);

/** Take the file beside away again, and throw `err` unless the write can be done in place instead. */
function giveUp(temp: string, err: unknown): void {
  try {
    unlinkSync(temp);
  } catch { /* it was not made */ }
  if (!IN_PLACE_INSTEAD.has(String((err as { code?: unknown }).code))) throw err;
}

export function replaceFileSync(path: string, content: string | Uint8Array): void {
  const plan = planFor(path);
  if (plan.temp) {
    try {
      writeFileSync(plan.temp, content, making(plan));
      return putInPlace(plan);
    } catch (err) {
      giveUp(plan.temp, err);
    }
  }
  writeFileSync(plan.target, content);
}

/** {@link replaceFileSync}, not waiting while the content is written. */
export async function replaceFile(path: string, content: string | Uint8Array): Promise<void> {
  const plan = planFor(path);
  if (plan.temp) {
    try {
      await fs.writeFile(plan.temp, content, making(plan));
      return putInPlace(plan);
    } catch (err) {
      giveUp(plan.temp, err);
    }
  }
  await fs.writeFile(plan.target, content);
}

/** One name for a folder, whichever link leads to it, also before it is made. */
function realFolder(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const full = resolve(path);
    return dirname(full) === full ? full : join(realFolder(dirname(full)), basename(full));
  }
}

/** The last call under way for each folder. One map for the process: `import` and `require` each load a copy of this module. */
const lastCalls: Map<string, Promise<unknown>> = ((globalThis as any)[Symbol.for('@zodal/store-fs/last-calls')] ??= new Map());

/**
 * Run `act` once every earlier call for the same folder is done, whichever provider made it: between its read and its
 * write no other call can change what it read. Within one process only. `act` must not wait for a turn itself.
 */
export function inTurn<R>(folder: string, act: () => Promise<R>): Promise<R> {
  const key = realFolder(folder);
  const run = (lastCalls.get(key) ?? Promise.resolve()).then(act);
  const done: Promise<unknown> = run.catch(() => {}).then(() => {
    if (lastCalls.get(key) === done) lastCalls.delete(key);
  });
  lastCalls.set(key, done);
  return run;
}
