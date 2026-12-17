import { AGY } from "./agy-cache";
import { RpcClient, RpcError } from "./rpc";

type Msg = Record<string, any>;

export { RpcError as AcpError };

// An ACP agent over stdio (`agy acp`, `codex-acp`).
export class AcpClient extends RpcClient {
  onUpdate: (sessionId: string, update: Msg) => void = () => {};

  constructor(cwd: string, env: Record<string, string | undefined>, cmd: string[] = [AGY, "acp"], name = "agy") {
    super(cwd, env, cmd, name);
    this.onNotification = (method, params) => { if (method === "session/update") this.onUpdate(params.sessionId, params.update ?? {}); };
  }

  async initialize(timeoutMs = 30_000, auth?: string) {
    const r = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "herdr-chat", version: "1" },
    }, timeoutMs);
    if (auth && r?.authMethods?.some((m: { id: string }) => m.id === auth)) await this.request("authenticate", { methodId: auth }, timeoutMs);
    return r;
  }
}
