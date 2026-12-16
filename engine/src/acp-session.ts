import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { Image, McpServer, McpTool, Model } from "./items";
import { AcpClient, AcpError } from "./acp";
import { AcpFeed, MODES, asClaudeTool, commandOf, modeOf, modelsOf, type Modes } from "./acp-feed";
import { AGY, agyCache, agyCached, agyDefaultMode, agyModels, claudeModels, refreshGemini } from "./agy-cache";
import { codexAuth, codexCache, codexCached, codexCommand, codexModels } from "./codex-cache";
import { capsOf } from "./caps";
import { screenAction } from "./screen";
import { Session, type Answer, type Client } from "./session";
import { describe } from "./tools";

type Msg = Record<string, any>;
type Entry = { id: string; text: string; images: Image[] };

export type AcpKind = {
  backend: string;
  name: string;
  command: () => string[];
  modes: Modes;
  /** What it offered before it was asked, in case nothing is cached yet. */
  fallbackModes: string[];
  /** A new chat's mode when the agent offers it; without one, the agent's own. */
  defaultMode?: () => string;
  /** What a handoff's auto mode becomes when the agent has none. */
  autoAs?: string;
  effortId: string;
  cached: () => Msg;
  cache: (patch: Msg) => void;
  models: () => Model[];
  others: () => Model[];
  initMs: number;
  afterTurn?: () => void;
  signIn?: string;
  /** The sign-in the agent needs before it opens a session, from its advertised methods. */
  auth?: () => string;
};

export const AGY_KIND: AcpKind = {
  backend: "agy", name: "Antigravity", command: () => [AGY, "acp"], modes: MODES, fallbackModes: ["auto", "default", "acceptEdits", "plan"],
  defaultMode: () => modeOf(agyDefaultMode()), effortId: "thought_level", cached: agyCached, cache: agyCache,
  models: agyModels, others: () => [...claudeModels(), ...codexModels()], initMs: 30_000, afterTurn: () => refreshGemini(),
};

// Codex's approval presets by the nearest Claude Code mode: read-only asks before edits, auto edits the workspace, full-access asks nothing.
export const CODEX_KIND: AcpKind = {
  backend: "codex", name: "Codex", command: codexCommand, modes: { default: "read-only", acceptEdits: "auto", bypassPermissions: "full-access" },
  fallbackModes: ["default", "acceptEdits", "bypassPermissions"], autoAs: "acceptEdits", effortId: "reasoning_effort", cached: codexCached, cache: codexCache,
  models: codexModels, others: () => [...claudeModels(), ...agyModels()], signIn: "codex login", auth: codexAuth,
  // The first start may fetch codex-acp from npm.
  initMs: 120_000,
};

const IDLE_MS = 5 * 60_000;
const REMOTE_URL = "https://antigravity.google.com";

