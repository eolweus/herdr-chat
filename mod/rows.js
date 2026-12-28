import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Input } from "gpui-base";
import { markdown, codeBlock, diffBlock } from "./markdown.js";
import { plainText } from "./plain.js";
import { quoteBlock, splitQuotes } from "./quote.js";
import { refPills, userText } from "./refs.js";
import { stripTabDocs } from "./tabdocs.js";
import { referencesRow } from "./docmark.js";
import { boardRow, boardWake, chatMessage, handoffReport, kickoff, kickoffRow, messageRow, reportRow } from "./handoff.js";
import { spinner } from "./spin.js";

const DIFF_TOOLS = ["Edit", "MultiEdit", "Write"];
const QUIET_TOOLS = ["Edit", "MultiEdit", "Write", "Read", "NotebookEdit", "TodoWrite"];


export const seconds = (ms) => (ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`);

// "6 min ago", "2 days ago", "1 week ago".
export function ago(at) {
  const s = Math.max(0, (Date.now() - at) / 1000);
  const n = (v, unit) => `${v} ${unit}${v === 1 ? "" : "s"} ago`;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return n(Math.floor(s / 3600), "hour");
  if (s < 604800) return n(Math.floor(s / 86400), "day");
  if (s < 2629800) return n(Math.floor(s / 604800), "week");
  if (s < 31557600) return n(Math.floor(s / 2629800), "month");
  return n(Math.floor(s / 31557600), "year");
}

const thought = (i) => (i?.tokens ? ` · ${i.tokens >= 1000 ? `${(i.tokens / 1000).toFixed(1)}k` : i.tokens} tokens` : "");

const row = () => v_flex().w_full().px(22).py(5);

const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

const label = (item) => (item.status === "running" && item.progress?.description) || item.meta;
const elapsed = (item) => (item.status === "running" && item.progress?.at ? clock(Date.now() - item.progress.at) : null);

function dot(status, t) {
  if (status === "running") return div().w(14).text_size(11).text_color(t.working).child(spinner());
  if (status === "waiting") return div().w(14).text_size(11).text_color(t.accent).child("●");
  if (status === "skipped") return div().w(14).text_size(9).text_color(t.dim).child("○");
  return div().w(14).text_size(9).text_color(status === "error" ? t.blocked : t.done).child("●");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function iconButton(id, icon, tip, t, onClick, on) {
  return div().id(id).size(26).flex().items_center().justify_center().rounded(6).cursor_pointer()
    .text_color(on ? t.done : t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
    .tooltip(tip).on_click(onClick).child(svg(`mods/herdr-chat/icons/${icon}.svg`).size(14));
}

// Shown under the message the pointer is on; the row keeps its height so nothing jumps.
function messageActions(item, t, view) {
  const saved = UUID.test(item.id) && Boolean(view.state.session) && view.has("rewind");
  const idle = !view.state.busy && !view.pending();
  return h_flex().h(26).mt(4).gap(2).items_center().justify_end()
    .when(view.hoverUser === item.id, (el) => el
      .when(saved, (el) => el.child(iconButton(`fork-${item.id}`, "split", "Fork from here: a new chat beside this one, from just before this message", t, (_e, cx) => view.fork(item, cx))))
      .when(saved && idle, (el) => el
        .child(iconButton(`rewind-${item.id}`, "rotate-ccw", "Rewind: remove this message and everything after it, and put it back in the box", t, (_e, cx) => view.askRewind(item, cx))))
      .when(Boolean(item.text), (el) => el.child(iconButton(`quoteu-${item.id}`, "text-quote", "Quote in your next message", t, (_e, cx) => view.addQuote(splitQuotes(item.text).body, cx))))
      .when(Boolean(item.text), (el) => el.child(iconButton(`copyu-${item.id}`, "copy", view.copied === item.id ? "Copied" : "Copy", t,
        (_e, cx) => view.copyText(item.id, item.text, cx), view.copied === item.id))));
}

function rewindConfirm(c, t, view) {
  const files = c.files;
  const btn = (id, label, primary, onClick) => div().id(id).px(10).py(4).rounded(7).text_size(12).cursor_pointer()
    .bg(primary ? t.foreground : t.raised).text_color(primary ? t.background : t.foreground).border_1().border_color(primary ? t.foreground : t.border)
    .hover((s) => s.opacity(0.85)).on_click(onClick).child(label);
  return v_flex().mt(6).gap(8).max_w(420).px(12).py(10).rounded(10).border_1().border_color(t.border).bg(t.surface).text_size(12.5)
    .child(div().child("Rewind to before this message? It and everything after it are removed, and it goes back in the box."))
    .child(files === undefined ? div().text_color(t.dim).child("Checking changed files…")
      : files === null ? div().text_color(t.dim).child("Files can't be put back for this message; they stay as they are.")
      : !files.length ? div().text_color(t.dim).child("No file edits to put back. Changes made by shell commands aren't tracked.")
      : h_flex().id("rewind-files").gap(8).items_center().cursor_pointer().on_click((_e, cx) => { c.restore = !c.restore; cx.notify(); })
        .child(div().child(c.restore ? "☑" : "☐"))
        .child(div().child(`Also put back ${files.length === 1 ? "1 changed file" : `${files.length} changed files`}`))
        .tooltip(files.join("\n")))
    .when(Boolean(files && c.skipped), (el) => el.child(div().text_color(t.dim)
      .child(`${c.skipped === 1 ? "1 file stays" : `${c.skipped} files stay`} as ${c.skipped === 1 ? "it is" : "they are"}: ${c.skipped === 1 ? "its" : "their"} backup failed.`)))
    .child(h_flex().gap(8).justify_end()
      .child(btn("rewind-cancel", "Cancel", false, (_e, cx) => { view.confirm = null; cx.notify(); }))
      .child(btn("rewind-go", "Rewind", true, (_e, cx) => view.rewind(cx))));
}

const AGENT_MSG = /<agent-message from="([^"]*)">\n?([\s\S]*?)(?:<\/agent-message>|$)/g;

export function agentMessages(text) {
  if (!text?.includes("<agent-message from=")) return null;
  return [...text.matchAll(AGENT_MSG)].map(([, from, raw]) => {
    const handback = raw.startsWith("[Subagent hand-back]");
    const follows = raw.indexOf("follows:\n");
    const body = (handback && follows >= 0 ? raw.slice(follows + 9) : raw).replace(/^ {2}/gm, "").trim();
    const first = body.split("\n").find((l) => l.trim()) ?? "";
    const rest = /^#/.test(first) ? body.slice(body.indexOf(first) + first.length).trim() : body;
    return { from, body: rest, label: handback ? "Subagent reported back" : "Agent sent a message", title: first.replace(/^#+\s*|[*`_]/g, "").trim() };
  });
}

