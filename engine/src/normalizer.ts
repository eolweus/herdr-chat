import type { BackgroundTask, Goal, Image, Item, ItemOf, State } from "./items";
import { describe, type Described } from "./tools";
import { CAPS } from "./caps";

type Msg = Record<string, any>;

function hookDetail(msg: Msg) {
  const line = String(msg.stderr || msg.output || "").trim().split("\n").pop()?.slice(0, 200);
  return line ? `: ${line}` : "";
}

const LIMITS: Record<string, string> = { five_hour: "5-hour", seven_day: "weekly", seven_day_opus: "weekly Opus", seven_day_sonnet: "weekly Sonnet", overage: "extra usage" };

export function usageWait(u: { rate_limit_type?: string; resets_at: number }, now = Date.now()) {
  const at = new Date(u.resets_at * 1000);
  const hm = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const when = at.getTime() - now > 20 * 3600_000 ? `${at.toLocaleDateString("en-GB", { weekday: "short" })} ${hm}` : hm;
  const limit = LIMITS[u.rate_limit_type ?? ""];
  return `Waiting for your ${limit ? `${limit} ` : ""}usage limit, resets ${when}`;
}

// Why Claude refused to start, in words that say what to do. The CLI's own message follows.
const STARTUP: Record<string, string> = {
  resume_target_not_found: "Couldn't find this conversation to resume, so your next message starts a new one",
  session_held_by_background: "This conversation is running as a background session, so it can't continue here",
  cwd_unavailable: "Claude couldn't start because this chat's folder was deleted, moved or can't be read",
  consumer_terms_review_in_terminal: "Claude won't start until you review the updated Consumer Terms: run claude in a terminal once",
  consumer_terms_accept_on_web: "Claude won't start until you accept the updated Consumer Terms on claude.ai",
  cli_version_too_old: "This Claude Code is too old to start: update it",
  config_file_invalid: "A Claude Code config file isn't valid JSON, and Claude won't start until it's fixed",
  worktree_unverified: "Claude couldn't check this chat's worktree just now; try again",
};

function startupError(msg: Msg) {
  const detail = (msg.errors ?? []).join(" ").trim();
  const why = STARTUP[msg.startup_failure_reason];
  if (!why) return detail || msg.startup_failure_reason.replace(/_/g, " ");
  return detail ? `${why}. ${detail}` : why;
}

const STOPPED: Record<string, string> = { user: "Stopped by you", session: "Stopped by another session", system: "Stopped by the system" };

const RESULT_LIMIT = 4000;
const PROGRESS_DRIFT_MS = 3000;
const HIDDEN_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);
const SKIPPED = "[Tool call skipped:";

function refusal(category: string | null | undefined, explanation: string | null | undefined) {
  const why = category ? `Anthropic's safeguards flagged it as ${category}` : "Anthropic's model safeguards stopped the reply";
  return explanation ? `${why}. ${explanation}` : why;
}

export function commandsOf(list: Msg[] | undefined) {
  return (list ?? []).map((c) => ({ name: c.name, description: c.description ?? "", hint: c.argumentHint ?? "" }));
}

export const todosOf = (list: unknown): State["todos"] =>
  (Array.isArray(list) ? list : []).map((t: Msg) => ({ content: String(t.content ?? t.title ?? ""), status: String(t.status ?? "pending") }));

const claudeGoal = (objective: string): Goal => ({ objective, status: "active", tokensUsed: null, tokenBudget: null, checks: 0 });

export function newState(): State {
  return { backend: "claude", caps: CAPS.claude!, busy: false, status: null, mode: "default", model: "", context: { used: 0, max: 0 }, cache: null, queue: [], session: null, usage: null, commands: [], models: [], modes: null, mcp: [], remote: null, title: null, effort: null, worktree: false, ultracode: false, fast: false, outputs: [], related: [], tasks: [], detached: [], prs: [], repos: [], first: null, memory: null, running: false, cleared: null, todos: [], suggestions: false, suggestion: null, goal: null, turnDiff: null };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c?.type === "text").map((c) => c.text).join("\n");
}

export function imagesOf(content: unknown): Image[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((c) => c?.type === "image" && c.source?.type === "base64")
    .map((c) => ({ type: c.source.media_type, data: c.source.data }));
}

