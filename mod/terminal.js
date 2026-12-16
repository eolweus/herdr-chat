import { exec, hc } from "herdr";

const MODES = { default: "Ask before edits", acceptEdits: "Accept edits", plan: "Plan mode", auto: "Auto mode", bypassPermissions: "Bypass permissions" };

// $1 is the claude pid, $2 the transcript size already read; reads Claude Code's own session file and transcript.
const SCRIPT = `s="$HOME/.claude/sessions/$1.json"
[ -f "$s" ] || exit 3
cat "$s"; echo
sid=$(sed -n 's/.*"sessionId":"\\([^"]*\\)".*/\\1/p' "$s")
for f in "$HOME"/.claude/projects/*/"$sid".jsonl; do break; done
[ -f "$f" ] || exit 0
n=$(wc -c < "$f" | tr -d ' ')
echo "$n"
[ "$n" = "$2" ] && exit 0
grep '"type":"file-history-snapshot"' "$f" | tail -1
echo
tail -c 300000 "$f"`;

// The SDK's breakdown, scaled to the window the TUI itself reports through the statusline cache.
const CONTEXT = `cd "$HOME/projects/herdr-chat/engine" && "$HOME/.bun/bin/bun" context.ts "$1" "$2"
echo
cat "$HOME/.cache/claude-context/$1.json" 2>/dev/null`;

const parse = (l) => { try { return JSON.parse(l); } catch { return null; } };
const modelName = (m) => m?.replace(/^claude-([a-z]+)-(\d+)-(\d+).*/, (_, n, a, b) => `${n[0].toUpperCase()}${n.slice(1)} ${a}.${b}`) ?? "";

// A Claude Code TUI running in a Herdr terminal, read the same way for the side panel as a chat.
export class TerminalSession {
  constructor(address) {
    this.address = address;
    this.agent = "claude";
    this.machine = address.includes("/") ? address.split("/")[0] : null;
    this.size = "";
    this.data = null;
  }

  async refresh(tilde) {
    if (!this.pid) {
      const r = await hc(["get", this.address, "--json"]);
      this.pid = parse(r.stdout)?.foreground?.pid;
      if (!this.pid) return;
    }
    const r = await exec("sh", ["-c", SCRIPT, "sh", String(this.pid), this.size], { on: this.machine });
    if (r.code === 3) return void (this.pid = null);
    const lines = r.stdout.split("\n");
    const info = parse(lines[0]);
    if (!info) return;
    const d = (this.data ??= { terminal: this.address, machine: this.machine, backend: "claude", outputs: [], context: { used: 0, max: 0 } });
    d.folder = tilde(info.cwd);
    d.title = info.name ?? null;
    if (!lines[1] || lines[1] === this.size) return;
    this.size = lines[1];
    const snap = parse(lines[2])?.snapshot?.trackedFileBackups ?? {};
    d.outputs = Object.entries(snap)
      .sort((a, b) => (b[1].backupTime ?? "").localeCompare(a[1].backupTime ?? ""))
      .map(([p, b]) => {
        const name = p.split("/").pop();
        const path = p.startsWith("/") ? p : `${b.realParentDir ?? info.cwd}/${name}`;
        return { path, name, created: b.backupFileName === null, add: 0, del: 0 };
      });
    for (const l of lines.slice(3)) {
      const e = l.includes('"type":"assistant"') || l.includes('"type":"permission-mode"') ? parse(l) : null;
      if (e?.type === "permission-mode") d.mode = MODES[e.permissionMode] ?? e.permissionMode;
      const u = e?.type === "assistant" && !e.isSidechain ? e.message?.usage : null;
      if (!u) continue;
      d.context = { used: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), max: this.max ?? 0 };
      d.model = modelName(e.message.model);
      d.branch = e.gitBranch && e.gitBranch !== "HEAD" ? e.gitBranch : null;
    }
    if (d.context.used && Date.now() - (this.ctxAt ?? 0) > 60000) {
      this.ctxAt = Date.now();
      await this.breakdown(info.sessionId, info.cwd);
    }
    this.apply();
  }

  async breakdown(session, cwd) {
    const r = await exec("sh", ["-c", CONTEXT, "sh", session, cwd], { on: this.machine, timeout: 40000 });
    const [sdk, line] = r.stdout.split("\n").map(parse);
    if (!sdk?.categories) return;
    this.sdk = sdk;
    this.max = line?.context_window?.context_window_size ?? sdk.max;
  }

  // Messages take whatever the real usage leaves after the fixed parts, since the SDK only estimates them.
  apply() {
    const d = this.data;
    if (!this.sdk || !d.context.used) return;
    const used = d.context.used;
    const fixed = this.sdk.categories.filter((c) => c.kind === "used" && c.id !== "messages").reduce((n, c) => n + c.tokens, 0);
    const categories = this.sdk.categories.map((c) => (c.id === "messages" ? { ...c, tokens: Math.max(0, used - fixed) } : c));
    d.usage = { total: used, max: this.max, categories };
    d.context = { used, max: this.max };
  }

  compact() {
    return hc(["send", this.address, "/compact"]);
  }
}

