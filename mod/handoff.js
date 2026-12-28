// Handoffs in a chat: the strip on a handoff's own pane, and the card where a chat posted one.
// The sidebar (spaces-tree) publishes every engine's handoffs, with their sender resolved, as shared "handoffs".

import { div } from "gpui-kit";
import { h_flex, v_flex, Popover } from "gpui-base";
import { markdown } from "./markdown.js";
import { openFile } from "./filelinks.js";
import { exec, machines, notify, panes, run, settings, setShared, shared, spaces } from "herdr";
import { post } from "./engine.js";
import { chatSnapshot } from "./chats.js";
import { openBoardTab } from "./boardview.js";

export const HANDOFF = "#a970ff";
// Matches the sidebar: one-off handoffs purple, reviews pink, orchestrated teal, standalone neutral.
const KIND_COLORS = { review: "#e255a1", orchestrated: "#22a99a", standalone: "#8c929c" };
const kindColor = (h) => KIND_COLORS[h?.kind] ?? HANDOFF;
const KIND_NAMES = { review: "Review", orchestrated: "Orchestrated handoff", standalone: "Standalone handoff" };

// install.sh always links handoff here; ssh commands don't get the login PATH.
const HANDOFF_SHOW = 'b=~/.config/herdr-chat/bin/handoff; [ -x "$b" ] || b=~/.local/bin/handoff; [ -x "$b" ] || b=handoff; "$b" show "$1"';
const live = () => shared("handoffs") ?? [];
const color = (machine, t) => (shared("machine.colors") ?? {})[machine ?? "local"] ?? t.dim;
const chip = (text, c) => div().flex_none().px(5).h(16).rounded(4).flex().items_center().bg(c + "26").text_color(c).text_size(10.5).font_semibold().child(text);
const quoted = (s, flag) => s.match(new RegExp(`${flag}\\s+(?:"([^"]*)"|'([^']*)'|(\\S+))`))?.slice(1).find((x) => x !== undefined) ?? null;

// Clicked here and not yet reported back as closing: the engine of the machine that sent it posts the close.
const asked = new Map();
const closing = (h) => h.state === "closing" || (h.state !== "closed" && Date.now() - (asked.get(h.id) ?? 0) < 60000);

async function markDone(h) {
  asked.set(h.id, Date.now());
  try {
    await post(h.fromMachine ?? null, "/api/handoffs/close", { id: h.id });
    return true;
  } catch (e) {
    asked.delete(h.id);
    notify({ title: "Couldn't close the handoff", body: String(e?.message ?? e).slice(0, 300), level: "error" });
    return false;
  }
}

function doneButton(id, h, t, after) {
  const c = kindColor(h);
  if (h.state === "closed") return div().flex_none().text_size(12).text_color(t.dim).child("Closed");
  if (closing(h)) return div().flex_none().text_size(12).text_color(t.dim).child(h.status === "working" ? "Closing after this turn…" : "Closing…");
  return div().id(id).flex_none().px(8).h(22).rounded(6).flex().items_center().cursor_pointer()
    .bg(c + "26").text_color(c).text_size(12).font_semibold().hover((s) => s.bg(c + "44"))
    .tooltip("Close this handoff's session once its current turn ends")
    .on_click((_e, cx) => { cx.stop_propagation(); markDone(h).then((ok) => ok && after?.()); })
    .child("✓ Mark done");
}

export const isHandoffPost = (item) => item.kind === "tool" && item.name === "Bash" && /(^|[\s/])(handoff|board) post\b/.test(item.detail ?? "");

const chatPane = (key) => chatSnapshot().byKey.get(key) ?? null;

function spaceOf(pane) {
  const tab = pane && panes().find((p) => p.pane === pane)?.tab;
  return tab ? spaces().find((s) => s.tabs.some((x) => x.id === tab))?.id ?? null : null;
}

export function openHandoff(h, near) {
  const open = chatPane(h.key);
  if (open) return run("pane.focus", { pane: open });
  // The sidebar gives a standalone handoff a space of its own.
  if (h.kind === "standalone") return void (setShared("handoffs.open", h), run("spaces-tree.handoff"));
  const space = spaceOf(near);
  run("tab.new", { mod: "herdr-chat", props: { key: h.key, machine: h.machine, cwd: h.cwd }, ...(space ? { space } : {}) });
}

