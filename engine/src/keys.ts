import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { dirname } from "node:path";

const DIR = process.env.HERDR_CHAT_CONFIG ?? `${process.env.HOME}/.config/herdr-chat`;
const MACHINE_KEY = `${DIR}/machine-key.json`;
const APP_PUB = `${DIR}/app-key.pub`;
const MEMBERS = `${DIR}/members.json`;
const APP_SERVICE = process.env.HERDR_CHAT_APP_KEY_SERVICE ?? "herdr-chat-app-key";
// With this file, the app key is an SSH key held by an agent, such as Secretive's in the Secure Enclave.
const APP_SSH_PUB = `${DIR}/app-key.ssh.pub`;
const APP_AGENT = process.env.HERDR_CHAT_APP_AGENT ?? `${process.env.HOME}/Library/Containers/com.maxgoedjen.Secretive.SecretAgent/Data/socket.ssh`;
const NAMESPACE = "herdr-chat-members";

export type ReadKind = "chat" | "term" | "doc";
export type Policy = { kinds: ReadKind[]; folders: string[] };
// `reads` names who may read this machine; without it, every member may read all of it but the never-served list.
export type Member = { machine: string; sign: string; box: string; reads?: Record<string, Policy> };
// `hub` is set by the app; null is no hub, and a list without the key leaves each machine's own hub.json in charge.
export type HubChoice = { machine: string; url: string } | null;
export type MemberList = { v: 1; alg?: "sshsig"; seq: number; issued: string; app: string; members: Member[]; screen?: string; hub?: HubChoice; sig: string };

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
const me = () => process.env.HERDR_MACHINE ?? "mac";

function fileKeys(create = true): Stored | null {
  if (mine) return mine;
  if (existsSync(MACHINE_KEY)) return (mine = JSON.parse(readFileSync(MACHINE_KEY, "utf8")));
  if (!create) return null;
  const s = generateKeyPairSync("ed25519"), x = generateKeyPairSync("x25519");
  mine = { sign: { pub: pubOf(s.publicKey), priv: privOf(s.privateKey) }, box: { pub: pubOf(x.publicKey), priv: privOf(x.privateKey) } };
  writeSecret(MACHINE_KEY, JSON.stringify(mine));
  return mine;
}

// A P-256 signing and agreement key pair that never leaves the Secure Enclave or TPM; a helper process uses it.
export type Hardware = {
  kind: string;
  available(): boolean;
  exists(): boolean;
  create(): Promise<void>;
  pub(): { sign: string; box: string };
  sign(msg: Buffer): Promise<Buffer>;
  ecdh(peer: Buffer): Promise<Buffer>;
};

