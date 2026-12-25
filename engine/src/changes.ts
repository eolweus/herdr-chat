import { spawnSync } from "bun";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { HOME, PANES_FILE } from "./config";
import type { Item, Output, RepoChange } from "./items";

const PR = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;

// PRs this chat made or worked on through gh.
export function prsOf(items: Item[]): string[] {
  const out = new Set<string>();
  for (const i of items) {
    if (i.kind !== "tool" || i.name !== "Bash" || !/\bgh\s+pr\b/.test(i.detail ?? "")) continue;
    for (const m of `${i.detail}\n${i.result ?? ""}`.matchAll(PR)) out.add(`https://github.com/${m[1]}/pull/${m[2]}`);
  }
  return [...out];
}

type Repo = { root: string; remote: string | null; linked: boolean };

const repos = new Map<string, Repo>();

// Linked worktree -> its main checkout, kept on disk: once a worktree is removed, nothing else says where its commits went.
const WORKTREES = `${dirname(PANES_FILE)}/worktrees.json`;
let mains: Record<string, string> | null = null;
const mainOf = () => (mains ??= (() => { try { return JSON.parse(readFileSync(WORKTREES, "utf8")); } catch { return {}; } })()) as Record<string, string>;

function remember(root: string, main: string) {
  if (mainOf()[root] === main) return;
  mainOf()[root] = main;
  try {
    mkdirSync(dirname(WORKTREES), { recursive: true });
    writeFileSync(WORKTREES, JSON.stringify(mainOf(), null, 2));
  } catch {}
}

function repoAt(root: string): Repo {
  const known = repos.get(root);
  if (known) return known;
  let linked = false;
  if (statSync(`${root}/.git`).isFile()) {
    const main = readFileSync(`${root}/.git`, "utf8").match(/^gitdir: (.+)\/\.git\/worktrees\/[^/\n]+\s*$/)?.[1];
    if (main) { linked = true; remember(root, main); }
  }
  const url = spawnSync(["git", "-C", root, "remote", "get-url", "origin"]).stdout.toString().trim();
  const repo = { root, remote: url.match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1] ?? null, linked };
  repos.set(root, repo);
  return repo;
}

/** The repo a folder is in and its path there. A removed worktree's folders are looked up in its main checkout. */
function lookup() {
  const seen = new Map<string, { repo: Repo; at: string } | null>();
  const find = (dir: string) => {
    if (seen.has(dir)) return seen.get(dir)!;
    let hit: { repo: Repo; at: string } | null = null;
    for (let d = dir; d && d !== "/" && d !== "."; d = dirname(d)) {
      if (existsSync(`${d}/.git`)) hit = { repo: repoAt(d), at: dir };
      else if (mainOf()[d] && existsSync(`${mainOf()[d]}/.git`)) hit = { repo: repoAt(mainOf()[d]!), at: mainOf()[d] + dir.slice(d.length) };
      if (hit) break;
    }
    seen.set(dir, hit);
    return hit;
  };
  return Object.assign(find, { clear: () => seen.clear() });
}

