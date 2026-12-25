import { readdir, readFile } from "node:fs/promises";

const DIR = `${process.env.CLAUDE_CONFIG_DIR ?? `${process.env.HOME}/.claude`}/sessions`;
const APPS: Record<string, string> = { cli: "a terminal", "claude-desktop": "the Claude app", "claude-vscode": "VS Code" };

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Engines start their CLIs through the SDK, so only sessions from other apps count.
export async function openElsewhere(session: string, dir = DIR): Promise<{ pid: number; where: string }[]> {
  const files = (await readdir(dir).catch(() => [])).filter((f) => /^\d+\.json$/.test(f));
  const all = await Promise.all(files.map(async (f) => {
    try { return JSON.parse(await readFile(`${dir}/${f}`, "utf8")); } catch { return null; }
  }));
  return all.filter((s) => s?.sessionId === session && APPS[s.entrypoint] && alive(s.pid)).map((s) => ({ pid: s.pid, where: APPS[s.entrypoint]! }));
}
