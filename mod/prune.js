import { appHome, panes, readTextFile, setShared, spaces } from "herdr";

// Herdr keeps every shared key, so the chat mod's per-pane and per-tab keys outlive their panes.
// Once per app run, one copy clears the ones whose pane or tab is gone; scripts/prune-shared.py then drops the nulls while the app is closed.
let pruned = false;

export async function pruneShared() {
  if (pruned) return;
  pruned = true;
  let all;
  try { all = JSON.parse((await readTextFile(`${appHome()}/shared.json`)) ?? "{}"); } catch { return; }
  const sp = spaces();
  const livePanes = new Set(panes().map((p) => p.pane));
  const liveTabs = new Set(sp.flatMap((s) => (s.tabs ?? []).map((t) => t.id)));
  // A machine that's offline shows no spaces, and its panes and tabs aren't gone.
  const shown = new Set(sp.map((s) => s.machine ?? null));
  const here = (id) => shown.has(id.includes("/") ? id.split("/")[0] : null);
  for (const [k, v] of Object.entries(all)) {
    if (v === null) continue;
    const pane = k.match(/^herdr-chat:(?:info|pane|owner):(.+)$/)?.[1] ?? (k.startsWith("herdr-chat:home:") && typeof v === "string" ? v : null);
    const tab = k.match(/^herdr-chat:tab:(.+)$/)?.[1];
    if ((pane && !livePanes.has(pane) && here(pane)) || (tab && !liveTabs.has(tab) && here(tab))) setShared(k, null);
  }
}