// $1 is the codex pid, $2 the rollout size already read. The rollout is held open by codex or its native child.
const CODEX_SCRIPT = `all="$1"; next="$1"
while [ -n "$next" ]; do kids=""; for p in $next; do kids="$kids $(pgrep -P "$p" 2>/dev/null)"; done; next=$(echo $kids); all="$all $next"; done
f=$(for p in $all; do ls -l /proc/$p/fd 2>/dev/null; done | grep -o '/[^ ]*/rollout-[^ ]*\\.jsonl' | head -1)
[ -n "$f" ] || f=$(lsof -p "$(echo $all | tr ' ' ',')" -Fn 2>/dev/null | sed -n 's/^n\\(.*\\/rollout-.*\\.jsonl\\)$/\\1/p' | head -1)
[ -f "$f" ] || exit 3
n=$(wc -c < "$f" | tr -d ' ')
echo "$n"
[ "$n" = "$2" ] && exit 0
head -1 "$f"
grep -E '"(turn_context|token_count|update_plan|apply_patch)"' "$f" | tail -2000`;

const SANDBOX = { "read-only": "Read only", "workspace-write": "Auto", "danger-full-access": "Full access" };

// The files an apply_patch adds, updates or deletes, with its +/- lines.
function patchFiles(patch) {
  const files = [];
  let f = null;
  for (const l of patch.split("\n")) {
    const m = l.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    if (m) files.push((f = { path: m[2].trim(), created: m[1] === "Add", add: 0, del: 0 }));
    else if (f && l.startsWith("+")) f.add++;
    else if (f && l.startsWith("-")) f.del++;
  }
  return files;
}

// A Codex TUI in a Herdr terminal, read from its rollout in ~/.codex/sessions.
export class CodexTerminal {
  constructor(address) {
    this.address = address;
    this.agent = "codex";
    this.machine = address.includes("/") ? address.split("/")[0] : null;
    this.size = "";
    this.data = null;
  }

  async refresh(tilde) {
    if (!this.pid) {
      const r = await hc(["get", this.address, "--json"]);
      this.pid = parse(r.stdout)?.foreground?.pid;
      if (!this.pid) return;
    }
    const r = await exec("sh", ["-c", CODEX_SCRIPT, "sh", String(this.pid), this.size], { on: this.machine });
    if (r.code === 3) return void (this.pid = null);
    const lines = r.stdout.split("\n");
    const d = (this.data ??= { terminal: this.address, machine: this.machine, backend: "codex", outputs: [], todos: [], context: { used: 0, max: 0 } });
    if (!lines[0] || lines[0] === this.size) return;
    this.size = lines[0];
    const meta = parse(lines[1])?.payload ?? {};
    const cwd = meta.cwd ?? "";
    d.folder = tilde(cwd);
    d.branch = meta.git?.branch ?? null;
    const files = new Map();
    for (const l of lines.slice(2)) {
      const e = parse(l);
      const p = e?.payload;
      if (!p) continue;
      if (e.type === "turn_context") {
        if (p.model) d.model = p.model;
        d.mode = SANDBOX[p.sandbox_policy?.type] ?? p.sandbox_policy?.type ?? d.mode;
        if (p.cwd) d.folder = tilde(p.cwd);
      } else if (p.type === "token_count" && p.info) {
        d.context = { used: p.info.last_token_usage?.total_tokens ?? 0, max: p.info.model_context_window ?? d.context.max };
      } else if (p.name === "update_plan") {
        d.todos = (parse(p.arguments)?.plan ?? []).map((s) => ({ content: s.step ?? "", status: s.status ?? "pending" }));
      } else if (p.name === "apply_patch") {
        const patch = typeof p.input === "string" ? p.input : parse(p.arguments)?.input ?? "";
        for (const f of patchFiles(patch)) {
          const path = f.path.startsWith("/") ? f.path : `${cwd}/${f.path}`;
          const was = files.get(path);
          files.delete(path);
          files.set(path, { path, name: path.split("/").pop(), created: was?.created ?? f.created, add: (was?.add ?? 0) + f.add, del: (was?.del ?? 0) + f.del });
        }
      }
    }
    d.outputs = [...files.values()].reverse();
  }

  compact() {
    return hc(["send", this.address, "/compact"]);
  }
}

// The agents whose TUI the side panel can read, by the app they report to Herdr.
export const TERMINAL_APPS = { "claude-code": TerminalSession, codex: CodexTerminal };
export const terminalFor = (app, address) => new TERMINAL_APPS[app](address);
