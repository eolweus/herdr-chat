import { describe as group, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Normalizer, cleanUserText } from "../src/normalizer";
import { Session } from "../src/session";
import { diff, describe } from "../src/tools";

const lines = readFileSync(`${import.meta.dir}/fixtures/basic.jsonl`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const sdk = lines.filter((m) => m.type !== "_ask");
const cwd = sdk.find((m) => m.subtype === "init").cwd;

function live() {
  const n = new Normalizer(cwd);
  for (const m of sdk) n.feed(m);
  return n;
}

const shape = (n: Normalizer) => n.items.map((i) => (i.kind === "tool" ? `tool:${i.name}:${i.status}` : i.kind));

group("live session", () => {
  const n = live();
  const tools = n.items.filter((i) => i.kind === "tool");

  test("every tool finishes with a past-tense verb and a short target", () => {
    expect(tools.map((t) => [t.name, t.status, t.verb, t.meta])).toEqual([
      ["Bash", "ok", "Ran", expect.any(String)],
      ["Read", "ok", "Read", "notes.txt"],
      ["Write", "ok", "Wrote", "hello.py"],
      ["Edit", "ok", "Edited", "hello.py"],
    ]);
  });

  test("edits carry a diff", () => {
    const edit = tools.find((t) => t.name === "Edit")!;
    expect(edit.detail).toMatch(/^[-+]/m);
    expect(edit.detail).toContain("+");
  });

  test("AskUserQuestion shows as an answered question card, not a tool row", () => {
    expect(tools.some((t) => t.name === "AskUserQuestion")).toBe(false);
    expect(n.items.find((i) => i.kind === "question")).toMatchObject({ state: "answered", answers: { "Should hello.py print red or blue?": "Blue" } });
  });

  test("streamed text is finished and not duplicated by the final message", () => {
    const texts = n.items.filter((i) => i.kind === "text");
    const blocks = sdk.filter((m) => m.type === "assistant").flatMap((m) => m.message.content).filter((b: any) => b.type === "text");
    expect(texts.length).toBe(blocks.length);
    for (const t of texts) expect(t.kind === "text" && t.streaming).toBe(false);
    const last = texts.at(-1)!;
    expect(last.kind === "text" && last.text).toContain("```python");
  });

  test("the turn ends and state settles", () => {
    expect(n.items.at(-1)?.kind).toBe("turn_end");
    expect(n.state.busy).toBe(false);
    expect(n.state.session).toBeTruthy();
    expect(n.state.context.max).toBeGreaterThan(0);
    expect(n.state.context.used).toBeGreaterThan(0);
  });
});

test("history without stream events looks the same as the live run", () => {
  const n = new Normalizer(cwd);
  for (const m of sdk) if (m.type !== "stream_event") n.feed({ ...m, isReplay: true });
  expect(shape(n)).toEqual(shape(live()));
});

test("subagent tools hang off their agent row", () => {
  const n = new Normalizer("/p");
  n.feed({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "tool_use", id: "a", name: "Agent", input: { description: "look around" } }] } });
  n.feed({ type: "assistant", parent_tool_use_id: "a", message: { id: "m2", content: [{ type: "tool_use", id: "b", name: "Read", input: { file_path: "/p/x.ts" } }] } });
  const agent = n.get("a");
  const child = n.get("b");
  expect(agent?.kind === "tool" && agent.children).toBe(1);
  expect(child?.kind === "tool" && [child.parent, child.meta]).toEqual(["a", "x.ts"]);
});

group("user text", () => {
  test("slash commands show as typed", () => {
    expect(cleanUserText("<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>42</command-args>")).toBe("/review 42");
  });
  test("reminders are dropped", () => {
    expect(cleanUserText("<system-reminder>x</system-reminder>\nhi")).toBe("hi");
    expect(cleanUserText("<system-reminder>x</system-reminder>")).toBeNull();
    expect(cleanUserText("<local-command-stdout>ok</local-command-stdout>")).toBeNull();
  });
});

