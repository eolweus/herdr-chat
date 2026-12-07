import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { openFile } from "./filelinks.js";

// Highlights the docmark MCP server made (herdr-mods/docmark): its results are JSON with the doc, the layer
// file the Files viewer reads, the chat they belong to, and one entry per highlight.
const TOOL = /^mcp__docmark__highlight$/;

function parse(item) {
  if (item.kind !== "tool" || !TOOL.test(item.name) || item.status !== "ok" || !item.result) return null;
  try {
    const r = JSON.parse(item.result);
    return r?.doc && r.layer ? r : null;
  } catch {
    return null;
  }
}

// One entry per document, highlights in the order they were made.
export function docRefs(items) {
  const docs = new Map();
  for (const item of items) {
    const r = parse(item);
    if (!r) continue;
    const d = docs.get(r.doc) ?? { doc: r.doc, layer: r.layer, chat: r.chat ?? null, highlights: [] };
    d.highlights.push(...r.highlights.filter((h) => h.id));
    docs.set(r.doc, d);
  }
  return [...docs.values()];
}

export function findRef(items, id) {
  for (const d of docRefs(items)) if (d.highlights.some((h) => h.id === id)) return d;
  return null;
}

// The reply that cites a highlight: the first text after the tool call that made it.
export function replyOf(items, id) {
  const at = items.findIndex((i) => parse(i)?.highlights?.some((h) => h.id === id));
  if (at < 0) return null;
  for (let i = at + 1; i < items.length && items[i].kind !== "user"; i++) if (items[i].kind === "text") return items[i].id;
  return items[at].id;
}

// A passage quoted from a doc, with where it is so Claude can open it.
export function docQuote(q, chatMachine) {
  const where = q.line ? `:${q.line}` : q.page ? `, page ${q.page}` : "";
  const on = (q.machine ?? null) !== (chatMachine ?? null) ? `${q.machine ?? "the Mac"}:` : "";
  return `${q.text.trim()}\n\n— ${on}${q.path}${where}`;
}

export function openCompanion(view, d, focus, cx) {
  openFile(cx, d.doc, view.machine, { beside: view.pane, mark: { layer: d.layer, chat: d.chat, highlight: focus ?? d.highlights[0]?.id ?? null } });
}

export function referencesRow(docs, t, view) {
  if (!docs.length) return [];
  return [v_flex().w_full().mt(6).gap(6).children(docs.map((d) => {
    const name = d.doc.split("/").pop();
    return v_flex().gap(5).px(10).py(8).rounded(8).border_1().border_color(t.border).bg(t.surface)
      .child(h_flex().gap(8).items_center().text_size(12)
        .child(div().flex_none().text_color(t.dim).child("References in"))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).font_semibold().tooltip(d.doc).child(name))
        .child(div().id(`companion-${d.layer}`).flex_none().px(9).py(3).rounded(6).cursor_pointer().text_size(12)
          .bg(t.solid).text_color(t.solid_foreground).hover((s) => s.opacity(0.85))
          .on_click((_e, cx) => openCompanion(view, d, null, cx)).child("Open companion view")))
      .child(h_flex().gap(5).flex_wrap().children(d.highlights.map((h) =>
        h_flex().id(`ref-${h.id}`).max_w(280).gap(5).items_center().px(6).py(2).rounded(6).cursor_pointer().text_size(11.5)
          .bg(t.raised).text_color(t.muted).hover((s) => s.text_color(t.foreground).bg(t.hover))
          .tooltip(h.note ?? h.snippet).on_click((_e, cx) => openCompanion(view, d, h.id, cx))
          .child(div().flex_none().font_semibold().text_color(t.foreground).child(String(h.n)))
          .child(div().min_w(0).truncate().child(h.note ?? h.snippet)))));
  }))];
}
