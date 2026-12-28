import { v_flex, TextView } from "gpui-base";

const NB = "\u00a0";
const CHUNK = 1000;
const memo = new Map();

const esc = (line) => line.replace(/\r/g, "").replace(/\t/g, "    ").replace(/[!-/:-@[-`{-~]/g, "\\$&")
  .replace(/^ /, NB).replace(/ {2,}/g, (m) => " " + NB.repeat(m.length - 1)) || NB;

// Herdr's text view blanks a long text on each redraw, so it's drawn in chunks.
function chunksOf(text) {
  const hit = memo.get(text);
  if (hit) return hit;
  const out = [];
  let cur = [], size = 0;
  const flush = () => { if (cur.length) out.push(cur.join("  \n")); cur = []; size = 0; };
  for (const line of text.split("\n")) {
    for (let i = 0; i === 0 || i < line.length; i += CHUNK) {
      const piece = line.slice(i, i + CHUNK);
      if (size + piece.length > CHUNK) flush();
      cur.push(esc(piece));
      size += piece.length + 1;
    }
  }
  flush();
  if (memo.size > 300) memo.clear();
  memo.set(text, out);
  return out;
}

// Text shown as written, not as Markdown; a plain div's text can't be selected.
export function plainText(id, text, { size, color, font, onSelect } = {}) {
  return v_flex().min_w(0).children(chunksOf(text).map((md, k) => TextView.markdown(`${id}:p${k}`, md).selectable(true).text_size(size)
    .when(Boolean(color), (el) => el.text_color(color))
    .when(Boolean(font), (el) => el.font_family(font))
    .map((el) => selects(el, `${id}:p${k}`, onSelect))));
}

export const selects = (el, key, onSelect) => (onSelect ? el.on_selection_change((sel, cx) => onSelect(key, sel, cx)) : el);
