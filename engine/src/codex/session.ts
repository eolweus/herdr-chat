import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Image, McpServer, McpTool } from "../items";
import { ChatSession, label, type Answer, type Priority } from "../chat";
import { capsOf } from "../caps";
import { screenAction, screened } from "../screen";
import { describe } from "../tools";
import { codexCache, codexCached, codexModels } from "../codex-cache";
import { agyModels, claudeModels } from "../agy-cache";
import { CodexClient } from "./client";
import { CodexFeed, unwrap } from "./feed";
import { RpcError } from "../rpc";

type Msg = Record<string, any>;
type Entry = { id: string; text: string; images: Image[]; human?: boolean };

const IDLE_MS = 5 * 60_000;

// Claude Code's mode names, as Codex's approval policy, sandbox and reviewer.
const MODES: Record<string, { approvalPolicy: string; sandbox: string; approvalsReviewer?: string; plan?: boolean; description: string }> = {
  default: { approvalPolicy: "on-request", sandbox: "read-only", description: "Read files; ask before edits and commands" },
  acceptEdits: { approvalPolicy: "on-request", sandbox: "workspace-write", description: "Edit and run in the workspace; ask before anything outside it" },
  auto: { approvalPolicy: "on-request", sandbox: "workspace-write", approvalsReviewer: "auto_review", description: "A reviewer agent approves what's safe and asks you about the rest" },
  plan: { approvalPolicy: "on-request", sandbox: "read-only", plan: true, description: "Plan before making changes" },
  bypassPermissions: { approvalPolicy: "never", sandbox: "danger-full-access", description: "Full access, never asks" },
};

