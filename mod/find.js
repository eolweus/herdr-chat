import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextView } from "gpui-base";
import { split } from "./markdown.js";
import { selects } from "./plain.js";
import { splitQuotes } from "./quote.js";

// Offsets of q in text, case-insensitively.
export function occurrences(text, q) {
  const out = [];
  if (!q) return out;
  const hay = text.toLowerCase(), needle = q.toLowerCase();
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) out.push(i);
  return out;
}

// Find in the loaded part of a chat: your messages and the replies, prose and code.
export class Find {
  constructor(view) {
    this.view = view;
    this.open = false;
    this.q = "";
    this.at = 0;
    this.input = null;
    this.list = [];
  }

  show(cx) {
    if (!this.input) {
      this.input = InputState.new({ placeholder: "Find in chat" });
      this.input.on("change", (_e, cx) => { this.q = this.input.value(); this.at = 0; this.whole = null; this.askFull(cx); this.reveal(cx); });
      this.input.on("submit", (e, cx) => this.step(e.shift ? -1 : 1, cx));
    }
    // The box's Input takes Escape itself, so closing is bound beneath it; bound on every open, as a keys.json reload drops bindings.
    cx.bind_keys(["HerdrChatFind", "HerdrChatFind > Input"].map((context) => ({ keystroke: "escape", action: "herdr-chat-find-close", context })));
    this.open = true;
    this.input.focus();
    // Herdr hands the keyboard to the pane after running the command, which would take it back from the box.
    cx.timer.after(50, () => this.open && this.input.focus());
    cx.timer.after(200, () => this.open && this.input.focus());
    const n = this.input.value().length;
    if (n) this.input.set_selected_range({ start: 0, end: n });
    this.askFull(cx);
    this.reveal(cx);
  }

  // The engine searches the whole chat in the background, so the bar can say how much more there is than what's loaded.
  askFull(cx) {
    const q = this.q;
    if (!q) return void (this.full = null);
    if (this.full?.q === q) return;
    this.full = { q, hits: null };
    cx.timer.after(250, () => { if (this.open && this.q === q && this.full?.q === q && !this.full.asked) { this.full.asked = true; this.view.send({ type: "search", q }); } });
  }

  // Matches in messages that aren't loaded yet.
  extra() {
    const hits = this.full?.q === this.q ? this.full.hits : null;
    return (hits ?? []).reduce((sum, h) => sum + (this.loaded(h.id) ? 0 : h.n), 0);
  }

  hide(cx) {
    this.open = false;
    this.whole = null;
    this.full = null;
    this.view.target = null;
    this.view.input.focus();
    cx.notify();
  }

  // Each match as {id, key, start}: key names the markdown part (`id:i`) or the user message's body.
  matches() {
    const v = this.view, out = [];
    if (!this.open || !this.q) return out;
    for (const item of v.lastShown ?? []) {
      if (item.kind === "user") {
        for (const s of occurrences(splitQuotes(item.text).body ?? "", this.q)) out.push({ id: item.id, key: `${item.id}:user`, start: s });
      } else if (item.kind === "text") {
        split(item.text || " ").forEach((p, i) => {
          const src = p.kind === "md" ? (v.links ? v.links.linkify(p.text) : p.text) : p.code;
          for (const s of occurrences(src, this.q)) out.push({ id: item.id, key: `${item.id}:${i}`, start: s });
        });
      }
    }
    return out;
  }

  refresh() {
    this.list = this.matches();
    if (this.at >= this.list.length) this.at = Math.max(0, this.list.length - 1);
    return this.list;
  }

  current() {
    if (!this.open) return null;
    const w = this.whole, hit = w?.hits?.[w.i];
    if (hit) return this.list.filter((m) => m.id === hit.id)[w.k] ?? null;
    return this.list[this.at] ?? null;
  }

  // The second sweep: the engine names every message with a match, and stepping to one that isn't loaded jumps there.
  searchAll(cx) {
    if (!this.q) return;
    this.whole = { q: this.q, hits: null, i: 0, k: 0, pending: null };
    if (this.full?.q === this.q && this.full.hits) return this.gotAll({ q: this.q, hits: this.full.hits }, cx);
    this.view.send({ type: "search", q: this.q });
    cx.notify();
  }

  gotAll(m, cx) {
    if (this.full?.q === m.q && !this.full.hits) { this.full.hits = m.hits ?? []; cx.notify(); }
    const w = this.whole;
    if (!w || m.q !== w.q) return;
    w.hits = m.hits ?? [];
    const cur = this.list[this.at];
    const i = cur ? w.hits.findIndex((h) => h.id === cur.id) : -1;
    w.i = i >= 0 ? i : Math.max(0, w.hits.length - 1);
    w.k = i >= 0 ? this.list.filter((m) => m.id === cur.id).indexOf(cur) : 0;
    this.reveal(cx);
  }

  loaded(id) {
    return this.view.items.some((i) => i.id === id);
  }

  // How many matches a hit has: counted here once its message is loaded, the engine's count until then.
  count(hit) {
    return this.loaded(hit.id) ? this.list.filter((m) => m.id === hit.id).length : hit.n;
  }

