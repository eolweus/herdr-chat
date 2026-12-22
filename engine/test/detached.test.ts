import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { chatKeyOf, detachedJobs, exitOf, labelOf } from "../src/detached";

describe("parsing", () => {
  test("label gives name and local start time, dots in names included", () => {
    expect(labelOf("detach.titan.pr-1.20261222-141359.50778")).toEqual({ name: "titan.pr-1", started: new Date(2026, 11, 22, 14, 13, 59).getTime() });
    expect(labelOf("detach.x.2026-141359.1")).toBeNull();
    expect(labelOf("other")).toBeNull();
  });

  test("chat key from export -p", () => {
    expect(chatKeyOf('declare -x HOME="/h"\ndeclare -x HERDR_CHAT_KEY="handoff:20261217T224850-014a"\ndeclare -x X="1"')).toBe("handoff:20261217T224850-014a");
    expect(chatKeyOf('declare -x HERDR_CHAT_KEY="a\\"b"')).toBe('a"b');
    expect(chatKeyOf('declare -x HERDR_CHAT_KEY=""')).toBeNull();
    expect(chatKeyOf('declare -x MY_HERDR_CHAT_KEY="x"')).toBeNull();
  });

  test("exit code is the last exit line, before --notify's output", () => {
    expect(exitOf("[2026-12-22 00:40:04] start: x\nexit 9\n[2026-12-22 00:40:18] exit 3\nsent 1 -> mac/chat:k\n")).toBe(3);
    expect(exitOf("[2026-12-22 00:40:04] start: x\nstill going\n")).toBeNull();
  });
});

describe("detachedJobs", () => {
  const now = new Date(2026, 11, 22, 16, 0, 0).getTime();
  const root = mkdtempSync(`${tmpdir()}/detach-`);
  const job = (label: string, key: string | null, log: string | null, mtime = now) => {
    mkdirSync(`${root}/${label}`);
    writeFileSync(`${root}/${label}/env.sh`, key ? `declare -x HERDR_CHAT_KEY="${key}"\n` : 'declare -x HOME="/h"\n');
    if (log === null) return;
    writeFileSync(`${root}/${label}/log`, log);
    utimesSync(`${root}/${label}/log`, mtime / 1000, mtime / 1000);
  };
  job("detach.watch.20261222-150000.1", "k1", "[2026-12-22 15:00:00] start: x\n");
  job("detach.build.20261222-140000.2", "k1", "[2026-12-22 14:00:00] start: x\n[2026-12-22 14:30:00] exit 2\n", now - 3600_000);
  job("detach.old.20261221-010000.3", "k1", "[2026-12-21 01:00:00] exit 0\n", now - 13 * 3600_000);
  job("detach.lost.20261222-120000.4", "k1", "[2026-12-22 12:00:00] start: x\n", now - 2 * 3600_000);
  job("detach.other.20261222-150000.5", "k2", null);
  job("detach.nochat.20261222-150000.6", null, "");
  writeFileSync(`${root}/stray`, "");
  const procs = [{ pid: 9, ppid: 1, kb: 1, args: `/bin/bash ${root}/detach.watch.20261222-150000.1/run.sh` }];
  const jobs = detachedJobs(procs, root, now);

  test("groups by chat and skips jobs without one", () => {
    expect([...jobs.keys()].sort()).toEqual(["k1", "k2"]);
  });

  test("running first, then ended ones newest first; long-ended ones drop out", () => {
    expect(jobs.get("k1")!.map((j) => [j.name, j.running, j.code])).toEqual([["watch", true, null], ["build", false, 2], ["lost", false, null]]);
    expect(jobs.get("k1")![1]!.ended).toBe(now - 3600_000);
  });

  test("a job whose log isn't there yet reads as ended, then running once its run.sh shows", () => {
    expect(jobs.get("k2")![0]).toMatchObject({ running: false, code: null });
    const again = detachedJobs([{ pid: 10, ppid: 1, kb: 1, args: `/bin/bash ${root}/detach.other.20261222-150000.5/run.sh` }], root, now);
    expect(again.get("k2")![0]).toMatchObject({ running: true, ended: null });
  });

  test("a missing state dir is no jobs", () => {
    expect(detachedJobs([], `${root}/nope`, now).size).toBe(0);
  });
});
