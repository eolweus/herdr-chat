import { div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { panes, run, settings, spaces, theme } from "herdr";
import { CodeCache, markdown } from "./markdown.js";
import { curlConfig, curlGet, curlPost, endpoint } from "./engine.js";
import { machineColor } from "./composer.js";
import { spinner } from "./spin.js";

const POLL_MS = 1000;
const ends = new Map();

async function end(machine, engine) {
  const k = `${machine ?? ""}|${engine ?? ""}`;
  if (!ends.has(k)) {
    const e = await endpoint(machine, engine);
    ends.set(k, { url: e.url.replace(/^ws/, "http").replace(/\/+$/, ""), conf: await curlConfig(machine, e.token) });
  }
  return ends.get(k);
}

export const taskIcon = (type = "") => (type.includes("agent") ? "bot" : type === "mcp_task" ? "server" : "terminal");
const kindOf = (type = "") => (type.includes("agent") ? "Agent" : type === "mcp_task" ? "MCP task" : type.includes("workflow") ? "Workflow" : type.includes("monitor") ? "Monitor" : "Shell");
export const since = (at) => {
  const sec = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}m`;
  return `${Math.floor(sec / 86400)}d ${Math.floor((sec % 86400) / 3600)}h`;
};
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const posted = (at) => {
  if (Date.now() - at < 7 * 86400000) return since(at);
  const d = new Date(at), year = d.getFullYear();
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year === new Date().getFullYear() ? "" : ` ${year}`}`;
};
export const ago = (at) => {
  const min = Math.floor((Date.now() - at) / 60000);
  return min < 1 ? "just now" : min < 60 ? `${min}m ago` : `${Math.floor(min / 60)}h ago`;
};
const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const clean = (s) => String(s ?? "").replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
  .split("\n").map((l) => l.slice(l.lastIndexOf("\r", l.length - 2) + 1)).join("\n");

function dot(status, t) {
  if (status === "running") return div().w(14).flex_none().text_size(11).text_color(t.working).child(spinner());
  return div().w(14).flex_none().text_size(9).text_color(status === "error" ? t.blocked : t.done).child("●");
}

// One background task of a chat, polled from its engine: ref is { key, id, type, description, machine, engine }.
export class TaskFeed {
  constructor(ref) {
    this.ref = ref;
    this.data = null;
    this.error = null;
    this.sig = "";
    this.scroll = ScrollHandle.new();
    this.codes = new CodeCache();
    this.stick = true;
  }

  // Whether what's shown changed.
  async poll() {
    if (this.busy) return false;
    this.busy = true;
    let data = null, error = null;
    try {
      const e = await end(this.ref.machine ?? null, this.ref.engine);
      const q = `key=${encodeURIComponent(this.ref.key)}&id=${encodeURIComponent(this.ref.id)}&type=${encodeURIComponent(this.ref.type ?? "")}`;
      const r = await curlGet(e, `/api/task?${q}`);
      const body = JSON.parse(r.body || "{}");
      if (r.status === 200) data = body;
      else error = body.error ?? `HTTP ${r.status}`;
    } catch (e) {
      error = `Couldn't reach the chat engine (${e?.message ?? e})`;
    }
    this.busy = false;
    // An ended agent or a closed chat keeps what it last showed.
    if (this.data && (error || (data?.kind === "none" && this.data.kind !== "none"))) { data = { ...this.data, task: null }; error = null; }
    const sig = JSON.stringify([data, error]);
    if (sig === this.sig) return false;
    const s = this.scroll;
    this.stick = !this.data || s.offset().y + s.viewport_size().height >= s.content_size().height - 24;
    this.sig = sig;
    if (!data?.task) this.stopping = false;
    this.data = data;
    this.error = error;
    if (this.stick) s.scroll_to_item(1);
    return true;
  }

  // "Stopping…" holds until a poll finds the task gone; the poll timers redraw then.
  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.stopError = null;
    try {
      const e = await end(this.ref.machine ?? null, this.ref.engine);
      const r = await curlPost(e, "/api/task/stop", { key: this.ref.key, id: this.ref.id });
      const err = JSON.parse(r.body || "{}").error;
      if (r.status === 404 && err === "not found") throw new Error("this engine predates Stop; restart it");
      if (r.status !== 200) throw new Error(err ?? `HTTP ${r.status}`);
    } catch (e) {
      this.stopping = false;
      this.stopError = `Couldn't stop it: ${e?.message ?? e}`;
      this.sig = "";
    }
  }

  running() {
    return Boolean(this.data?.task);
  }
}

export function taskHead(feed, t, buttons) {
  const r = feed.ref;
  const live = feed.running();
  const started = feed.data?.task?.started ?? r.started;
  const state = feed.data ? (live ? (started ? `running for ${since(started)}` : "running") : "ended") : null;
  const sub = [kindOf(r.type), r.machine ?? null, state].filter(Boolean).join(" · ");
  return h_flex().gap(10).items_center().min_w(0).px(14).py(10).border_b_1().border_color(t.border)
    .child(svg(`mods/herdr-chat/icons/${taskIcon(r.type)}.svg`).size(16).flex_none().text_color(t.dim))
    .child(v_flex().flex_1().min_w(0)
      .child(div().truncate().text_size(13).font_semibold().text_color(t.foreground).child(r.description || kindOf(r.type)))
      .child(h_flex().gap(6).items_center().text_size(11.5).text_color(t.dim)
        .when(live, (el) => el.child(div().text_color(t.working).child(spinner())))
        .when(Boolean(machineColor(r.machine)), (el) => el.child(div().size(7).rounded(4).bg(machineColor(r.machine))))
        .child(div().truncate().child(sub))
        .when(Boolean(feed.stopError), (el) => el.child(div().truncate().text_color(t.blocked).child(feed.stopError)))))
    .when(live, (el) => el.child(headButton(`task-stop-${r.id}`, feed.stopping ? "Stopping…" : "Stop", t, (_e, cx) => { feed.stop(); cx.notify(); }, { icon: "square", danger: true })))
    .children(buttons);
}

