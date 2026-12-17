import type { Image, Item, ItemOf, Question, ToolStatus, TurnDiff } from "../items";
import { todosOf, type Normalizer } from "../normalizer";
import { describe } from "../tools";

type Msg = Record<string, any>;

const RESULT_LIMIT = 4000;
const STATUS: Record<string, ToolStatus> = { inProgress: "running", completed: "ok", failed: "error", declined: "error" };
const PLAN_STATUS: Record<string, string> = { inProgress: "in_progress", in_progress: "in_progress", completed: "completed", pending: "pending" };

const clip = (s: string) => (s.length > RESULT_LIMIT ? s.slice(-RESULT_LIMIT) : s).replace(/\r\n/g, "\n").trimEnd();

// Codex runs every command as `/bin/zsh -lc '<script>'`; the row shows the script.
export function unwrap(command: string): string {
  const m = command.match(/^\S*\/(?:ba|z)?sh -l?c (['"])([\s\S]*)\1$/);
  if (!m) return command;
  return m[1] === "'" ? m[2]!.replaceAll(`'"'"'`, "'").replaceAll(`'\\''`, "'") : m[2]!.replace(/\\(["\\$`])/g, "$1");
}

// A command Codex itself recognises as one read or search draws as that tool.
export function commandTool(it: Msg): { name: string; input: Msg } {
  const command = unwrap(String(it.command ?? ""));
  const acts: Msg[] = it.commandActions ?? [];
  const a = acts.length === 1 ? acts[0]! : null;
  if (a?.type === "read" && a.path) return { name: "Read", input: { file_path: a.path, command } };
  if (a?.type === "search" && a.query) return { name: "Grep", input: { pattern: a.query, path: a.path ?? undefined, command } };
  return { name: "Bash", input: { command } };
}

// A unified diff as the pane's detail: only the changed lines, hunks apart. An added file's diff is its content.
export function diffDetail(diff: string, added: boolean): string {
  const lines = diff.replace(/\n$/, "").split("\n");
  if (added && !lines.some((l) => l.startsWith("@@"))) return lines.map((l) => (l.startsWith("+") ? l : `+${l}`)).join("\n");
  const out: string[] = [];
  for (const l of lines) {
    if (l.startsWith("@@")) { if (out.length) out.push("…"); continue; }
    if ((l.startsWith("+") && !l.startsWith("+++")) || (l.startsWith("-") && !l.startsWith("---"))) out.push(l);
  }
  return out.join("\n");
}

const textOf = (content: Msg[]) => content.filter((c) => c?.type === "text").map((c) => c.text).join("\n");

function imagesOf(content: Msg[]): Image[] {
  return content.flatMap((c) => {
    const m = c?.type === "image" && typeof c.url === "string" ? c.url.match(/^data:([^;]+);base64,(.*)$/) : null;
    return m ? [{ type: m[1]!, data: m[2]! }] : [];
  });
}

function mcpResult(r: Msg | null): string | undefined {
  const text = (r?.content ?? []).filter((c: Msg) => c?.type === "text").map((c: Msg) => c.text).join("\n");
  return text || (r?.structuredContent ? JSON.stringify(r.structuredContent) : undefined);
}

// Codex's async questions: a title and plain option labels.
export const questionsOf = (qs: Msg[]): Question[] =>
  qs.map((q) => ({ question: String(q.title ?? q.question ?? ""), header: String(q.header ?? ""), multiSelect: false, options: (q.options ?? []).map((o: any) => (typeof o === "string" ? { label: o, description: "" } : { label: String(o.label ?? ""), description: String(o.description ?? "") })) }));

// A unified diff's files, with lines added and removed in each.
export function diffSummary(diff: string, cwd: string): TurnDiff | null {
  const files: TurnDiff["files"] = [];
  let f: TurnDiff["files"][number] | null = null;
  for (const l of diff.split("\n")) {
    const head = l.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (head) {
      const rel = head[2]!;
      f = { path: rel.startsWith("/") ? rel : `${cwd.replace(/\/$/, "")}/${rel}`, add: 0, del: 0 };
      files.push(f);
    } else if (f && l.startsWith("+") && !l.startsWith("+++")) f.add++;
    else if (f && l.startsWith("-") && !l.startsWith("---")) f.del++;
  }
  if (!files.length) return null;
  return { files, add: files.reduce((n, x) => n + x.add, 0), del: files.reduce((n, x) => n + x.del, 0) };
}

// Turns app-server notifications, and the turns of a read thread, into the pane's items.
export class CodexFeed {
  private thinkingAt = new Map<string, number>();
  /** The diff of each turn, from turn/diff/updated. */
  readonly diffs = new Map<string, string>();
  /** The pane's own ids for messages it sent, by the id Codex echoes back as clientId. */
  sent = new Set<string>();

  constructor(private nz: Normalizer) {}

  notify(method: string, p: Msg) {
    switch (method) {
      case "item/started": return this.item(p.item, false);
      case "item/completed": return this.item(p.item, true);
      case "item/agentMessage/delta": return this.delta(p.itemId, "text", p.delta);
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": return this.delta(p.itemId, "thinking", p.delta);
      case "item/reasoning/summaryPartAdded": return this.delta(p.itemId, "thinking", "\n\n");
      case "item/commandExecution/outputDelta": {
        const row = this.nz.get(p.itemId);
        if (row?.kind === "tool") { row.result = clip((row.result ?? "") + p.delta); this.nz.touch(row); }
        return;
      }
      case "turn/plan/updated":
        return this.nz.setState({ todos: todosOf((p.plan ?? []).map((s: Msg) => ({ content: s.step, status: PLAN_STATUS[s.status] ?? s.status }))) });
      case "turn/diff/updated":
        if (p.turnId) this.diffs.set(p.turnId, p.diff ?? "");
        return this.nz.setState({ turnDiff: diffSummary(p.diff ?? "", this.nz.cwd) });
      case "thread/tokenUsage/updated": return this.usage(p.tokenUsage);
      case "thread/name/updated": if (p.threadName) this.nz.setState({ title: p.threadName }); return;
      case "turn/completed": return this.end(p.turn);
      case "error": if (p.willRetry) this.nz.notice("warning", `${p.error?.message ?? "Error"}; retrying`); return;
    }
  }

  usage(u: Msg | null | undefined) {
    const last = u?.last;
    if (!last) return;
    const max = u.modelContextWindow ?? this.nz.state.context.max;
    const cached = last.cachedInputTokens ?? 0;
    const categories = [
      { id: "cached", name: "Cached input", tokens: cached, kind: "used" },
      { id: "input", name: "New input", tokens: Math.max(0, (last.inputTokens ?? 0) - cached), kind: "used" },
      { id: "output", name: "Output", tokens: Math.max(0, (last.outputTokens ?? 0) - (last.reasoningOutputTokens ?? 0)), kind: "used" },
      { id: "reasoning", name: "Reasoning", tokens: last.reasoningOutputTokens ?? 0, kind: "used" },
    ].filter((c) => c.tokens > 0);
    this.nz.setState({ context: { used: last.totalTokens ?? 0, max }, usage: max ? { total: last.totalTokens ?? 0, max, categories } : null });
  }

  private delta(id: string, kind: "text" | "thinking", text: string) {
    let row = this.nz.get(id);
    if (!row) {
      if (kind === "thinking") this.thinkingAt.set(id, Date.now());
      row = this.nz.upsert({ id, kind, text: "", streaming: true } as Item);
    }
    if (row.kind !== kind) return;
    row.text += text;
    this.nz.touch(row);
  }

  item(it: Msg, done: boolean, replay = false) {
    switch (it.type) {
      case "userMessage": {
        if (!done) return;
        if (it.clientId && (this.sent.has(it.clientId) || this.nz.get(it.clientId))) return;
        const content: Msg[] = it.content ?? [];
        this.nz.upsert({ id: it.clientId ?? it.id, kind: "user", text: textOf(content), images: imagesOf(content) });
        return;
      }
      case "agentMessage": {
        if (it.questions?.length) {
          if (done) this.nz.upsert({ id: `q:${it.id}`, kind: "question", questions: questionsOf(it.questions), state: replay ? "withdrawn" : "pending" });
          return;
        }
        if (!done) return void (this.nz.get(it.id) ?? this.nz.upsert({ id: it.id, kind: "text", text: it.text ?? "", streaming: true }));
        this.nz.upsert({ ...(this.nz.get(it.id) as ItemOf<"text"> | undefined), id: it.id, kind: "text", text: it.text ?? "", streaming: false });
        return;
      }
      case "reasoning": {
        if (!done) return;
        const text = [...(it.summary ?? []), ...(it.content ?? [])].join("\n\n") || (this.nz.get(it.id) as ItemOf<"thinking"> | undefined)?.text || "";
        if (!text) return;
        const since = this.thinkingAt.get(it.id) ?? it.startedAtMs;
        this.nz.upsert({ id: it.id, kind: "thinking", text, streaming: false, ms: it.completedAtMs && it.startedAtMs ? it.completedAtMs - it.startedAtMs : since ? Date.now() - since : undefined });
        return;
      }
      case "commandExecution": {
        const { name, input } = commandTool(it);
        const status = STATUS[it.status] ?? "running";
        this.tool(it.id, name, input, status === "ok" && typeof it.exitCode === "number" && it.exitCode !== 0 ? "error" : status, it.aggregatedOutput ?? undefined);
        return;
      }
      case "fileChange": {
        (it.changes ?? []).forEach((c: Msg, i: number) => {
          const added = c.kind?.type === "add";
          const id = it.changes.length === 1 ? it.id : `${it.id}:${i}`;
          const row = this.tool(id, added ? "Write" : "Edit", { file_path: c.kind?.move_path ?? c.path }, STATUS[it.status] ?? "running");
          row.detail = diffDetail(c.diff ?? "", added);
        });
        return;
      }
      case "mcpToolCall":
        this.tool(it.id, `mcp__${it.server}__${it.tool}`, typeof it.arguments === "object" && it.arguments ? it.arguments : {}, STATUS[it.status] ?? "running", it.error?.message ?? mcpResult(it.result));
        return;
      case "dynamicToolCall":
        this.tool(it.id, it.tool, typeof it.arguments === "object" && it.arguments ? it.arguments : {}, it.success === false ? "error" : STATUS[it.status] ?? "running");
        return;
      case "webSearch": {
        const a = it.action ?? {};
        if (a.type === "openPage" || a.type === "findInPage") this.tool(it.id, "WebFetch", { url: a.url ?? it.query }, done ? "ok" : "running");
        else this.tool(it.id, "WebSearch", { query: it.query || a.query || (a.queries ?? []).join(", ") }, done ? "ok" : "running");
        return;
      }
      case "imageView": return void this.tool(it.id, "Read", { file_path: it.path }, done ? "ok" : "running");
      case "collabAgentToolCall":
        this.tool(it.id, "Agent", { description: it.prompt ?? it.tool }, STATUS[it.status] ?? (done ? "ok" : "running"));
        return;
      case "plan": if (done && it.text) this.nz.upsert({ id: it.id, kind: "text", text: it.text, streaming: false }); return;
      case "enteredReviewMode": if (done) this.nz.upsert({ id: it.id, kind: "notice", level: "info", text: `Reviewing ${it.review}` }); return;
      case "exitedReviewMode": if (done && it.review) this.nz.upsert({ id: it.id, kind: "text", text: it.review, streaming: false }); return;
      case "contextCompaction": if (done) this.nz.upsert({ id: it.id, kind: "notice", level: "info", text: "Compacted the conversation" }); return;
    }
  }

  private tool(id: string, name: string, input: Msg, status: ToolStatus, result?: string): ItemOf<"tool"> {
    const d = describe(name, input, this.nz.cwd);
    const old = this.nz.get(id);
    const row: ItemOf<"tool"> = old?.kind === "tool" ? old : { id, kind: "tool", name, verb: d.running, meta: d.meta, status };
    const done = status === "ok" || status === "error";
    Object.assign(row, { name, meta: d.meta, detail: d.detail, path: d.path, verb: status === "error" ? d.failed ?? d.done : done ? d.done : d.running });
    // A row waiting on a permission card keeps its status until the card is answered.
    if (row.status !== "waiting" || done) row.status = status;
    if (result) row.result = clip(result);
    this.nz.upsert(row);
    return row;
  }

  // A turn's end: anything still running finished with it.
  end(turn: Msg) {
    for (const item of this.nz.items) {
      if (item.kind === "tool" && (item.status === "running" || item.status === "waiting")) { item.status = turn.status === "completed" ? "ok" : "error"; this.nz.touch(item); }
      if ((item.kind === "text" || item.kind === "thinking") && item.streaming) { item.streaming = false; this.nz.touch(item); }
    }
    if (turn.status === "interrupted") this.nz.notice("info", "Interrupted");
    const error = turn.status === "failed" ? turn.error?.message ?? "The turn failed" : undefined;
    this.nz.upsert({ id: `end:${turn.id}`, kind: "turn_end", ms: turn.durationMs ?? undefined, at: turn.completedAt ? turn.completedAt * 1000 : Date.now(), error });
  }

  // A thread read from disk, turn by turn.
  replay(turns: Msg[]) {
    for (const t of turns) {
      for (const it of t.items ?? []) this.item(it, true, true);
      if (t.status !== "inProgress") this.end({ ...t, status: t.status === "interrupted" ? "completed" : t.status });
    }
  }
}
