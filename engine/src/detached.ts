import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import type { Detached } from "./items";
import type { Proc } from "./memory";

export const DETACH_ROOT = `${process.env.HOME}/.local/state/detach`;
const KEEP_MS = 12 * 3600_000;
const SCAN_MS = 30 * 86400_000;
const SETTLE_MS = 60_000;
const MAX = 10;

export function labelOf(label: string): { name: string; started: number } | null {
  const m = /^detach\.(.+)\.(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)\.\d+$/.exec(label);
  if (!m) return null;
  const [, name, y, mo, d, h, mi, s] = m;
  return { name: name!, started: new Date(+y!, +mo! - 1, +d!, +h!, +mi!, +s!).getTime() };
}

// env.sh is `export -p`, so a value is a bash double-quoted string.
export function chatKeyOf(env: string): string | null {
  const m = /^declare -x HERDR_CHAT_KEY="((?:[^"\\]|\\.)*)"$/m.exec(env);
  return m ? m[1]!.replace(/\\(.)/g, "$1") || null : null;
}

// --notify appends the handoff's own output after the exit line.
export function exitOf(log: string): number | null {
  const all = [...log.matchAll(/^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\] exit (\d+)$/gm)];
  return all.length ? Number(all.at(-1)![1]) : null;
}

function tail(path: string, bytes = 8192): string {
  const fd = openSync(path, "r");
  try {
    const size = statSync(path).size;
    const buf = Buffer.alloc(Math.min(bytes, size));
    readSync(fd, buf, 0, buf.length, Math.max(0, size - buf.length));
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

type Known = { key: string | null; name: string; started: number; seen?: boolean; ended?: number; code?: number | null };
const known = new Map<string, Known>();

/** This machine's detach jobs by the chat that started them: running ones, and those that ended in the last 12 hours. */
export function detachedJobs(procs: Proc[], root = DETACH_ROOT, now = Date.now()): Map<string, Detached[]> {
  let labels: string[];
  try {
    labels = readdirSync(root);
  } catch {
    return new Map();
  }
  const here = new Set(labels.map((l) => `${root}/${l}`));
  for (const dir of known.keys()) if (dir.startsWith(`${root}/`) && !here.has(dir)) known.delete(dir);
  const running = new Set(procs.flatMap((p) => /\/(detach\.[^/\s]+)\/run\.sh\b/.exec(p.args)?.[1] ?? []));
  const out = new Map<string, Detached[]>();
  for (const label of labels) {
    const dir = `${root}/${label}`;
    let k = known.get(dir);
    if (!k) {
      const l = labelOf(label);
      if (!l || now - l.started > SCAN_MS) continue;
      // detach writes cmd after env.sh, so until then env.sh may be missing or half written.
      if (!existsSync(`${dir}/cmd`)) continue;
      let key: string | null = null;
      try { key = chatKeyOf(readFileSync(`${dir}/env.sh`, "utf8")); } catch {}
      k = { key, ...l };
      known.set(dir, k);
    }
    if (!k.key) continue;
    const log = `${dir}/log`;
    const live = running.has(label);
    if (live) { delete k.ended; k.seen = true; }
    else if (k.ended === undefined) {
      let mtime: number;
      try { mtime = statSync(log).mtimeMs; } catch { continue; }
      const code = exitOf(tail(log));
      // Never seen in ps and no exit line: it may not have started yet, so wait for the log to go quiet.
      if (code === null && !k.seen && now - mtime < SETTLE_MS) continue;
      k.ended = mtime;
      k.code = code;
    }
    if (!live && now - k.ended! > KEEP_MS) continue;
    const job: Detached = { label, name: k.name, log, started: k.started, running: live, ended: live ? null : k.ended!, code: live ? null : k.code ?? null };
    out.set(k.key, [...(out.get(k.key) ?? []), job]);
  }
  for (const [key, jobs] of out) out.set(key, jobs.sort((a, b) => Number(b.running) - Number(a.running) || b.started - a.started).slice(0, MAX));
  return out;
}
