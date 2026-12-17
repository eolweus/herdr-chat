import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Popover } from "gpui-base";
import { agents, exec, focused, home, machines, panes, pickFiles, run, setShared, shared, theme } from "herdr";
import { post } from "./engine.js";
import { kindColor, openHandoff } from "./handoff.js";
import { openFile } from "./filelinks.js";
import { TERMINAL_APPS, terminalFor } from "./terminal.js";
import { AGENTS, agentIcon, machineColor } from "./composer.js";
import { details } from "./chats.js";
import { TASK_POLL_MS, TaskFeed, headButton, openTaskTab, since, taskBody, taskHead, taskIcon } from "./task.js";

const DOCS = /\.(md|markdown|html?|pdf)$/i;

const PR_FIELDS = "number,title,state,isDraft,additions,deletions,statusCheckRollup";
const PR_MS = 60000;

function checks(rollup) {
  const states = (rollup ?? []).map((c) => (c.conclusion || c.state || c.status || "").toUpperCase());
  if (!states.length) return null;
  if (states.some((s) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"].includes(s))) return "failed";
  if (states.some((s) => ["PENDING", "IN_PROGRESS", "QUEUED", "EXPECTED", "WAITING", ""].includes(s))) return "pending";
  return "passed";
}

const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n));

const PARTS = ["ansi4", "ansi2", "ansi3", "ansi5", "ansi6", "ansi1"];
const size = (mb) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);

const MOTION = { duration: 240, easing: "ease-out" };
const POP_W = 640;
const POP_H = 460;

const COLORS = { messages: "ansi4", mcp_tools: "ansi1", system_tools: "ansi2", skills: "ansi3", custom_agents: "ansi5", memory_files: "ansi6", input: "ansi4", cached: "ansi6", output: "ansi2", reasoning: "ansi5" };

// Chats publish themselves to shared "herdr-chat:chats" and `details` (by chat key); Claude Code and Codex terminals are read from
// their transcript. The panel follows the focused one, else the last one it showed in the focused tab.
export class Panel {
  constructor(cx) {
    this.cx = cx;
    this.terms = new Map();
    this.prs = new Map();
    this.sentLists = new Map();
    cx.timer.every(3000, () => this.poll());
    // Also redraws each second while tasks run, for their timers.
    cx.timer.every(TASK_POLL_MS, async (cx) => {
      const changed = this.feed ? await this.feed.poll() : false;
      if (changed || this.timing) cx.notify();
    });
  }

  // Mounted at the row's own size first, so the popover has somewhere to grow from.
  openTask(k, a, cx) {
    this.feed = new TaskFeed({ key: a.key, id: k.id, type: k.type, description: k.description, started: k.started ?? null, machine: a.machine ?? null });
    this.feedPane = a.pane ?? null;
    this.pop = 1;
    cx.notify();
    this.feed.poll().then((changed) => changed && this.cx.notify());
    cx.timer.after(16, (cx) => { if (this.pop === 1) { this.pop = 2; cx.notify(); } });
  }

  // The click's cx is gone by the time the shrink ends, so the timer's own cx redraws.
  closeTask(cx) {
    if (this.pop !== 2) return;
    this.pop = 1;
    cx.notify();
    cx.timer.after(MOTION.duration, (cx) => { if (this.pop === 1) { this.pop = 0; this.feed = null; cx.notify(); } });
  }

  taskPopover(t) {
    const open = this.pop === 2;
    const feed = this.feed;
    const toTab = () => { openTaskTab(feed.ref, this.feedPane); this.closeTask(this.cx); };
    const box = div().id("task-pop").w(open ? POP_W : this.rowW ?? 240).h(open ? POP_H : 26).rounded(open ? 14 : 6)
      .transition("width", MOTION).transition("height", MOTION)
      .bg(t.popover).border_1().border_color(t.border).shadow_lg().overflow_hidden()
      .child(v_flex().size_full().opacity(open ? 1 : 0).transition("opacity", MOTION)
        .child(taskHead(feed, t, open ? [
          headButton("task-tab", "Open in tab", t, toTab, { icon: "external-link", primary: true }),
          headButton("task-close", "Close", t, (_e, cx) => this.closeTask(cx)),
        ] : []))
        .child(taskBody(feed, t, { size: 13 })));
    return Popover.new("task-popover").anchor("bottom_right").open(this.pop > 0)
      .on_open_change((o, cx) => { if (!o) this.closeTask(cx); })
      .trigger(div().w_full().h(0))
      .when(this.pop > 0, (el) => el.content(box));
  }

