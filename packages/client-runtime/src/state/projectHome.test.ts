import { expect, it } from "vite-plus/test";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import {
  countProjectReviews,
  hiddenPullRequestSummary,
  isProjectThread,
  orderProjectThreads,
  projectHomeThreads,
  projectPullRequests,
  projectThreadRepository,
  resolveProjectHomes,
  resolveProjectThreadStage,
  splitProjectThreads,
} from "./projectHome.ts";

const thread = (id: string, over: object = {}) =>
  ({
    environmentId: "env",
    id,
    projectId: "acme",
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    interactionMode: "default",
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingBackgroundTasks: [],
    pullRequests: [],
    runtime: null,
    latestRun: { status: "completed", completedAt: "2026-01-01T00:01:00.000Z" },
    ...over,
  }) as unknown as EnvironmentThreadShell;
const project = (over: object = {}) =>
  ({
    environmentId: "env",
    id: "acme",
    homeThreadId: "home",
    ...over,
  }) as unknown as EnvironmentProject;

const parked = { snoozed: [], settled: [] };
const homesOf = (projects: EnvironmentProject[], threads: EnvironmentThreadShell[]) => ({
  projects,
  homes: projectHomeThreads(projects, threads),
});

it("keeps a project's snoozed and settled threads with it, never its home", () => {
  const home = thread("home");
  const later = thread("later");
  const finished = thread("finished");
  const loose = thread("loose", { projectId: "other" });
  const [resolved] = resolveProjectHomes({
    ...homesOf([project()], [home, later, finished, loose]),
    open: [],
    snoozed: [later, loose],
    settled: [home, finished, loose],
  });
  expect(resolved).toMatchObject({ threads: [], snoozed: [later], settled: [finished] });
});

it("keeps a failed thread with the user after they have looked at it", () => {
  const failed = { latestRun: { status: "failed", completedAt: "2026-01-01T00:01:00.000Z" } };
  expect(
    resolveProjectThreadStage(
      thread("a", { ...failed, lastVisitedAt: "2026-01-02T00:00:00.000Z" }),
    ),
  ).toBe("failed");
});

it("tells a finished thread with an open pull request from a done one", () => {
  const link = (state: string) => ({ source: "created", snapshot: { state } });
  expect(resolveProjectThreadStage(thread("a", { pullRequests: [link("open")] }))).toBe("review");
  expect(resolveProjectThreadStage(thread("a", { pullRequests: [link("merged")] }))).toBe("done");
});

it("lists a project's threads newest first, without its home or another machine's", () => {
  const home = thread("home");
  const older = thread("older");
  const newer = thread("newer", { createdAt: "2026-01-03T00:00:00.000Z" });
  const elsewhere = thread("elsewhere", { environmentId: "laptop" });
  const threads = [home, older, newer, elsewhere];
  const [resolved] = resolveProjectHomes({
    ...parked,
    ...homesOf([project()], threads),
    open: threads,
  });
  expect(resolved?.home).toBe(home);
  expect(resolved?.threads).toEqual([newer, older]);
});

it("orders threads started at the same moment alike, whatever order they come in", () => {
  const first = thread("a");
  const second = thread("b");
  expect(orderProjectThreads([second, first])).toEqual([first, second]);
  expect(orderProjectThreads([first, second])).toEqual([first, second]);
});

it("puts a thread that needs the user above newer ones", () => {
  const failed = thread("failed", {
    latestRun: { status: "failed", completedAt: "2026-01-01T00:01:00.000Z" },
  });
  const newer = thread("newer", { createdAt: "2026-01-03T00:00:00.000Z" });
  expect(orderProjectThreads([newer, failed]).map(({ id }) => id)).toEqual(["failed", "newer"]);
});

it("lists what waits, failed or works, and only the newest of what is up for review", () => {
  const link = { source: "created", snapshot: { state: "open" } };
  const reviews = [1, 2, 3, 4, 5].map((day) =>
    thread(`review-${day}`, {
      pullRequests: [link],
      createdAt: `2026-01-0${day}T00:00:00.000Z`,
    }),
  );
  const asks = [1, 2, 3, 4].map((id) => thread(`asks-${id}`, { hasPendingUserInput: true }));
  const failed = thread("failed", { latestRun: { status: "failed", completedAt: null } });
  const split = splitProjectThreads(
    orderProjectThreads([thread("done"), thread("moved"), ...reviews, failed, ...asks]),
    ({ id }) => id === "moved",
  );
  expect(split.listed.map(({ id }) => id)).toEqual([
    ...asks.map(({ id }) => id),
    "failed",
    "review-5",
    "review-4",
    "review-3",
    "moved",
  ]);
  expect(split.rest.map(({ id }) => id)).toEqual(["review-2", "review-1", "done"]);
  expect(countProjectReviews(split.rest)).toBe(2);
});