function state(h, t) {
  if (!h) return div().flex_none().text_size(12).text_color(t.dim).child("Closed");
  if (h.status === "blocked") return div().flex_none().px(6).h(17).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
  if (h.status === "working") return div().flex_none().text_size(12).text_color(t.working).child("Working…");
  if (h.report?.status === "blocked") return div().flex_none().px(6).h(17).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Asks the sender");
  if (h.result === "done") return div().flex_none().text_size(12).font_semibold().text_color(kindColor(h)).child("✓ Done");
  if (h.result === "failed") return div().flex_none().text_size(12).font_semibold().text_color(t.ansi1).child("✗ Failed");
  return div().flex_none().text_size(12).text_color(t.dim).child("Idle");
}

// A post to "munin" starts a handoff (its chat is handoff:<id>); one to "munin/chat:<key>" goes into that chat.
function postTarget(id, to) {
  const [name, ...rest] = to.split("/");
  const path = rest.join("/");
  const key = path.startsWith("chat:") ? path.slice(5).replace(/^board:/, "handoff:") : !path && id ? `handoff:${id}` : null;
  const machine = machines().some((m) => m.name === name) ? name : null;
  return { name, key, machine, followUp: Boolean(path) };
}

function openChat(target, h, near) {
  if (h) return openHandoff(h, near);
  const open = chatPane(target.key);
  if (open) return run("pane.focus", { pane: open });
  const space = spaceOf(near);
  run("tab.new", { mod: "herdr-chat", props: { key: target.key, machine: target.machine }, ...(space ? { space } : {}) });
}

const allQuoted = (s, flag) => [...s.matchAll(new RegExp(`${flag}\\s+(?:"([^"]*)"|'([^']*)'|(\\S+))`, "g"))].map((m) => m.slice(1).find((x) => x !== undefined));

