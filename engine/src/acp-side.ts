import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { AcpClient } from "./acp";
import { AcpFeed } from "./acp-feed";
import { Normalizer } from "./normalizer";
import { DIR, read, write } from "./agy-cache";
import type { Side } from "./chat";

type Msg = Record<string, any>;

const FLUSH_MS = 50;
const FORKS = `${DIR}/agy-side.json`;
const REMINDER = "(A side question, asked in a throwaway copy of this conversation. Answer it; don't edit files or run anything that changes them. The main conversation goes on without this.)";

// agy saves every fork; the ones made for side questions are left out of the chat lists.
export const sideForks = (): Set<string> => new Set(read(FORKS).ids ?? []);
const keep = (id: string) => write(FORKS, { ids: [...sideForks(), id].slice(-500) });

export type AcpParent = { session: string; cwd: string; command: string[]; backend: string };

// A side chat on a fork of the parent; the agent's permission requests are all refused, so it only reads.
export class AcpSide implements Side {
  n: Normalizer;
  private feed: AcpFeed;
  private c: AcpClient | null = null;
  private sid: string | null = null;
  private chain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private live = false;

  constructor(private parent: AcpParent, private emit: (o: unknown) => void) {
    this.n = new Normalizer(parent.cwd);
    this.feed = new AcpFeed(this.n, `side-${randomUUID().slice(0, 6)}`, () => [], parent.backend);
  }

  snapshot() {
    return { items: this.n.items, busy: this.n.state.busy, status: this.n.state.status };
  }

  ask(text: string) {
    this.n.upsert({ id: randomUUID(), kind: "user", text, images: [] });
    this.n.setState({ busy: true });
    this.schedule();
    this.chain = this.chain.then(() => this.send(text));
  }

  private async send(text: string) {
    const started = Date.now();
    try {
      const c = await this.ensure();
      this.live = true;
      this.feed.settle();
      const r = await c.request("session/prompt", { sessionId: this.sid, prompt: [{ type: "text", text: `${REMINDER}\n\n${text}` }] });
      this.feed.end(Date.now() - started, r?.stopReason);
    } catch (e: any) {
      this.feed.end(Date.now() - started, "error", (e?.data as Msg)?.message ?? e?.message ?? String(e));
    }
    this.n.setState({ busy: false, status: null });
    this.schedule();
  }

  private async ensure(): Promise<AcpClient> {
    if (this.c && !this.c.exited) return this.c;
    const c = new AcpClient(existsSync(this.parent.cwd) ? this.parent.cwd : process.env.HOME!, process.env, this.parent.command, this.parent.backend);
    c.onUpdate = (sid, u) => {
      if (!this.live || sid !== this.sid) return;
      this.feed.feed(u);
      this.schedule();
    };
    c.onRequest = async (method, p) => {
      if (method !== "session/request_permission") throw new Error(`${method} isn't supported`);
      const no = (p.options ?? []).find((o: Msg) => o.kind === "reject_once") ?? (p.options ?? []).find((o: Msg) => o.kind?.startsWith("reject"));
      return no ? { outcome: { outcome: "selected", optionId: no.optionId } } : { outcome: { outcome: "cancelled" } };
    };
    this.c = c;
    await c.initialize();
    const r = await c.request("session/fork", { sessionId: this.parent.session, cwd: this.parent.cwd, mcpServers: [] }, 60_000);
    this.sid = r.sessionId;
    keep(r.sessionId);
    return c;
  }

  private schedule() {
    this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
  }

  private flush() {
    this.timer = null;
    for (const id of this.n.dirty) {
      const item = this.n.get(id);
      if (item) this.emit({ type: "side_upsert", item });
    }
    this.n.dirty.clear();
    if (this.n.stateDirty) {
      this.n.stateDirty = false;
      this.emit({ type: "side_state", busy: this.n.state.busy, status: this.n.state.status });
    }
  }

  interrupt() {
    if (this.c && this.sid) this.c.notify("session/cancel", { sessionId: this.sid });
  }

  close() {
    this.c?.kill();
    this.c = null;
    if (this.timer) clearTimeout(this.timer);
  }
}
