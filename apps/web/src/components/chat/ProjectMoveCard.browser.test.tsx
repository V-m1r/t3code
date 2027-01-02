import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectDestination,
  ProjectMovePlan,
  ProjectMovePlanThread,
} from "@t3tools/contracts/projectMove";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ProjectMoveForm } from "./ProjectMoveCard";

type FormProps = ComponentProps<typeof ProjectMoveForm>;
type Target = FormProps["target"];

const mac = EnvironmentId.make("mac");
const vm = EnvironmentId.make("vm");

const claude = ProviderInstanceId.make("claudeAgent");
const thread = (
  id: string,
  title: string,
  extra: Partial<ProjectMovePlanThread> = {},
): ProjectMovePlanThread => ({
  threadId: ThreadId.make(id),
  title,
  working: false,
  providerInstanceId: claude,
  providerName: "Claude",
  repositories: [],
  changedFiles: 0,
  stays: null,
  ...extra,
});
const GB = 1024 ** 3;
const plan: ProjectMovePlan = {
  projectId: ProjectId.make("shop"),
  title: "Shop",
  machines: [],
  threads: [
    thread("home", "Shop", { main: true }),
    thread("slow", "Slow worker", { repositories: ["api"], changedFiles: 9 }),
    thread("retry", "Retry webhooks", { repositories: ["api"] }),
    thread("dark-mode", "Dark mode", { stays: "It uses the iOS simulator.", usesDevice: true }),
  ],
  repositories: [
    {
      key: "api",
      name: "api",
      cloneUrl: "https://github.com/acme/api",
      hasEnvFile: true,
      cloneBytes: GB,
      checkoutBytes: GB,
    },
    {
      key: "app",
      name: "app",
      cloneUrl: "https://github.com/acme/app",
      hasEnvFile: false,
      cloneBytes: GB,
      checkoutBytes: GB,
    },
  ],
  files: { count: 12, bytes: 3 * 1024 * 1024, skipped: 0, tooLarge: false },
  scheduledTasks: 0,
  ask: { repositories: [], providerInstanceIds: [] },
  destination: null,
  destinationProblem: null,
};
const destination: ProjectDestination = {
  projectId: null,
  homeThreadId: null,
  os: "linux",
  repositories: [
    { key: "api", name: "api", state: "clone", hasEnvFile: false },
    { key: "app", name: "app", state: "ready", hasEnvFile: false },
  ],
  providerProblems: [],
  freeBytes: 21 * GB,
  linkBack: "full-access",
  moving: false,
};
const cloud = {
  environmentId: vm,
  label: "Cloud",
  away: false,
  lastSeenAt: null,
  needsLink: false,
};
const target = (extra: Partial<Target> = {}): Target => ({
  here: "MacBook",
  machines: [cloud],
  chosen: cloud,
  pick: vi.fn(),
  plan,
  planError: null,
  destination,
  unanswered: null,
  asking: false,
  needsLink: false,
  linkedBefore: true,
  linkProblem: null,
  link: vi.fn(async () => null),
  ...extra,
});
const form = (extra: Partial<Omit<FormProps, "threadIds">> = {}, threadIds?: string[]) => (
  <ProjectMoveForm
    hereId={mac}
    target={target()}
    threadIds={threadIds?.map((id) => ThreadId.make(id))}
    activeIds={new Set()}
    canMove
    onMove={async () => null}
    onDecline={async () => null}
    {...extra}
  />
);
const working = (...ids: string[]) => new Set(ids.map((id) => ThreadId.make(id)));
const moved = () => vi.fn<FormProps["onMove"]>(async () => null);

it("says what moves, what stays and what will be missing, and moves with one button", async () => {
  const onMove = moved();
  await using screen = await render(form({ activeIds: working("slow"), onMove }));
  await expect.element(screen.getByText("The main thread and 2 threads move")).toBeVisible();
  await expect
    .element(screen.getByText("1 is working. It stops now and carries on there."))
    .toBeVisible();
  await expect.element(screen.getByText("Dark mode stays here")).toBeVisible();
  await expect.element(screen.getByText("It uses the iOS simulator.")).toBeVisible();
  await expect.element(screen.getByText("api is cloned there first")).toBeVisible();
  await expect
    .element(
      screen.getByText(
        /The other repository is there already\. This needs about .*, and 21\.0 GB is free/,
      ),
    )
    .toBeVisible();
  await expect.element(screen.getByText("12 files in the project's folder, 3.0 MB")).toBeVisible();
  await expect.element(screen.getByText(".env files are not copied")).toBeVisible();
  // Nothing to say about links or schedules.
  expect(screen.getByText(/Links the two machines/).elements()).toHaveLength(0);
  expect(screen.getByText(/scheduled task/).elements()).toHaveLength(0);

  await screen.getByRole("button", { name: "Move", exact: true }).click();
  expect(onMove).toHaveBeenCalledExactlyOnceWith({ environmentId: vm, whenBusy: "stop" });
});