// One command can post several times; each post gets its own card, with its own --title when the command gives one per post.
export function handoffCard(item, t, view) {
  const posts = [...(item.result ?? "").matchAll(/posted (\S+) -> (\S+)/g)];
  const boardPosts = [...(item.result ?? "").matchAll(/^board (#\d+|post\b.*?) -> (.+)$/gm)];
  if (!posts.length && (boardPosts.length || !/--to\b/.test(item.detail ?? ""))) {
    if (boardPosts.length < 2) return boardPostCard(item, boardPosts[0] ?? null, 0, t, view);
    return v_flex().w_full().children(boardPosts.map((p, k) => boardPostCard(item, p, k, t, view)));
  }
  if (posts.length < 2) return postCard(item, posts[0] ?? null, 0, t, view);
  const titles = allQuoted(item.detail ?? "", "--title");
  return v_flex().w_full().children(posts.map((p, k) => postCard(item, p, k, t, view, titles.length === posts.length ? titles[k] : null)));
}

function postCard(item, posted, k, t, view, ownTitle) {
  const id = posted?.[1] ?? null;
  const to = posted?.[2] ?? quoted(item.detail ?? "", "--to") ?? "?";
  const target = postTarget(id, to);
  const h = target.followUp ? live().find((x) => x.key === target.key) ?? null : id ? live().find((x) => x.id === id) ?? null : null;
  const title = (ownTitle === undefined ? quoted(item.detail ?? "", "--title") : ownTitle) ?? (target.followUp ? null : h?.title) ?? "Handoff";
  const chat = (target.followUp ? chatTitle(target.key) : null) ?? h?.name ?? h?.title ?? (target.followUp ? target.key : null);
  const machine = h?.label ?? target.name;
  const pending = item.status === "running" || item.status === "waiting";
  const failed = item.status === "error";
  const c = kindColor(h ?? { kind: quoted(item.detail ?? "", "--kind") });
  const canOpen = !pending && !failed && Boolean(target.key);
  return h_flex().w_full().px(22).py(5).child(
    h_flex().id(`handoff-${item.id}-${k}`).w_full().gap(8).items_center().px(12).py(8).rounded(10)
      .border_1().border_color(c + "66").bg(c + "12")
      .when(canOpen, (el) => el.cursor_pointer().hover((s) => s.bg(c + "24")).on_click(() => openChat(target, h, view.pane)))
      .child(div().flex_none().text_size(14).font_bold().text_color(c).child("⤷"))
      .child(div().flex_none().text_size(13).font_semibold().text_color(c).child(pending ? (target.followUp ? "Sending to" : "Handing off to") : failed ? "Couldn't send to" : target.followUp ? "Sent to" : "Handed off to"))
      .child(chip(machine, color(h ? h.machine : target.machine, t)))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(13).text_color(t.foreground).child(title))
        .when(Boolean(chat) && chat !== title, (el) => el.child(div().truncate().text_size(11.5).text_color(t.dim).child(`in the chat “${chat}”`))))
      .when(!pending && !failed && (Boolean(h) || !target.key || target.key.startsWith("handoff:")), (el) => el.child(state(h, t)))
      .when(Boolean(h), (el) => el.child(doneButton(`handoff-done-${item.id}-${k}`, h, t)))
      .when(canOpen, (el) => el.child(div().flex_none().text_size(12).text_color(t.accent).child(h || !target.key.startsWith("handoff:") ? "Open chat ›" : "Reopen chat ›"))));
}

// A worker on this chat's board, in its handoff's colour when it's a review; the board itself is teal.
const memberColor = (view, name) => {
  const h = live().find((x) => x.member === name && (x.fromMachine ?? null) === (view.machine ?? null) && String(x.from).endsWith(`/chat:${view.key}`));
  return h?.kind === "review" ? kindColor(h) : KIND_COLORS.orchestrated;
};

const postBody = (detail) => detail.match(/(?:handoff|board) post\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/)?.slice(1).find((x) => x !== undefined) ?? null;

// A post with no --to goes on the chat's own board, to the members it @mentions.
function boardPostCard(item, posted, k, t, view) {
  const pending = item.status === "running" || item.status === "waiting";
  const failed = item.status === "error" || (!pending && !posted);
  const names = posted?.[2].match(/@[\w-]+/g) ?? [];
  const c = names.length === 1 ? memberColor(view, names[0].slice(1)) : KIND_COLORS.orchestrated;
  const body = postBody(item.detail ?? "")?.replace(/^\s*(?:@[\w-]+[\s,]*)+/, "").replace(/\s+/g, " ").trim();
  const seq = posted?.[1].startsWith("#") ? posted[1] : null;
  return h_flex().w_full().px(22).py(5).child(
    h_flex().id(`board-post-${item.id}-${k}`).w_full().gap(8).items_center().px(12).py(8).rounded(10)
      .border_1().border_color(c + "66").bg(c + "12")
      .when(!pending && !failed, (el) => el.cursor_pointer().hover((s) => s.bg(c + "24"))
        .on_click(() => openBoardTab(view.key, view.machine ?? null, view.handoff?.title, view.pane)))
      .child(div().flex_none().text_size(14).font_bold().text_color(c).child("⤷"))
      .child(div().flex_none().text_size(13).font_semibold().text_color(c).child(pending ? "Posting to" : failed ? "Couldn't post to" : "Posted to"))
      .children(names.length ? names.map((n) => chip(n, c)) : [div().flex_none().text_size(13).text_color(t.dim).child(pending || failed ? "the board" : "the board, waking no one")])
      .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(body || "Board post"))
      .when(Boolean(seq), (el) => el.child(div().flex_none().text_size(12).text_color(t.dim).child(seq)))
      .when(!pending && !failed, (el) => el.child(div().flex_none().text_size(12).text_color(t.accent).child("Open board ›"))));
}

// The sender's title: another chat's, a terminal agent's, or the handoff it came from.
function senderTitle(h) {
  if (h.parentKey) return live().find((x) => x.key === h.parentKey)?.title ?? "a handoff";
  if (!h.parent) return null;
  return shared("herdr-chat:panes")?.[h.parent]?.title ?? chatSnapshot().ps.find((p) => p.pane === h.parent)?.title ?? null;
}

// Handoffs from before the engine kept the message: read it with handoff show on that machine.
function loadMessage(view, meta, cx) {
  if (meta.message || view.handoffMessage !== undefined) return;
  view.handoffMessage = null;
  cx.spawn(async (cx) => {
    try {
      const r = await exec("sh", ["-c", HANDOFF_SHOW, "sh", String(meta.id)], { ...(view.machine ? { on: view.machine } : {}), timeout: 15000 });
      view.handoffMessage = r?.code === 0 ? String(r.stdout).split("\n\n---\n\n").pop().trim() : "";
    } catch { view.handoffMessage = ""; }
    cx.notify();
  });
}

