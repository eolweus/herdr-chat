import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import "./keys-env";

const tmp = mkdtempSync(`${tmpdir()}/hc-handoffs-`);
process.env.HERDR_CHAT_PANES = `${tmp}/panes.json`;
process.env.HERDR_CHAT_BOARD ??= `${tmp}/board.db`;
process.env.HERDR_CHAT_BOARD_FILES ??= `${tmp}/files`;
const { panes, sessions } = await import("../src/panes");
const h = await import("../src/handoffs");
const board = await import("../src/board");
const was = process.env.HERDR_MACHINE;

beforeAll(() => { process.env.HERDR_MACHINE = "mac"; });
afterAll(() => { if (was === undefined) delete process.env.HERDR_MACHINE; else process.env.HERDR_MACHINE = was; });

const handoff = (id: string) => ({ id, title: "t", from: "mac", kind: "once" as const, result: null, report: null });
const fake = (activity: string) => ({ activity, closed: false, clients: new Set(), state: { title: null }, close() { this.closed = true; } }) as any;

test("a handoff marked done mid-turn is closing until the turn ends, then closed", () => {
  panes["board:a"] = { session: null, cwd: "/tmp", handoff: handoff("a") };
  const s = fake("working");
  sessions.set("board:a", s);
  expect(h.lifecycle(panes["board:a"]!)).toBe("open");
  expect(h.close("board:a", true)).toBe("closing");
  expect(h.list(new Set())[0]).toMatchObject({ key: "board:a", state: "closing" });
  s.activity = "idle";
  expect(h.close("board:a", true)).toBe("closed");
  expect(s.closed).toBe(true);
  expect(sessions.has("board:a")).toBe(false);
  expect(panes["board:a"]!.closing).toBeUndefined();
  expect(h.list(new Set())).toEqual([]);
  expect(h.list(new Set(["board:a"]))[0]!.state).toBe("closed");
});

test("a tab opening a closed handoff opens it again", () => {
  panes["board:b"] = { session: null, cwd: "/tmp", handoff: handoff("b"), closed: new Date().toISOString() };
  h.reopen("board:b");
  expect(h.lifecycle(panes["board:b"]!)).toBe("open");
  expect(panes["board:b"]!.reopened).toBeString();
});

test("a close sent or received shows as closing until the handoff is reopened", async () => {
  const sent = await board.post({ to: "mac", body: "do it" });
  panes["board:c"] = { session: null, cwd: "/tmp", handoff: { ...handoff(sent.id) } };
  expect(h.lifecycle(panes["board:c"]!)).toBe("open");
  const r = await h.askClose(sent.id);
  expect(r.to).toBe("mac");
  expect(h.lifecycle(panes["board:c"]!)).toBe("closing");
  panes["board:c"]!.reopened = new Date(Date.now() + 1000).toISOString();
  expect(h.lifecycle(panes["board:c"]!)).toBe("open");
  await expect(h.askClose("nope")).rejects.toThrow(/isn't a handoff/);
});
