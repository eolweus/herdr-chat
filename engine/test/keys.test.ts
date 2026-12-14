import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { dir } from "./keys-env";
const k = await import("../src/keys");

test("a machine's keys are made once, kept private, and sign what it sends", async () => {
  const pub = k.publicKeys();
  expect(k.publicKeys()).toEqual(pub);
  expect(statSync(`${dir}/machine-key.json`).mode & 0o777).toBe(0o600);
  k.setMembers(await k.signMembers([{ machine: "mac", ...pub }]));
  const sig = k.signAs({ hello: 1, b: [2] });
  expect(k.verifyFrom("mac", { b: [2], hello: 1 }, sig)).toBe(true);
  expect(k.verifyFrom("mac", { hello: 2, b: [2] }, sig)).toBe(false);
  expect(k.verifyFrom("munin", { hello: 1, b: [2] }, sig)).toBe(false);
});

test("member lists must be signed by the pinned app key, untampered and newer", async () => {
  await Bun.sleep(2);
  const pub = k.publicKeys();
  const list = await k.signMembers([{ machine: "mac", ...pub }, { machine: "munin", ...pub }]);
  expect(k.setMembers(list).ok).toBe(true);
  expect(() => k.setMembers(list)).toThrow(/older/);
  await Bun.sleep(2);
  const next = await k.signMembers([{ machine: "mac", ...pub }]);
  expect(() => k.setMembers({ ...next, members: [...next.members, { machine: "evil", ...pub }] })).toThrow(/verify/);
  const { generateKeyPairSync } = await import("node:crypto");
  const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
  expect(() => k.setMembers({ ...next, app: other })).toThrow(/different app key/);
  expect(k.setMembers(next).ok).toBe(true);
  expect(k.currentMembers()!.members.map((m) => m.machine)).toEqual(["mac"]);
});
