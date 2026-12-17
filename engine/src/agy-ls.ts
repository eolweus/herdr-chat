import { readFileSync } from "node:fs";
import type { TurnDiff } from "./items";

type Msg = Record<string, any>;

// The language server inside `agy acp`: Connect-JSON on a localhost port it writes to its log. Not a public API, so every call may fail.
export class AgyLs {
  private port: string | null = null;

  constructor(readonly log: string) {}

  async call(method: string, body: unknown): Promise<Msg> {
    this.port ??= readFileSync(this.log, "utf8").match(/listening on random port at (\d+)/)?.[1] ?? null;
    if (!this.port) throw new Error("agy's language server hasn't started");
    const r = await fetch(`http://localhost:${this.port}/exa.language_server_pb.LanguageServerService/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`${method}: ${r.status}`);
    return (await r.json()) as Msg;
  }

  async turnDiff(conversationId: string): Promise<TurnDiff | null> {
    return turnDiffOf(await this.call("GetTurnDiff", { conversationId }));
  }
}

export function turnDiffOf(r: Msg): TurnDiff | null {
  const files = Object.entries(r?.fileDiffs ?? {}).map(([uri, d]: [string, any]) => ({
    path: uri.startsWith("file://") ? decodeURIComponent(uri.slice(7)) : uri, add: Number(d?.additions ?? 0), del: Number(d?.deletions ?? 0),
  }));
  if (!files.length) return null;
  return { files, add: Number(r.totalAdditions ?? 0), del: Number(r.totalDeletions ?? 0) };
}
