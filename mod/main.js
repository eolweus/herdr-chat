import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, InputState, Input, ScrollHandle } from "gpui-base";
import { appHome, checking, exec, focused, home, machines, nextCommand, notify, openOverlay, panes, props, readTextFile, run, settings, setShared, shared, spaces, theme } from "herdr";
import { WebSocket } from "websocket";
import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { CodeCache } from "./markdown.js";
import { docQuote, docRefs, findRef, openCompanion, replyOf } from "./docmark.js";
import { tokenizeRefs, unflattenRefs } from "./refs.js";
import { boardPost, insertMention, mentionMatches } from "./mention.js";
import { loadBox, saveBox } from "./boxdraft.js";
import { stripTabDocs, tabDocs } from "./tabdocs.js";
import { chatMenu, noteRightPress, openChatMenu, takeRightPress } from "./chatmenu.js";
import { agentMessages, userRow, textRow, thinkingRow, toolRow, noticeRow, endRow, groupRow } from "./rows.js";
import { Viewer } from "./viewer.js";
import { Panel } from "./panel.js";
import { FileView } from "./fileview.js";
import { elicitationCard, elicitMethods, permissionCard, questionCard, questionMethods } from "./cards.js";
import { composer, RUN_TAG, isRunOutput } from "./composer.js";
import { chatMessage, handoffCard, handoffStrip, isHandoffPost, loadKickoffs, messageMarkdown } from "./handoff.js";
import { details, setChat, sweepChats } from "./chats.js";
import { moveChat } from "./move.js";
import { McpDialog } from "./mcp.js";
import { AGENTS, agentIcon, availableModes, modelLabel } from "./composer.js";
import { PROTOCOL, endpoint, openAuth } from "./engine.js";
import { FileLinks, openFile } from "./filelinks.js";
import { openRemoteUrl } from "./html.js";
import { SidePanel } from "./side.js";
import { bodyOf, splitQuotes, withQuotes } from "./quote.js";
import { Find } from "./find.js";
import { Since, cardItems, sinceCard } from "./since.js";
import { Inbox } from "./inbox.js";
import { BoardView } from "./boardview.js";
import { TaskView } from "./task.js";
import { Vim } from "./vim.js";
import { loadLocalName, localName, machineOf } from "./machine.js";
import { SpinPool, useSpinPool } from "./spin.js";

const DATA = "data/herdr-chat";
// Shorter looks are passing through: they don't warm the CLI, count as having seen the chat, or go in back/forward (chrome-work's DWELL_MS).
const VIEW_MS = 2000;
const IMAGE_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const imageRel = (id, i, type) => `${DATA}/img/${safe(id)}-${i}.${IMAGE_EXT[type] ?? "png"}`;
const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const PASTE = `ObjC.import("AppKit");
function run(argv) {
  const pb = $.NSPasteboard.generalPasteboard;
  let d = pb.dataForType($.NSPasteboardTypePNG);
  const tiff = d.isNil() ? pb.dataForType($.NSPasteboardTypeTIFF) : null;
  if (tiff && !tiff.isNil()) d = $.NSBitmapImageRep.imageRepWithData(tiff).representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
  return !d.isNil() && d.writeToFileAtomically(argv[0], true);
}`;
const CYCLE = ["default", "acceptEdits", "plan", "auto"];
// Our own commands and the capability each needs.
const OURS = { btw: "side", mcp: "mcp", move: "move" };

const ago = (ms) => {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? "now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
const uuid = () => "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
  const r = Math.floor(Math.random() * 16);
  return (c === "x" ? r : 8 + (r % 4)).toString(16);
});
// Space kept above per message not yet loaded, until real row heights are known.
const ROW_GUESS = 60;
// Rows not yet measured are drawn this tall; real rows are mostly shorter, so measuring them frees space above instead of pushing the view.
const UNMEASURED_H = 400;
// Cards holding input state lose it if blanked.
const ALWAYS_LIVE = new Set(["permission", "question", "elicitation", "handoff"]);
const MEASURE_PER_FRAME = 16;
// Pages a chat loads when it opens: the snapshot and as many older pages right after it.
const INITIAL_PAGES = 2;
const windowActive = () => { try { return window.is_window_active(); } catch { return true; } };
// The row at the top that stands for history not loaded yet; the scroll area holds only what's loaded.
const OLDER_ROW_H = 36;
const safe = (s) => s.replace(/[^A-Za-z0-9_-]/g, "_");
const tilde = (path, h) => (h && path?.startsWith(h) ? `~${path.slice(h.length)}` : path ?? "");

const shortName = (s) => { const n = (s ?? "").split("\n")[0].trim(); return n.length > 40 ? `${n.slice(0, 39)}…` : n; };