function messagePopover(view, meta, c, t) {
  const text = meta.message ?? view.handoffMessage;
  const trigger = div().id("handoff-message").flex_none().px(7).h(20).rounded(5).flex().items_center().cursor_pointer()
    .text_size(12).text_color(view.messageOpen ? t.foreground : t.muted).when(Boolean(view.messageOpen), (el) => el.bg(c + "33")).hover((s) => s.bg(c + "26"))
    .child("Message");
  return Popover.new("handoff-message-pop").anchor("top_left").open(Boolean(view.messageOpen))
    .on_open_change((open, cx) => { view.messageOpen = open; if (open) loadMessage(view, meta, cx); cx.notify(); })
    .trigger(trigger)
    .content(v_flex().relative()
      .on_mouse_move((e) => { view.popOrigin = { x: e.position.x - e.local_position.x, y: e.position.y - e.local_position.y }; })
      .when(Boolean(view.selection?.pop), (el) => el.child(view.selectionBar(t)))
      .mt(6).w(520).max_h(440).rounded(12).border_1().border_color(t.border).bg(t.surface).shadow_lg()
      .child(h_flex().px(14).pt(12).pb(8).gap(8).items_center().border_b_1().border_color(t.border)
        .child(div().flex_none().text_size(14).font_bold().text_color(c).child("⤷"))
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child(meta.title ?? "Handoff"))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(`from ${String(meta.from ?? "").split("/")[0] || "?"}`)))
      .child(v_flex().id("handoff-message-body").flex_1().min_h(0).overflow_y_scroll().px(14).py(10)
        .child(text
          ? markdown("handoff-message", text, t, view.codes, { size: 13, onSelect: view.onSelect, links: view.links, onLink: (href, cx) => view.openLink(href, cx) })
          : div().text_size(12.5).text_color(t.dim).child(text === "" ? "The original message isn't on this machine any more." : "Loading…"))));
}

export function handoffStrip(view, t) {
  const meta = view.handoff;
  if (!meta) return null;
  const h = live().find((x) => x.key === view.key && (x.machine ?? null) === (view.machine ?? null)) ?? null;
  const from = String(meta.from ?? "").split("/")[0] || "?";
  const sender = h && senderTitle(h);
  const back = h && (h.parent ?? (h.parentKey ? chatPane(h.parentKey) : null));
  const c = kindColor(h ?? meta);
  const kind = (h ?? meta).kind;
  const note = kind && kind !== "once" && h?.report?.note && !h.result ? h.report.note : null;
  return h_flex().px(16).py(6).gap(8).flex_none().items_center().text_size(12.5)
    .bg(c + "14").border_b_1().border_color(c + "40")
    .child(div().w(3).h(16).rounded(2).bg(c))
    .child(div().flex_none().text_size(14).font_bold().text_color(c).child("⤷"))
    .child(div().flex_none().font_semibold().text_color(c).child(KIND_NAMES[kind] ?? "Handoff"))
    .when(Boolean(meta.name), (el) => el.child(div().flex_none().text_color(t.foreground).child(`@${meta.name}`)))
    .child(div().flex_none().text_color(t.dim).child("from"))
    .child(chip(h?.fromLabel ?? from, h ? color(h.fromMachine, t) : t.dim))
    .when(Boolean(sender), (el) => el.child(div().id("handoff-sender").min_w(0).truncate().text_color(t.muted)
      .when(Boolean(back), (s) => s.cursor_pointer().hover((x) => x.text_color(t.foreground)).on_click(() => run("pane.focus", { pane: back })))
      .child(back ? `${sender} ↩` : sender)))
    .child(messagePopover(view, meta, c, t))
    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).when(Boolean(note), (el) => el.child(`· ${note}`)))
    .child(div().flex_none().text_color(t.dim).child("running on"))
    .child(chip(h?.label ?? (view.machine ?? "this computer"), color(view.machine, t)))
    .when(Boolean(h), (el) => el.child(state(h, t)))
    .when(Boolean(h), (el) => el.child(doneButton("handoff-strip-done", h, t)));
}