group("tools", () => {
  test("diff keeps only the changed middle", () => {
    expect(diff("a\nb\nc", "a\nB\nc")).toBe("-b\n+B");
  });
  test("mcp tools name their server", () => {
    expect(describe("mcp__linear__get_issue", { id: "LIN-1" }, "/")).toMatchObject({ done: "get_issue", meta: "linear · LIN-1" });
  });
});

group("cards", () => {
  const session = () => new Session("k", "/p", null, () => {});

  test("allow for session turns suggestions into session rules", async () => {
    const s = session();
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], behavior: "allow", destination: "localSettings" }];
    const r = (s as any).ask("Bash", { command: "ls" }, "t1", suggestions);
    expect(s.n.get("perm:t1")).toMatchObject({ kind: "permission", meta: "ls", remember: true, state: "pending" });
    s.answer({ item: "perm:t1", decision: "session" });
    expect(await r).toMatchObject({ behavior: "allow", updatedPermissions: [{ destination: "session" }] });
    expect(s.n.get("perm:t1")).toMatchObject({ state: "allowed" });
  });

  test("deny passes the reason to Claude", async () => {
    const s = session();
    const r = (s as any).ask("Write", { file_path: "/p/a" }, "t2");
    s.answer({ item: "perm:t2", decision: "deny", message: "not there" });
    expect(await r).toEqual({ behavior: "deny", message: "not there" });
  });

  test("questions answer through updatedInput", async () => {
    const s = session();
    const input = { questions: [{ question: "Colour?", header: "c", multiSelect: false, options: [] }] };
    const r = (s as any).ask("AskUserQuestion", input, "t3");
    s.answer({ item: "q:t3", answers: { "Colour?": "Blue" } });
    expect(await r).toEqual({ behavior: "allow", updatedInput: { ...input, answers: { "Colour?": "Blue" } } });
  });

  test("interrupt clears waiting cards", async () => {
    const s = session();
    const r = (s as any).ask("Bash", { command: "rm -rf x" }, "t4");
    await s.interrupt();
    expect(await r).toMatchObject({ behavior: "deny", interrupt: true });
    expect(s.n.get("perm:t4")).toMatchObject({ state: "denied" });
  });
});

group("tool progress", () => {
  const running = () => {
    const n = new Normalizer(cwd);
    n.feed({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "sleep 600" } }] } });
    n.dirty.clear();
    return n;
  };
  const beat = (n: Normalizer, elapsed: number, description?: string) =>
    n.feed({ type: "tool_progress", tool_use_id: "b1", tool_name: "Bash", parent_tool_use_id: null, elapsed_time_seconds: elapsed, heartbeat: true, ...(description ? { description } : {}) });

  test("a heartbeat labels the running tool and dates its start", () => {
    const n = running();
    beat(n, 90, "Waiting for the build");
    const t = n.get("b1");
    expect(t).toMatchObject({ progress: { description: "Waiting for the build" } });
    expect(Date.now() - (t as any).progress.since).toBeGreaterThanOrEqual(90_000);
    expect(n.dirty.has("b1")).toBe(true);
  });

  test("steady heartbeats don't resend the row, and keep the last description", () => {
    const n = running();
    beat(n, 10, "Waiting");
    n.dirty.clear();
    beat(n, 11);
    expect(n.dirty.size).toBe(0);
    expect((n.get("b1") as any).progress.description).toBe("Waiting");
  });

  test("a finished tool drops its progress and ignores late heartbeats", () => {
    const n = running();
    beat(n, 10, "Waiting");
    n.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", content: "done" }] } });
    beat(n, 12, "Waiting");
    expect((n.get("b1") as any).progress).toBeUndefined();
  });
});

