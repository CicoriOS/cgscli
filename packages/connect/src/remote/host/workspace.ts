import { execFile } from "node:child_process";
import { watch, type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { contained, list, preview, RESULT_BYTES, stringArg, workspacePath, workspaceRoot, type Root } from "./workspace-files.ts";

const run = promisify(execFile);
const watches = new Map<string, { watcher: FSWatcher; revision: number; expiry: ReturnType<typeof setTimeout> }>();
let sequence = 0;

/** One expiring watch per real directory, shared across clients. */
function revision(root: string) {
  const current = watches.get(root);
  if (current) {
    current.expiry.refresh();
    return current.revision;
  }
  if (watches.size >= 64) throw new Error("Too many watched directories");
  const watcher = watch(root, { recursive: true, persistent: false }, (_, name) => {
    if (!name || !/(^|[\\/])(node_modules|\.git[\\/]objects)([\\/]|$)/.test(name)) entry.revision = ++sequence;
  });
  const close = () => {
    clearTimeout(entry.expiry);
    watcher.close();
    watches.delete(root);
  };
  const entry = { watcher, revision: ++sequence, expiry: setTimeout(close, 15000) };
  entry.expiry.unref();
  watcher.once("error", close);
  watches.set(root, entry);
  return entry.revision;
}

async function git(root: Root, args: string[], allowed: number[] = []): Promise<string> {
  try {
    const { stdout } = await run("git", ["--literal-pathspecs", ...args], {
      cwd: root.real, maxBuffer: RESULT_BYTES, timeout: 60000, windowsHide: true,
      env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    });
    return stdout;
  } catch (error) {
    const failure = error as { code?: number; stderr?: string; stdout?: string };
    if (typeof failure.code === "number" && allowed.includes(failure.code)) return failure.stdout ?? "";
    throw new Error(failure.stderr?.trim().slice(0, 4096) || "Git command failed: " + args[0]);
  }
}

function hash(value: unknown) {
  if (typeof value !== "string" || !/^[0-9a-f]{4,64}$/i.test(value)) throw new Error("Invalid commit");
  return value;
}
function counts(track = "") {
  return { ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0), behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0) };
}
function kind(code: string) {
  switch (code) {
    case "A": case "C": return "added";
    case "D": return "deleted";
    case "R": return "renamed";
    case "?": return "untracked";
    default: return "modified";
  }
}

async function status(root: Root) {
  const g = (...args: string[]) => git(root, args);
  let prefix: string;
  try { prefix = (await g("rev-parse", "--show-prefix")).trimEnd(); }
  catch (e) {
    if (e instanceof Error && /not a git repository/i.test(e.message)) return { isRepo: false, ahead: 0, behind: 0, files: [] };
    throw e;
  }
  const [out, symbolic, head, userName, userEmail] = await Promise.all([
    g("status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."),
    git(root, ["symbolic-ref", "--short", "-q", "HEAD"], [1]),
    git(root, ["rev-parse", "--verify", "-q", "--short", "HEAD"], [1]),
    git(root, ["config", "--get", "user.name"], [1]), git(root, ["config", "--get", "user.email"], [1]),
  ]);
  const branch = symbolic.trim();
  const [upstream, track] = branch ? (await g("for-each-ref", "--format=%(upstream:short)%00%(upstream:track)", "refs/heads/" + branch)).trimEnd().split("\0") : [];
  const parts = out.split("\0");
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const record = parts[i]!;
    if (!record) continue;
    const x = record[0]!, y = record[1]!, name = record.slice(3);
    if (x === "R" || x === "C") i++;
    if (!name.startsWith(prefix)) continue;
    const file = path.resolve(root.cwd, name.slice(prefix.length));
    if (!contained(root.cwd, file)) continue;
    if (x === "U" || y === "U" || x + y === "AA" || x + y === "DD") files.push({ path: file, status: "conflict", staged: false });
    else {
      if (x !== " " && x !== "?") files.push({ path: file, status: kind(x), staged: true });
      if (y !== " ") files.push({ path: file, status: kind(y), staged: false });
    }
  }
  return { isRepo: true, ...(branch ? { branch } : { detached: head.trim() }), ...(upstream ? { upstream } : {}), ...counts(track), files,
    ...(userName && userEmail ? { user: { name: userName.trim(), email: userEmail.trim() } } : {}) };
}

async function history(root: Root, limit: unknown) {
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) throw new Error("Invalid history limit");
  const count = Math.min(1000, limit);
  const ref = (name: string) => git(root, ["rev-parse", "--verify", "-q", name], [1]);
  if (!await ref("HEAD")) return [];
  async function log(range: string, direction: string) {
    const out = await git(root, ["log", "-n", String(count), "--format=%H%x00%s%x00%an%x00%ae%x00%ct", range]);
    return out.split("\n").filter(Boolean).map(line => {
      const [hash, subject, author, email, seconds] = line.split("\0");
      return { hash: hash!, subject, author, email, time: Number(seconds) * 1000, direction };
    });
  }
  if (!await ref("@{upstream}")) {
    const result = await log("HEAD", "shared");
    if (await git(root, ["for-each-ref", "--count=1", "refs/remotes"])) {
      const pending = new Set((await git(root, ["rev-list", "-n", String(count), "HEAD", "--not", "--remotes"])).split("\n"));
      for (const row of result) if (pending.has(row.hash)) row.direction = "outgoing";
    }
    return result;
  }
  const base = (await git(root, ["merge-base", "HEAD", "@{upstream}"], [1])).trim();
  const buckets = await Promise.all([log("HEAD..@{upstream}", "incoming"), log("@{upstream}..HEAD", "outgoing"), base ? log(base, "shared") : []]);
  return buckets.flat().sort((a, b) => b.time - a.time).slice(0, count);
}

