import { RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import { attachThreadReports } from "./threadReports";

const notice = (runId: string, threadId: string, outcome = "completed", id = runId) =>
  ({
    kind: "work",
    id: `notice:${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    isExpandedToolGroup: false,
    groupedEntries: [
      {
        projectedItem: {
          item: {
            type: "notification",
            runId,
            outcome,
            source: { kind: "system", launchedThreadId: threadId },
          },
        },
      },
    ],
  }) as unknown as MessagesTimelineRow;
const reply = (runId: string, over: object = {}) =>
  ({
    kind: "message",
    id: `reply:${runId}`,
    message: { role: "assistant", runId, text: "Done." },
    showAssistantMeta: true,
    ...over,
  }) as unknown as MessagesTimelineRow;
/** Every run but the one named has ended. */
const summary = (rows: MessagesTimelineRow[], running?: string) =>
  attachThreadReports(
    rows,
    ["1", "2", "3", "4"].map((id) => ({
      id: RunId.make(id),
      status: id === running ? "running" : "completed",
    })),
  ).map((row) => {
    const report = "report" in row ? row.report : undefined;
    return report ? [row.id, report.threadId, report.outcome, report.latest] : row.id;
  });

describe("attachThreadReports", () => {
  it("joins a thread's ending with the reply to it, and marks the latest report on a thread", () => {
    expect(
      summary([
        reply("0"),
        notice("1", "search", "failed"),
        reply("1:draft", {
          message: { role: "assistant", runId: "1", text: "Looking." },
          showAssistantMeta: false,
        }),
        reply("1"),
        notice("2", "links"),
        reply("2"),
        notice("3", "search"),
        reply("3"),
      ]),
    ).toEqual([
      "reply:0",
      "reply:1:draft",
      ["reply:1", "search", "failed", false],
      ["reply:2", "links", "completed", true],
      ["reply:3", "search", "completed", true],
    ]);
  });

  it("does the same for a thread on another machine, which the notice names with its machine", () => {
    const row = notice("1", "search");
    if (row.kind !== "work") throw new Error("A notice is a work row.");
    Object.assign(row.groupedEntries[0]!.projectedItem!.item, {
      source: { kind: "system" },
      threads: [{ threadId: "search", environmentId: "laptop" }],
    });
    expect(summary([row, reply("1")])).toEqual([["reply:1", "search", "completed", true]]);
  });

  it("shows the ending on its own until the reply is finished", () => {
    expect(summary([notice("1", "search"), reply("1", { showAssistantMeta: false })], "1")).toEqual(
      [["notice:1", "search", "completed", true], "reply:1"],
    );
  });

  it("keeps a reply about several endings out of any one thread's card", () => {
    expect(
      summary([notice("1", "search"), notice("1", "links", "completed", "1b"), reply("1")]),
    ).toEqual([
      ["notice:1", "search", "completed", true],
      ["notice:1b", "links", "completed", true],
      "reply:1",
    ]);
  });

  it("leaves an answer to the user outside the card of a thread that ended meanwhile", () => {
    const asked = reply("1", { id: "asked:1", message: { role: "user", runId: "1", text: "Go" } });
    expect(summary([asked, notice("1", "search"), reply("1")])).toEqual([
      "asked:1",
      ["notice:1", "search", "completed", true],
      "reply:1",
    ]);
  });

  it("draws no card and no placeholder for news the conversation said nothing about", () => {
    const silent = (runId: string, text: string) =>
      reply(runId, { message: { role: "assistant", runId, text } });
    expect(
      summary([
        notice("1", "search"),
        silent("1", "No response requested."),
        notice("2", "links"),
        silent("2", ""),
        notice("3", "login", "updated"),
        silent("3", "No response requested."),
        silent("0", ""),
        notice("4", "search"),
      ]),
    ).toEqual(["notice:1", "notice:2", "notice:3", "reply:0", "notice:4"]);
  });

  it("leaves a notice that is not an ending as it was", () => {
    const rows = [notice("1", "search", "updated"), reply("1")];
    expect(attachThreadReports(rows, [])).toBe(rows);
  });
});
