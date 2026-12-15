import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { currentMembers, type Policy, type ReadKind } from "./keys";
import { machineName } from "./machine";

const HOME = process.env.HOME!;
const AUDIT = () => process.env.HERDR_CHAT_AUDIT ?? `${HOME}/.local/state/herdr-chat/audit.jsonl`;
const KINDS: ReadKind[] = ["chat", "term", "doc"];
const PER_MINUTE = 60;
const MAX_BYTES = 4 * 1024 * 1024;
const me = machineName;

// Whatever a policy says, these are never served.
const NEVER = [
  /\/\.ssh(\/|$)/, /\/\.gnupg(\/|$)/, /\/\.aws(\/|$)/, /\/\.kube(\/|$)/, /\/\.docker\/config\.json$/,
  /\/\.config\/(herdr-chat|gh|agent-board|gcloud|op)(\/|$)/, /\/\.password-store(\/|$)/,
  /\/\.local\/share\/keyrings(\/|$)/, /\/Library\/Keychains(\/|$)/,
  /\/Library\/Containers\/com\.maxgoedjen\.Secretive/, /\/\.claude\.json$/, /\/\.claude\/\.credentials\.json$/,
  /\/\.env(\.[^/]*)?$/, /\/\.envrc$/, /\/\.netrc$/, /\/\.git-credentials$/, /\/\.npmrc$/, /\/\.pypirc$/,
  /\/id_(rsa|dsa|ecdsa|ed25519)[^/]*$/, /\.(pem|key|p12|pfx|keychain-db|tpm|kdbx)$/i,
  /\/credentials(\.json)?$/i, /\/secrets?(\.[^/]*)?$/i, /\/token$/,
  /\/\.local\/state\/herdr-chat(\/|$)/, /\/\.local\/share\/herdr-chat(\/|$)/, /\/\.local\/state\/agent-board(\/|$)/,
  /\/\.(bash|zsh|python|node_repl|psql|mysql|sqlite|irb)_?history$/, /\/\.zsh_sessions(\/|$)/, /\/\.histfile$/,
  /\/Library\/Application Support\/(Google|Chromium|BraveSoftware|Microsoft Edge|Arc|Firefox|com\.operasoftware)[^/]*(\/|$)/i,
  /\/Library\/(Cookies|Safari|Mail|Messages|Accounts)(\/|$)/, /\/\.mozilla(\/|$)/, /\/\.config\/(google-chrome|chromium|BraveSoftware)(\/|$)/,
  /\/\.codex\/auth\.json$/, /\/\.gemini(\/|$)/, /\/\.local\/share\/opencode\/auth\.json$/, /\/\.vault-token$/, /\.tfrc\.json$/,
  /\/\.terraform\.d\/credentials/, /\/\.cargo\/credentials(\.toml)?$/, /\/\.pgpass$/, /\/\.config\/rclone(\/|$)/, /\/\.azure(\/|$)/,
  /\/\.config\/(atlas|doctl|hub|netlify|vercel|fly|heroku)(\/|$)/, /\/\.atlas(\/|$)/,
];

// The Mac's engine is closed to readers unless its policy names them, even under a list without `reads`.
let closedByDefault = false;
export const setClosedByDefault = (v: boolean) => { closedByDefault = v; };

export const neverServed = (path: string) => NEVER.some((r) => r.test(path));

export function expand(path: string) {
  return path === "~" ? HOME : path.startsWith("~/") ? HOME + path.slice(1) : path;
}

function real(path: string) {
  try { return realpathSync(expand(path)); } catch { return null; }
}

// Without `reads` on this machine's entry every member may read it all; with it, only the readers it names.
export function policyFor(reader: string): Policy | null {
  const list = currentMembers();
  if (!list?.members.some((m) => m.machine === reader)) return null;
  const mine = list.members.find((m) => m.machine === me());
  if (!mine) return null;
  if (!mine.reads) return closedByDefault ? null : { kinds: KINDS, folders: ["~"] };
  return mine.reads[reader] ?? null;
}

export function inFolders(path: string, folders: string[]) {
  return folders.some((f) => {
    const root = real(f);
    return root !== null && (path === root || path.startsWith(root.endsWith("/") ? root : root + "/"));
  });
}

