import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { dirname } from "node:path";

const DIR = process.env.HERDR_CHAT_CONFIG ?? `${process.env.HOME}/.config/herdr-chat`;
const MACHINE_KEY = `${DIR}/machine-key.json`;
const APP_PUB = `${DIR}/app-key.pub`;
const MEMBERS = `${DIR}/members.json`;
const APP_SERVICE = process.env.HERDR_CHAT_APP_KEY_SERVICE ?? "herdr-chat-app-key";

export type Member = { machine: string; sign: string; box: string };
export type MemberList = { v: 1; seq: number; issued: string; app: string; members: Member[]; sig: string };

const b64 = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64");
const pubOf = (k: KeyObject) => b64(k.export({ type: "spki", format: "der" }) as Buffer);
const privOf = (k: KeyObject) => b64(k.export({ type: "pkcs8", format: "der" }) as Buffer);
export const loadPub = (s: string) => createPublicKey({ key: Buffer.from(s, "base64"), format: "der", type: "spki" });
export const loadPriv = (s: string) => createPrivateKey({ key: Buffer.from(s, "base64"), format: "der", type: "pkcs8" });

export function writeSecret(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().filter((k) => (v as any)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

type Stored = { sign: { pub: string; priv: string }; box: { pub: string; priv: string } };
let mine: Stored | null = null;

export function machineKeys(): Stored {
  if (mine) return mine;
  if (existsSync(MACHINE_KEY)) return (mine = JSON.parse(readFileSync(MACHINE_KEY, "utf8")));
  const s = generateKeyPairSync("ed25519"), x = generateKeyPairSync("x25519");
  mine = { sign: { pub: pubOf(s.publicKey), priv: privOf(s.privateKey) }, box: { pub: pubOf(x.publicKey), priv: privOf(x.privateKey) } };
  writeSecret(MACHINE_KEY, JSON.stringify(mine));
  return mine;
}

export const publicKeys = () => ({ sign: machineKeys().sign.pub, box: machineKeys().box.pub });

export function signAs(data: unknown) {
  return b64(sign(null, Buffer.from(canonical(data)), loadPriv(machineKeys().sign.priv)));
}

// Commands go on stdin so the key never shows in the process list.
function keychain(args: string[]) {
  const line = args.map((a) => `"${a.replace(/(["\\])/g, "\\$1")}"`).join(" ");
  const r = Bun.spawnSync(["security", "-i"], { stdin: Buffer.from(line + "\n"), stdout: "pipe", stderr: "pipe" });
  const out = r.stdout.toString().trim();
  return r.exitCode === 0 && !/error|could not be found/i.test(r.stderr.toString() + out) ? out : null;
}

// The Mac keeps the app key in the Keychain; elsewhere (an app on Linux, or tests) a 600 file.
function appKey(): KeyObject {
  const file = process.env.HERDR_CHAT_APP_KEY_FILE ?? `${DIR}/app-key`;
  if (process.platform === "darwin" && !process.env.HERDR_CHAT_APP_KEY_FILE) {
    let priv = keychain(["find-generic-password", "-s", APP_SERVICE, "-a", "herdr-chat", "-w"]);
    if (!priv) {
      priv = privOf(generateKeyPairSync("ed25519").privateKey);
      if (keychain(["add-generic-password", "-s", APP_SERVICE, "-a", "herdr-chat", "-w", priv]) === null) throw new Error("couldn't store the app key in the Keychain");
    }
    return loadPriv(priv);
  }
  if (!existsSync(file)) writeSecret(file, privOf(generateKeyPairSync("ed25519").privateKey));
  return loadPriv(readFileSync(file, "utf8").trim());
}

const body = (l: Omit<MemberList, "sig"> | MemberList) => ({ v: l.v, seq: l.seq, issued: l.issued, app: l.app, members: l.members });

export function signMembers(members: Member[]): MemberList {
  for (const m of members) {
    if (!/^[\w.-]{1,64}$/.test(m.machine)) throw new Error(`bad machine name ${m.machine}`);
    loadPub(m.sign);
    loadPub(m.box);
  }
  const key = appKey();
  const list = { v: 1 as const, seq: Date.now(), issued: new Date().toISOString(), app: pubOf(createPublicKey(key)), members: [...members].sort((a, b) => a.machine.localeCompare(b.machine)) };
  return { ...list, sig: b64(sign(null, Buffer.from(canonical(body(list))), key)) };
}

export function currentMembers(): MemberList | null {
  try { return JSON.parse(readFileSync(MEMBERS, "utf8")); } catch { return null; }
}

// The first list pins the app key; after that only lists from that key, and only newer ones, are taken.
export function setMembers(list: MemberList): { ok: true; pinned: boolean } {
  if (list?.v !== 1 || !Array.isArray(list.members) || typeof list.sig !== "string" || typeof list.app !== "string") throw new Error("not a member list");
  const pinned = existsSync(APP_PUB) ? readFileSync(APP_PUB, "utf8").trim() : null;
  if (pinned && pinned !== list.app) throw new Error("member list is signed by a different app key than the one pinned here");
  if (!verify(null, Buffer.from(canonical(body(list))), loadPub(list.app), Buffer.from(list.sig, "base64"))) throw new Error("member list signature doesn't verify");
  const now = currentMembers();
  if (now && list.seq <= now.seq) throw new Error("member list is older than the one already here");
  if (!pinned) writeSecret(APP_PUB, list.app + "\n");
  writeSecret(MEMBERS, JSON.stringify(list, null, 2));
  return { ok: true, pinned: !pinned };
}

export function member(machine: string) {
  return currentMembers()?.members.find((m) => m.machine === machine) ?? null;
}

export function verifyFrom(machine: string, data: unknown, sig: string) {
  const m = member(machine);
  return Boolean(m && verify(null, Buffer.from(canonical(data)), loadPub(m.sign), Buffer.from(sig, "base64")));
}