  current() {
    const f = focused();
    const chats = panes().filter((p) => p.mod === "herdr-chat" && p.tab === f?.tab).map((p) => p.pane);
    const tuis = agents().filter((a) => a.app in TERMINAL_APPS && a.tab === f?.tab);
    const all = [...chats, ...tuis.map((a) => a.pane)];
    const pick = all.includes(f?.pane) ? f.pane : all.includes(this.last) ? this.last : all[0];
    if (pick !== this.last) { this.last = pick; this.watch = null; }
    if (!pick) return null;
    const tui = tuis.find((a) => a.pane === pick);
    if (!tui) {
      const c = shared("herdr-chat:chats")?.[pick];
      const d = details.get(c?.key);
      return c && { ...c, ...d, tasks: d?.tasks ?? c.tasks, todos: c.todos ?? d?.todos };
    }
    if (!this.terms.has(tui.address)) this.terms.set(tui.address, terminalFor(tui.app, tui.address));
    const term = this.terms.get(tui.address);
    if (this.watch !== term) { this.watch = term; this.poll(); }
    return term.data;
  }

  async poll() {
    const term = this.watch;
    if (!term) {
      // shared() hands back a fresh copy each time, so the content is compared, not the object.
      const shown = JSON.stringify(this.last ? [shared("herdr-chat:chats")?.[this.last] ?? null, details.get(shared("herdr-chat:chats")?.[this.last]?.key) ?? null] : null);
      if (shown !== this.shown) { this.shown = shown; this.cx.notify(); }
      return;
    }
    if (this.busy) return;
    this.busy = true;
    const h = term.machine ? null : home();
    try { await term.refresh((p) => (h && p?.startsWith(h) ? `~${p.slice(h.length)}` : p ?? "")); } catch {}
    this.busy = false;
    this.cx.notify();
  }

  // gh answers for any machine's PR, so the Mac asks; once a minute per PR while it's shown.
  pr(url) {
    const c = this.prs.get(url);
    if (!c || (!c.busy && Date.now() - c.at > PR_MS * (c.data && c.data.state !== "OPEN" ? 10 : 1))) {
      const next = { data: c?.data ?? null, at: Date.now(), busy: true };
      this.prs.set(url, next);
      exec("/bin/zsh", ["-lc", `exec gh pr view "$1" --json ${PR_FIELDS}`, "zsh", url], { timeout: 20000 })
        .then((r) => { if (r.code === 0) next.data = JSON.parse(r.stdout); })
        .catch(() => {})
        .finally(() => { next.busy = false; next.at = Date.now(); this.cx.notify(); });
    }
    return c?.data ?? null;
  }

  // The handoffs a chat started, from its machine's engine; refreshed while shown, less often over ssh.
  sent(a) {
    const key = `${a.machine ?? ""}/${a.key}`;
    const c = this.sentLists.get(key);
    if (!c || (!c.busy && Date.now() - c.at > (a.machine ? 60000 : 15000))) {
      const next = { list: c?.list ?? [], at: Date.now(), busy: true };
      this.sentLists.set(key, next);
      post(a.machine ?? null, "/api/handoffs/sent", { key: a.key })
        .then((r) => { next.list = r.sent ?? []; })
        .catch(() => {})
        .finally(() => { next.busy = false; next.at = Date.now(); this.cx.notify(); });
    }
    return c?.list ?? [];
  }

