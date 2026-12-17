import { describe as group, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Normalizer } from "../src/normalizer";
import { CodexFeed, diffDetail, unwrap } from "../src/codex/feed";

const rows = (file: string) => readFileSync(`${import.meta.dir}/fixtures/${file}`, "utf8").trim().split("\n").map((l) => JSON.parse(l));

function play(file: string) {
  const all = rows(file);
  const cwd = all.find((r) => r.msg.method === "thread/start")?.msg.params.cwd ?? "/";
  const n = new Normalizer(cwd);
  const feed = new CodexFeed(n);
  for (const r of all) if (r.dir === "in" && r.msg.method && r.msg.id == null) feed.notify(r.msg.method, r.msg.params ?? {});
  return { n, feed };
}

const shape = (n: Normalizer) => n.items.map((i) => (i.kind === "tool" ? `${i.name}:${i.status}` : i.kind));

group("codex tools", () => {
  const { n, feed } = play("codex-tools.jsonl");
  const tools = n.items.flatMap((i) => (i.kind === "tool" ? [i] : []));

  test("commands, edits and the reply in order, ending the turn", () => {
    expect(shape(n)).toEqual(["user", "Bash:ok", "Edit:ok", "Bash:ok", "Bash:error", "text", "turn_end"]);
  });

  test("rows show the command, not zsh's wrapper", () => {
    expect(tools[2]!.detail).toBe("python3 -c 'import mul; print(mul.mul(6, 7))'");
    expect(tools[2]!.result).toBe("42");
  });

  test("an edit carries its changed lines and path, so outputs count it", () => {
    expect(tools[1]!.path).toBe("/tmp/cx-rec.UFbz/mul.py");
    expect(tools[1]!.detail).toBe('+    """Multiply two values and return the result."""');
  });

  test("context use comes from the last request against the window", () => {
    expect(n.state.context.max).toBe(258400);
    expect(n.state.context.used).toBeGreaterThan(0);
    expect(n.state.usage?.categories.map((c) => c.id)).toContain("cached");
  });

  test("the turn's diff is kept", () => {
    expect([...feed.diffs.values()][0]).toContain("+++ b/mul.py");
  });
});

test("a steered message shows as a second user row in the same turn", () => {
  const { n } = play("codex-steer.jsonl");
  expect(shape(n)).toEqual(["user", "user", "Bash:ok", "text", "turn_end"]);
});

test("Codex's async question becomes a question card, not text", () => {
  const { n } = play("codex-question.jsonl");
  const q = n.items.find((i) => i.kind === "question");
  expect(q?.kind === "question" && q.questions[0]!.options.map((o) => o.label)).toEqual(["Red", "Green", "Blue"]);
  expect(n.items.filter((i) => i.kind === "text").map((i) => i.kind === "text" && i.text)).toEqual(["Blue"]);
});

test("a read thread replays into the same rows as the live turn", () => {
  const read = rows("codex-read.jsonl").find((r) => r.msg.result?.thread)!.msg.result.thread;
  const n = new Normalizer(read.cwd);
  new CodexFeed(n).replay(read.turns);
  expect(shape(n)).toEqual(["user", "Bash:ok", "Edit:ok", "Bash:ok", "Bash:error", "text", "turn_end"]);
});

test("plans become todos", () => {
  const n = new Normalizer("/");
  new CodexFeed(n).notify("turn/plan/updated", { plan: [{ step: "Read", status: "completed" }, { step: "Fix", status: "inProgress" }] });
  expect(n.state.todos).toEqual([{ content: "Read", status: "completed" }, { content: "Fix", status: "in_progress" }]);
});

test("unwrap undoes zsh -lc quoting", () => {
  expect(unwrap(`/bin/zsh -lc 'echo '"'"'hi'"'"''`)).toBe("echo 'hi'");
  expect(unwrap(`/bin/zsh -lc "cat > a <<'EOF'\\nx \\"y\\"\\nEOF"`)).toBe(`cat > a <<'EOF'\\nx "y"\\nEOF`);
  expect(unwrap("ls")).toBe("ls");
});

test("an added file's diff without hunks is all additions", () => {
  expect(diffDetail("a\nb\n", true)).toBe("+a\n+b");
});