const SANDBOX: Record<string, Msg> = {
  "read-only": { type: "readOnly", networkAccess: false },
  "workspace-write": { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  "danger-full-access": { type: "dangerFullAccess" },
};

// The app-server has no slash commands of its own; these are the ones the engine runs.
const COMMANDS = [
  { name: "compact", description: "Summarize the conversation to free up context", hint: "" },
  { name: "review", description: "Review uncommitted changes, or against a branch or commit", hint: "[branch <name> | commit <sha> | <instructions>]" },
  { name: "goal", description: "Set a standing goal Codex works toward; clear, pause or resume it", hint: "<objective> | clear | pause | resume" },
];

// ChatGPT through Codex's own app-server protocol.
export class CodexSession extends ChatSession {
  readonly backend: string = "codex";
  protected override agentName = "Codex";
  private c: CodexClient | null = null;
  private starting: Promise<CodexClient> | null = null;
  private feed: CodexFeed;
  private sid: string | null;
  private subscribed = false;
  private turnId: string | null = null;
  private queue: Entry[] = [];
  private idle: ReturnType<typeof setTimeout> | null = null;
  private always = new Set<string>();
  /** Turn ids by the pane's id of the message that started them, for forks. */
  private turnOf = new Map<string, string>();
  private lastUser: string | null = null;

  constructor(key: string, cwd: string, sessionId: string | null, onSession: (s: ChatSession) => void) {
    super(key, cwd, sessionId, onSession);
    this.sid = sessionId;
    this.feed = new CodexFeed(this.n);
    const c = codexCached();
    Object.assign(this.n.state, {
      backend: "codex", caps: capsOf("codex"), mode: c.mode && MODES[c.mode] ? c.mode : "acceptEdits", effort: c.effort ?? null, model: c.model ?? "",
      models: [...codexModels(), ...claudeModels(), ...agyModels()], modes: Object.entries(MODES).map(([value, m]) => ({ value, description: m.description })),
      commands: [...COMMANDS, ...(c.skills ?? [])],
    });
  }

  get client() { return this.c; }

  protected override get queued() {
    return this.queue.length;
  }

  override async load() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.sid) return;
    try {
      const c = await this.ensure();
      const r = await c.request("thread/read", { threadId: this.sid, includeTurns: true }, 60_000);
      this.feed.replay(r.thread?.turns ?? []);
      for (const t of r.thread?.turns ?? []) {
        const u = (t.items ?? []).find((i: Msg) => i.type === "userMessage");
        if (u) this.turnOf.set(u.clientId ?? u.id, t.id);
      }
      if (r.thread?.name) this.n.setState({ title: r.thread.name });
      this.recount();
    } catch (e: any) {
      this.n.notice("error", `Couldn't load the earlier conversation: ${e?.message ?? e}`);
    }
    this.n.dirty.clear();
  }

  private ensure(): Promise<CodexClient> {
    if (this.c && !this.c.exited) return Promise.resolve(this.c);
    this.starting ??= this.boot().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async boot(): Promise<CodexClient> {
    const c = new CodexClient(existsSync(this.cwd) ? this.cwd : process.env.HOME!, { ...process.env, HERDR_CHAT_KEY: this.key });
    c.onNotification = (method, p) => this.notified(method, p);
    c.onRequest = (method, p) => this.request(method, p);
    c.onExit = () => this.exited(c);
    this.pid = c.pid;
    this.subscribed = false;
    this.n.setState({ running: true });
    await c.initialize();
    this.c = c;
    this.models(c);
    this.skills(c);
    this.mcp();
    return c;
  }

  private async models(c: CodexClient) {
    const r = await c.request("model/list", {}, 30_000).catch(() => null);
    const list = (r?.data ?? []).filter((m: Msg) => !m.hidden).map((m: Msg) => ({
      value: m.id, name: m.displayName ?? m.id, description: m.description ?? "", efforts: (m.supportedReasoningEfforts ?? []).map((e: Msg) => e.reasoningEffort), resolved: m.model ?? m.id, fast: false,
    }));
    if (!list.length) return;
    codexCache({ models: list });
    if (!this.state.model) this.n.setState({ model: r.data.find((m: Msg) => m.isDefault)?.id ?? list[0].value });
    this.n.setState({ models: [...codexModels(), ...claudeModels(), ...agyModels()] });
    this.schedule();
  }

  private async skills(c: CodexClient) {
    const r = await c.request("skills/list", { cwds: [this.cwd] }, 30_000).catch(() => null);
    const skills = (r?.data ?? []).flatMap((e: Msg) => e.skills ?? []).filter((s: Msg) => s.enabled !== false)
      .map((s: Msg) => ({ name: s.name, description: s.shortDescription ?? s.description ?? "", hint: "", path: s.path }));
    codexCache({ skills });
    this.n.setState({ commands: [...COMMANDS, ...skills] });
    this.schedule();
  }

  // The thread exists once the first message goes; until then the folder can still change.
  private async thread(c: CodexClient): Promise<string> {
    const m = MODES[this.state.mode] ?? MODES.acceptEdits!;
    const settings = { cwd: this.cwd, approvalPolicy: m.approvalPolicy, sandbox: m.sandbox, ...(m.approvalsReviewer && { approvalsReviewer: m.approvalsReviewer }), ...(this.state.model && { model: this.state.model }) };
    if (this.sid && !this.subscribed) {
      await c.request("thread/resume", { threadId: this.sid, excludeTurns: true, ...settings }, 60_000);
      this.subscribed = true;
    }
    if (!this.sid) {
      const r = await c.request("thread/start", { ...settings, ...(this.preamble && { developerInstructions: this.preamble }) }, 60_000);
      this.sid = r.thread.id;
      this.subscribed = true;
      if (!this.state.model && r.model) this.n.setState({ model: r.model });
    }
    if (!this.state.session) { this.n.setState({ session: this.sid }); this.onSession(this); }
    return this.sid!;
  }

  private notified(method: string, p: Msg) {
    if (p.threadId && this.sid && p.threadId !== this.sid) return;
    const title = this.state.title;
    this.feed.notify(method, p);
    switch (method) {
      case "turn/started":
        this.turnId = p.turn?.id ?? null;
        if (this.lastUser && this.turnId) this.turnOf.set(this.lastUser, this.turnId);
        this.n.setState({ busy: true });
        break;
      case "turn/completed": this.turnEnded(p.turn); break;
      case "thread/goal/updated": this.n.setState({ goal: goalOf(p.goal) }); break;
      case "thread/goal/cleared": this.n.setState({ goal: null }); break;
      case "thread/prediction/updated": if (p.result?.type === "completed" && p.result.text) this.n.setState({ suggestion: p.result.text.trim() }); break;
      case "mcpServer/startupStatus/updated":
      case "mcpServer/oauthLogin/completed": this.mcp(); break;
    }
    if (this.state.title !== title) this.onSession(this);
    this.schedule();
  }

  private turnEnded(turn: Msg) {
    this.turnId = null;
    this.denyAll("The turn ended");
    this.n.setState({ busy: false, status: null });
    this.recount();
    this.lastUsed = Date.now();
    const info = turn?.error?.codexErrorInfo;
    if (info === "unauthorized") this.n.notice("error", `Run \`codex login\` on ${process.env.HERDR_MACHINE ?? "this machine"}.`);
    const next = this.queue.shift();
    if (next) { this.requeue(); this.run(next); }
    else { this.restLater(); this.suggest(turn?.id); }
  }

  // The next message the person will likely send, when they've turned suggestions on.
  private suggest(turnId: string | undefined) {
    if (!turnId || !this.state.suggestions || !this.c?.has("thread/prediction/request")) return;
    this.c.request("thread/prediction/request", { threadId: this.sid, sourceTurnId: turnId }, 30_000).catch(() => {});
  }

  private exited(c: CodexClient) {
    if (this.c !== c) return;
    this.c = null;
    this.pid = null;
    this.subscribed = false;
    this.denyAll("Codex stopped");
    const was = this.state.busy;
    this.turnId = null;
    this.n.setState({ busy: false, status: null, memory: null, running: false });
    if (was) this.n.notice("error", `Codex stopped${c.lastError ? `: ${c.lastError}` : ""}`);
    this.schedule();
  }

  get screens() {
    return screened(Boolean(this.handoff), this.state.mode);
  }

  private async request(method: string, p: Msg): Promise<unknown> {
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const remember = (p.availableDecisions ?? ["acceptForSession"]).some((d: unknown) => d === "acceptForSession" || (typeof d === "object" && d && "acceptWithExecpolicyAmendment" in d));
        const amend = (p.availableDecisions ?? []).find((d: unknown) => typeof d === "object" && d && "acceptWithExecpolicyAmendment" in d);
        const r = await this.card(p.itemId, "Bash", { command: unwrap(p.command ?? ""), description: p.reason ?? undefined }, remember, p.command);
        if (r === "deny") return { decision: "decline" };
        if (r === "cancel") return { decision: "cancel" };
        if (r === "session") return { decision: (p.availableDecisions ?? ["acceptForSession"]).includes("acceptForSession") ? "acceptForSession" : amend ?? "accept" };
        return { decision: "accept" };
      }
      case "item/fileChange/requestApproval": {
        const row = this.n.get(p.itemId);
        const r = await this.card(p.itemId, row?.kind === "tool" ? row.name : "Edit", row?.kind === "tool" ? { file_path: row.path } : {}, true, undefined, row?.kind === "tool" ? row.detail : p.reason);
        return { decision: r === "deny" ? "decline" : r === "cancel" ? "cancel" : r === "session" ? "acceptForSession" : "accept" };
      }
      case "item/permissions/requestApproval": {
        const what = [p.permissions?.network && "network access", p.permissions?.fileSystem && "file access"].filter(Boolean).join(" and ") || "more permissions";
        const r = await this.card(p.itemId ?? randomUUID(), "Permissions", { description: `${p.reason ?? "Codex asks for"} ${what}` }, true);
        return { permissions: r === "deny" || r === "cancel" ? {} : p.permissions, scope: r === "session" ? "session" : "turn" };
      }
      case "item/tool/requestUserInput": return this.ask(p);
      case "mcpServer/elicitation/request": {
        const url = p.mode === "url";
        const r = await this.elicitCard({ serverName: p.serverName, message: p.message ?? p.description ?? "", title: p.title, mode: url ? "url" : "form", url: p.url, elicitationId: p.elicitationId, requestedSchema: p.requestedSchema }, randomUUID());
        return { action: r.action, content: r.content ?? null, _meta: null };
      }
    }
    throw new RpcError(-32601, `${method} isn't supported`);
  }

  // A permission card; resolves with what the person chose.
  private card(itemId: string, tool: string, input: Msg, remember: boolean, command?: string, detail?: string): Promise<"once" | "session" | "deny" | "cancel"> {
    const d = describe(tool, input, this.cwd);
    const id = `perm:${itemId}`;
    return new Promise((resolve) => {
      this.pending.set(id, {
        input, tool: itemId,
        resolve: (r) => resolve(r.behavior === "allow" ? (this.always.delete(id) ? "session" : "once") : r.interrupt ? "cancel" : "deny"),
      });
      const card = { id, kind: "permission" as const, tool, verb: d.running, meta: d.meta, detail: detail ?? d.detail, remember };
      const ask = (screen?: { ok: false; reason: string }) => {
        if (!this.pending.has(id)) return;
        const row = this.n.get(itemId);
        if (row?.kind === "tool") { row.status = "waiting"; this.n.touch(row); }
        this.n.upsert({ ...card, state: "pending", ...(screen && { screen }) });
        this.flush();
      };
      if (!this.screens) return ask();
      screenAction({ from: this.handoff!.from, folder: this.cwd, tool, command: command ?? input.command, call: { tool, input } })
        .catch((e) => `the screen couldn't run (${e?.message ?? e})`)
        .then((flag) => {
          const pending = this.pending.get(id);
          if (!pending) return;
          if (flag) return ask({ ok: false, reason: flag });
          this.pending.delete(id);
          this.n.upsert({ ...card, state: "allowed", screen: { ok: true } });
          pending.resolve({ behavior: "allow" });
          this.schedule();
        });
    });
  }

  // A blocking question from the request_user_input tool.
  private ask(p: Msg): Promise<unknown> {
    const qs: Msg[] = p.questions ?? [];
    const id = `q:${p.itemId}`;
    return new Promise((resolve) => {
      this.pending.set(id, {
        input: {},
        resolve: (r) => {
          const answers: Record<string, string> = r.behavior === "allow" ? (r.updatedInput?.answers as Record<string, string>) ?? {} : {};
          resolve({ answers: Object.fromEntries(qs.map((q) => [q.id, { answers: answers[q.question] ? [answers[q.question]!] : [] }])) });
        },
      });
      this.n.upsert({
        id, kind: "question", state: "pending",
        questions: qs.map((q) => ({ question: q.question, header: q.header ?? "", multiSelect: false, options: (q.options ?? []).map((o: Msg) => ({ label: o.label, description: o.description ?? "" })) })),
      });
      this.flush();
    });
  }

  // Codex takes no reason with a denial, so what the person typed goes in as a message to the turn.
  override answer(a: Answer) {
    if (a.decision === "session") this.always.add(a.item);
    const denied = a.decision === "deny" && a.message && this.pending.has(a.item);
    super.answer(a);
    if (denied) this.prompt(a.message!, [], undefined, "next");
  }

  override prompt(text: string, images: Image[], id?: string, priority?: Priority, human?: boolean) {
    const entry = { id: id && !this.n.get(id) ? id : randomUUID(), text, images, human };
    if (!this.state.busy) return void this.run(entry);
    if (priority === "later") { this.queue.push(entry); return this.requeue(); }
    this.steer(entry);
  }

  private requeue() {
    this.state.queue = this.queue.map((w) => ({ id: w.id, text: w.text, images: w.images.length, priority: "later" as const }));
    this.changed();
  }

  private input(text: string, images: Image[]) {
    const dir = `${tmpdir()}/herdr-chat-images`;
    if (images.length) mkdirSync(dir, { recursive: true });
    return [
      ...images.map((i) => {
        const path = `${dir}/${randomUUID()}.${i.type.split("/")[1] ?? "png"}`;
        writeFileSync(path, Buffer.from(i.data, "base64"));
        return { type: "localImage", path };
      }),
      ...(text ? [{ type: "text", text, text_elements: [] }] : []),
    ];
  }

  // A message mid-turn joins the running turn; one the turn can't take waits for it to end.
  private async steer(entry: Entry) {
    this.n.upsert({ id: entry.id, kind: "user", text: entry.text, images: entry.images });
    this.feed.sent.add(entry.id);
    this.schedule();
    try {
      const c = await this.ensure();
      if (!this.turnId) throw new Error("no turn");
      await c.request("turn/steer", { threadId: this.sid, expectedTurnId: this.turnId, clientUserMessageId: entry.id, input: this.input(entry.text, entry.images) }, 30_000);
    } catch {
      this.queue.push(entry);
      this.requeue();
    }
  }

  override async sendNow(id: string) {
    const at = this.queue.findIndex((w) => w.id === id);
    if (at < 0) return;
    const [entry] = this.queue.splice(at, 1);
    this.requeue();
    if (this.state.busy) this.steer(entry!);
    else this.run(entry!);
  }

  override async unqueue(id: string) {
    this.queue = this.queue.filter((w) => w.id !== id);
    this.requeue();
  }

  private async run(entry: Entry) {
    this.lastUsed = Date.now();
    if (this.idle) { clearTimeout(this.idle); this.idle = null; }
    if (this.state.suggestion) this.n.setState({ suggestion: null });
    const slash = entry.text.match(/^\/(\w[\w-]*)(?:\s+([\s\S]*))?$/);
    const command = slash && COMMANDS.some((c) => c.name === slash[1]) ? slash : null;
    const skill = slash && !command ? (this.state.commands as Msg[]).find((c) => c.name === slash[1] && c.path) : null;
    this.n.upsert({ id: entry.id, kind: "user", text: entry.text, images: entry.images });
    this.feed.sent.add(entry.id);
    this.lastUser = entry.id;
    this.n.setState({ busy: true });
    this.schedule();
    try {
      const c = await this.ensure();
      const threadId = await this.thread(c);
      if (command) return await this.command(c, threadId, command[1]!, (command[2] ?? "").trim());
      const m = MODES[this.state.mode] ?? MODES.acceptEdits!;
      const model = this.state.model || undefined;
      const input = skill ? [{ type: "skill", name: skill.name, path: skill.path }, ...this.input(slash![2] ?? "", entry.images)] : this.input(entry.text, entry.images);
      await c.request("turn/start", {
        threadId, clientUserMessageId: entry.id, input,
        approvalPolicy: m.approvalPolicy, sandboxPolicy: SANDBOX[m.sandbox], approvalsReviewer: m.approvalsReviewer ?? "user",
        ...(model && { model }), ...(this.state.effort && { effort: this.state.effort }),
        // Plan mode is a collaboration mode, which needs the model spelled out.
        ...(model && { collaborationMode: { mode: m.plan ? "plan" : "default", settings: { model, reasoning_effort: this.state.effort ?? null, developer_instructions: null } } }),
      }, 60_000);
      if (this.preamble) { this.preamble = null; this.onSession(this); }
    } catch (e: any) {
      this.failed(e);
    }
  }

  private failed(e: any) {
    const why = e instanceof RpcError ? (e.data as Msg)?.message ?? e.message : e?.message ?? String(e);
    this.n.upsert({ id: `end:${randomUUID()}`, kind: "turn_end", at: Date.now(), error: why });
    this.n.setState({ busy: false, status: null });
    this.schedule();
  }

  // Commands the engine runs itself; each still ends like a turn, so the pane settles.
  private async command(c: CodexClient, threadId: string, name: string, arg: string) {
    if (name === "compact") return void await c.request("thread/compact/start", { threadId }, 60_000);
    if (name === "review") {
      const [kind, rest] = [arg.split(/\s+/)[0], arg.split(/\s+/).slice(1).join(" ")];
      const target = !arg ? { type: "uncommittedChanges" } : kind === "branch" ? { type: "baseBranch", branch: rest } : kind === "commit" ? { type: "commit", sha: rest, title: null } : { type: "custom", instructions: arg };
      return void await c.request("review/start", { threadId, target, delivery: "inline" }, 60_000);
    }
    if (name === "goal") {
      const verb = arg.toLowerCase();
      if (verb === "clear") await c.request("thread/goal/clear", { threadId }, 30_000);
      else if (verb === "pause" || verb === "resume") await c.request("thread/goal/set", { threadId, status: verb === "pause" ? "paused" : "active" }, 30_000);
      else if (arg) await c.request("thread/goal/set", { threadId, objective: arg, status: "active" }, 30_000);
      const g = await c.request("thread/goal/get", { threadId }, 30_000).catch(() => null);
      this.n.setState({ goal: goalOf(g?.goal) });
      // Setting a goal doesn't start a turn by itself; the objective goes in as the first message toward it.
      if (arg && !["clear", "pause"].includes(verb)) {
        const m = MODES[this.state.mode] ?? MODES.acceptEdits!;
        return void await c.request("turn/start", { threadId, input: this.input(verb === "resume" ? "Continue toward the goal." : arg, []), approvalPolicy: m.approvalPolicy, sandboxPolicy: SANDBOX[m.sandbox] }, 60_000);
      }
      this.n.upsert({ id: `end:${randomUUID()}`, kind: "turn_end", at: Date.now() });
      this.n.setState({ busy: false });
      this.schedule();
    }
  }

  private restLater() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.idle = null;
      if (!this.held()) this.c?.kill();
    }, IDLE_MS);
  }

  protected override viewed(on: boolean) {
    if (on && this.loaded && !this.c) this.ensure().catch(() => {});
    if (!this.viewers.size) this.restLater();
  }

  override async interrupt() {
    this.queue = [];
    this.requeue();
    this.denyAll("Interrupted by the user");
    if (this.c && this.sid && this.turnId) await this.c.request("turn/interrupt", { threadId: this.sid, turnId: this.turnId }, 15_000).catch(() => {});
  }

  override async set(s: { mode?: string; model?: string; effort?: string }) {
    if (s.mode && MODES[s.mode]) { this.n.setState({ mode: s.mode }); codexCache({ mode: s.mode }); }
    if (s.model) { this.n.setState({ model: s.model }); codexCache({ model: s.model }); }
    if (s.effort) { this.n.setState({ effort: s.effort }); codexCache({ effort: s.effort }); }
    this.schedule();
  }

  // A copy of the thread that ends before the turn message `id` started.
  override async branch(id: string, _sameTitle: boolean): Promise<string | null> {
    const turn = this.turnOf.get(id);
    if (!turn) throw new Error("That message isn't in the saved conversation");
    const first = [...this.turnOf.values()][0];
    if (turn === first) return null;
    const c = await this.ensure();
    const r = await c.request("thread/fork", { threadId: this.sid, beforeTurnId: turn, cwd: this.cwd }, 60_000);
    return r.thread.id;
  }

  // Codex keeps no file checkpoints, so a rewind can't put files back.
  override async restoreFiles(): Promise<any> {
    return { canRewind: false, error: "Codex doesn't keep file checkpoints" };
  }

  private async status(): Promise<Msg[]> {
    const c = await this.ensure();
    const r = await c.request("mcpServerStatus/list", { ...(this.sid && { threadId: this.sid }) }, 30_000);
    return r?.data ?? [];
  }

  protected async mcp() {
    const list = await this.status().catch(() => null);
    if (!list) return;
    this.n.setState({ mcp: list.filter((m) => m.runtimeStatus === "authenticationRequired" || (m.authStatus === "notLoggedIn" && m.runtimeStatus !== "connected")).map((m) => ({ name: m.name, label: label(m.name) })) });
    this.schedule();
  }

  override async servers(): Promise<McpServer[]> {
    const list = await this.status();
    return list.map((m) => ({
      name: m.name, label: label(m.name), status: m.runtimeStatus === "authenticationRequired" ? "needs-auth" : m.runtimeStatus ?? "pending", error: m.toolsError ?? null,
      tools: Object.keys(m.tools ?? {}).length, scope: null, source: m.pluginId ?? null, version: m.serverInfo?.version ?? null,
      transport: m.httpUrl ? "http" : "stdio", target: m.httpUrl ?? null,
    } as McpServer));
  }

  override async tools(server: string): Promise<McpTool[]> {
    const m = (await this.status()).find((x) => x.name === server);
    return Object.values(m?.tools ?? {}).map((t: any) => ({ name: t.name, description: t.description ?? "", readOnly: Boolean(t.annotations?.readOnlyHint), destructive: Boolean(t.annotations?.destructiveHint) }));
  }

  override async mcpAction(server: string, action: string) {
    const c = await this.ensure();
    if (action === "enable" || action === "disable") await c.request("config/value/write", { keyPath: `mcp_servers.${server}.enabled`, value: action === "enable", mergeStrategy: "upsert" }, 30_000);
    await c.request("config/mcpServer/reload", {}, 30_000);
    this.mcp();
  }

  override async signIn(server: string): Promise<string | null> {
    const c = await this.ensure();
    const r = await c.request("mcpServer/oauth/login", { name: server, ...(this.sid && { threadId: this.sid }) }, 30_000);
    return r?.authorizationUrl ?? null;
  }

  override close() {
    this.queue = [];
    if (this.idle) clearTimeout(this.idle);
    this.denyAll("Session closed");
    this.c?.kill();
  }
}

const goalOf = (g: Msg | null | undefined) => g ? { objective: String(g.objective ?? ""), status: String(g.status ?? "active"), tokensUsed: Number(g.tokensUsed ?? 0), tokenBudget: g.tokenBudget ?? null } : null;
