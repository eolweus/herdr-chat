import { div, svg } from "gpui-kit";
import { v_flex, h_flex, TextView, EditorState, Editor } from "gpui-base";
import { settings } from "herdr";
import { plainText, selects } from "./plain.js";
import { spinner } from "./spin.js";

const LANG = {
  ts: "js", tsx: "js", typescript: "js", javascript: "js", jsx: "js", mjs: "js", cjs: "js",
  sh: "bash", shell: "bash", zsh: "bash", console: "bash", shellscript: "bash",
  output: "bash", log: "bash",
  py: "python", rs: "rust", yml: "yaml", toml: "yaml", jsonc: "json", md: "markdown", golang: "go",
};

const LINE = 20;
const WIDE = 420;

export const language = (lang) => LANG[lang] ?? lang ?? "";

const ROW = /^\s*\|.*\|\s*$/;
const RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

// Tables come out of prose as their own parts; `code` keeps the source so find searches it like a code block.
function proseParts(text) {
  const out = [], lines = text.split("\n");
  let prose = [];
  for (let i = 0; i < lines.length; i++) {
    if (ROW.test(lines[i]) && RULE.test(lines[i + 1] ?? "")) {
      let j = i + 2;
      while (j < lines.length && ROW.test(lines[j])) j++;
      if (prose.join("").trim()) out.push({ kind: "md", text: prose.join("\n") });
      prose = [];
      out.push({ kind: "table", code: lines.slice(i, j).join("\n") });
      i = j - 1;
    } else prose.push(lines[i]);
  }
  if (prose.length) out.push({ kind: "md", text: prose.join("\n") });
  return out;
}