// agy's remote control is one daemon per machine, not a switch per chat.
async function daemon(...args: string[]) {
  const p = Bun.spawn([AGY, "remote-control", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error((err || out).trim().split("\n").pop() || `agy remote-control ${args[0]} failed`);
  return out;
}
const daemonRunning = async () => /Daemon state = (active|running)/.test(await daemon("status").catch(() => ""));

// Off until the engine knows it isn't the Mac's: there, a model's OK never stands in for you.
let screenAllows = false;
export const allowScreening = (yes: boolean) => void (screenAllows = yes);

// A chat run by an ACP agent (Antigravity's `agy acp`, `codex-acp`); the pane sees the same items and state as for Claude.
export class AcpSession extends Session {
  override readonly backend: string = "agy";
  protected override agentName = "Antigravity";
  private c: AcpClient | null = null;
  get client() { return this.c; }
  private starting: Promise<AcpClient> | null = null;
  private feed: AcpFeed;
  // The agent's session id; it becomes state.session with the first message, so the folder can still change before that.
  private sid: string | null;
  private replaying = false;
  private queue: Entry[] = [];
  private always = new Set<string>();
  private idle: ReturnType<typeof setTimeout> | null = null;
  private wantMode: string | null = null;
  private wantConfig: Record<string, string> = {};
  private effortId: string;
  private stopped = false;
  readonly kind: AcpKind;

  constructor(key: string, cwd: string, sessionId: string | null, onSession: (s: Session) => void, kind: AcpKind = AGY_KIND) {
    super(key, cwd, sessionId, onSession);
    this.kind = kind;
    this.agentName = kind.name;
    this.sid = sessionId;
    this.effortId = kind.effortId;
    this.feed = new AcpFeed(this.n, randomUUID().slice(0, 8), kind.others, kind.backend, kind.modes);
    const c = kind.cached();
    const modes: { value: string }[] = c.modes ?? kind.fallbackModes.map((value) => ({ value, description: "" }));
    const start = kind.defaultMode?.() ?? "default";
    Object.assign(this.n.state, { backend: kind.backend, caps: capsOf(kind.backend), mode: modes.some((m) => m.value === start) ? start : "default", effort: c.effort ?? null, model: c.model ?? "", models: [...kind.models(), ...kind.others()], modes, commands: c.commands ?? [] });
    if (this.state.caps.remote) daemonRunning().then((on) => { if (on) { this.n.setState({ remote: REMOTE_URL }); this.schedule(); } });
  }

  private no(what: string) {
    return new Error(`${what} isn't available for ${this.kind.name} chats`);
  }

  override async load() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.sid) return;
    try {
      await this.ensure();
      this.recount();
    } catch (e: any) {
      this.n.notice("error", `Couldn't load the earlier conversation: ${e?.message ?? e}`);
    }
    this.n.dirty.clear();
  }

  private ensure(): Promise<AcpClient> {
    if (this.c && !this.c.exited) return Promise.resolve(this.c);
    this.starting ??= this.boot().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async boot(): Promise<AcpClient> {
    // Reading a chat whose folder is gone still works; the folder only goes in the request.
    const c = new AcpClient(existsSync(this.cwd) ? this.cwd : process.env.HOME!, { ...process.env, HERDR_CHAT_KEY: this.key }, this.kind.command(), this.kind.backend);
    c.onUpdate = (sid, u) => this.update(sid, u);
    c.onRequest = (method, params) => this.request(method, params);
    c.onExit = () => this.exited(c);
    this.pid = c.pid;
    this.n.setState({ running: true });
    await c.initialize(this.kind.initMs, this.kind.auth?.());
    const first = !this.n.items.length;
    let r: Msg;
    if (this.sid) {
      // Replayed history only the first time; a restarted agent resumes without it.
      this.replaying = first;
      try {
        r = await c.request(first ? "session/load" : "session/resume", { sessionId: this.sid, cwd: this.cwd, mcpServers: [] }, 120_000);
      } finally {
        this.feed.settle();
        this.replaying = false;
      }
    } else {
      r = await c.request("session/new", { cwd: this.cwd, mcpServers: [] }, 60_000);
      this.sid = r.sessionId;
      const mode = this.kind.defaultMode?.();
      if (mode && !this.wantMode && r.modes?.availableModes?.some((m: Msg) => this.modeOf(m.id) === mode)) this.wantMode = mode;
    }
    this.c = c;
    this.applyOptions(r);
    if (this.wantMode) await this.setMode(this.wantMode);
    const picked = this.kind.cached();
    const want: Record<string, string> = { ...(picked.model && { model: picked.model }), ...(picked.effort && { [this.effortId]: picked.effort }), ...this.wantConfig };
    if (want.model === this.state.model) delete want.model;
    if (want[this.effortId] === this.state.effort) delete want[this.effortId];
    for (const [configId, value] of Object.entries(want)) await this.setConfig(configId, value);
    this.schedule();
    return c;
  }

  private modeOf(id: string) {
    return modeOf(id, this.kind.modes);
  }

  private applyOptions(r: Msg) {
    if (r.configOptions) this.feed.config(r.configOptions);
    if (r.modes?.currentModeId && !this.wantMode) this.n.setState({ mode: this.modeOf(r.modes.currentModeId) });
    const { models, effortId } = modelsOf(r.configOptions ?? []);
    if (effortId) this.effortId = effortId;
    if (models.length) this.kind.cache({ models });
    const modes = (r.modes?.availableModes ?? []).map((m: Msg) => ({ value: this.modeOf(m.id), description: m.description ?? "" }));
    if (modes.length) { this.n.setState({ modes }); this.kind.cache({ modes }); }
  }

  private exited(c: AcpClient) {
    if (this.c !== c) return;
    this.c = null;
    this.pid = null;
    this.denyAll(`${this.kind.name} stopped`);
    const was = this.state.busy;
    this.n.setState({ busy: false, status: null, memory: null, running: false });
    if (was) this.n.notice("error", `${this.kind.name} stopped${c.lastError ? `: ${c.lastError}` : ""}`);
    this.schedule();
  }

  private update(sid: string, u: Msg) {
    if (sid && this.sid && sid !== this.sid) return;
    const title = this.state.title;
    this.feed.feed(u, this.replaying);
    if (u.sessionUpdate === "available_commands_update") this.kind.cache({ commands: this.state.commands });
    if (this.state.title !== title) this.onSession(this);
    if (!this.replaying) this.schedule();
  }

  // Handoff chats stand in a screen for auto mode's checks, unless their mode asks before everything.
  get screens() {
    return screenAllows && Boolean(this.handoff) && !this.state.caps.autoChecks && !["default", "plan"].includes(this.state.mode);
  }

  private async request(method: string, p: Msg): Promise<unknown> {
    if (method !== "session/request_permission") throw new Error(`${method} isn't supported`);
    const options: Msg[] = p.options ?? [];
    const pick = (...kinds: string[]) => kinds.map((k) => options.find((o) => o.kind === k)).find(Boolean)?.optionId;
    const call: Msg = p.toolCall ?? {};
    const toolId = call.toolCallId ?? randomUUID();
    const { name, input } = asClaudeTool(call, true);
    const d = describe(name, input, this.cwd);
    const id = `perm:${toolId}`;
    return new Promise((resolve) => {
      this.pending.set(id, {
        input: {}, tool: toolId,
        resolve: (r: any) => {
          if (r.behavior === "allow") resolve({ outcome: { outcome: "selected", optionId: this.always.delete(id) ? pick("allow_always", "allow_once") : pick("allow_once", "allow_always") } });
          else if (r.interrupt) resolve({ outcome: { outcome: "cancelled" } });
          else resolve({ outcome: { outcome: "selected", optionId: pick("reject_once", "reject_always") } });
        },
      });
      const card = { id, kind: "permission" as const, tool: name, verb: d.running, meta: d.meta, detail: d.detail, remember: Boolean(pick("allow_always")) };
      const ask = (screen?: { ok: false; reason: string }) => {
        if (!this.pending.has(id)) return;
        const row = this.n.get(toolId);
        if (row?.kind === "tool") { row.status = "waiting"; this.n.touch(row); }
        this.n.upsert({ ...card, state: "pending", ...(screen && { screen }) });
        this.flush();
      };
      if (!this.screens) return ask();
      // Only the screen's plain OK lets it run; a flag, an unclear answer or a failure asks the person.
      screenAction({ from: this.handoff!.from, folder: this.cwd, tool: name, command: commandOf(call.rawInput ?? call.args ?? {}) ?? input.command, call })
        .catch((e) => `the screen couldn't run (${e?.message ?? e})`)
        .then((flag) => {
          const pending = this.pending.get(id);
          if (!pending) return;
          if (flag) return ask({ ok: false, reason: flag });
          this.pending.delete(id);
          this.n.upsert({ ...card, state: "allowed", screen: { ok: true } });
          pending.resolve({ behavior: "allow" } as any);
          this.schedule();
        });
    });
  }

  // ACP takes no reason with a denial, so what the person typed goes in as the next message.
  override answer(a: Answer) {
    if (a.decision === "session") this.always.add(a.item);
    const denied = a.decision === "deny" && a.message && this.pending.has(a.item);
    super.answer(a);
    if (denied) this.prompt(a.message!, []);
  }

  override prompt(text: string, images: Image[], id?: string) {
    const entry = { id: id && !this.n.get(id) ? id : randomUUID(), text, images };
    if (this.state.busy) {
      this.queue.push(entry);
      return this.queued();
    }
    this.run(entry);
  }

  private queued() {
    this.state.queue = this.queue.map((w) => ({ id: w.id, text: w.text, images: w.images.length, priority: "later" as const }));
    this.n.stateDirty = true;
    this.schedule();
  }

  // ACP can't take a message mid-turn, so "send now" stops the turn and sends it next.
  override async sendNow(id: string) {
    const at = this.queue.findIndex((w) => w.id === id);
    if (at < 0) return;
    this.queue.unshift(...this.queue.splice(at, 1));
    this.queued();
    this.cancel();
  }

  override async unqueue(id: string) {
    this.queue = this.queue.filter((w) => w.id !== id);
    this.queued();
  }

  // An ACP error's own message is often just "Internal error"; the agent's reason is in its data.
  private failure(e: any) {
    const why = e instanceof AcpError ? (e.data as Msg)?.message ?? e.message : e?.message ?? String(e);
    const unauthorized = e instanceof AcpError && (e.data as Msg)?.codex_error_info === "unauthorized";
    return unauthorized && this.kind.signIn ? `${why} Run \`${this.kind.signIn}\` on ${process.env.HERDR_MACHINE ?? "this machine"}.` : why;
  }

  private async run({ id, text, images }: Entry) {
    this.lastUsed = Date.now();
    if (this.idle) { clearTimeout(this.idle); this.idle = null; }
    this.n.upsert({ id, kind: "user", text, images });
    this.n.setState({ busy: true });
    this.schedule();
    const said = this.preamble ? `${this.preamble}\n\n${text}` : text;
    if (this.preamble) { this.preamble = null; this.onSession(this); }
    const started = Date.now();
    this.stopped = false;
    try {
      const c = await this.ensure();
      if (this.stopped) throw Object.assign(new Error("stopped"), { stopReason: "cancelled" });
      if (!this.state.session) { this.n.setState({ session: this.sid }); this.onSession(this); }
      this.feed.settle();
      const prompt = [
        ...images.map((i) => ({ type: "image", mimeType: i.type, data: i.data })),
        ...(said ? [{ type: "text", text: said }] : []),
      ];
      const r = await c.request("session/prompt", { sessionId: this.sid, prompt });
      this.feed.end(Date.now() - started, r?.stopReason);
    } catch (e: any) {
      if (e?.stopReason) this.feed.end(Date.now() - started, e.stopReason);
      else this.feed.end(Date.now() - started, "error", this.failure(e));
    }
    this.n.setState({ busy: false, status: null });
    this.recount();
    this.lastUsed = Date.now();
    this.schedule();
    this.kind.afterTurn?.();
    const next = this.queue.shift();
    if (next) { this.queued(); this.run(next); }
    else this.restLater();
  }

  // The agent keeps the conversation on disk, so an idle chat needn't keep it running.
  private restLater() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.idle = null;
      if (!this.held()) this.c?.kill();
    }, IDLE_MS);
  }

  private cancel() {
    this.stopped = true;
    this.denyAll("Interrupted by the user");
    if (this.c && this.sid) this.c.notify("session/cancel", { sessionId: this.sid });
  }

  override async interrupt() {
    this.queue = [];
    this.queued();
    this.cancel();
  }

  private async setMode(mode: string) {
    await this.c?.request("session/set_mode", { sessionId: this.sid, modeId: this.kind.modes[mode] ?? mode }, 15_000).catch((e) => this.n.notice("warning", `Couldn't change the mode: ${e?.message ?? e}`));
  }

  private async setConfig(configId: string, value: string) {
    const r = await this.c?.request("session/set_config_option", { sessionId: this.sid, configId, value }, 15_000).catch((e) => { this.n.notice("warning", `Couldn't change ${configId}: ${e?.message ?? e}`); return null; });
    if (r?.configOptions) this.feed.config(r.configOptions);
  }

  override async set(s: { mode?: string; model?: string; effort?: string }) {
    if (s.mode) {
      const mode = s.mode === "auto" && !this.kind.modes.auto && this.kind.autoAs ? this.kind.autoAs : s.mode;
      this.wantMode = mode;
      this.n.setState({ mode });
      await this.setMode(mode);
    }
    if (s.model) {
      this.wantConfig.model = s.model;
      this.n.setState({ model: s.model });
      this.kind.cache({ model: s.model });
      await this.setConfig("model", s.model);
    }
    if (s.effort) {
      this.wantConfig[this.effortId] = s.effort;
      this.n.setState({ effort: s.effort });
      this.kind.cache({ effort: s.effort });
      await this.setConfig(this.effortId, s.effort);
    }
    this.schedule();
  }

  // Starting it lists every agy conversation on this machine at antigravity.google.com; stopping it ends that for all of them.
  override async remote(enabled: boolean) {
    if (!this.state.caps.remote) throw this.no("Remote Control");
    this.wantRemote = enabled;
    if (enabled !== await daemonRunning()) await daemon(enabled ? "start" : "stop", ...(enabled ? ["--session"] : []));
    this.n.setState({ remote: enabled ? REMOTE_URL : null });
    this.schedule();
  }

  override view(_c: Client, on: boolean) {
    this.lastUsed = Date.now();
    if (!on && !this.clients.size) this.restLater();
  }

  protected override async warm() {}
  protected override async title() {}
  protected override async usage() {}
  protected override async mcp() {}
  override async servers(): Promise<McpServer[]> { return []; }
  override async tools(): Promise<McpTool[]> { return []; }
  override async mcpAction() { throw this.no("Managing MCP servers"); }
  override async signIn(): Promise<string | null> { throw this.no("MCP sign-in"); }
  override async signInCallback() {}
  override async branch(): Promise<string | null> { throw this.no("Rewinding and forking"); }
  override async restoreFiles(): Promise<any> { return { canRewind: false }; }
  override askSide(_text: string) { throw this.no("Side questions"); }

  override close() {
    this.queue = [];
    if (this.idle) clearTimeout(this.idle);
    this.denyAll("Session closed");
    this.c?.kill();
  }
}

// ChatGPT through Codex's ACP adapter.
export class CodexSession extends AcpSession {
  override readonly backend: string = "codex";

  constructor(key: string, cwd: string, sessionId: string | null, onSession: (s: Session) => void) {
    super(key, cwd, sessionId, onSession, CODEX_KIND);
  }
}
