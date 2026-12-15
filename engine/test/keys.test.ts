import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { dir } from "./keys-env";
const k = await import("../src/keys");

test("a machine's keys are made once, kept private, and sign what it sends", async () => {
  const pub = k.publicKeys();
  expect(k.publicKeys()).toEqual(pub);
  expect(statSync(`${dir}/machine-key.json`).mode & 0o777).toBe(0o600);
  k.setMembers(await k.signMembers([{ machine: "mac", ...pub }]));
  const sig = await k.signAs({ hello: 1, b: [2] });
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

test("a list can mix file keys with P-256 hardware keys, but not within one machine", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const spki = (k: import("node:crypto").KeyObject) => k.export({ type: "spki", format: "der" }).toString("base64");
  const s = generateKeyPairSync("ec", { namedCurve: "prime256v1" }), x = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const hw = { sign: spki(s.publicKey), box: spki(x.publicKey) };
  const pub = k.publicKeys();
  expect(k.kindOf(pub)).toBe("ed25519");
  expect(k.kindOf(hw)).toBe("p256");
  await expect(k.signMembers([{ machine: "mac", ...pub }, { machine: "odd", sign: hw.sign, box: pub.box }])).rejects.toThrow(/both P-256/);
  await Bun.sleep(2);
  k.setMembers(await k.signMembers([{ machine: "mac", ...pub }, { machine: "munin", ...hw }]));
  const data = { hello: "munin" };
  const sig = sign("sha256", Buffer.from(k.canonical(data)), s.privateKey).toString("base64");
  expect(k.verifyFrom("munin", data, sig)).toBe(true);
  expect(k.verifyFrom("munin", { hello: "other" }, sig)).toBe(false);
  expect(k.verifyFrom("mac", data, sig)).toBe(false);
  expect(k.verifyFrom("munin", data, await k.signAs(data))).toBe(false);
});
