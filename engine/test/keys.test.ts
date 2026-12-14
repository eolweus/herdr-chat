import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(`${tmpdir()}/hc-keys-`);
process.env.HERDR_CHAT_CONFIG = dir;
process.env.HERDR_CHAT_APP_KEY_SERVICE = `herdr-chat-app-key-test-${process.pid}`;
const k = await import("../src/keys");

afterAll(() => {
  if (process.platform === "darwin") Bun.spawnSync(["security", "delete-generic-password", "-s", process.env.HERDR_CHAT_APP_KEY_SERVICE!, "-a", "herdr-chat"]);
});

test("a machine's keys are made once, kept private, and sign what it sends", () => {
  const pub = k.publicKeys();
  expect(k.publicKeys()).toEqual(pub);
  expect(statSync(`${dir}/machine-key.json`).mode & 0o777).toBe(0o600);
  k.setMembers(k.signMembers([{ machine: "mac", ...pub }]));
  const sig = k.signAs({ hello: 1, b: [2] });
  expect(k.verifyFrom("mac", { b: [2], hello: 1 }, sig)).toBe(true);
  expect(k.verifyFrom("mac", { hello: 2, b: [2] }, sig)).toBe(false);
  expect(k.verifyFrom("munin", { hello: 1, b: [2] }, sig)).toBe(false);
});

test("member lists must be signed by the pinned app key, untampered and newer", async () => {
  const pub = k.publicKeys();
  const list = k.signMembers([{ machine: "mac", ...pub }, { machine: "munin", ...pub }]);
  expect(k.setMembers(list).ok).toBe(true);
  expect(() => k.setMembers(list)).toThrow(/older/);
  await Bun.sleep(2);
  const next = k.signMembers([{ machine: "mac", ...pub }]);
  expect(() => k.setMembers({ ...next, members: [...next.members, { machine: "evil", ...pub }] })).toThrow(/verify/);
  const { generateKeyPairSync } = await import("node:crypto");
  const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
  expect(() => k.setMembers({ ...next, app: other })).toThrow(/different app key/);
  expect(k.setMembers(next).ok).toBe(true);
  expect(k.currentMembers()!.members.map((m) => m.machine)).toEqual(["mac"]);
});
