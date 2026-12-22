import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { appHome, checking, exec, focused, machines, panes, readTextFile, run, shared, theme, writeTextFile } from "herdr";
import { WebSocket } from "websocket";

const PORT = 7777;
const PROTOCOL = 3;
const ICONS = { claude: { svg: "icons/claude.svg" }, agy: { image: "icons/antigravity.svg" }, codex: { svg: "mods/herdr-chat/icons/bot.svg" } };
const AGENTS = { claude: "Claude", agy: "Antigravity", codex: "Codex" };
const DAY = 86_400_000;
const FILTERS = () => `${appHome()}/data/chat-history/filters.json`;

const icon = (backend, size, color) => {
  const i = ICONS[backend] ?? ICONS.claude;
  return i.image ? image(i.image).size(size).flex_none() : svg(i.svg).size(size).flex_none().text_color(color);
};
const machineColor = (m) => (shared("machine.colors") ?? {})[m ?? "local"] ?? null;
const tilde = (path, h) => (h && path?.startsWith(h) ? `~${path.slice(h.length)}` : path ?? "");
const recency = (when) => 1 + 0.6 * 0.5 ** (Math.max(0, Date.now() - when) / DAY / 14);
const machineOf = (addr) => String(addr ?? "").split("/", 1)[0];

// An engine that doesn't rank: a title with every word counts double, newer a little more.
function localScore(c, words) {
  const t = c.title.toLowerCase();
  return (words.length && words.every((w) => t.includes(w)) ? 2 : 1) * recency(c.when);
}

// Plain and marked runs of a snippet; spaces at the edges are kept non-breaking so the runs don't run together.
function runs(text, marks) {
  const out = [];
  let at = 0;
  for (const [a, b] of marks ?? []) {
    if (a > at) out.push([text.slice(at, a), false]);
    out.push([text.slice(a, b), true]);
    at = b;
  }
  if (at < text.length) out.push([text.slice(at), false]);
  return out.map(([s, m]) => [s.replace(/^ | $/g, "\u00a0"), m]);
}

const ago = (ms) => {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : s < 86400 * 30 ? `${Math.floor(s / 86400)}d` : new Date(ms).toISOString().slice(0, 10);
};

// Same lookup as herdr-chat's panes: machines.json, else the ssh host on the default port.
async function endpoint(machine) {
  let url = `ws://127.0.0.1:${PORT}`;
  if (machine) {
    const map = JSON.parse((await readTextFile(`${appHome()}/data/herdr-chat/machines.json`).catch(() => null)) ?? "{}");
    if (map[machine]) url = map[machine];
    else {
      const r = await exec("ssh", ["-G", machine]);
      url = `ws://${r.stdout.match(/^hostname (\S+)/m)?.[1] ?? machine}:${PORT}`;
    }
  }
  const r = await exec("sh", ["-c", "cat ~/.config/herdr-chat/token"], { on: machine });
  if (r.code !== 0) throw new Error("no herdr-chat engine");
  return { url, token: r.stdout.trim() };
}

export default class ChatHistory extends View {
  init(props, cx) {
    this.links = new Map();
    this.only = new Set();
    this.agents = new Set();
    this.saved = null;
    this.repo = null;
    this.scheduled = false;
    this.job = null;
    this.results = new Map();
    this.query = "";
    this.asked = 0;
    this.at = 0;
    this.scroll = ScrollHandle.new();
    this.search = InputState.new({ placeholder: "Search chats on every machine" });
    this.search.on("change", (_e, cx) => {
      this.query = this.search.value();
      const n = ++this.asked;
      cx.timer.after(120, () => { if (n === this.asked) this.ask(); });
    });
    this.search.on("submit", (e, cx) => this.open(this.list()[this.at], cx, e?.shift));
    this.search.focus();
    cx.timer.after(150, () => this.search.focus());
    cx.bind_keys([{ keystroke: "tab", action: "chat-history-machine", context: "ChatHistory > Input" }]);
    if (checking()) return;
    if (props?.scheduled) this.scheduled = true;
    if (props?.machine !== undefined) this.only = new Set([props.machine === "local" ? "" : props.machine ?? ""]);
    this.loadFilters(props?.machine === undefined, cx);
    cx.timer.every(5000, (cx) => { this.sync(cx); cx.notify(); });
    this.sync(cx);
  }