function agentRow(item, msgs, t, view) {
  return row().py(4).gap(4).children(msgs.map((m, i) => {
    const id = `${item.id}:agent${i}`;
    const open = view.expanded.has(id);
    return v_flex().w_full()
      .child(h_flex().id(`agent-${id}`).gap(8).items_center().text_size(13).min_w(0).cursor_pointer()
        .on_click((_e, cx) => view.toggle(id, cx))
        .child(div().w(14).flex_none().text_color(t.accent).child("↩"))
        .child(div().flex_none().font_semibold().text_color(t.foreground).child(m.label))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(m.title))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(open ? "▾" : "▸")))
      .when(open, (el) => el.child(div().mt(6).ml(22).pl(12).border_l_2().border_color(t.border)
        .child(markdown(id, m.body || " ", t, view.codes, { onSelect: view.onSelect, links: view.links, onLink: (href, cx) => view.openLink(href, cx), onCopy: (cid, code, cx) => view.copyText(cid, code, cx), copied: view.copied }))));
  }));
}

export function userRow(item, t, view) {
  const msgs = agentMessages(item.text);
  if (msgs?.length) return agentRow(item, msgs, t, view);
  const k = kickoff(item);
  if (k) return row().items_end().pt(10).pb(2).child(kickoffRow(item, k, t, view));
  const r = handoffReport(item);
  if (r) return row().items_end().pt(10).pb(2).child(reportRow(item, r, t, view));
  const b = boardWake(item);
  if (b) return row().items_end().pt(10).pb(2).child(boardRow(item, b, t, view));
  const dm = chatMessage(item);
  if (dm) return row().items_end().pt(10).pb(2).child(messageRow(item, dm, t, view));
  const c = view.confirm?.id === item.id ? view.confirm : null;
  const { quotes, body: full } = splitQuotes(item.text);
  const body = stripTabDocs(full);
  return row().id(`user-${item.id}`).items_end().pt(10).pb(2)
    .on_hover((hovered, cx) => view.hoverRow(item.id, hovered, cx))
    .child(
    v_flex().max_w(600).gap(8).px(14).py(10).rounded(16).bg(t.raised)
      .when(view.find.open && view.find.current()?.id === item.id, (el) => el.border_2().border_color(t.accent))
      .when(item.images.length > 0, (el) => el.child(h_flex().gap(6).flex_wrap()
        .children(item.images.map((_, i) => {
          const path = view.imagePath(item.id, i);
          const all = item.images.map((_, j) => view.imagePath(item.id, j)).filter(Boolean);
          return path
            ? div().id(`uimg-${item.id}-${i}`).w(160).h(100).rounded(8).overflow_hidden().border_1().border_color(t.border).cursor_pointer()
              .on_click(() => view.viewImages(all, all.indexOf(path))).child(image(path).size_full())
            : div().w(160).h(100).rounded(8).bg(t.surface);
        }))))
      .children(quotes.map((q, i) => quoteBlock(`uquote-${item.id}-${i}`, q, t, { onSelect: view.onSelect })))
      .when(Boolean(body), (el) => el.child(view.find.userBody(item.id, body, t) ?? userText(`utext-${item.id}`, body, view.onSelect)))
      .children([refPills(full, t, `ref-${item.id}`)].filter(Boolean)))
    .child(c ? rewindConfirm(c, t, view) : messageActions(item, t, view));
}

