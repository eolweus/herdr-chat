import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { artifacts } from "../src/acp-session";

test("Antigravity's documents for the person are outputs, newest first, and its own notes aren't", () => {
  const brain = mkdtempSync(`${tmpdir()}/brain-`);
  const dir = `${brain}/conv`;
  mkdirSync(`${dir}/scratch`, { recursive: true });
  writeFileSync(`${dir}/plan.md`, "# Plan");
  writeFileSync(`${dir}/plan.md.metadata.json`, JSON.stringify({ updatedAt: "2026-12-01T10:00:00Z", userFacing: true }));
  writeFileSync(`${dir}/walkthrough.md`, "# Done");
  writeFileSync(`${dir}/walkthrough.md.metadata.json`, JSON.stringify({ updatedAt: "2026-12-02T10:00:00Z", userFacing: true }));
  writeFileSync(`${dir}/notes.md`, "x");
  writeFileSync(`${dir}/notes.md.metadata.json`, JSON.stringify({ userFacing: false }));
  expect(artifacts("conv", brain).map((o) => o.name)).toEqual(["walkthrough.md", "plan.md"]);
  expect(artifacts("missing", brain)).toEqual([]);
});