const cells = (line) => {
  const row = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const out = [];
  let cur = "", tick = false;
  for (let i = 0; i < row.length; i++) {
    const c = row[i];
    if (c === "\\" && row[i + 1] === "|") { cur += "|"; i++; }
    else if (c === "`") { tick = !tick; cur += c; }
    else if (c === "|" && !tick) { out.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
};

// Herdr's native Markdown table changes height from one render to the next, which made the chat re-anchor its scroll forever.
function table(id, src, t, size, onLink, onSelect) {
  const [head, , ...body] = src.split("\n").map(cells);
  const n = head.length;
  const rows = [head, ...body].map((r) => Array.from({ length: n }, (_, k) => r[k] ?? ""));
  const weight = Array.from({ length: n }, (_, k) => Math.min(60, Math.max(6, ...rows.map((r) => r[k].length))));
  // Room for about two words a column; a pane narrower than that scrolls the table instead of squeezing it.
  const min = weight.reduce((sum, w) => sum + Math.min(w, 14) * 7 + 20, 0);
  const grid = v_flex().w_full().min_w(min)
    .children(rows.map((r, ri) => h_flex().w_full().items_start()
      .when(ri > 0, (el) => el.border_t_1().border_color(t.border))
      .when(ri === 0, (el) => el.bg(t.raised).font_semibold())
      .children(r.map((c, k) => div().flex_basis(0).flex_grow(weight[k]).min_w(0).px(10).py(6)
        .when(k > 0, (el) => el.border_l_1().border_color(t.border))
        .child(TextView.markdown(`${id}:${ri}:${k}`, c || " ").selectable(true).text_size(size - 1).w_full()
          .map((el) => onLink ? el.on_link_click(onLink) : el)
          .map((el) => selects(el, `${id}:${ri}:${k}`, onSelect)))))));
  const box = div().id(id).w_full().rounded(8).border_1().border_color(t.border);
  return (min > WIDE ? box.overflow_x_scroll() : box.overflow_hidden()).child(grid);
}

// Splits fenced code out of markdown; an unclosed fence (still streaming) is marked open.
export function split(text) {
  const parts = [];
  let prose = [];
  let code = null;
  for (const line of text.split("\n")) {
    const fence = line.match(/^\s*(```+|~~~+)\s*([\w+#.-]*)/);
    if (code) {
      if (fence && fence[1][0] === code.mark[0] && fence[1].length >= code.mark.length && !line.trim().slice(fence[1].length)) {
        parts.push({ kind: "code", lang: code.lang, code: code.lines.join("\n"), open: false });
        code = null;
      } else code.lines.push(line);
    } else if (fence) {
      if (prose.length) parts.push(...proseParts(prose.join("\n")));
      prose = [];
      code = { mark: fence[1], lang: fence[2].toLowerCase(), lines: [] };
    } else prose.push(line);
  }
  if (code) parts.push({ kind: "code", lang: code.lang, code: code.lines.join("\n"), open: true });
  else if (prose.length) parts.push(...proseParts(prose.join("\n")));
  return parts.filter((p) => p.kind !== "md" || p.text.trim());
}

// Keys past the documented ones (property, tag, attribute…) are passed through in case the highlighter takes them.
export function syntax(t) {
  return {
    keyword: t.ansi5, string: t.ansi2, "string.escape": t.ansi6, "string.special": t.ansi6, comment: t.dim,
    function: t.ansi4, type: t.ansi3, constructor: t.ansi3, number: t.ansi6, constant: t.ansi6, boolean: t.ansi6,
    operator: t.ansi6, punctuation: t.muted, property: t.ansi1, "variable.special": t.ansi1,
    tag: t.ansi1, attribute: t.ansi3, label: t.ansi4, title: t.ansi4,
  };
}

// Editors are retained state: made in handlers with prepare(), only looked up while rendering.
export class CodeCache {
  constructor() { this.map = new Map(); }

  prepare(key, lang, code, t) {
    const hit = this.map.get(key);
    if (hit) {
      if (hit.code !== code) { hit.state.set_value(code); hit.code = code; }
      return;
    }
    const state = EditorState.new({
      language: language(lang), value: code, readonly: true, line_numbers: false, folding: false,
      font_family: settings().font_family, font_size: 12.5, syntax: syntax(t),
    });
    this.map.set(key, { state, code });
  }

  prepareText(id, text, t) {
    split(text).forEach((p, i) => { if (p.kind === "code" && !p.open) this.prepare(`${id}:${i}`, p.lang, p.code, t); });
  }

  peek(key) {
    return this.map.get(key)?.state ?? null;
  }

  clear() {
    for (const { state } of this.map.values()) state.release();
    this.map.clear();
  }
}

const SHELLS = new Set(["bash", "sh", "shell", "zsh", "console"]);

const commandOf = (label, code) => (label === "console"
  ? code.split("\n").filter((l) => /^\s*\$ /.test(l)).map((l) => l.replace(/^\s*\$ /, "")).join("\n")
  : code);

function runOutput(r, t, id, onDismiss, onSelect) {
  const text = r.output.trimEnd();
  return v_flex().w_full().border_t_1().border_color(t.border).px(10).py(6).gap(4)
    .child(h_flex().gap(6).items_center().text_size(11).text_color(t.dim)
      .child(r.status === "running" ? div().text_color(t.working).child(spinner()) : div().text_color(r.code === 0 ? t.done : t.blocked).child(r.code === 0 ? "✓" : "✕"))
      .child(div().flex_1().child(r.status === "running" ? "Running…" : r.code === 0 ? "Done" : `Exit code ${r.code}`))
      .when(r.status !== "running", (el) => el.child(div().id(`run-x-${id}`).px(4).rounded(4).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => onDismiss(cx)).child("✕"))))
    .when(Boolean(text), (el) => el.child(div().id(`run-out-${id}`).max_h(220).overflow_y_scrollbar()
      .child(plainText(`run-text-${id}`, text, { size: 12, color: t.muted, font: settings().font_family, onSelect }))));
}

// The editor doesn't report selections, so its range is read when a press that began in it is let go.
const pressedOutside = new WeakSet();

// The code editor always leaves at least half its height, or three rows, empty below the last line to
// scroll into. Making it that much taller than its clipped box leaves nothing to scroll.
function codeView(state, lines, id, onSelect) {
  const h = lines * LINE + 12;
  return div().w_full().h(h).overflow_hidden().px(4).pt(6)
    .when(Boolean(onSelect), (el) => el
      .on_mouse_down_out((e) => { if (e.button === "left") pressedOutside.add(state); })
      .on_window_mouse_up("left", (e, cx) => {
        if (pressedOutside.delete(state)) return;
        const { start, end } = state.selected_range();
        const text = state.value().slice(Math.min(start, end), Math.max(start, end));
        onSelect(`code:${id}`, text.trim() ? { text, position: e.position } : null, cx);
      }))
    .child(div().w_full().h(2 * h + 3 * LINE).child(Editor.new(state).size_full()));
}

function copyButton(id, code, t, onCopy, copied) {
  return div().id(`copy-${id}`).flex_none().size(22).flex().items_center().justify_center().rounded(5).cursor_pointer().bg(t.surface)
    .text_color(copied ? t.done : t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(copied ? "Copied" : "Copy")
    .on_click((_e, cx) => onCopy(id, code, cx)).child(svg(`mods/herdr-chat/icons/${copied ? "check" : "copy"}.svg`).size(13));
}

export function codeBlock(state, code, t, { label, maxLines = 40, onRun, runs, id, onCopy, copied, onSelect } = {}) {
  const lines = Math.min(code.split("\n").length, maxLines);
  const run = onRun && SHELLS.has(label ?? "");
  const r = run ? runs?.get(id) : null;
  const copy = onCopy && id ? copyButton(id, code, t, onCopy, copied === id) : null;
  return v_flex().relative().w_full().rounded(8).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
    .when(Boolean(copy && !label), (el) => el.child(div().absolute().top(5).right(6).child(copy)))
    .when(Boolean(label), (el) => el.child(h_flex().px(10).pt(6).gap(4).items_center().text_size(11).text_color(t.dim)
      .child(div().flex_1().child(label))
      .when(Boolean(copy), (el) => el.child(copy))
      .when(run, (el) => el.child(h_flex().id(`run-${id}`).gap(4).px(6).py(1).rounded(5).items_center().cursor_pointer()
        .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Run here · Shift-click to run in a terminal")
        .on_click((e, cx) => onRun(id, commandOf(label, code), e.modifiers.shift, cx))
        .child("▶").child(r ? "Run again" : "Run")))))
    .child(codeView(state, lines, id, onSelect))
    .when(Boolean(r), (el) => el.child(runOutput(r, t, id, (cx) => onRun(id, null, false, cx), onSelect)));
}

export function markdown(id, text, t, codes, { size = 14, onRun, runs, links, onLink, onSelect, highlight, onCopy, copied } = {}) {
  const parts = split(text);
  return v_flex().w_full().gap(10).children(parts.map((p, i) => {
    if (p.kind === "md") return TextView.markdown(`${id}:${i}`, links ? links.linkify(p.text) : p.text).selectable(true).text_size(size).w_full()
      .map((el) => onLink ? el.on_link_click(onLink) : el)
      .map((el) => selects(el, `${id}:${i}`, onSelect))
      .map((el) => (highlight?.(`${id}:${i}`) ?? []).reduce((e, [a, b, c]) => e.highlight_range(a, b, c), el));
    const hits = highlight?.(`${id}:${i}`) ?? [];
    if (p.kind === "table") return hits.length
      ? selects(hits.reduce((e, [a, b, c]) => e.highlight_range(a, b, c), TextView.markdown(`${id}:${i}:find`, p.code).selectable(true).text_size(size).w_full()), `${id}:${i}:find`, onSelect)
      : table(`${id}:${i}`, p.code, t, size, onLink, onSelect);
    const state = p.open ? null : codes.peek(`${id}:${i}`);
    if (!state || hits.length) {
      const fence = "```" + p.lang + "\n";
      const key = `${id}:${i}${hits.length ? ":find" : ""}`;
      return selects(hits.reduce((e, [a, b, c]) => e.highlight_range(fence.length + a, fence.length + b, c),
        TextView.markdown(key, fence + p.code + "\n```").selectable(true).text_size(size).w_full()), key, onSelect);
    }
    return codeBlock(state, p.code, t, { label: p.lang, maxLines: 400, onRun, runs, id: `${id}-${i}`, onCopy, copied, onSelect });
  }));
}

const tint = (hex, alpha) => (/^#[0-9a-f]{6}$/i.test(hex ?? "") ? `${hex}${alpha}` : hex);

export function diffBlock(id, detail, t, mono, { maxLines = 30, onSelect } = {}) {
  const lines = detail.split("\n");
  const runs = [];
  for (const l of lines.slice(0, maxLines)) {
    const sign = l[0] === "+" || l[0] === "-" ? l[0] : "";
    if (runs.at(-1)?.sign === sign) runs.at(-1).lines.push(l);
    else runs.push({ sign, lines: [l] });
  }
  return v_flex().w_full().py(6).rounded(8).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
    .font_family(mono).text_size(12)
    .children(runs.map(({ sign, lines }, i) => {
      const bg = sign === "+" ? tint(t.ansi2, "22") : sign === "-" ? tint(t.ansi1, "22") : null;
      return div().w_full().px(10).when(Boolean(bg), (el) => el.bg(bg))
        .child(plainText(`diff-${id}:${i}`, lines.join("\n"), { size: 12, color: sign ? t.foreground : t.dim, font: mono, onSelect }));
    }))
    .when(lines.length > maxLines, (el) => el.child(div().px(10).pt(2).text_color(t.dim).child(`… ${lines.length - maxLines} more lines`)));
}
