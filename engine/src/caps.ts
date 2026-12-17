// What a backend has beyond the contract; the pane shows a feature only when the chat's backend has it.
export type Caps = {
  /** Auto mode's per-action classifier; without it, handoff chats screen each permission request instead. */
  autoChecks: boolean;
  elicitation: boolean;
  /** Forks, and rewinding a chat and its files. */
  rewind: boolean;
  compaction: boolean;
  /** /btw side questions. */
  side: boolean;
  images: boolean;
  thinking: boolean;
  limits: boolean;
  webSearch: boolean;
  /** Managing MCP servers from the pane. */
  mcp: boolean;
  remote: boolean;
  move: boolean;
  worktree: boolean;
  /** Stopping one shell command without ending the turn. */
  stopTool: boolean;
  ultracode: boolean;
};

const ACP: Caps = {
  autoChecks: false, elicitation: false, rewind: false, compaction: true, side: false, images: true, thinking: true,
  limits: false, webSearch: true, mcp: false, remote: false, move: false, worktree: false, stopTool: false, ultracode: false,
};

export const CAPS: Record<string, Caps> = {
  claude: {
    autoChecks: true, elicitation: true, rewind: true, compaction: true, side: true, images: true, thinking: true,
    limits: true, webSearch: true, mcp: true, remote: true, move: true, worktree: true, stopTool: true, ultracode: true,
  },
  agy: { ...ACP, autoChecks: true, limits: true, remote: true, side: true },
  codex: { ...ACP, autoChecks: true, elicitation: true, mcp: true },
};

export const capsOf = (backend: string | undefined): Caps => CAPS[backend ?? "claude"] ?? CAPS.claude!;
