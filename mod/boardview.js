import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { panes, run, settings, spaces, theme } from "herdr";
import { CodeCache, markdown } from "./markdown.js";
import { FileLinks } from "./filelinks.js";
import { fetchBoard } from "./board.js";
import { chatInfo, chatSnapshot } from "./chats.js";
import { machineOf } from "./machine.js";
import { posted } from "./task.js";

const POLL_MS = 4000;
const LEAD = /^\s*(?:@[\w-]+[\s,]*)+/;
const TAG = /^\s*\[(done|failed|blocked|stall)\]\s*/i;
const TAGS = [["all", "All"], ["blocked", "Needs a decision"], ["done", "Done"], ["failed", "Failed"], ["stall", "Stalled"]];

export function openBoardTab(key, machine, title, chatPane) {
  const tab = chatPane && panes().find((p) => p.pane === chatPane)?.tab;
  const space = tab ? spaces().find((s) => s.tabs.some((x) => x.id === tab))?.id : null;
  run("tab.new", { mod: "herdr-chat", props: { board: { key, machine: machine ?? null } }, name: `Board · ${title || "chat"}`, ...(space ? { space } : {}) });
}

// A post's thread is the first post its chain of answers leads back to.
function threads(posts) {
  const by = new Map(posts.map((p) => [p.seq, p]));
  const root = (p) => { const seen = new Set(); while (p.re && by.has(p.re) && !seen.has(p.seq)) { seen.add(p.seq); p = by.get(p.re); } return p.seq; };
  const groups = new Map();
  for (const p of posts) { const r = root(p); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(p); }
  return [...groups.values()];
}

// The whole board of one chat in a tab: who is on it, and its posts as threads or in order, filtered by member or tag.
export class BoardView {
  constructor(p, cx) {
    this.cx = cx;
    this.key = p.key;
    this.machine = p.machine ?? null;
    this.data = null;
    this.error = null;
    this.who = null;
    this.tag = "all";
    this.mode = "threads";
    this.codes = new CodeCache();
    this.links = new FileLinks();
    this.mono = settings().font_family;
    cx.timer.after(0, (cx) => this.poll(cx));
    cx.timer.every(POLL_MS, (cx) => this.poll(cx));
  }

  async poll(cx) {
    try {
      const d = await fetchBoard(this.key, this.machine);
      const sig = JSON.stringify(d);
      this.error = d ? null : "This chat isn't on a board.";
      if (sig === this.sig) return;
      this.sig = sig;
      this.data = d;
    } catch (e) { this.error = `Can't reach the board: ${e?.message ?? e}`; }
    cx.notify();
  }