export function textRow(item, t, view) {
  return row().py(8).child(markdown(item.id, item.text || " ", t, view.codes, { onRun: (id, code, terminal, cx) => view.runCommand(id, code, terminal, cx), runs: view.runs, links: view.links, onLink: (href, cx) => view.openLink(href, cx), onSelect: view.onSelect, highlight: (key) => view.find.ranges(key, t), onCopy: (id, code, cx) => view.copyText(id, code, cx), copied: view.copied }))
    .when(Boolean(item.aborted), (el) => el.child(div().mt(4).text_size(11.5).text_color(t.dim).child("Reply cut off")));
}

export function thinkingRow(item, t, view) {
  const open = view.expanded.has(item.id);
  const label = (item.streaming ? "Thinking" : item.ms ? `Thought for ${seconds(item.ms)}` : "Thought") + thought(item);
  return row().child(
    h_flex().id(`think-${item.id}`).gap(6).items_center().text_size(12.5).text_color(t.dim)
      .when(Boolean(item.text), (el) => el.cursor_pointer().hover((s) => s.text_color(t.muted)).on_click((_e, cx) => view.toggle(item.id, cx)))
      .child(div().child(label))
      .when(item.streaming, (el) => el.child(div().frames(["·  ", "·· ", "···"], 300)))
      .when(Boolean(item.text) && !item.streaming, (el) => el.child(div().child(open ? "▾" : "▸"))))
    .when(open && Boolean(item.text), (el) => el.child(
      div().mt(6).pl(12).border_l_2().border_color(t.border)
        .child(plainText(`thought-${item.id}`, item.text, { size: 12.5, color: t.muted, onSelect: view.onSelect }))));
}

