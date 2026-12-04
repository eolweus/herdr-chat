import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, run, shared } from "herdr";

// What "Copy reference" in the sidebar menu (herdr-mods' space-sections) puts on the clipboard.
const REF = /Herdr (chat|terminal) "((?:[^"\\]|\\.)*)" \(([^)]*)\)\. Read it with: (\S*herdr-ref (?:chat|term) \S+)/g;
const OPEN = "⟪", CLOSE = "⟫";

export function findRefs(text) {
  return [...(text ?? "").matchAll(REF)].map((m) => {
    const [, kind, name, where, cmd] = m;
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

// For a sent message: the references read as ⟪name⟫, with a pill each to go to the chat.
export function shortRefs(text) {
  let out = text;
  for (const r of findRefs(text)) out = out.replace(r.full, `${OPEN}${r.name}${CLOSE}`);
  return out;
}

function goTo(r) {
  const pane = r.kind === "chat"
    ? panes().find((p) => p.mod === "herdr-chat" && shared(`herdr-chat:info:${p.pane}`)?.key === r.id && (shared(`herdr-chat:info:${p.pane}`)?.machine ?? null) === r.machine)
    : panes().find((p) => p.terminal && p.terminal.split("/").pop() === r.id && (p.terminal.includes("/") ? p.terminal.split("/")[0] : null) === r.machine);
  if (pane) run("pane.focus", { pane: pane.pane });
  return Boolean(pane);
}

export function refPills(text, t, idPrefix) {
  const found = findRefs(text);
  if (!found.length) return null;
  return h_flex().gap(6).flex_wrap().justify_end().children(found.map((r, i) => h_flex().id(`${idPrefix}-${i}`).gap(6).items_center()
    .px(10).h(24).rounded(12).border_1().border_color(t.border).bg(t.surface).text_size(12).text_color(t.foreground)
    .cursor_pointer().hover((s) => s.bg(t.hover))
    .tooltip(`${r.kind === "chat" ? "Chat" : "Terminal"} on ${r.where}. Click to go to it if it's open.`)
    .on_click((_e, cx) => { cx.stop_propagation(); goTo(r); })
    .child(svg(`mods/herdr-chat/icons/${r.kind === "chat" ? "bot" : "terminal"}.svg`).size(12).text_color(t.muted))
    .child(div().max_w(220).truncate().child(r.name))));
}
