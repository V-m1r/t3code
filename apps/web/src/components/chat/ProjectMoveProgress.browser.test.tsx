import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectMoveRecord } from "@t3tools/contracts/projectMove";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ProjectMoveSteps } from "./ProjectMoveProgress";

const mac = EnvironmentId.make("mac");
const vm = EnvironmentId.make("vm");
const record: ProjectMoveRecord = {
  moveId: "move",
  threadId: ThreadId.make("home"),
  from: { environmentId: mac, label: "MacBook" },
  to: { environmentId: vm, label: "Cloud" },
  state: "moving",
  threads: [
    {
      threadId: ThreadId.make("home"),
      title: "Shop",
      main: true,
      state: "moved",
      movedThreadId: ThreadId.make("home-there"),
    },
    {
      threadId: ThreadId.make("retry"),
      title: "Retry webhooks",
      state: "moved",
      movedThreadId: ThreadId.make("retry-there"),
    },
    { threadId: ThreadId.make("slow"), title: "Slow worker", state: "moving", changedFiles: 14 },
    {
      threadId: ThreadId.make("dark-mode"),
      title: "Dark mode",
      state: "stays",
      reason: "It uses the iOS simulator.",
    },
  ],
  notes: ["The branch fix/retry also changed on Cloud. It arrives as fix/retry-macbook."],
};
type Steps = ComponentProps<typeof ProjectMoveSteps>;
const steps = (extra: Partial<ProjectMoveRecord> = {}, props: Partial<Steps> = {}) => (
  <ProjectMoveSteps
    record={{ ...record, ...extra }}
    onOpenThread={() => undefined}
    onChange={async () => null}
    {...props}
  />
);

it("lists every thread with where it is while the project moves", async () => {
  const onOpenThread = vi.fn();
  const onChange = vi.fn(async () => null);
  await using screen = await render(steps({}, { onOpenThread, onChange }));
  await expect.element(screen.getByText("2 of 3 moved")).toBeVisible();
  expect(
    screen
      .getByRole("listitem")
      .all()
      .map((row) => row.element().textContent),
  ).toEqual([
    "Main threadOn Cloud",
    "Retry webhooksOn Cloud",
    "Slow workerSending 14 changed files",
    "Dark modeIt uses the iOS simulator.Stays on MacBook",
  ]);
  await expect.element(screen.getByText(/arrives as fix\/retry-macbook/)).toBeVisible();
  await expect
    .element(screen.getByText(/Keep MacBook open until everything has moved/))
    .toBeVisible();
  await screen.getByRole("button", { name: "Retry webhooks" }).click();
  expect(onOpenThread).toHaveBeenCalledExactlyOnceWith("retry-there", vm);
  await screen.getByRole("button", { name: "Leave the rest here" }).click();
  expect(onChange).toHaveBeenCalledExactlyOnceWith("cancel");
});

it("is one line once it is done, which opens the list", async () => {
  await using screen = await render(steps({ state: "finished" }));
  const line = screen.getByRole("button", {
    name: /Moved the main thread and 1 thread to Cloud · 1 stays on MacBook/,
  });
  await expect.element(line).toBeVisible();
  expect(screen.getByRole("listitem").elements()).toHaveLength(0);
  await line.click();
  await expect.poll(() => screen.getByRole("listitem").elements().length).toBe(4);
  expect(screen.getByRole("button", { name: "Leave the rest here" }).elements()).toHaveLength(0);
});

it("says why nothing moved and tries again", async () => {
  const onChange = vi.fn(async () => "Cloud is not answering right now.");
  await using screen = await render(
    steps({ state: "failed", detail: "Cloud could not clone api: access denied." }, { onChange }),
  );
  await expect.element(screen.getByText("Could not move to Cloud")).toBeVisible();
  await expect.element(screen.getByText("Cloud could not clone api: access denied.")).toBeVisible();
  await expect
    .element(screen.getByText("Nothing left MacBook, and everything goes on there."))
    .toBeVisible();
  await screen.getByRole("button", { name: "Try again" }).click();
  expect(onChange).toHaveBeenCalledExactlyOnceWith("retry");
  await expect.element(screen.getByText("Cloud is not answering right now.")).toBeVisible();
});

it("offers no button while the machine that runs the move is out of reach", async () => {
  await using screen = await render(steps({}, { onChange: undefined }));
  await expect.element(screen.getByText("2 of 3 moved")).toBeVisible();
  expect(screen.getByRole("button", { name: "Leave the rest here" }).elements()).toHaveLength(0);
});
