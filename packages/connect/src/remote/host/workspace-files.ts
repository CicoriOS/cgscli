import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";

// Leave space for the request id, response envelope, and RTC sequence wrapper.
export const RESULT_BYTES = 12 * 1024 * 1024;
const TEXT_BYTES = 1024 * 1024;
const IMAGE_BYTES = 8 * 1024 * 1024;
const imageTypes = new Map(Object.entries({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif', '.svg': 'image/svg+xml',
}));

export function stringArg(value: unknown, max = 32768): string {
  if (typeof value !== 'string' || !value || value.length > max || value.includes('\0')) throw new Error('Invalid workspace argument');
  return value;
}

export function contained(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export type Root = { cwd: string; real: string };

export async function workspaceRoot(cwd: string): Promise<Root> {
  if (!path.isAbsolute(stringArg(cwd))) throw new Error('Workspace must be an absolute directory');
  const real = await fs.realpath(cwd);
  if (!(await fs.stat(real)).isDirectory()) throw new Error('Workspace is not a directory');
  return { cwd: path.resolve(cwd), real };
}

function checkPath(root: string, file: string) {
  if (!contained(root, file)) throw new Error('Path is outside the workspace');
  if (path.relative(root, file).split(path.sep).some(p => /^\.git$/i.test(p))) throw new Error('Git metadata is not a workspace file');
}

/** Keep display spelling separate from the checked physical path. Deleted Git paths can have missing parents. */
export async function workspacePath(root: Root, value: unknown) {
  const file = path.resolve(root.cwd, stringArg(value));
  checkPath(root.cwd, file);
  let prefix = file;
  while (true) {
    try {
      const real = path.join(await fs.realpath(prefix), path.relative(prefix, file));
      checkPath(root.real, real);
      return { file, real, rel: path.relative(root.cwd, file).split(path.sep).join('/') || '.' };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || prefix === root.cwd) throw err;
      // A dangling symlink is not a missing directory that can be appended to a safe prefix.
      const entry = await fs.lstat(prefix).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
      if (entry?.isSymbolicLink()) throw new Error('Unresolved workspace symlink');
      prefix = path.dirname(prefix);
    }
  }
}

export async function list(root: Root, dir: unknown) {
  const { file, real } = await workspacePath(root, dir);
  const entries: { name: string; path: string; dir: boolean }[] = [];
  let bytes = 2;
  for await (const item of await fs.opendir(real)) {
    if (item.name.toLowerCase() === '.git') continue;
    const child = path.join(file, item.name);
    let isDir = item.isDirectory();
    if (item.isSymbolicLink()) {
      try { isDir = (await fs.stat((await workspacePath(root, child)).real)).isDirectory(); } catch { isDir = false; }
    }
    const entry = { name: item.name, path: child, dir: isDir };
    bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (bytes > RESULT_BYTES) throw new Error('Directory listing exceeds the remote response limit');
    entries.push(entry);
  }
  return entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

export async function preview(root: Root, value: unknown) {
  const { file, real } = await workspacePath(root, value);
  const mime = imageTypes.get(path.extname(file).toLowerCase());
  const limit = mime ? IMAGE_BYTES : TEXT_BYTES;
  const before = await fs.stat(real);
  if (!before.isFile()) throw new Error('Not a regular workspace file');
  const handle = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw new Error('Workspace file changed before it was opened');
    if (stat.size > limit) return { kind: 'large', size: stat.size };
    const buffer = Buffer.allocUnsafe(stat.size);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const after = await handle.stat();
    if (after.size > limit) return { kind: 'large', size: after.size };
    if (after.size !== size || after.mtimeMs !== stat.mtimeMs) throw new Error('Workspace file changed during preview');
    const data = buffer.subarray(0, size);
    if (mime) return { kind: 'image', url: `data:${mime};base64,${data.toString('base64')}` };
    return data.subarray(0, 8000).includes(0) ? { kind: 'binary' } : { kind: 'text', text: data.toString('utf8') };
  } finally { await handle.close(); }
}