group("MCP elicitation", () => {
  const session = () => new Session("k", "/p", null, () => {});
  const schema = {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", title: "Name" },
      count: { type: "integer", minimum: 1 },
      size: { type: "string", oneOf: [{ const: "s", title: "Small" }, { const: "l", title: "Large" }] },
      tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
      ok: { type: "boolean", default: true },
    },
  };

  test("a form request becomes a card whose answer goes back as typed content", async () => {
    const s = session();
    const r = (s as any).elicit({ serverName: "plugin:x:atlas", message: "Pick a size", mode: "form", requestedSchema: schema }, "r1", new AbortController().signal);
    const card = s.n.get("elicit:r1") as any;
    expect(card).toMatchObject({ kind: "elicitation", label: "atlas", mode: "form", state: "pending" });
    expect(card.fields.map((f: any) => f.type)).toEqual(["string", "integer", "choice", "multi", "boolean"]);
    expect(card.fields[2].options).toEqual([{ value: "s", label: "Small" }, { value: "l", label: "Large" }]);
    s.answer({ item: "elicit:r1", action: "accept", content: { name: "x", count: "3", size: "l", tags: ["a"], ok: false } });
    expect(await r).toEqual({ action: "accept", content: { name: "x", count: 3, size: "l", tags: ["a"], ok: false } });
    expect(s.n.get("elicit:r1")).toMatchObject({ state: "accepted" });
  });

  test("a link request is accepted when opened, and done when its server says so", async () => {
    const s = session();
    const r = (s as any).elicit({ serverName: "svc", message: "Sign in", mode: "url", url: "https://x.test/auth", elicitationId: "e1" }, "r2", new AbortController().signal);
    s.answer({ item: "elicit:r2", action: "accept" });
    expect(await r).toEqual({ action: "accept" });
    expect(s.n.get("elicit:r2")).toMatchObject({ state: "opened" });
    s.n.feed({ type: "system", subtype: "elicitation_complete", mcp_server_name: "svc", elicitation_id: "e1" });
    expect(s.n.get("elicit:r2")).toMatchObject({ state: "completed" });
  });

  test("decline, abort and interrupt each settle it once", async () => {
    const s = session();
    const a = (s as any).elicit({ serverName: "svc", message: "?" }, "r3", new AbortController().signal);
    s.answer({ item: "elicit:r3", action: "decline" });
    expect(await a).toEqual({ action: "decline" });
    const ctl = new AbortController();
    const b = (s as any).elicit({ serverName: "svc", message: "?" }, "r4", ctl.signal);
    ctl.abort();
    expect(await b).toEqual({ action: "cancel" });
    expect(s.n.get("elicit:r4")).toMatchObject({ state: "withdrawn" });
    const c = (s as any).elicit({ serverName: "svc", message: "?" }, "r5", new AbortController().signal);
    await s.interrupt();
    expect(await c).toEqual({ action: "cancel" });
    expect(s.n.get("elicit:r5")).toMatchObject({ state: "cancelled" });
  });
});

group("background MCP tasks", () => {
  const started = () => {
    const n = new Normalizer(cwd);
    n.feed({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "u1", name: "mcp__atlas__export_dataset", input: {} }] } });
    n.feed({ type: "system", subtype: "task_started", task_id: "tk", tool_use_id: "u1", task_type: "mcp_task", description: "export" });
    n.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "Running in the background" }] } });
    return n;
  };

  test("the tool row carries the server's status line, then the files it returned", () => {
    const n = started();
    expect(n.get("u1")).toMatchObject({ status: "ok", task: { id: "tk", status: "running", line: null } });
    n.feed({ type: "system", subtype: "task_progress", task_id: "tk", description: "export", usage: {}, summary: "Exporting 40%" });
    expect(n.get("u1")).toMatchObject({ task: { line: "Exporting 40%" } });
    n.feed({ type: "system", subtype: "task_notification", task_id: "tk", tool_use_id: "u1", status: "completed", output_file: "", summary: "done", resource_links: [{ uri: "file:///tmp/out.csv", name: "out.csv", mimeType: "text/csv" }] });
    expect(n.get("u1")).toMatchObject({ task: { status: "completed", line: "Exporting 40%", files: [{ uri: "file:///tmp/out.csv", name: "out.csv" }] } });
  });

  test("a failure shows its reason, and other task types leave rows alone", () => {
    const n = started();
    n.feed({ type: "system", subtype: "task_notification", task_id: "tk", tool_use_id: "u1", status: "failed", output_file: "", summary: "Quota exceeded" });
    expect(n.get("u1")).toMatchObject({ task: { status: "failed", line: "Quota exceeded" } });
    n.feed({ type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "b2", name: "Bash", input: { command: "x" } }] } });
    n.feed({ type: "system", subtype: "task_started", task_id: "sh", tool_use_id: "b2", task_type: "local_bash", description: "x" });
    expect((n.get("b2") as any).task).toBeUndefined();
  });

  test("tasks still running when the CLI stops end as stopped", () => {
    const n = started();
    n.endTasks();
    expect(n.get("u1")).toMatchObject({ task: { status: "stopped" } });
  });
});

