import { existsSync } from "node:fs";
import { RpcClient } from "../rpc";

const HOME = process.env.HOME!;
const CODEX_HOME = process.env.CODEX_HOME ?? `${HOME}/.codex`;

// HERDR_CHAT_CODEX overrides it, e.g. with a pinned build: "bun x @openai/codex@0.177.4".
export function codexCommand(): string[] | null {
  const set = process.env.HERDR_CHAT_CODEX;
  if (set) return set.split(" ").filter(Boolean);
  const bin = Bun.which("codex") ?? [`${HOME}/.local/bin/codex`, "/opt/homebrew/bin/codex", "/usr/local/bin/codex"].find((p) => existsSync(p));
  return bin ? [bin] : null;
}

// Installed, and signed in with `codex login` or given an API key.
export const hasCodex = () => Boolean(codexCommand() && (existsSync(`${CODEX_HOME}/auth.json`) || process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY));

// `codex app-server` over stdio: Codex's own protocol, which its desktop app and IDE extensions use.
export class CodexClient extends RpcClient {
  /** Every method this server takes, read from its error for an unknown one. */
  methods = new Set<string>();

  constructor(cwd: string, env: Record<string, string | undefined>) {
    const cmd = codexCommand();
    if (!cmd) throw new Error("Codex isn't installed on this machine");
    super(cwd, env, [...cmd, "app-server"], "codex");
  }

  async initialize(timeoutMs = 60_000) {
    const r = await this.request("initialize", { clientInfo: { name: "herdr-chat", title: "herdr-chat", version: "1" }, capabilities: { experimentalApi: true } }, timeoutMs);
    this.notify("initialized", {});
    const e: string = await this.request("herdr/methods", {}, 10_000).then(() => "", (e) => String(e?.message ?? ""));
    for (const m of e.matchAll(/`([\w/]+)`/g)) this.methods.add(m[1]!);
    return r;
  }

  has(method: string) {
    return !this.methods.size || this.methods.has(method);
  }
}

// A short-lived server for reads that need no session: the chat list, a past chat, models.
export async function withCodex<T>(cwd: string, f: (c: CodexClient) => Promise<T>): Promise<T> {
  const c = new CodexClient(existsSync(cwd) ? cwd : HOME, process.env);
  try {
    await c.initialize();
    return await f(c);
  } finally {
    c.kill();
  }
}