export function headButton(id, label, t, fn, { icon, primary, danger } = {}) {
  return h_flex().id(id).flex_none().gap(6).items_center().px(10).h(26).rounded(7).cursor_pointer().text_size(12)
    .border_1().border_color(primary ? t.accent : t.border).bg(primary ? t.accent : t.raised).text_color(primary ? t.solid_foreground : danger ? t.blocked : t.foreground)
    .hover((s) => s.opacity(0.85)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((e, cx) => { cx.stop_propagation(); fn(e, cx); })
    .when(Boolean(icon), (el) => el.child(svg(`mods/herdr-chat/icons/${icon}.svg`).size(13)))
    .child(label);
}

// The scrolling body: a shell's output, or the subagent's conversation. Its second child is what scroll_to_item(1) reveals.
export function taskBody(feed, t, { size = 13.5 } = {}) {
  const d = feed.data;
  const note = (text) => div().py(12).text_size(12.5).text_color(t.dim).child(text);
  let content;
  if (!d) content = note(feed.error ?? "Loading…");
  else if (d.kind === "log") {
    const out = clean(d.output).replace(/\n+$/, "");
    content = v_flex().gap(8)
      .when(Boolean(d.command), (el) => el.child(commandBox(d.command, t)))
      .when(Boolean(d.truncated), (el) => el.child(div().text_size(11).text_color(t.dim).child(`Last 8 KB of ${kb(d.total)}`)))
      .child(out ? div().font_family(settings().font_family).text_size(12).text_color(t.foreground).child(out) : note(/(^|[\s;&|])1?>>?\s*[^\s&]/.test(d.command ?? "") ? "No output yet. The command writes its output to a file." : "No output yet"));
  } else if (d.kind === "agent") {
    content = v_flex().gap(10).children(d.items.map((i, n) => {
      if (i.kind === "user") return div().px(12).py(8).rounded(10).bg(t.surface).border_1().border_color(t.border).text_size(12.5).text_color(t.muted)
        .child(n === 0 ? i.text.slice(0, 1500) : i.text.slice(0, 600));
      if (i.kind === "text") return markdown(`task-${feed.ref.id}-${i.id}`, i.text || " ", t, feed.codes, { size });
      return h_flex().gap(8).items_center().min_w(0).text_size(12.5)
        .child(dot(i.status, t))
        .child(div().flex_none().font_semibold().child(i.verb))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(i.meta ?? ""));
    }))
      .when(!d.items.length, (el) => el.child(note("The agent hasn't written anything yet")));
  } else if (d.command) content = v_flex().gap(8).child(commandBox(d.command, t)).child(note(feed.running() ? "Its output isn't available here; it's still running." : "Nothing more to show for this task."));
  else content = note(feed.running() ? "This kind of task has no output to show; it's still running." : "Nothing to show for this task.");
  return v_flex().id(`task-body-${feed.ref.id}`).flex_1().min_h(0).overflow_y_scrollbar().track_scroll(feed.scroll).px(14).py(12)
    .child(content).child(div().h(1).flex_none());
}

function commandBox(command, t) {
  return div().px(12).py(8).rounded(10).bg(t.surface).border_1().border_color(t.border)
    .font_family(settings().font_family).text_size(12).text_color(t.muted).child(`$ ${command.slice(0, 3000)}`);
}

// In the chat's own space, beside the chat's tab.
export function openTaskTab(ref, chatPane) {
  const tab = chatPane && panes().find((p) => p.pane === chatPane)?.tab;
  const space = tab ? spaces().find((s) => s.tabs.some((x) => x.id === tab))?.id : null;
  run("tab.new", { mod: "herdr-chat", props: { task: ref, ...(ref.engine ? { engine: ref.engine } : {}) }, name: ref.description || kindOf(ref.type), ...(space ? { space } : {}) });
}

// A whole tab for one task, from the panel's "Open in tab".
export class TaskView {
  constructor(p, cx) {
    this.cx = cx;
    this.feed = new TaskFeed(p.task);
    // Each tick redraws with the timer's own cx; init's is gone by then.
    cx.timer.after(0, async (cx) => { if (await this.feed.poll()) cx.notify(); });
    cx.timer.every(POLL_MS, async (cx) => { if (await this.feed.poll()) cx.notify(); });
  }

  render() {
    const t = theme();
    return v_flex().id("task-view").size_full().bg(t.background).text_color(t.foreground)
      .child(taskHead(this.feed, t, []))
      .child(h_flex().flex_1().min_h(0).justify_center().child(v_flex().h_full().w_full().max_w(900).child(taskBody(this.feed, t))));
  }
}

export const TASK_POLL_MS = POLL_MS;
