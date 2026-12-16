import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { dirname } from "node:path";

export const HOME = process.env.HOME!;
export const PORT = Number(process.env.HERDR_CHAT_PORT ?? 7777);
export const HOSTS = (process.env.HERDR_CHAT_HOSTS ?? "127.0.0.1").split(",").filter(Boolean);
export const LOCAL_ONLY = HOSTS.every((h) => h === "127.0.0.1" || h === "::1" || h === "localhost");
export const PANES_FILE = process.env.HERDR_CHAT_PANES ?? `${HOME}/.local/state/herdr-chat/panes.json`;
export const RUNNING_FILE = `${dirname(PANES_FILE)}/running.json`;
export const REPLAY = process.argv.includes("--replay");
const TOKEN_FILE = `${HOME}/.config/herdr-chat/token`;

// The Mac's engine (it holds the app key, or nothing on the network can reach it): every handoff waits for you, and readers need a policy.
export const host = { onMac: false };

function token(): string {
  if (existsSync(TOKEN_FILE)) return readFileSync(TOKEN_FILE, "utf8").trim();
  mkdirSync(dirname(TOKEN_FILE), { recursive: true });
  const t = randomBytes(32).toString("hex");
  writeFileSync(TOKEN_FILE, t + "\n", { mode: 0o600 });
  chmodSync(TOKEN_FILE, 0o600);
  return t;
}

const TOKEN = Buffer.from(token());

export function authed(t: unknown) {
  const b = Buffer.from(String(t ?? ""));
  return b.length === TOKEN.length && timingSafeEqual(b, TOKEN);
}