  render() {
    const t = theme();
    const a = this.current();
    const target = (cmd) => { setShared("herdr-chat:target", a.key); run(cmd); };
    const compact = () => (a.terminal ? this.terms.get(a.terminal)?.compact() : target("herdr-chat.compact"));
    const isOpen = (id, dflt = true) => shared(`herdr-chat:open:${id}`) ?? dflt;
    const section = (id, title, body, { extra = null, dflt = true } = {}) => {
      const open = isOpen(id, dflt);
      return v_flex().w_full().gap(8).px(16).py(14).border_b_1().border_color(t.border)
        .child(h_flex().id(`${id}-head`).gap(6).items_center().cursor_pointer()
          .on_click((_e, cx) => { setShared(`herdr-chat:open:${id}`, !open); cx.notify(); })
          .child(svg(`mods/herdr-chat/icons/chevron-${open ? "down" : "right"}.svg`).size(13).flex_none().text_color(t.dim))
          .child(div().flex_1().text_size(12.5).font_semibold().text_color(t.foreground).child(title))
          .when(Boolean(extra), (el) => el.child(extra)))
        .when(open, (el) => el.child(body()));
    };
    const body = () => v_flex().w_full().gap(8);
    const row = (icon, text, extra) => h_flex().gap(10).items_center().min_w(0).text_size(12.5)
      .child(svg(`mods/herdr-chat/icons/${icon}.svg`).size(15).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(text))
      .when(Boolean(extra), (el) => el.child(extra));
    const link = (id, label, fn) => div().id(id).flex_none().text_size(11.5).text_color(t.accent).cursor_pointer()
      .hover((s) => s.opacity(0.8)).on_click(fn).child(label);
    const toggle = (id, on, pending) => div().id(id).flex_none().w(28).h(16).p(2).rounded(8).flex().items_center()
      .when(on, (el) => el.justify_end()).bg(on ? t.accent : t.raised).border_1().border_color(on ? t.accent : t.border)
      .when(Boolean(pending), (el) => el.opacity(0.6))
      .child(div().size(10).rounded(5).bg(on ? t.solid_foreground : t.dim));
    const root = v_flex().id("chat-panel").size_full().bg(t.background).text_color(t.foreground).overflow_y_scrollbar();
    if (!a) return root.child(v_flex().size_full().items_center().justify_center().gap(6).p(16)
      .child(svg("mods/herdr-chat/icons/bot.svg").size(22).text_color(t.dim))
      .child(div().text_size(12.5).text_color(t.muted).child("No session"))
      .child(div().text_size(12).text_color(t.dim).text_center().child("Open a chat, Claude Code or Codex in this tab to see its details here.")));

    const agent = AGENTS[a.backend ?? "claude"] ?? "The agent";
    const env = section("environment", "Environment", () => body()
      .when(Boolean(a.terminal || a.title), (el) => el.child(row("square-pen", a.terminal ? (a.title ? `Terminal · ${a.title}` : `${a.backend === "codex" ? "Codex" : "Claude Code"} in a terminal`) : a.title)))
      .child(row(a.machine ? "server" : "monitor", a.machine ?? "This computer",
        machineColor(a.machine) ? div().size(8).rounded(4).bg(machineColor(a.machine)) : null))
      .child(row("folder", a.folder ?? "No folder"))
      .when(Boolean(a.branch), (el) => el.child(row("git-branch", a.branch)))
      .when(Boolean(a.terminal && a.remote), (el) => el.child(row("smartphone", "Remote Control on", link("remote-link", "Open", () => exec("open", [a.remote])))))
      .when(!a.terminal && a.canRemote !== false, (el) => el.child(h_flex().id("remote-row").cursor_pointer().on_click(() => target("herdr-chat.remote"))
        .tooltip(a.backend === "agy"
          ? "Antigravity's remote control is per machine: every Antigravity chat here shows up at antigravity.google.com"
          : a.remote ? "Open on claude.ai/code and in the Claude app on your phone" : "Continue this chat from claude.ai/code or your phone")
        .child(row("smartphone", a.remotePending ? "Connecting…" : "Remote Control", toggle("remote-toggle", Boolean(a.remote), a.remotePending)).flex_1())))
      .when(!a.terminal && Boolean(a.remote), (el) => el.child(h_flex().gap(10).pl(25).text_size(11.5)
        .child(link("remote-open", "Open in browser", () => exec("open", [a.remote])))
        .child(link("remote-copy", "Copy link", (_e, cx) => cx.write_to_clipboard(a.remote)))))
      .when(Boolean(a.model), (el) => el.child(h_flex().gap(10).items_center().min_w(0).text_size(12.5)
        .child(agentIcon(a.backend, 15, t.dim))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(a.model))
        .child(div().text_size(11.5).text_color(t.dim).child(a.mode ?? "")))));