// Turns the wrappers Claude Code stores around slash commands and reminders into what the user typed.
export function cleanUserText(text: string): string | null {
  const cmd = text.match(/<command-name>(.*?)<\/command-name>/s);
  if (cmd) {
    const args = text.match(/<command-args>(.*?)<\/command-args>/s)?.[1]?.trim();
    return `${cmd[1]!.trim()}${args ? " " + args : ""}`;
  }
  if (/^\s*<(local-command-|command-message|bash-|task-notification)/.test(text)) return null;
  const clean = text.replace(/<system-reminder>.*?<\/system-reminder>/gs, "").trim();
  return clean || null;
}

export class Normalizer {
  items: Item[] = [];
  state: State = newState();
  dirty = new Set<string>();
  stateDirty = false;
  private byId = new Map<string, Item>();
  private msgId = "";
  private inTurn = false;
  private blocks = new Map<number, Item>();
  private inputs = new Map<string, string>();
  private streamed = new Map<string, Item[]>();
  private thinkingStart = new Map<string, number>();
  private hidden = new Set<string>();
  private messageOf = new Map<string, string>();
  private asked = new Set<string>();
  private n = 0;
  private turn: { id: string; reply: boolean; at: number } | null = null;

  constructor(public cwd: string) {}

  get(id: string) {
    return this.byId.get(id);
  }

  upsert(item: Item) {
    const old = this.byId.get(item.id);
    if (!old) this.items.push(item);
    else if (old !== item) this.items[this.items.indexOf(old)] = item;
    this.byId.set(item.id, item);
    this.dirty.add(item.id);
    return item;
  }

  touch(item: Item) {
    this.dirty.add(item.id);
  }

  setState(patch: Partial<State>) {
    Object.assign(this.state, patch);
    this.stateDirty = true;
  }

  notice(level: ItemOf<"notice">["level"], text: string) {
    this.upsert({ id: `notice:${++this.n}`, kind: "notice", level, text });
  }

  // History keeps no result messages, so a replayed turn ends where the next prompt starts, or where the history does.
  endTurn() {
    const t = this.turn;
    this.turn = null;
    if (t?.reply && !this.byId.has(`end:${t.id}`)) this.upsert({ id: `end:${t.id}`, kind: "turn_end", at: t.at });
  }

  feed(msg: Msg) {
    switch (msg.type) {
      case "system": return this.system(msg);
      case "stream_event": if (!msg.parent_tool_use_id) this.stream(msg.event); return;
      case "assistant": return this.assistant(msg);
      case "user": return this.user(msg);
      case "result": return this.result(msg);
      case "tool_progress": return this.progress(msg);
    }
  }

  // Heartbeats come every few seconds; a pane only needs one when the label changes or its timer drifts.
  private progress(msg: Msg) {
    const t = this.byId.get(msg.tool_use_id);
    if (t?.kind !== "tool" || t.status !== "running") return;
    const description = msg.description || t.progress?.description || null;
    const since = Date.now() - (msg.elapsed_time_seconds ?? 0) * 1000;
    if (t.progress && t.progress.description === description && Math.abs(t.progress.since - since) < PROGRESS_DRIFT_MS) return;
    t.progress = { description, since };
    this.touch(t);
  }

