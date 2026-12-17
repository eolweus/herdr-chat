import { chatInfo, knownChats } from "./chats.js";
import { boardFor } from "./board.js";
import { chatRef, tokenizeRefs } from "./refs.js";
import { localName } from "./machine.js";

const LEAD = /^\s*((?:@[\w-]+[\s,]*)+)/;

// Board members first, then any other open chat, which goes in as a reference its agent can read.
export function mentionMatches(view, q) {
  q = q.toLowerCase();
  const b = boardFor(view.key, view.machine, () => view.cx?.notify());
  const members = (b?.members ?? []).filter((m) => m.name !== b.me && m.status !== "closed").map((m) => {
    const title = chatInfo(m.key, m.machine ?? null)?.title;
    return { mention: "member", name: m.name, raw: title, description: [title, m.machine, m.status && m.status !== "unknown" ? m.status : null, m.result].filter(Boolean).join(" · ") };
  });
  if (b?.me === "coordinator") members.push({ mention: "member", name: "all", description: "every worker on this chat's board" });
  // Only chats with an open pane, by the name people see, with the board name it answers to beside it.
  const seen = new Set();
  const chats = knownChats().filter((x) => {
    const id = `${x.chat.machine ?? ""}|${x.chat.key}`;
    if (!x.live || x.chat.key === view.key || seen.has(id)) return false;
    seen.add(id);
    return true;
  }).map((x) => {
    const title = x.title || "untitled";
    return { mention: "chat", name: title, raw: [x.chat.title, x.tab, x.name && `@${x.name}`].filter(Boolean).join(" "),
      description: [x.name && `@${x.name}`, x.chat.machine ?? localName(), x.chat.folder].filter(Boolean).join(" · "), chat: { ...x.chat, title } };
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
