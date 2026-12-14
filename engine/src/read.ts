import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import type { Item } from "./items";
import { Normalizer } from "./normalizer";
import { beforeCompacts } from "./history";

export type Indexed = { backend: string; cwd: string; key?: string; at: number };

const INDEX_FILE = process.env.HERDR_CHAT_SESSIONS ?? `${process.env.HOME}/.local/state/herdr-chat/sessions.json`;
let index: Record<string, Indexed> | null = null;
let saving: ReturnType<typeof setTimeout> | null = null;

function load(): Record<string, Indexed> {
  if (index) return index;
  try { index = JSON.parse(readFileSync(INDEX_FILE, "utf8")); } catch { index = {}; }
  return index!;
}

export function indexed(id: string): Indexed | undefined {
  return load()[id];
}

export function remember(id: string, e: Omit<Indexed, "at">) {
  const all = load(), was = all[id];
  if (was && was.backend === e.backend && was.cwd === e.cwd && (was.key ?? null) === (e.key ?? was.key ?? null)) return;
  all[id] = { ...was, ...e, at: Date.now() };
  saving ??= setTimeout(() => {
    saving = null;
    mkdirSync(dirname(INDEX_FILE), { recursive: true });
    writeFileSync(INDEX_FILE, JSON.stringify(index));
  }, 1000);
}

export async function claudeRead(id: string, cwd: string): Promise<Item[]> {
  const n = new Normalizer(cwd);
  const later = await getSessionMessages(id, { dir: existsSync(cwd) ? cwd : undefined, includeSystemMessages: true });
  for (const m of [...await beforeCompacts(id, later).catch(() => []), ...later]) n.feed({ ...m, isReplay: true });
  n.endTurn();
  return n.items;
}

const cut = (s: unknown, n: number) => {
  const t = String(s ?? "").split(/\s+/).join(" ").trim();
  return t.length <= n ? t : t.slice(0, n - 1) + "…";
};

export function chatText(items: Item[]) {
  const out: string[] = [];
  for (const i of items) {
    if (i.kind === "user" && i.text.trim()) out.push(`## User\n${i.text.trim()}`);
    else if (i.kind === "text" && i.text.trim()) out.push(`## Assistant\n${i.text.trim()}`);
    else if (i.kind === "tool") {
      out.push(`[tool ${i.name}: ${cut([i.verb, i.meta].filter(Boolean).join(" "), 240)}]`);
      if (i.result) out.push(`[result: ${cut(i.result, 240)}]`);
    } else if (i.kind === "question" && i.answers) out.push(`[asked: ${cut(Object.entries(i.answers).map(([q, a]) => `${q} → ${a}`).join("; "), 240)}]`);
  }
  return out;
}

export function render(head: string, entries: string[], tail: number) {
  const lines = [head];
  if (tail && entries.length > tail) {
    lines.push(`(${entries.length - tail} earlier entries left out; --all shows them)`);
    entries = entries.slice(-tail);
  }
  return [...lines, entries.join("\n\n")].join("\n");
}