function stopButton(item, t, view) {
  if (item?.status !== "running" || item.name !== "Bash" || !view.has("stopTool")) return div();
  return div().id(`stop-${item.id}`).flex_none().px(8).py(1).rounded(6).border_1().border_color(t.border).text_size(11.5).text_color(t.muted)
    .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.blocked)).tooltip("Stop this command; Claude carries on and sees it as stopped")
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { cx.stop_propagation(); view.send({ type: "stop_tool", item: item.id }); })
    .child("Stop");
}

const TASK = {
  running: ["running", "Running in background"],
  completed: ["ok", "Finished in background"],
  failed: ["error", "Failed in background"],
  stopped: ["error", "Stopped"],
};

// A tool call its MCP server took into the background: its status line now, the files it returned when done.
function taskRow(item, t, view) {
  const [status, verb] = TASK[item.task.status] ?? TASK.running;
  const files = item.task.files ?? [];
  return row().py(3).gap(4)
    .child(h_flex().gap(8).items_center().text_size(13).min_w(0)
      .child(dot(status, t))
      .child(div().flex_none().font_semibold().text_color(t.foreground).child(verb))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(item.meta)))
    .when(Boolean(item.task.line), (el) => el.child(div().ml(22).text_size(12.5).truncate()
      .text_color(item.task.status === "failed" ? t.blocked : t.dim).child(item.task.line)))
    .when(files.length > 0, (el) => el.child(h_flex().ml(22).gap(6).flex_wrap().children(files.map((f, i) =>
      h_flex().id(`res-${item.id}-${i}`).gap(6).px(8).py(3).rounded(6).items_center().cursor_pointer()
        .border_1().border_color(t.border).bg(t.surface).hover((s) => s.bg(t.hover))
        .tooltip(f.uri).on_click((_e, cx) => view.openResource(f, cx))
        .child(svg("mods/herdr-chat/icons/file.svg").size(13).text_color(t.dim))
        .child(div().text_size(12.5).child(f.title || f.name))))));
}

// Never ran, so nothing to open: the CLI held it back when the turn paused, and Claude decides again after.
function skippedRow(item, t) {
  return row().py(3).opacity(0.55).child(
    h_flex().gap(8).items_center().text_size(13).min_w(0)
      .child(dot("skipped", t))
      .child(div().flex_none().font_semibold().text_color(t.muted).child(item.verb))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(item.meta ? `${item.meta} · ${item.result}` : item.result)));
}

