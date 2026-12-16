import * as messages from "./messages";
import { panes, savePanes, sessions, type Pane } from "./panes";

// The one place a handoff's lifecycle is decided: open, closing once its turn ends, or closed.
export type Lifecycle = "open" | "closing" | "closed";

// The handoff listener waited this long for a turn to end before closing anyway.
const TURN_MAX_MS = 2 * 3600_000;
const stamp = () => new Date().toISOString();

// Closes not yet acted on, by handoff: once the listener has handled one, the pane's own state says what happened.
const SETTLED = ["done", "archived", "failed", "refused", "rejected", "closed"];
function closesAsked() {
  const at = new Map<string, number>();
  for (const e of messages.list({ all: true })) {
    if (e.close && !SETTLED.includes(e.state.status)) at.set(e.close, Math.max(at.get(e.close) ?? 0, Date.parse(e.created)));
  }
  return at;
}

const asked = (closes: Map<string, number>, id: string, since?: string | null) => (closes.get(id) ?? 0) > (since ? Date.parse(since) : 0);

export function lifecycle(p: Pane, closes = closesAsked()): Lifecycle {
  if (p.closed) return "closed";
  return p.closing || (p.handoff && asked(closes, p.handoff.id, p.reopened)) ? "closing" : "open";
}

// A handoff closed while its tab stays open is still that tab's handoff, so the sidebar keeps it under its sender.
export function list(shown: Set<string | undefined>) {
  const closes = closesAsked();
  // Kept a while after closing too, so a tab on another machine sees it close and closes itself.
  const recent = (p: Pane) => Date.now() - Date.parse(p.closed!) < 10 * 60_000;
  return Object.entries(panes).filter(([key, p]) => p.handoff && (!p.closed || shown.has(key) || recent(p))).map(([key, p]) => {
    const s = sessions.get(key);
    return {
      key, cwd: p.cwd, session: p.session, ...p.handoff!, message: undefined, status: s?.activity ?? "idle",
      title: p.handoff!.title, name: s?.state.title ?? null, state: lifecycle(p, closes), closed: p.closed ?? null, reopened: p.reopened ?? null,
    };
  });
}

export function closeNow(key: string) {
  const s = sessions.get(key);
  if (s) {
    s.close();
    sessions.delete(key);
    for (const c of s.clients) c.send({ type: "error", message: "This session was closed" });
  }
  const p = panes[key];
  if (!p) return;
  delete p.closing;
  p.closed = stamp();
  savePanes();
  if (p.handoff && messages.get(p.handoff.id)) messages.setState(p.handoff.id, { closed: p.closed });
}

// After its turn, so a handoff marked done mid-turn finishes what it was doing.
export function close(key: string, afterTurn: boolean): Lifecycle {
  const p = panes[key];
  if (afterTurn && p && sessions.get(key)?.activity === "working") {
    p.closing ??= stamp();
    savePanes();
    return "closing";
  }
  closeNow(key);
  return "closed";
}

// A tab opening a closed handoff shows it again, so it's open again; an earlier close no longer counts.
export function reopen(key: string) {
  const p = panes[key];
  if (!p?.handoff || !p.closed) return;
  delete p.closed;
  p.reopened = stamp();
  savePanes();
}

// What `handoff close`, the sidebar and a handoff's own pane send: a signed close to the machine running it.
export async function askClose(id: string) {
  const orig = messages.get(id);
  if (!orig || orig.re || orig.close) throw new Error(`${id} isn't a handoff this machine knows`);
  const to = orig.to.split("/")[0]!;
  const msg = await messages.post({ to, close: id, title: `close ${id}`, body: "close" });
  return { id: msg.id, to };
}

export function startClosing() {
  setInterval(() => {
    for (const [key, p] of Object.entries(panes)) {
      if (!p.closing || p.closed) continue;
      if (sessions.get(key)?.activity !== "working" || Date.now() - Date.parse(p.closing) > TURN_MAX_MS) closeNow(key);
    }
  }, 3000);
}
