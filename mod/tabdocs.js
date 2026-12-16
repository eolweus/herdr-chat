import { panes, shared } from "herdr";
import { docRef } from "./refs.js";

// The related docs of the other chats in a tab ride along with a message, so Claude knows what they work from.
const BLOCK = /\n*<herdr-tab-docs>[\s\S]*?<\/herdr-tab-docs>\n*/g;

export const stripTabDocs = (text) => (text ?? "").replace(BLOCK, "");

// The block to add, or "" when the list is empty or the same as the one this chat was last sent.
export function tabDocs(view) {
  const me = panes().find((p) => p.pane === view.pane);
  if (!me) return "";
  const chats = shared("herdr-chat:chats") ?? {};
  const lines = panes().filter((p) => p.mod === "herdr-chat" && p.tab === me.tab && p.pane !== me.pane).flatMap((p) => {
    const info = chats[p.pane];
    return (info?.related ?? []).map((r) => `- chat "${info.title ?? "untitled"}": ${docRef(r.path, r.machine)}`);
  });
  const sig = [...new Set(lines)].sort().join("\n");
  if (!sig || sig === view.tabDocsSent) return "";
  view.tabDocsSent = sig;
  return `\n\n<herdr-tab-docs>\nThe other chats in this Herdr tab work from these docs; read one when it bears on this conversation:\n${sig}\n</herdr-tab-docs>`;
}
