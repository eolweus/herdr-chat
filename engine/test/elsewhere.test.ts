import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { openElsewhere } from "../src/elsewhere";

test("finds live sessions of other apps on the same conversation only", async () => {
  const dir = mkdtempSync(`${tmpdir()}/elsewhere-`);
  const put = (file: string, o: unknown) => writeFileSync(`${dir}/${file}`, typeof o === "string" ? o : JSON.stringify(o));
  put("1.json", { pid: process.pid, sessionId: "a", entrypoint: "cli" });
  put("2.json", { pid: process.pid, sessionId: "a", entrypoint: "sdk-ts" });
  put("3.json", { pid: process.pid, sessionId: "b", entrypoint: "cli" });
  put("4.json", { pid: 99999999, sessionId: "a", entrypoint: "cli" });
  put("5.json", "{broken");
  put("1.key", "secret");
  expect(await openElsewhere("a", dir)).toEqual([{ pid: process.pid, where: "a terminal" }]);
  expect(await openElsewhere("a", `${dir}/none`)).toEqual([]);
  rmSync(dir, { recursive: true });
});
