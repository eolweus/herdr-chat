import { expect, test } from "bun:test";
import { chatText, render } from "../src/read";

test("a chat reads as user, assistant and one-line tool entries, newest kept", () => {
  const entries = chatText([
    { id: "1", kind: "user", text: "hi", images: [] },
    { id: "2", kind: "thinking", text: "hidden", streaming: false },
    { id: "3", kind: "tool", name: "Bash", verb: "Ran", meta: "ls", status: "done", result: "a\nb" } as any,
    { id: "4", kind: "text", text: "done", streaming: false },
  ]);
  expect(entries).toEqual(["## User\nhi", "[tool Bash: Ran ls]", "[result: a b]", "## Assistant\ndone"]);
  expect(render("# h", entries, 2)).toBe("# h\n(2 earlier entries left out; --all shows them)\n[result: a b]\n\n## Assistant\ndone");
});
