type Input = Record<string, any>;

/** failed: the label for a call that errored, where "Failed to …" reads better than the past tense. */
export type Described = { running: string; done: string; failed?: string; meta: string; detail?: string; path?: string };

const MAX_DETAIL_LINES = 80;

export function rel(path: unknown, cwd: string): string {
  if (typeof path !== "string") return "";
  if (path.startsWith(cwd + "/")) return path.slice(cwd.length + 1);
  const home = process.env.HOME;
  if (home && path.startsWith(home + "/")) return "~" + path.slice(home.length);
  return path;
}

function clip(lines: string[]): string {
  if (lines.length <= MAX_DETAIL_LINES) return lines.join("\n");
  return [...lines.slice(0, MAX_DETAIL_LINES), `… ${lines.length - MAX_DETAIL_LINES} more lines`].join("\n");
}

export function diff(before: string, after: string): string {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  return clip([...a.slice(start, endA).map((l) => "-" + l), ...b.slice(start, endB).map((l) => "+" + l)]);
}

function firstString(input: Input): string {
  for (const v of Object.values(input)) if (typeof v === "string" && v.length < 200) return v;
  return "";
}

export function describe(name: string, input: Input, cwd: string): Described {
  const abs = input.file_path ?? input.notebook_path;
  const d = describeTool(name, input, cwd);
  return typeof abs === "string" ? { ...d, path: abs } : d;
}

function describeTool(name: string, input: Input, cwd: string): Described {
  const path = rel(input.file_path ?? input.notebook_path ?? input.path, cwd);
  switch (name) {
    case "Bash":
      return { running: "Running", done: "Ran", meta: input.description || input.command || "", detail: input.command };
    case "Read":
      return { running: "Reading", done: "Read", meta: path };
    case "Edit":
      return { running: "Editing", done: "Edited", meta: path, detail: diff(input.old_string ?? "", input.new_string ?? "") };
    case "MultiEdit":
      return {
        running: "Editing", done: "Edited", meta: path,
        detail: (input.edits ?? []).map((e: Input) => diff(e.old_string ?? "", e.new_string ?? "")).join("\n…\n"),
      };
    case "NotebookEdit":
      return { running: "Editing", done: "Edited", meta: path };
    case "Write":
      return { running: "Writing", done: "Wrote", meta: path, detail: clip(String(input.content ?? "").split("\n").map((l) => "+" + l)) };
    case "Grep":
      return { running: "Searching", done: "Searched", meta: `${input.pattern ?? ""}${path ? ` in ${path}` : ""}` };
    case "Glob":
      return { running: "Finding", done: "Found", meta: `${input.pattern ?? ""}${path ? ` in ${path}` : ""}` };
    case "WebFetch":
      return { running: "Fetching", done: "Fetched", meta: input.url ?? "" };
    case "WebSearch":
      return { running: "Searching the web", done: "Searched the web", meta: input.query ?? "" };
    case "Task":
    case "Agent":
      return { running: "Agent", done: "Agent", meta: input.description ?? "" };
    case "TodoWrite": {
      const todos: Input[] = input.todos ?? [];
      const done = todos.filter((t) => t.status === "completed").length;
      return {
        running: "Updating todos", done: "Updated todos", meta: `${done}/${todos.length} done`,
        detail: todos.map((t) => `${t.status === "completed" ? "✓" : t.status === "in_progress" ? "→" : "·"} ${t.content}`).join("\n"),
      };
    }
    case "Skill":
      return { running: "Loading skill", done: "Skill", meta: input.skill ?? input.command ?? "" };
    case "ToolSearch":
      return { running: "Loading tools", done: "Loaded tools", meta: input.query ?? "" };
    case "ExitPlanMode":
      return { running: "Plan", done: "Plan", meta: "" };
  }
  const browser = browserTool(name, input);
  if (browser) return browser;
  const mcp = name.match(/^mcp__(.+?)__(.+)$/);
  if (mcp) return { running: mcp[2]!, done: mcp[2]!, meta: `${mcp[1]!}${firstString(input) ? ` · ${firstString(input)}` : ""}` };
  return { running: name, done: name, meta: firstString(input) };
}

type Verb = [running: string, done: string, failed: string];

