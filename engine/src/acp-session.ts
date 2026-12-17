import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { AgyLs } from "./agy-ls";
import type { Image, Model, Output } from "./items";
import { AcpClient, AcpError } from "./acp";
import { AcpFeed, MODES, asClaudeTool, commandOf, modeOf, modelsOf, type Modes } from "./acp-feed";
import { AGY, agyCache, agyCached, agyDefaultMode, agyModels, claudeModels, refreshGemini } from "./agy-cache";
import { codexModels } from "./codex-cache";
import { capsOf } from "./caps";
import { screenAction, screened } from "./screen";
import { ChatSession, type Answer, type Priority } from "./chat";
import { AcpSide } from "./acp-side";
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

const IDLE_MS = 5 * 60_000;
const LOGS = `${tmpdir()}/herdr-chat-agy`;
let logFlag: boolean | null = null;
// An agy too old for --log-file would refuse to start with it, and then there's no language server to find.
function agyLogs() {
  if (logFlag === null) {
    const p = Bun.spawnSync([AGY, "acp", "--help"], { stdout: "pipe", stderr: "pipe" });
    logFlag = `${p.stdout}${p.stderr}`.includes("--log-file");
  }
  return logFlag;
}
const BRAIN = `${process.env.HOME}/.gemini/antigravity-cli/brain`;

// Plans, walkthroughs and other documents Antigravity writes for the person, newest first.
export function artifacts(conv: string, brain = BRAIN): Output[] {
  const dir = `${brain}/${conv}`;
  let names: string[];
  try { names = readdirSync(dir).filter((f) => f.endsWith(".md")); } catch { return []; }
  return names.map((f) => {
    let meta: Msg = {};
    try { meta = JSON.parse(readFileSync(`${dir}/${f}.metadata.json`, "utf8")); } catch {}
    let at = Date.parse(meta.updatedAt) || 0;
    if (!at) try { at = statSync(`${dir}/${f}`).mtimeMs; } catch {}
    return { f, meta, at };
  }).filter((a) => a.meta.userFacing !== false).sort((a, b) => b.at - a.at)
    .map(({ f }) => ({ path: `${dir}/${f}`, name: f, created: true, add: 0, del: 0 }));
}
const REMOTE_URL = "https://antigravity.google.com";

