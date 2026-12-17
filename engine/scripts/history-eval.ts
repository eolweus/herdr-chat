// Runs real queries against this machine's history index and prints the top 5 with their score parts, for tuning the constants.
// bun scripts/history-eval.ts [--db path] [--refresh] [query ...]
import { HistoryIndex } from "../src/history-index";

const args = process.argv.slice(2);
const flag = (f: string) => { const i = args.indexOf(f); return i < 0 ? null : args.splice(i, f === "--db" ? 2 : 1)[f === "--db" ? 1 : 0]!; };
const db = flag("--db") ?? process.env.HERDR_CHAT_HISTORY_DB ?? `${process.env.HOME}/.local/state/herdr-chat/history.db`;
const refresh = flag("--refresh") !== null;
const queries = args.length ? args : ["handoff", "dependabot weekly", "history search", "geoserver", "waf ", "vulnerability scanning", "netlify dns"];

let ix: HistoryIndex;
if (refresh) {
  process.env.HERDR_CHAT_HISTORY_DB = db;
  await import("../src/panes");
  const { historyIndex } = await import("../src/agents");
  ix = historyIndex();
  const t = performance.now();
  await ix.refresh(true);
  console.log(`refreshed ${db} in ${Math.round(performance.now() - t)} ms`);
} else ix = new HistoryIndex(db, []);

for (const q of queries) {
  const t = performance.now();
  const r = ix.search(q, { explain: true });
  console.log(`\n${JSON.stringify(q)}: ${r.total} in ${Math.round(performance.now() - t)} ms`);
  for (const c of r.chats.slice(0, 5)) {
    const w = c.why;
    const parts = w ? `bm25 ${w.bm25.toFixed(2)} x tier ${w.tier} x phrase ${w.phrase} x recency ${w.recency.toFixed(2)}` : "fuzzy";
    console.log(`  ${c.score.toFixed(2).padStart(7)}  ${c.title.slice(0, 60)}${c.similar ? ` (+${c.similar})` : ""}${c.partial ? " [partial]" : ""}\n           ${parts} · ${c.field ?? "-"}: ${(c.snippet ?? "").slice(0, 90)}`);
  }
}
process.exit(0);
