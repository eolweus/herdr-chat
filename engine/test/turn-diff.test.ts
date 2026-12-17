import { expect, test } from "bun:test";
import { diffSummary } from "../src/codex/feed";
import { turnDiffOf } from "../src/agy-ls";

test("Codex's turn diff becomes files with lines added and removed", () => {
  const diff = "diff --git a/mul.py b/mul.py\nindex 1..2\n--- a/mul.py\n+++ b/mul.py\n@@ -1,2 +1,3 @@\n def mul(a, b):\n+    \"\"\"Multiply.\"\"\"\n-    pass\n     return a * b\ndiff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hi\n";
  expect(diffSummary(diff, "/p/")).toEqual({ files: [{ path: "/p/mul.py", add: 1, del: 1 }, { path: "/p/new.txt", add: 1, del: 0 }], add: 2, del: 1 });
  expect(diffSummary("", "/p")).toBeNull();
});

test("agy's GetTurnDiff becomes the same shape", () => {
  const r = { fileDiffs: { "file:///tmp/a%20b/hello.md": { additions: 3, modifiedContents: "hi\n" }, "file:///tmp/notes.txt": { additions: 1, deletions: 1 } }, totalAdditions: 4, totalDeletions: 1 };
  expect(turnDiffOf(r)).toEqual({ files: [{ path: "/tmp/a b/hello.md", add: 3, del: 0 }, { path: "/tmp/notes.txt", add: 1, del: 1 }], add: 4, del: 1 });
  expect(turnDiffOf({})).toBeNull();
});
