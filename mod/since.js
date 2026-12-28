import { div } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { selects } from "./plain.js";

export const AWAY_MS = 2 * 60000;
// Settled long enough to call the work done, not a pause between tool calls.
export const DORMANT_MS = 20000;
// While it keeps working, the card is rewritten at most this often.
export const BUSY_MS = 5 * 60000;
const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export function span(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m} ${m === 1 ? "minute" : "minutes"}`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} ${h === 1 ? "hour" : "hours"}`;
  const d = Math.round(h / 24);
  return `${d} ${d === 1 ? "day" : "days"}`;
}

const n = (k, one, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;

export function facts(fresh, busy) {
  const turns = fresh.filter((i) => i.kind === "turn_end");
  const files = new Set(fresh.filter((i) => i.kind === "tool" && EDITS.has(i.name)).map((i) => i.path ?? i.meta));
  const commands = fresh.filter((i) => i.kind === "tool" && i.name === "Bash").length;
  const failed = turns.filter((i) => i.error).length + fresh.filter((i) => i.kind === "notice" && i.level === "error").length;
  const out = [];
  if (turns.length) out.push(`${n(turns.length, "turn")} finished`);
  if (files.size) out.push(`edited ${n(files.size, "file")}`);
  if (commands) out.push(`ran ${n(commands, "command")}`);
  if (failed) out.push(n(failed, "error"));
  if (busy) out.push("still working");
  return out;
}

// Pending cards anywhere in the chat, since one asked before the user left still waits for them.
export function waiting(items) {
  const p = items.find((i) => (i.kind === "permission" || i.kind === "question" || i.kind === "elicitation") && i.state === "pending");
  if (!p) return null;
  if (p.kind === "elicitation") return `${p.label}: ${p.title ?? p.message}`;
  return p.kind === "question" ? `a question: ${p.questions?.[0]?.question ?? ""}` : `permission to ${p.verb.toLowerCase()} ${p.meta}`.trim();
}

// More than one glance at the chat would catch up on.
export function isALot(fresh) {
  const turns = fresh.filter((i) => i.kind === "turn_end").length;
  const tools = fresh.filter((i) => i.kind === "tool" && !i.parent).length;
  const words = fresh.reduce((k, i) => k + (i.kind === "text" ? i.text.split(/\s+/).filter(Boolean).length : 0), 0);
  return turns >= 2 || tools >= 10 || words >= 300;
}

const lastId = (items) => items.at(-1)?.id ?? null;

// Items after `last`; none when it isn't loaded, so a missing page never passes for news.
function after(items, last) {
  if (!last) return items;
  const at = items.findIndex((i) => i.id === last);
  return at < 0 ? [] : items.slice(at + 1);
}

export function cardItems(c, items) {
  const a = items.findIndex((i) => i.id === c.from), b = items.findIndex((i) => i.id === c.last);
  return a < 0 ? [] : items.slice(a, b < 0 ? undefined : b + 1);
}

// The catch-up is made while the user is away and kept, across visits and reloads, until they remove it.
export class Since {
  constructor(key) {
    this.key = `herdr-chat:since:${key}`;
    this.here = true;
    this.pending = null;
    this.latest = null;
    this.changedAt = Date.now();
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(this.key) ?? "null"); } catch {}
    this.seen = saved?.seen ?? null;
    this.card = saved?.card ?? null;
    this.tried = saved?.tried ?? null;
  }

  save() {
    try { localStorage.setItem(this.key, JSON.stringify({ seen: this.seen, card: this.card, tried: this.tried })); } catch {}
  }

  // Returns a summary to ask for, if one is due.
  tick(here, items, idle, now = Date.now()) {
    const latest = lastId(items);
    if (latest !== this.latest) { this.latest = latest; this.changedAt = now; }
    if (here !== this.here) {
      this.here = here;
      // A card still up keeps the departure it covers, so the next one grows it rather than starting over.
      if (!here && !this.card && latest) { this.seen = { at: now, last: latest }; this.save(); }
    }
    if (here || !this.seen || this.pending || !latest || now - this.seen.at < AWAY_MS) return null;
    if (latest === this.card?.last || latest === this.tried) return null;
    const fresh = after(items, this.seen.last);
    if (!fresh.length || !isALot(fresh)) return null;
    const settled = idle && now - this.changedAt >= DORMANT_MS;
    const stale = !idle && now - (this.card?.made ?? this.seen.at) >= BUSY_MS;
    if (!settled && !stale) return null;
    this.pending = { from: fresh[0].id, last: latest, busy: !idle };
    return this.pending;
  }

  answer(id, text, error) {
    const p = this.pending;
    if (p?.asked !== id) return;
    this.pending = null;
    this.tried = p.last;
    if (!error && text) this.card = { from: p.from, last: p.last, busy: p.busy, summary: text, error: null, leftAt: this.seen.at, made: Date.now() };
    else if (!this.card) this.card = { from: p.from, last: p.last, busy: p.busy, summary: null, error: error ?? "empty answer", leftAt: this.seen.at, made: Date.now() };
    this.save();
  }

  // What's on screen now counts as seen, so a later card covers only what comes after.
  hide(items = []) {
    this.card = null;
    this.pending = null;
    const latest = lastId(items);
    this.seen = latest ? { at: Date.now(), last: latest } : null;
    this.save();
  }
}