export function toolRow(item, t, view, children) {
  if (item.task) return taskRow(item, t, view);
  if (item.status === "skipped") return skippedRow(item, t);
  const open = view.expanded.has(item.id);
  const showResult = Boolean(item.result) && (item.status === "error" || !QUIET_TOOLS.includes(item.name));
  const canOpen = Boolean(item.detail || showResult || item.images?.length || children.length);
  const running = item.status === "running" && children.length;
  const latest = running ? children.at(-1) : null;
  return row().py(3).child(
    h_flex().id(`tool-${item.id}`).gap(8).items_center().text_size(13).min_w(0)
      .when(canOpen, (el) => el.cursor_pointer().on_click((_e, cx) => view.toggle(item.id, cx)))
      .child(dot(item.status, t))
      .child(div().flex_none().font_semibold().text_color(t.foreground).child(item.verb))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted)
        .child(latest ? `${label(item)} · ${latest.verb} ${latest.meta}` : label(item)))
      .when(Boolean(children.length), (el) => el.child(div().flex_none().text_size(12).text_color(t.dim).child(`${children.length} tools`)))
      .when(Boolean(elapsed(item)), (el) => el.child(div().flex_none().text_size(12).text_color(t.dim).child(elapsed(item))))
      .child(stopButton(item, t, view))
      .when(canOpen, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(open ? "▾" : "▸"))))
    .when(open, (el) => el.child(v_flex().mt(6).ml(22).gap(6)
      .when(Boolean(item.detail), (el) => {
        if (DIFF_TOOLS.includes(item.name)) return el.child(diffBlock(item.id, item.detail, t, view.mono, { onSelect: view.onSelect }));
        const state = view.codes.peek(`detail:${item.id}`);
        return el.child(state ? codeBlock(state, item.detail, t, { maxLines: 30, id: `detail-${item.id}`, onSelect: view.onSelect, onCopy: (id, code, cx) => view.copyText(id, code, cx), copied: view.copied }) : div());
      })
      .when(Boolean(children.length), (el) => el.child(v_flex().gap(2).children(children.map((c) =>
        h_flex().gap(8).items_center().text_size(12.5).child(dot(c.status, t))
          .child(div().font_semibold().child(c.verb))
          .child(div().truncate().text_color(t.muted).child(c.meta))))))
      .when(showResult, (el) => el.child(
        div().max_h(260).overflow_hidden().px(10).py(8).rounded(8).bg(t.surface).border_1().border_color(t.border)
          .child(plainText(`result-${item.id}`, clipLines(item.result, 14).slice(0, 8000),
            { size: 12, color: item.status === "error" ? t.blocked : t.muted, font: view.mono, onSelect: view.onSelect }))))
      .when(Boolean(item.images?.length), (el) => el.child(h_flex().gap(6).children((item.images ?? []).map((_, i) => {
        const path = view.imagePath(item.id, i);
        return path
          ? div().id(`timg-${item.id}-${i}`).w(240).h(150).rounded(8).overflow_hidden().border_1().border_color(t.border).cursor_pointer()
            .on_click(() => view.viewTools([{ id: item.id, i, path }], 0)).child(image(path).size_full())
          : div().w(240).h(150).rounded(8).bg(t.surface);
      }))))));
}

function clipLines(text, n) {
  const lines = text.split("\n");
  return lines.length > n ? [...lines.slice(0, n), `… ${lines.length - n} more lines`].join("\n") : text;
}

export function noticeRow(item, t, view) {
  const color = item.level === "error" ? t.blocked : item.level === "warning" ? t.working : t.dim;
  return row().items_center().py(6).child(plainText(`notice-${item.id}`, item.text, { size: 12, color, onSelect: view.onSelect }));
}

export function endRow(item, t, view) {
  const copied = view.copied === item.id;
  // Laid out always and only faded in, so hovering never changes the row's height.
  const shown = view.hoverEnd === item.id || copied;
  const reply = Boolean(view.replyFor(item.id));
  return row().pb(8).child(h_flex().gap(2).items_center().text_size(11.5).opacity(shown ? 1 : 0)
    .when(reply, (el) => el
      .child(iconButton(`copy-${item.id}`, copied ? "check" : "copy", copied ? "Copied" : "Copy this reply", t, (_e, cx) => view.copyReply(item.id, cx), copied))
      .child(iconButton(`aside-${item.id}`, "message-circle-question", "Ask about this reply in a side chat", t,
        (_e, cx) => view.side.quote(view.replyFor(item.id), cx))))
    .child(div().ml(reply ? 6 : 0).text_color(item.error ? t.blocked : t.dim).child(item.error ? `Stopped: ${item.error}` : item.ms ? `Done in ${seconds(item.ms)}` : "Done"))
    .when(Boolean(item.at), (el) => el.child(div().id(`at-${item.id}`).ml(8).text_color(t.dim).tooltip(new Date(item.at).toLocaleString()).child(ago(item.at)))))
    .children(referencesRow(view.docRefsFor(item.id), t, view))
    .children(view.authFor(item.id).map((m) => signInRow(m, t, view)));
}