  // One socket per connected machine; new ones join, gone ones drop out of the list.
  sync(cx) {
    const names = machines().filter((m) => m.layout === "ready").map((m) => m.name ?? "");
    for (const name of names) if (!this.links.has(name)) this.connect(name, cx);
    for (const name of [...this.links.keys()]) if (!names.includes(name)) { this.links.get(name).ws?.close().catch(() => {}); this.links.delete(name); this.results.delete(name); }
  }

  connect(name, cx) {
    const link = { ws: null, state: "connecting", home: null, ranked: null };
    this.links.set(name, link);
    const machine = name || null;
    cx.spawn(async (cx) => {
      while (this.links.get(name) === link) {
        try {
          link.home ??= (await exec("sh", ["-c", 'printf %s "$HOME"'], { on: machine })).stdout;
          const { url, token } = await endpoint(machine);
          link.ws = await WebSocket.connect(url);
          await link.ws.write(JSON.stringify({ type: "hello", v: PROTOCOL, token }));
          link.state = "searching";
          this.askOne(name);
          cx.notify();
          for (;;) {
            const raw = await link.ws.read();
            if (typeof raw !== "string") continue;
            const m = JSON.parse(raw);
            if (m.type === "hello") { link.ranked = Boolean(m.ranked); cx.notify(); }
            if (m.type === "history" && m.id === link.id) {
              this.results.set(name, m.chats.map((c) => ({ ...c, machine })));
              link.state = "ready";
              link.indexing = Boolean(m.indexing);
              // The first build after an engine start answers from what it has so far, so ask again until it's done.
              if (m.indexing) { const id = link.id; cx.timer.after(2000, () => { if (link.id === id) this.askOne(name); }); }
              cx.notify();
            }
          }
        } catch {
          link.ws = null;
          link.state = "offline";
          cx.notify();
        }
        await new Promise((r) => cx.timer.after(10_000, () => r(null)));
      }
    });
  }

  loadFilters(apply, cx) {
    cx.spawn(async (cx) => {
      this.saved = await readTextFile(FILTERS()).catch(() => null);
      if (!apply || !this.saved) return;
      try {
        const f = JSON.parse(this.saved);
        this.only = new Set(f.machines ?? []);
        this.agents = new Set(f.agents ?? []);
      } catch {}
      this.ask();
      cx.notify();
    });
  }

  saveFilters(cx) {
    const text = JSON.stringify({ machines: [...this.only], agents: [...this.agents] }) + "\n";
    if (text === this.saved || checking()) return;
    cx.spawn(async () => {
      try {
        await exec("mkdir", ["-p", FILTERS().replace(/\/[^/]+$/, "")]);
        await writeTextFile(FILTERS(), text, this.saved);
        this.saved = text;
      } catch {
        this.saved = await readTextFile(FILTERS()).catch(() => null);
      }
    });
  }

  // Click picks or drops a machine, shift-click keeps only it; none picked means all of them.
  toggleMachine(name, alone, cx) {
    if (alone) this.only = new Set([name]);
    else if (this.only.has(name)) this.only.delete(name);
    else this.only.add(name);
    this.saveFilters(cx);
    this.ask();
    cx.notify();
  }

  toggleAgent(backend, alone, cx) {
    if (alone) this.agents = new Set([backend]);
    else if (this.agents.has(backend)) this.agents.delete(backend);
    else this.agents.add(backend);
    this.at = 0;
    this.saveFilters(cx);
    cx.notify();
  }

  // Runs of timers and routines (security triage, tool radar, digests) are left out of the rest and shown alone here.
  toggleScheduled(cx) {
    this.scheduled = !this.scheduled;
    this.job = null;
    this.ask();
    cx.notify();
  }

