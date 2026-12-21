import { job, roles } from "./board";
import { on, request, status as hubStatus } from "./hub";
import { machineName } from "./machine";
import { panes, sessions } from "./panes";

export type ChatInfo = {
  key: string; machine: string; title: string | null; cwd: string; backend: string; model: string | null;
  status: "blocked" | "working" | "idle"; panes: number; handoff: { id: string; kind: string; title: string | null; from: string } | null;
  board: { name: string; job: string; title: string | null }[];
};

// Closed chats are left out; idle ones with no pane, handoff or board only with all.
export function localChats(all = false): ChatInfo[] {
  const machine = machineName();
  return [...sessions.values()].filter((s) => !panes[s.key]?.closed).map((s): ChatInfo => {
    const h = s.handoff;
    return {
      key: s.key, machine, title: s.state.title ?? h?.title ?? s.state.first ?? null, cwd: s.launch, backend: s.backend, model: s.state.model || null,
      status: s.activity, panes: s.clients.size,
      handoff: h ? { id: h.id, kind: h.kind ?? "once", title: h.title, from: h.from } : null,
      board: roles(s.key).map((r) => ({ name: r.name, job: r.job, title: job(r.job)?.title ?? null })),
    };
  }).filter((c) => all || c.panes > 0 || c.status !== "idle" || Boolean(c.handoff) || c.board.length > 0);
}

export async function allChats(all = false) {
  const me = machineName();
  const others = (hubStatus().members as { machine: string; connected?: boolean }[]).filter((m) => m.machine !== me);
  const unreachable: { machine: string; error: string }[] = [];
  const remote = await Promise.all(others.map(async (m) => {
    try {
      const r = await request(m.machine, "chats", { all }, 8_000);
      if (r?.error) throw new Error(r.error);
      return (r?.chats ?? []) as ChatInfo[];
    } catch (e: any) {
      unreachable.push({ machine: m.machine, error: String(e?.message ?? e) });
      return [];
    }
  }));
  return { machine: me, chats: [...localChats(all), ...remote.flat()], unreachable };
}

export const wireChats = () => on("chats", (_from, p) => ({ chats: localChats(Boolean(p?.all)) }));
