import { appHome } from "herdr";
import * as fs from "fs/promises";

// What's in a chat's box, on disk, so it outlives reloads, engine restarts and quitting the app.
const dir = () => `${appHome()}/data/herdr-chat/box`;
const file = (key) => `${dir()}/${key.replace(/[^\w.-]/g, "_")}.txt`;
const latest = new Map();

export const loadBox = (key) => fs.readFile(file(key), "utf8").catch(() => "");

async function write(key) {
  const value = latest.get(key);
  latest.delete(key);
  if (!value) return fs.unlink(file(key)).catch(() => {});
  await fs.mkdir(dir(), { recursive: true }).catch(() => {});
  await fs.writeFile(file(key), value).catch(() => {});
}

export function saveBox(key, value, cx) {
  const waiting = latest.has(key);
  latest.set(key, value);
  if (!value || !cx) return void write(key);
  if (!waiting) cx.timer.after(500, () => write(key));
}
