import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { ThreadDetailsProjectPullRequests } from "./ThreadDetailsProjectPullRequests";

const link = (
  repository: string,
  number: number,
  snapshot: Partial<NonNullable<ThreadPullRequestLink["snapshot"]>> | null,
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: `acme/${repository}`,
  number,
  url: `https://github.com/acme/${repository}/pull/${number}`,
  source: "agent",
  linkedAt: "2026-01-01T00:00:00.000Z",
  stack: null,
  snapshot:
    snapshot === null
      ? null
      : {
          state: "open",
          title: `Change ${number}`,
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: `2026-01-0${number}T00:00:00.000Z`,
          syncedAt: "2026-01-09T00:00:00.000Z",
          ...snapshot,
        },
});
const thread = (id: string, pullRequests: ThreadPullRequestLink[]) =>
  makeThreadFixture({ id: ThreadId.make(id), title: `Thread ${id}`, pullRequests });
const panelRef = {
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make("home"),
};

it("shows where a project's pull requests stand", async () => {
  await using screen = await render(
    <ThreadDetailsProjectPullRequests
      panelRef={panelRef}
      threads={[
        thread("a", [
          link("api", 1, { state: "merged" }),
          link("app", 2, { checksState: "failing", reviewDecision: "approved" }),
        ]),
        thread("b", [link("site", 3, null)]),
      ]}
    />,
  );
  await expect.element(screen.getByText("2 open")).toBeVisible();
  const rows = screen.getByRole("button").all();
  expect(rows.map((row) => row.element().textContent)).toEqual([
    expect.stringContaining("app #2"),
    // Named after its thread until its own title has been read.
    expect.stringMatching(/Thread b.*site #3/),
    expect.stringContaining("api #1"),
  ]);
  await expect
    .element(rows[0]!.getByRole("img", { name: "Some checks were not successful" }))
    .toBeInTheDocument();
  await expect.element(rows[0]!.getByText("Approved")).toBeInTheDocument();
  await expect.element(rows[2]!.getByRole("img", { name: "Merged" })).toBeInTheDocument();
});

it("lists three pull requests and says what the line for the rest holds back", async () => {
  await using screen = await render(
    <ThreadDetailsProjectPullRequests
      panelRef={panelRef}
      threads={[
        thread(
          "a",
          Array.from({ length: 9 }, (_, index) =>
            link("api", index + 1, {
              state: index < 6 ? "open" : "merged",
              // Newest first, so 6, 5 and 4 are listed.
              ...(index === 0 ? { checksState: "failing" } : {}),
              ...(index === 1 ? { mergeability: "conflicting" } : {}),
            }),
          ),
        ),
      ]}
    />,
  );
  const references = () =>
    screen
      .getByText(/^api #/)
      .all()
      .map((row) => row.element().textContent);
  await expect.poll(references).toEqual(["api #6", "api #5", "api #4"]);
  const rest = screen.getByRole("button", { name: /^6 more, 3 open/ });
  expect(rest.element().textContent).toMatch(/1 failing.*1 conflict/);
  const top = () => rest.element().getBoundingClientRect().top;
  const before = top();
  await rest.click();
  await expect.poll(() => references().length).toBe(9);
  // It stays where it was clicked, so a second click folds the list again.
  const less = screen.getByRole("button", { name: "Show less" });
  expect(less.element().getBoundingClientRect().top).toBe(before);
  await less.click();
  await expect.poll(() => references().length).toBe(3);
});

it("says so once every pull request is merged", async () => {
  const merged = link("api", 1, { state: "merged" });
  const tree = (...links: ThreadPullRequestLink[]) => (
    <ThreadDetailsProjectPullRequests panelRef={panelRef} threads={[thread("a", links)]} />
  );
  await using screen = await render(tree(merged));
  await expect.element(screen.getByText("All merged")).toBeVisible();
  // One that was closed without merging did not land.
  await screen.rerender(tree(merged, link("api", 2, { state: "closed" })));
  await expect.element(screen.getByText("None open")).toBeVisible();
});

it("shows nothing for a project without pull requests", async () => {
  await using screen = await render(
    <ThreadDetailsProjectPullRequests panelRef={panelRef} threads={[thread("a", [])]} />,
  );
  expect(screen.container.textContent).toBe("");
});