  private system(msg: Msg) {
    switch (msg.subtype) {
      case "init":
        if (msg.plugin_errors?.length) this.pluginErrors(msg.plugin_errors);
        return this.setState({
          model: msg.model, mode: msg.permissionMode, session: msg.session_id,
          ...(msg.effort !== undefined ? { effort: msg.effort } : {}),
          ...(msg.fast_mode_state ? { fast: msg.fast_mode_state === "on" } : {}),
        });
      case "status":
        return this.setState({ status: msg.status === "compacting" ? "Compacting" : null });
      case "session_state_changed":
        // Turns Claude starts itself, such as after a background job ends, come with no user message.
        if (msg.state === "running") {
          this.inTurn = true;
          return this.setState({ busy: true });
        }
        // An idle that trails its result must not end a turn sent in between.
        if (msg.state !== "idle" || !this.inTurn) return;
        this.inTurn = false;
        return this.setState({ busy: false, status: null });
      case "commands_changed":
        return this.setState({ commands: commandsOf(msg.commands) });
      case "compact_boundary":
        return this.notice("info", "Compacted the conversation");
      case "background_tasks_changed": {
        const seen = new Map(this.state.tasks.map((t) => [t.id, t.started]));
        return this.setState({ tasks: (msg.tasks ?? []).map((t: Msg) => ({ id: t.task_id, type: t.task_type, description: t.description ?? "", started: seen.get(t.task_id) ?? Date.now() })) });
      }
      case "informational": {
        // "info" lines are transcript-only in Claude Code too.
        if (msg.level === "info" || !msg.content) return;
        const id = msg.tool_use_id ? `informational:${msg.tool_use_id}` : `notice:${++this.n}`;
        return this.upsert({ id, kind: "notice", level: msg.level === "warning" ? "warning" : "info", text: msg.content });
      }
      case "hook_response":
        if (msg.hook_event !== "SessionStart" || msg.outcome === "success") return;
        return this.notice("warning", `Your SessionStart hook "${msg.hook_name}" ${msg.outcome === "cancelled" ? "timed out" : "failed"}, so what it sets up may be missing${hookDetail(msg)}`);
      case "api_retry":
        if (msg.usage_limit?.resets_at) return this.upsert({ id: `usage-wait:${msg.usage_limit.resets_at}`, kind: "notice", level: "warning", text: usageWait(msg.usage_limit) });
        return this.notice("warning", `API error, retrying (attempt ${msg.attempt ?? "?"})`);
      case "thinking_tokens": {
        const t = [...this.blocks.values()].findLast((i) => i.kind === "thinking" && i.streaming);
        if (t?.kind !== "thinking") return;
        t.tokens = msg.estimated_tokens;
        return this.touch(t);
      }
      case "task_started":
        if (msg.tool_use_id) this.taskCalls.set(msg.task_id, msg.tool_use_id);
        if (msg.task_type !== "mcp_task" || !msg.tool_use_id) return;
        this.taskTools.set(msg.task_id, msg.tool_use_id);
        return this.task(msg.task_id, { status: "running" });
      case "task_progress":
        return msg.summary ? this.task(msg.task_id, { line: msg.summary }) : undefined;
      case "task_updated": {
        const s = msg.patch?.status;
        const status = s === "completed" ? "completed" : s === "failed" ? "failed" : s === "killed" ? "stopped" : null;
        return status ? this.task(msg.task_id, { status, ...(msg.patch.error ? { line: msg.patch.error } : {}) }) : undefined;
      }
      case "task_notification": {
        if (msg.tool_use_id && !this.taskTools.has(msg.task_id)) this.taskTools.set(msg.task_id, msg.tool_use_id);
        const t = this.taskOf(msg.task_id);
        if (!t) return;
        const files = (msg.resource_links ?? []).map((l: Msg) => ({ uri: l.uri, name: l.name, title: l.title, mimeType: l.mimeType }));
        const line = msg.status === "completed" ? t.task.line || msg.summary : msg.summary || t.task.line;
        return this.task(msg.task_id, { status: msg.status, line: line || null, ...(files.length ? { files } : {}) });
      }
      case "model_refusal_no_fallback":
        return this.refused(`Claude declined this message: ${refusal(msg.api_refusal_category, msg.api_refusal_explanation)}`);
      case "model_refusal_fallback": {
        if (msg.scope === "local") return;
        const why = refusal(msg.api_refusal_category, msg.api_refusal_explanation);
        return this.notice("warning", `${msg.original_model} declined this message, so ${msg.fallback_model} answered instead and this chat stays on it: ${why}`);
      }
      case "elicitation_complete": {
        const e = this.items.find((i) => i.kind === "elicitation" && i.elicitationId === msg.elicitation_id && i.server === msg.mcp_server_name);
        if (e?.kind !== "elicitation" || e.state === "completed") return;
        e.state = "completed";
        return this.touch(e);
      }
    }
  }