const KICKOFF = /^Handoff (\S+) from (\S+) \((signed|UNSIGNED[^)]*)\)\. Run `[^`]*(?:handoff|board) show (\S+)` and carry out the task it describes\.$/;

export function kickoff(item) {
  const m = item.kind === "user" && item.text?.length < 400 ? item.text.trim().match(KICKOFF) : null;
  if (!m || m[1] !== m[4]) return null;
  const [machine, ...rest] = m[2].split("/");
  return { id: m[1], machine, sender: rest.join("/"), signed: m[3] === "signed" };
}

// The kickoff only names the message; the message itself is read where this chat runs.
export function loadKickoffs(view, cx) {
  view.kickoffs ??= new Map();
  for (const item of view.items) {
    const k = item.kind === "user" ? kickoff(item) : null;
    if (!k || view.kickoffs.has(k.id)) continue;
    view.kickoffs.set(k.id, null);
    cx.spawn(async (cx) => {
      let body = "";
      try {
        const r = await exec("sh", ["-c", HANDOFF_SHOW, "sh", k.id], { ...(view.machine ? { on: view.machine } : {}), timeout: 15000 });
        const out = r?.code === 0 ? String(r.stdout) : "";
        body = (out.includes("\n\n---\n\n") ? out.split("\n\n---\n\n").pop() : out.split("\n\n").slice(1).join("\n\n")).trim();
      } catch {}
      view.kickoffs.set(k.id, body);
      cx.notify();
    });
  }
}

// A handoff chat's engine name is "Handoff <id>" until it renames itself, so its handoff title reads better.
function chatTitle(key) {
  const h = live().find((x) => x.key === key);
  if (h) return h.title ?? h.name;
  const pane = chatPane(key);
  const { chats, ps } = chatSnapshot();
  return (pane && (chats[pane]?.title ?? ps.find((p) => p.pane === pane)?.title)) || null;
}

// The chat a message came from, as a link that focuses it or opens it again.
function chatLink(id, machine, sender, fallback, arrow, t, view) {
  const target = sender.startsWith("chat:") ? postTarget(null, `${machine}/${sender}`) : null;
  const name = (target && chatTitle(target.key)) ?? fallback;
  const h = target && live().find((x) => x.key === target.key);
  return div().id(id).min_w(0).truncate()
    .when(Boolean(target), (el) => el.cursor_pointer().text_color(t.accent).hover((s) => s.underline())
      .tooltip(chatPane(target.key) ? "Go to this chat" : "Open this chat")
      .on_click((_e, cx) => { cx.stop_propagation(); openChat(target, h, view.pane); }))
    .when(!target, (el) => el.text_color(t.muted))
    .child(target ? `${name ?? "the chat"} ${arrow}` : name ?? sender);
}

export function kickoffRow(item, k, t, view) {
  const c = view.handoff?.id === k.id ? kindColor(view.handoff) : HANDOFF;
  const body = view.kickoffs?.get(k.id);
  return v_flex().id(`kickoff-${item.id}`).w_full().max_w(640).gap(8).px(14).py(10).rounded(16).bg(t.raised).border_l_2().border_color(c)
    .child(h_flex().gap(8).items_center().min_w(0).text_size(12.5)
      .child(div().flex_none().text_size(14).font_bold().text_color(c).child("⤷"))
      .child(div().flex_none().font_semibold().text_color(c).child(view.handoff?.id === k.id && view.handoff.kind === "review" ? "Review for" : "Handoff from"))
      .child(chip(k.machine, color(k.machine, t)))
      .child(chatLink(`kickoff-from-${item.id}`, k.machine, k.sender, null, "↩", t, view))
      .child(div().flex_1())
      .when(!k.signed, (el) => el.child(chip("unsigned", t.blocked))))
    .child(body
      ? markdown(`kickoff-${item.id}`, body, t, view.codes, { size: 13, onSelect: view.onSelect, links: view.links, onLink: (href, cx) => view.openLink(href, cx) })
      : div().text_size(12.5).text_color(t.dim).child(body === "" ? item.text : "Loading the message…"));
}

const REPORT = /^Report from handoff (\S+) \((.*)\), status (\w+), sent by (\S+):\n\n([\s\S]*?)\n\nTo answer or give it more work, run `[^`]*` with your message\. When you need nothing more from it, run `[^`]*`\.$/;

export function handoffReport(item) {
  const m = item.kind === "user" ? item.text?.trim().match(REPORT) : null;
  if (!m) return null;
  const [machine, ...rest] = m[4].split("/");
  const att = m[5].match(/\n\nAttached \(([^)]*)\): (.*)$/);
  const body = att ? m[5].slice(0, att.index) : m[5];
  return { id: m[1], title: m[2], status: m[3], machine, sender: rest.join("/"), body: body.trim(), files: att?.[1] ?? null, filesAt: att?.[2] ?? null };
}

const REPORT_STATUS = { update: "Update", blocked: "Needs you", done: "✓ Done", failed: "✗ Failed" };

export function reportRow(item, r, t, view) {
  const h = live().find((x) => x.id === r.id) ?? null;
  const c = h ? kindColor(h) : KIND_COLORS.orchestrated;
  const sc = { blocked: t.blocked, failed: t.ansi1, done: c }[r.status] ?? t.muted;
  return v_flex().id(`report-${item.id}`).w_full().max_w(640).gap(8).px(14).py(10).rounded(16).bg(t.raised).border_l_2().border_color(c)
    .child(h_flex().gap(8).items_center().min_w(0).text_size(12.5)
      .child(div().flex_none().text_size(14).font_bold().text_color(c).child("↩"))
      .child(div().flex_none().font_semibold().text_color(c).child("Report from"))
      .child(chip(r.machine, color(r.machine, t)))
      .child(chatLink(`report-from-${item.id}`, r.machine, r.sender, r.title, "›", t, view))
      .child(div().flex_1())
      .child(chip(REPORT_STATUS[r.status] ?? r.status, sc)))
    .child(markdown(`report-${item.id}`, r.body || " ", t, view.codes, { size: 13, onSelect: view.onSelect, links: view.links, onLink: (href, cx) => view.openLink(href, cx), onCopy: (id, code, cx) => view.copyText(id, code, cx), copied: view.copied }))
    .when(Boolean(r.files), (el) => el.child(attachments(item, r, t, view)));
}

// handoff names the folder it fetched them into, or "not fetched yet".
function attachments(item, r, t, view) {
  const dir = r.filesAt && !r.filesAt.startsWith("not ") ? r.filesAt.replace(/\/?$/, "/") : null;
  return h_flex().flex_wrap().gap(6).items_center().text_size(11.5).text_color(t.dim)
    .child("Attached")
    .children(r.files.split(", ").map((name, i) => {
      const el = div().id(`report-file-${item.id}-${i}`).px(7).h(20).flex().items_center().rounded(6).border_1().border_color(t.border).text_color(t.muted).child(name);
      return dir
        ? el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(`Open ${dir}${name}`)
          .on_click((_e, cx) => { cx.stop_propagation(); openFile(cx, `${dir}${name}`, view.machine, { beside: view.pane }); })
        : el.tooltip("Not fetched yet");
    }))
    .when(!dir, (el) => el.child("· not fetched yet"));
}

const BOARD = /^Board #(\d+) from @([\w-]+) on (\S+?)(?: to ((?:@[\w-]+ ?)+))?(?: \[(\w+)\])?:\n\n([\s\S]*)$/;
const BOARD_TAG = { done: "✓ Done", failed: "✗ Failed", blocked: "Needs you", stall: "Stalled" };

export function boardWake(item) {
  const m = item.kind === "user" ? item.text?.trim().match(BOARD) : null;
  return m ? { seq: Number(m[1]), by: m[2], machine: m[3], to: (m[4] ?? "").trim(), tag: m[5] ?? null, body: m[6].trim() } : null;
}

export function boardRow(item, b, t, view) {
  const c = b.by === "board" ? t.blocked : memberColor(view, b.by);
  const sc = { blocked: t.blocked, stall: t.blocked, failed: t.ansi1, done: c }[b.tag] ?? t.muted;
  return v_flex().id(`board-${item.id}`).w_full().max_w(640).gap(8).px(14).py(10).rounded(16).bg(t.raised).border_l_2().border_color(c)
    .child(h_flex().gap(8).items_center().min_w(0).text_size(12.5)
      .child(div().flex_none().font_bold().text_color(c).child(`#${b.seq}`))
      .child(div().flex_none().font_semibold().text_color(c).child(b.by === "board" ? "The board" : `@${b.by}`))
      .when(b.by !== "board", (el) => el.child(chip(b.machine, color(b.machine, t))))
      .when(Boolean(b.to), (el) => el.child(div().min_w(0).truncate().text_color(t.muted).child(`→ ${b.to}`)))
      .child(div().flex_1())
      .when(Boolean(b.tag), (el) => el.child(chip(BOARD_TAG[b.tag] ?? b.tag, sc))))
    .child(markdown(`board-${item.id}`, b.body || " ", t, view.codes, { size: 13, onSelect: view.onSelect, links: view.links, onLink: (href, cx) => view.openLink(href, cx), onCopy: (id, code, cx) => view.copyText(id, code, cx), copied: view.copied }));
}

