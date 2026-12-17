import { describe as group, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Normalizer } from "../src/normalizer";
import { AcpFeed } from "../src/acp-feed";
import { prsOf } from "../src/changes";

function play(file: string) {
  const rows = readFileSync(`${import.meta.dir}/fixtures/${file}`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const cwd = rows.find((r) => r.msg.method === "session/new")?.msg.params.cwd ?? "/";
  const n = new Normalizer(cwd);
  const feed = new AcpFeed(n, "t");
  let loading: number | null = null;
  for (const r of rows) {
    if (r.dir === "out" && r.msg.method === "session/load") loading = r.msg.id;
    if (r.dir === "in" && loading !== null && r.msg.id === loading) { loading = null; feed.settle(); }
    if (r.msg.method === "session/update") feed.feed(r.msg.params.update, loading !== null);
    if (r.dir === "in" && r.msg.result?.stopReason) feed.end(1000, r.msg.result.stopReason);
  }
  return n;
}

group("agy tools", () => {
  const n = play("acp-agy-tools.jsonl");
  const tools = n.items.flatMap((i) => (i.kind === "tool" ? [i] : []));

  test("map to the Claude tools the pane draws", () => {
    expect(tools.map((t) => [t.name, t.status, t.verb, t.meta])).toEqual([
      ["Bash", "ok", "Ran", "List files and search for return"],
      ["Bash", "ok", "Ran", "Check all files and matches"],
      ["Read", "ok", "Read", "src/calc.py"],
      ["Write", "ok", "Wrote", "src/mul.py"],
      ["Edit", "ok", "Edited", "src/calc.py"],
      ["Bash", "ok", "Ran", expect.any(String)],
      ["Bash", "ok", "Ran", expect.any(String)],
      ["TodoWrite", "ok", "Updated todos", "0/3 done"],
    ]);
  });

  test("agy's step list becomes the chat's todos", () => {
    expect(n.state.todos.length).toBe(3);
    expect(n.state.todos.every((t) => t.content && t.status)).toBe(true);
  });

  test("shell output loses agy's header", () => {
    expect(tools[5]!.result).toBe("42");
  });

  test("edits carry a diff and an absolute path", () => {
    expect(tools[4]!.detail).toContain('+    """Return the sum of a and b."""');
    expect(tools[3]!.path).toEndWith("/src/mul.py");
  });

  test("text, thinking and turn ends come through", () => {
    const kinds = new Set(n.items.map((i) => i.kind));
    expect(kinds).toContain("text");
    expect(kinds).toContain("thinking");
    expect(n.items.filter((i) => i.kind === "turn_end")).toHaveLength(4);
    expect(n.items.some((i) => i.kind === "text" && i.streaming)).toBe(false);
  });

  test("state picks up models, mode, context and title", () => {
    expect(n.state.models.map((m) => m.value)).toContain("gemini-4-hydrogen");
    expect(n.state.models[0]!.efforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(n.state.mode).toBe("acceptEdits");
    expect(n.state.context.max).toBe(1048576);
    expect(n.state.context.used).toBeGreaterThan(0);
    expect(n.state.title).toBeTruthy();
  });
});

group("probe session", () => {
  const n = play("acp-agy.jsonl");

  test("a denied command ends as an error, a cancelled turn says so", () => {
    const rm = n.items.find((i) => i.kind === "tool" && i.detail?.startsWith("rm "));
    expect(rm?.kind === "tool" && rm.status).toBe("error");
    expect(n.items.some((i) => i.kind === "notice" && i.text === "Interrupted")).toBe(true);
  });

  test("replayed user messages become user rows", () => {
    const users = n.items.filter((i) => i.kind === "user");
    expect(users.map((u) => u.kind === "user" && u.text)).toContain("Read hello.txt in the current folder and tell me the secret word. Be brief.");
  });
});

test("agy's question is a card in place of the text it writes out, answered with the next message", () => {
  const n = play("acp-agy-question.jsonl");
  expect(n.items.some((i) => i.kind === "tool")).toBe(false);
  expect(n.items.some((i) => i.kind === "text" && i.text.includes("Which colour"))).toBe(false);
  const q = n.items.find((i) => i.kind === "question");
  expect(q).toMatchObject({ state: "pending", questions: [{ question: "Which of these two colours do you prefer?", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] }] });
});

test("a message sent mid-turn carries the turn on: the command finishes and the reply follows both", () => {
  const n = play("acp-agy-steer.jsonl");
  const tools = n.items.filter((i) => i.kind === "tool");
  expect(tools.map((t) => t.kind === "tool" && [t.name, t.status])).toEqual([["Bash", "ok"]]);
  const said = n.items.filter((i) => i.kind === "text").map((i) => i.kind === "text" && i.text).join("");
  expect(said).toContain("first-done");
  expect(said).toContain("BANANA");
});

test("a PR agy makes with gh is found like Claude's", () => {
  const n = new Normalizer("/repo");
  const feed = new AcpFeed(n, "t");
  const call = { toolCallId: "c1", name: "run_command", kind: "execute", args: { CommandLine: "gh pr create -R acme/app --fill" } };
  feed.feed({ sessionUpdate: "tool_call", ...call, status: "in_progress" });
  feed.feed({ sessionUpdate: "tool_call_update", ...call, status: "completed", rawOutput: { output: "Command output:\nhttps://github.com/acme/app/pull/42\r\n", exit_code: 0 } });
  expect(prsOf(n.items)).toEqual(["https://github.com/acme/app/pull/42"]);
});

test("an ACP plan becomes the chat's todos", () => {
  const n = new Normalizer("/");
  new AcpFeed(n, "t").feed({ sessionUpdate: "plan", entries: [
    { content: "Read the code", status: "completed", priority: "high" },
    { content: "Fix it", status: "in_progress", priority: "medium" },
  ] });
  expect(n.state.todos).toEqual([{ content: "Read the code", status: "completed" }, { content: "Fix it", status: "in_progress" }]);
});