export function signInRow(m, t, view) {
  const auth = view.auth?.server === m.name ? view.auth : null;
  return v_flex().w_full().mt(8).gap(8).p(12).rounded(10).border_1().border_color(t.border).bg(t.surface)
    .child(h_flex().gap(10).items_center()
      .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground)
        .child(auth?.url ? `Finish signing in to ${m.label} in your browser, then ask again.` : `${m.label} needs you to sign in before Claude can use it.`))
      .child(div().id(`signin-${m.name}`).flex_none().px(12).py(5).rounded(7).cursor_pointer().text_size(12.5)
        .bg(t.solid).text_color(t.solid_foreground).hover((s) => s.opacity(0.85))
        .on_click((_e, cx) => { view.signIn(m.name); cx.notify(); })
        .child(auth ? (auth.url ? "Open again" : "Opening…") : `Sign in to ${m.label}`)))
    .when(Boolean(auth?.input), (el) => el.child(h_flex().h(30).px(10).items_center().rounded(7).border_1().border_color(t.border).bg(t.background)
      .child(Input.new(auth.input).flex_1().text_size(12.5))));
}

const base = (path) => path.split("/").pop();

function diffCount(detail) {
  const lines = (detail ?? "").split("\n");
  return { add: lines.filter((l) => l.startsWith("+")).length, del: lines.filter((l) => l.startsWith("-")).length };
}

const plural = (n, one, many) => (n === 1 ? one : `${n} ${many}`);

// "Ran 2 commands, read notes.txt, edited main.js +3 -1": counts per kind of tool, in order of first use.
export function summarize(tools) {
  const kinds = new Map();
  const add = (key, tool) => { if (!kinds.has(key)) kinds.set(key, []); kinds.get(key).push(tool); };
  for (const tool of tools) {
    const n = tool.name;
    if (n === "Bash") add("bash", tool);
    else if (n === "Read") add("read", tool);
    else if (n === "Edit" || n === "MultiEdit" || n === "NotebookEdit") add("edit", tool);
    else if (n === "Write") add("write", tool);
    else if (n === "Grep" || n === "Glob") add("search", tool);
    else if (n === "WebFetch") add("fetch", tool);
    else if (n === "WebSearch") add("web", tool);
    else if (n === "Task" || n === "Agent") add("agent", tool);
    else if (n === "TodoWrite") add("todo", tool);
    else if (n === "ToolSearch") add("toolsearch", tool);
    else if (n === "Skill") add("skill", tool);
    else if (/^mcp__(.*playwright.*__browser_|claude-in-chrome__)/.test(n)) add("browser", tool);
    else if (n.startsWith("mcp__")) add(`mcp:${n.split("__")[1]}`, tool);
    else add(`other:${n}`, tool);
  }
  const parts = [];
  for (const [key, list] of kinds) {
    const c = list.length;
    const files = [...new Set(list.map((t) => base(t.meta)))];
    const stat = list.reduce((s, t) => { const d = diffCount(t.detail); return { add: s.add + d.add, del: s.del + d.del }; }, { add: 0, del: 0 });
    switch (key) {
      case "bash": parts.push({ text: `ran ${plural(c, "a command", "commands")}` }); break;
      case "read": parts.push({ text: files.length === 1 ? "read" : `read ${files.length} files`, file: files.length === 1 ? files[0] : null }); break;
      case "edit": parts.push({ text: files.length === 1 ? "edited" : `edited ${files.length} files`, file: files.length === 1 ? files[0] : null, ...stat }); break;
      case "write": parts.push({ text: files.length === 1 ? "created" : `created ${files.length} files`, file: files.length === 1 ? files[0] : null, add: stat.add }); break;
      case "search": parts.push({ text: `searched${c > 1 ? ` ${c} times` : ""}` }); break;
      case "fetch": parts.push({ text: `fetched ${plural(c, "a page", "pages")}` }); break;
      case "web": parts.push({ text: "searched the web" }); break;
      case "agent": parts.push({ text: `ran ${plural(c, "an agent", "agents")}` }); break;
      case "todo": parts.push({ text: "updated todos" }); break;
      case "toolsearch": parts.push({ text: "loaded tools" }); break;
      case "browser": parts.push({ text: "used the browser" }); break;
      case "skill": parts.push({ text: `used ${c === 1 ? `the ${list[0].meta} skill` : `${c} skills`}` }); break;
      default:
        if (key.startsWith("mcp:")) parts.push({ text: `used ${key.slice(4)}${c > 1 ? ` ${c} times` : ""}` });
        else parts.push({ text: `used ${key.slice(6)}${c > 1 ? ` ${c} times` : ""}` });
    }
  }
  if (parts.length) parts[0].text = parts[0].text[0].toUpperCase() + parts[0].text.slice(1);
  return parts;
}

