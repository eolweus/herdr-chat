import { readFileSync } from "node:fs";
import { hostname } from "node:os";

const HOME = process.env.HOME!;
// Written by install.sh or the setup agent; the app also tells each engine what it calls that machine.
export const NAME_FILE = `${HOME}/.config/herdr-chat/machine`;
export const LEARNED_FILE = `${HOME}/.local/state/herdr-chat/machine`;
export const NAME = /^[\w.-]{1,64}$/;

const read = (f: string) => { try { return readFileSync(f, "utf8").trim(); } catch { return ""; } };
export const hostName = () => hostname().split(".")[0]!.toLowerCase().replace(/[^\w.-]/g, "-").slice(0, 64) || "local";
export const configuredName = () => [read(NAME_FILE), read(LEARNED_FILE)].find((n) => NAME.test(n)) ?? null;
export const machineName = (): string => process.env.HERDR_MACHINE || configuredName() || hostName();