  openLink(href, cx) { if (/^https?:\/\//.test(href)) cx.open_url(href); }
  copyText(id, text, cx) { cx.write_to_clipboard(text); this.copied = id; cx.notify(); cx.timer.after(1500, (cx) => { if (this.copied === id) this.copied = null; cx.notify(); }); }

  goTo(m) {
    const { chats, ps } = chatSnapshot();
    const p = ps.find((x) => x.mod === "herdr-chat" && chats[x.pane]?.key === m.key && (chats[x.pane]?.machine ?? null) === machineOf(m.machine));
    if (p) run("pane.focus", { pane: p.pane });
  }

  matches(p) {
    const who = this.who;
    const name = (n) => (n === "you" ? "coordinator" : n);
    return (!who || name(p.by) === who || p.at.includes(who) || (p.at.includes("all") && who !== "coordinator")) && (this.tag === "all" || p.tag === this.tag);
  }

  post(p, t, { reply = false, byId } = {}) {
    const tagColor = { done: t.done, failed: t.ansi1, blocked: t.blocked, stall: t.working }[p.tag] ?? t.dim;
    const text = p.body.replace(LEAD, "").replace(TAG, "").trim();
    const answered = p.re && !reply ? byId.get(p.re) : null;
    return v_flex().id(`bpost-${p.seq}`).w_full().min_w(0).gap(4).py(8).when(reply, (el) => el.pl(14).border_l_2().border_color(t.border))
      .child(h_flex().gap(6).items_center().min_w(0).text_size(12)
        .child(div().flex_none().font_semibold().text_color(t.accent).child(`#${p.seq}`))
        .child(div().flex_none().font_semibold().text_color(t.foreground).child(`@${p.by}`))
        .when(p.at.length > 0, (el) => el.child(div().min_w(0).truncate().text_color(t.muted).child(`→ ${p.at.map((n) => `@${n}`).join(" ")}`)))
        .when(Boolean(answered), (el) => el.child(div().flex_none().text_color(t.dim).child(`↩ #${p.re} @${answered.by}`)))
        .child(div().flex_1())
        .when(Boolean(p.tag), (el) => el.child(div().flex_none().px(6).rounded(4).bg(tagColor + "26").text_size(11).font_semibold().text_color(tagColor).child(p.tag)))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(posted(Date.parse(p.created)))))
      .child(text ? markdown(`board:${p.seq}`, text, t, this.codes, { size: 13, links: this.links, onLink: (href, cx) => this.openLink(href, cx), onCopy: (id, code, cx) => this.copyText(id, code, cx), copied: this.copied })
        : div().text_size(12.5).text_color(t.dim).child("(no text)"));
  }

  render() {
    const t = theme();
    const d = this.data;
    if (!d) {
      return v_flex().size_full().items_center().justify_center().bg(t.background).text_size(13).text_color(t.muted).child(this.error ?? "Loading the board…");
    }
    const posts = d.posts ?? [];
    const byId = new Map(posts.map((p) => [p.seq, p]));
    const dot = (st) => ({ working: t.working, blocked: t.blocked, idle: t.done, closed: t.dim }[st] ?? t.dim);
    const count = (name) => posts.filter((p) => (p.by === name || (name === "coordinator" && p.by === "you")) || p.at.includes(name)).length;
    const member = (m) => {
      const on = this.who === m.name;
      const title = chatInfo(m.key, m.machine ?? null)?.title;
      return h_flex().id(`bm-${m.name}`).gap(8).items_start().px(10).py(7).rounded(8).cursor_pointer()
        .bg(on ? t.selected : t.background).hover((s) => s.bg(on ? t.selected : t.hover))
        .on_click((_e, cx) => { this.who = on ? null : m.name; cx.notify(); })
        .child(div().flex_none().mt(5).size(8).rounded(4).bg(dot(m.status)))
        .child(v_flex().flex_1().min_w(0)
          .child(h_flex().gap(6).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(m.status === "closed" ? t.dim : t.foreground).child(`@${m.name}${m.name === d.me ? " (this chat)" : ""}`))
            .child(div().flex_none().text_size(11).text_color(t.dim).child(String(count(m.name)))))
          .child(div().truncate().text_size(11.5).text_color(t.muted).child([title, m.machine].filter(Boolean).join(" · ")))
          .child(div().truncate().text_size(11).text_color(t.dim).child([m.status, m.result].filter((x) => x && x !== "unknown").join(" · ") || " ")))
        .when(Boolean(title && m.name !== d.me), (el) => el.child(div().id(`bm-open-${m.name}`).flex_none().text_size(11.5).text_color(t.dim).hover((s) => s.text_color(t.foreground))
          .tooltip("Go to this chat if it's open").on_click((_e, cx) => { cx.stop_propagation(); this.goTo(m); }).child("↗")));
    };
    const chip = (id, label, on, fn) => div().id(id).px(9).py(3).rounded(12).cursor_pointer().text_size(12)
      .bg(on ? t.selected : t.background).border_1().border_color(on ? t.accent : t.border).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover)).on_click(fn).child(label);
    const shown = posts.filter((p) => this.matches(p));
    const list = this.mode === "threads"
      ? threads(posts).filter((g) => g.some((p) => this.matches(p))).sort((a, b) => b.at(-1).seq - a.at(-1).seq).map((g, i) => {
        const people = [...new Set(g.flatMap((p) => [p.by === "you" ? "coordinator" : p.by, ...p.at]))];
        return v_flex().id(`thread-${g[0].seq}`).w_full().min_w(0).px(14).py(6).rounded(10).border_1().border_color(t.border).bg(t.surface)
          .child(h_flex().gap(8).items_center().pt(6).text_size(11.5).text_color(t.dim)
            .child(div().flex_1().min_w(0).truncate().child(people.map((n) => `@${n}`).join(" · ")))
            .child(div().flex_none().child(`${g.length} post${g.length === 1 ? "" : "s"} · ${posted(Date.parse(g.at(-1).created))}`)))
          .children(g.map((p, k) => this.post(p, t, { reply: k > 0, byId })));
      })
      : shown.slice().reverse().map((p) => div().w_full().min_w(0).px(14).rounded(10).border_1().border_color(t.border).bg(t.surface).child(this.post(p, t, { byId })));
    const job = d.job ?? {};
    return h_flex().id("board-view").size_full().min_h(0).min_w(0).overflow_hidden().items_start().bg(t.background).text_color(t.foreground)
      .child(v_flex().id("board-members").w(280).flex_none().h_full().p(10).gap(2).border_r_1().border_color(t.border).overflow_y_scrollbar()
        .child(v_flex().px(4).pb(10).gap(2)
          .child(div().text_size(15).font_semibold().child(job.title || "Board"))
          .child(div().text_size(11.5).text_color(t.dim).child(`${job.finished ? "finished" : job.closed ? "closed" : "open"} · ${posts.length} posts · coordinated on ${job.coord ?? "?"}`)))
        .child(h_flex().id("bm-all").px(10).py(7).rounded(8).cursor_pointer().text_size(13)
          .bg(this.who ? t.background : t.selected).hover((s) => s.bg(this.who ? t.hover : t.selected))
          .on_click((_e, cx) => { this.who = null; cx.notify(); }).child("Everyone"))
        .children((d.members ?? []).map(member)))
      .child(v_flex().flex_1().min_w(0).h_full()
        .child(h_flex().px(18).py(10).gap(8).items_center().flex_wrap().border_b_1().border_color(t.border)
          .child(chip("mode-threads", "Threads", this.mode === "threads", (_e, cx) => { this.mode = "threads"; cx.notify(); }))
          .child(chip("mode-time", "Timeline", this.mode === "timeline", (_e, cx) => { this.mode = "timeline"; cx.notify(); }))
          .child(div().w(1).h(18).mx(4).bg(t.border))
          .children(TAGS.map(([k, label]) => chip(`tag-${k}`, label, this.tag === k, (_e, cx) => { this.tag = k; cx.notify(); })))
          .child(div().flex_1())
          .child(div().text_size(12).text_color(t.dim).child(`${shown.length} of ${posts.length}${this.who ? ` · @${this.who}` : ""}`)))
        .child(v_flex().id("board-posts").flex_1().min_h(0).overflow_y_scrollbar().px(18).py(14).gap(10)
          .children(list.length ? list : [div().text_size(13).text_color(t.muted).child("No posts match.")])));
  }
}
