import { panes, setShared, shared, spaces } from "herdr";

export function setChat(map, id, value) {
  const key = `herdr-chat:${map}`;
  const all = shared(key) ?? {};
  if (value == null ? !(id in all) : JSON.stringify(all[id]) === JSON.stringify(value)) return;
  const next = { ...all };
  if (value == null) delete next[id]; else next[id] = value;
  setShared(key, next);
}

// Fields only the side panel shows, in module scope (shared by every copy of this mod) and by chat key, since a pane id can briefly be claimed by the wrong chat.
// A layout reload gives the panel newer code than open chats, and copies on different versions don't share it, so running tasks and todos also go in herdr-chat:chats.
export const details = new Map();

// Each shared()/panes() call copies the whole value out of Herdr, so lookups made per rendered item share one copy.
let snap = null;
export function chatSnapshot() {
  if (snap && Date.now() - snap.at < 250) return snap;
  const chats = shared("herdr-chat:chats") ?? {};
  const ps = panes();
  const byKey = new Map(ps.filter((p) => p.mod === "herdr-chat" && chats[p.pane]).map((p) => [chats[p.pane].key, p.pane]));
  snap = { at: Date.now(), chats, ps, byKey };
  return snap;
}

const SWEEP_MS = 5 * 60 * 1000;
let sweptAt = Date.now() - SWEEP_MS + 60000;

// owners/homes outlive close() so a reload keeps its pane; entries for panes and tabs that are gone are dropped here.
const KEPT = ["key", "pane", "machine", "backend", "session", "folder", "branch", "model", "mode", "context", "related", "title", "handoffTitle", "tasks"];
let slimmed = false;

// Chats that never run (an unopened tab) keep entries in the old, heavy shape, which outlives restarts.
function slimChats() {
  slimmed = true;
  const all = shared("herdr-chat:chats") ?? {};
  if (!Object.values(all).some((v) => v && Object.keys(v).some((k) => !KEPT.includes(k)))) return;
  setShared("herdr-chat:chats", Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v && Object.fromEntries(KEPT.filter((f) => f in v).map((f) => [f, v[f]]))])));
}

export function sweepChats() {
  if (!slimmed) slimChats();
  if (Date.now() - sweptAt < SWEEP_MS) return;
  sweptAt = Date.now();
  const sp = spaces();
  const livePanes = new Set(panes().map((p) => p.pane));
  const liveTabs = new Set(sp.flatMap((s) => (s.tabs ?? []).map((t) => t.id)));
  const shown = new Set(sp.map((s) => s.machine ?? null));
  const dead = (live, id) => typeof id === "string" && !live.has(id) && shown.has(id.includes("/") ? id.split("/")[0] : null);
  const prune = (map, gone) => {
    const all = shared(`herdr-chat:${map}`) ?? {};
    const keep = Object.fromEntries(Object.entries(all).filter(([k, v]) => !gone(k, v)));
    if (Object.keys(keep).length !== Object.keys(all).length) setShared(`herdr-chat:${map}`, keep);
  };
  for (const map of ["chats", "panes", "owners"]) prune(map, (pane) => dead(livePanes, pane));
  prune("homes", (_, pane) => dead(livePanes, pane));
  prune("tabs", (tab) => dead(liveTabs, tab));
}