  // Cmd-click on a row's folder narrows every machine to that repo before each picks its best.
  pickRepo(repo, cx) {
    this.repo = repo;
    this.ask();
    cx.notify();
  }

  // Tab steps through all machines, then each one alone, then all again.
  cycle(cx) {
    const names = [...this.links.keys()];
    const i = this.only.size === 1 ? names.indexOf([...this.only][0]) : -1;
    this.only = i + 1 < names.length ? new Set([names[i + 1]]) : new Set();
    this.saveFilters(cx);
    this.ask();
    cx.notify();
  }

  askOne(name) {
    const link = this.links.get(name);
    if (!link?.ws) return;
    if (this.only.size && !this.only.has(name)) { link.state = "ready"; return; }
    link.id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    link.state = "searching";
    const filters = { ...(this.repo && { repo: this.repo }), ...(this.scheduled && { automated: "only" }) };
    link.ws.write(JSON.stringify({ type: "history", id: link.id, q: this.query, ...(Object.keys(filters).length && { filters }) })).catch(() => {});
  }

  ask() {
    this.at = 0;
    for (const name of this.links.keys()) this.askOne(name);
  }

  // Every machine's results in one ranked list; a chat moved between machines shows once, where it was last used.
  list() {
    const all = [...this.results.entries()].filter(([n]) => !this.only.size || this.only.has(n)).flatMap(([, l]) => l)
      .filter((c) => !this.agents.size || this.agents.has(c.backend))
      .filter((c) => !this.job || c.auto === this.job);
    const q = this.query.trim();
    const local = [...this.links.values()].some((l) => l.ws && l.ranked === false);
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const score = (c) => (!q ? 0 : local ? localScore(c, words) : c.score ?? 0);
    const seen = new Map();
    for (const c of all) if (!seen.has(c.id) || seen.get(c.id).when < c.when) seen.set(c.id, c);
    return [...seen.values()].sort((a, b) => score(b) - score(a) || b.when - a.when);
  }

  me() {
    return panes().find((x) => x.mod === "chat-history" && x.focused && x.tab === focused()?.tab)?.pane;
  }

  // A chat a pane owns opens under that pane's key, focusing the pane if it's open; any other resumes in a new pane. Shift keeps this pane.
  open(c, cx, keep = false) {
    if (!c) return;
    const pane = this.me();
    const owned = c.key ?? c.handoffKey;
    const chats = owned ? shared("herdr-chat:chats") ?? {} : null;
    const open = owned && panes().find((x) => x.mod === "herdr-chat" && chats[x.pane]?.key === owned);
    if (open) {
      run("pane.focus", { pane: open.pane });
      if (!keep && pane) run("pane.close", { pane });
      return;
    }
    const key = owned ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const props = owned ? { key, cwd: c.cwd, machine: c.machine, backend: c.backend, reopen: true } : { key, cwd: c.cwd, machine: c.machine, resume: c.id, backend: c.backend };
    run("pane.split", { ...(pane && { pane }), direction: "right", mod: "herdr-chat", props });
    if (!keep && pane) run("pane.close", { pane });
    cx.notify();
  }

  key(e, cx) {
    const n = this.list().length;
    if (e.key === "down") this.at = Math.min(n - 1, this.at + 1);
    else if (e.key === "up") this.at = Math.max(0, this.at - 1);
    else return;
    this.scroll.scroll_to_item(this.at);
    cx.stop_propagation();
    cx.notify();
  }

  snippet(c, t) {
    const who = c.field === "assistant" ? `${AGENTS[c.backend] ?? "Agent"}: ` : c.field === "first" && c.handoff ? "Task: " : c.field === "user" || c.field === "first" ? "You: " : "";
    return h_flex().min_w(0).overflow_hidden().text_size(12).text_color(t.muted)
      .when(Boolean(who), (el) => el.child(div().flex_none().text_color(t.dim).child(who.replace(/ $/, "\u00a0"))))
      .children(runs(c.snippet, c.marks).map(([s, m], i, all) => div().when(i === all.length - 1, (el) => el.flex_1().min_w(0).truncate()).when(i < all.length - 1, (el) => el.flex_none())
        .when(m, (el) => el.text_color(t.foreground).font_weight(600)).child(s)));
  }