// Commands that can change files. Matching too much is harmless: git decides which of the named files did change.
const WRITES = new RegExp([
  String.raw`\bsed\s+(?:-\w+\s+)*-\w*i`, String.raw`\bperl\s+-\w*i`,
  String.raw`\bgit\s+(?:-[cC]\s+\S+\s+)*(?:commit|apply|am|cherry-pick|mv|rm|merge|rebase|revert|checkout|restore|reset|stash|worktree\s+add)\b`,
  String.raw`\bwrite_text\b`, String.raw`\bwriteFile`, String.raw`\bBun\.write\b`, String.raw`\bopen\([^)\n]*,\s*['"][wax]`,
  String.raw`\*\*\* (?:Add|Update|Delete) File`, String.raw`(?:^|[\s;&|(])(?:cp|mv|rm|tee|patch|rsync)\s`,
  String.raw`(?:^|[^-=<>&\d])>{1,2}\s*(?!/dev/|/tmp/|[&=>])[\w~./"'$]`,
  String.raw`\b(?:prettier|eslint|biome|ruff|gofmt|black|codegen)\b|\b(?:npm|pnpm|bun|yarn|uv|cargo|go)\s+(?:i|install|add|remove|update|lock|sync|fmt|generate|run)\b`,
].join("|"), "m");
const REMOTE = /\bssh\s[^'"\n]*(?:'[^']*'|"[^"]*")/g;
const CD = /(?:^|[;&|\n({]|\b(?:then|do)\b)\s*cd\s+("[^"\n]+"|'[^'\n]+'|[^\s;&|)]+)|\bgit\s+-C\s+("[^"\n]+"|'[^'\n]+'|\S+)/g;
const RESET = /Shell cwd was reset to (\S.*)/;
const PATHS = /(?:[\w.@~+\-/]|\[[\w.]+\]|\(\w+\)(?=\/))+/g;
const named = (t: string) => t.length > 2 && t.length < 300 && (/[./]/.test(t.slice(1)) || /^(?:Make|Docker|Just)file$/.test(t)) && !t.endsWith("/");
const absolute = (p: string, dir: string) => {
  const bare = p.replace(/^["']|["']$/g, "").replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, HOME);
  return resolve(dir, bare);
};

const ADDED = /\bgit\s+(?:-C\s+\S+\s+)?worktree\s+add\s+((?:-[bB]\s+\S+\s+|-\S+\s+)*)("[^"\n]+"|'[^'\n]+'|[^\s;&|)]+)/g;
const isFile = (p: string) => statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;

type Command = { added: string[]; dirs: { path: string; git: boolean }[]; writes: boolean; names: string[] };
const parsed = new Map<string, Command>();

function parse(command: string): Command {
  const hit = parsed.get(command);
  if (hit) return hit;
  const text = command.replace(REMOTE, " ");
  const writes = WRITES.test(text);
  const out = {
    added: [...text.matchAll(ADDED)].map((m) => m[2]!),
    dirs: [...text.matchAll(CD)].map((m) => ({ path: (m[1] ?? m[2])!, git: !m[1] })),
    writes,
    names: writes ? [...new Set(text.match(PATHS)?.filter(named) ?? [])] : [],
  };
  if (parsed.size > 5000) parsed.clear();
  parsed.set(command, out);
  return out;
}

const MAX_PATHS = 500;

/**
 * The repos this chat changed, its worktrees first, then last changed first: from its edits, and from shell commands that write files.
 * cwd: where the chat's shell starts. at of rows without one comes from the end of the turn before.
 */
export function reposOf(items: Item[], outputs: Output[], isEdit: (i: Item) => boolean, cwd: string): RepoChange[] {
  const find = lookup();
  const by = new Map<string, RepoChange & { files_: Set<string> }>();
  const touch = (dir: string, at: number | undefined, file?: string) => {
    const hit = find(dir);
    if (!hit) return null;
    const { repo } = hit;
    const c = by.get(repo.root) ?? { root: repo.root, name: basename(repo.root), remote: repo.remote, add: 0, del: 0, files: 0, since: null, paths: [], whole: false, files_: new Set<string>() };
    if (at && (!c.since || at < c.since)) c.since = at;
    if (file) c.files_.add(`${hit.at}/${file}`.slice(repo.root.length + 1));
    by.delete(repo.root);
    by.set(repo.root, c);
    return { c, repo, moved: hit.at !== dir };
  };
  let shell = cwd, ended: number | undefined;
  for (const i of items) {
    if (i.kind === "turn_end") ended = i.at;
    if (i.kind !== "tool") continue;
    const at = i.at ?? ended;
    if (isEdit(i)) touch(dirname(i.path!), at, basename(i.path!));
    if (i.name !== "Bash" || !i.detail || i.status === "running") continue;
    const cmd = parse(i.detail);
    const dirs = [shell];
    for (const d of cmd.dirs) {
      const path = absolute(d.path, shell);
      dirs.push(path);
      if (!d.git) shell = path;
    }
    const reset = i.result?.match(RESET)?.[1];
    if (reset) shell = reset.trim();
    if (!cmd.writes) continue;
    for (const a of cmd.added) {
      const repo = dirs.map((d) => find(d)?.repo).find(Boolean);
      const main = repo?.linked ? mainOf()[repo.root] : repo?.root;
      for (const p of new Set(dirs.map((d) => absolute(a, d)))) if (main && !existsSync(p) && i.status === "ok" && !/[$*]/.test(p)) { remember(p, main); find.clear(); }
    }
    for (const name of cmd.names) {
      for (const p of name.startsWith("/") || name.startsWith("~") ? [absolute(name, "/")] : new Set(dirs.map((d) => absolute(name, d)))) {
        const hit = find(dirname(p));
        if (!hit) {
          if (existsSync(`${p}/.git`)) touch(p, at);
          continue;
        }
        if (existsSync(`${p}/.git`)) { touch(p, at); continue; }
        if (isFile(`${hit.at}/${basename(p)}`)) touch(dirname(p), at, basename(p));
      }
    }
    for (const d of dirs.length > 1 ? dirs.slice(1) : dirs) {
      const r = touch(d, at);
      // A worktree is one piece of work, so all of it counts, named in a command or not.
      if (r?.repo.linked && !r.moved) r.c.whole = true;
    }
  }
  for (const o of outputs) {
    const hit = find(dirname(o.path));
    const c = hit && by.get(hit.repo.root);
    if (!c) continue;
    c.add += o.add;
    c.del += o.del;
    c.files++;
  }
  return [...by.values()].reverse().filter((c) => c.whole || c.files_.size)
    .sort((a, b) => Number(b.whole) - Number(a.whole))
    .map(({ files_, ...c }) => ({ ...c, paths: c.whole ? [] : [...files_].slice(-MAX_PATHS) }));
}