const CLICK: Verb = ["Clicking", "Clicked", "click"];
const TYPE: Verb = ["Typing", "Typed", "type"];
const KEY: Verb = ["Pressing", "Pressed", "press"];
const HOVER: Verb = ["Hovering over", "Hovered over", "hover over"];
const SCROLL: Verb = ["Scrolling", "Scrolled", "scroll"];
const WAIT: Verb = ["Waiting", "Waited", "wait"];
const DRAG: Verb = ["Dragging", "Dragged", "drag"];
const READ: Verb = ["Reading the page", "Read the page", "read the page"];
const SHOT: Verb = ["Taking a screenshot", "Took a screenshot", "take a screenshot"];
const SCRIPT: Verb = ["Running a script on the page", "Ran a script on the page", "run a script on the page"];
const OPEN: Verb = ["Opening", "Opened", "open"];

// Playwright MCP, by the part after browser_.
const PLAYWRIGHT: Record<string, Verb> = {
  click: CLICK, type: TYPE, press_key: KEY, hover: HOVER, drag: DRAG, wait_for: WAIT,
  navigate: OPEN, navigate_back: ["Going back", "Went back", "go back"],
  fill_form: ["Filling in a form", "Filled in a form", "fill in a form"],
  select_option: ["Choosing an option", "Chose an option", "choose an option"],
  snapshot: READ, take_screenshot: SHOT, evaluate: SCRIPT, run_code_unsafe: SCRIPT,
  file_upload: ["Uploading a file", "Uploaded a file", "upload a file"],
  handle_dialog: ["Answering a dialog", "Answered a dialog", "answer a dialog"],
  tabs: ["Managing tabs", "Managed tabs", "manage tabs"],
  close: ["Closing the browser", "Closed the browser", "close the browser"],
  resize: ["Resizing the window", "Resized the window", "resize the window"],
  console_messages: ["Reading the console", "Read the console", "read the console"],
  network_requests: ["Reading network requests", "Read network requests", "read network requests"],
  find: ["Finding", "Found", "find"],
};

const CHROME: Record<string, Verb> = {
  navigate: OPEN, find: ["Finding", "Found", "find"],
  form_input: ["Filling in a field", "Filled in a field", "fill in a field"],
  read_page: READ, get_page_text: READ, javascript_tool: SCRIPT,
  tabs_create_mcp: ["Opening a tab", "Opened a tab", "open a tab"],
  tabs_close_mcp: ["Closing a tab", "Closed a tab", "close a tab"],
  tabs_context_mcp: ["Checking tabs", "Checked tabs", "check tabs"],
  read_console_messages: ["Reading the console", "Read the console", "read the console"],
  read_network_requests: ["Reading network requests", "Read network requests", "read network requests"],
  resize_window: ["Resizing the window", "Resized the window", "resize the window"],
  gif_creator: ["Recording", "Recorded", "record"],
  upload_image: ["Uploading an image", "Uploaded an image", "upload an image"],
  file_upload: ["Uploading a file", "Uploaded a file", "upload a file"],
};

// Claude in Chrome's computer tool, by its action.
const COMPUTER: Record<string, Verb> = {
  left_click: CLICK, right_click: CLICK, double_click: CLICK, triple_click: CLICK,
  type: TYPE, key: KEY, hover: HOVER, scroll: SCROLL, scroll_to: SCROLL, wait: WAIT,
  left_click_drag: DRAG, screenshot: SHOT, zoom: ["Zooming in", "Zoomed in", "zoom in"],
};

function browserTool(name: string, input: Input): Described | null {
  const pw = name.match(/^mcp__.*playwright.*__browser_(.+)$/)?.[1];
  const chrome = name.match(/^mcp__claude-in-chrome__(.+)$/)?.[1];
  const action = chrome === "computer" ? String(input.action ?? "") : "";
  const verb = pw ? PLAYWRIGHT[pw] : chrome === "computer" ? COMPUTER[action] : chrome ? CHROME[chrome] : undefined;
  if (!verb) return null;
  const fields = Array.isArray(input.fields) ? input.fields.length : 0;
  const typed = action === "key" || action === "type" ? input.text : undefined;
  const meta = fields > 1 ? `${fields} fields` : input.url ?? input.element ?? input.query ?? input.key ?? typed ?? input.text ?? "";
  return { running: verb[0], done: verb[1], failed: `Failed to ${verb[2]}`, meta: typeof meta === "string" && meta.length < 200 ? meta : "" };
}
