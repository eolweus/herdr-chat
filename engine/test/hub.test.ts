import { expect, test } from "bun:test";
import "./keys-env";

process.env.HERDR_MACHINE = "a";
const k = await import("../src/keys");
const hub = await import("../src/hub");
await Bun.sleep(2);
k.setMembers(await k.signMembers([{ machine: "a", ...k.publicKeys() }]));

test("an envelope opens once, for its recipient, and only untouched", () => {
  const e = hub.seal("a", "ping", { secret: "s3cret" });
  expect(e.ct).not.toContain("s3cret");
  expect(hub.open(structuredClone(e))).toEqual({ secret: "s3cret" });
  expect(() => hub.open(e)).toThrow(/replayed/);
  const t = hub.seal("a", "ping", { x: 1 });
  const flipped = Buffer.from(t.ct, "base64");
  flipped[0] = flipped[0]! ^ 1;
  expect(() => hub.open({ ...t, ct: flipped.toString("base64") })).toThrow(/signature/);
  expect(() => hub.open({ ...hub.seal("a", "ping", {}), to: "b" })).toThrow(/not for this machine/);
  expect(() => hub.open({ ...hub.seal("a", "ping", {}), from: "b" })).toThrow(/signature/);
  expect(() => hub.seal("b", "ping", {})).toThrow(/member list/);
});

test("old envelopes are refused", () => {
  const e = hub.seal("a", "ping", {});
  const old = { ...e, ts: e.ts - 10 * 60_000 };
  expect(() => hub.open(old)).toThrow(/signature/);
});
