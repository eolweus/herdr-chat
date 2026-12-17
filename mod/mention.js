import { spaces } from "herdr";
import { chatSnapshot } from "./chats.js";
import { boardFor } from "./board.js";
import { chatRef, tokenizeRefs } from "./refs.js";
import { localName } from "./machine.js";

const LEAD = /^\s*((?:@[\w-]+[\s,]*)+)/;

// Board members first, then any other open chat, which goes in as a reference its agent can read.
export function mentionMatches(view, q) {
  q = q.toLowerCase();
  const b = boardFor(view.key, view.machine, () => view.cx?.notify());
  const members = (b?.members ?? []).filter((m) => m.name !== b.me && m.status !== "closed").map((m) => ({
    mention: "member", name: m.name,
    description: [m.machine, m.status && m.status !== "unknown" ? m.status : null, m.result].filter(Boolean).join(" · "),
  }));
  if (b?.me === "coordinator") members.push({ mention: "member", name: "all", description: "every worker on this chat's board" });
  // Only chats with a live pane; the tab's name is what people see, so it's searched and shown too.
  const { chats: all, ps } = chatSnapshot();
  const tabs = new Map(spaces().flatMap((s) => s.tabs ?? []).map((t) => [t.id, t]));
  const tabOf = new Map(ps.map((p) => [p.pane, tabs.get(p.tab)]));
  const seen = new Set();
  const chats = Object.entries(all).filter(([pane, c]) => {
    const id = `${c?.machine ?? ""}|${c?.key}`;
    if (!c?.key || c.key === view.key || !tabOf.has(pane) || seen.has(id)) return false;
    seen.add(id);
    return true;
  }).map(([pane, c]) => {
    const tab = tabOf.get(pane);
    const title = c.handoffTitle || (tab?.named ? tab.name : null) || c.title || "untitled";
    return { mention: "chat", name: title, raw: [c.title, tab?.name].join(" "), description: `${c.machine ?? localName()} · ${c.folder ?? ""}`, chat: { ...c, title } };
  });
  // Words split on - or _ (the token has no spaces) each have to appear somewhere: the name, the raw title, where it runs, or its key.
  const words = q.split(/[\s_-]+/).filter(Boolean);
  const hay = (x) => [x.name, x.raw, x.chat?.key, x.description].filter(Boolean).join(" ").toLowerCase();
  const hit = (x) => words.every((w) => hay(x).includes(w));
  const name = (x) => x.name.toLowerCase();
  const rank = (x) => (name(x).startsWith(q) ? 0 : words.every((w) => name(x).includes(w)) ? 1 : 2);
  const sorted = (xs) => xs.filter(hit).sort((a, b) => rank(a) - rank(b));
  return [...sorted(members), ...sorted(chats)].slice(0, 8);
}

export function insertMention(view, tok, pick, cx) {
  const v = view.input.value();
  const text = pick.mention === "member" ? `@${pick.name}` : chatRef(pick.chat);
  const head = v.slice(0, tok.start) + text + " ";
  view.input.set_value(head + v.slice(tok.end));
  view.input.set_selected_range({ start: head.length, end: head.length });
  if (pick.mention === "chat") tokenizeRefs(view.input);
  view.commandAt = 0;
  cx.notify();
}

// A message that starts by naming board members goes to the board, not to this chat's agent.
export function boardPost(view, text) {
  const b = boardFor(view.key, view.machine);
  const lead = text.match(LEAD);
  if (!b || !lead) return null;
  const names = [...lead[1].matchAll(/@([\w-]+)/g)].map((x) => x[1].toLowerCase());
  const known = new Set(b.members.map((m) => m.name));
  const ok = names.every((n) => (n === "all" ? b.me === "coordinator" : known.has(n) && n !== b.me));
  return ok ? { type: "board_post", text } : null;
}
