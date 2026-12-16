import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Session, userSettings, type Handoff } from "./session";
import { ReplaySession } from "./replay";
import { AGENTS, agentFor } from "./agents";
import { chatText, indexed, remember as index, render } from "./read";
import type { Cleared, Related } from "./items";
import { relatedStore } from "./related";
import { PANES_FILE, REPLAY } from "./config";

export type Pane = {
  session: string | null; cwd: string; backend?: string; remote?: boolean; handoff?: Handoff; closing?: string; closed?: string; reopened?: string;
  preamble?: string; title?: string; related?: Related[]; cleared?: Cleared;
};
export const panes: Record<string, Pane> = existsSync(PANES_FILE) ? JSON.parse(readFileSync(PANES_FILE, "utf8")) : {};
export const sessions = new Map<string, Session>();

// Handoff chats were keyed board:<id> before the rename; a tab or address may still say so.
export const canonKey = (key: string) => (key.startsWith("board:") ? `handoff:${key.slice(6)}` : key);
for (const old of Object.keys(panes)) {
  const key = canonKey(old);
  if (key !== old && !panes[key]) panes[key] = panes[old]!;
  if (key !== old) delete panes[old];
}
for (const p of Object.values(panes)) {
  if (p.handoff?.from) p.handoff.from = p.handoff.from.replace("/chat:board:", "/chat:handoff:");
}

export function savePanes() {
  if (REPLAY) return;
  mkdirSync(dirname(PANES_FILE), { recursive: true });
  writeFileSync(PANES_FILE, JSON.stringify(panes, null, 2));
}

// Older engines kept related docs per pane; they belong to the conversation now.
for (const p of Object.values(panes)) {
  if (p.related?.length && p.session && !relatedStore.get(p.session)) relatedStore.set(p.session, p.related);
  delete p.related;
}

export function remember(s: Session) {
  const was = panes[s.key];
  if (s.state.session && s.state.cleared) s.n.setState({ cleared: null });
  panes[s.key] = {
    session: s.state.session, cwd: s.launch, backend: s.backend === "claude" ? undefined : s.backend, remote: s.wantRemote, handoff: s.handoff ?? undefined,
    closing: was?.closing, closed: was?.closed, reopened: was?.reopened, preamble: s.preamble ?? undefined, title: s.state.title ?? undefined, cleared: s.state.session ? undefined : was?.cleared,
  };
  savePanes();
  if (!REPLAY && s.state.session) index(s.state.session, { backend: s.backend, cwd: s.launch, key: s.key });
}

export function open(key: string, cwd: string, backend?: string): Session {
  const live = sessions.get(key);
  if (live) return live;
  const known = REPLAY ? undefined : panes[key];
  const Kind = REPLAY ? ReplaySession : agentFor(known?.backend ?? backend).Session;
  const s = new Kind(key, known?.cwd ?? cwd, known?.session ?? null, remember);
  s.handoff = known?.handoff ?? null;
  s.preamble = known?.preamble ?? null;
  if (known?.title && known.session) s.n.setState({ title: known.title });
  if (known?.cleared && !known.session) s.n.setState({ cleared: known.cleared });
  sessions.set(key, s);
  if (!REPLAY && (known?.remote ?? userSettings().remoteControlAtStartup === true) && existsSync(s.cwd)) s.remote(true).catch(() => {});
  return s;
}

// A live session, or one a pane left that isn't closed.
export const openable = (key: string) => sessions.get(key) ?? (panes[key] && !panes[key]!.closed ? open(key, panes[key]!.cwd) : undefined);

type Found = { backend: string; session: string; cwd: string; key?: string; live?: Session };

// A pane key or a session id, from any backend, open or not.
export async function findChat(target: string): Promise<Found | null> {
  target = canonKey(target);
  const live = sessions.get(target), p = panes[target];
  if (live?.state.session) return { backend: live.backend, session: live.state.session, cwd: live.launch, key: target, live };
  if (p?.session) return { backend: p.backend ?? "claude", session: p.session, cwd: p.cwd, key: target };
  const known = indexed(target);
  if (known) return { backend: known.backend, session: target, cwd: known.cwd, key: known.key };
  for (const [backend, a] of Object.entries(AGENTS)) {
    const hit = (await a.past(null).catch(() => [])).find((c) => c.id === target);
    if (hit) {
      index(hit.id, { backend, cwd: hit.cwd });
      return { backend, session: hit.id, cwd: hit.cwd };
    }
  }
  return null;
}

export async function readChat(target: string, tail: number) {
  const f = await findChat(target);
  if (!f) return { error: `no chat ${target} on this machine` };
  let items;
  try { items = f.live?.isLoaded ? f.live.n.items : await agentFor(f.backend).read(f.session, f.cwd); }
  catch (e: any) { return { error: `couldn't read ${target} (${f.backend}): ${e?.message ?? e}` }; }
  const p = f.key ? panes[f.key] : undefined;
  const head = `# Herdr chat ${f.key ?? f.session} on ${process.env.HERDR_MACHINE ?? "this machine"} · ${f.cwd} · ${f.backend}` + (p?.closed ? `\n(closed ${p.closed})` : "");
  return { text: render(head, chatText(items), tail), backend: f.backend, session: f.session };
}

// A closed handoff's session reopens under its handoff key, so it shows under its sender again.
export function withHandoffs<T extends { id: string }>(chats: T[]) {
  const keys = new Map(Object.entries(panes).filter(([, p]) => p.handoff && p.closed && p.session).map(([k, p]) => [p.session!, k]));
  return chats.map((c) => (keys.has(c.id) ? { ...c, handoffKey: keys.get(c.id) } : c));
}
