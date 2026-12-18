import { curlConfig, curlGet, curlPost, endpoint } from "./engine.js";

const LOCAL_MS = 5000;
const REMOTE_MS = 15000;
const ends = new Map();
const cache = new Map();

async function end(machine) {
  const k = machine ?? "";
  if (!ends.has(k)) {
    const e = await endpoint(machine, undefined);
    ends.set(k, { url: e.url.replace(/^ws/, "http").replace(/\/+$/, ""), conf: await curlConfig(machine, e.token) });
  }
  return ends.get(k);
}

// The board a chat is on, refreshed in the background: null until known, and for a chat on none.
export function boardFor(key, machine, changed) {
  if (!key) return null;
  const k = `${machine ?? ""}|${key}`;
  let c = cache.get(k);
  if (!c) cache.set(k, (c = { at: 0, data: null, sig: "null", busy: false }));
  if (changed) c.changed = changed;
  if (!c.busy && Date.now() - c.at > (machine ? REMOTE_MS : LOCAL_MS)) {
    c.busy = true;
    (async () => {
      try {
        const r = await curlGet(await end(machine ?? null), `/api/board?key=${encodeURIComponent(key)}&limit=30`);
        const data = r.status === 200 ? JSON.parse(r.body || "null") : null;
        const sig = JSON.stringify(data);
        if (sig !== c.sig) { c.sig = sig; c.data = data; c.changed?.(); }
      } catch {}
      c.at = Date.now();
      c.busy = false;
    })();
  }
  return c.data;
}

// The whole board at once, for the board view.
export async function fetchBoard(key, machine, limit = 500) {
  const r = await curlGet(await end(machine ?? null), `/api/board?key=${encodeURIComponent(key)}&limit=${limit}`);
  return r.status === 200 ? JSON.parse(r.body || "null") : null;
}

export function refreshBoard(key, machine) {
  const c = cache.get(`${machine ?? ""}|${key}`);
  if (c) c.at = 0;
}

// With a name, the coordinator takes that worker off; without one, this chat leaves the board it works on.
export async function leaveBoard(key, machine, job, name) {
  try {
    const r = await curlPost(await end(machine ?? null), "/api/board/remove", { key, job, ...(name ? { name } : {}) });
    if (r.status !== 200) console.warn(`board: ${JSON.parse(r.body || "{}").error ?? r.status}`);
  } catch (e) { console.warn(`board: ${e?.message ?? e}`); }
  refreshBoard(key, machine);
}
