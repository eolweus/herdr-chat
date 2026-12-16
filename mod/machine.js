import { exec, home, readTextFile, setShared, shared } from "herdr";

// What this computer is called to the engines and to handoffs: ~/.config/herdr-chat/machine, set by install.sh or the
// setup agent, else its host name. Remote machines go by their Herdr names.
const NAME = /^[\w.-]{1,64}$/;
let name = null;
let loading = null;

export const localName = () => name ?? shared("herdr-chat.machine") ?? "local";
export const isLocal = (m) => !m || m === localName() || ["local", "here", "this"].includes(m);
export const machineOf = (m) => (isLocal(m) ? null : m);

export function loadLocalName() {
  return (loading ??= (async () => {
    let n = (await readTextFile(`${home()}/.config/herdr-chat/machine`).catch(() => null))?.trim() ?? "";
    if (!NAME.test(n)) {
      const r = await exec("hostname", ["-s"], { timeout: 5000 }).catch(() => null);
      n = (r?.stdout ?? "").trim().toLowerCase().replace(/[^\w.-]/g, "-").slice(0, 64);
    }
    name = NAME.test(n) ? n : "local";
    if (shared("herdr-chat.machine") !== name) setShared("herdr-chat.machine", name);
    return name;
  })());
}
