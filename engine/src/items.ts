import type { Caps } from "./caps";

export type Image = { type: string; data: string };

/** skipped: the CLI left it unrun because the turn paused first, as for a question. */
export type ToolStatus = "waiting" | "running" | "ok" | "error" | "skipped";

export type Question = {
  question: string;
  header: string;
  multiSelect: boolean;
  options: { label: string; description: string }[];
};

export type Item =
  | { id: string; kind: "user"; text: string; images: Image[] }
  /** aborted: the stream broke before the reply finished, so it may end mid-word. */
  | { id: string; kind: "text"; text: string; streaming: boolean; aborted?: boolean }
  | { id: string; kind: "thinking"; text: string; streaming: boolean; ms?: number; tokens?: number }
  | {
      id: string;
      kind: "tool";
      name: string;
      verb: string;
      meta: string;
      detail?: string;
      path?: string;
      status: ToolStatus;
      result?: string;
      images?: Image[];
      parent?: string;
      children?: number;
      progress?: Progress;
      task?: BackgroundTask;
      /** When it was called; only Claude's rows have it. */
      at?: number;
    }
  | {
      id: string;
      kind: "permission";
      tool: string;
      verb: string;
      meta: string;
      detail?: string;
      plan?: string;
      remember: boolean;
      state: "pending" | "allowed" | "denied" | "withdrawn";
      /** The screening model's verdict, for handoff chats on backends without auto mode's checks. */
      screen?: { ok: boolean; reason?: string };
      /** Set when the person didn't start the turn: a message from elsewhere did, or Claude carried on by itself. */
      unprompted?: "message" | "self";
    }
  | {
      id: string;
      kind: "question";
      questions: Question[];
      state: "pending" | "answered" | "skipped" | "withdrawn";
      answers?: Record<string, string>;
    }
  | {
      id: string;
      kind: "elicitation";
      server: string;
      label: string;
      title: string | null;
      message: string;
      mode: "form" | "url";
      url?: string;
      elicitationId?: string;
      fields: Field[];
      /** opened: a link the person opened, until its server says it's done. */
      state: "pending" | "accepted" | "opened" | "completed" | "declined" | "cancelled" | "withdrawn";
    }
  | { id: string; kind: "notice"; level: "info" | "warning" | "error"; text: string }
  | { id: string; kind: "turn_end"; ms?: number; at?: number; error?: string };

/** From the CLI's tool_progress heartbeats. since is the engine's clock; panes get elapsed ms instead, as their clock can differ. */
export type Progress = { description: string | null; since: number; elapsed?: number };

/** A tool call its MCP server runs in the background (task_type mcp_task); line is the server's own status. */
export type BackgroundTask = { id: string; status: "running" | "completed" | "failed" | "stopped"; line: string | null; files: ResourceLink[] };
export type ResourceLink = { uri: string; name: string; title?: string; mimeType?: string };

/** One input of an MCP elicitation form, flattened from its JSON Schema. */
export type Field = {
  key: string;
  label: string;
  description?: string;
  type: "string" | "number" | "integer" | "boolean" | "choice" | "multi";
  required: boolean;
  options?: { value: string; label: string }[];
  format?: string;
  min?: number;
  max?: number;
  default?: unknown;
};

export type ItemOf<K extends Item["kind"]> = Extract<Item, { kind: K }>;

/** started: when this engine first saw it (ms); a resumed process's tasks count from then. */
export type Task = { id: string; type: string; description: string; started: number };

/** A `detach` job this chat started; ended: when its log last changed. */
export type Detached = { label: string; name: string; log: string; started: number; running: boolean; ended: number | null; code: number | null };

export type State = {
  /** "claude" (Agent SDK), "agy" (Antigravity over ACP) or "codex" (Codex over ACP). */
  backend: string;
  caps: Caps;
  busy: boolean;
  status: string | null;
  mode: string;
  model: string;
  context: { used: number; max: number };
  /** When the prompt cache was last written or read, and how long it lives. */
  cache: { at: number; ttl: number } | null;
  queue: { id: string; text: string; images: number; priority: "now" | "next" | "later" }[];
  session: string | null;
  usage: Usage | null;
  commands: Command[];
  models: Model[];
  /** The agent's permission modes, by Claude Code's names; null: Claude's own list. */
  modes: { value: string; description: string }[] | null;
  mcp: Mcp[];
  remote: string | null;
  title: string | null;
  /** null: the model's default. */
  effort: string | null;
  /** The next start makes a git worktree; only before the session's first message. */
  worktree: boolean;
  ultracode: boolean;
  fast: boolean;
  /** Files written or edited anywhere in the chat, newest first; panes hold only part of it. */
  outputs: Output[];
  /** Docs the person or the agent attached to the chat; machine null is this engine's. */
  related: Related[];
  /** Background shells and agents of the running process. */
  tasks: Task[];
  detached: Detached[];
  /** GitHub PR links from gh pr commands in this chat. */
  prs: string[];
  repos: RepoChange[];
  /** The first message, a title until the session has one. */
  first: string | null;
  /** The running CLI and the processes it started; null while it isn't running. */
  memory: Memory | null;
  /** Whether the chat's agent process is up; a stopped one starts again when the chat is looked at or sent to. */
  running: boolean;
  /** The conversation /clear set aside in this pane, which Undo clear brings back. */
  cleared: Cleared | null;
  /** The agent's latest todo list or plan. */
  todos: Todo[];
  /** Whether to suggest the next message after each turn, and the one suggested now. */
  suggestions: boolean;
  suggestion: string | null;
  /** A standing objective the agent works toward (/goal). */
  goal: Goal | null;
  /** What the latest turn changed, file by file, for agents that report it (Codex, Antigravity). */
  turnDiff: TurnDiff | null;
};

export type TurnDiff = { files: { path: string; add: number; del: number }[]; add: number; del: number };

/** checks and reason: how often Claude's goal was found unmet, and why last time. */
export type Goal = { objective: string; status: string; tokensUsed: number | null; tokenBudget: number | null; checks?: number; reason?: string };

export type Todo = { content: string; status: string };

export type Cleared = { session: string; title: string | null; backend?: string };

/** approx: RSS, which counts memory shared between processes in each of them. */
export type Memory = { mb: number; parts: { name: string; mb: number; procs: number }[]; approx: boolean };

export type Related = { path: string; machine: string | null };
export type Output = { path: string; name: string; created: boolean; add: number; del: number };
export type RepoChange = { root: string; name: string; remote: string | null; add: number; del: number; files: number;
  /** When the chat first changed it (ms), and what it changed there: these paths, or the whole of a worktree it works in. */
  since: number | null; paths: string[]; whole: boolean };

export type Mcp = { name: string; label: string };
export type McpServer = Mcp & {
  status: string; error: string | null; tools: number; scope: string | null;
  source?: string | null; version?: string | null; transport?: string | null; target?: string | null;
};
export type ProjectServers = { path: string; servers: { name: string; scope: "local" | "project"; transport: string | null; target: string | null }[] };
export type McpTool = { name: string; description: string; readOnly: boolean; destructive: boolean };

export type Model = { value: string; name: string; description: string; efforts: string[]; resolved: string; fast: boolean; backend?: string };

export type Command = { name: string; description: string; hint: string };

export type Usage = {
  total: number;
  max: number;
  categories: { id?: string; name: string; tokens: number; kind: string }[];
};
