import { expect, test } from "bun:test";
import { tail } from "../src/suggest";

const user = (id: string, text: string) => ({ id, kind: "user" as const, text, images: [] });
const said = (id: string, text: string) => ({ id, kind: "text" as const, text, streaming: false });

test("the suggester reads the end of the chat, people and agent alike, and nothing else", () => {
  const items = [user("1", "old"), said("2", "a"), { id: "t", kind: "thinking" as const, text: "hmm", streaming: false }, user("3", "fix it"), said("4", "Fixed.")] as any[];
  expect(tail(items)).toBe("Person: old\n\nAgent: a\n\nPerson: fix it\n\nAgent: Fixed.");
  expect(tail(items.slice(-1))).toBe("");
  expect(tail([user("1", "x".repeat(5000)), user("2", "y".repeat(5000))] as any[]).length).toBeLessThan(6000);
});
