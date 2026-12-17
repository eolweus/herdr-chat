// Records raw `codex app-server` traffic: bun test/record-codex.ts <out.jsonl> <cwd> <scenario>
// Scenarios: tools (edits, commands, a plan), approve (asks before commands), steer (a message mid-turn),
// question (plan mode's request_user_input), read <threadId> (thread/read of an earlier thread).
// Approvals are accepted; questions get their first option.
import { appendFileSync, writeFileSync } from "node:fs";
import { RpcClient } from "../src/rpc";

const [out, cwd, scenario, arg] = process.argv.slice(2);
if (!out || !cwd || !scenario) throw new Error("usage: record-codex.ts <out.jsonl> <cwd> <scenario> [threadId]");
const MODEL = process.env.RECORD_MODEL ?? "gpt-6-luna";

writeFileSync(out, "");
const t0 = Date.now();
const c = new RpcClient(cwd, process.env, ["codex", "app-server"], "codex");
c.onRaw = (dir, msg) => appendFileSync(out, JSON.stringify({ t: Date.now() - t0, dir, msg }) + "\n");
let done: (() => void) | null = null;
let turnId = "";
c.onNotification = (method, p) => {
  if (method === "item/started") console.log(`  started ${p.item?.type} ${p.item?.command ?? p.item?.changes?.map((x: any) => x.path).join(",") ?? ""}`);
  if (method === "turn/started") turnId = p.turn.id;
  if (method === "turn/plan/updated") console.log(`  plan ${p.plan.length} steps`);
  if (method === "turn/completed") { console.log(`  -> ${p.turn.status} ${p.turn.error?.message ?? ""}`); done?.(); }
};
c.onRequest = async (method, p) => {
  console.log(`  request ${method} ${JSON.stringify(p).slice(0, 300)}`);
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") return { decision: "accept" };
  if (method === "item/tool/requestUserInput") return { answers: Object.fromEntries(p.questions.map((q: any) => [q.id, { answers: [q.options?.[0]?.label ?? "blue"] }])) };
  throw new Error(`unsupported ${method}`);
};

await c.request("initialize", { clientInfo: { name: "herdr-chat", title: "herdr-chat", version: "1" }, capabilities: { experimentalApi: true } }, 30000);
c.notify("initialized", {});

async function turn(threadId: string, text: string, extra: Record<string, unknown> = {}) {
  console.log(`> ${text.split("\n")[0]}`);
  const finished = new Promise<void>((r) => (done = r));
  await c.request("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }], model: MODEL, effort: "low", ...extra });
  return finished;
}

if (scenario === "read") {
  await c.request("thread/read", { threadId: arg, includeTurns: true });
} else {
  const approve = scenario === "approve";
  const { thread } = await c.request("thread/start", { cwd, model: MODEL, approvalPolicy: approve ? "untrusted" : "on-request", sandbox: "workspace-write" });
  console.log(`thread ${thread.id}`);
  if (scenario === "tools") {
    await turn(thread.id, "Do these steps one by one. 1) Call update_plan with three steps. 2) Read README.md. 3) Use apply_patch to add a new file mul.py with a mul(a, b) function. 4) Use apply_patch again to add a docstring to mul. 5) Run `python3 -c 'import mul; print(mul.mul(6, 7))'`. 6) Run `ls does-not-exist`. 7) Call update_plan marking every step completed. Then reply in one line.");
  } else if (scenario === "approve") {
    await turn(thread.id, "Run `echo approved` and `date +%Y`, then reply in one line.");
  } else if (scenario === "steer") {
    const finished = turn(thread.id, "Run `sleep 6 && echo slept`, then reply with exactly what it printed.");
    await Bun.sleep(3000);
    await c.request("turn/steer", { threadId: thread.id, expectedTurnId: turnId, input: [{ type: "text", text: "Also tell me the number 7 at the end.", text_elements: [] }] });
    await finished;
  } else if (scenario === "question") {
    await turn(thread.id, "Before doing anything, ask me with your question tool which color I prefer (red, green or blue), then reply with that color in one word.", {
      collaborationMode: { mode: "plan", settings: { model: MODEL, reasoning_effort: "low", developer_instructions: null } },
    });
  }
}
c.kill();
process.exit(0);
