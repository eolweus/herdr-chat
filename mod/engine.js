import { InputState } from "gpui-base";
import { appHome, exec, props, readTextFile, writeTextFile } from "herdr";

export const PROTOCOL = 3;
const PORT = 7777;

export async function endpoint(machine, engine = props()?.engine) {
  let url = engine ?? `ws://127.0.0.1:${PORT}`;
  if (machine && !engine) {
    const map = JSON.parse((await readTextFile(`${appHome()}/data/herdr-chat/machines.json`).catch(() => null)) ?? "{}");
    if (map[machine]) url = map[machine];
    else {
      const r = await exec("ssh", ["-G", machine]);
      const host = r.stdout.match(/^hostname (\S+)/m)?.[1] ?? machine;
      url = `ws://${host}:${PORT}`;
    }
  }
  const r = await exec("sh", ["-c", "cat ~/.config/herdr-chat/token"], { on: machine });
  if (r.code !== 0) throw new Error(`no engine token on ${machine ?? "this computer"} (run scripts/install.sh there)`);
  return { url, token: r.stdout.trim() };
}

export async function openAuth(machine, server, url, send) {
  if (!url) return null;
  await exec("open", [url]);
  const port = new URL(new URL(url).searchParams.get("redirect_uri") ?? "http://x").port;
  if (machine && port) {
    await exec("sh", ["-c", `(ssh -o ExitOnForwardFailure=yes -N -L ${port}:127.0.0.1:${port} ${machine} & p=$!; sleep 300; kill $p) >/dev/null 2>&1 &`]);
  }
  const input = machine ? InputState.new({ placeholder: "Browser showed an error? Paste its address here" }) : null;
  input?.on("enter", (_e, cx) => {
    const v = input.value().trim();
    if (v) send({ type: "mcp_callback", server, url: v });
    input.set_value("");
    cx.notify();
  });
  return { server, url, input };
}

// A POST to the HTTP API of the engine on `machine` (null: this computer's).
export async function post(machine, path, body) {
  const e = await endpoint(machine, undefined);
  const res = await fetch(`${e.url.replace(/^ws/, "http").replace(/\/+$/, "")}${path}`, { method: "POST", headers: { authorization: `Bearer ${e.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error ?? `${path}: HTTP ${res.status}`);
  return out;
}

// Herdr's fetch costs up to a second of CPU per request, too much for a 1.5 s poll; curl doesn't.
// Its config file keeps the token out of process listings.
export async function curlConfig(machine, token) {
  const dir = `${appHome()}/data/herdr-chat/curl`;
  await exec("mkdir", ["-p", "-m", "700", dir]);
  const path = `${dir}/${machine ?? "local"}.conf`;
  const text = `header = "authorization: Bearer ${token}"\n`;
  const old = await readTextFile(path).catch(() => null);
  if (old !== text) await writeTextFile(path, text, old);
  return path;
}

export async function curlGet(e, path) {
  const r = await exec("curl", ["-s", "-m", "5", "-K", e.conf, "-w", "\n%{http_code}", `${e.url}${path}`]);
  if (r.code !== 0) throw new Error(`curl ${r.code}`);
  const at = r.stdout.lastIndexOf("\n");
  return { status: Number(r.stdout.slice(at + 1)), body: r.stdout.slice(0, at) };
}

export async function curlPost(e, path, body) {
  const r = await exec("curl", ["-s", "-m", "10", "-K", e.conf, "-X", "POST", "-H", "content-type: application/json", "--data-binary", JSON.stringify(body), "-w", "\n%{http_code}", `${e.url}${path}`]);
  if (r.code !== 0) throw new Error(`curl ${r.code}`);
  const at = r.stdout.lastIndexOf("\n");
  return { status: Number(r.stdout.slice(at + 1)), body: r.stdout.slice(0, at) };
}