function helperHardware(): Hardware {
  const mac = process.platform === "darwin";
  const bin = process.env.HERDR_CHAT_KEY_HELPER ?? (mac ? `${process.env.HOME}/.local/bin/herdr-se` : `${import.meta.dir}/../../helpers/herdr-tpm`);
  const key = `${DIR}/machine-key.${mac ? "se" : "tpm"}`;
  let pub: { sign: string; box: string } | null = null;
  const run = async (args: string[], stdin?: Buffer) => {
    const p = Bun.spawn([bin, key, ...args], { stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => p.kill(), 20_000);
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    clearTimeout(timer);
    if (code !== 0) throw new Error(err.trim() || `${bin} ${args[0]} failed (${code})`);
    return out.trim();
  };
  const tpm = () => { try { accessSync("/dev/tpmrm0", constants.R_OK | constants.W_OK); return Boolean(Bun.which("tpm2_sign")); } catch { return false; } };
  return {
    kind: mac ? "secure-enclave" : "tpm",
    available: () => existsSync(bin) && (mac || tpm()),
    exists: () => existsSync(key),
    create: async () => { pub = JSON.parse(await run(["create"])); },
    pub: () => {
      if (pub) return pub;
      const r = Bun.spawnSync([bin, key, "pub"], { stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString().trim() || `${bin} pub failed`);
      return (pub = JSON.parse(r.stdout.toString()));
    },
    sign: async (msg) => Buffer.from(await run(["sign"], msg), "base64"),
    ecdh: async (peer) => Buffer.from(await run(["ecdh", b64(peer)]), "base64"),
  };
}

let hw: Hardware | null = null;
const hardware = () => (hw ??= helperHardware());
// Tests stand a software key in for the hardware; undefined goes back to the real helper.
export const useHardware = (h: Hardware | undefined) => void (hw = h ?? null);

// Until the member list names the hardware key, the file key goes on signing, so a machine can move without breaking.
function signsWithHardware() {
  if (!hardware().exists()) return false;
  return !fileKeys(false) || member(me())?.sign === hardware().pub().sign;
}

export function publicKeys(): { kind: string; sign: string; box: string } {
  if (hardware().exists()) return { kind: hardware().kind, ...hardware().pub() };
  const f = fileKeys()!;
  return { kind: "file", sign: f.sign.pub, box: f.box.pub };
}

let moving: Promise<void> | null = null;

// Makes the hardware key; `herdr-members sync` then publishes it, and the file key is deleted once the list holds it.
export async function moveToHardware() {
  const h = hardware();
  if (!h.exists()) {
    if (!h.available()) throw new Error("no Secure Enclave or TPM this engine can use here (or its helper isn't installed; run scripts/install.sh)");
    mkdirSync(DIR, { recursive: true });
    await (moving ??= h.create().finally(() => { moving = null; }));
  }
  return publicKeys();
}

function retireFileKey() {
  const m = member(me());
  if (!m || !hardware().exists() || !existsSync(MACHINE_KEY)) return;
  const p = hardware().pub();
  if (m.sign !== p.sign || m.box !== p.box) return;
  rmSync(MACHINE_KEY, { force: true });
  mine = null;
  console.log(`keys: the member list now names this machine's ${hardware().kind} key; deleted the file key`);
}

// Files hold Ed25519 and X25519; Secure Enclaves and TPMs only do P-256, for both.
export type KeyKind = "ed25519" | "p256";
const isP256 = (k: KeyObject) => k.asymmetricKeyType === "ec" && k.asymmetricKeyDetails?.namedCurve === "prime256v1";

export function kindOf(m: { sign: string; box: string }): KeyKind {
  const s = loadPub(m.sign), x = loadPub(m.box);
  if (s.asymmetricKeyType === "ed25519" && x.asymmetricKeyType === "x25519") return "ed25519";
  if (isP256(s) && isP256(x)) return "p256";
  throw new Error("machine keys are Ed25519 with X25519, or both P-256");
}

export const verifyWith = (pub: KeyObject, data: Buffer, sig: Buffer) => verify(isP256(pub) ? "sha256" : null, data, pub, sig);

export async function signAs(data: unknown) {
  const msg = Buffer.from(canonical(data));
  if (signsWithHardware()) return b64(await hardware().sign(msg));
  return b64(sign(null, msg, loadPriv(fileKeys()!.sign.priv)));
}

// The shared secret with an envelope's ephemeral key, from this machine's box key of the same kind.
export async function boxSecret(eph: KeyObject): Promise<Buffer> {
  const f = eph.asymmetricKeyType === "x25519" ? fileKeys(false) : null;
  if (f) return diffieHellman({ privateKey: loadPriv(f.box.priv), publicKey: eph });
  if (!isP256(eph) || !hardware().exists()) throw new Error("this machine has no key for that envelope");
  const z = await hardware().ecdh(eph.export({ type: "spki", format: "der" }) as Buffer);
  return z.length < 32 ? Buffer.concat([Buffer.alloc(32 - z.length), z]) : z;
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

const body = (l: Omit<MemberList, "sig"> | MemberList) => ({ v: l.v, alg: l.alg, seq: l.seq, issued: l.issued, app: l.app, members: l.members, screen: l.screen, hub: l.hub });

function sshKeygen(args: string[], input: string) {
  const r = Bun.spawnSync(["ssh-keygen", ...args], { stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe", timeout: 10_000 });
  return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString().trim() };
}

// Waits on the agent, which may ask for Touch ID first, so it mustn't block the engine.
async function sshSign(data: string) {
  const p = Bun.spawn(["ssh-keygen", "-Y", "sign", "-f", APP_SSH_PUB, "-n", NAMESPACE], { stdin: Buffer.from(data), stdout: "pipe", stderr: "pipe", env: { ...process.env, SSH_AUTH_SOCK: APP_AGENT } });
  const timer = setTimeout(() => p.kill(), 120_000);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  if (code !== 0 || !out.includes("BEGIN SSH SIGNATURE")) throw new Error(`the SSH agent didn't sign: ${err.trim() || "no signature (Touch ID declined or timed out?)"}`);
  return out.trim();
}

function sshVerify(app: string, data: string, sig: string) {
  const dir = mkdtempSync(`${tmpdir()}/hc-verify-`);
  try {
    writeFileSync(`${dir}/allowed`, `herdr-chat-app namespaces="${NAMESPACE}" ${app}\n`);
    writeFileSync(`${dir}/sig`, sig + "\n");
    return sshKeygen(["-Y", "verify", "-f", `${dir}/allowed`, "-I", "herdr-chat-app", "-n", NAMESPACE, "-s", `${dir}/sig`], data).ok;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const HUB_URL = /^wss?:\/\/[\w.:\[\]-]{1,200}\/hub$/;

export async function signMembers(members: Member[], screen?: string, hub?: HubChoice): Promise<MemberList> {
  if (screen !== undefined && !/^[\w.:-]{1,80}$/.test(screen)) throw new Error(`bad screening model ${screen}`);
  if (hub && (!members.some((m) => m.machine === hub.machine) || !HUB_URL.test(hub.url))) throw new Error("the hub must be a member, at an address like ws://host:7777/hub");
  for (const m of members) {
    if (!/^[\w.-]{1,64}$/.test(m.machine)) throw new Error(`bad machine name ${m.machine}`);
    kindOf(m);
    for (const [reader, p] of Object.entries(m.reads ?? {})) {
      if (!Array.isArray(p?.kinds) || !p.kinds.every((k) => ["chat", "term", "doc"].includes(k))) throw new Error(`bad read kinds for ${reader} on ${m.machine}`);
      if (!Array.isArray(p.folders) || !p.folders.every((f) => typeof f === "string" && (f === "~" || f.startsWith("~/") || f.startsWith("/")))) throw new Error(`bad read folders for ${reader} on ${m.machine}`);
    }
  }
  const sorted = [...members].sort((a, b) => a.machine.localeCompare(b.machine));
  const head = { v: 1 as const, seq: Date.now(), issued: new Date().toISOString(), ...(screen ? { screen } : {}), ...(hub !== undefined ? { hub } : {}) };
  if (existsSync(APP_SSH_PUB)) {
    const list = { ...head, alg: "sshsig" as const, app: readFileSync(APP_SSH_PUB, "utf8").trim().split(/\s+/).slice(0, 2).join(" "), members: sorted };
    return { ...list, sig: await sshSign(canonical(body(list))) };
  }
  const key = appKey();
  const list = { ...head, app: pubOf(createPublicKey(key)), members: sorted };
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
  const data = canonical(body(list));
  let good = false;
  try { good = list.alg === "sshsig" ? sshVerify(list.app, data, list.sig) : !list.alg && verify(null, Buffer.from(data), loadPub(list.app), Buffer.from(list.sig, "base64")); } catch {}
  if (!good) throw new Error("member list signature doesn't verify");
  const now = currentMembers();
  if (now && list.seq <= now.seq) throw new Error("member list is older than the one already here");
  if (!pinned) writeSecret(APP_PUB, list.app + "\n");
  writeSecret(MEMBERS, JSON.stringify(list, null, 2));
  retireFileKey();
  return { ok: true, pinned: !pinned };
}

export const appPinned = () => existsSync(APP_PUB);

export function member(machine: string) {
  return currentMembers()?.members.find((m) => m.machine === machine) ?? null;
}

export function verifyFrom(machine: string, data: unknown, sig: string) {
  const m = member(machine);
  try { return Boolean(m && verifyWith(loadPub(m.sign), Buffer.from(canonical(data)), Buffer.from(sig, "base64"))); } catch { return false; }
}