// agy's remote control is one daemon per machine, not a switch per chat.
async function daemon(...args: string[]) {
  const p = Bun.spawn([AGY, "remote-control", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error((err || out).trim().split("\n").pop() || `agy remote-control ${args[0]} failed`);
  return out;
}
const daemonRunning = async () => /Daemon state = (active|running)/.test(await daemon("status").catch(() => ""));

// A chat run by an ACP agent such as Antigravity's `agy acp`; the pane sees the same items and state as for Claude.
export class AcpSession extends ChatSession {
  readonly backend: string = "agy";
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
  private sent = 0;
  private ls: AgyLs | null = null;
  private started = 0;
  readonly kind: AcpKind;

  constructor(key: string, cwd: string, sessionId: string | null, onSession: (s: ChatSession) => void, kind: AcpKind = AGY_KIND) {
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
    this.dropLog();
    const log = this.kind.backend === "agy" && agyLogs() ? `${LOGS}/${randomUUID()}.log` : null;
    if (log) { mkdirSync(LOGS, { recursive: true }); this.ls = new AgyLs(log); }
    const c = new AcpClient(existsSync(this.cwd) ? this.cwd : process.env.HOME!, { ...process.env, HERDR_CHAT_KEY: this.key }, [...this.kind.command(), ...(log ? ["--log-file", log] : [])], this.kind.backend);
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

  protected override extraOutputs(): Output[] {
    return this.kind.backend === "agy" && this.sid ? artifacts(this.sid) : [];
  }

  get screens() {
    return screened(Boolean(this.handoff), this.state.mode);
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

  override prompt(text: string, images: Image[], id?: string, priority?: Priority) {
    const entry = { id: id && !this.n.get(id) ? id : randomUUID(), text, images };
    if (!this.state.busy) return void this.run(entry);
    if (priority === "later" || !this.c) {
      this.queue.push(entry);
      return this.requeue();
    }
    this.steer(entry);
  }

  // agy takes a prompt mid-turn: the running request ends and the new one carries the turn on with both messages.
  private steer({ id, text, images }: Entry) {
    this.feed.settle();
    this.n.upsert({ id, kind: "user", text, images });
    this.schedule();
    this.turn(this.c!, this.promptOf(text, images));
  }

  private requeue() {
    this.state.queue = this.queue.map((w) => ({ id: w.id, text: w.text, images: w.images.length, priority: "later" as const }));
    this.n.stateDirty = true;
    this.schedule();
  }

  override async sendNow(id: string) {
    const at = this.queue.findIndex((w) => w.id === id);
    if (at < 0) return;
    const [entry] = this.queue.splice(at, 1);
    this.requeue();
    if (this.state.busy && this.c) this.steer(entry!);
    else this.run(entry!);
  }

  override async unqueue(id: string) {
    this.queue = this.queue.filter((w) => w.id !== id);
    this.requeue();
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
    this.n.setState({ busy: true, turnDiff: null });
    this.schedule();
    const said = this.preamble ? `${this.preamble}\n\n${text}` : text;
    if (this.preamble) { this.preamble = null; this.onSession(this); }
    this.started = Date.now();
    this.stopped = false;
    let c: AcpClient;
    try {
      c = await this.ensure();
      if (this.stopped) throw Object.assign(new Error("stopped"), { stopReason: "cancelled" });
    } catch (e: any) {
      return this.ended(++this.sent, e?.stopReason, e?.stopReason ? undefined : this.failure(e));
    }
    if (!this.state.session) { this.n.setState({ session: this.sid }); this.onSession(this); }
    this.feed.settle();
    await this.turn(c, this.promptOf(said, images));
  }

  private promptOf(text: string, images: Image[]) {
    return [...images.map((i) => ({ type: "image", mimeType: i.type, data: i.data })), ...(text ? [{ type: "text", text }] : [])];
  }

  // Only the newest prompt's answer ends the turn; one a steer took over returns early.
  private async turn(c: AcpClient, prompt: Msg[]) {
    const n = ++this.sent;
    try {
      const r = await c.request("session/prompt", { sessionId: this.sid, prompt });
      this.ended(n, r?.stopReason);
    } catch (e: any) {
      this.ended(n, e?.stopReason ?? "error", e?.stopReason ? undefined : this.failure(e));
    }
  }

  private ended(n: number, stopReason: string | undefined, error?: string) {
    if (n !== this.sent) return;
    this.feed.end(Date.now() - this.started, error ? "error" : stopReason, error);
    this.n.setState({ busy: false, status: null });
    this.recount();
    this.lastUsed = Date.now();
    this.schedule();
    this.kind.afterTurn?.();
    if (this.ls && this.sid && !error) this.ls.turnDiff(this.sid).then((d) => { this.n.setState({ turnDiff: d }); this.schedule(); }, () => {});
    const next = this.queue.shift();
    if (next) { this.requeue(); this.run(next); }
    else { this.restLater(); this.suggestLater(); }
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
    this.requeue();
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

  // A throwaway fork that only reads, for questions on the side.
  override askSide(text: string) {
    if (!this.state.caps.side) throw this.no("Side questions");
    if (!this.side) {
      if (!this.sid || !this.state.session) throw new Error("Send a message in this chat first, so there's a conversation to fork");
      this.side = new AcpSide({ session: this.sid, cwd: this.cwd, command: this.kind.command(), backend: this.kind.backend }, (o) => this.broadcast(o));
    }
    this.side.ask(text);
  }

  protected override viewed() {
    if (!this.viewers.size) this.restLater();
  }

  override close() {
    this.queue = [];
    if (this.idle) clearTimeout(this.idle);
    this.denyAll("Session closed");
    this.closeSide();
    this.c?.kill();
    this.dropLog();
  }

  private dropLog() {
    if (this.ls) rmSync(this.ls.log, { force: true });
    this.ls = null;
  }
}