    const u = a.usage;
    const used = u ? u.categories.filter((c) => c.kind === "used") : [];
    const total = u?.total ?? a.context?.used ?? 0;
    const max = u?.max ?? a.context?.max ?? 0;
    const pct = max ? Math.round((total / max) * 100) : 0;
    const buffer = u?.categories.find((c) => c.kind === "buffer")?.tokens ?? 0;
    const color = (c) => t[COLORS[c.id] ?? "dim"] ?? t.dim;
    const ctx = section("context", "Context", () => body()
      .child(h_flex().text_size(12.5).child(div().flex_1().child(max ? `${pct}% used` : total ? `${fmt(total)} tokens` : "Not measured yet"))
        .when(Boolean(max), (el) => el.child(div().text_color(t.dim).child(`${fmt(total)} / ${fmt(max)}`))))
      .when(Boolean(max), (el) => el.child(h_flex().w_full().h(6).rounded(3).bg(t.raised).overflow_hidden()
        .children(used.length
          ? used.map((c) => div().h_full().flex_basis(0).flex_grow(c.tokens).bg(color(c)))
            .concat([div().h_full().flex_basis(0).flex_grow(Math.max(0, max - total))])
          : [div().h_full().bg(t.accent).w(`${pct}%`)])))
      .children(used.map((c) => h_flex().gap(8).items_center().text_size(12)
        .child(div().size(8).rounded(2).bg(color(c)))
        .child(div().flex_1().text_color(t.muted).child(c.name))
        .child(div().w(48).text_right().text_color(t.dim).child(fmt(c.tokens)))
        .child(div().w(44).text_right().text_color(t.dim).child(`${((c.tokens / max) * 100).toFixed(1)}%`))))
      .child(h_flex().items_center().pt(4)
        .child(div().flex_1().text_size(12).text_color(t.dim).child(max && buffer ? `${fmt(Math.max(0, max - buffer - total))} until auto-compact` : ""))
        .child(div().id("compact").px(10).py(4).rounded(7).bg(t.raised).border_1().border_color(t.border).text_size(12)
          .cursor_pointer().hover((s) => s.bg(t.hover)).on_click(compact).child("Compact session"))),
      { extra: !isOpen("context") && max ? div().text_size(12).text_color(t.dim).child(`${pct}%`) : null });