test("a skill body Claude Code injects is not shown as a user message", () => {
  const n = new Normalizer(cwd);
  const body = { type: "user", message: { role: "user", content: [{ type: "text", text: "# Update Config Skill\n\n## User Request\n\nAdd a rule" }] } };
  n.feed({ ...body, uuid: "a", isReplay: true, is_meta: true });
  n.feed({ ...body, uuid: "b", isMeta: true });
  expect(n.items.filter((i) => i.kind === "user")).toEqual([]);
});

test("replayed history ends each answered turn with an end row dated by its last reply", () => {
  const n = new Normalizer(cwd);
  const user = (uuid: string, text: string) => ({ type: "user", uuid, isReplay: true, message: { role: "user", content: text } });
  const reply = (id: string, timestamp: string) => ({ type: "assistant", isReplay: true, timestamp, message: { id, content: [{ type: "text", text: "ok" }] } });
  n.feed(user("u1", "first"));
  n.feed(reply("m1", "2026-12-01T10:00:00.000Z"));
  n.feed(reply("m2", "2026-12-01T10:05:00.000Z"));
  n.feed(user("u2", "second"));
  n.feed(user("u3", "third"));
  n.feed(reply("m3", "2026-12-02T09:00:00.000Z"));
  n.endTurn();
  expect(n.items.map((i) => i.kind)).toEqual(["user", "text", "text", "turn_end", "user", "user", "text", "turn_end"]);
  const ends = n.items.filter((i) => i.kind === "turn_end");
  expect(ends.map((e) => e.at)).toEqual([Date.parse("2026-12-01T10:05:00.000Z"), Date.parse("2026-12-02T09:00:00.000Z")]);
});

group("tool calls the CLI skips when Claude asks first", () => {
  const skip = "[Tool call skipped: the turn paused before this call ran. Nothing refused it and it had no effects; re-run it if still needed.]";
  const n = new Normalizer("/tmp");
  n.feed({ type: "user", uuid: "u1", message: { content: "go" } });
  n.feed({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "ask", name: "AskUserQuestion", input: { questions: [] } }] } });
  n.feed({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "echo hi" } }] } });
  n.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "ask", content: "answered" }] }, tool_use_result: { answers: { q: "Red" } } });
  n.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", content: skip, is_error: true }] } });
  n.feed({ type: "assistant", message: { id: "m2", content: [{ type: "tool_use", id: "b2", name: "Bash", input: { command: "ls" } }] } });
  n.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b2", content: skip, is_error: true }] } });

  test("show as skipped with why, not as failed", () => {
    expect(n.get("b1")).toMatchObject({ status: "skipped", verb: "Skipped", result: "Claude asked first" });
  });

  test("a skip with no question in its reply says only that the turn paused", () => {
    expect(n.get("b2")).toMatchObject({ status: "skipped", result: "The turn paused before it ran" });
  });
});

