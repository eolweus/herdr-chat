import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Item } from "./items";
import { DIR, read, write } from "./agy-cache";

const CLAUDE = Bun.which("claude") ?? `${process.env.HOME}/.local/bin/claude`;
const FILE = `${DIR}/prefs.json`;

export const suggestionsOn = () => read(FILE).suggestions === true;
export const saveSuggestions = (on: boolean) => write(FILE, { ...read(FILE), suggestions: on });

const PROMPT = "Predict the next message the person will send to their coding agent, from the end of their conversation below. Answer with only that message, as they would type it, in their language, in at most 15 words. Answer NONE when no next step is obvious. Never thank or praise.";

// The last few messages each way, newest last.
export function tail(items: Item[], max = 6000) {
  const out: string[] = [];
  let size = 0;
  for (let i = items.length - 1; i >= 0 && out.length < 6; i--) {
    const it = items[i]!;
    if (it.kind !== "user" && it.kind !== "text") continue;
    const line = `${it.kind === "user" ? "Person" : "Agent"}: ${it.text.trim().slice(0, 1500)}`;
    if (size + line.length > max) break;
    out.unshift(line);
    size += line.length;
  }
  return out.some((l) => l.startsWith("Person:")) ? out.join("\n\n") : "";
}

export async function suggestNext(items: Item[]): Promise<string | null> {
  const convo = tail(items);
  if (!convo) return null;
  const q = query({
    prompt: `${PROMPT}\n\n${convo}`,
    options: {
      cwd: process.env.HOME, model: "haiku", tools: [], settingSources: [], persistSession: false, maxTurns: 1,
      pathToClaudeCodeExecutable: CLAUDE, systemPrompt: "You predict what a person types next. You only ever answer with that text, or NONE.",
    },
  });
  for await (const r of q) {
    if (r.type !== "result") continue;
    const text = r.subtype === "success" ? r.result.trim().replace(/^"(.*)"$/s, "$1") : "";
    return !text || /^NONE\.?$/i.test(text) || text.length > 300 ? null : text;
  }
  return null;
}
