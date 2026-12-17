import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { userSettings } from "./session";
import type { ChatSession, Handoff } from "./chat";
import { ReplaySession } from "./replay";
import { AGENTS, agentFor, useHandoffs } from "./agents";
import type { HandoffOf } from "./history-index";
import * as messages from "./messages";
import { chatText, indexed, remember as index, render } from "./read";
import type { Cleared, Related } from "./items";
import { relatedStore } from "./related";
import { PANES_FILE, REPLAY } from "./config";

export type Pane = {
  session: string | null; cwd: string; backend?: string; remote?: boolean; handoff?: Handoff; closing?: string; closed?: string; reopened?: string;
  preamble?: string; title?: string; related?: Related[]; cleared?: Cleared;
};
export const panes: Record<string, Pane> = existsSync(PANES_FILE) ? JSON.parse(readFileSync(PANES_FILE, "utf8")) : {};
export const sessions = new Map<string, ChatSession>();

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

export function remember(s: ChatSession) {
  const was = panes[s.key];
  if (s.state.session && s.state.cleared) s.n.setState({ cleared: null });
  panes[s.key] = {
    session: s.state.session, cwd: s.launch, backend: s.backend === "claude" ? undefined : s.backend, remote: s.wantRemote, handoff: s.handoff ?? undefined,
    closing: was?.closing, closed: was?.closed, reopened: was?.reopened, preamble: s.preamble ?? undefined, title: s.state.title ?? undefined, cleared: s.state.session ? undefined : was?.cleared,
  };
  savePanes();
  if (!REPLAY && s.state.session) index(s.state.session, { backend: s.backend, cwd: s.launch, key: s.key });
}

export function open(key: string, cwd: string, backend?: string): ChatSession {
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

type Found = { backend: string; session: string; cwd: string; key?: string; live?: ChatSession };

// A pane key or a session id, from any backend, open or not.
export async function findChat(target: string): Promise<Found | null> {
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

// Every chat a pane owns opens under that pane's key, so history focuses or reopens it rather than resuming a copy beside it.
// A closed handoff's key is also `handoffKey`, which older history panes read.
export function withKeys<T extends { id: string }>(chats: T[]) {
  const keys = new Map<string, [string, Pane]>();
  for (const [k, p] of Object.entries(panes)) if (p.session && !(keys.get(p.session)?.[1].handoff && !p.handoff)) keys.set(p.session, [k, p]);
  return chats.map((c) => {
    const [key, p] = keys.get(c.id) ?? [];
    return key ? { ...c, key, ...(p!.handoff && p!.closed && { handoffKey: key }) } : c;
  });
}

const KICKOFF = /^Handoff (\S+) from (\S+) \(/;

function jobTitle(job: string | undefined) {
  if (!job) return undefined;
  try { return (messages.store().query("SELECT title FROM jobs WHERE id = ?").get(job) as { title: string | null } | null)?.title ?? undefined; }
  catch { return undefined; }
}

// Which handoff a session was started for: its pane says so, or its kickoff prompt names a handoff this machine received.
export function handoffLookup() {
  const owned = new Map(Object.values(panes).filter((p) => p.handoff && p.session).map((p) => [p.session!, p.handoff!]));
  return (session: string, first: string | null): HandoffOf | null => {
    const h = owned.get(session);
    const id = h?.id ?? first?.match(KICKOFF)?.[1];
    if (!id || !messages.ID.test(id)) return null;
    let m: messages.Entry | null = null;
    try { m = messages.get(id); } catch {}
    const job = jobTitle(h?.job ?? m?.job);
    return {
      id, title: h?.title ?? m?.title ?? null, from: h?.from || m?.from || first?.match(KICKOFF)?.[2] || "",
      ...((h?.message ?? m?.body) && { body: h?.message ?? m!.body }), ...((h?.name ?? m?.name) && { name: h?.name ?? m!.name }), ...(job && { job }),
    };
  };
}
useHandoffs(handoffLookup);

// A handoff started in the wrong folder starts over in the right one, under the same key, so its board and replies still find it.
export async function relocate(key: string, cwd: string, text: string) {
  const s = sessions.get(key), p = panes[key];
  if (!p?.handoff && !s?.handoff) throw new Error(`${key} isn't a handoff's chat`);
  const mode = s?.state.mode, model = s?.state.model, backend = s?.backend ?? p?.backend;
  const clients = s ? [...s.clients] : [];
  if (s) {
    s.close();
    sessions.delete(key);
    s.clients.clear();
  }
  panes[key] = { ...p!, session: null, cwd, title: undefined, preamble: undefined, cleared: undefined, closing: undefined, closed: undefined };
  savePanes();
  const next = open(key, cwd, backend);
  for (const c of clients) next.clients.add(c);
  await next.load();
  for (const c of next.clients) next.sendSnapshot(c);
  if (mode) await next.set({ mode });
  if (model) await next.set({ model });
  if (text) next.prompt(text, []);
}