group("safeguard refusals", () => {
  test("a refusal with no fallback shows one error notice for the turn, with the CLI's category", () => {
    const n = new Normalizer("/tmp");
    n.feed({ type: "user", uuid: "u1", message: { content: "hi" } });
    n.feed({ type: "assistant", message: { id: "m1", stop_reason: "refusal", content: [] } });
    n.feed({ type: "system", subtype: "model_refusal_no_fallback", original_model: "claude-opus-5-5", api_refusal_category: "cyber", api_refusal_explanation: null });
    const notices = n.items.filter((i) => i.kind === "notice");
    expect(notices).toEqual([{ id: "refusal:u1", kind: "notice", level: "error", text: "Claude declined this message: Anthropic's safeguards flagged it as cyber" }]);
  });

  test("a refusal in replayed history still shows", () => {
    const n = new Normalizer("/tmp");
    n.feed({ type: "user", uuid: "u1", isReplay: true, message: { content: "hi" } });
    n.feed({ type: "assistant", isReplay: true, message: { id: "m1", stop_reason: "refusal", content: [{ type: "text", text: "API Error" }] } });
    expect(n.get("refusal:u1")).toMatchObject({ level: "error", text: expect.stringContaining("declined") });
  });

  test("a fallback says which model answered instead", () => {
    const n = new Normalizer("/tmp");
    n.feed({ type: "system", subtype: "model_refusal_fallback", scope: "session", original_model: "claude-opus-5-5", fallback_model: "claude-sonnet-5-5", api_refusal_category: null });
    expect(n.items.at(-1)).toMatchObject({ kind: "notice", level: "warning", text: expect.stringContaining("claude-sonnet-5-5 answered instead") });
  });
});

group("replies the stream cut off", () => {
  test("a streamed reply the SDK marks aborted keeps its text and is marked cut off", () => {
    const n = new Normalizer("/tmp");
    n.feed({ type: "user", uuid: "u1", message: { content: "hi" } });
    n.feed({ type: "stream_event", event: { type: "message_start", message: { id: "m1" } } });
    n.feed({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } });
    n.feed({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half a sen" } } });
    n.feed({ type: "assistant", aborted: true, message: { id: "m1", content: [{ type: "text", text: "Half a sen" }] } });
    expect(n.get("m1:0")).toMatchObject({ kind: "text", text: "Half a sen", streaming: false, aborted: true });
  });

  test("a finished reply isn't marked", () => {
    const n = new Normalizer("/tmp");
    n.feed({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Done." }] } });
    expect(n.items[0]).not.toHaveProperty("aborted");
  });
});

group("browser tools", () => {
  const pw = (a: string) => `mcp__plugin_playwright_playwright__browser_${a}`;

  test("Playwright and Claude in Chrome calls read as plain verbs", () => {
    expect(describe(pw("click"), { element: "Sign in button", ref: "e12" }, "/tmp")).toMatchObject({ running: "Clicking", done: "Clicked", meta: "Sign in button" });
    expect(describe(pw("navigate"), { url: "https://example.com" }, "/tmp")).toMatchObject({ running: "Opening", done: "Opened", meta: "https://example.com" });
    expect(describe(pw("take_screenshot"), {}, "/tmp")).toMatchObject({ running: "Taking a screenshot", meta: "" });
    expect(describe(pw("fill_form"), { fields: [{}, {}] }, "/tmp")).toMatchObject({ running: "Filling in a form", meta: "2 fields" });
    expect(describe("mcp__claude-in-chrome__form_input", { ref: "ref_1", value: "x" }, "/tmp")).toMatchObject({ running: "Filling in a field", meta: "" });
    expect(describe("mcp__claude-in-chrome__get_page_text", { tabId: 1 }, "/tmp")).toMatchObject({ running: "Reading the page", done: "Read the page" });
    expect(describe("mcp__claude-in-chrome__computer", { action: "key", text: "Enter" }, "/tmp")).toMatchObject({ running: "Pressing", meta: "Enter" });
    expect(describe("mcp__claude-in-chrome__computer", { action: "left_click", coordinate: [1, 2] }, "/tmp")).toMatchObject({ done: "Clicked", failed: "Failed to click" });
  });

  test("other MCP tools keep the generic label", () => {
    expect(describe("mcp__claude-in-chrome__computer", { action: "something_new" }, "/tmp")).toMatchObject({ running: "computer" });
    expect(describe("mcp__atlas__list_projects", {}, "/tmp")).toMatchObject({ running: "list_projects" });
  });

  test("a call that errors says what failed, and its label survives the result", () => {
    const n = new Normalizer("/tmp");
    n.feed({ type: "assistant", message: { id: "m1", content: [
      { type: "tool_use", id: "c1", name: "mcp__claude-in-chrome__computer", input: { action: "left_click" } },
      { type: "tool_use", id: "c2", name: pw("navigate"), input: { url: "https://example.com" } },
    ] } });
    expect(n.get("c1")).toMatchObject({ verb: "Clicking" });
    n.feed({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "c1", content: "no element", is_error: true },
      { type: "tool_result", tool_use_id: "c2", content: "ok" },
    ] } });
    expect(n.get("c1")).toMatchObject({ status: "error", verb: "Failed to click" });
    expect(n.get("c2")).toMatchObject({ status: "ok", verb: "Opened", meta: "https://example.com" });
  });
});