export function groupRow(group, t, view, children) {
  const open = view.expanded.has(group.id);
  const all = group.items.filter((i) => i.kind === "tool");
  const tools = all.filter((i) => i.status !== "skipped");
  const skipped = all.length - tools.length;
  const running = tools.find((i) => i.status === "running" || i.status === "waiting");
  const failed = tools.filter((i) => i.status === "error").length;
  const thinking = group.items.find((i) => i.kind === "thinking" && i.streaming);
  const parts = summarize(tools);
  const thumbs = tools.flatMap((tool) => (tool.images ?? []).map((_, i) => ({ id: tool.id, i, path: view.imagePath(tool.id, i) }))).filter((x) => x.path);
  const line = h_flex().id(`group-${group.id}`).gap(6).items_center().min_w(0).text_size(13.5).text_color(t.dim)
    .cursor_pointer().hover((s) => s.text_color(t.muted))
    .on_click((_e, cx) => view.toggle(group.id, cx))
    .when(Boolean(running || thinking), (el) => el.child(div().text_size(11).text_color(t.working).child(spinner())))
    .children(parts.length ? parts.flatMap((p, i) => {
      const comma = i < parts.length - 1 ? "," : "";
      const tail = [
        ...(p.file ? [{ text: p.file, color: t.foreground }] : []),
        ...(p.add ? [{ text: `+${p.add}`, color: t.ansi2 }] : []),
        ...(p.del ? [{ text: `-${p.del}`, color: t.ansi1 }] : []),
      ];
      const bits = [{ text: p.text, color: null }, ...tail];
      bits[bits.length - 1].text += comma;
      return bits.map((b) => div().flex_none().when(Boolean(b.color), (el) => el.text_color(b.color)).child(b.text));
    }) : skipped ? [] : [div().child(thinking ? `Thinking${thought(thinking)}` : "Thought")])
    .child(div().flex_none().text_size(12).child(open ? "⌄" : "›"))
    .when(Boolean(running), (el) => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`${running.verb}${label(running) ? ` ${label(running)}` : ""}…`)))
    .when(!running, (el) => el.child(div().flex_1()))
    .when(Boolean(running && elapsed(running)), (el) => el.child(div().flex_none().text_size(12).child(elapsed(running))))
    .when(!open, (el) => el.child(stopButton(running, t, view)))
    .when(failed > 0, (el) => el.child(div().flex_none().text_color(t.blocked).child(`${failed} failed`)))
    .when(skipped > 0, (el) => el.child(div().flex_none().ml(6).child(parts.length ? `${skipped} skipped` : `Skipped ${skipped === 1 ? "a tool" : `${skipped} tools`}: ${all.find((i) => i.status === "skipped").result}`)))
    .children(thumbs.slice(0, 4).map((th, n) => div().id(`thumb-${group.id}-${n}`).flex_none().ml(4).w(40).h(26).rounded(4).border_1().border_color(t.border).overflow_hidden()
      .cursor_pointer().on_click((_e, cx) => { cx.stop_propagation(); view.viewTools(thumbs, n); })
      .child(image(th.path).size_full())));
  return v_flex().w_full().px(22).py(5)
    .child(line)
    .when(open, (el) => el.child(v_flex().mt(4).ml(4).pl(8).border_l_1().border_color(t.border)
      .children(group.items.map((i) => (i.kind === "tool" ? toolRow(i, t, view, children.get(i.id) ?? []) : thinkingRow(i, t, view)).px(8)))));
}
