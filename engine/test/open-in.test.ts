import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import "./keys-env";

const tmp = mkdtempSync(`${tmpdir()}/hc-open-in-`);
process.env.HERDR_CHAT_PANES ??= `${tmp}/panes.json`;
process.env.HERDR_CHAT_MESSAGES ??= `${tmp}/handoffs.db`;
const { handle, openIn } = await import("../src/socket");
const { sessions } = await import("../src/panes");

const chat = (key: string, session: string | null, clients: number, busy = false) =>
  sessions.set(key, { key, state: { session, busy }, clients: new Set(Array.from({ length: clients }, (_, i) => i)) } as any);
chat("oi-shown", "oi-a", 1);
chat("oi-hidden", "oi-b", 0);
chat("oi-busy", "oi-c", 0, true);
chat("oi-new", null, 1);
afterAll(() => { for (const k of ["oi-shown", "oi-hidden", "oi-busy", "oi-new"]) sessions.delete(k); });

test("finds another chat showing or running a conversation", () => {
  expect(openIn("oi-a", "oi-new")).toBe("oi-shown");
  expect(openIn("oi-a", "oi-shown")).toBeNull();
  expect(openIn("oi-b", "oi-new")).toBeNull();
  expect(openIn("oi-c", "oi-new")).toBe("oi-busy");
});

test("resuming a conversation that's open names its chat and leaves this one alone", async () => {
  const sent: any[] = [], s = sessions.get("oi-new")!;
  const ws = { data: { authed: true, session: s, client: {} }, send: (t: string) => sent.push(JSON.parse(t)) } as any;
  await handle(ws, { type: "resume", id: "oi-a" });
  expect(sent).toEqual([{ type: "error", message: "This conversation is already open in another chat", openIn: "oi-shown" }]);
  expect(ws.data.session).toBe(s);
});