  // Runs on the chat's timer while the messages around a match are being fetched.
  pump(cx) {
    const w = this.whole;
    if (!this.open || !w?.pending) return;
    // Rows are placed by the last render, so the jump waits until the match has been drawn.
    if ((this.view.lastShown ?? []).some((b) => b.id === w.pending || b.items?.some((i) => i.id === w.pending))) { w.pending = null; w.asked = null; this.refresh(); return this.reveal(cx); }
    if (w.asked !== w.pending) { w.asked = w.pending; this.view.send({ type: "around", id: w.pending }); }
  }

  step(d, cx) {
    const w = this.whole;
    if (w?.hits?.length) {
      this.refresh();
      for (let tries = 0; tries < w.hits.length + 1; tries++) {
        w.k += d;
        if (w.k < 0 || w.k >= this.count(w.hits[w.i])) {
          w.i = (w.i + d + w.hits.length) % w.hits.length;
          w.k = d > 0 ? 0 : Math.max(0, this.count(w.hits[w.i]) - 1);
        }
        if (this.count(w.hits[w.i])) break;
      }
      return this.reveal(cx);
    }
    const n = this.refresh().length;
    if (!n) return;
    this.at = (this.at + d + n) % n;
    this.reveal(cx);
  }

  reveal(cx) {
    const w = this.whole, hit = w?.hits?.[w.i];
    if (hit) {
      this.refresh();
      if (!this.loaded(hit.id)) { w.pending = hit.id; this.view.target = null; return cx.notify(); }
      w.pending = null;
      w.k = Math.min(w.k, Math.max(0, this.count(hit) - 1));
      this.view.target = hit.id;
      this.view.scrollToRow(hit.id);
      return cx.notify();
    }
    const m = this.refresh()[this.at];
    this.view.target = m ? m.id : null;
    if (m) this.view.scrollToRow(m.id);
    cx.notify();
  }

  // [start, end, color] ranges to paint in one markdown part.
  ranges(key, t) {
    if (!this.open || !this.q) return [];
    const cur = this.current();
    return this.list.filter((m) => m.key === key).map((m) => [m.start, m.start + this.q.length, cur === m ? "#ff9f0aaa" : "#ffd60a66"]);
  }

  // A message you wrote is HTML, which can't be highlighted, so while it has matches it's drawn as escaped Markdown.
  userBody(id, body, t) {
    const hits = this.ranges(`${id}:user`, t);
    if (!hits.length) return null;
    let md = "";
    const at = [];
    for (let i = 0; i < body.length; i++) {
      at[i] = md.length;
      const c = body[i];
      md += c === "\n" ? "  \n" : /[\\`*_{}\[\]()#+\-.!|<>~&]/.test(c) ? `\\${c}` : c;
    }
    at[body.length] = md.length;
    return selects(hits.reduce((el, [a, b, c]) => el.highlight_range(at[a], at[b], c), TextView.markdown(`ufind-${id}`, md).selectable(true).text_size(14)), `ufind-${id}`, this.view.onSelect);
  }

  key(e, cx) {
    if (e.keystroke === "escape") this.hide(cx);
    else if (e.keystroke === "down") this.step(1, cx);
    else if (e.keystroke === "up") this.step(-1, cx);
    else return;
    cx.stop_propagation();
  }

  counter() {
    const w = this.whole;
    if (!this.q) return "";
    if (w && !w.hits) return "Searching…";
    if (w?.pending) return "Loading…";
    if (w?.hits) {
      if (!w.hits.length) return "No matches";
      const before = w.hits.slice(0, w.i).reduce((sum, h) => sum + this.count(h), 0);
      return `${before + w.k + 1} of ${w.hits.reduce((sum, h) => sum + this.count(h), 0)}`;
    }
    return this.list.length ? `${this.at + 1} of ${this.list.length}` : "No matches";
  }

  render(t) {
    const n = this.whole?.hits ? this.whole.hits.length : this.list.length;
    const btn = (id, label, tip, on) => div().id(id).px(6).py(1).rounded(5).text_size(12).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip).on_click((_e, cx) => on(cx)).child(label);
    const extra = this.q && !this.whole ? this.extra() : 0;
    return v_flex().id("find-wrap").key_context("HerdrChatFind").absolute().top(8).right(16).w(320).gap(4).items_end()
      .on_key_down((e, cx) => this.key(e, cx))
      .on_action("herdr-chat-find-close", (_e, cx) => this.hide(cx))
      .child(h_flex().id("find-bar").w_full().h(34).px(8).gap(4).items_center().rounded(8).bg(t.raised).border_1().border_color(t.border)
        .child(Input.new(this.input).flex_1().h_full().text_size(13).text_color(t.foreground))
        .child(div().flex_none().text_size(11.5).text_color(this.q && !n && !this.whole?.pending && this.whole?.hits !== null ? t.blocked : t.dim).child(this.counter()))
        .child(btn("find-prev", "↑", "Previous · Shift-Enter", (cx) => this.step(-1, cx)))
        .child(btn("find-next", "↓", "Next · Enter", (cx) => this.step(1, cx)))
        .child(btn("find-close", "✕", "Close · Escape", (cx) => this.hide(cx))))
      .when(extra > 0, (el) => el.child(div().id("find-all").px(10).py(4).rounded(6).bg(t.raised).border_1().border_color(t.border)
        .text_size(12).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground).bg(t.hover))
        .tooltip("Step through every match in the chat, loading older messages as needed").on_click((_e, cx) => this.searchAll(cx))
        .child(`Include ${extra} ${extra === 1 ? "result" : "results"} from full history`)));
  }
}