it("lets a project go when its home thread is archived", () => {
  const threads = [thread("home", { archivedAt: "2026-01-02T00:00:00.000Z" }), thread("a")];
  expect(
    resolveProjectHomes({ ...parked, ...homesOf([project()], threads), open: threads }),
  ).toEqual([]);
});

it("lists a project that joins repositories when its server keeps no home for it", () => {
  const folder = { path: "/code/api", name: "api" };
  const joined = project({ homeThreadId: undefined, trackedFolders: [folder] });
  const only = thread("only");
  expect(
    resolveProjectHomes({ ...parked, ...homesOf([joined], [only]), open: [only] }),
  ).toMatchObject([{ key: "env:acme", home: null, threads: [only] }]);
  // Repositories found inside its own folder join nothing.
  const single = project({
    homeThreadId: undefined,
    trackedFolders: [{ ...folder, discovered: true }],
  });
  expect(projectHomeThreads([single], [only]).size).toBe(0);
  // Nor does a repository that tracks more folders beside its own.
  const repository = { canonicalKey: "github.com/acme/web" };
  const tracking = project({
    homeThreadId: undefined,
    trackedFolders: [folder],
    repositoryIdentity: repository,
  });
  expect(projectHomeThreads([tracking], [only]).size).toBe(0);
});

it("leaves a thread to the plain list unless its project is listed", () => {
  const home = thread("home");
  const homes = projectHomeThreads([project()], [thread("other"), home]);
  expect(isProjectThread(homes, thread("other"))).toBe(true);
  expect(isProjectThread(homes, thread("loose", { projectId: "loose" }))).toBe(false);
  // The same project on another machine is run from its own home.
  expect(isProjectThread(homes, thread("home", { environmentId: "remote" }))).toBe(false);
  const archived = thread("home", { archivedAt: "2026-01-02T00:00:00.000Z" });
  expect(isProjectThread(projectHomeThreads([project()], [archived]), thread("other"))).toBe(false);
});

it("lists each of a project's pull requests once, the open ones first", () => {
  const link = (number: number, state: string | null, updatedAt: string, over: object = {}) => ({
    host: "github.com",
    repository: "acme/api",
    number,
    url: `https://github.com/acme/api/pull/${number}`,
    source: "agent",
    linkedAt: "2026-01-01T00:00:00.000Z",
    snapshot: state === null ? null : { state, updatedAt },
    ...over,
  });
  const listed = projectPullRequests([
    thread("a", {
      pullRequests: [
        link(1, "merged", "2026-01-05T00:00:00.000Z"),
        link(2, "open", "2026-01-02T00:00:00.000Z"),
        // Unlinked by the user.
        link(3, "open", "2026-01-09T00:00:00.000Z", { source: "stack-dismissed" }),
      ],
    }),
    // Shares one that it has not read, and has the newest.
    thread("b", {
      pullRequests: [link(2, null, ""), link(4, "open", "2026-01-04T00:00:00.000Z")],
    }),
    thread("c", { pullRequests: [link(5, "closed", "2026-01-06T00:00:00.000Z")] }),
  ]);
  expect(listed.map(({ link: { number }, isOpen }) => [number, isOpen])).toEqual([
    [4, true],
    [2, true],
    [5, false],
    [1, false],
  ]);
  expect(listed[1]?.link.snapshot).not.toBeNull();
});

it("says what the pull requests behind one line still need", () => {
  const pullRequest = (state: string, over: object = {}) =>
    ({ isOpen: state === "open", link: { snapshot: { state, ...over } } }) as never;
  expect(
    hiddenPullRequestSummary([
      pullRequest("open", { checksState: "failing", mergeability: "conflicting" }),
      pullRequest("open", { checksState: "passing" }),
      // A merged one is past both.
      pullRequest("merged", { checksState: "failing" }),
    ]),
  ).toEqual({ open: 2, failing: 1, conflicts: 1 });
});