group("plugins that didn't load", () => {
  test("one warning lists each plugin with its message", () => {
    const n = new Normalizer("/tmp");
    const init = { type: "system", subtype: "init", session_id: "s", plugin_errors: [
      { plugin: "foo@market", type: "dependency-unsatisfied", message: "Needs bar" },
      { plugin: "inline[0]", type: "path-not-found", message: "", path: "/x" },
    ] };
    n.feed(init);
    n.feed(init);
    const notices = n.items.filter((i) => i.kind === "notice");
    expect(notices).toEqual([{ id: "plugin_errors", kind: "notice", level: "warning", text: "2 plugins didn't load\nfoo@market: Needs bar\ninline[0]: path-not-found" }]);
  });

  test("a clean load shows nothing", () => {
    const n = new Normalizer("/tmp");
    n.feed({ type: "system", subtype: "init", session_id: "s" });
    expect(n.items).toEqual([]);
  });
});

group("who stopped a turn", () => {
  const interrupted = { type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } };
  const notices = (n: Normalizer) => n.items.filter((i) => i.kind === "notice").map((i) => i.kind === "notice" && i.text);

  test("the Interrupt hook names who, whether it comes before or after the CLI's message", () => {
    const before = new Normalizer("/tmp");
    before.stopped("session");
    before.feed(interrupted);
    expect(notices(before)).toEqual(["Stopped by another session"]);
    const after = new Normalizer("/tmp");
    after.feed(interrupted);
    after.stopped("user");
    expect(notices(after)).toEqual(["Stopped by you"]);
    expect(after.dirty.has(after.items[0]!.id)).toBe(true);
  });

  test("without the hook it stays Interrupted, and a stale hook doesn't carry into the next turn", () => {
    const n = new Normalizer("/tmp");
    n.feed(interrupted);
    n.stopped("system");
    n.stopped("user");
    n.feed({ type: "user", uuid: "u2", message: { content: "again" } });
    n.feed(interrupted);
    expect(notices(n)).toEqual(["Stopped by the system", "Interrupted"]);
  });
});

test("TodoWrite sets the chat's todos, but a subagent's doesn't", () => {
  const n = new Normalizer("/");
  const todos = [{ content: "Plan", status: "completed", activeForm: "Planning" }, { content: "Build", status: "pending", activeForm: "Building" }];
  n.feed({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "TodoWrite", input: { todos } }] } });
  n.feed({ type: "assistant", parent_tool_use_id: "a1", message: { id: "m2", content: [{ type: "tool_use", id: "t2", name: "TodoWrite", input: { todos: [] } }] } });
  expect(n.state.todos).toEqual([{ content: "Plan", status: "completed" }, { content: "Build", status: "pending" }]);
});

