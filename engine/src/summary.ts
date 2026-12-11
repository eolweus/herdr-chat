import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Item } from "./items";

const CLAUDE = Bun.which("claude") ?? `${process.env.HOME}/.local/bin/claude`;
const MAX_CHARS = 40_000;

const BUSY = `The agent is still working: the NOW line says what it is doing right now.`;

const PROMPT = `Below is what happened in a coding agent's chat while the user was away. Write them a terse catch-up in exactly this format:

NOW: where things stand, at most 10 words.
- one outcome per line, 1 to 3 lines, at most 10 words each
NEEDS: what needs their decision, at most 10 words, or leave this line out if nothing does.

Bold the one key word or phrase per line with **double asterisks**, and put file names and commands in \`backticks\`. No other markdown. Cut filler words, don't greet or speculate beyond the log. For example:

NOW: **Tests pass**, cart totals fixed.
- Rounding bug was in \`cart.ts\`, **fixed**
- Added \`cart.test.ts\`, **12 tests** pass
NEEDS: **Pick** tax rounding: per line or per order?`;

export function excerpt(items: Item[]): string {
  const lines: string[] = [];
  for (const i of items) {
    if (i.kind === "user") lines.push(`USER: ${i.text}`);
    else if (i.kind === "text") lines.push(`AGENT: ${i.text}`);
    else if (i.kind === "tool" && !i.parent) lines.push(`TOOL ${i.name} ${i.meta}${i.status === "error" ? " (failed)" : ""}`);
    else if (i.kind === "permission" && i.state === "pending") lines.push(`WAITING FOR PERMISSION: ${i.tool} ${i.meta}`);
    else if (i.kind === "question" && i.state === "pending") lines.push(`WAITING FOR AN ANSWER: ${i.questions.map((q) => q.question).join(" / ")}`);
    else if (i.kind === "elicitation" && i.state === "pending") lines.push(`WAITING FOR INPUT FOR ${i.label}: ${i.message}`);
    else if (i.kind === "notice" && i.level !== "info") lines.push(`${i.level.toUpperCase()}: ${i.text}`);
    else if (i.kind === "turn_end" && i.error) lines.push(`TURN FAILED: ${i.error}`);
  }
  const all = lines.join("\n");
  return all.length > MAX_CHARS ? `…\n${all.slice(-MAX_CHARS)}` : all;
}

export async function summarize(items: Item[], from: string, busy = false): Promise<string> {
  const at = items.findIndex((i) => i.id === from);
  if (at < 0) throw new Error("That part of the chat isn't loaded");
  const log = excerpt(items.slice(at));
  if (!log) return "";
  const q = query({
    prompt: `${PROMPT}${busy ? ` ${BUSY}` : ""}\n\n<log>\n${log}\n</log>`,
    options: {
      cwd: process.env.HOME,
      model: "haiku",
      tools: [],
      settingSources: [],
      persistSession: false,
      maxTurns: 1,
      pathToClaudeCodeExecutable: CLAUDE,
      systemPrompt: "You summarize coding-agent logs for the person who started the agent.",
    },
  });
  let text = "";
  for await (const m of q) {
    if (m.type === "result") {
      if (m.subtype !== "success") throw new Error(`Summary failed: ${m.subtype}`);
      text = m.result;
    }
  }
  return text.trim();
}