it("leaves the project's own files here and lets threads finish when the user says so", async () => {
  const onMove = moved();
  await using screen = await render(form({ activeIds: working("slow", "retry"), onMove }));
  await screen.getByRole("combobox", { name: "Files in the project's folder" }).click();
  await screen.getByRole("option", { name: "Leave them here" }).click();
  await screen.getByRole("combobox", { name: "Threads that are working" }).click();
  await screen.getByRole("option", { name: "Let them finish" }).click();
  await expect
    .element(screen.getByText("2 are working. Each moves when its turn ends."))
    .toBeVisible();
  await screen.getByRole("button", { name: "Move", exact: true }).click();
  expect(onMove).toHaveBeenCalledExactlyOnceWith({
    environmentId: vm,
    whenBusy: "wait",
    leaveFiles: true,
  });
});

it("links the machines first when they are not, and does not move when that fails", async () => {
  const onMove = moved();
  const link = vi.fn(async (): Promise<string | null> => "Cloud could not be linked: Unreachable");
  await using screen = await render(
    form({ target: target({ needsLink: true, linkedBefore: false, link }), onMove }),
  );
  await expect.element(screen.getByText("Links the two machines, this first time")).toBeVisible();
  const button = screen.getByRole("button", { name: "Link and move" });
  await button.click();
  await expect.element(screen.getByText("Cloud could not be linked: Unreachable")).toBeVisible();
  expect(onMove).not.toHaveBeenCalled();
  link.mockResolvedValue(null);
  await button.click();
  await expect.poll(() => onMove.mock.calls.length).toBe(1);
});

it("keeps the button off while the machine sleeps, and works again once it answers", async () => {
  const asleep = { ...cloud, away: true };
  await using screen = await render(
    form({
      activeIds: working("slow"),
      target: target({
        machines: [asleep],
        chosen: asleep,
        destination: null,
        unanswered: "Cloud is not answering right now.",
      }),
    }),
  );
  await expect.element(screen.getByText("Cloud: not answering")).toBeVisible();
  await expect.element(screen.getByText("The main thread and 2 threads would move")).toBeVisible();
  await expect
    .element(screen.getByText("1 is working. It goes on until you press Move."))
    .toBeVisible();
  await expect.element(screen.getByText(/Once it is awake and online, this button/)).toBeVisible();
  const button = screen.getByRole("button", { name: "Move", exact: true });
  await expect.element(button).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Not now" })).toBeEnabled();

  await screen.rerender(form());
  await expect.element(button).toBeEnabled();
});

it.each([
  ["no space", { freeBytes: 6 * GB }, /Cloud has 6\.0 GB free.*Free up .* there/],
  [
    "no sign-in",
    { providerProblems: [{ instanceId: claude, problem: "signed-out" as const }] },
    /^Claude is not signed in on Cloud\.$/,
  ],
  [
    "a second main thread",
    { homeThreadId: ThreadId.make("other") },
    /already has a main thread on Cloud/,
  ],
] as const)("refuses with %s in the way and says so", async (_name, extra, text) => {
  await using screen = await render(
    form({ target: target({ destination: { ...destination, ...extra } }) }),
  );
  await expect.element(screen.getByRole("alert").getByText(text)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Move", exact: true })).toBeDisabled();
});

it("suggests only the thread that was asked for, with the whole project one click away", async () => {
  const onMove = moved();
  await using screen = await render(form({ onMove }, ["slow"]));
  await expect.element(screen.getByRole("radio", { name: /Only Slow worker/ })).toBeChecked();
  await expect.element(screen.getByText("Its branch and 9 changed files come along")).toBeVisible();
  // The files belong to the project, not to this thread.
  expect(screen.getByText(/files in the project's folder/).elements()).toHaveLength(0);
  const move = screen.getByRole("button", { name: "Move", exact: true });
  await move.click();
  await screen.getByText("The whole project").click();
  await expect.element(screen.getByText("The main thread and 2 threads move")).toBeVisible();
  await move.click();
  await expect
    .poll(() => onMove.mock.calls.map(([choice]) => choice.threadIds))
    .toEqual([["slow"], undefined]);
});

it("shows why the server refused, and declines", async () => {
  const onDecline = vi.fn(async () => null);
  await using screen = await render(
    form({ onMove: async () => "Shop is still moving.", onDecline }),
  );
  await screen.getByRole("button", { name: "Move", exact: true }).click();
  await expect.element(screen.getByText("Shop is still moving.")).toBeVisible();
  await screen.getByRole("button", { name: "Not now" }).click();
  expect(onDecline).toHaveBeenCalledOnce();
});
