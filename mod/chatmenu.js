import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { notify, shared } from "herdr";

// The same line the sidebar's Copy reference makes (herdr-mods space-sections), for this chat.
function chatRef(view) {
  const m = view.machine ?? "mac";
  const info = view.pane ? shared(`herdr-chat:info:${view.pane}`) : null;
  const title = (view.state.title ?? info?.title ?? "untitled").replace(/["\\]/g, "\\$&");
  return `Herdr chat "${title}" (${m} · ${info?.folder || view.cwd || "?"}). Read it with: ~/dotfiles/bin/herdr-ref chat ${m}:${view.key}`;
}

export function openChatMenu(view, e, cx) {
  const o = view.origin ?? { x: 0, y: 0 };
  view.chatMenu = { x: e.position.x - o.x, y: e.position.y - o.y };
  cx.notify();
}

export function chatMenu(view, t) {
  const m = view.chatMenu;
  const left = Math.max(8, Math.min(m.x, (view.width ?? 400) - 150));
  return h_flex().id("chat-menu").absolute().left(left).top(m.y).p(3).rounded(8).border_1().border_color(t.border).bg(t.surface).shadow_lg()
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_down_out((_e, cx) => { if (view.chatMenu === m) { view.chatMenu = null; cx.notify(); } })
    .child(div().id("chat-menu-ref").px(9).py(4).rounded(6).cursor_pointer().text_size(12).text_color(t.foreground)
      .hover((s) => s.bg(t.hover)).tooltip("Copy a reference to this chat that another chat can read; it pastes as a pill")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        view.chatMenu = null;
        cx.write_to_clipboard(chatRef(view));
        notify({ title: "Reference copied", body: view.state.title ?? "This chat", level: "success" });
        cx.notify();
      })
      .child("Copy reference"));
}
