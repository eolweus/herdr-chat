import type { Detached, Image, Item, ItemOf, McpServer, McpTool, Output, State } from "./items";
import { Normalizer } from "./normalizer";
import { contentOf, fieldsOf } from "./elicit";
import { prsOf, reposOf } from "./changes";
import { memoryOf, type Proc, type Server } from "./memory";
import { relatedStore } from "./related";
import { suggestNext, suggestionsOn } from "./suggest";

export type Client = { send(o: unknown): void };

export const HANDOFF_KINDS = ["once", "review", "orchestrated", "standalone"] as const;
export type HandoffKind = (typeof HANDOFF_KINDS)[number];
export type Report = { status: "update" | "blocked" | "done" | "failed"; note: string; at: string };
export type Handoff = { id: string; title: string | null; from: string; message?: string; space?: string; kind?: HandoffKind; job?: string; name?: string; left?: string; result?: "done" | "failed" | null; report?: Report | null };

export type Answer = {
  item: string;
  decision?: "once" | "session" | "deny";
  message?: string;
  answers?: Record<string, string> | null;
  /** For an elicitation: what the person did, and the form's values when they accepted. */
  action?: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
};

/** What a permission or question card resolves with; the Agent SDK's PermissionResult has this shape. */
export type Decision =
  | { behavior: "allow"; updatedInput?: Record<string, unknown>; updatedPermissions?: any[] }
  | { behavior: "deny"; message: string; interrupt?: boolean };

function unanswered(input: Record<string, unknown>, how: "skipped" | "replied_in_chat"): Decision {
  const qs = ((input.questions as { question: string }[]) ?? []).map((q) => q.question);
  return {
    behavior: "allow",
    updatedInput: { ...input, answers: Object.fromEntries(qs.map((q) => [q, "[No preference]"])), annotations: Object.fromEntries(qs.map((q) => [q, { unanswered: how }])) },
  };
}

export type Pending = {
  resolve: (r: Decision) => void;
  input: Record<string, unknown>;
  suggestions?: any[];
  tool?: string;
};

export type Elicited = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };
export type ElicitRequest = {
  serverName: string; displayName?: string; title?: string; message: string;
  mode?: "form" | "url"; url?: string; elicitationId?: string; requestedSchema?: unknown;
};

export type Priority = "now" | "next" | "later";

/** A throwaway fork for questions on the side. */
export type Side = { snapshot(): unknown; ask(text: string): void; interrupt(): unknown; close(): void };

const FLUSH_MS = 50;
const PAGE_ITEMS = 80, PAGE_BYTES = 1_500_000, AROUND_AFTER = 20;
const KEEP_IMAGES = 20;

export const label = (name: string) => name.split(":").pop()!.replace(/^claude\.ai /, "");

const EDITS = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
export const edited = (i: Item) => i.kind === "tool" && i.status === "ok" && Boolean(i.path) && EDITS.includes(i.name);
const ranShell = (i: Item) => i.kind === "tool" && i.name === "Bash" && i.status !== "running";
const ghPr = (i: Item | undefined) => i?.kind === "tool" && i.name === "Bash" && /\bgh\s+pr\b/.test(i.detail ?? "");

function outputsOf(items: Item[]): Output[] {
  const files = new Map<string, Output>();
  for (const i of items) {
    if (i.kind !== "tool" || !edited(i)) continue;
    const f = files.get(i.path!) ?? { path: i.path!, name: i.meta ?? i.path!, created: i.name === "Write", add: 0, del: 0 };
    for (const l of (i.detail ?? "").split("\n")) {
      if (l.startsWith("+")) f.add++;
      else if (l.startsWith("-")) f.del++;
    }
    files.delete(i.path!);
    files.set(i.path!, f);
  }
  return [...files.values()].reverse();
}

export const changesOf = (items: Item[], linked: string[], cwd: string) => {
  const outputs = outputsOf(items);
  return { outputs, repos: reposOf(items, outputs, edited, cwd), prs: [...new Set([...linked, ...prsOf(items)])] };
};

// A message that starts with quotes (the desktop app's reply format) is named by what follows them.
const unquoted = (text: string) => {
  if (!text.startsWith("<!-- reply")) return text;
  const at = text.indexOf("\n\n\n");
  return at >= 0 ? text.slice(at + 3) : text.split("\n").find((l) => l.startsWith(">"))?.replace(/^> ?/, "") ?? text;
};

