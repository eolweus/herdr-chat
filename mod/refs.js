import { TextView } from "gpui-base";
import { panes, run, shared, spaces } from "herdr";

// What "Copy reference" in the sidebar menu (herdr-mods' space-sections) puts on the clipboard.
const REF = /Herdr (chat|terminal) "((?:[^"\\]|\\.)*)" \(([^)]*)\)\. Read it with: (\S*herdr-ref (?:chat|term) \S+)|Herdr space "((?:[^"\\]|\\.)*)" \(([^)]*)\)\. Read what's in it with:(?:\n- [^\n]*?: \S*herdr-ref (?:chat|term) \S+)*/g;
const OPEN = "⟪", CLOSE = "⟫";

export function findRefs(text) {
  return [...(text ?? "").matchAll(REF)].map((m) => {
    const [, kind, name, where, cmd, space, place] = m;
    if (space !== undefined) {
      const [machine] = place.split(" · ");
      return { full: m[0], at: m.index, kind: "space", name: space || "untitled", where: place, machine: machine === "mac" ? null : machine };
    }
    const target = cmd.split(" ").pop();
    const [machine, id] = kind === "chat" ? target.split(":") : target.split("/");
    return { full: m[0], at: m.index, kind, name: name || "untitled", where, cmd, machine: machine === "mac" ? null : machine, id };
  });
}

// The box shows a reference as ⟪name⟫; `refs` maps each token back to its full text.
export function compact(value, refs) {
  const found = findRefs(value);
  if (!found.length) return null;
  let out = value;
  for (const r of found) {
    let token = `${OPEN}${r.name}${CLOSE}`;
    for (let n = 2; refs.has(token) && refs.get(token) !== r.full; n++) token = `${OPEN}${r.name} ${n}${CLOSE}`;
    refs.set(token, r.full);
    out = out.replace(r.full, token);
  }
  return out;
}

// An edit that cut into a token takes the whole token out.
export function broken(prev, value, refs) {
  if (value.length >= prev.length) return null;
  for (const token of refs.keys()) {
    const at = prev.indexOf(token);
    if (at < 0 || value.includes(token)) continue;
    let a = 0;
    while (a < value.length && prev[a] === value[a]) a++;
    if (a < at || a >= at + token.length) continue;
    refs.delete(token);
    const cut = prev.length - value.length;
    return prev.slice(0, at) + prev.slice(Math.max(at + token.length, a + cut));
  }
  return null;
}

export function expand(text, refs) {
  let out = text;
  for (const [token, full] of refs) out = out.split(token).join(full);
  return out;
}

// Queued messages show references as ⟪name⟫.
export function shortRefs(text) {
  let out = text;
  for (const r of findRefs(text)) out = out.replace(r.full, `${OPEN}${r.name}${CLOSE}`);
  return out;
}

function goTo(r) {
  if (r.kind === "space") {
    const s = spaces().find((x) => x.name === r.name && (x.machine ?? null) === r.machine);
    if (s) run("space.select", { id: s.id });
    return Boolean(s);
  }
  const pane = r.kind === "chat"
    ? panes().find((p) => p.mod === "herdr-chat" && shared(`herdr-chat:info:${p.pane}`)?.key === r.id && (shared(`herdr-chat:info:${p.pane}`)?.machine ?? null) === r.machine)
    : panes().find((p) => p.terminal && p.terminal.split("/").pop() === r.id && (p.terminal.includes("/") ? p.terminal.split("/")[0] : null) === r.machine);
  if (pane) run("pane.focus", { pane: pane.pane });
  return Boolean(pane);
}

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// A sent message as selectable rich text, where each reference is a link by its name.
const userHtml = new Map();

function buildUserHtml(text) {
  const found = findRefs(text);
  let html = "", at = 0;
  found.forEach((r, i) => {
    html += esc(text.slice(at, r.at)) + `<a href="herdr-ref://${i}"><u>${esc(r.name)}</u></a>`;
    at = r.at + r.full.length;
  });
  html += esc(text.slice(at));
  // HTML would fold runs of spaces and leading indentation.
  html = html.replace(/\t/g, "    ").replace(/ {2,}/g, (s) => " " + "&nbsp;".repeat(s.length - 1)).replace(/^ /gm, "&nbsp;");
  return { found, html: `<p>${html.replace(/\n/g, "<br>")}</p>` };
}

export function userText(id, text) {
  let hit = userHtml.get(id);
  if (hit?.text !== text) {
    hit = { text, ...buildUserHtml(text) };
    userHtml.set(id, hit);
  }
  const { found, html } = hit;
  return TextView.html(id, html).selectable(true).text_size(14)
    .on_link_click((url, cx) => { const r = found[Number(url.replace(/^herdr-ref:\/*/, ""))]; if (r) goTo(r); else cx.open_url(url); });
}
