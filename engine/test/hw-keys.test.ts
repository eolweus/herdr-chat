import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createPublicKey, diffieHellman, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { dir } from "./keys-env";

const was = process.env.HERDR_MACHINE;
process.env.HERDR_MACHINE = "a";
const k = await import("../src/keys");
const hub = await import("../src/hub");

const spki = (key: KeyObject) => (key.export({ type: "spki", format: "der" }) as Buffer).toString("base64");

// A software P-256 key standing in for a Secure Enclave or TPM.
function standIn(made = false) {
  const s = generateKeyPairSync("ec", { namedCurve: "prime256v1" }), x = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const h = {
    kind: "test", signs: 0,
    available: () => true,
    exists: () => made,
    create: async () => { made = true; },
    pub: () => ({ sign: spki(s.publicKey), box: spki(x.publicKey) }),
    sign: async (msg: Buffer) => { h.signs++; return sign("sha256", msg, s.privateKey); },
    ecdh: async (peer: Buffer) => diffieHellman({ privateKey: x.privateKey, publicKey: createPublicKey({ key: peer, format: "der", type: "spki" }) }),
  };
  return h;
}

const ed = generateKeyPairSync("ed25519"), xd = generateKeyPairSync("x25519");
const c = { machine: "c", sign: spki(ed.publicKey), box: spki(xd.publicKey) };
const a = standIn(), b = standIn(true);

async function as<T>(machine: string, h: import("../src/keys").Hardware, f: () => Promise<T>) {
  process.env.HERDR_MACHINE = machine;
  k.useHardware(h);
  try { return await f(); } finally { process.env.HERDR_MACHINE = "a"; k.useHardware(a); }
}

afterAll(() => {
  k.useHardware(undefined);
  if (was === undefined) delete process.env.HERDR_MACHINE;
  else process.env.HERDR_MACHINE = was;
});

test("without hardware there's nothing to move to", async () => {
  k.useHardware({ ...standIn(), available: () => false });
  await expect(k.moveToHardware()).rejects.toThrow(/no Secure Enclave or TPM/);
});

test("a machine moves to its hardware key without breaking, in a list mixing both kinds", async () => {
  k.useHardware(a);
  const file = k.publicKeys();
  expect(file.kind).toBe("file");
  await Bun.sleep(2);
  k.setMembers(await k.signMembers([{ machine: "a", sign: file.sign, box: file.box }, { machine: "b", ...b.pub() }, c]));

  // Made but not yet in the list: published by /api/keys, while the file key goes on signing and decrypting.
  expect(await k.moveToHardware()).toEqual({ kind: "test", ...a.pub() });
  expect(k.publicKeys()).toEqual({ kind: "test", ...a.pub() });
  const before = await hub.seal("a", "ping", { n: 1 });
  expect(k.verifyFrom("a", { x: 1 }, await k.signAs({ x: 1 }))).toBe(true);
  expect(a.signs).toBe(0);
  expect(await hub.open(before)).toEqual({ n: 1 });

  // To a hardware machine: an ephemeral P-256 key, opened there with its own key.
  const toB = await hub.seal("b", "ping", { secret: "for b" });
  expect(Buffer.from(toB.eph, "base64").length).toBe(91);
  expect(await as("b", b, () => hub.open(toB))).toEqual({ secret: "for b" });
  const fromB = await as("b", b, () => hub.seal("a", "ping", { from: "b" }));
  expect(await hub.open(fromB)).toEqual({ from: "b" });

  // The list that names the hardware key retires the file key.
  await Bun.sleep(2);
  k.setMembers(await k.signMembers([{ machine: "a", ...a.pub() }, { machine: "b", ...b.pub() }, c]));
  expect(existsSync(`${dir}/machine-key.json`)).toBe(false);
  const sig = await k.signAs({ x: 2 });
  expect(a.signs).toBe(1);
  expect(k.verifyFrom("a", { x: 2 }, sig)).toBe(true);
  const after = await hub.seal("a", "ping", { n: 2 });
  expect(await hub.open(after)).toEqual({ n: 2 });
  const toC = await hub.seal("c", "ping", {});
  expect(Buffer.from(toC.eph, "base64").length).toBe(44);
  expect(k.verifyFrom("a", { x: 3 }, await as("b", b, () => k.signAs({ x: 3 })))).toBe(false);
});