const MESSAGE = /^Message from (\S+?)(?: \("(.*)"\))?:\n\n([\s\S]*?)(?:\n\nAttached \(([^)]*)\): (\S*))?(?:\n\nTo answer, run `[^`]*` with your message\.)?$/;

export function chatMessage(item) {
  const m = item.kind === "user" ? item.text?.trim().match(MESSAGE) : null;
  if (!m) return null;
  const [machine, ...rest] = m[1].split("/");
  return { machine, sender: rest.join("/"), title: m[2] ?? null, body: m[3].trim(), files: m[4] ?? null, filesAt: m[5] ?? null };
}

// Older detach sent the log tail as bare lines, which markdown runs together; fence those too.
const JOB = /^Detached job (\S+) finished with exit (\d+)\.\s+Log: (\S+)\s*\n([\s\S]*)$/;
const EXIT_LINE = /^\[[\d-]+ [\d:]+\] exit \d+$/;

export function detachedJob(body) {
  const m = body.match(JOB);
  if (!m) return null;
  let rest = m[4].trim();
  if (!/^(```|~~~)/.test(rest)) rest = "~~~~output\n" + rest.split("\n").filter((l) => !EXIT_LINE.test(l)).join("\n") + "\n~~~~";
  return { name: m[1], code: Number(m[2]), log: m[3], rest };
}