    const open = (cx, path, how) => { this.outMenu = null; openFile(cx, path, a.machine ?? null, { beside: a.pane ?? null, how }); };
    const choice = (id, label, path, how) => div().id(id).px(8).h(22).flex().items_center().rounded(5).border_1().border_color(t.border)
      .text_size(11.5).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => open(cx, path, how)).child(label);
    const file = (o, i, prefix) => v_flex().child(h_flex().id(`${prefix}-${i}`).gap(10).items_center().min_w(0).text_size(12.5).py(2).rounded(6)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => open(cx, o.path))
        .on_mouse_down("right", (_e, cx) => { if (/\.html?$/i.test(o.path)) { this.outMenu = this.outMenu === o.path ? null : o.path; cx.notify(); } })
        .child(svg(`mods/herdr-chat/icons/${o.created ? "file" : "square-pen"}.svg`).size(14).flex_none().text_color(t.dim))
        .tooltip(o.path).child(div().flex_1().min_w(0).truncate().child(`…/${o.path.split("/").pop()}`))
        .when(o.add > 0, (el) => el.child(div().text_size(11.5).text_color(t.ansi2).child(`+${o.add}`)))
        .when(o.del > 0, (el) => el.child(div().text_size(11.5).text_color(t.ansi1).child(`-${o.del}`))))
      .when(this.outMenu === o.path, (el) => el.child(h_flex().pl(24).py(3).gap(6)
        .child(choice(`${prefix}-${i}-browser`, "Default browser", o.path, "browser"))
        .child(choice(`${prefix}-${i}-terminal`, "Terminal browser", o.path, "terminal"))));
    const docs = (a.outputs ?? []).filter((o) => DOCS.test(o.path));
    const outputs = section("outputs", "Outputs", () => body()
      .when(!docs.length, (el) => el.child(div().text_size(12).text_color(t.dim).child(`Documents, pages and PDFs ${agent} writes show up here.`)))
      .children(docs.map((o, i) => file(o, i, "out"))),
      { extra: docs.length ? div().text_size(12).text_color(t.dim).child(String(docs.length)) : null });
    const attach = (change) => setShared("herdr-chat:attach", [...(shared("herdr-chat:attach") ?? []), { pane: a.pane, at: Date.now(), ...change }]);
    const addDocs = async () => { for (const path of (await pickFiles({ multiple: true }).catch(() => null)) ?? []) attach({ path, machine: null }); };
    const rel = a.related ?? [];
    const related = a.pane ? section("related", "Related docs", () => body()
      .when(!rel.length, (el) => el.child(div().text_size(12).text_color(t.dim).child(`Right-click a file in the Files panel, or ask ${agent} to attach one.`)))
      .children(rel.map((r, i) => h_flex().id(`rel-${i}`).gap(10).items_center().min_w(0).text_size(12.5).py(2).rounded(6)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => openFile(cx, r.path, r.machine ?? null, { beside: a.pane ?? null }))
        .tooltip(`${r.machine ? `${r.machine}:` : ""}${r.path}`)
        .child(svg("mods/herdr-chat/icons/file-text.svg").size(14).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().child(r.path.split("/").pop()))
        .when(Boolean(r.machine), (el) => el.child(div().flex_none().text_size(11).text_color(machineColor(r.machine) ?? t.dim).child(r.machine)))
        .child(div().id(`rel-x-${i}`).flex_none().size(18).flex().items_center().justify_center().rounded(4).text_color(t.dim)
          .hover((s) => s.bg(t.raised).text_color(t.foreground)).tooltip("Remove from related docs")
          .on_click((_e, cx) => { cx.stop_propagation(); attach({ path: r.path, machine: r.machine ?? null, remove: true }); })
          .child("×"))))
      .child(div().id("rel-add").text_size(11.5).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
        .on_click(() => addDocs()).child("Add from this computer…")),
      { extra: rel.length ? div().text_size(12).text_color(t.dim).child(String(rel.length)) : null }) : null;
    const prs = (a.prs ?? []).map((url) => ({ url, repo: url.split("/").slice(3, 5).join("/"), d: this.pr(url) })).filter((p) => p.d)
      .sort((x, y) => (x.d.state !== "OPEN") - (y.d.state !== "OPEN"));
    const repos = (a.repos ?? []).filter((r) => !prs.some((p) => p.repo === r.remote && p.d.state === "OPEN"));
    const lines = (add, del, rest) => h_flex().gap(6).text_size(11.5)
      .when(Boolean(rest), (el) => el.child(div().text_color(t.dim).child(rest)))
      .child(div().text_color(t.ansi2).child(`+${add}`)).child(div().text_color(t.ansi1).child(`−${del}`));
    const change = (id, icon, tint, title, sub, dot, click) => h_flex().id(id).gap(10).items_start().min_w(0).py(3).rounded(6)
      .cursor_pointer().hover((s) => s.bg(t.hover)).on_click(click)
      .child(svg(`mods/herdr-chat/icons/${icon}.svg`).size(15).mt(1).flex_none().text_color(tint))
      .child(v_flex().flex_1().min_w(0).gap(2).child(div().truncate().text_size(12.5).child(title)).child(sub))
      .when(Boolean(dot), (el) => el.child(div().size(7).mt(14).mr(4).flex_none().rounded(4).bg(dot)));
    const checkColor = { passed: t.done, pending: t.working, failed: t.blocked };
    const ended = { MERGED: ["Merged", t.ansi5], CLOSED: ["Closed", t.ansi1] };
    const prRow = (p, i) => {
      const [label, tint] = ended[p.d.state] ?? [null, p.d.isDraft ? t.dim : t.ansi2];
      return change(`pr-${i}`, "git-pull-request", tint, label ? div().text_color(t.muted).child(p.d.title) : p.d.title,
        lines(p.d.additions, p.d.deletions, label ? `#${p.d.number} · ${label}` : `#${p.d.number}`),
        label ? null : checkColor[checks(p.d.statusCheckRollup)], () => exec("open", [p.url]));
    };
    const kind = (d) => (d.state === "OPEN" ? (d.isDraft ? "draft" : "open") : d.state.toLowerCase());
    const KINDS = [["open", "Open", t.ansi2], ["draft", "Draft", t.dim], ["merged", "Merged", t.ansi5], ["closed", "Closed", t.ansi1]];
    const pill = (text, c) => div().flex_none().px(5).h(14).rounded(7).flex().items_center().bg(c + "26").text_color(c).text_size(10).font_semibold().child(text);
    const groups = new Map();
    prs.forEach((p, i) => { if (!groups.has(p.repo)) groups.set(p.repo, []); groups.get(p.repo).push([p, i]); });
    const group = (repo, items, gi) => {
      const id = `changes:${repo}`;
      const shut = !isOpen(id);
      const n = Object.fromEntries(KINDS.map(([k]) => [k, items.filter(([p]) => kind(p.d) === k).length]));
      const live = n.open + n.draft;
      return v_flex().w_full().gap(4)
        .child(h_flex().id(`repo-group-${gi}`).gap(10).items_start().min_w(0).py(3).rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { setShared(`herdr-chat:open:${id}`, shut); cx.notify(); })
          .child(svg(`mods/herdr-chat/icons/chevron-${shut ? "right" : "down"}.svg`).size(15).mt(1).flex_none().text_color(t.dim))
          .child(v_flex().flex_1().min_w(0).gap(3)
            .child(div().truncate().text_size(12.5).child(repo))
            .child(h_flex().gap(4).flex_wrap().children(KINDS.filter(([k]) => n[k]).map(([k, name, c]) => pill(`${n[k]} ${name}`, c)))))
          .when(live > 0, (el) => el.child(div().flex_none().mt(1).mr(4).text_size(11.5).text_color(t.dim).child(String(live)))))
        .when(!shut, (el) => el.child(v_flex().w_full().pl(12).ml(7).border_l_1().border_color(t.border).children(items.map(([p, i]) => prRow(p, i)))));
    };
    const changes = prs.length || repos.length ? section("changes", "Changes", () => body()
      .children([...groups].map(([repo, items], gi) => group(repo, items, gi)))
      .children(repos.map((r, i) => change(`repo-${i}`, "square-diff", t.dim, r.name,
        lines(r.add, r.del, `${r.files} ${r.files === 1 ? "file" : "files"}`), null,
        () => {
          setShared("changes-work:pin", { pane: a.pane ?? null, root: r.root, on: a.machine ?? null });
          run("layout.select", { stack: "panel-body", child: "changes" });
          run("layout.show", { id: "panel" });
        })))) : null;
    const count = (n) => div().text_size(12).text_color(t.dim).child(String(n));
    this.timing = Boolean(a.tasks?.some((k) => k.started));
    const tasks = a.tasks?.length ? section("running", "Running tasks", () => body().children(a.tasks.map((k) => v_flex().w_full()
      .child(row(taskIcon(k.type), k.description || k.type, h_flex().flex_none().gap(6).items_center()
        .when(Boolean(k.started), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(since(k.started))))
        .child(svg("mods/herdr-chat/icons/chevron-right.svg").size(12).text_color(t.dim)))
        .id(`task-${k.id}`).px(6).mx(-6).py(3).rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_size_change((size) => { this.rowW = size.width; })
        .tooltip("See what it's doing").on_click((_e, cx) => this.openTask(k, a, cx)))
      .when(this.pop > 0 && this.feed?.ref.id === k.id && this.feed.ref.key === a.key, (el) => el.child(this.taskPopover(t))))),
      { extra: count(a.tasks.length) }) : null;

    const mcp = a.mcp?.length ? section("signin", "Needs sign-in", () => body().children(a.mcp.map((m) => h_flex().gap(10).items_center().min_w(0).text_size(12.5)
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(m.label))
      .child(div().id(`signin-${m.name}`).flex_none().px(8).py(2).rounded(6).border_1().border_color(t.border).bg(t.raised).text_size(11.5)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click(() => { setShared("herdr-chat:signin", { key: a.key, server: m.name }); run("herdr-chat.signin"); })
        .child("Sign in"))))
      .child(div().id("mcp-manage").text_size(11.5).text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
        .on_click(() => target("herdr-chat.mcp")).child("Manage all servers…")), { extra: count(a.mcp.length) }) : null;

    const m = a.memory;
    const part = (i) => t[PARTS[i % PARTS.length]] ?? t.dim;
    const memory = a.terminal ? null : section("memory", "Memory", () => body()
      .when(!m, (el) => el.child(div().text_size(12).text_color(t.dim)
        .child(`${agent} stops after 5 idle minutes${a.backend === "claude" ? ", or sooner when other chats need room," : ""} and starts again when you open the chat.`)))
      .when(Boolean(m), (el) => el
        .child(h_flex().w_full().h(6).rounded(3).bg(t.raised).overflow_hidden()
          .children(m.parts.map((p, i) => div().h_full().flex_basis(0).flex_grow(Math.max(p.mb, 1)).bg(part(i)))))
        .children(m.parts.map((p, i) => h_flex().gap(8).items_center().text_size(12)
          .child(div().size(8).rounded(2).bg(part(i)))
          .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(p.name))
          .when(p.procs > 1, (r) => r.child(div().text_color(t.dim).child(`${p.procs} processes`)))
          .child(div().w(56).text_right().text_color(t.dim).child(size(p.mb)))))),
      { dflt: false, extra: div().id("memory-total").text_size(12).text_color(t.dim).child(m ? `${m.approx ? "≈ " : ""}${size(m.mb)}` : "Not running")
        .when(Boolean(m?.approx), (el) => el.tooltip("Counts memory that processes share in each of them, so it runs high")) });

    const todos = a.todos?.length ? section("todos", "Tasks", () => body().children(a.todos.map((td) => h_flex().gap(8).text_size(12.5)
      .child(div().w(16).text_color(td.status === "completed" ? t.done : td.status === "in_progress" ? t.working : t.dim)
        .child(td.status === "completed" ? "✓" : td.status === "in_progress" ? "◐" : "○"))
      .child(div().flex_1().text_color(td.status === "completed" ? t.dim : t.foreground).child(td.content)))),
      { extra: count(`${a.todos.filter((td) => td.status === "completed").length}/${a.todos.length}`) }) : null;

    const g = a.goal;
    const goal = g ? section("goal", "Goal", () => body()
      .child(div().text_size(12.5).text_color(g.status === "active" ? t.foreground : t.muted).child(g.objective))
      .when(Boolean(g.tokenBudget), (el) => el.child(h_flex().w_full().h(6).rounded(3).bg(t.raised).overflow_hidden()
        .child(div().h_full().bg(t.working).w(`${Math.min(100, Math.round((g.tokensUsed / g.tokenBudget) * 100))}%`))))
      .child(div().text_size(12).text_color(t.dim).child(`${fmt(g.tokensUsed)} tokens${g.tokenBudget ? ` of ${fmt(g.tokenBudget)}` : ""} · /goal pause, resume or clear`)),
      { extra: div().text_size(12).text_color(g.status === "active" ? t.working : t.dim).child(g.status) }) : null;

    const td = a.turnDiff;
    const turn = td?.files?.length ? section("turn", "Changed this turn", () => body().children(td.files.map((f, i) => h_flex().id(`turn-${i}`).gap(10).items_center().min_w(0).text_size(12.5).py(2).rounded(6)
      .cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(f.path)
      .on_click((_e, cx) => openFile(cx, f.path, a.machine ?? null, { beside: a.pane ?? null }))
      .child(div().flex_1().min_w(0).truncate().child(f.path.split("/").pop()))
      .when(f.add > 0, (el) => el.child(div().text_size(11.5).text_color(t.ansi2).child(`+${f.add}`)))
      .when(f.del > 0, (el) => el.child(div().text_size(11.5).text_color(t.ansi1).child(`-${f.del}`))))),
      { extra: div().text_size(12).text_color(t.dim).child(`+${td.add} -${td.del}`) }) : null;

    const sent = a.key && !a.terminal ? this.sent(a) : [];
    const live = shared("handoffs") ?? [];
    const ago = (iso) => {
      const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
      return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
    };
    const stateOf = (h, l) => l?.status === "blocked" ? ["Needs you", t.blocked]
      : l?.status === "working" ? ["Working…", t.working]
      : h.status === "done" ? ["✓ Done", kindColor(h)]
      : h.status === "failed" ? ["✗ Failed", t.ansi1]
      : h.last?.result === "blocked" ? ["Asks this chat", t.blocked]
      : h.status === "held" ? ["Held for approval", t.blocked]
      : !h.replies ? ["No reply yet", t.dim] : ["Idle", t.dim];
    const running = sent.filter((h) => !["done", "failed", "rejected", "closed", "archived"].includes(h.status)).length;
    const workers = sent.length ? section("handoffs", "Handoffs", () => body().children(sent.map((h, i) => {
      const l = live.find((x) => x.id === h.id);
      const [label, c] = stateOf(h, l);
      const target = l ?? { key: `handoff:${h.id}`, machine: machines().some((m) => m.name === h.to) ? h.to : null, kind: h.kind };
      return v_flex().id(`sent-${i}`).gap(2).px(6).py(4).rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click(() => openHandoff(target, a.pane ?? null))
        .child(h_flex().gap(8).items_center().min_w(0).text_size(12.5)
          .child(div().flex_none().size(7).rounded(4).bg(kindColor(h)))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(h.title || h.id))
          .child(div().flex_none().text_size(11).text_color(machineColor(h.to) ?? t.dim).child(h.to))
          .child(div().flex_none().text_size(11.5).text_color(c).child(label)))
        .child(h_flex().gap(6).min_w(0).pl(15).text_size(11.5).text_color(t.dim)
          .child(div().flex_none().child(ago(h.at)))
          .when(h.quiet && !l?.status?.match(/working|blocked/), (el) => el.child(div().id(`quiet-${i}`).flex_none().text_color(t.blocked).tooltip("No word from it for over an hour").child("· quiet")))
          .child(div().flex_1().min_w(0).truncate().child(h.last ? `· ${h.last.text}` : "· waiting for its first reply")));
    })), { extra: div().text_size(12).text_color(t.dim).child(running ? `${running} open of ${sent.length}` : String(sent.length)) }) : null;

    return root.child(env).when(Boolean(workers), (el) => el.child(workers)).when(Boolean(goal), (el) => el.child(goal)).when(Boolean(turn), (el) => el.child(turn)).when(Boolean(todos), (el) => el.child(todos)).child(ctx).when(Boolean(memory), (el) => el.child(memory)).child(outputs).when(Boolean(related), (el) => el.child(related)).when(Boolean(mcp), (el) => el.child(mcp))
      .when(Boolean(changes), (el) => el.child(changes)).when(Boolean(tasks), (el) => el.child(tasks));
  }
}