export default class HerdrChat extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (!p.viewer && !p.file && !p.mcp) this.spinPool = new SpinPool(cx, this.spinPool);
    if (p.viewer) return void (this.other = new Viewer(p, cx));
    if (p.panel) return void (this.other = new Panel(cx));
    if (p.inbox) return void (this.other = new Inbox(cx));
    if (p.file) return void (this.other = new FileView(p, cx));
    if (p.mcp) return void (this.other = new McpDialog(p.mcp, cx));
    if (p.task) return void (this.other = new TaskView(p, cx));
    if (p.board) return void (this.other = new BoardView(p.board, cx));
    // Without a key a pane can't publish to the side panel or be found again after a reload.
    // Handoff chats were keyed board:<id> before the rename; tabs saved then still say so, until replaceOldTab swaps them.
    this.oldKey = Boolean(p.key?.startsWith("board:"));
    this.key = p.key?.replace(/^board:/, "handoff:") ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    this.backend = p.backend ?? null;
    // The input's own up/down bindings sit deeper than this view, so the list's keys are bound inside it too.
    cx.bind_keys([["tab", "herdr-chat-complete"], ["enter", "herdr-chat-complete"], ["up", "herdr-chat-up"], ["down", "herdr-chat-down"], ["ctrl-k", "herdr-chat-up"], ["ctrl-j", "herdr-chat-down"]]
      .flatMap(([keystroke, action]) => ["HerdrChatCommands", "HerdrChatCommands > Input"].map((context) => ({ keystroke, action, context }))));
    cx.bind_keys([["tab", "herdr-chat-suggest"], ["right", "herdr-chat-suggest"], ["escape", "herdr-chat-suggest-escape"]].map(([keystroke, action]) => ({ keystroke, action, context: "HerdrChatSuggest > Input" })));
    this.machine = p.machine || null;
    this.cwd = p.cwd ?? focused()?.cwd ?? null;
    this.items = [];
    this.byId = new Map();
    this.state = { busy: false, status: null, mode: "default", model: "", context: { used: 0, max: 0 }, queue: [], session: null };
    this.conn = "connecting";
    this.error = null;
    this.codes = new CodeCache();
    this.links = new FileLinks();
    this.expanded = new Set();
    this.expandAll = Boolean(p.expand);
    this.mono = settings().font_family;
    this.modelMenu = Boolean(p.models);
    this.modelSub = typeof p.models === "string" ? p.models : null;
    this.remotePending = false;
    this.picks = new Map();
    this.qPage = new Map();
    this.forms = new Map();
    this.otherInputs = new Map();
    this.images = new Map();
    this.asked = new Set();
    this.heights = new Map();
    this.originals = new Set();
    this.runs = new Map();
    this.attachments = [];
    this.quotes = [];
    this.selection = null;
    this.origin = { x: 0, y: 0 };
    this.ensure();
    this.following = true;
    this.stick = true;
    this.pane = null;
    this.scroll = ScrollHandle.new();
    this.quoteScroll = ScrollHandle.new();
    this.makeInput(`Ask ${AGENTS[p.backend ?? "claude"] ?? "Claude"}…`);
    if (p.draft) this.restoreDraft(p.draft);
    else cx.spawn(async (cx) => {
      const text = await loadBox(this.key);
      if (!text || this.input.value() || this.quotes.length) return;
      this.restoreDraft(text);
      tokenizeRefs(this.input);
      cx.notify();
    });
    this.pickId = null;
    this.resumeId = p.resume ?? null;
    this.since = new Since(this.key);
    this.vim = new Vim({ read: () => this.cx?.read_from_clipboard(), write: (s) => this.cx?.write_to_clipboard(s) });
    this.vim.known = this.input.value();
    this.fakeAway = typeof p.since === "number" ? p.since : null;
    this.sinceTest = this.fakeAway !== null;
    this.born = Date.now();
    this.panesAtBirth = new Set(panes().map((x) => x.pane));
    this.commandAt = 0;
    this.handle = cx.focus_handle();
    this.input.focus();
    cx.timer.after(150, () => this.input.focus());
    // Closing the pane it replaced takes the keyboard after the focus above.
    if (p.reloaded) cx.timer.after(600, () => {
      this.findPane();
      if (this.pane) run("pane.focus", { pane: this.pane });
      this.input.focus();
    });
    cx.timer.after(400, () => this.findPane());
    if (checking()) return;
    // Herdr only sends "focus" for pane.go, not for clicks, tab switches or pane.focus.
    cx.timer.every(200, (cx) => this.tick(cx));
    cx.spawn(async (cx) => this.connect(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        this.onCommand(await nextCommand(), cx);
        cx.notify();
      }
    });
  }

  active() {
    return shared("herdr-chat:target") === this.key;
  }

  // A textarea's placeholder is fixed when it's made, so naming the current model means making a new one.
  makeInput(placeholder) {
    const old = this.input;
    this.placeholder = placeholder;
    this.input = TextareaState.new({ placeholder });
    this.input.set_auto_grow(1, 12);
    this.input.on("submit", (e, cx) => this.enter(e, cx));
    this.input.on("paste_other", (_e, cx) => cx.spawn(async (cx) => this.pasteImage(cx)));
    this.input.on("change", (_e, cx) => this.onChange(cx));
    this.input.on("focus", (_e, cx) => { if (this.focusClaim?.got) this.focusClaim = null; this.bindVim(cx); this.focusedInput = true; this.findPane(Date.now() - this.born > 1500); cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.focusedInput = false; cx.notify(); });
    if (old) {
      if (this.focusedInput) this.input.focus();
      old.release();
    }
  }

  // Only while the box is empty, where the placeholder shows; a draft keeps its box until it's cleared.
  renameInput() {
    const name = modelLabel(this.state) || this.agent();
    const placeholder = this.suggestion() ?? `Ask ${name}…`;
    if (placeholder !== this.placeholder && !this.input.value()) this.makeInput(placeholder);
  }

  agent() {
    return AGENTS[this.state.backend ?? "claude"] ?? "Claude";
  }

  // The agent's guess at the next message, shown in the empty box; Tab or → takes it. Not in vim's normal mode, whose keys it would take.
  suggestion() {
    const s = this.state;
    if (!s.suggestions || !s.suggestion || s.busy || this.input?.value() || this.commandMatches().length || this.vimContext() === "HerdrChatVimNormal") return null;
    return s.suggestion;
  }

  takeSuggestion(cx) {
    const text = this.suggestion();
    if (!text) return;
    this.input.set_value(text);
    this.input.set_selected_range({ start: text.length, end: text.length });
    cx.notify();
  }

  setSuggestions(on, cx) {
    this.send({ type: "suggestions", on });
    this.state = { ...this.state, suggestions: on, ...(on ? {} : { suggestion: null }) };
    this.renameInput();
    cx.notify();
  }

  // The agent can only change before the first message.
  started() {
    return Boolean(this.state.session) || this.items.length > 0;
  }

  // What the chat's backend has (engine/src/caps.ts); an engine too old to say only knows Claude and Antigravity.
  has(cap) {
    return this.state.caps ? Boolean(this.state.caps[cap]) : this.state.backend !== "agy";
  }

  outputs() {
    if (this.state.outputs) return this.state.outputs;
    const files = new Map();
    for (const i of this.items) {
      if (i.kind !== "tool" || i.status !== "ok" || !i.path || !["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(i.name)) continue;
      const f = files.get(i.path) ?? { path: i.path, name: i.meta, created: i.name === "Write", add: 0, del: 0 };
      for (const l of (i.detail ?? "").split("\n")) {
        if (l.startsWith("+")) f.add++;
        else if (l.startsWith("-")) f.del++;
      }
      files.delete(i.path);
      files.set(i.path, f);
    }
    return [...files.values()].reverse();
  }

  // Feeds the side panel, which shows the chat in the focused pane or tab.
  // The Files panel and the side panel queue related-doc changes for a chat pane on "herdr-chat:attach".
  // The engine stores a doc's machine as seen from itself: null is its own, "local" the Mac.
  takeAttach() {
    const queue = shared("herdr-chat:attach") ?? [];
    const mine = this.pane ? queue.filter((q) => q.pane === this.pane) : [];
    if (!mine.length || !this.ws) return;
    for (const q of mine) this.send({ type: "relate", path: q.path, machine: (q.machine ?? null) === this.machine ? null : q.machine ?? "local", remove: Boolean(q.remove) });
    setShared("herdr-chat:attach", queue.filter((q) => q.pane !== this.pane && Date.now() - (q.at ?? 0) < 60000));
  }

  // files-work queues quotes from docs and "show this highlight" for a chat pane on "herdr-chat:docs".
  takeDocs(cx) {
    this.docsSoon = false;
    const queue = shared("herdr-chat:docs") ?? [];
    const mine = this.pane ? queue.filter((q) => q.pane === this.pane) : [];
    if (!mine.length) return;
    setShared("herdr-chat:docs", queue.filter((q) => q.pane !== this.pane && Date.now() - (q.at ?? 0) < 60000));
    for (const q of mine) {
      if (q.kind === "quote" && q.text) this.addQuote(docQuote(q, this.machine), cx);
      else if (q.kind === "reveal") this.revealHighlight(q.highlight, cx);
    }
  }

  revealHighlight(id, cx) {
    const target = replyOf(this.items, id);
    const block = target && (this.lastShown ?? []).find((b) => b.id === target || b.item?.id === target || b.items?.some((i) => i.id === target));
    if (!block) return;
    this.scrollToRow(block.id);
    cx.notify();
  }

  related() {
    return (this.state.related ?? []).map((r) => ({ path: r.path, machine: r.machine === null ? this.machine : r.machine === "local" ? null : r.machine }));
  }

  // this.pane can briefly be another chat's until tick's owners check corrects it.
  ownsPane() {
    return (shared("herdr-chat:owners")?.[this.pane] ?? this.key) === this.key;
  }

  publish() {
    if (!this.key || !this.pane || !this.ownsPane()) return;
    const s = this.state;
    const data = {
      key: this.key, pane: this.pane, machine: this.machine, backend: s.backend ?? "claude", session: this.state.session ?? null, folder: tilde(this.cwd, this.home), cwd: this.cwd, branch: this.branch ?? null,
      model: s.model, mode: s.mode, context: s.context, related: this.related(), title: s.title ?? null, handoffTitle: this.handoff?.title ?? null, boardName: this.handoff?.name ?? null,
      tasks: (s.tasks ?? []).map((k) => ({ id: k.id, type: k.type, description: k.description, started: k.started ?? null })), todos: s.todos ?? [], goal: s.goal ?? null, turnDiff: s.turnDiff ?? null,
    };
    details.set(this.key, { usage: s.usage ?? null, outputs: this.outputs(), mcp: s.mcp ?? [], remote: s.remote ?? null, canRemote: this.has("remote"), remotePending: this.remotePending, tasks: s.tasks ?? [], detached: s.detached ?? [], prs: s.prs ?? [], repos: s.repos ?? [], memory: s.memory ?? null });
    const json = JSON.stringify(data);
    if (json === this.published && shared("herdr-chat:chats")?.[this.pane]?.key === this.key) return;
    this.published = json;
    setChat("chats", this.pane, data);
  }

  // Read hands Claude a downscaled copy; the viewer shows the file itself while it's still there.
  async viewTools(thumbs, index) {
    const full = await Promise.all(thumbs.map((x) => this.original(x).catch(() => null)));
    this.viewImages(thumbs.map((x, i) => full[i] ?? x.path), index);
  }

  async original({ id, i }) {
    const tool = this.byId.get(id);
    const ext = tool?.path?.split(".").pop()?.toLowerCase();
    if (i || tool?.name !== "Read" || !MIME[ext]) return null;
    const rel = `${DATA}/img/${safe(id)}-full.${ext}`;
    if (this.originals.has(rel)) return rel;
    const r = await exec("sh", ["-c", 'base64 < "$1"', "sh", tool.path], { on: this.machine });
    if (r.code !== 0) return null;
    await fs.writeFile(`${appHome()}/${rel}`, Buffer.from(r.stdout.replace(/\s/g, ""), "base64"));
    this.originals.add(rel);
    return rel;
  }

  // The chat's machine can differ from its pane's, as handoffs' do.
  openCommand(code) {
    const argv = ["sh", "-c", 'eval "$1"; exec "${SHELL:-sh}" -l', "sh", code];
    const at = this.pane ?? focused()?.pane, here = at?.includes("/") ? at.split("/")[0] : null, machine = machineOf(this.machine);
    if (machine === here) return run("terminal.open", { folder: this.cwd ?? undefined, place: "right", argv });
    if (machine) {
      const quote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
      const cd = this.cwd ? `cd ${quote(this.cwd)} 2>/dev/null; ` : "";
      return run("terminal.open", { place: "right", argv: ["ssh", "-t", machine, `${cd}exec ${argv.map(quote).join(" ")}`] });
    }
    // A pane in a remote space can't run on this Mac, so it opens in the Mac space listed under this one.
    const space = spaces().find((s) => s.id === focused()?.space);
    if (!space) return;
    setShared("space.companion.request", { remote: space.id, name: space.name, argv: ["/bin/zsh", "-lc", 'cd "$1" 2>/dev/null; shift; exec "$@"', "zsh", this.cwd ?? home(), ...argv] });
    run("spaces-tree.companion");
  }

  // A command from a reply runs out of sight with its output under the block, then goes to Claude; Shift opens a terminal
  // beside the chat instead, left open afterwards. A null code dismisses the output.
  runCommand(id, code, terminal, cx) {
    if (code === null) return void (this.runs.delete(id), cx.notify());
    if (!code.trim() || this.runs.get(id)?.status === "running") return;
    if (terminal) {
      if (this.pane) run("pane.focus", { pane: this.pane });
      return this.openCommand(code);
    }
    const r = { status: "running", output: "", code: null };
    this.runs.set(id, r);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await exec("sh", ["-c", 'cd "$1" 2>/dev/null; exec "${SHELL:-sh}" -lc "$2" 2>&1', "sh", this.cwd ?? "", code], { on: this.machine, timeout: 300000 });
        Object.assign(r, { status: "done", output: (res.stdout + res.stderr).slice(-6000), code: res.code });
      } catch (e) {
        Object.assign(r, { status: "done", output: String(e?.message ?? e), code: -1 });
      }
      const fence = "```";
      if (this.ws) this.prompt(`${RUN_TAG}\nI ran:\n${fence}sh\n${code.trim()}\n${fence}\nOutput${r.code ? ` (exit ${r.code})` : ""}:\n${fence}\n${r.output.trimEnd() || "(no output)"}\n${fence}`, []);
      cx.notify();
    });
  }

  viewImages(paths, index) {
    openOverlay({ mod: "herdr-chat", props: { viewer: { paths, index } }, kind: "dialog", frame: "none", width: 0.92, height: 0.92 });
  }

  // Tools and thinking between two messages collapse into one summary line.
  blocks(shown) {
    const out = [];
    let group = null;
    for (const item of shown) {
      if ((item.kind === "permission" || item.kind === "question" || item.kind === "elicitation") && item.state === "withdrawn") continue;
      if (item.kind === "permission" && item.state === "allowed" && !item.plan) continue;
      if (isHandoffPost(item)) {
        group = null;
        out.push({ kind: "handoff", id: `ho:${item.id}`, item });
      } else if (item.kind === "tool" && item.task && !item.parent) {
        // It outlives the turn, so it gets its own row instead of folding into the group.
        group = null;
        out.push(item);
      } else if (item.kind === "tool" || item.kind === "thinking") {
        if (!group) {
          group = { kind: "group", id: `g:${item.id}`, items: [] };
          if (this.expandAll) this.expanded.add(group.id);
          out.push(group);
        }
        group.items.push(item);
      } else {
        group = null;
        out.push(item);
      }
    }
    return out.map((b) => (b.kind === "group" && !b.items.some((i) => i.kind === "tool") ? (b.items.length === 1 ? b.items[0] : b) : b));
  }

  // Herdr doesn't stop a closed pane's timers or tasks, so everything that acts checks this.
  async close() {
    this.gone = true;
    this.spinPool?.release();
    this.other?.dispose?.();
    if (this.pane && !this.other) { setChat("chats", this.pane, null); setChat("panes", this.pane, null); }
    await this.ws?.close().catch(() => {});
  }

  // Looking copies every pane and tab out of Herdr, so a chat without its pane looks again when focus moves, or each second.
  lookForPane() {
    const f = focused()?.pane, now = Date.now();
    if (f === this.lookedFocus && !this.focusedInput && !this.handle?.is_focused() && now - (this.lookedAt ?? 0) < 1000) return false;
    this.lookedFocus = f;
    this.lookedAt = now;
    return true;
  }

  // A pane mod isn't told its own pane id; it's the focused herdr-chat pane right after opening or a click.
  // A reload re-runs init in every chat, and init's focus calls would make each one claim whatever pane is focused,
  // so a chat keeps the pane it had (owner/home survive close) and only a click or a later focus takes one from another chat.
  findPane(click = false) {
    if (this.gone) return;
    const ps = panes();
    const chat = (id) => ps.find((x) => x.pane === id)?.mod === "herdr-chat";
    const home = this.key && shared("herdr-chat:homes")?.[this.key];
    if (this.pane && (shared("herdr-chat:owners")?.[this.pane] ?? this.key) !== this.key) this.pane = null;
    if (!this.pane && home && chat(home) && (shared("herdr-chat:owners")?.[home] ?? this.key) === this.key) this.pane = home;
    const f = focused()?.pane;
    const owner = f && (shared("herdr-chat:owners")?.[f] ?? shared("herdr-chat:chats")?.[f]?.key);
    const fresh = Date.now() - this.born < 5000 && ps.filter((x) => x.mod === "herdr-chat" && !this.panesAtBirth?.has(x.pane)).map((x) => x.pane);
    const mine = this.focusedInput || this.handle?.is_focused() || (fresh?.length === 1 && fresh[0] === f);
    if (f && f !== this.pane && chat(f) && (click || (!this.pane && mine && (!owner || owner === this.key)))) this.claim(f);
    if (!this.pane) { const p = this.recordedPane(ps); if (p) this.claim(p); }
    if (!this.pane && Date.now() - this.born > 3000) { const p = this.paneByTab(ps); if (p) this.claim(p); }
    if (this.visible()) this.unseen = false;
    this.publishPane();
    this.publish();
  }

  claim(pane) {
    this.pane = pane;
    if (!this.key) return;
    setChat("owners", pane, this.key);
    setChat("homes", this.key, pane);
  }

  firstLine() {
    const text = this.state.first ?? this.items.find((i) => i.kind === "user" && !isRunOutput(i) && !i.text?.startsWith("This session is being continued"))?.text;
    return text && bodyOf(text).split("\n")[0];
  }

  // The sidebar records the tab it opened each handoff in (docs/for-mods.md), so a handoff's chat knows its pane unfocused.
  recordedPane(ps = panes()) {
    if (!this.handoff || !this.key) return null;
    const e = this.recordedTab()?.[1];
    return (e && ps.find((x) => x.mod === "herdr-chat" && x.tab === e.tab)?.pane) ?? null;
  }

  // Keyed "<machine>/<key>"; a tab saved without its machine is matched on the key alone.
  recordedTab() {
    return Object.entries(shared("handoffs.tabs") ?? {}).find(([id]) => id.endsWith(`/${this.key}`)) ?? null;
  }

  // A tab saved before the rename opens its chat as board:<id> forever, so once its pane is known it's swapped for one saying handoff:<id>.
  // A tab holding more than the chat is left as it is.
  replaceOldTab() {
    if (this.swapped || !this.oldKey || !this.pane || !this.tickCx) return;
    const ps = panes();
    const tab = ps.find((x) => x.pane === this.pane)?.tab;
    const space = tab && spaces().find((s) => (s.tabs ?? []).some((t) => t.id === tab));
    if (!space || ps.filter((x) => x.tab === tab).length > 1) return;
    this.swapped = true;
    const index = space.tabs.findIndex((t) => t.id === tab) + 1;
    const name = space.tabs.find((t) => t.id === tab)?.name || undefined;
    const doIt = async (cmd, args) => {
      const r = await exec("/bin/zsh", ["-lc", 'exec herdr-app do "$1" "$2"', "zsh", cmd, JSON.stringify(args)]);
      try { return JSON.parse(r.stdout || "{}"); } catch { return {}; }
    };
    this.tickCx.spawn(async () => {
      const made = await doIt("tab.new", { space: space.id, mod: "herdr-chat", props: { ...props(), key: this.key }, name, focus: false });
      if (!made.tab) return;
      await doIt("tab.move", { id: made.tab, index });
      const id = this.recordedTab()?.[0] ?? `${space.machine ?? ""}/${this.key}`;
      setShared("handoffs.tabs", { ...(shared("handoffs.tabs") ?? {}), [id]: { tab: made.tab, at: Date.now() } });
      await doIt("tab.close", { id: tab, confirmed: true });
    });
  }

  // A pane never focused since launch can't learn its id; its tab still has the name this chat gave it.
  paneByTab(ps = panes()) {
    const name = shortName(this.handoff?.title ?? this.state.title ?? this.firstLine());
    if (!name || !this.key) return null;
    const tabs = new Set(spaces().flatMap((sp) => sp.tabs).filter((tb) => tb.name === name).map((tb) => tb.id));
    const chats = shared("herdr-chat:chats") ?? {};
    const free = ps.filter((x) => x.mod === "herdr-chat" && tabs.has(x.tab) && !chats[x.pane]);
    return free.length === 1 ? free[0].pane : null;
  }

  // Herdr's pane header can't see into a mod pane, so the header clone reads this.
  publishPane() {
    if (!this.pane || this.other || !this.ownsPane()) return;
    const status = this.pending() ? "blocked" : this.state.busy ? "working" : this.unseen ? "done" : null;
    const first = this.firstLine();
    const title = this.handoff?.title ?? this.state.title ?? (first && first.slice(0, 80));
    this.nameTab(this.handoff?.title ?? this.state.title ?? first, first);
    const json = JSON.stringify({ folder: tilde(this.cwd, this.home), cwd: this.cwd, status, title, named: Boolean(this.state.title), backend: this.state.backend ?? "claude", asleep: this.conn === "connected" && Boolean(this.state.session) && this.state.running === false });
    if (json === this.paneShared && shared("herdr-chat:panes")?.[this.pane]) return;
    this.paneShared = json;
    setChat("panes", this.pane, JSON.parse(json));
  }

  // A tab holding only this chat follows the session's title (its first message until Claude or /rename names it),
  // like the sidebar. A name the person gave the tab stays: only unnamed tabs and names this chat set are replaced.
  // A tab of several chats is named by its first one, as "<count> | <name>".
  nameTab(text, first) {
    if (!this.pane || !text) return;
    const ps = panes();
    const me = ps.find((x) => x.pane === this.pane);
    const tab = spaces().flatMap((sp) => sp.tabs).find((tb) => tb.id === me?.tab);
    if (!tab) return;
    const chats = ps.filter((x) => x.tab === tab.id && x.mod === "herdr-chat");
    if (chats.length !== tab.panes || chats[0]?.pane !== this.pane) return;
    const name = shortName(chats.length > 1 ? `${chats.length} | ${text}` : text);
    if (!name || name === tab.name) return;
    const ours = shared("herdr-chat:tabs")?.[tab.id] ?? this.tabName;
    if (tab.named && tab.name !== ours && tab.name !== shortName(first) && tab.name !== name) return;
    this.tabName = name;
    setChat("tabs", tab.id, name);
    if (tab.name !== name) run("tab.rename", { id: tab.id, name });
  }

  readFolder(cx) {
    exec("sh", ["-c", `printf '%s\\n' "$HOME"; git -C '${(this.cwd ?? "").replace(/'/g, "'\\''")}' branch --show-current 2>/dev/null`], { on: this.machine })
      .then((r) => { const [h, b] = r.stdout.split("\n"); this.home = h || this.home; this.branch = b || null; this.publish(); this.publishPane(); cx.notify(); })
      .catch(() => {});
  }

  openFolders() {
    this.pickId = `chat-${this.key}-${Date.now().toString(36)}`;
    openOverlay({ mod: "folder-picker", kind: "popup", width: 280, props: { id: this.pickId, machine: this.machine, folder: this.cwd } });
  }

  // The folder picker answers through shared state; only our own request counts.
  takePick() {
    const r = shared("folder-picker.result");
    if (!this.pickId || r?.id !== this.pickId) return;
    this.pickId = null;
    this.input.focus();
    if (r.folder && r.folder !== this.cwd) this.send({ type: "cwd", cwd: r.folder });
  }

  async connect(cx) {
    await fs.mkdir(`${appHome()}/${DATA}/img`, { recursive: true }).catch(() => {});
    this.home = this.machine ? null : home();
    this.readFolder(cx);
    let delay = 1000;
    while (!this.gone) {
      try {
        const { url, token } = await endpoint(this.machine);
        await loadLocalName();
        this.ws = await WebSocket.connect(url);
        await this.ws.write(JSON.stringify({ type: "hello", v: PROTOCOL, token }));
        await this.ws.write(JSON.stringify({ type: "open", key: this.key, cwd: this.cwd, machine: this.machine ?? localName(), ...(this.backend ? { backend: this.backend } : {}) }));
        if (this.viewing) this.send({ type: "view", on: true });
        this.conn = "connected";
        this.error = null;
        delay = 1000;
        cx.notify();
        while (!this.gone) {
          const raw = await this.ws.read();
          if (typeof raw !== "string") continue;
          await this.receive(JSON.parse(raw), cx);
          cx.notify();
        }
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.ws = null;
      this.conn = "offline";
      cx.notify();
      await new Promise((r) => cx.timer.after(delay, () => r(null)));
      delay = Math.min(delay * 2, 15000);
    }
  }

  send(o) {
    // A message sent from a find jump goes to the end of the chat, where its reply will be.
    if (o.type === "prompt" && this.newerLeft) this.goLatest();
    this.ws?.write(JSON.stringify(o)).catch(() => {});
  }

  showOpen(key) {
    const chats = shared("herdr-chat:chats") ?? {};
    const open = panes().find((x) => x.mod === "herdr-chat" && chats[x.pane]?.key === key);
    if (open) run("pane.focus", { pane: open.pane });
    else notify({ title: "Already open in another chat", body: this.error, level: "warning" });
    if (!this.items.length) this.send({ type: "sessions" });
  }

  goLatest() {
    this.newerLeft = 0;
    this.below = 0;
    this.following = true;
    this.stick = true;
    this.send({ type: "latest" });
  }

  // A find jump loads the messages around a match, with the history on each side kept as blank space, loaded as it's scrolled to.
  async jumpTo(m, cx) {
    this.items = [];
    this.byId.clear();
    this.staged = null;
    this.restore = null;
    this.loadingOlder = false;
    this.loadingNewer = false;
    this.olderAvailable = Boolean(m.older);
    this.slack = 0;
    for (const item of m.items) await this.upsert(item, false);
    this.newerLeft = m.newer;
    this.below = m.newer * ROW_GUESS;
    this.following = false;
    this.stick = false;
    this.committedAt = Date.now();
    this.contentH = 0;
    this.fromBottom = this.below + (this.viewH ?? 600);
    cx.notify();
  }

  moveTo(cwd, cx) {
    if (!cwd || cwd === this.cwd) return;
    this.cwd = cwd;
    this.branch = null;
    this.links = new FileLinks();
    this.readFolder(cx);
    this.publish();
    cx.notify();
  }

  async receive(m, cx) {
    this.ensure();
    if (this.side.receive(m)) return;
    if (m.type === "hello" && m.v !== PROTOCOL) this.error = `engine speaks protocol ${m.v}, this pane ${PROTOCOL}`;
    else if (m.type === "error") {
      this.error = m.message;
      this.remotePending = false;
      this.publish();
      if (m.openIn) this.showOpen(m.openIn);
    }
    else if (m.type === "auth") await this.openAuth(m.server, m.url);
    else if (m.type === "show_file") openFile(cx, m.path, this.machine, { line: m.line ?? null, beside: this.pane, mark: m.mark ?? null });
    else if (m.type === "state") this.setState(m.state);
    else if (m.type === "search") this.find?.gotAll(m, cx);
    else if (m.type === "cwd") this.moveTo(m.cwd, cx);
    else if (m.type === "snapshot") {
      this.moveTo(m.cwd, cx);
      this.handoff = m.handoff ?? null;
      this.side.restore(m.side);
      this.items = [];
      this.byId.clear();
      this.staged = null;
      this.restore = null;
      this.loadingOlder = false;
      this.loadingNewer = false;
      this.newerLeft = 0;
      this.below = 0;
      this.olderAvailable = Boolean(m.older);
      this.prefetch = INITIAL_PAGES - 1;
      this.asked.clear();
      for (const item of m.items) await this.upsert(item, false);
      this.setState(m.state);
      this.stick = true;
      this.recent = null;
      if (!this.items.length && this.resumeId) { this.send({ type: "resume", id: this.resumeId, ...(this.backend ? { backend: this.backend } : {}) }); this.resumeId = null; }
      else if (!this.items.length) this.send({ type: "sessions" });
    } else if (m.type === "older") {
      if (m.before !== this.items[0]?.id) { this.loadingOlder = false; return; }
      this.olderAvailable = Boolean(m.older);
      const n = this.items.length;
      for (const item of m.items) await this.upsert(item, false);
      const older = this.items.splice(n);
      // Still loading until the page is merged, so the loading row stays put meanwhile.
      if (older.length) this.staged = older;
      else this.loadingOlder = false;
    } else if (m.type === "around") await this.jumpTo(m, cx);
    else if (m.type === "newer") {
      this.loadingNewer = false;
      if (m.after !== this.items.at(-1)?.id) return;
      for (const item of m.items) await this.upsert(item, false);
      this.newerLeft = m.newer;
      this.below = m.newer * ROW_GUESS;
    } else if (m.type === "image") {
      if (!m.data) return;
      const rel = imageRel(m.item, m.i, m.mime);
      await fs.writeFile(`${appHome()}/${rel}`, Buffer.from(m.data, "base64")).then(() => this.images.set(`${m.item}:${m.i}`, rel), () => {});
    } else if (m.type === "sessions") this.recent = m.sessions;
    else if (m.type === "rewind_check" && this.confirm?.id === m.id) Object.assign(this.confirm, { files: m.files, skipped: m.skipped ?? 0 });
    else if (m.type === "summary") this.since.answer(m.id, m.text, m.error);
    else if (m.type === "forked" && this.forking?.id === m.id) {
      const draft = this.forking.text;
      this.forking = null;
      if (this.pane) run("pane.focus", { pane: this.pane });
      run("pane.split", { direction: "right", mod: "herdr-chat", props: { key: m.key, machine: this.machine, cwd: m.cwd, draft, ...(props()?.engine ? { engine: props().engine } : {}) } });
    }
    else if (m.type === "upsert") {
      const i = m.item, card = (i.kind === "permission" || i.kind === "question" || i.kind === "elicitation") && i.state === "pending";
      // A row we haven't loaded whose neighbour above isn't loaded either is old history changing; it loads with its page.
      if (m.after && !this.newerLeft && !this.byId.has(i.id) && !this.items.includes(this.byId.get(m.after))) return;
      // After a find jump, new messages wait in the unloaded part below, except a card waiting for an answer.
      if (this.newerLeft && !this.byId.has(i.id)) {
        if (!card) { this.newerLeft++; this.below += ROW_GUESS; return; }
        this.goLatest();
      }
      await this.upsert(i, true);
    }
    if (m.type === "snapshot" || m.type === "upsert" || m.type === "older" || m.type === "newer" || m.type === "around") loadKickoffs(this, cx);
  }

  tick(cx) {
    if (this.gone) return;
    this.tickCx = cx;
    this.find?.pump(cx);
    sweepChats();
    // A new chat's input takes focus before its pane exists, so the pane is looked up once it does.
    if (this.pane ? (shared("herdr-chat:owners")?.[this.pane] ?? this.key) !== this.key : this.lookForPane()) this.findPane();
    // A tab's chat count changes without any message, so its name is checked now and then.
    if (this.pane && Date.now() - (this.tabCheckedAt ?? 0) > 2000) {
      this.tabCheckedAt = Date.now();
      const first = this.firstLine();
      this.nameTab(this.handoff?.title ?? this.state.title ?? first, first);
    }
    this.checkReload();
    this.takeAttach();
    this.takeDocs(cx);
    this.replaceOldTab();
    if (this.links.pending.size) cx.spawn(async (cx) => { if (await this.links.check(this.cwd, this.machine)) cx.notify(); });
    const shown = this.visible();
    this.shownSince = shown ? this.shownSince ?? Date.now() : null;
    if (shown && !this.shown) this.claimUntil = Date.now() + 1000;
    const claim = this.claimed();
    if (shown && claim) claim.focus();
    else if (shown && (this.handle.is_focused() || (Date.now() < this.claimUntil && !this.side.focused && !this.quoteFocused))) this.input.focus();
    this.shown = shown;
    if (this.fakeAway && this.items.length > 2 && !this.state.busy) {
      const at = this.items.findIndex((i) => i.kind === "user");
      this.since.seen = { at: Date.now() - this.fakeAway, last: this.items[Math.max(0, at)].id };
      this.since.here = false;
      this.since.changedAt = 0;
      this.fakeAway = null;
    }
    this.tickTimers(cx);
    // The engine starts a stopped chat's CLI once it has been looked at for a moment, and keeps it while it is.
    const viewing = shown && Date.now() - this.shownSince >= VIEW_MS;
    if (viewing !== this.viewing) { this.viewing = viewing; this.send({ type: "view", on: viewing }); }
    // A reloaded mod file keeps the old module's object, which lacks the methods used here.
    if (!(this.since instanceof Since)) this.since = new Since(this.key);
    const here = viewing && (windowActive() || this.sinceTest);
    const due = this.since.tick(here, this.items, !this.state.busy || Boolean(this.pending()));
    if (due && (!this.sinceOn() || this.conn !== "connected")) this.since.pending = null;
    else if (due) {
      due.asked = uuid();
      this.send({ type: "summarize", id: due.asked, from: due.from });
    }
    this.pageAndImages(cx);
  }

  onCommand(c, cx) {
    if (this.gone) return;
    // Herdr says "focus" (popup closed, pane.go) and hands over the pane before the keyboard, so keep claiming it briefly.
    if (c === "focus" && (!this.pane || this.visible())) { this.input.focus(); this.claimUntil = Date.now() + 1000; }
    else if (c === "edit" && this.pane && focused()?.pane === this.pane) this.editDraft(cx).catch((e) => { this.editor = null; notify({ title: "Couldn't open the editor", body: String(e?.message ?? e), level: "error" }); });
    else if (c === "remote" && this.active() && this.has("remote")) this.setRemote(!this.state.remote, cx);
    else if (c === "compact" && this.active()) this.send({ type: "prompt", text: "/compact", images: [] });
    else if (c === "mcp" && this.active() && this.has("mcp")) this.openMcp(null);
    else if (c === "reload" && (this.findPane(), this.pane && focused()?.pane === this.pane)) this.reload();
    else if (c === "find" && this.mineFocused()) this.find.show(cx);
    else if (c === "signin" && shared("herdr-chat:signin")?.key === this.key) this.signIn(shared("herdr-chat:signin").server);
  }

  // Whether a command for the focused pane is for this chat; one whose pane isn't known yet goes by its box having focus.
  mineFocused() {
    if (!this.pane && this.focusedInput) this.findPane(true);
    else this.findPane();
    return Boolean(this.pane) && focused()?.pane === this.pane;
  }

  checkReload() {
    const r = shared("herdr-chat:reload");
    if (!(r?.at > (this.born ?? 0)) || this.reloading || (r.machine !== "all" && r.machine !== (this.machine ?? null))) return;
    if (this.pane) { this.reloading = true; return this.reload(false); }
    this.softReload();
  }

  // A chat that was never focused doesn't know its pane, so it can't be replaced; this redoes what init set up instead.
  softReload() {
    this.born = Date.now();
    const draft = this.input.value();
    this.makeInput(this.placeholder);
    if (draft) this.setDraft(draft);
  }

  // A saved mod file reloads panes in place but skips init and keeps the old snapshot; a fresh pane runs both.
  reload(focus = true) {
    const pane = this.pane ?? panes().find((x) => x.mod === "herdr-chat" && x.focused)?.pane;
    if (this.gone) return;
    const owner = pane && (shared("herdr-chat:owners")?.[pane] ?? shared("herdr-chat:chats")?.[pane]?.key);
    if (!pane || !panes().some((x) => x.pane === pane) || (owner && owner !== this.key)) return notify({ title: "Couldn't reload this chat", body: "Its pane wasn't found", level: "error" });
    const draft = this.draftText();
    run("pane.split", { direction: "right", pane, mod: "herdr-chat", props: { ...props(), key: this.key, machine: this.machine, cwd: this.cwd, draft, reloaded: focus } });
    run("pane.close", { pane });
  }

  setState(next) {
    const was = this.state.busy;
    if (next.remote !== this.state.remote) this.remotePending = false;
    this.state = next;
    this.renameInput();
    if (was && !next.busy && !this.visible()) this.unseen = true;
    this.publish();
    this.publishPane();
    if (was && !next.busy && !this.visible()) {
      const reply = this.items.findLast((i) => i.kind === "text")?.text.split("\n").find((l) => l.trim() && !l.startsWith("```"));
      notify({ title: this.alertTitle("finished"), body: reply?.replace(/[*_`#>]+/g, "").trim().slice(0, 140) || tilde(this.cwd, this.home), level: "success", action: this.focusAction() });
    }
  }

  tickTimers(cx) {
    const second = Math.floor(Date.now() / 1000);
    if (second === this.timerSecond || !this.state.busy) return;
    this.timerSecond = second;
    if (this.items.some((i) => i.kind === "tool" && i.status === "running" && i.progress)) cx.notify();
  }

  async upsert(item, live) {
    if (item.kind === "user" && this.local) {
      // An engine older than the client ids sends its own id for the same message.
      const mine = item.id !== this.local && this.byId.get(this.local);
      if (mine) { this.items.splice(this.items.indexOf(mine), 1); this.byId.delete(this.local); }
      this.local = null;
    }
    const prev = this.byId.get(item.id);
    // Elapsed, not the engine's timestamp: the engine can be on another machine with another clock.
    if (item.progress?.elapsed != null) item.progress.at = Date.now() - item.progress.elapsed;
    if (!prev) this.items.push(item);
    else for (const list of [this.items, this.staged ?? []]) { const k = list.indexOf(prev); if (k >= 0) { list[k] = item; break; } }
    this.byId.set(item.id, item);
    const t = theme();
    if (item.kind === "text") this.codes.prepareText(item.id, item.text, t);
    if (item.kind === "user") agentMessages(item.text)?.forEach((m, i) => this.codes.prepareText(`${item.id}:agent${i}`, m.body, t));
    const dm = chatMessage(item);
    if (dm) this.codes.prepareText(`message-${item.id}`, messageMarkdown(dm), t);
    if (item.kind === "permission") {
      if (item.detail) this.codes.prepare(`detail:${item.id}`, this.detailLang(item.tool), item.detail, t);
      if (item.plan) this.codes.prepareText(item.id, item.plan, t);
    }
    if (item.kind === "question" && item.state === "pending" && !this.otherInputs.has(item.id)) this.prepareQuestion(item);
    if (item.kind === "elicitation" && item.state === "pending" && !this.forms.has(item.id)) this.prepareElicit(item);
    if (item.kind === "tool" && this.expanded.has(item.id) && item.detail) this.codes.prepare(`detail:${item.id}`, this.detailLang(item.name), item.detail, t);
    if (item.images?.some((img) => img.data)) await this.saveImages(item);
    const card = item.kind === "permission" || item.kind === "question" || item.kind === "elicitation";
    if (live && !prev && card && item.state === "pending") this.alert(item);
    if (card) this.publishPane();
    if (this.following) this.stick = true;
    if (live && item.kind === "tool" && item.status === "ok" && item.path) this.publish();
  }

  detailLang(tool) {
    return tool === "Bash" ? "bash" : ["Edit", "MultiEdit", "Write"].includes(tool) ? "diff" : "";
  }

  async saveImages(item) {
    for (const [i, img] of item.images.entries()) {
      const key = `${item.id}:${i}`;
      if (this.images.has(key)) continue;
      if (!img.data) continue;
      const rel = imageRel(item.id, i, img.type);
      try {
        await fs.writeFile(`${appHome()}/${rel}`, Buffer.from(img.data, "base64"));
        this.images.set(key, rel);
      } catch {}
    }
  }

  // The engine sends a page of older items when the top comes near, and image data only when asked.
  pageAndImages(cx) {
    const y = this.scroll.offset().y, viewH = this.scroll.viewport_size().height;
    if (!viewH) return;
    // Scrollbar drags and keys don't notify, so blank rows coming into view are filled from here.
    if (this.liveY != null && Math.abs(y - this.liveY) > viewH / 2) cx.notify();
    const r = this.restore;
    if (this.following && !r && y + viewH < this.scroll.content_size().height - 2) { this.stick = true; cx.notify(); }
    if (r?.merged) {
      // Once the person scrolls again, correcting the position would fight them.
      if (Math.abs(y - r.target) < 2 || (this.wheeledAt ?? 0) > this.committedAt || ++r.tries > 5) { this.restore = null; this.loadingOlder = false; }
      cx.notify();
    }
    // Without a scroll since the last page, a page that failed to keep the view in place would pull in the next one.
    const asked = this.following || (this.wheeledAt ?? 0) > (this.committedAt ?? 0);
    if (this.newerLeft && !this.dragging && !this.loadingNewer && this.items.length && y + viewH * 4 > this.scroll.content_size().height - this.below) {
      this.loadingNewer = true;
      this.send({ type: "newer", after: this.items.at(-1).id });
    }
    if (this.olderAvailable && !this.dragging && !this.loadingOlder && this.items.length && ((asked && y < this.headH() + (this.slack ?? 0) + viewH) || this.prefetch > 0)) {
      if (this.prefetch > 0) this.prefetch--;
      this.loadingOlder = true;
      this.send({ type: "older", before: this.items[0].id });
    }
    const zoom = settings().zoom || 1;
    let top = 10 + this.headH() + (this.slack ?? 0);
    for (const b of this.lastShown ?? []) {
      const h = this.rowHeight(b.id, zoom, b.kind);
      if (top > y + 2 * viewH) break;
      if (top + h >= y - viewH) for (const item of this.blockItems(b)) this.fetchImages(item, cx);
      top += h;
    }
  }

  blockItems(b) {
    const own = b.kind === "group" ? b.items : b.kind === "handoff" ? [b.item] : [b];
    return own.flatMap((i) => [i, ...(this.childMap?.get(i.id) ?? [])]);
  }

  fetchImages(item, cx) {
    for (const [i, img] of (item.images ?? []).entries()) {
      const key = `${item.id}:${i}`;
      if (this.images.has(key) || this.asked.has(key)) continue;
      this.asked.add(key);
      const rel = imageRel(item.id, i, img.type);
      cx.spawn(async (cx) => {
        if (await fs.exists(`${appHome()}/${rel}`).catch(() => false)) { this.images.set(key, rel); cx.notify(); }
        else this.send({ type: "image", item: item.id, i });
      });
    }
  }

  // A measured page goes in above what's loaded, and the view moves down by its height in the same frame, so nothing on screen moves.
  commitOlder(height, cx) {
    if (!this.staged || this.restore) return;
    const zoom = settings().zoom || 1, h = height / zoom;
    if (h < 1 || this.following) {
      if (this.following) this.stick = true;
      return this.mergeOlder(cx);
    }
    const y = this.scroll.offset().y, viewH = this.scroll.viewport_size().height, target = y + h;
    this.restore = { at: target + viewH, target, merged: false, tries: 0, n: (this.restores = (this.restores ?? 0) + 1) };
    cx.notify();
  }

  headH() {
    return this.olderAvailable || this.loadingOlder || this.staged ? OLDER_ROW_H : 0;
  }

  mergeOlder(cx) {
    const r = this.restore;
    if (r?.merged || !this.staged) return;
    this.items = [...this.staged, ...this.items];
    this.staged = null;
    this.committedAt = Date.now();
    if (r) r.merged = true;
    else this.loadingOlder = false;
    cx.notify();
  }

  imagePath(id, i) {
    return this.images.get(`${id}:${i}`) ?? null;
  }

  openLink(href, cx) {
    const press = takeRightPress(this);
    if (press) {
      this.chatMenu = { x: press.x, y: press.y, link: href };
      return void cx.notify();
    }
    if (href.startsWith("docmark:")) {
      const ref = findRef(this.items, href.slice(8));
      return void (ref && openCompanion(this, ref, href.slice(8), cx));
    }
    const target = this.links.target(href, this.cwd);
    if (target) openFile(cx, target.path, this.machine, { line: target.line, beside: this.pane });
    else if (this.machine && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(href)) cx.spawn((cx) => openRemoteUrl(href, this.machine, cx));
    else if (/^https?:\/\//.test(href)) cx.open_url(href);
  }

  // A file an MCP server returned: local paths open like any file link, web links in the browser, anything else is copied.
  openResource(link, cx) {
    const { uri } = link;
    if (uri.startsWith("file://")) return this.openLink(decodeURIComponent(uri.slice(7)), cx);
    if (/^https?:\/\//.test(uri)) return this.openLink(uri, cx);
    this.copyText(`res:${uri}`, uri, cx);
    notify({ title: "Copied the file's link", body: uri, level: "info" });
  }

  visible() {
    return Boolean(this.pane) && focused()?.pane === this.pane;
  }

  focusAction() {
    return this.pane ? { name: "pane.focus", args: { pane: this.pane } } : undefined;
  }

  alertTitle(what) {
    const chat = this.handoff?.title ?? this.state.title;
    return chat ? `${chat.length > 48 ? `${chat.slice(0, 47)}…` : chat} ${what}` : `${this.agent()} ${what}`;
  }

  alert(item) {
    if (this.visible()) return;
    if (item.kind === "elicitation") return notify({ title: `${item.label} needs your input`, body: item.title ?? item.message, level: "warning", action: this.focusAction() });
    const body = item.kind === "question" ? item.questions[0]?.question ?? "" : `${item.tool}${item.meta ? ` · ${item.meta}` : ""}`;
    notify({ title: this.alertTitle(item.kind === "question" ? "has a question" : "needs permission"), body, level: "warning", action: this.focusAction() });
  }

  pending() {
    return this.items.find((i) => (i.kind === "permission" || i.kind === "question" || i.kind === "elicitation") && i.state === "pending") ?? null;
  }

  hasDraft() {
    return Boolean(this.input.value().trim() || this.attachments.length);
  }

  // Enter arrives as a submit after the textarea has inserted its newline; Shift-Enter keeps it.
  enter(e, cx) {
    if (e?.shift) return;
    const v = this.input.value();
    const at = this.input.selected_range().start;
    if (v[at - 1] === "\n") {
      this.input.set_value(v.slice(0, at - 1) + v.slice(at));
      this.input.set_selected_range({ start: at - 1, end: at - 1 });
    }
    this.sendInput(cx, e?.secondary);
  }

  sendInput(cx, later) {
    // A picked command only fills in, so it can take arguments; the next Enter sends.
    const pick = this.commandMatches()[this.commandAt];
    if (pick) return this.complete(pick, cx);
    this.submit(cx, later ? "later" : undefined);
  }

  // The "/word" or "@name" being typed at the cursor, at the start or after a space.
  slashToken() {
    const at = this.input.selected_range().start;
    const m = this.input.value().slice(0, at).match(/(?:^| )([/@])(\S*)$/);
    return m ? { start: at - m[2].length - 1, end: at, q: m[2], sigil: m[1] } : null;
  }

  commandMatches() {
    const tok = this.slashToken();
    if (!tok || tok.start === this.dismissed) return [];
    if (tok.sigil === "@") return mentionMatches(this, tok.q);
    const q = tok.q.toLowerCase();
    const all = [...(this.state.commands ?? []).filter((c) => c.name !== "mcp" && c.name !== "btw" && c.name !== "model" && c.name !== "clear"), { name: "clear", description: "Start a new conversation in this pane; the old one stays in history", hint: "" }, { name: "model", description: `Switch model, or agent (${Object.values(AGENTS).join(", ")}) before the first message`, hint: "[model]" }, { name: "btw", description: "Ask on the side, in a read-only copy of this chat that doesn't interrupt it or end up in it (Cmd-;)", hint: "[question]" }, { name: "mcp", description: "Manage MCP servers", hint: "" }, { name: "restart-engine", description: "Restart a machine's chat engine, or all of them, copying the code there first if it's remote (stops running turns)", hint: "[machine|all]" }, { name: "since", description: `Turn the "Since you left" catch-up ${this.sinceOn() ? "off" : "on"} in all chats`, hint: "" }, { name: "vim", description: `Turn vim keys in this box ${this.vimOn() ? "off" : "on"}`, hint: "" }, { name: "reload", description: "Reopen this chat in the same pane so it picks up new herdr-chat code, or every chat (all) or every chat on a machine", hint: "[all|machine]" }, { name: "move", description: "Move this chat to another machine: the conversation continues there and this pane closes", hint: "<machine> [folder] [--force]" }];
    const list = all.filter((c) => !OURS[c.name] || this.has(OURS[c.name]) || (this.state.commands ?? []).some((x) => x.name === c.name));
    const starts = list.filter((c) => c.name.toLowerCase().startsWith(q));
    const contains = list.filter((c) => !c.name.toLowerCase().startsWith(q) && (c.name + " " + c.description).toLowerCase().includes(q));
    // MCP servers' prompts all start "mcp__" and would bury /mcp and the rest unless asked for.
    const rank = (c) => (c.name.toLowerCase() === q ? 0 : c.name.startsWith("mcp__") && !q.includes("__") ? 2 : 1);
    return [...starts, ...contains].sort((a, b) => rank(a) - rank(b)).slice(0, 8);
  }

  restoreDraft(text) {
    const { quotes, body } = splitQuotes(text);
    this.quotes = quotes.map((q) => ({ text: q.text, input: this.quoteInput(q.comment) }));
    this.setDraft(body);
  }

  draftText() {
    return withQuotes(this.quotesOut(), this.input.value());
  }

  saveDraft(cx) {
    saveBox(this.key, this.draftText(), cx);
  }

  setDraft(text) {
    this.lastValue = text;
    this.vimSeen = text;
    this.input.set_value(text);
    this.input.set_selected_range({ start: text.length, end: text.length });
  }

  complete(cmd, cx) {
    const tok = this.slashToken();
    if (cmd.mention) return tok && insertMention(this, tok, cmd, cx);
    const v = this.input.value();
    const head = (tok ? v.slice(0, tok.start) : "") + `/${cmd.name} `;
    this.input.set_value(head + (tok ? v.slice(tok.end) : ""));
    this.input.set_selected_range({ start: head.length, end: head.length });
    this.commandAt = 0;
    cx.notify();
  }

  submit(cx, priority) {
    const text = unflattenRefs(this.input.value()).trim();
    const ours = text.match(/^\/(mcp|move|btw)\b/)?.[1];
    if (ours && !this.has(OURS[ours]) && !(this.state.commands ?? []).some((c) => text.startsWith(`/${c.name}`))) {
      return notify({ title: `/${ours} isn't available in ${this.agent()} chats`, level: "warning" });
    }
    const model = text.match(/^\/model(?:\s+(.+))?$/);
    if (model) {
      this.clearInput();
      const q = model[1]?.trim().toLowerCase();
      if (!q) { this.modelMenu = true; return cx.notify(); }
      const m = (this.state.models ?? []).find((x) => x.value.toLowerCase() === q || x.name.toLowerCase() === q)
        ?? (this.state.models ?? []).find((x) => x.value.toLowerCase().startsWith(q) || x.name.toLowerCase().startsWith(q));
      if (!m) return notify({ title: `No model called ${model[1].trim()}`, level: "warning" });
      if ((m.backend ?? "claude") !== (this.state.backend ?? "claude") && this.started()) return notify({ title: `Start a new chat to use ${AGENTS[m.backend ?? "claude"]}`, level: "warning" });
      return this.pickModel(m.value, cx, m.backend);
    }
    if (text === "/clear") {
      this.clearInput();
      return this.send({ type: "clear" });
    }
    if (text === "/mcp") {
      this.clearInput();
      return this.openMcp(cx);
    }
    const move = text.match(/^\/move(?:\s+(.*))?$/);
    if (move) {
      this.clearInput();
      cx.spawn(async (cx) => {
        try { await moveChat(this, move[1] ?? ""); } catch (e) { notify({ title: "Couldn't move this chat", body: String(e?.message ?? e), level: "error" }); }
        cx.notify();
      });
      return;
    }
    const reload = text.match(/^\/reload(?:\s+(\S+))?$/);
    if (reload) {
      this.clearInput();
      const m = reload[1];
      if (!m) return this.reload();
      const machine = m === "all" ? m : machineOf(m);
      setShared("herdr-chat:reload", { at: Date.now(), machine });
      if (machine !== "all" && machine !== (this.machine ?? null)) return notify({ title: `Reloading the chats on ${machine ?? "this computer"}`, level: "info" });
      this.reloading = true;
      return this.reload();
    }
    const btw = text.match(/^\/btw(?:\s+([\s\S]*))?$/);
    if (btw) {
      this.clearInput();
      return btw[1]?.trim() ? this.side.ask(btw[1], cx) : this.side.show(cx);
    }
    if (text === "/since") {
      this.clearInput();
      return this.setSince(!this.sinceOn(), cx);
    }
    if (text === "/vim") {
      this.clearInput();
      const on = !this.vimOn();
      setShared("herdr-chat:vim", on);
      this.vim.reset();
      return notify({ title: on ? "Vim mode on" : "Vim mode off", body: on ? "Esc for normal mode, i to type again. /vim turns it off." : "" });
    }
    const restart = text.match(/^\/restart-engine(?:\s+(\S+))?$/);
    if (restart) {
      this.clearInput();
      const m = restart[1];
      if (m === "all") return [null, ...machines().filter((x) => x.name && x.layout === "ready").map((x) => x.name)].forEach((x) => this.restartEngine(x, cx));
      return this.restartEngine(m === undefined ? this.machine : machineOf(m), cx);
    }
    if (!this.ws || (!text && !this.attachments.length && !this.quotes.length)) return;
    const post = !this.attachments.length && !this.quotes.length ? boardPost(this, text) : null;
    if (post) { this.send(post); this.clearInput(); return cx.notify(); }
    const encoding = this.attachments.filter((a) => a.data === null);
    if (encoding.length) return void cx.spawn(async (cx) => { await Promise.all(encoding.map((a) => a.ready)); this.submit(cx, priority); });
    const waiting = this.pending();
    if (waiting && text && !this.attachments.length) {
      if (waiting.kind === "elicitation") this.answer({ item: waiting.id, action: "cancel" }, cx);
      else if (waiting.kind === "permission") this.answer({ item: waiting.id, decision: "deny", message: text }, cx);
      else this.answer({ item: waiting.id, answers: null, message: `The user replied instead of picking: ${text}` }, cx);
    }
    this.prompt(withQuotes(this.quotesOut(), text) + tabDocs(this), this.attachments.filter((a) => a.data).map(({ type, data }) => ({ type, data })), priority);
    this.clearInput();
    this.attachments = [];
    this.quotes = [];
    cx.notify();
  }

  // Chats reconnect by themselves and the engine resumes their sessions. A remote engine runs a
  // copy of the code, so sync.sh (run here, from the repo this mod is linked from) copies it over and restarts it.
  restartEngine(machine, cx) {
    const where = machine ?? "this computer";
    const sh = machine
      ? 'cd "$HOME/.config/herdr-app/mods/herdr-chat" && cd "$(pwd -P)/.." && exec zsh -l scripts/sync.sh "$1"'
      : 'launchctl kickstart -k "gui/$(id -u)/com.herdr-chat.engine"';
    notify({ title: `Restarting the chat engine on ${where}`, level: "info" });
    cx.spawn(async (cx) => {
      const r = await exec("zsh", ["-lc", sh, "zsh", machine ?? ""], { timeout: 300000 }).catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) }));
      if (r.code) notify({ title: `Engine restart on ${where} failed`, body: `${r.stderr || r.stdout}`.trim().slice(-400), level: "error" });
      else notify({ title: `Chat engine restarted on ${where}`, level: "success" });
      cx.notify();
    });
  }

  prompt(text, images, priority) {
    const id = uuid();
    // Shown right away; the engine's copy of the same id replaces it.
    if (!this.state.busy && !this.pending()) {
      this.local = id;
      this.upsert({ id, kind: "user", text, images }, true);
      this.state = { ...this.state, busy: true };
    }
    this.send({ type: "prompt", id, text, images, priority });
    this.following = true;
    this.stick = true;
  }

  answer(a, cx) {
    this.send({ type: "answer", ...a });
    cx.notify();
  }

  // Servers needing sign-in that the reply talks about, so the button sits where Claude said it couldn't get in.
  authFor(endId) {
    const reply = this.replyFor(endId).toLowerCase();
    return (this.state.mcp ?? []).filter((m) => reply.includes(m.label.toLowerCase()));
  }

  signIn(server) {
    this.auth = { server, url: null, input: null };
    this.send({ type: "mcp_auth", server });
  }

  async openAuth(server, url) {
    this.auth = await openAuth(this.machine, server, url, (o) => this.send(o));
  }

  replyFor(endId) {
    const end = this.items.findIndex((i) => i.id === endId);
    const texts = [];
    for (let i = end - 1; i >= 0 && this.items[i].kind !== "user" && this.items[i].kind !== "turn_end"; i--) {
      if (this.items[i].kind === "text") texts.unshift(this.items[i].text);
    }
    return texts.join("\n\n");
  }

  docRefsFor(endId) {
    const end = this.items.findIndex((i) => i.id === endId);
    let start = end;
    while (start > 0 && this.items[start - 1].kind !== "user" && this.items[start - 1].kind !== "turn_end") start--;
    return docRefs(this.items.slice(start, end));
  }

  copyReply(endId, cx) {
    cx.write_to_clipboard(this.replyFor(endId));
    this.copied = endId;
    cx.notify();
    cx.timer.after(1500, (cx) => { if (this.copied === endId) this.copied = null; cx.notify(); });
  }

  interrupt(cx) {
    this.send({ type: "interrupt" });
    cx.notify();
  }

  sendNow(id, cx) {
    this.send({ type: "send_now", id });
    cx.notify();
  }

  unqueue(id, cx) {
    this.send({ type: "unqueue", id });
    cx.notify();
  }

  setRemote(on, cx) {
    this.remotePending = true;
    this.send({ type: "remote", enabled: on });
    this.publish();
    cx.notify();
  }

  // Moving between rows reports the new row's enter before the old row's leave, so only leaving the last row entered clears it.
  // Leaving for the selection bar must not redraw: a redraw then drops the text's selection.
  hoverTurn(id, end, hovered, cx) {
    if (!hovered && this.selection) return;
    if (hovered) this.hoverAt = id;
    else if (this.hoverAt === id) this.hoverAt = null;
    else return;
    const next = hovered ? end ?? null : null;
    if (next === this.hoverEnd) return;
    this.hoverEnd = next;
    cx.notify();
  }

  hoverRow(id, hovered, cx) {
    if (!hovered && this.selection) return;
    if (hovered && this.hoverUser !== id) this.hoverUser = id;
    else if (!hovered && this.hoverUser === id) this.hoverUser = null;
    else return;
    cx.notify();
  }

  fork(item, cx) {
    this.forking = { id: item.id, text: item.text };
    this.send({ type: "fork", id: item.id });
    cx.notify();
  }

  askRewind(item, cx) {
    this.confirm = { id: item.id, text: item.text, files: undefined, restore: true };
    this.send({ type: "rewind_check", id: item.id });
    cx.notify();
  }

  rewind(cx) {
    const c = this.confirm;
    if (!c) return;
    this.confirm = null;
    this.send({ type: "rewind", id: c.id, files: Boolean(c.restore && c.files?.length) });
    const { quotes, body } = splitQuotes(stripTabDocs(c.text));
    this.quotes = [...quotes.map((q) => ({ text: q.text, input: this.quoteInput(q.comment) })), ...this.quotes];
    const draft = this.input.value();
    this.setDraft(draft && body ? `${body}\n\n${draft}` : body || draft);
    tokenizeRefs(this.input);
    this.saveDraft(cx);
    cx.notify();
  }

  copyText(id, text, cx) {
    cx.write_to_clipboard(text);
    this.copied = id;
    cx.notify();
    cx.timer.after(1500, (cx) => { if (this.copied === id) this.copied = null; cx.notify(); });
  }

  openMcp(cx) {
    this.modelMenu = false;
    openOverlay({ mod: "herdr-chat", kind: "dialog", frame: "none", width: 560, height: 560, props: { mcp: { key: this.key, machine: this.machine, cwd: this.cwd, engine: props()?.engine ?? null } } });
    cx?.notify();
  }

  toggleModels(cx) {
    this.modelMenu = !this.modelMenu;
    cx.notify();
  }

  pickModel(value, cx, backend) {
    this.send({ type: "set", model: value, ...(backend && backend !== (this.state.backend ?? "claude") ? { backend } : {}) });
    this.modelMenu = false;
    cx.notify();
  }

  pickEffort(effort, cx) {
    this.send({ type: "set", effort });
    this.state = { ...this.state, effort };
    cx.notify();
  }

  setFlag(name, value, cx) {
    this.send({ type: "set", [name]: value });
    this.state = { ...this.state, [name]: value };
    cx.notify();
  }

  // A worktree can only be chosen before the session starts, in a git repo.
  canWorktree() {
    return this.has("worktree") && Boolean(this.branch) && !this.state.session && !this.state.busy && !this.items.length;
  }

  toggleWorktree(cx) {
    const worktree = !this.state.worktree;
    this.send({ type: "set", worktree });
    this.state = { ...this.state, worktree };
    cx.notify();
  }

  cycleMode(cx) {
    const cycle = CYCLE.filter((m) => availableModes(this.state).some(([v]) => v === m));
    this.pickMode(cycle[(cycle.indexOf(this.state.mode) + 1) % cycle.length], cx);
  }

  pickMode(mode, cx) {
    if (!mode) return;
    this.send({ type: "set", mode });
    this.state = { ...this.state, mode };
    this.modeMenu = false;
    cx.notify();
  }

  toggle(id, cx) {
    if (this.expanded.has(id)) this.expanded.delete(id);
    else {
      this.expanded.add(id);
      const item = this.byId.get(id);
      if (item?.kind === "tool" && item.detail) this.codes.prepare(`detail:${id}`, this.detailLang(item.name), item.detail, theme());
    }
    cx.notify();
  }

  async pasteImage(cx) {
    const rel = `${DATA}/img/paste-${Date.now()}.png`;
    const abs = `${appHome()}/${rel}`;
    // AppleScript's «class PNGf» converts the clipboard first and is several times slower than reading the PNG as is.
    const r = await exec("osascript", ["-l", "JavaScript", "-e", PASTE, abs]);
    if (r.stdout.trim() !== "true") return;
    this.attachments.push(this.encode({ type: "image/png", path: rel }));
    cx.notify();
  }

  // A sent or consumed message starts vim afresh; the person emptying the input is just an edit.
  clearInput() {
    this.input.set_value("");
    saveBox(this.key, "");
    this.vim.reset();
  }

  onChange(cx) {
    tokenizeRefs(this.input);
    const value = this.input.value();
    this.saveDraft(cx);
    if (this.vimOn() && this.vimSeen !== undefined) this.vim.bigEdit(this.vimSeen, value);
    this.vimSeen = value;
    this.pastedPath(cx);
    this.commandAt = 0;
    if (this.slashToken()?.start !== this.dismissed) this.dismissed = null;
    this.renameInput();
    cx.notify();
  }

  pastePlain(cx) {
    const text = cx.read_from_clipboard();
    if (!text) return;
    this.plainText = text;
    this.input.replace(text);
    this.lastValue = this.input.value();
    cx.notify();
  }

  // Clipboard managers like Raycast paste an image as its file path.
  pastedPath(cx) {
    const v = this.input.value(), prev = this.lastValue ?? "", plain = this.plainText;
    this.lastValue = v;
    this.plainText = null;
    if (v.length - prev.length < 5) return;
    let a = 0, b = 0;
    while (a < prev.length && prev[a] === v[a]) a++;
    while (b < prev.length - a && prev[prev.length - 1 - b] === v[v.length - 1 - b]) b++;
    const added = v.slice(a, v.length - b);
    if (added === plain) return;
    const m = added.trim().match(/^(?:file:\/\/)?(\/.+\.(\w+))$/);
    if (!m || !MIME[m[2].toLowerCase()]) return;
    const path = decodeURI(m[1]);
    cx.spawn(async (cx) => {
      if (!(await fs.exists(path).catch(() => false))) return;
      const now = this.input.value();
      const at = now.indexOf(added);
      if (at < 0) return;
      this.input.set_value(now.slice(0, at) + now.slice(at + added.length));
      await this.drop([path], cx);
    });
  }

  // The shell encodes faster than the mod's JavaScript, and meanwhile the thumbnail already shows.
  encode(a) {
    a.data = null;
    a.ready = exec("base64", ["-i", `${appHome()}/${a.path}`]).then((r) => { a.data = r.code === 0 ? r.stdout.replace(/\s/g, "") : ""; });
    return a;
  }

  async drop(paths, cx) {
    for (const path of paths) {
      const ext = path.split(".").pop()?.toLowerCase() ?? "";
      if (!MIME[ext]) {
        this.input.replace(`${path} `);
        continue;
      }
      try {
        const rel = `${DATA}/img/drop-${Date.now()}.${ext}`;
        await fs.writeFile(`${appHome()}/${rel}`, await fs.readFile(path));
        this.attachments.push(this.encode({ type: MIME[ext], path: rel }));
      } catch {}
    }
    cx.notify();
  }

  // Opens the draft in $EDITOR beside the chat; saves flow back into the composer, and quitting returns here.
  async editDraft(cx) {
    const open = this.editor && panes().find((p) => p.pane === this.editor.pane);
    if (open) return run("pane.focus", { pane: open.pane });
    if (this.editor) return;
    const file = `${appHome()}/${DATA}/drafts/${(this.key ?? "draft").replace(/[^\w.-]/g, "_")}.md`;
    const done = `${file}.done`;
    const ed = { pane: null, file };
    this.editor = ed;
    await fs.mkdir(`${appHome()}/${DATA}/drafts`, { recursive: true }).catch(() => {});
    await fs.unlink(done).catch(() => {});
    let last = this.input.value();
    await fs.writeFile(file, last);
    const before = new Set(panes().map((p) => p.pane));
    const tab = panes().find((p) => p.pane === this.pane)?.tab;
    run("pane.split", { direction: "right", ...(this.pane ? { pane: this.pane } : {}), argv: ["zsh", "-lc", 'cd "$2" 2>/dev/null; ${EDITOR:-nvim} "$1"; touch "$1.done"', "zsh", file, this.machine ? home() : this.cwd ?? home()] });
    const sync = async () => {
      const text = (await fs.readFile(file, "utf8").catch(() => null))?.replace(/\n$/, "");
      if (text == null || text === last) return;
      last = text;
      this.input.set_value(text);
      this.input.set_selected_range({ start: text.length, end: text.length });
      cx.notify();
    };
    for (let i = 0; this.editor === ed; i++) {
      await new Promise((r) => cx.timer.after(300, r));
      ed.pane ??= panes().find((p) => !before.has(p.pane) && p.terminal && (!tab || p.tab === tab))?.pane ?? null;
      await sync();
      const finished = await fs.exists(done).catch(() => false);
      const gone = ed.pane && !panes().some((p) => p.pane === ed.pane);
      if (finished || gone || (!ed.pane && i > 30)) {
        if (finished && ed.pane && !gone) run("pane.close", { pane: ed.pane });
        if (this.pane) run("pane.focus", { pane: this.pane });
        this.input.focus();
        this.editor = null;
        cx.notify();
      }
    }
  }

  // A saved mod file reloads open panes without running init, so state added since then is made here.
  ensure(render = false) {
    this.quotes ??= [];
    this.origin ??= { x: 0, y: 0 };
    this.find ??= new Find(this);
    if (render) return;
    this.side ??= new SidePanel(this);
  }

  // Each quote gets its own reply box in the message box, like the desktop app; made in a click, never in render.
  quoteInput(comment = "") {
    const input = InputState.new({ placeholder: "Reply to this quote…" });
    if (comment) input.set_value(comment);
    input.on("focus", () => { this.quoteFocused = true; if (this.focusClaim?.input === input) this.focusClaim.got = true; });
    input.on("blur", () => { this.quoteFocused = false; });
    input.on("submit", (_e, cx) => { this.input.focus(); cx.notify(); });
    input.on("change", (_e, cx) => this.saveDraft(cx));
    return input;
  }


  addQuote(text, cx) {
    this.ensure();
    if (!text?.trim()) return;
    const input = this.quoteInput();
    this.quotes.push({ text: text.trim(), input });
    this.selection = null;
    this.quoteScroll.scroll_to_item(this.quotes.length - 1);
    this.saveDraft(cx);
    cx.notify();
    this.claimFocus(input, cx);
  }

  // Retried because Herdr may still hold the keyboard when the box first draws.
  claimFocus(input, cx) {
    this.focusClaim = { input, until: Date.now() + 1000 };
    for (const ms of [0, 16, 60, 150, 400, 700]) cx.timer.after(ms, (cx) => { const c = this.claimed(); if (!c) return; c.focus(); cx.notify(); });
  }

  claimed() {
    const c = this.focusClaim;
    if (c && Date.now() < c.until && (this.quotes.some((q) => q.input === c.input) || this.side?.quotes?.some((q) => q.input === c.input))) return c.input;
    this.focusClaim = null;
    return null;
  }

  quotesOut() {
    return this.quotes.map((q) => ({ text: q.text, comment: q.input?.value() ?? q.comment ?? "" }));
  }

  removeQuote(i, cx) {
    this.quotes.splice(i, 1);
    this.saveDraft(cx);
    cx.notify();
  }

  get onSelect() {
    return (key, sel, cx) => this.selected(key, sel, cx);
  }

  // A settled selection in the chat offers to quote it; a selection cleared elsewhere doesn't hide another's bar.
  // Pressing the bar clears the text's selection first, so the bar outlives it briefly, and for good once pressed or clicked away from.
  selected(key, sel, cx) {
    this.ensure();
    if (sel?.text && sel.position) {
      // Letting go of the bar over a code block isn't a new selection.
      if (this.barPress) return;
      const pop = key.startsWith("handoff-message:") || key.startsWith("code:handoff-message-");
      const o = (pop && this.popOrigin) || this.origin;
      this.selection = { key, pop, text: sel.text.replace(/\u00a0/g, " "), x: sel.position.x - o.x, y: sel.position.y - o.y };
    }
    else if (this.selection?.key === key && !this.selection.pressed) {
      const s = this.selection;
      return cx.timer.after(350, (cx) => { if (this.selection === s && !s.pressed) { this.selection = null; cx.notify(); } });
    } else return;
    cx.notify();
  }

  dismissSelection(cx) {
    this.selection = null;
    this.input.focus();
    cx.notify();
  }

  selectionBar(t) {
    const s = this.selection;
    const btn = (id, label, tip, fn) => div().id(id).px(9).py(4).rounded(6).cursor_pointer().text_size(12).text_color(t.foreground)
      .hover((st) => st.bg(t.hover)).tooltip(tip).on_click((_e, cx) => { cx.stop_propagation(); fn(cx); }).child(label);
    const left = Math.max(8, Math.min(s.x - 90, (s.pop ? 520 : this.width ?? 0) - 220));
    return h_flex().id("selection-bar").absolute().left(left).top(s.y + 10).p(3).gap(2).rounded(8).border_1().border_color(t.border).bg(t.surface).shadow_lg()
      .on_mouse_down("left", (_e, cx) => { s.pressed = true; this.barPress = true; cx.stop_propagation(); })
      .on_mouse_down_out((_e, cx) => { if (this.selection === s) { this.selection = null; cx.notify(); } })
      .child(btn("sel-quote", "Quote", "Quote this in your message, with a reply of its own", (cx) => { this.messageOpen = false; this.addQuote(s.text, cx); }))
      .when(this.has("side"), (el) => el.child(btn("sel-side", "Ask aside", "Ask about this in the side chat", (cx) => { this.selection = null; this.messageOpen = false; this.side.quote(s.text, cx); })));
  }



  removeAttachment(i, cx) {
    this.attachments.splice(i, 1);
    cx.notify();
  }

  moveCommand(by, cx) {
    const n = this.commandMatches().length;
    if (!n) return;
    this.commandAt = (this.commandAt + by + n) % n;
    cx.notify();
  }

  onKey(e, cx) {
    this.ensure();
    const cmds = this.commandMatches();
    // Also handled here because keys.json reloads drop the bindings from init.
    if (cmds.length && ["up", "down", "ctrl-k", "ctrl-j"].includes(e.keystroke)) this.moveCommand(e.keystroke === "down" || e.keystroke === "ctrl-j" ? 1 : -1, cx);
    else if (cmds.length && e.keystroke === "tab") this.complete(cmds[this.commandAt] ?? cmds[0], cx);
    else if (cmds.length && e.keystroke === "escape") { this.dismissed = this.slashToken()?.start ?? null; cx.notify(); }
    else if (this.modelMenu && e.keystroke === "escape") { this.modelMenu = false; cx.notify(); }
    else if (this.modeMenu && e.keystroke === "escape") { this.modeMenu = false; cx.notify(); }
    else if (e.keystroke === "cmd-;") this.side.toggle(cx);
    else if (e.keystroke === "cmd-shift-v" && this.focusedInput) this.pastePlain(cx);
    else if (e.keystroke === "escape" && this.selection) this.dismissSelection(cx);
    else if (this.vimKey(e, cx)) return;
    else if (e.keystroke === "ctrl-c" && this.side.focused && this.side.busy) this.side.interrupt(cx);
    else if (e.keystroke === "escape" && this.side.focused && !this.side.busy) this.side.close(cx);
    else if (e.keystroke === "ctrl-c" && this.state.busy) this.interrupt(cx);
    else if (e.keystroke === "shift-tab") this.cycleMode(cx);
    else return;
    cx.stop_propagation();
  }

  // The textarea's own bindings run before key_down, and the newest binding wins, so these go in once it exists.
  bindVim(cx) {
    if (this.vimBound === this.input) return;
    this.vimBound = this.input;
    cx.bind_keys([
      ...["HerdrChatVim", "HerdrChatVimNormal"].map((c) => ({ keystroke: "escape", action: "herdr-chat-vim-escape", context: `${c} > Input` })),
      ...["backspace", "left", "right", "up", "down", "enter", "cmd-enter"].map((k) => ({ keystroke: k, action: `herdr-chat-vim-${k}`, context: "HerdrChatVimNormal > Input" })),
    ]);
  }

  sinceOn() {
    return shared("herdr-chat:since-off") !== true;
  }

  setSince(on, cx) {
    setShared("herdr-chat:since-off", !on);
    if (!on) this.since.hide(this.items);
    cx?.notify();
    notify({ title: on ? "Catch-up on" : "Catch-up off", body: on ? "" : "No more \"Since you left\" summaries in any chat. /since turns them back on." });
  }

  vimOn() {
    return shared("herdr-chat:vim") === true;
  }

  // True when vim took the key; normal mode swallows the keys it doesn't know so they don't type.
  vimKey(e, cx) {
    if (!this.vimOn() || !this.focusedInput) return false;
    const k = /^(ctrl|cmd|alt)-/.test(e.keystroke) ? e.keystroke : e.key_char?.length === 1 && e.key_char > " " ? e.key_char : e.key;
    const text = this.input.value();
    const at = this.input.selected_range().start;
    this.cx = cx;
    const r = this.vim.key(k, text, at);
    if (!r) {
      if (this.vim.mode === "normal") this.input.set_selected_range({ start: at, end: at });
      return false;
    }
    if (r.text !== text) {
      let a = 0, b = 0;
      while (a < text.length && a < r.text.length && text[a] === r.text[a]) a++;
      while (b < text.length - a && b < r.text.length - a && text[text.length - 1 - b] === r.text[r.text.length - 1 - b]) b++;
      this.input.set_selected_range({ start: a, end: text.length - b });
      this.input.replace(r.text.slice(a, r.text.length - b));
    }
    // A one-character selection stands in for vim's block cursor.
    const block = this.vim.mode === "normal" && r.at < r.text.length && r.text[r.at] !== "\n";
    this.input.set_selected_range(r.sel ?? { start: r.at, end: block ? r.at + 1 : r.at });
    cx.stop_propagation();
    cx.notify();
    return true;
  }

  vimAction(k, cx) {
    if (k === "escape") return this.onKey({ keystroke: "escape", key: "escape", modifiers: {} }, cx);
    if (k === "enter" || k === "cmd-enter") {
      const at = this.input.selected_range().start;
      this.input.set_selected_range({ start: at, end: at });
      return this.sendInput(cx, k === "cmd-enter");
    }
    this.vimKey({ keystroke: k, key: k, modifiers: {} }, cx);
  }

  vimContext() {
    if (!this.vimOn() || this.commandMatches().length) return null;
    return this.vim.mode === "insert" ? "HerdrChatVim" : "HerdrChatVimNormal";
  }

  // GPUI doesn't report the scroll offset, so the distance from the bottom is tracked from wheel moves.
  wheel(e, cx) {
    this.wheeledAt = Date.now();
    if (this.selection) { this.selection = null; cx.notify(); }
    const max = Math.max(0, (this.contentH ?? 0) + 18 - (this.viewH ?? 0));
    if (this.following) {
      if (e.delta.y <= 0 || !max) return;
      this.following = false;
      this.fromBottom = 0;
    }
    this.fromBottom = Math.min(max, Math.max(0, this.fromBottom + e.delta.y));
    // The estimate drifts, so the real distance has to agree. No stick here: snapping would cut the overscroll bounce short.
    const z = settings().zoom || 1;
    const gap = (this.scroll.content_size().height - this.scroll.offset().y - this.scroll.viewport_size().height) * z + e.delta.y;
    if (this.fromBottom < 4 && gap < 4 && !this.newerLeft) this.following = true;
    cx.notify();
  }

  // A thumb drag is told apart from a text selection by where the held pointer first moves: on the bar at the right edge.
  dragMove(e, cx) {
    if (e.pressed_button !== "left") {
      this.pressed = false;
      if (this.dragging || this.selecting) this.dragEnd(cx);
      return;
    }
    if (this.pressed) return;
    this.pressed = true;
    const p = e.local_position, b = e.bounds;
    if (!p || !b || p.x < 0 || p.x > b.width || p.y < 0 || p.y > b.height) return;
    // Herdr drops a held text selection too when the rows under it re-render differently.
    if (p.x < b.width - 16) return void (this.selecting = true);
    this.dragging = true;
    this.following = false;
    this.stick = false;
  }

  dragEnd(cx) {
    this.pressed = false;
    if (this.selecting) {
      this.selecting = false;
      for (const [id, m] of this.heldHeights ?? []) this.store(id, m.h, m.kind);
      this.heldHeights = null;
      return void cx.notify();
    }
    if (!this.dragging) return;
    this.dragging = false;
    // A drag counts as scrolling, so reaching the top of what's loaded fetches the next older page.
    this.wheeledAt = Date.now();
    // Heights measured off-screen during the drag land now; the quiet path keeps what's on screen still.
    for (const [id, m] of this.heldHeights ?? []) this.store(id, m.h, m.kind);
    this.heldHeights = null;
    const z = settings().zoom || 1;
    this.fromBottom = Math.max(0, (this.scroll.content_size().height - this.scroll.offset().y - this.scroll.viewport_size().height) * z);
    if (this.fromBottom < 4 && !this.newerLeft) this.following = true;
    cx.notify();
  }

  grew(h) {
    if (!this.following && this.contentH) this.fromBottom += h - this.contentH;
    this.contentH = h;
  }

  // Rows far from the view render as blanks of their measured height, so a render costs what's near the view, not the chat's length.
  liveRows(shown, zoom) {
    const y = this.scroll.offset().y, viewH = this.scroll.viewport_size().height;
    const view = viewH || 1000;
    const pad = Math.max(view, 400) * 2.5;
    const slack = this.slack ?? 0;
    const head = this.headH();
    let lastUser, total = 10 + head + slack;
    for (const b of shown) {
      if (b.kind === "user") lastUser = b.id;
      total += this.rowHeight(b.id, zoom, b.kind);
    }
    // Before the first layout, or while following, the view is at the bottom whatever the last offset said.
    const at = viewH && !this.following ? y : Math.max(0, total - view);
    // The row at the top of the view stays live, so it never swaps to a blank of a stale height under the person.
    const keep = new Set([lastUser, this.target, this.find.current()?.id, this.anchor?.id]);
    const live = new Set(), measure = [];
    const prev = this.anchor;
    let top = 10 + head + slack, prevTop = null;
    const tops = [];
    shown.forEach((b, n) => {
      const h = this.rowHeight(b.id, zoom, b.kind);
      tops.push(top);
      if (b.id === prev?.id) prevTop = top;
      if (n >= shown.length - 3 || keep.has(b.id) || ALWAYS_LIVE.has(b.kind) || (top + h >= at - pad && top <= at + view + pad)) {
        // Measured unseen first, so the row lands at its real height in the same frame the slack absorbs it.
        if (this.heights.has(b.id) || this.following || n >= shown.length - 3) live.add(b.id);
        // Mid-drag a row is measured unseen but keeps its blank, so the content's height holds still under the thumb.
        else if (!this.heldHeights?.has(b.id) && measure.length < MEASURE_PER_FRAME) measure.push(b);
      }
      top += h;
    });
    // Rows above the view that changed height would push what's on screen. The slack above them takes up the change,
    // and only what it can't take, or clearing it when the top comes near, scrolls.
    const quiet = viewH && !this.dragging && !this.selecting && !this.following && !this.stick && !this.restore && !this.staged && !(this.findMark && !this.findMark.done);
    const d = quiet && prevTop != null ? prevTop - prev.top : 0;
    const absorbed = Math.min(d, slack);
    let next = slack - absorbed, by = d - absorbed;
    if (quiet && next > 0 && y + by < 10 + head + next + view) { by -= next; next = 0; }
    this.slack = next;
    // The first row starting in view, where the view lands after this frame: a long row straddling the top edge then grows
    // or shrinks above it, so what's on screen holds still instead of the long row's top.
    const shift = next - slack, landed = y + by;
    let k = tops.findIndex((tp) => tp + shift >= landed);
    if (k < 0) k = shown.length - 1;
    this.anchor = k >= 0 ? { id: shown[k].id, top: tops[k] + shift } : null;
    let fix = null;
    if (Math.abs(by) >= 1) {
      const target = Math.max(0, y + by);
      fix = { at: by > 0 ? target + viewH : target + 1, n: (this.fixes = (this.fixes ?? 0) + 1) };
      this.fromBottom = Math.max(0, (this.fromBottom ?? 0) - by);
      this.scroll.scroll_to_item(this.findMark ? 3 : 2);
    }
    this.liveY = y;
    return { live, measure, fix };
  }

  measured(id, height, cx, kind) {
    if (this.dragging || this.selecting) {
      (this.heldHeights ??= new Map()).set(id, { h: height, kind });
      return void cx.notify();
    }
    const old = this.heights.get(id);
    if (old === height) return;
    // Some rows, such as a wide Markdown table, flip between two heights on every render; following them loops re-anchoring forever.
    // Of the two heights it keeps the taller: the shorter can be a view drawn blank for a frame.
    const f = (this.flips ??= new Map()).get(id), now = Date.now();
    const back = f?.from === height && now - f.at < 1000;
    if (back && f.n >= 2) {
      Object.assign(f, { at: now, from: Math.min(old, height) });
      if (height <= old) return;
    } else this.flips.set(id, { from: old, at: now, n: back ? f.n + 1 : 1 });
    this.store(id, height, kind);
    if (!this.following) cx.notify();
  }

  // A row's first height also feeds the median for its kind, which unmeasured rows of that kind stand in at.
  store(id, height, kind) {
    if (!this.heights.has(id) && kind) {
      const s = (this.samples ??= new Map()).get(kind) ?? { hs: [], n: 0 };
      s.hs.push(height);
      if (s.hs.length > 99) s.hs.shift();
      this.samples.set(kind, s);
      if (s.n++ % 8 === 0) (this.medians ??= new Map()).set(kind, [...s.hs].sort((x, y) => x - y)[s.hs.length >> 1]);
    }
    this.heights.set(id, height);
  }

  rowHeight(id, zoom, kind) {
    const h = this.heights.get(id) ?? (kind ? this.medians?.get(kind) : null);
    return h == null ? UNMEASURED_H : h / zoom;
  }

  // Scrolls a row near the top: a viewport-tall marker placed there is revealed exactly.
  scrollToRow(id) {
    const zoom = settings().zoom || 1;
    let top = 10 + this.headH() + (this.slack ?? 0);
    for (const b of this.lastShown ?? []) {
      if (b.id === id) break;
      top += this.rowHeight(b.id, zoom, b.kind);
    }
    this.following = false;
    this.stick = false;
    this.findMark = { top: Math.max(0, top - 80), h: Math.max(100, (this.viewH ?? 600) / zoom), n: (this.findMark?.n ?? 0) + 1, ready: false, done: false };
  }

  jumpBack(cx) {
    const c = this.since.card;
    const ids = c && new Set(cardItems(c, this.items).map((i) => i.id));
    const has = (b) => ids?.has(b.id) || ids?.has(b.item?.id) || b.items?.some((i) => ids?.has(i.id));
    const block = (this.lastShown ?? []).find(has);
    if (block) this.scrollToRow(block.id);
    cx.notify();
  }

  jump(cx) {
    if (this.newerLeft) this.goLatest();
    this.following = true;
    this.stick = true;
    cx.notify();
  }

  renderItem(item, t, children) {
    switch (item.kind) {
      case "user": return userRow(item, t, this);
      case "text": return textRow(item, t, this);
      case "thinking": return thinkingRow(item, t, this);
      case "tool": return toolRow(item, t, this, children.get(item.id) ?? []);
      case "permission": return permissionCard(item, t, this);
      case "question": return questionCard(item, t, this);
      case "elicitation": return elicitationCard(item, t, this);
      case "notice": return noticeRow(item, t, this);
      case "turn_end": return endRow(item, t, this);
      case "group": return groupRow(item, t, this, children);
      case "handoff": return handoffCard(item.item, t, this);
    }
    return div();
  }

  banner(t) {
    const offline = this.conn === "offline";
    return h_flex().px(16).py(6).gap(8).flex_none().items_center().text_size(12).border_b_1().border_color(t.border)
      .bg(offline ? t.surface : t.background).text_color(offline ? t.blocked : t.dim)
      .child(div().truncate().child(offline ? `Can't reach the engine on ${this.machine ?? "this computer"}${this.error ? `: ${this.error}` : ""} · retrying` : "Connecting…"));
  }

  empty(t) {
    const recent = (this.recent ?? []).slice(0, 6);
    return v_flex().flex_1().items_center().justify_center().gap(8).px(24)
      .child(div().text_size(20).text_color(t.foreground).child("What should we work on?"))
      .child(h_flex().id("folder").gap(5).px(8).py(3).rounded(6).items_center().cursor_pointer()
        .text_size(12.5).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.muted))
        .tooltip("Change folder")
        .on_click(() => this.openFolders())
        .child(tilde(this.cwd, this.home) || "Pick a folder")
        .child(div().text_size(10).child("▾")))
      .when(Boolean(this.state.cleared), (el) => el.child(h_flex().id("undo-clear").mt(10).gap(6).px(12).py(6).rounded(8).items_center().cursor_pointer()
        .border_1().border_color(t.border).text_size(13).text_color(t.foreground).hover((s) => s.bg(t.hover))
        .tooltip(this.state.cleared.title ? `Bring back “${this.state.cleared.title}”` : "Bring back the conversation /clear set aside")
        .on_click((_e, cx) => this.undoClear(cx))
        .child(svg("mods/herdr-chat/icons/rotate-ccw.svg").size(13).text_color(t.muted))
        .child("Undo clear")))
      .when(recent.length > 0, (el) => el.child(v_flex().mt(28).w_full().max_w(560).gap(2)
        .child(div().px(10).pb(4).text_size(11.5).text_color(t.dim).child("Pick up where you left off"))
        .children(recent.map((r) => h_flex().id(`resume-${r.id}`).gap(10).px(10).py(7).rounded(8).items_center().cursor_pointer()
          .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.resume(r, cx))
          .tooltip(AGENTS[r.backend] ?? r.backend)
          .child(agentIcon(r.backend, 14, t.dim))
          .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(r.title))
          .when(Boolean(r.branch) && r.branch !== "HEAD", (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(r.branch)))
          .child(div().flex_none().w(64).text_right().text_size(11.5).text_color(t.dim).child(ago(r.when)))))));
  }

  undoClear(cx) {
    this.send({ type: "undo_clear" });
    this.recent = null;
    cx.notify();
  }

  resume(r, cx) {
    this.send({ type: "resume", id: r.id, backend: r.backend });
    this.recent = null;
    cx.notify();
  }

  async attach(cx) {
    const r = await exec("osascript", ["-e", 'set fs to choose file with prompt "Attach to Claude" with multiple selections allowed', "-e",
      'set out to ""', "-e", "repeat with f in fs", "-e", 'set out to out & POSIX path of f & linefeed', "-e", "end repeat", "-e", "out"]);
    if (r.code !== 0) return;
    await this.drop(r.stdout.split("\n").filter(Boolean), cx);
    this.input.focus();
  }

  render() {
    useSpinPool(this.spinPool);
    if (this.other) return this.other.render();
    this.ensure(true);
    this.takePick();
    // setShared re-renders every mod, so a doc quote is picked up now rather than on the next tick.
    if (this.pane && !this.docsSoon && this.tickCx && (shared("herdr-chat:docs") ?? []).some((q) => q.pane === this.pane)) {
      this.docsSoon = true;
      this.tickCx.timer.after(0, (cx) => { this.takeDocs(cx); cx.notify(); });
    }
    const t = theme();
    const children = new Map();
    for (const i of this.staged ? [...this.staged, ...this.items] : this.items) if (i.kind === "tool" && i.parent) children.set(i.parent, [...(children.get(i.parent) ?? []), i]);
    this.childMap = children;
    if (this.expandAll) for (const i of this.items) this.expanded.add(i.id);
    const visible = (list) => this.blocks(list.filter((i) => !isRunOutput(i) && !(i.kind === "tool" && i.parent && this.byId.has(i.parent))));
    const shown = visible(this.items);
    this.lastShown = shown;
    const staged = this.staged ? visible(this.staged) : null;
    const restore = this.restore;
    if (restore?.merged) this.scroll.scroll_to_item(2);
    if (this.find.open) this.find.refresh();
    const mark = restore ? null : this.findMark;
    if (mark?.ready && !mark.done) { mark.done = true; this.scroll.scroll_to_item(2); }
    if (this.stick && shown.length && !restore) {
      // Cleared only as the view lands on the bottom, so nothing on screen moves with it.
      this.slack = 0;
      this.scroll.scroll_to_item(1);
      this.stick = false;
    }
    // Each row's turn is named by its end row, which shows while the pointer is anywhere on the turn.
    const turnOf = new Map();
    for (let k = shown.length - 1, end = null; k >= 0; k--) {
      const b = shown[k];
      if (b.kind === "turn_end") end = b.id;
      else if (b.kind === "user") end = null;
      if (end) turnOf.set(b.id, end);
    }
    const zoom = settings().zoom || 1;
    // Herdr drops a scrollbar thumb drag when the transcript renders differently, so mid-drag it renders as it did before.
    let { live, measure, fix } = this.liveRows(shown, zoom);
    const held = this.dragging || this.selecting;
    if (held && this.dragFrame) {
      const fresh = this.selecting ? shown.slice(-3).map((i) => i.id) : [];
      ({ live, measure } = this.dragFrame);
      live = new Set([...live, ...fresh]);
    }
    const jumpShown = held && this.dragFrame ? this.dragFrame.jumpShown : !this.following;
    if (!held) this.dragFrame = { live, measure, jumpShown };
    const transcript = v_flex().id("transcript").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).pt(10)
      .on_scroll_wheel((e, cx) => this.wheel(e, cx))
      .on_window_mouse_move((e, cx) => this.dragMove(e, cx))
      .on_window_mouse_up("left", (_e, cx) => this.dragEnd(cx))
      .on_size_change((size) => { this.viewH = size.height; })
      .child(v_flex().id("transcript-content").relative().w_full().items_center()
        .on_size_change((size) => this.grew(size.height))
        .when(this.headH() > 0, (el) => el.child(div().id("older-row").flex_none().w_full().h(OLDER_ROW_H).flex().items_center().justify_center()
          .text_size(12).text_color(t.dim).child("Loading older messages…")))
        .when((this.slack ?? 0) > 0, (el) => el.child(div().id("slack").flex_none().h(this.slack)))
        .children(shown.map((i) => !live.has(i.id)
          ? div().id(`row-${i.id}`).relative().w_full().flex_none().h(this.rowHeight(i.id, zoom, i.kind))
            .flex().items_center().justify_center().text_size(12).text_color(t.dim).child("Loading…")
          : v_flex().id(`row-${i.id}`).w_full().items_center()
            .on_size_change((size, cx) => this.measured(i.id, size.height, cx, i.kind))
            .on_hover((hovered, cx) => this.hoverTurn(i.id, turnOf.get(i.id), hovered, cx))
            .child(this.renderItem(i, t, children).max_w(880))))
        .when((this.below ?? 0) > 0, (el) => el.child(div().id("below").flex_none().h(this.below)))
        .when(measure.length > 0, (el) => el.child(v_flex().id("measure").absolute().top(0).left(0).right(0).invisible()
          .children(measure.map((i) => v_flex().id(`measure-${i.id}`).w_full().items_center()
            .on_size_change((size, cx) => this.measured(i.id, size.height, cx, i.kind))
            .child(this.renderItem(i, t, children).max_w(880))))))
        .when(Boolean(this.since.card), (el) => el.child(v_flex().id("since-row").w_full().items_center().px(16).pt(4).pb(12)
          .child(sinceCard(this.since.card, this.items, Boolean(this.since.pending?.asked), t, {
            onJump: (cx) => this.jumpBack(cx),
            onHide: (cx) => { this.since.hide(this.items); cx.notify(); },
            onOff: (cx) => this.setSince(false, cx),
            onSelect: this.onSelect,
          }))))
        .when(Boolean(staged), (el) => el.child(v_flex().id("staged").absolute().top(0).left(0).right(0).items_center().invisible()
          .on_size_change((size, cx) => this.commitOlder(size.height, cx))
          // Each row's height is kept, so the merged page doesn't stand in at the unmeasured guess and push the view.
          .children((staged ?? []).map((i) => v_flex().id(`staged-${i.id}`).w_full().items_center()
            .on_size_change((size) => this.heights.set(i.id, size.height))
            .child(this.renderItem(i, t, children).max_w(880)))))))
      .child(div().h(8))
      .when(Boolean(mark), (el) => el.child(div().id(`find-mark-${mark.n}`).absolute().top(mark.top).left(0).w(1).h(mark.h)
        .on_size_change((_s, cx) => { if (!mark.ready) { mark.ready = true; cx.notify(); } })))
      // Revealing this marker scrolls by exactly the height the content above changed by.
      .when(Boolean(restore), (el) => el.child(div().id(`restore-${restore.n}`).absolute().top(restore.at - 1).left(0).w(1).h(1)
        .on_size_change((_s, cx) => this.mergeOlder(cx))))
      .when(Boolean(fix), (el) => el.child(div().id(`anchor-${fix.n}`).absolute().top(fix.at - 1).left(0).w(1).h(1)));
    return h_flex().id("root").track_focus(this.handle).size_full().relative().bg(t.background).text_color(t.foreground)
      .on_mouse_move((e) => { this.origin = { x: e.position.x - e.local_position.x, y: e.position.y - e.local_position.y }; })
      .on_size_change((size) => { this.width = size.width; })
      .on_window_mouse_up("left", (_e, cx) => { this.rightPress = null; if (this.barPress) cx.timer.after(0, () => { this.barPress = false; }); })
      .on_mouse_down("right", (e) => noteRightPress(this, e))
      .when(this.commandMatches().length > 0, (el) => el.key_context("HerdrChatCommands"))
      .when(Boolean(this.vimContext()), (el) => el.key_context(this.vimContext()))
      .on_action("herdr-chat-vim-escape", (_e, cx) => this.vimAction("escape", cx))
      .on_action("herdr-chat-vim-backspace", (_e, cx) => this.vimAction("backspace", cx))
      .on_action("herdr-chat-vim-left", (_e, cx) => this.vimAction("left", cx))
      .on_action("herdr-chat-vim-right", (_e, cx) => this.vimAction("right", cx))
      .on_action("herdr-chat-vim-up", (_e, cx) => this.vimAction("up", cx))
      .on_action("herdr-chat-vim-down", (_e, cx) => this.vimAction("down", cx))
      .on_action("herdr-chat-vim-enter", (_e, cx) => this.vimAction("enter", cx))
      .on_action("herdr-chat-vim-cmd-enter", (_e, cx) => this.vimAction("cmd-enter", cx))
      .on_action("herdr-chat-complete", (_e, cx) => { const cmds = this.commandMatches(); if (cmds.length) this.complete(cmds[this.commandAt] ?? cmds[0], cx); })
      .on_action("herdr-chat-suggest", (_e, cx) => this.takeSuggestion(cx))
      // The suggestion's context sits between the box and vim's, so vim's Escape is passed on.
      .on_action("herdr-chat-suggest-escape", (_e, cx) => { if (this.vimOn()) this.vimAction("escape", cx); })
      .on_action("herdr-chat-up", (_e, cx) => this.moveCommand(-1, cx))
      .on_action("herdr-chat-down", (_e, cx) => this.moveCommand(1, cx))
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_drop((e, cx) => cx.spawn(async (cx) => this.drop(e.paths, cx)))
      .on_click((_e, cx) => { this.findPane(true); cx.notify(); })
      .child(v_flex().flex_1().min_w(0).h_full()
        .when(this.conn !== "connected", (el) => el.child(this.banner(t)))
        .when(Boolean(this.handoff), (el) => el.child(handoffStrip(this, t)))
        .child(shown.length ? div().id("transcript-area").relative().flex_1().min_h(0).flex().flex_col()
          .on_mouse_down("right", (e, cx) => openChatMenu(this, e, cx))
          .child(transcript)
          .when(this.find.open, (el) => el.child(this.find.render(t)))
          .when(jumpShown, (el) => el.child(v_flex().absolute().bottom(10).w_full().px(16).items_center()
            .child(div().id("jump").px(12).py(5).rounded(14).bg(t.raised).border_1().border_color(t.border)
              .text_size(12).cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.jump(cx)).child("↓ Latest"))))
          : this.empty(t))
        .child(h_flex().w_full().justify_center().flex_none().child(composer(this, t))))
      .when(Boolean(this.side?.open), (el) => el.child(this.side.render(t)))
      .when(Boolean(this.selection && !this.selection.pop && this.side), (el) => el.child(this.selectionBar(t)))
      .when(Boolean(this.chatMenu), (el) => el.child(chatMenu(this, t)));
  }
}

Object.assign(HerdrChat.prototype, questionMethods, elicitMethods);