async function operate(root: Root, operation: string, [a, b]: unknown[]): Promise<unknown> {
  const g = (...args: string[]) => git(root, args);
  switch (operation) {
    case "list": return list(root, a);
    case "read": return preview(root, a);
    case "revision": return revision(root.real);
    case "gitStatus": return status(root);
    case "gitLog": return history(root, a);
    case "gitCommitFiles": {
      const parts = (await g("show", "--format=", "--name-status", "-z", "--relative", "--first-parent", hash(a), "--", ".")).split("\0");
      const files = [];
      for (let i = 0; i < parts.length && parts[i]; i++) {
        const code = parts[i]![0]!;
        if (code === "R" || code === "C") i++;
        const name = parts[++i];
        if (!name) continue;
        const file = path.resolve(root.cwd, name);
        if (contained(root.cwd, file)) files.push({ path: file, status: kind(code), staged: false });
      }
      return files;
    }
    case "gitBranches": {
      const out = await g("for-each-ref", "--format=%(refname)%00%(upstream:short)%00%(upstream:track)%00%(authorname)%00%(authordate:unix)%00%(HEAD)", "refs/heads", "refs/remotes");
      const tracked = new Set<string>();
      const rows = [];
      for (const line of out.split("\n")) {
        const [ref, upstream, track, author, seconds, head] = line.split("\0");
        if (!ref) continue;
        const remote = ref.startsWith("refs/remotes/");
        if (remote && ref.endsWith("/HEAD")) continue;
        if (upstream) tracked.add(upstream);
        rows.push({ remote, name: ref.replace(/^refs\/(heads|remotes)\//, ""), current: head === "*", ...counts(track),
          ...(upstream ? { upstream } : {}), author, time: Number(seconds) * 1000 });
      }
      return rows.filter(row => !row.remote || !tracked.has(row.name)).sort((a,b) => Number(a.remote) - Number(b.remote) || Number(b.current) - Number(a.current) || b.time - a.time);
    }
    case "gitDiff": {
      const { rel, real } = await workspacePath(root, a);
      const options = ["--no-color", "--no-ext-diff", "--no-textconv", "--relative"];
      let patch: string;
      if (typeof b === "object" && b && "commit" in b) patch = await g("show", "--format=", "--first-parent", ...options, hash(b.commit), "--", rel);
      else if (b === "changes" || b === "staged") {
        if (b === "changes" && !(await fs.stat(real).catch(() => undefined))?.isFile()) return;
        if (await g("ls-files", "-z", "--", rel)) patch = await g("diff", ...options, ...(b === "staged" ? ["--cached"] : []), "--", rel);
        else if (b === "changes" && await g("ls-files", "--others", "--exclude-standard", "--", rel)) {
          patch = await git(root, ["diff", "--no-index", "--no-color", "--", "/dev/null", rel], [1]);
        } else return;
      } else throw new Error("Invalid diff target");
      return patch && !/^Binary files /m.test(patch) ? patch : undefined;
    }
    case "gitStage": case "gitUnstage": case "gitDiscard": {
      const paths = [];
      if (a === "all" && operation !== "gitDiscard") paths.push(".");
      else {
        if (!Array.isArray(a) || !a.length || a.length > 4096) throw new Error("Invalid file selection");
        for (const value of a) {
          const file = await workspacePath(root, value);
          if (file.rel === ".") throw new Error("Select individual files");
          paths.push(file.rel);
        }
      }
      if (operation === "gitStage") await g("add", "-A", "--", ...paths);
      else if (operation === "gitUnstage") await g("reset", "-q", "--", ...paths);
      else {
        const tracked = new Set((await g("ls-files", "-z", "--", ...paths)).split("\0"));
        const untracked = new Set((await g("ls-files", "--others", "--exclude-standard", "-z", "--", ...paths)).split("\0"));
        if (paths.some(name => !tracked.has(name) && !untracked.has(name))) throw new Error("File selection changed");
        const restore = paths.filter(name => tracked.has(name));
        if (restore.length) await g("restore", "--worktree", "--", ...restore);
        for (const name of paths) if (untracked.has(name)) await fs.unlink((await workspacePath(root, name)).file);
      }
      return;
    }
    case "gitCommit": await g("commit", "-m", stringArg(a)); return;
    case "gitCheckout": {
      const name = stringArg(a, 1024);
      if (name.startsWith("-") || name === "HEAD" || name.endsWith("/HEAD")) throw new Error("Invalid branch name");
      await g("check-ref-format", "refs/heads/" + name);
      if (b === true) await g("switch", "-c", name);
      else if (await git(root, ["rev-parse", "--verify", "-q", "refs/heads/" + name], [1])) await g("switch", name);
      else await g("switch", "--track", name);
      return;
    }
    case "gitFetch": await g("fetch", "--quiet"); return;
    case "gitPull": await g("pull", "--no-rebase", "--no-edit"); return;
    case "gitPush": {
      const branch = (await g("symbolic-ref", "--short", "HEAD")).trim();
      if (await git(root, ["rev-parse", "--verify", "-q", "@{upstream}"], [1])) await g("push", "--quiet");
      else await g("push", "--quiet", "--set-upstream", "origin", branch);
      return;
    }
    default: throw new Error("Unsupported workspace operation");
  }
}

export async function workspaceOperation(cwd: string, operation: string, args: unknown[]): Promise<unknown> {
  const result = await operate(await workspaceRoot(cwd), operation, args);
  if (result !== undefined && Buffer.byteLength(JSON.stringify(result)) > RESULT_BYTES) throw new Error("Remote result too large");
  return result;
}
