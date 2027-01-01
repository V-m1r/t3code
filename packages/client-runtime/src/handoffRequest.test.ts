import type { ProjectMoveRecord } from "@t3tools/contracts/projectMove";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { handoffRequestDisplay, handoffRequestWording } from "./handoffRequest.ts";

const record = (extra: Partial<ProjectMoveRecord>): ProjectMoveRecord => ({
  moveId: "move",
  threadId: ThreadId.make("home"),
  from: { environmentId: EnvironmentId.make("mac"), label: "MacBook" },
  to: { environmentId: EnvironmentId.make("vm"), label: "Cloud" },
  state: "moving",
  threads: [
    { threadId: ThreadId.make("home"), title: "Shop", main: true, state: "moved" },
    { threadId: ThreadId.make("slow"), title: "Slow", state: "moving" },
    { threadId: ThreadId.make("dark-mode"), title: "Dark mode", state: "stays" },
  ],
  notes: [],
  ...extra,
});

it("asks for one thread, some of a project's threads, or the whole project", () => {
  expect(handoffRequestWording({}).question).toBe("Move this thread to another machine?");
  expect(handoffRequestWording({ move: {} }).detail).toMatch(/main thread and its open threads/);
  expect(handoffRequestWording({ move: { threadIds: [ThreadId.make("slow")] } }).detail).toMatch(
    /^1 thread moves .* main thread stays here\.$/,
  );
});

it("says in one line how an accepted project move goes", () => {
  const line = (extra: Partial<ProjectMoveRecord>) =>
    handoffRequestDisplay(
      { handoffStatus: "accepted", acceptedLabel: "Cloud", move: { progress: record(extra) } },
      "local",
    );
  expect(line({})).toMatchObject({ accepted: true, label: "1 of 2 on Cloud" });
  expect(line({ state: "preparing", detail: "Cloning api, 64%" }).kind).toBe("answered");
  expect(line({ state: "preparing", detail: "Cloning api, 64%" })).toMatchObject({
    label: "Cloning api, 64%",
  });
  expect(line({ state: "finished" })).toMatchObject({ accepted: true, label: "Moved to Cloud" });
  expect(line({ state: "failed", detail: "Cloud has no space." })).toMatchObject({
    accepted: false,
    label: "Could not move to Cloud: Cloud has no space.",
  });
});