export const messageMarkdown = (msg) => detachedJob(msg.body)?.rest ?? msg.body;

function jobHeader(id, job, machine, t, view) {
  const ok = job.code === 0;
  const c = ok ? t.done : t.blocked;
  return h_flex().gap(8).items_center().min_w(0).text_size(12.5)
    .child(div().flex_none().font_bold().text_color(c).child(ok ? "✓" : "✕"))
    .child(div().flex_none().font_semibold().text_color(t.foreground).font_family(settings().font_family).child(job.name))
    .child(chip(ok ? "exit 0" : `exit ${job.code}`, c))
    .child(div().flex_1())
    .child(div().id(`job-log-${id}`).flex_none().text_size(11.5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.text_color(t.foreground)).tooltip(`Open ${job.log}`)
      .on_click((_e, cx) => { cx.stop_propagation(); openFile(cx, job.log, machine, { beside: view.pane }); })
      .child("Open log"));
}

export function messageRow(item, msg, t, view) {
  const job = detachedJob(msg.body);
  return v_flex().id(`message-${item.id}`).w_full().max_w(640).gap(8).px(14).py(10).rounded(16).bg(t.raised).border_l_2().border_color(HANDOFF)
    .child(h_flex().gap(8).items_center().min_w(0).text_size(12.5)
      .child(div().flex_none().font_bold().text_color(HANDOFF).child("✉"))
      .child(div().flex_none().font_semibold().text_color(HANDOFF).child(job ? "Job finished on" : "Message from"))
      .child(chip(msg.machine, color(msg.machine, t)))
      .child(chatLink(`message-from-${item.id}`, msg.machine, msg.sender, msg.title, "›", t, view)))
    .when(Boolean(job), (el) => el.child(jobHeader(item.id, job, msg.machine, t, view)))
    .child(markdown(`message-${item.id}`, (job ? job.rest : msg.body) || " ", t, view.codes, { size: 13, onSelect: view.onSelect, links: view.links, onLink: (href, cx) => view.openLink(href, cx), onCopy: (id, code, cx) => view.copyText(id, code, cx), copied: view.copied }))
    .when(Boolean(msg.files), (el) => el.child(attachments(item, msg, t, view)));
}