const recent = new Map<string, number[]>();
function limited(reader: string) {
  const now = Date.now();
  const times = (recent.get(reader) ?? []).filter((t) => now - t < 60_000);
  times.push(now);
  recent.set(reader, times);
  return times.length > PER_MINUTE;
}

export function audit(entry: Record<string, unknown>) {
  try {
    mkdirSync(dirname(AUDIT()), { recursive: true });
    appendFileSync(AUDIT(), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
  } catch (e) { console.warn("audit:", e); }
}

export type ReadReq = { kind: ReadKind; target: string; tail?: number; lines?: number; start?: number };
type Local = {
  chat: (target: string, tail: number) => Promise<{ text?: string; error?: string; cwd?: string }>;
  chatCwd: (target: string) => Promise<string | null>;
};

// Checks the policy before anything is looked at, so a refusal tells the reader nothing about what exists.
export async function serveRead(from: string, r: ReadReq, local: Local): Promise<{ text?: string; error?: string }> {
  const kind = r?.kind, target = String(r?.target ?? "");
  const deny = (reason: string) => { audit({ from, kind, target, allowed: false, reason }); return { error: `${me()} refused: ${reason}` }; };
  if (!KINDS.includes(kind)) return deny(`unknown kind ${kind}`);
  const p = policyFor(from);
  if (!p) return deny(`${from} may not read ${me()}`);
  if (!p.kinds.includes(kind)) return deny(`${from} may not read ${kind}s on ${me()}`);
  if (limited(from)) return deny("too many reads in the last minute");
  let out: { text?: string; error?: string };
  if (kind === "doc") {
    const path = real(target);
    if (!path || neverServed(path) || neverServed(expand(target))) return deny("that file is never served");
    if (!inFolders(path, p.folders)) return deny(`${target} is outside the folders ${from} may read`);
    out = readDoc(path, r.start ?? 1, r.lines ?? 400);
  } else if (kind === "chat") {
    const cwd = await local.chatCwd(target);
    const path = cwd ? real(cwd) : null;
    if (!path) return deny(`no chat ${target} on ${me()}`);
    if (!inFolders(path, p.folders)) return deny(`that chat ran outside the folders ${from} may read`);
    out = await local.chat(target, r.tail ?? 80);
  } else {
    if (!p.folders.some((f) => real(f) === HOME)) return deny(`terminals are only served to readers allowed all of ~`);
    out = readTerm(target, r.lines ?? 2000);
  }
  audit({ from, kind, target, allowed: !out.error, ...(out.error ? { reason: out.error } : {}) });
  return out;
}

export function readDoc(path: string, start: number, lines: number): { text?: string; error?: string } {
  if (!existsSync(path) || !statSync(path).isFile()) return { error: `no file ${path} on ${me()}` };
  if (statSync(path).size > MAX_BYTES * 4) return { error: `${path} is too big to read this way` };
  let body: string;
  if (/\.pdf$/i.test(path)) {
    const r = Bun.spawnSync(["pdftotext", "-layout", path, "-"], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) return { error: `couldn't read the PDF: ${r.stderr.toString().trim()}` };
    body = r.stdout.toString();
  } else body = readFileSync(path, "utf8");
  const all = body.split("\n");
  if (all.at(-1) === "") all.pop();
  const from = Math.max(1, start), to = lines ? Math.min(all.length, from + lines - 1) : all.length;
  const numbered = all.slice(from - 1, to).map((l, i) => `${String(from + i).padStart(6)}  ${l}`).join("\n");
  const more = to < all.length ? `\n(lines ${to + 1}-${all.length} left out; --all or --lines N shows more)` : "";
  return { text: `# ${path} on ${me()}${from > 1 ? `, from line ${from}` : ""}\n${numbered}${more}`.slice(0, MAX_BYTES) };
}

const HC = [`${HOME}/.local/bin/hc`, "/opt/homebrew/bin/hc", "/usr/local/bin/hc"].find((p) => existsSync(p)) ?? "hc";

export function readTerm(t: string, lines: number): { text?: string; error?: string } {
  if (!/^[\w.-]{1,64}$/.test(t)) return { error: `bad terminal ${t}` };
  const r = Bun.spawnSync([HC, "read", "--lines", String(lines), t], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) return { error: r.stderr.toString().trim() || `no terminal ${t} on ${me()}` };
  return { text: r.stdout.toString().slice(-MAX_BYTES) };
}