  // Names and messages come byte-exact from settings and plugin folders.
  private pluginErrors(errors: Msg[]) {
    const clean = (v: unknown) => String(v ?? "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 300);
    const n = errors.length;
    const lines = errors.map((e) => `${clean(e.plugin)}: ${clean(e.message) || clean(e.type)}`);
    this.upsert({ id: "plugin_errors", kind: "notice", level: "warning", text: [`${n} plugin${n === 1 ? "" : "s"} didn't load`, ...lines].join("\n") });
  }

  // One notice per turn; the system message, when one comes, knows the category the reply frame lacks.
  private refused(text: string) {
    const id = `refusal:${this.turn?.id ?? ++this.n}`;
    const had = this.byId.get(id);
    if (had?.kind === "notice" && text === "") return;
    this.upsert({ id, kind: "notice", level: "error", text: text || `Claude declined this message: ${refusal(null, null)}` });
  }

  private stopBy: string | null = null;
  private interrupted: Item | null = null;

  // The Interrupt hook and the CLI's interrupted message can come in either order.
  stopped(source: string) {
    const text = STOPPED[source];
    if (!text) return;
    if (this.interrupted?.kind === "notice") {
      this.interrupted.text = text;
      this.touch(this.interrupted);
      this.interrupted = null;
    } else this.stopBy = text;
  }

  private taskTools = new Map<string, string>();
  readonly taskCalls = new Map<string, string>();

  // Their CLI is gone, so no word on them will come.
  endTasks() {
    for (const id of this.taskTools.keys()) if (this.taskOf(id)?.task.status === "running") this.task(id, { status: "stopped", line: "Stopped when Claude stopped" });
  }

  private taskOf(taskId: string) {
    const t = this.byId.get(this.taskTools.get(taskId) ?? "");
    return t?.kind === "tool" && t.task ? (t as ItemOf<"tool"> & { task: BackgroundTask }) : null;
  }

  private task(taskId: string, patch: Partial<BackgroundTask>) {
    const t = this.byId.get(this.taskTools.get(taskId) ?? "");
    if (t?.kind !== "tool") return;
    t.task = { id: taskId, status: "running", line: null, files: [], ...t.task, ...patch };
    this.touch(t);
  }

  private context(usage: Msg | undefined) {
    if (!usage) return;
    const used = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    if (used) this.setState({ context: { ...this.state.context, used } });
    const w = usage.cache_creation;
    const ttl = w?.ephemeral_1h_input_tokens ? 3600 : w?.ephemeral_5m_input_tokens ? 300 : this.state.cache?.ttl;
    if (ttl && (usage.cache_read_input_tokens || usage.cache_creation_input_tokens)) this.setState({ cache: { at: Date.now(), ttl } });
  }

  private stream(ev: Msg) {
    switch (ev.type) {
      case "message_start":
        this.msgId = ev.message.id;
        this.blocks.clear();
        this.context(ev.message.usage);
        return;
      case "content_block_start": {
        const b = ev.content_block;
        const id = `${this.msgId}:${ev.index}`;
        let item: Item | null = null;
        if (b.type === "text") item = { id, kind: "text", text: "", streaming: true };
        else if (b.type === "thinking") {
          item = { id, kind: "thinking", text: "", streaming: true };
          this.thinkingStart.set(id, Date.now());
        } else if (b.type === "tool_use") {
          this.inputs.set(b.id, "");
          if (HIDDEN_TOOLS.has(b.name)) this.hidden.add(b.id);
          else item = this.tool(b.id, b.name, {});
        }
        if (!item) return;
        this.blocks.set(ev.index, item);
        if (item.kind !== "tool") this.upsert(item);
        const list = this.streamed.get(this.msgId) ?? [];
        list.push(item);
        this.streamed.set(this.msgId, list);
        return;
      }
      case "content_block_delta": {
        const item = this.blocks.get(ev.index);
        const d = ev.delta;
        if (d.type === "input_json_delta") {
          const toolId = item?.kind === "tool" ? item.id : undefined;
          if (toolId) this.inputs.set(toolId, (this.inputs.get(toolId) ?? "") + d.partial_json);
          return;
        }
        if (item?.kind === "text" && d.type === "text_delta") item.text += d.text;
        else if (item?.kind === "thinking" && d.type === "thinking_delta") item.text += d.thinking;
        else return;
        this.touch(item);
        return;
      }
      case "content_block_stop": {
        const item = this.blocks.get(ev.index);
        if (!item) return;
        if (item.kind === "text") item.streaming = false;
        else if (item.kind === "thinking") {
          item.streaming = false;
          item.ms = Date.now() - (this.thinkingStart.get(item.id) ?? Date.now());
        } else if (item.kind === "tool") {
          let input = {};
          try { input = JSON.parse(this.inputs.get(item.id) || "{}"); } catch {}
          this.tool(item.id, item.name, input);
        }
        this.touch(item);
        return;
      }
    }
  }

  private described = new Map<string, Described>();
  private at: number | null = null;

  private tool(id: string, name: string, input: Msg, parent?: string): ItemOf<"tool"> {
    const d = describe(name, input, this.cwd);
    this.described.set(id, d);
    const existing = this.byId.get(id);
    if (existing?.kind === "tool") {
      Object.assign(existing, { meta: d.meta, detail: d.detail, path: d.path, verb: existing.status === "error" ? d.failed ?? d.done : existing.status === "ok" ? d.done : d.running });
      this.touch(existing);
      return existing;
    }
    if (name === "TodoWrite" && !parent) this.setState({ todos: todosOf(input.todos) });
    const item: ItemOf<"tool"> = { id, kind: "tool", name, verb: d.running, meta: d.meta, detail: d.detail, path: d.path, status: "running", parent, at: this.at ?? Date.now() };
    if (parent) {
      const p = this.byId.get(parent);
      if (p?.kind === "tool") { p.children = (p.children ?? 0) + 1; this.touch(p); }
    }
    return this.upsert(item) as ItemOf<"tool">;
  }

  private assistant(msg: Msg) {
    const m = msg.message;
    const parent = msg.parent_tool_use_id;
    this.at = Date.parse(msg.timestamp) || null;
    if (parent) {
      for (const b of m.content ?? []) if (b.type === "tool_use") this.tool(b.id, b.name, b.input, parent);
      return;
    }
    if (!msg.isReplay) this.context(m.usage);
    if (!msg.isReplay && m.model === "<synthetic>") {
      const objective = textOf(m.content).match(/^Goal set: (.+)$/s)?.[1];
      if (objective) this.setState({ goal: claudeGoal(objective) });
    }
    if (this.turn) Object.assign(this.turn, { reply: true, at: Date.parse(msg.timestamp) || Date.now() });
    const list = this.streamed.get(m.id) ?? [];
    let last: Item | null = null;
    for (const b of m.content ?? []) {
      if (b.type === "tool_use") {
        this.messageOf.set(b.id, m.id);
        if (b.name === "AskUserQuestion") this.asked.add(m.id);
        if (b.name === "AskUserQuestion" && !this.byId.has(`q:${b.id}`)) {
          this.upsert({ id: `q:${b.id}`, kind: "question", questions: b.input?.questions ?? [], state: "pending" });
        }
        if (b.name === "ExitPlanMode" && !this.byId.has(`perm:${b.id}`)) {
          this.upsert({ id: `perm:${b.id}`, kind: "permission", tool: "ExitPlanMode", verb: "Plan", meta: "", plan: String(b.input?.plan ?? ""), remember: false, state: "pending" });
        }
        if (HIDDEN_TOOLS.has(b.name)) this.hidden.add(b.id);
        else this.tool(b.id, b.name, b.input);
        continue;
      }
      const kind = b.type === "text" ? "text" : b.type === "thinking" ? "thinking" : null;
      if (!kind) continue;
      const at = list.findIndex((i) => i.kind === kind);
      const prior = at >= 0 ? list.splice(at, 1)[0] : null;
      const text = kind === "text" ? b.text : b.thinking;
      if (prior && (prior.kind === "text" || prior.kind === "thinking")) {
        prior.text = text;
        prior.streaming = false;
        this.touch(prior);
        if (prior.kind === "text") last = prior;
      } else if (text || kind === "thinking") {
        const item = this.upsert({ id: `${m.id}:h${++this.n}`, kind, text, streaming: false } as Item);
        if (item.kind === "text") last = item;
      }
    }
    if (msg.aborted && last?.kind === "text") {
      last.aborted = true;
      this.touch(last);
    }
    if (m.stop_reason === "refusal") this.refused("");
  }

  // The CLI has an active_goal message in its types but doesn't send it over the SDK, so the goal is read from what it says.
  private goalCheck(msg: Msg) {
    const [, condition, reason] = textOf(msg.message?.content).match(/^Stop hook feedback:\n\[(.*)\]: (.*)$/s) ?? [];
    if (!condition) return;
    const g = this.state.goal;
    this.setState({ goal: { ...claudeGoal(condition), checks: (g?.objective === condition ? g.checks ?? 0 : 0) + 1, reason } });
  }

  private user(msg: Msg) {
    if (msg.goal_not_met && !msg.isReplay) this.goalCheck(msg);
    // Skill bodies and command expansions Claude Code adds itself, not what the person typed.
    if (msg.isSynthetic || msg.isMeta || msg.is_meta) return;
    if (msg.isCompactSummary) return msg.isReplay ? this.notice("info", "Compacted the conversation") : undefined;
    const content = msg.message?.content;
    const results = Array.isArray(content) ? content.filter((c) => c?.type === "tool_result") : [];
    for (const r of results) {
      const q = this.byId.get(`q:${r.tool_use_id}`);
      if (q?.kind === "question" && q.state === "pending") {
        const answers = msg.tool_use_result?.answers;
        Object.assign(q, r.is_error || !answers ? { state: "skipped" } : { state: "answered", answers });
        this.touch(q);
      }
      const plan = this.byId.get(`perm:${r.tool_use_id}`);
      if (plan?.kind === "permission" && plan.state === "pending") {
        plan.state = r.is_error ? "denied" : "allowed";
        this.touch(plan);
      }
      if (this.hidden.has(r.tool_use_id)) continue;
      const t = this.byId.get(r.tool_use_id);
      if (t?.kind !== "tool") continue;
      const d = this.described.get(t.id) ?? describe(t.name, {}, this.cwd);
      const text = textOf(r.content);
      delete t.progress;
      if (r.is_error && text.startsWith(SKIPPED)) {
        t.status = "skipped";
        t.verb = "Skipped";
        t.result = this.asked.has(this.messageOf.get(t.id) ?? "") ? "Claude asked first" : "The turn paused before it ran";
        this.touch(t);
        continue;
      }
      t.status = r.is_error ? "error" : "ok";
      t.verb = r.is_error ? d.failed ?? d.done : d.done;
      t.result = text.slice(0, RESULT_LIMIT);
      const images = imagesOf(r.content);
      if (images.length) t.images = images;
      this.touch(t);
    }
    if (results.length || msg.parent_tool_use_id) return;
    const raw = textOf(content);
    if (raw.startsWith("[Request interrupted by user")) {
      const notice = this.upsert({ id: `notice:${++this.n}`, kind: "notice", level: "info", text: this.stopBy ?? "Interrupted" });
      this.interrupted = this.stopBy || msg.isReplay ? null : notice;
      this.stopBy = null;
      return;
    }
    const text = cleanUserText(raw);
    const images = imagesOf(content);
    if (text === null && !images.length) return;
    if (msg.uuid && this.byId.has(msg.uuid)) return;
    if (!msg.isReplay) this.setState({ busy: true });
    this.stopBy = null;
    this.interrupted = null;
    this.endTurn();
    const id = msg.uuid ?? `user:${++this.n}`;
    this.turn = { id, reply: false, at: 0 };
    this.upsert({ id, kind: "user", text: text ?? "", images });
  }

  private result(msg: Msg) {
    this.inTurn = false;
    const max = Object.values(msg.modelUsage ?? {}).map((u: any) => u.contextWindow ?? 0).reduce((a, b) => Math.max(a, b), 0);
    this.setState({ busy: false, status: null, context: { ...this.state.context, max: max || this.state.context.max } });
    // A turn only completes once its goal is met or hits its limit; an interrupted one keeps the goal, though it's a "success" too.
    const goalOver = msg.local_command ? /^(Goal cleared|No goal set)/.test(msg.result ?? "") : msg.terminal_reason === "completed";
    if (this.state.goal && goalOver) this.setState({ goal: null });
    for (const item of this.items) {
      if (item.kind === "tool" && (item.status === "running" || item.status === "waiting")) {
        item.status = msg.subtype === "success" ? "ok" : "error";
        delete item.progress;
        this.touch(item);
      }
    }
    const error = msg.startup_failure_reason ? startupError(msg) : msg.subtype === "success" ? (msg.is_error ? textOf(msg.result) || "Error" : undefined) : msg.subtype.replace(/_/g, " ");
    this.turn = null;
    this.upsert({ id: `end:${msg.uuid ?? ++this.n}`, kind: "turn_end", ms: msg.duration_ms ?? 0, at: Date.now(), error });
  }
}
