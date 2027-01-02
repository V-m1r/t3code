import { describe, expect, it } from "vite-plus/test";

import { splitReply } from "./projectHomeDispatch.ts";

describe("splitReply", () => {
  it("keeps a short reply whole and drops an empty one", () => {
    expect(splitReply("**Done**\n\nIt is up.")).toEqual(["**Done**\n\nIt is up."]);
    expect(splitReply("  \n ")).toEqual([]);
  });

  it("cuts between lines, loses no word and fences code again in the next part", () => {
    const code = Array.from({ length: 30 }, (_, line) => `line ${line}`);
    const reply = ["Before.", "```ts", ...code, "```", "After."].join("\n");
    const parts = splitReply(reply, 100);
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(100);
      expect((part.match(/```/g) ?? []).length % 2).toBe(0);
    }
    const words = parts.join("\n").split("\n");
    expect(words.filter((line) => line.startsWith("line "))).toEqual(code);
    expect(words.at(0)).toBe("Before.");
    expect(words.at(-1)).toBe("After.");
  });

  it("cuts a line that is longer than a message", () => {
    const parts = splitReply("x".repeat(250), 100);
    expect(parts.join("")).toBe("x".repeat(250));
    expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(100);
  });
});