export const firstOf = (items: Item[]) => {
  const u = items.find((i) => i.kind === "user" && !/^(<!-- herdr-chat:run -->|I ran:\n```sh\n)/.test(i.text ?? "") && !(i.text ?? "").slice(0, 300).includes("This session is being continued"));
  return u?.kind === "user" ? unquoted(u.text).split("\n")[0]!.slice(0, 200) : null;
};

// Image data stays here; panes ask for it with { type: "image" } when it's on screen.
const wire = (item: Item): Item => {
  const images = (item as { images?: Image[] }).images;
  const out = images?.length ? { ...item, images: images.map((img) => ({ type: img.type, data: "" })) } as Item : item;
  if (out.kind !== "tool" || !out.progress) return out;
  return { ...out, progress: { ...out.progress, elapsed: Date.now() - out.progress.since } };
};

// What every chat has whatever its agent: the item store, panes, paging, cards, related docs and the side panel's state.
// An agent's session class adds the conversation itself; what it lacks says so instead of falling through to another agent's code.
export abstract class ChatSession {
  n: Normalizer;
  clients = new Set<Client>();
  protected pending = new Map<string, Pending>();
  /** The CLI takes a question left unanswered as just that, rather than as a denied tool. */
  protected unanswered = false;
  private elicits = new Map<string, (r: Elicited) => void>();
  private holding: string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  protected loaded = false;
  abstract readonly backend: string;
  handoff: Handoff | null = null;
  // Told to the agent with the next message, e.g. that the session moved machines.
  preamble: string | null = null;
  readonly launch: string;
  pid: number | null = null;
  protected agentName = "The agent";
  protected launched: Server[] = [];
  wantRemote = false;
  side: Side | null = null;
  lastUsed = Date.now();
  protected viewers = new Set<Client>();
  protected linked: string[] = [];
  private relatedFor: string | null = null;

  constructor(public key: string, public cwd: string, sessionId: string | null, protected onSession: (s: ChatSession) => void) {
    this.launch = cwd;
    this.n = new Normalizer(cwd);
    this.n.state.session = sessionId;
    this.n.state.suggestions = suggestionsOn();
  }

  private suggestFor = 0;

  // After a turn, when suggestions are on: the person's likely next message, unless they've already typed one.
  protected suggestLater() {
    if (!this.state.suggestions || this.state.busy) return;
    const n = ++this.suggestFor;
    suggestNext(this.n.items).then((text) => {
      if (n !== this.suggestFor || !text || this.state.busy || !this.state.suggestions) return;
      this.n.setState({ suggestion: text });
      this.schedule();
    }).catch(() => {});
  }

  protected suggested(text: string | null) {
    ++this.suggestFor;
    if (this.state.suggestion !== text) { this.n.setState({ suggestion: text }); this.schedule(); }
  }

  setSuggestions(on: boolean) {
    this.n.setState({ suggestions: on });
    if (!on) this.suggested(null);
    this.schedule();
  }

  clearSuggestion() {
    this.suggested(null);
  }

  get state(): State {
    return this.n.state;
  }

  get isLoaded() {
    return this.loaded;
  }

  abstract load(): Promise<void>;
  abstract prompt(text: string, images: Image[], id?: string, priority?: Priority, human?: boolean): void;
  abstract interrupt(): Promise<void>;
  abstract set(s: { mode?: string; model?: string; effort?: string; worktree?: boolean; ultracode?: boolean; fast?: boolean }): Promise<void>;
  abstract close(): void;

  protected no(what: string) {
    return new Error(`${what} isn't available for ${this.agentName} chats`);
  }

  async sendNow(_id: string) {}
  async unqueue(_id: string) {}
  async stopTask(_id: string) { return false; }
  async taskView(id: string, _type: string): Promise<Record<string, unknown>> {
    return { task: this.state.tasks.find((t) => t.id === id) ?? null, kind: "none" };
  }
  async stopTool(_id: string) {}
  async branch(_id: string, _sameTitle: boolean): Promise<string | null> { throw this.no("Rewinding and forking"); }
  async restoreFiles(_id: string, _dryRun = false): Promise<any> { return { canRewind: false }; }
  async remote(_enabled: boolean) { throw this.no("Remote Control"); }
  async servers(): Promise<McpServer[]> { return []; }
  async tools(_server: string): Promise<McpTool[]> { return []; }
  async mcpAction(_server: string, _action: string) { throw this.no("Managing MCP servers"); }
  async signIn(_server: string): Promise<string | null> { throw this.no("MCP sign-in"); }
  async signInCallback(_server: string, _url: string) {}
  askSide(_text: string) { throw this.no("Side questions"); }

  closeSide() {
    if (!this.side) return;
    this.side.close();
    this.side = null;
    this.broadcast({ type: "side_closed" });
  }

  // Panes get the newest items and page in older ones as they scroll, and images only when shown:
  // Herdr's websocket drops messages over about 8 MB, and Read screenshots make long chats bigger than that.
  snapshot() {
    const { items, older } = this.page(this.n.items.length);
    return { type: "snapshot", items, older, state: this.state, cwd: this.cwd, handoff: this.handoff, side: this.side?.snapshot() ?? null };
  }

  page(end: number) {
    const items: Item[] = [];
    let size = 0, i = end;
    while (i > 0 && items.length < PAGE_ITEMS) {
      const item = wire(this.n.items[i - 1]!);
      size += JSON.stringify(item).length;
      if (size > PAGE_BYTES && items.length) break;
      items.unshift(item);
      i--;
    }
    return { items, older: i };
  }

  // Find's second sweep: every message and reply holding q, oldest first, with how often it occurs.
  search(q: string) {
    const needle = q.toLowerCase(), hits: { id: string; n: number }[] = [];
    if (needle) for (const item of this.n.items) {
      if (item.kind !== "user" && item.kind !== "text") continue;
      const hay = item.text.toLowerCase();
      let n = 0;
      for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
      if (n) hits.push({ id: item.id, n });
    }
    return { type: "search", q, hits };
  }

  // A find jump: a page that ends a little after the message, with counts of what's unloaded on each side.
  around(id: string) {
    const at = this.n.items.findIndex((i) => i.id === id), len = this.n.items.length;
    if (at < 0) return { type: "around", id, items: [], older: 0, newer: 0 };
    let end = Math.min(len, at + 1 + AROUND_AFTER), page = this.page(end);
    if (!page.items.some((i) => i.id === id)) page = this.page(end = at + 1);
    return { type: "around", id, items: page.items, older: page.older, newer: len - end };
  }

  // The page below a find jump, as the person scrolls back down.
  newer(after: string) {
    const at = this.n.items.findIndex((i) => i.id === after), len = this.n.items.length;
    if (at < 0) return { type: "newer", after, items: [], newer: 0 };
    const items: Item[] = [];
    let size = 0, i = at + 1;
    while (i < len && items.length < PAGE_ITEMS) {
      const item = wire(this.n.items[i]!);
      size += JSON.stringify(item).length;
      if (size > PAGE_BYTES && items.length) break;
      items.push(item);
      i++;
    }
    return { type: "newer", after, items, newer: len - i };
  }

  older(before: string) {
    const end = this.n.items.findIndex((i) => i.id === before);
    return { type: "older", before, ...(end < 0 ? { items: [], older: false } : this.page(end)) };
  }

  async image(id: string, i: number) {
    const img = (this.n.get(id) as { images?: Image[] } | undefined)?.images?.[i];
    return { type: "image", item: id, i, mime: img?.type ?? null, data: img?.data || null };
  }

  // Image data is the bulk of a long chat; the transcript keeps it, so only the newest stay in memory.
  protected dropImages(ids: Iterable<string>) {
    for (const id of ids) {
      const images = (this.n.get(id) as { images?: Image[] } | undefined)?.images;
      if (!images?.some((img) => img.data)) continue;
      this.holding = this.holding.filter((x) => x !== id);
      this.holding.push(id);
    }
    while (this.holding.length > KEEP_IMAGES) {
      const images = (this.n.get(this.holding.shift()!) as { images?: Image[] } | undefined)?.images;
      for (const img of images ?? []) img.data = "";
    }
  }

  sendSnapshot(c: Client) {
    this.syncRelated();
    c.send(this.snapshot());
  }

  /** Messages handed to the agent that no turn has taken yet. */
  protected get queued() {
    return 0;
  }

  get activity(): "blocked" | "working" | "idle" {
    return this.pending.size ? "blocked" : this.state.busy || this.queued ? "working" : "idle";
  }

  // What keeps the agent's process running past the idle timer.
  held() {
    return this.state.busy || this.pending.size > 0 || this.queued > 0 || this.wantRemote || this.state.tasks.length > 0 || this.viewers.size > 0;
  }

  view(c: Client, on: boolean) {
    this.lastUsed = Date.now();
    if (on === this.viewers.has(c)) return;
    if (on) this.viewers.add(c);
    else this.viewers.delete(c);
    this.viewed(on);
  }

  /** A pane started or stopped looking; on: one more is looking now. */
  protected viewed(_on: boolean) {}

  attach(c: Client) {
    this.clients.add(c);
    this.sendSnapshot(c);
  }

  detach(c: Client) {
    this.clients.delete(c);
    if (!this.clients.size) this.closeSide();
    if (this.viewers.delete(c)) this.viewed(false);
  }

  protected broadcast(o: unknown) {
    for (const c of this.clients) c.send(o);
  }

  relate(path: string, machine: string | null, remove: boolean) {
    const rest = this.state.related.filter((r) => r.path !== path || r.machine !== machine);
    this.n.setState({ related: remove ? rest : [{ path, machine }, ...rest] });
    if (this.state.session) relatedStore.set(this.state.session, this.state.related);
    this.schedule();
  }

  // Picks up the conversation's docs once its session id is known; ones attached before it was keep.
  private syncRelated() {
    const sid = this.state.session;
    if (!sid || this.relatedFor === sid) return;
    this.relatedFor = sid;
    const kept = relatedStore.get(sid);
    if (kept) this.n.setState({ related: kept });
    else if (this.state.related.length) relatedStore.set(sid, this.state.related);
  }

  protected schedule() {
    this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
  }

  flush() {
    this.timer = null;
    this.syncRelated();
    const ids = [...this.n.dirty];
    this.n.dirty.clear();
    const changed = ids.map((id) => this.n.get(id));
    if (changed.some((i) => i && (edited(i) || ranShell(i) || ghPr(i)))) this.n.setState(this.changes());
    if (!this.state.first && changed.some((i) => i?.kind === "user")) this.n.setState({ first: firstOf(this.n.items) });
    for (const id of ids) {
      const item = this.n.get(id);
      if (!item) continue;
      const at = this.n.items.indexOf(item);
      // A pane adds a row it hasn't loaded only after the one above it, so old history changing doesn't land at the bottom.
      this.broadcast({ type: "upsert", item: wire(item), after: at > 0 ? this.n.items[at - 1]!.id : null });
    }
    this.dropImages(ids);
    if (this.n.stateDirty) {
      this.n.stateDirty = false;
      this.broadcast({ type: "state", state: this.state });
    }
  }

  protected changed() {
    this.n.stateDirty = true;
    this.schedule();
  }

  // Outputs, repos and PRs come from the rows; a history loaded in one go needs them worked out once.
  protected recount() {
    this.n.setState({ ...this.changes(), first: firstOf(this.n.items) });
  }

  // Documents the agent keeps outside the chat's rows, such as Antigravity's plans.
  protected extraOutputs(): Output[] {
    return [];
  }

  private changes() {
    const c = changesOf(this.n.items, this.linked, this.cwd);
    const extra = this.extraOutputs().filter((o) => !c.outputs.some((x) => x.path === o.path));
    return { ...c, outputs: [...extra, ...c.outputs] };
  }

  protected moved(cwd: string) {
    if (cwd === this.cwd) return;
    this.cwd = cwd;
    this.n.setState({ worktree: false });
    this.broadcast({ type: "cwd", cwd });
  }

  measure(procs: Proc[]) {
    const memory = this.pid ? memoryOf(this.pid, procs, this.launched, this.agentName) : null;
    if (JSON.stringify(memory) === JSON.stringify(this.state.memory)) return;
    this.n.setState({ memory });
    this.schedule();
  }

  showDetached(detached: Detached[]) {
    if (JSON.stringify(detached) === JSON.stringify(this.state.detached)) return;
    this.n.setState({ detached });
    this.schedule();
  }

  // Lets messages wait for open cards go once none are left.
  protected release() {}

  protected withdraw(id: string) {
    const p = this.pending.get(id);
    const item = this.n.get(id);
    if (!p || (item?.kind !== "permission" && item?.kind !== "question")) return;
    this.pending.delete(id);
    item.state = "withdrawn";
    this.n.touch(item);
    const row = p.tool ? this.n.get(p.tool) : undefined;
    if (row?.kind === "tool" && row.status === "waiting") { row.status = "running"; this.n.touch(row); }
    p.resolve({ behavior: "deny", message: "Withdrawn" });
    this.release();
    this.schedule();
  }

  // An MCP server asking for input mid-call: a form, or a link to open in the browser.
  protected elicitCard(req: ElicitRequest, requestId: string, signal?: AbortSignal): Promise<Elicited> {
    return new Promise((resolve) => {
      const id = `elicit:${requestId}`;
      const url = req.mode === "url";
      this.elicits.set(id, resolve);
      this.n.upsert({
        id, kind: "elicitation", server: req.serverName, label: req.displayName || label(req.serverName), title: req.title ?? null, message: req.message,
        mode: url ? "url" : "form", url: req.url, elicitationId: req.elicitationId, fields: url ? [] : fieldsOf(req.requestedSchema as any), state: "pending",
      });
      this.flush();
      signal?.addEventListener("abort", () => this.settle(id, "withdrawn", { action: "cancel" }), { once: true });
    });
  }

  private settle(id: string, state: ItemOf<"elicitation">["state"], result: Elicited) {
    const item = this.n.get(id);
    const resolve = this.elicits.get(id);
    if (item?.kind !== "elicitation" || item.state !== "pending") return;
    this.elicits.delete(id);
    item.state = resolve ? state : "withdrawn";
    resolve?.(result);
    this.n.touch(item);
    this.schedule();
  }

  answer(a: Answer) {
    const p = this.pending.get(a.item);
    const item = this.n.get(a.item);
    if (item?.kind === "elicitation") {
      const action = a.action ?? "cancel";
      if (action !== "accept") return this.settle(item.id, action === "decline" ? "declined" : "cancelled", { action });
      return this.settle(item.id, item.mode === "url" ? "opened" : "accepted", item.mode === "url" ? { action } : { action, content: contentOf(item.fields, a.content ?? {}) });
    }
    // Nothing waits on a question from an ended turn: skipping clears it, and answers go to the agent as a message.
    if (!p && (item?.kind === "question" || item?.kind === "permission") && item.state === "pending") {
      if (item.kind === "question" && a.answers) {
        Object.assign(item, { state: "answered", answers: a.answers });
        this.prompt(["My answers to your earlier questions:", ...Object.entries(a.answers).map(([q, v]) => `"${q}" = "${v}"`)].join("\n"), [], undefined, undefined, true);
      } else item.state = "withdrawn";
      this.n.touch(item);
      this.schedule();
      return;
    }
    if (!p || !item) return;
    this.pending.delete(a.item);
    if (item.kind === "question") {
      if (a.answers) {
        Object.assign(item, { state: "answered", answers: a.answers });
        p.resolve({ behavior: "allow", updatedInput: { ...p.input, answers: a.answers } });
      } else {
        item.state = "skipped";
        p.resolve(this.unanswered ? unanswered(p.input, "skipped") : { behavior: "deny", message: a.message || "The user skipped the question." });
      }
    } else if (item.kind === "permission") {
      const allow = a.decision !== "deny";
      item.state = allow ? "allowed" : "denied";
      const row = p.tool ? this.n.get(p.tool) : undefined;
      if (row?.kind === "tool") { row.status = allow ? "running" : "error"; this.n.touch(row); }
      p.resolve(allow
        ? { behavior: "allow", updatedInput: p.input, updatedPermissions: a.decision === "session" ? p.suggestions?.map((s) => ({ ...s, destination: "session" as const })) : undefined }
        : { behavior: "deny", message: a.message || "The user denied this." });
    }
    this.n.touch(item);
    this.release();
    this.schedule();
  }

  // A message typed while Claude asks is the answer, so the card goes and Claude reads the message instead.
  protected repliedInChat() {
    if (!this.unanswered) return;
    for (const [id, p] of this.pending) {
      const item = this.n.get(id);
      if (item?.kind !== "question") continue;
      this.pending.delete(id);
      item.state = "withdrawn";
      this.n.touch(item);
      p.resolve(unanswered(p.input, "replied_in_chat"));
    }
    this.schedule();
  }

  protected denyAll(message: string) {
    for (const [id, p] of this.pending) {
      const item = this.n.get(id);
      if (item?.kind === "permission") item.state = "denied";
      if (item?.kind === "question") item.state = "skipped";
      if (item) this.n.touch(item);
      p.resolve({ behavior: "deny", message, interrupt: true });
    }
    this.pending.clear();
    for (const id of [...this.elicits.keys()]) this.settle(id, "cancelled", { action: "cancel" });
    this.release();
  }
}
