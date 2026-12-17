import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { notify, shared } from "herdr";
import { htmlUrl } from "./html.js";
import { localName } from "./machine.js";

// The same line the sidebar's Copy reference makes (herdr-mods space-sections), for this chat.
function chatRef(view) {
  const m = view.machine ?? localName();
  const info = view.pane ? shared("herdr-chat:chats")?.[view.pane] : null;
  const title = (view.state.title ?? info?.title ?? "untitled").replace(/["\\]/g, "\\$&");
  return `Herdr chat "${title}" (${m} · ${info?.folder || view.cwd || "?"}). Read it with: herdr-ref chat ${m}:${view.key}`;
}

// TextView opens links on any button's release, so a right press is noted here and the link click that follows becomes a link menu.
export function noteRightPress(view, e) {
  const o = view.origin ?? { x: 0, y: 0 };
  view.rightPress = { x: e.position.x - o.x, y: e.position.y - o.y, at: Date.now() };
}

export function takeRightPress(view) {
  const p = view.rightPress;
  view.rightPress = null;
  return p && Date.now() - p.at < 1500 ? p : null;
}

export function openChatMenu(view, e, cx) {
  noteRightPress(view, e);
  view.chatMenu = { x: view.rightPress.x, y: view.rightPress.y };
  cx.notify();
}

// A file link copies as something a browser opens: a page as the URL "Default browser" uses, other files as their path.
async function browserLink(view, href) {
  const target = view.links.target(href, view.cwd);
  if (!target) return href;
  if (!/\.html?$/i.test(target.path)) return target.path;
  try {
    return await htmlUrl(target.path, view.machine);
  } catch (e) {
    notify({ title: "Couldn't serve the page", body: String(e?.message ?? e), level: "error" });
    return target.path;
  }
}

function item(id, label, t, fn) {
  return div().id(id).px(9).py(4).rounded(6).cursor_pointer().text_size(12).text_color(t.foreground)
    .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); fn(cx); cx.notify(); }).child(label);
}

export function chatMenu(view, t) {
  const m = view.chatMenu;
  const left = Math.max(8, Math.min(m.x, (view.width ?? 400) - 150));
  return h_flex().id("chat-menu").absolute().left(left).top(m.y).p(3).rounded(8).border_1().border_color(t.border).bg(t.surface).shadow_lg()
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_down_out((_e, cx) => { view.rightPress = null; if (view.chatMenu === m) { view.chatMenu = null; cx.notify(); } })
    .when(Boolean(m.link), (el) => el
      .child(item("chat-menu-copy-link", "Copy link", t, (cx) => {
        view.chatMenu = null;
        cx.spawn(async (cx) => {
          const link = await browserLink(view, m.link);
          cx.write_to_clipboard(link);
          notify({ title: "Link copied", body: link, level: "success" });
        });
      }))
      .child(item("chat-menu-open-link", "Open link", t, (cx) => { view.chatMenu = null; view.openLink(m.link, cx); })))
    .when(!m.link, (el) => el.child(div().id("chat-menu-ref").px(9).py(4).rounded(6).cursor_pointer().text_size(12).text_color(t.foreground)
      .hover((s) => s.bg(t.hover)).tooltip("Copy a reference to this chat that another chat can read; it pastes as a pill")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        view.chatMenu = null;
        cx.write_to_clipboard(chatRef(view));
        notify({ title: "Reference copied", body: view.state.title ?? "This chat", level: "success" });
        cx.notify();
      })
      .child("Copy reference")));
}
