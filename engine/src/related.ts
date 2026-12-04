import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Related } from "./items";

// Related docs belong to the conversation, which can come back under another pane key (reopened from history, /reload).
const FILE = process.env.HERDR_CHAT_RELATED ?? `${process.env.HOME}/.local/state/herdr-chat/related.json`;
const store: Record<string, Related[]> = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};

export const relatedStore = {
  off: false,
  get(session: string): Related[] | undefined {
    return store[session];
  },
  set(session: string, list: Related[]) {
    if (list.length) store[session] = list;
    else delete store[session];
    if (this.off) return;
    mkdirSync(dirname(FILE), { recursive: true });
    writeFileSync(FILE, JSON.stringify(store, null, 2));
  },
};
