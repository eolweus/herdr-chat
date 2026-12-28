import { div, svg } from "gpui-kit";
import { h_flex, v_flex, TextView } from "gpui-base";
import { focused, panes, run, shared, spaces } from "herdr";
import { openFile } from "./filelinks.js";
import { localName, machineOf } from "./machine.js";
import { selects } from "./plain.js";

// References as Copy reference writes them: one address form, machine/kind:id, after the older sentences herdr-mods still makes.
const REF = /Herdr (chat|terminal) "((?:[^"\\]|\\.)*)" \(([^)]*)\)\. Read it with: (\S*herdr-ref (?:chat|term) \S+)|Herdr space "((?:[^"\\]|\\.)*)" \(([^)]*)\)\. Read what's in it with:(?:\n- [^\n]*?: \S*herdr-ref (?:chat|term) \S+)*|Herdr doc "((?:[^"\\]|\\.)*)" \(([^)]*)\)\. Read it with: \S*herdr-ref doc (\S+)|Herdr (chat|terminal|doc) "((?:[^"\\]|\\.)*)" \(([^)]*)\), read with \S*herdr-ref ([\w.-]+)\/(chat|term|doc):(\S+)|Herdr space "((?:[^"\\]|\\.)*)" \(([^)]*)\), [\w.-]+\/space:\S+; what's in it:(?:\n- [^\n]*?, read with \S*herdr-ref [\w.-]+\/(?:chat|term):\S+)*/g;
const OPEN = "⟪", CLOSE = "⟫";

const quoted = (s) => String(s ?? "").replace(/["\\]/g, "\\$&");

export function docRef(path, machine, line) {
  const m = machine ?? localName(), name = quoted(path.split("/").pop());
  const where = path.replace(/^\/(?:Users|home)\/[^/]+/, "~");
  return `Herdr doc "${name}" (${m} · ${where}${line ? `, line ${line}` : ""}), read with herdr-ref ${m}/doc:${path.replace(/[% ]/g, encodeURIComponent)}${line ? `:${line}` : ""}`;
}

export function chatRef({ title, machine, folder, key }) {
  const m = machine ?? localName();
  return `Herdr chat "${quoted(title || "untitled")}" (${m} · ${folder || "?"}), read with herdr-ref ${m}/chat:${key}`;
}

export function findRefs(text) {
  return [...(text ?? "").matchAll(REF)].map((m) => {
    const [, kind, name, where, cmd, oldSpace, oldPlace, doc, docAt, docTarget, nKind, nName, nWhere, nMachine, nType, nId, nSpace, nPlace] = m;
    const space = oldSpace ?? nSpace, place = oldPlace ?? nPlace;
    if (nKind !== undefined) {
      if (nType === "doc") {
        const [, path, line] = nId.match(/^(.*?)(?::(\d+))?$/);
        return { full: m[0], at: m.index, kind: "doc", name: nName || "untitled", where: nWhere, machine: machineOf(nMachine), path: decodeURIComponent(path), line: line ? Number(line) : null };
      }
      return { full: m[0], at: m.index, kind: nType === "term" ? "terminal" : "chat", name: nName || "untitled", where: nWhere, cmd: `herdr-ref ${nMachine}/${nType}:${nId}`, machine: machineOf(nMachine), id: nId };
    }
    if (doc !== undefined) {
      const [, machine, path, line] = docTarget.match(/^([^:]+):(.*?)(?::(\d+))?$/);
      return { full: m[0], at: m.index, kind: "doc", name: doc || "untitled", where: docAt, machine: machineOf(machine), path: decodeURIComponent(path), line: line ? Number(line) : null };
    }
    if (space !== undefined) {
      const chats = [...m[0].matchAll(/^- chat "((?:[^"\\]|\\.)*)" \(([^)]*)\).*herdr-ref (?:chat (\S+)|([\w.-]+)\/chat:(\S+))$/gm)];
      if (chats.length === 1) {
        const [, chat, at, old, nm, nid] = chats[0];
        const [machine, id] = old ? old.split(":") : [nm, nid];
        return { full: m[0], at: m.index, kind: "chat", name: chat || "untitled", where: at, machine: machineOf(machine), id };
      }
      const [machine] = place.split(" · ");
      return { full: m[0], at: m.index, kind: "space", name: space || "untitled", where: place, machine: machineOf(machine) };
    }
    const target = cmd.split(" ").pop();
    const [machine, id] = kind === "chat" ? target.split(":") : target.split("/");
    return { full: m[0], at: m.index, kind, name: name || "untitled", where, cmd, machine: machineOf(machine), id };
  });
}

// A pasted reference becomes one token in the box: it shows as a pill, and the box's value keeps the full text.
// A token can't hold a line break, so a multi-line reference keeps a stand-in until it is sent.
const NL = "\uE000";
export const unflattenRefs = (text) => text.replaceAll(NL, "\n");

export function tokenizeRefs(input) {
  const taken = input.tokens().map((x) => x.range);
  const found = findRefs(unflattenRefs(input.value())).filter((r) => !taken.some((x) => r.at < x.end && x.start < r.at + r.full.length));
  for (const r of found.reverse()) input.replace_range_with_token({ start: r.at, end: r.at + r.full.length }, { id: `ref-${r.at}-${r.name}`, text: r.full.replaceAll("\n", NL), label: r.name });
}

// Queued messages show references as ⟪name⟫.
export function shortRefs(text) {
  let out = text;
  for (const r of findRefs(text)) out = out.replace(r.full, `${OPEN}${r.name}${CLOSE}`);
  return out;
}

const KIND = { chat: ["bot", "Chat"], terminal: ["terminal", "Terminal"], space: ["folder", "Space"], doc: ["file", "Doc"] };

function pill(r, t) {
  const [icon] = KIND[r.kind];
  return h_flex().gap(5).items_center().px(8).h(20).rounded(10).border_1().border_color(t.border).bg(t.raised)
    .text_size(12).text_color(t.foreground)
    .child(svg(`mods/herdr-chat/icons/${icon}.svg`).size(11).text_color(t.muted))
    .child(div().max_w(220).truncate().child(r.name));
}

// How the box draws a reference token.
export function refToken(token, t) {
  const r = findRefs(unflattenRefs(token.token.text))[0];
  return r ? pill(r, t) : null;
}

export function openRefToken(event, cx) {
  const r = findRefs(unflattenRefs(event.token.text))[0];
  if (r) goTo(r, cx);
}

// The references a sent message carries, as pills under it.
export function refPills(text, t, idPrefix) {
  const found = findRefs(text);
  if (!found.length) return null;
  return h_flex().gap(6).flex_wrap().justify_end().children(found.map((r, i) => div().id(`${idPrefix}-${i}`).cursor_pointer()
    .hover((s) => s.opacity(0.8)).tooltip(`${KIND[r.kind][1]} on ${r.where}. Click to go to it if it's open.`)
    .on_click((_e, cx) => { cx.stop_propagation(); goTo(r, cx); })
    .child(pill(r, t))));
}

function goTo(r, cx) {
  if (r.kind === "doc") {
    openFile(cx, r.path, r.machine, { line: r.line, beside: focused()?.pane ?? null });
    return true;
  }
  if (r.kind === "space") {
    const s = spaces().find((x) => x.name === r.name && (x.machine ?? null) === r.machine);
    if (s) run("space.select", { id: s.id });
    return Boolean(s);
  }
  const chats = r.kind === "chat" ? shared("herdr-chat:chats") ?? {} : null;
  const pane = r.kind === "chat"
    ? panes().find((p) => p.mod === "herdr-chat" && chats[p.pane]?.key === r.id && (chats[p.pane]?.machine ?? null) === r.machine)
    : panes().find((p) => p.terminal && p.terminal.split("/").pop() === r.id && (p.terminal.includes("/") ? p.terminal.split("/")[0] : null) === r.machine);
  if (pane) run("pane.focus", { pane: pane.pane });
  return Boolean(pane);
}

// Markdown, every character escaped, in chunks: Herdr's text view blanks a long text on each redraw.
const esc = (s) => s.replace(/[\\`*_{}\[\]()#+\-.!|<>~&]/g, "\\$&")
  .replace(/\t/g, "    ").replace(/ {2,}/g, (m) => " " + "\u00a0".repeat(m.length - 1)).replace(/^ /gm, "\u00a0");
const CHUNK = 1000;

const userMd = new Map();

function buildUserMd(text) {
  const found = findRefs(text);
  let md = "", at = 0;
  found.forEach((r, i) => {
    md += esc(text.slice(at, r.at)) + `[${esc(r.name)}](herdr-ref://${i})`;
    at = r.at + r.full.length;
  });
  md += esc(text.slice(at));
  const chunks = [];
  for (const para of md.split(/\n{2,}/)) {
    const last = chunks.at(-1);
    if (last && last.md.length + para.length < CHUNK) { last.md += `\n\n${para.replace(/\n/g, "  \n")}`; continue; }
    let gap = chunks.length > 0;
    for (const line of para.split("\n")) {
      const cur = chunks.at(-1);
      if (!gap && cur && cur.md.length + line.length < CHUNK) cur.md += `  \n${line}`;
      else chunks.push({ md: line, gap });
      gap = false;
    }
  }
  return { found, chunks };
}

export function userText(id, text, onSelect) {
  let hit = userMd.get(id);
  if (hit?.text !== text) {
    hit = { text, ...buildUserMd(text) };
    userMd.set(id, hit);
  }
  const { found, chunks } = hit;
  const onLink = (url, cx) => { const r = found[Number(url.replace(/^herdr-ref:\/*/, ""))]; if (r) goTo(r, cx); else cx.open_url(url); };
  return v_flex().children(chunks.map((c, k) => div().when(c.gap, (el) => el.mt(10))
    .child(TextView.markdown(`${id}:${k}`, c.md).selectable(true).text_size(14).on_link_click(onLink)
      .map((el) => selects(el, `${id}:${k}`, onSelect)))));
}