group("usage-limit waits", () => {
  test("a retry waiting on the usage limit says which limit and when it resets, once per reset", () => {
    const n = new Normalizer(cwd);
    const at = Math.floor(Date.now() / 1000) + 3600;
    const retry = (attempt: number) => ({ type: "system", subtype: "api_retry", attempt, max_retries: 10, retry_delay_ms: 1000, error_status: 429, usage_limit: { rate_limit_type: "five_hour", resets_at: at } });
    n.feed(retry(1));
    n.feed(retry(2));
    const notices = n.items.filter((i) => i.kind === "notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ level: "warning", text: expect.stringMatching(/^Waiting for your 5-hour usage limit, resets \d\d:\d\d$/) });
  });

  test("a plain retry keeps the generic notice", () => {
    const n = new Normalizer(cwd);
    n.feed({ type: "system", subtype: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 1000, error_status: 529 });
    expect(n.items.at(-1)).toMatchObject({ kind: "notice", text: "API error, retrying (attempt 2)" });
  });
});

group("unanswered questions", () => {
  const questions = [{ question: "Which?", header: "Pick", options: [{ label: "A" }, { label: "B" }], multiSelect: false }];
  const session = (caps: boolean) => {
    const s = new Session("k", "/p", null, () => {});
    (s as any).unanswered = caps;
    return s;
  };

  test("Skip tells a new CLI the question went unanswered instead of denying the tool", async () => {
    const s = session(true);
    const r = (s as any).ask("AskUserQuestion", { questions }, "q1");
    s.answer({ item: "q:q1", answers: null });
    expect(await r).toEqual({ behavior: "allow", updatedInput: { questions, answers: { "Which?": "[No preference]" }, annotations: { "Which?": { unanswered: "skipped" } } } });
    expect(s.n.get("q:q1")).toMatchObject({ state: "skipped" });
  });

  test("Skip still denies on a CLI without the capability", async () => {
    const s = session(false);
    const r = (s as any).ask("AskUserQuestion", { questions }, "q1");
    s.answer({ item: "q:q1", answers: null });
    expect(await r).toMatchObject({ behavior: "deny" });
  });

  test("typing while a question waits answers it in chat", async () => {
    const s = session(true);
    const r = (s as any).ask("AskUserQuestion", { questions }, "q1");
    (s as any).repliedInChat();
    expect(await r).toMatchObject({ behavior: "allow", updatedInput: { annotations: { "Which?": { unanswered: "replied_in_chat" } } } });
    expect(s.n.get("q:q1")).toMatchObject({ state: "withdrawn" });
  });
});

group("prompt cache", () => {
  const start = (usage: Record<string, unknown>) => ({ type: "stream_event", event: { type: "message_start", message: { id: "m1", usage } } });

  test("a 1-hour cache write starts an hour-long cache, and a later read keeps that TTL", () => {
    const n = new Normalizer(cwd);
    n.feed(start({ input_tokens: 5, cache_creation_input_tokens: 900, cache_creation: { ephemeral_1h_input_tokens: 900, ephemeral_5m_input_tokens: 0 } }));
    expect(n.state.cache).toMatchObject({ ttl: 3600 });
    n.feed(start({ input_tokens: 5, cache_read_input_tokens: 900 }));
    expect(n.state.cache).toMatchObject({ ttl: 3600 });
  });

  test("a read with no known TTL shows nothing", () => {
    const n = new Normalizer(cwd);
    n.feed(start({ input_tokens: 5, cache_read_input_tokens: 900 }));
    expect(n.state.cache).toBeNull();
  });
});

group("thinking tokens", () => {
  test("the running count lands on the block being thought, and stays when it ends", () => {
    const n = new Normalizer(cwd);
    const ev = (event: Record<string, unknown>) => n.feed({ type: "stream_event", event });
    n.feed({ type: "system", subtype: "thinking_tokens", estimated_tokens: 10 });
    ev({ type: "message_start", message: { id: "m1" } });
    ev({ type: "content_block_start", index: 0, content_block: { type: "thinking" } });
    n.feed({ type: "system", subtype: "thinking_tokens", estimated_tokens: 300 });
    ev({ type: "content_block_stop", index: 0 });
    n.feed({ type: "system", subtype: "thinking_tokens", estimated_tokens: 999 });
    expect(n.items).toMatchObject([{ kind: "thinking", tokens: 300, streaming: false }]);
  });
});

group("Claude goals", () => {
  const set = { type: "assistant", message: { id: "s", model: "<synthetic>", content: [{ type: "text", text: "Goal set: tests [all] pass" }] } };
  const unmet = (why: string) => ({ type: "user", isSynthetic: true, goal_not_met: true, message: { content: [{ type: "text", text: `Stop hook feedback:\n[tests [all] pass]: ${why}` }] } });

  test("a goal counts its failed checks with the last reason, and stays until the turn completes or it's cleared", () => {
    const n = new Normalizer(cwd);
    n.feed(set);
    expect(n.state.goal).toMatchObject({ objective: "tests [all] pass", checks: 0 });
    n.feed(unmet("2 fail"));
    n.feed(unmet("1 fails"));
    expect(n.state.goal).toMatchObject({ objective: "tests [all] pass", checks: 2, reason: "1 fails" });
    n.feed({ type: "result", subtype: "success", terminal_reason: "aborted_streaming" });
    n.feed({ type: "result", subtype: "success", local_command: "goal", result: "Goal active: tests [all] pass (2 turns)" });
    expect(n.state.goal).not.toBeNull();
    n.feed({ type: "result", subtype: "success", local_command: "goal", result: "Goal cleared: tests [all] pass" });
    expect(n.state.goal).toBeNull();
    n.feed(set);
    n.feed({ type: "result", subtype: "success", terminal_reason: "completed" });
    expect(n.state.goal).toBeNull();
  });

  test("history doesn't bring an old goal back", () => {
    const n = new Normalizer(cwd);
    n.feed({ ...set, isReplay: true });
    n.feed({ ...unmet("2 fail"), isReplay: true });
    expect(n.state.goal).toBeNull();
  });
});

group("busy follows the CLI's own turns", () => {
  const state = (n: Normalizer, state: string) => n.feed({ type: "system", subtype: "session_state_changed", state });
  const result = { type: "result", subtype: "success" };

  test("a turn Claude starts itself is busy until its result", () => {
    const n = new Normalizer(cwd);
    state(n, "running");
    expect(n.state.busy).toBe(true);
    state(n, "requires_action");
    expect(n.state.busy).toBe(true);
    n.feed(result);
    expect(n.state.busy).toBe(false);
  });

  test("a turn that ends without a result ends on idle", () => {
    const n = new Normalizer(cwd);
    state(n, "running");
    state(n, "idle");
    expect(n.state.busy).toBe(false);
  });

  test("a late idle leaves a turn sent after the result alone", () => {
    const n = new Normalizer(cwd);
    state(n, "running");
    n.feed(result);
    n.setState({ busy: true });
    state(n, "idle");
    expect(n.state.busy).toBe(true);
  });
});

group("who prompted a permission", () => {
  const card = (setup: (s: any) => void) => {
    const s = new Session("k", "/p", null, () => {}) as any;
    s.q = {};
    s.n.setState({ busy: true });
    s.usage = s.mcp = s.title = async () => {};
    setup(s);
    s.ask("Bash", { command: "ls" }, "t1");
    const item = s.n.get("perm:t1");
    s.pending.clear();
    return item.unprompted;
  };

  test("nothing is said when the person wrote last", () => {
    expect(card((s) => { s.prompt("a", []); s.prompt("b", [], undefined, undefined, true); })).toBeUndefined();
  });

  test("a message from elsewhere is named", () => {
    expect(card((s) => { s.prompt("a", [], undefined, undefined, true); s.prompt("b", []); })).toBe("message");
  });

  test("a turn Claude starts after the last one ended is its own", () => {
    expect(card((s) => { s.asker = "you"; s.state.suggestions = false; s.q = null; s.receive({ type: "result", subtype: "success" }); })).toBe("self");
  });
});
