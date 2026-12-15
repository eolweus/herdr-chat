import { describe as group, expect, test } from "bun:test";
import "./keys-env";

const { Normalizer } = await import("../src/normalizer");
const { AcpFeed, asClaudeTool, commandOf, modelsOf } = await import("../src/acp-feed");
const { CodexSession, CODEX_KIND } = await import("../src/acp-session");
const { CAPS } = await import("../src/caps");
const { agentList } = await import("../src/agents");

// What codex-acp 0.16 sent replaying a real session (trimmed).
const CODEX_OPTIONS = [
  { id: "mode", name: "Approval Preset", category: "mode", type: "select", currentValue: "read-only", options: [{ value: "read-only", name: "Read Only" }, { value: "auto", name: "Default" }, { value: "full-access", name: "Full Access" }] },
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-5.3-codex", options: [{ value: "gpt-5.5", name: "GPT-5.5" }, { value: "gpt-5.3-codex", name: "gpt-5.3-codex" }] },
  { id: "reasoning_effort", name: "Reasoning Effort", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
];

group("codex-acp's updates", () => {
  test("argv becomes the command it runs", () => {
    expect(commandOf({ command: ["bash", "-lc", "cat .ai/AI.md"] })).toBe("cat .ai/AI.md");
    expect(commandOf({ command: ["git", "commit", "-m", "it's done"] })).toBe(`git commit -m 'it'"'"'s done'`);
    expect(commandOf({})).toBeUndefined();
  });

  test("a read keeps its file in the chat, but a permission prompt shows the command", () => {
    const read = { toolCallId: "c1", title: "Read AI.md", kind: "read", locations: [{ path: "/p/.ai/AI.md" }], rawInput: { command: ["bash", "-lc", "cat .ai/AI.md"], workdir: "/p" } };
    expect(asClaudeTool(read)).toEqual({ name: "Read", input: { file_path: "/p/.ai/AI.md" } });
    expect(asClaudeTool(read, true)).toMatchObject({ name: "Bash", input: { command: "cat .ai/AI.md" } });
    expect(asClaudeTool({ kind: "search", title: "List /p", locations: [{ path: "/p" }], rawInput: { command: ["bash", "-lc", "ls -a /p"] } }).name).toBe("Bash");
  });

  test("output sent as a JSON string, with its exit code", () => {
    const n = new Normalizer("/p");
    const feed = new AcpFeed(n, "t", () => [], "codex", CODEX_KIND.modes);
    const call = { toolCallId: "c2", title: "npm test", kind: "execute", rawInput: { command: ["bash", "-lc", "npm test"] } };
    feed.feed({ sessionUpdate: "tool_call", ...call, status: "in_progress" });
    feed.feed({ sessionUpdate: "tool_call_update", toolCallId: "c2", status: "completed", rawOutput: JSON.stringify({ output: "1 failing\n", metadata: { exit_code: 1, duration_seconds: 0.4 } }) });
    expect(n.get("c2")).toMatchObject({ kind: "tool", name: "Bash", status: "error", result: "1 failing" });
  });

  test("models are tagged codex and reasoning effort is its thinking level", () => {
    const n = new Normalizer("/p");
    new AcpFeed(n, "t", () => [], "codex", CODEX_KIND.modes).config(CODEX_OPTIONS);
    expect(n.state.models.map((m) => [m.value, m.backend, m.efforts.join()])).toEqual([["gpt-5.5", "codex", "low,medium,high"], ["gpt-5.3-codex", "codex", "low,medium,high"]]);
    expect(n.state.effort).toBe("medium");
    expect(modelsOf(CODEX_OPTIONS).effortId).toBe("reasoning_effort");
  });

  test("approval presets show as the nearest Claude Code modes", () => {
    const n = new Normalizer("/p");
    new AcpFeed(n, "t", () => [], "codex", CODEX_KIND.modes).feed({ sessionUpdate: "current_mode_update", currentModeId: "full-access" });
    expect(n.state.mode).toBe("bypassPermissions");
  });
});

group("capabilities", () => {
  test("only Claude has auto mode's per-action checks", () => {
    expect([CAPS.claude!.autoChecks, CAPS.agy!.autoChecks, CAPS.codex!.autoChecks]).toEqual([true, false, false]);
    expect(agentList().map((a) => a.backend)).toEqual(["claude", "agy", "codex"]);
  });

  test("a Codex chat carries its backend's capabilities and refuses what it lacks", async () => {
    const s = new CodexSession("k", "/tmp", null, () => {});
    expect(s.backend).toBe("codex");
    expect(s.state).toMatchObject({ backend: "codex", caps: { rewind: false, side: false, remote: false } });
    expect(() => s.askSide("hi")).toThrow(/isn't available for Codex chats/);
    await expect(s.remote(true)).rejects.toThrow(/Remote Control isn't available/);
  });

  test("a handoff asking for auto mode gets Codex's workspace preset", async () => {
    const s = new CodexSession("k", "/tmp", null, () => {});
    await s.set({ mode: "auto" });
    expect(s.state.mode).toBe("acceptEdits");
  });
});
