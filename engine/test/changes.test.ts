import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "bun";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { edited } from "../src/chat";
import { reposOf } from "../src/changes";
import type { Item } from "../src/items";

const base = realpathSync(mkdtempSync(`${tmpdir()}/changes-`));
const main = `${base}/app`, tree = `${base}/app-feat`, other = `${base}/other`;
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  if (r.exitCode) throw new Error(r.stderr.toString());
};

beforeAll(() => {
  for (const dir of [main, other]) {
    mkdirSync(`${dir}/src`, { recursive: true });
    writeFileSync(`${dir}/src/a.ts`, "1\n");
    writeFileSync(`${dir}/src/b.ts`, "1\n");
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "first");
  }
  git(main, "worktree", "add", "-q", "-b", "feat", tree);
});
afterAll(() => rmSync(base, { recursive: true }));

let n = 0;
const sh = (detail: string, at = 1000, result?: string): Item => ({ id: `t${++n}`, kind: "tool", name: "Bash", verb: "", meta: "", detail, status: "ok", result, at });
const run = (items: Item[], cwd = base) => reposOf(items, [], edited, cwd);

test("a file a shell command writes counts, one it only reads doesn't", () => {
  expect(run([sh(`cd ${main} && sed -i '' s/1/2/ src/a.ts`)])).toMatchObject([{ root: main, paths: ["src/a.ts"], whole: false, since: 1000 }]);
  expect(run([sh(`cd ${main} && cat src/a.ts 2>/dev/null | grep "=>"`)])).toEqual([]);
});

test("the shell's folder carries over to the next command, until it is reset", () => {
  const write = "python3 - <<'E'\np='src/b.ts'\nopen(p,'w').write('x')\nE";
  expect(run([sh(`cd ${main}`), sh(write, 2000)])).toMatchObject([{ root: main, paths: ["src/b.ts"], since: 2000 }]);
  expect(run([sh(`cd ${main}`, 1000, `Shell cwd was reset to ${other}`), sh(write)])).toMatchObject([{ root: other }]);
});

test("a worktree counts as a whole, and comes first", () => {
  const r = run([sh(`cd ${tree} && git commit -qam wip`), sh(`cd ${main} && git merge feat; sed -i s/1/2/ src/a.ts`, 3000)]);
  expect(r.map((x) => [x.root, x.whole])).toEqual([[tree, true], [main, false]]);
});

test("commands on another machine don't count", () => {
  expect(run([sh(`ssh box 'cd ${main} && sed -i s/1/2/ src/a.ts'`)])).toEqual([]);
});

test("a removed worktree's files are found in its main checkout", () => {
  const gone = `${base}/app-gone`;
  const items = [sh(`cd ${main} && git worktree add -q -b gone ${gone} main`), sh(`cd ${gone} && sed -i s/1/2/ src/b.ts`, 2000)];
  expect(run(items)).toMatchObject([{ root: main, paths: ["src/b.ts"], whole: false }]);
});

test("edits made with the edit tools still count, with their line counts", () => {
  const edit: Item = { id: "e", kind: "tool", name: "Edit", verb: "", meta: "a.ts", path: `${main}/src/a.ts`, detail: "-1\n+2", status: "ok", at: 5 };
  expect(reposOf([edit], [{ path: `${main}/src/a.ts`, name: "a.ts", created: false, add: 1, del: 1 }], edited, base)).toMatchObject([{ root: main, paths: ["src/a.ts"], add: 1, del: 1, files: 1, since: 5 }]);
});
