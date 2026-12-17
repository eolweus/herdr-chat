import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { HOME, PANES_FILE } from "./config";
import { status as hubStatus, type Repos } from "./hub";
import { machineName } from "./machine";

const FILE = process.env.HERDR_CHAT_PROJECTS ?? `${process.env.HERDR_CHAT_CONFIG ?? `${HOME}/.config/herdr-chat`}/projects.yaml`;
// The last list each other machine shared, so an offline machine's repos are still known.
const CACHE = `${dirname(PANES_FILE)}/repos.json`;

type Table = Record<string, Record<string, string>>;
let read: { mtime: number; table: Table } = { mtime: -1, table: {} };

function table(): Table {
  try {
    const mtime = statSync(FILE).mtimeMs;
    if (mtime !== read.mtime) read = { mtime, table: (Bun.YAML.parse(readFileSync(FILE, "utf8")) as Table) ?? {} };
  } catch {
    read = { mtime: -1, table: {} };
  }
  return read.table;
}

export function ownRepos(): Repos {
  const me = machineName();
  return Object.fromEntries(Object.entries(table()).flatMap(([repo, at]) => typeof at?.[me] === "string" ? [[repo, at[me]]] : []));
}

function cached(): Record<string, Repos> {
  try { return existsSync(CACHE) ? JSON.parse(readFileSync(CACHE, "utf8")) : {}; } catch { return {}; }
}

// machine -> repo -> path. A list a machine shared replaces its column in this machine's file.
export function allRepos(): Record<string, Repos> {
  const out: Record<string, Repos> = {};
  for (const [repo, at] of Object.entries(table())) for (const [m, path] of Object.entries(at ?? {})) (out[m] ??= {})[repo] = String(path);
  const cache = cached();
  let changed = false;
  for (const m of hubStatus().members as { machine: string; repos?: Repos | null }[]) {
    if (!m.repos || m.machine === machineName()) continue;
    if (JSON.stringify(cache[m.machine]) !== JSON.stringify(m.repos)) { cache[m.machine] = m.repos; changed = true; }
  }
  if (changed) {
    mkdirSync(dirname(CACHE), { recursive: true });
    writeFileSync(CACHE, JSON.stringify(cache, null, 2));
  }
  for (const [m, repos] of Object.entries(cache)) out[m] = repos;
  out[machineName()] = ownRepos();
  return out;
}