it("names the repository a project's thread works in", () => {
  const acme = project({
    trackedFolders: [
      { path: "/code/web", name: "web" },
      { path: "C:\\code\\api", name: "api" },
    ],
  });
  const at = (worktreePath: string | null, repositories: string[] = []) =>
    projectThreadRepository(
      acme,
      thread("a", {
        worktreePath,
        pullRequests: repositories.map((repository, index) => ({
          host: "github.com",
          repository,
          number: index + 1,
          source: "agent",
          snapshot: null,
        })),
      }),
    );
  expect(at("/code/web")).toBe("web");
  expect(at("/home/me/worktrees/api/fix-links")).toBe("api");
  // Its folder spans them all, so only a pull request can tell.
  expect(at("/home/me/worktrees/acme/fix-links", ["acme/docs"])).toBe("docs");
  expect(at(null, ["acme/docs", "acme/web"])).toBeNull();
});

const onVm = { environmentId: "vm", projectId: "acme-vm" };
const copyOnVm = { ...onVm, label: "Linux box", homeThreadId: null };
const copyOnMac = { environmentId: "env", projectId: "acme", label: "MacBook", homeThreadId: null };
/** The same project on both machines, with its main thread on the one that has `home`. */
const both = (home: "env" | "vm") => [
  project({
    title: "On the Mac",
    homeThreadId: home === "env" ? "home" : null,
    copies: [{ ...copyOnVm, homeThreadId: home === "vm" ? "home-vm" : null }],
  }),
  project({
    title: "On the VM",
    environmentId: "vm",
    id: "acme-vm",
    homeThreadId: home === "vm" ? "home-vm" : null,
    copies: [{ ...copyOnMac, homeThreadId: home === "env" ? "home" : null }],
  }),
];

it("lists one project on two machines once, with the threads of both", () => {
  const threads = [
    thread("home"),
    thread("home-vm", onVm),
    thread("here"),
    thread("there", { ...onVm, createdAt: "2026-01-02T00:00:00.000Z" }),
  ];
  for (const [machine, title, home] of [
    ["env", "On the Mac", "home"],
    ["vm", "On the VM", "home-vm"],
  ] as const) {
    const groups = homesOf(both(machine), threads);
    const resolved = resolveProjectHomes({ ...parked, ...groups, open: threads });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ project: { title }, home: { id: home }, elsewhere: null });
    expect(resolved[0]!.threads.map(({ id }) => id)).toContain("there");
    expect(resolved[0]!.threads.map(({ id }) => id)).toContain("here");
    expect(threads.every((entry) => isProjectThread(groups.homes, entry))).toBe(true);
  }
});

it("leaves out what a move left behind, also after it came back", () => {
  const left = { handoff: { state: "departed", environmentId: "vm", threadId: "there" } };
  const threads = [
    thread("old-home", left),
    thread("home"),
    thread("moved", left),
    thread("there", onVm),
  ];
  const [resolved] = resolveProjectHomes({
    ...homesOf(both("env"), threads),
    open: threads,
    snoozed: [],
    settled: [thread("settled-copy", left)],
  });
  expect(resolved?.threads.map(({ id }) => id)).toEqual(["there"]);
  expect(resolved?.settled).toEqual([]);
});

it("shows one main thread while it moves and both machines still name one", () => {
  const [, vm] = both("vm");
  const moving = project({ homeThreadId: "home", copies: [copyOnVm] });
  for (const state of ["departing", "departed"]) {
    const threads = [
      thread("home", { handoff: { state, environmentId: "vm" } }),
      thread("home-vm", onVm),
    ];
    for (const projects of [
      [moving, vm!],
      [vm!, moving],
    ]) {
      const resolved = resolveProjectHomes({
        ...parked,
        ...homesOf(projects, threads),
        open: threads,
      });
      expect(resolved.map(({ home }) => home?.id)).toEqual(["home-vm"]);
    }
  }
});

it("follows a main thread that left a machine which went offline before it said so", () => {
  const [, vm] = both("vm");
  const stale = project({ homeThreadId: "home", copies: [copyOnVm] });
  const threads = [
    thread("home"),
    thread("home-vm", { ...onVm, movedFrom: { environmentId: "env", threadId: "home" } }),
  ];
  const resolved = resolveProjectHomes({
    ...parked,
    ...homesOf([stale, vm!], threads),
    open: threads,
  });
  expect(resolved.map(({ home }) => home?.id)).toEqual(["home-vm"]);
});

it("says where the main thread is when this app does not know that machine", () => {
  const [mac] = both("vm");
  const here = thread("here");
  const [resolved, ...rest] = resolveProjectHomes({
    ...parked,
    ...homesOf([mac!], [here]),
    open: [here],
  });
  expect(rest).toEqual([]);
  expect(resolved).toMatchObject({
    project: { title: "On the Mac" },
    home: null,
    elsewhere: { label: "Linux box", homeThreadId: "home-vm" },
    threads: [{ id: "here" }],
  });
});