export function parseSummary(text) {
  const out = { now: null, points: [], needs: null, rest: [] };
  for (const raw of (text ?? "").split("\n")) {
    const l = raw.trim();
    if (!l) continue;
    const m = l.match(/^\**(NOW|NEEDS):?\**:?\s*(.*)$/i);
    if (m) out[m[1].toLowerCase()] = m[2] || null;
    else if (/^[-•*]\s+/.test(l)) out.points.push(l.replace(/^[-•*]\s+/, ""));
    else out.rest.push(l);
  }
  if (out.needs && /^\W*(none|nothing|n\/a)\b/i.test(out.needs)) out.needs = null;
  return out;
}

export function sinceCard(c, items, pending, t, { onJump, onHide, onOff, onSelect }) {
  const md = (id, text, size, color) => selects(TextView.markdown(id, text).selectable(true).text_size(size).text_color(color).w_full(), id, onSelect);
  const fresh = cardItems(c, items);
  const stats = facts(fresh, c.busy);
  const wait = waiting(items);
  const sum = c.summary ? parseSummary(c.summary) : null;
  const needs = [wait && `Waiting for ${wait}`, sum?.needs].filter(Boolean);
  const small = (text, color = t.muted) => div().text_size(12.5).text_color(color).child(text);
  const chip = (text) => div().px(8).h(20).flex().items_center().rounded(10).bg(t.hover).text_size(11.5).text_color(t.muted).child(text);
  const point = (text, i) => h_flex().gap(8).items_start()
    .child(div().flex_none().w(10).text_size(13).text_color(t.accent).child("›"))
    .child(div().flex_1().min_w(0).child(md(`since-p${i}`, text, 13, t.muted)));
  return v_flex().id("since-card").w_full().max_w(840).p(14).gap(10).rounded(12).bg(t.raised).border_1().border_color(t.border)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(h_flex().gap(8).items_center()
      .child(div().text_size(13.5).font_semibold().child("Since you left"))
      .child(div().flex_1().min_w(0).text_size(12).text_color(t.dim).child(`covers ${span(c.made - c.leftAt)}`))
      .child(div().id("since-hide").flex_none().size(22).flex().items_center().justify_center().rounded(6).text_color(t.muted)
        .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => onHide(cx)).child("×")))
    .when(stats.length > 0, (el) => el.child(h_flex().flex_wrap().gap(6).children(stats.map(chip))))
    .when(Boolean(sum), (el) => el.child(v_flex().gap(6)
      .when(Boolean(sum.now), (e) => e.child(div().w_full().font_semibold().child(md("since-now", sum.now.replace(/\*\*/g, ""), 14.5, t.foreground))))
      .when(sum.points.length > 0, (e) => e.child(v_flex().gap(2).children(sum.points.map(point))))
      .when(sum.rest.length > 0, (e) => e.child(md("since-rest", sum.rest.join(" "), 13, t.muted)))))
    .when(Boolean(pending), (el) => el.child(small("Updating…", t.dim)))
    .when(Boolean(c.error), (el) => el.child(small(`No summary: ${c.error}`, t.dim)))
    .when(needs.length > 0, (el) => el.child(v_flex().gap(3).px(10).py(8).rounded(8).border_1().border_color(t.accent).bg(t.surface)
      .child(div().text_size(11.5).font_semibold().text_color(t.accent).child("Needs you"))
      .children(needs.map((n, i) => md(`since-n${i}`, n, 13, t.foreground)))))
    .child(h_flex().gap(8).items_center()
      .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.dim).child(c.summary ? "Summary by Haiku, may be wrong" : ""))
      .child(div().id("since-off").flex_none().px(8).h(26).flex().items_center().rounded(8).text_size(12).text_color(t.dim).cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.muted)).tooltip("Stop showing this in all chats (/since turns it back on)").on_click((_e, cx) => onOff(cx)).child("Turn off"))
      .child(div().id("since-jump").flex_none().px(10).h(26).flex().items_center().rounded(8).text_size(12).cursor_pointer()
        .border_1().border_color(t.border).hover((s) => s.bg(t.hover)).on_click((_e, cx) => onJump(cx)).child("Jump to where you left")));
}