  row(c, i, t) {
    const home = this.links.get(c.machine ?? "")?.home;
    const color = machineColor(c.machine);
    const where = `${c.machine ?? "this computer"} · ${tilde(c.cwd, home) || "?"}`;
    const sender = c.handoff ? machineOf(c.handoff.from) : null;
    const alt = c.alt && !/^handoff [\w-]+$/i.test(c.alt) ? c.alt : null;
    return h_flex().id(`chat-${c.machine ?? ""}-${c.id}`).gap(10).px(10).py(7).rounded(8).items_start().cursor_pointer()
      .when(i === this.at, (el) => el.bg(t.hover)).hover((s) => s.bg(t.hover))
      .on_click((e, cx) => { this.at = i; this.open(c, cx, e.modifiers?.shift); })
      .child(div().pt(2).child(icon(c.backend, 14, t.dim)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(alt ? `${c.title}  ·  ${alt}` : c.title))
          .when(c.similar > 0, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(`+${c.similar} similar`)))
          .child(div().flex_none().text_size(11.5).text_color(t.dim).child(ago(c.when))))
        .when(Boolean(c.snippet), (el) => el.child(this.snippet(c, t)))
        .child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.dim)
          .when(Boolean(color), (el) => el.child(div().w(7).h(7).rounded(4).flex_none().bg(color)))
          .child(div().id(`where-${c.machine ?? ""}-${c.id}`).flex_1().min_w(0).truncate().child(where)
            .on_click((e, cx) => { if (!e.modifiers?.platform) return; cx.stop_propagation(); this.pickRepo(c.repo || c.cwd.split("/").pop(), cx); }))
          .when(Boolean(c.handoff), (el) => el.child(h_flex().flex_none().gap(4).items_center()
            .when(Boolean(machineColor(sender)), (el) => el.child(div().w(6).h(6).rounded(3).bg(machineColor(sender))))
            .child(`handoff from ${sender || "?"}${c.handoff.name ? ` · @${c.handoff.name}` : ""}`)))
          .when(Boolean(c.auto), (el) => el.child(div().flex_none().px(5).rounded(4).bg(t.hover).child(c.auto)))
          .when(Boolean(c.partial), (el) => el.child(div().flex_none().child("some words")))
          .when(Boolean(c.branch) && c.branch !== "HEAD", (el) => el.child(div().flex_none().child(c.branch)))));
  }

  chips(t) {
    const chip = (id, on, dim, el) => h_flex().id(id).flex_none().gap(5).items_center().px(8).py(2).rounded(10).border_1().cursor_pointer().text_size(11.5)
      .border_color(on ? t.foreground : t.input).text_color(dim ? t.dim : on ? t.foreground : t.muted).when(on, (e) => e.bg(t.hover)).hover((s) => s.bg(t.hover)).child(el);
    const counts = new Map();
    const backends = new Map();
    for (const [n, l] of this.results) {
      if (this.only.size && !this.only.has(n)) continue;
      for (const c of l) backends.set(c.backend, (backends.get(c.backend) ?? 0) + 1);
      counts.set(n, l.filter((c) => !this.agents.size || this.agents.has(c.backend)).length);
    }
    for (const b of this.agents) if (!backends.has(b)) backends.set(b, 0);
    const machinesRow = [...this.links.entries()].map(([n, l]) => {
      const color = machineColor(n || null), off = l.state === "offline", on = this.only.has(n);
      return chip(`m-${n}`, on, off || (this.only.size > 0 && !on), h_flex().gap(5).items_center()
        .when(Boolean(color), (e) => e.child(div().w(7).h(7).rounded(4).bg(color)))
        .child(n || "This computer")
        .child(div().text_color(t.dim).child(off ? "no engine" : this.only.size && !on ? "" : String(counts.get(n) ?? "…"))))
        .on_click((e, cx) => this.toggleMachine(n, e.modifiers?.shift, cx));
    });
    const agentsRow = backends.size > 1 || this.agents.size ? [...backends.entries()].map(([b, k]) => chip(`a-${b}`, this.agents.has(b), false,
      h_flex().gap(4).items_center().child(icon(b, 11, t.dim)).child(AGENTS[b] ?? b).child(div().text_color(t.dim).child(String(k)))).on_click((e, cx) => this.toggleAgent(b, e.modifiers?.shift, cx))) : [];
    const repoChip = this.repo ? [chip("repo", true, false, h_flex().gap(5).items_center().child(`repo ${this.repo}`).child(div().text_color(t.dim).child("✕")))
      .on_click((_e, cx) => this.pickRepo(null, cx))] : [];
    const autoChip = chip("scheduled", this.scheduled, false, h_flex().gap(5).items_center().child("Scheduled runs"))
      .tooltip("Only the runs of timers and routines (security triage, tool radar, digests), which are left out otherwise").on_click((_e, cx) => this.toggleScheduled(cx));
    const jobs = new Map();
    if (this.scheduled) for (const [n, l] of this.results) if (!this.only.size || this.only.has(n)) for (const c of l) if (c.auto) jobs.set(c.auto, (jobs.get(c.auto) ?? 0) + 1);
    const jobChips = [...jobs.entries()].sort((a, b) => b[1] - a[1]).map(([j, k]) => chip(`job-${j}`, this.job === j, Boolean(this.job) && this.job !== j,
      h_flex().gap(5).items_center().child(j).child(div().text_color(t.dim).child(String(k))))
      .on_click((_e, cx) => { this.job = this.job === j ? null : j; this.at = 0; cx.notify(); }));
    return h_flex().flex_wrap().gap(6).px(14).pt(8).items_center().children(machinesRow).children(repoChip).child(autoChip).children(jobChips)
      .when(agentsRow.length > 0, (e) => e.child(div().w(1).h(14).bg(t.input)).children(agentsRow));
  }

  render(cx) {
    const t = theme();
    const list = this.list();
    const waiting = [...this.links.entries()].filter(([, l]) => l.state === "searching" || l.state === "connecting").map(([n]) => n || "this computer");
    const offline = [...this.links.entries()].filter(([, l]) => l.state === "offline").map(([n]) => n || "this computer");
    const old = [...this.links.entries()].filter(([, l]) => l.ws && l.ranked === false).map(([n]) => n || "this computer");
    const indexing = [...this.links.entries()].filter(([, l]) => l.indexing).map(([n]) => n || "this computer");
    const status = [
      waiting.length ? `Searching ${waiting.join(", ")}…` : `${list.length} chat${list.length === 1 ? "" : "s"}`,
      ...(indexing.length ? [`still indexing ${indexing.join(", ")}`] : []),
      ...(offline.length ? [`no engine on ${offline.join(", ")}`] : []),
      ...(old.length ? [`engine on ${old.join(", ")} is older, restart it for ranked search`] : []),
    ].join(" · ");
    return v_flex().size_full().min_h(0).bg(t.background).key_context("ChatHistory").on_action("chat-history-machine", (_e, cx) => this.cycle(cx)).on_key_down((e, cx) => this.key(e, cx))
      .child(h_flex().h(40).flex_none().mx(10).mt(8).px(10).gap(8).items_center().rounded(8).border_1().border_color(t.input).bg(t.surface)
        .child(Input.new(this.search).flex_1().h_full().text_size(13).text_color(t.foreground)))
      .child(this.chips(t))
      .child(div().px(20).pt(8).pb(4).text_size(11.5).text_color(t.dim).child(status))
      .child(v_flex().id("chat-history-list").flex_1().min_h(0).px(10).pb(10).gap(1).overflow_y_scrollbar().track_scroll(this.scroll)
        .children(list.map((c, i) => this.row(c, i, t))));
  }
}
