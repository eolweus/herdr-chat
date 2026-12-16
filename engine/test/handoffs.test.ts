import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import "./keys-env";

const tmp = mkdtempSync(`${tmpdir()}/hc-handoffs-`);
process.env.HERDR_CHAT_PANES = `${tmp}/panes.json`;
process.env.HERDR_CHAT_MESSAGES ??= `${tmp}/handoffs.db`;
process.env.HERDR_CHAT_MESSAGE_FILES ??= `${tmp}/files`;
const { panes, sessions } = await import("../src/panes");
const h = await import("../src/handoffs");
const messages = await import("../src/messages");
const was = process.env.HERDR_MACHINE;

beforeAll(() => { process.env.HERDR_MACHINE = "mac"; });
afterAll(() => { if (was === undefined) delete process.env.HERDR_MACHINE; else process.env.HERDR_MACHINE = was; });

const handoff = (id: string) => ({ id, title: "t", from: "mac", kind: "once" as const, result: null, report: null });
const fake = (activity: string) => ({ activity, closed: false, clients: new Set(), state: { title: null }, close() { this.closed = true; } }) as any;

test("a handoff marked done mid-turn is closing until the turn ends, then closed", () => {
  panes["handoff:a"] = { session: null, cwd: "/tmp", handoff: handoff("a") };
  const s = fake("working");
  sessions.set("handoff:a", s);
  expect(h.lifecycle(panes["handoff:a"]!)).toBe("open");
  expect(h.close("handoff:a", true)).toBe("closing");
  expect(h.list(new Set())[0]).toMatchObject({ key: "handoff:a", state: "closing" });
  s.activity = "idle";
  expect(h.close("handoff:a", true)).toBe("closed");
  expect(s.closed).toBe(true);
  expect(sessions.has("handoff:a")).toBe(false);
  expect(panes["handoff:a"]!.closing).toBeUndefined();
  expect(h.list(new Set())[0]!.state).toBe("closed");
  panes["handoff:a"]!.closed = new Date(Date.now() - 11 * 60_000).toISOString();
  expect(h.list(new Set())).toEqual([]);
  expect(h.list(new Set(["handoff:a"]))[0]!.state).toBe("closed");
});

test("writing in a closed handoff's chat opens it again", () => {
  panes["handoff:b"] = { session: null, cwd: "/tmp", handoff: handoff("b"), closed: new Date().toISOString() };
  h.reopen("handoff:b");
  expect(h.lifecycle(panes["handoff:b"]!)).toBe("open");
  expect(panes["handoff:b"]!.reopened).toBeString();
});

test("a close sent or received shows as closing until the handoff is reopened", async () => {
  const sent = await messages.post({ to: "mac", body: "do it" });
  panes["handoff:c"] = { session: null, cwd: "/tmp", handoff: { ...handoff(sent.id) } };
  expect(h.lifecycle(panes["handoff:c"]!)).toBe("open");
  const r = await h.askClose(sent.id);
  expect(r.to).toBe("mac");
  expect(h.lifecycle(panes["handoff:c"]!)).toBe("closing");
  panes["handoff:c"]!.reopened = new Date(Date.now() + 1000).toISOString();
  expect(h.lifecycle(panes["handoff:c"]!)).toBe("open");
  const close = messages.list({ all: true }).find((e) => e.close === sent.id)!;
  delete panes["handoff:c"]!.reopened;
  messages.setState(close.id, { status: "done" });
  expect(h.lifecycle(panes["handoff:c"]!)).toBe("open");
  await expect(h.askClose("nope")).rejects.toThrow(/isn't a handoff/);
});
