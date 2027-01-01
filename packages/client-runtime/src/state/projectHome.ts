import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCopy } from "@t3tools/contracts/project";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { addedProjectFolders, joinsRepositories } from "@t3tools/shared/projectHome";
import {
  threadPullRequestUpdatedAtMs,
  visibleThreadPullRequests,
} from "@t3tools/shared/threadPullRequests";

import { threadPullRequestKeyOf } from "../threadPullRequests.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { hasUnseenPermissionDenial } from "./threadSettled.ts";
import { resolveThreadListStatus, type ThreadListStatus } from "./threadStatus.ts";

/** Where a project's thread stands, most urgent first. */
export const PROJECT_THREAD_STAGES = ["needs-you", "failed", "working", "review", "done"] as const;
export type ProjectThreadStage = (typeof PROJECT_THREAD_STAGES)[number];

/** The statuses that wait for the user to do something. */
const WAITING_STATUSES: ReadonlySet<ThreadListStatus> = new Set([
  "approval",
  "input",
  "action",
  "request",
  "limited",
]);

/** The pull request a thread has up for review. */
export const openThreadPullRequest = (
  thread: Pick<EnvironmentThreadShell, "pullRequests">,
): ThreadPullRequestLink | undefined =>
  visibleThreadPullRequests(thread.pullRequests).find((link) => link.snapshot?.state === "open");

export function resolveProjectThreadStage(thread: EnvironmentThreadShell): ProjectThreadStage {
  if (threadIsMoving(thread)) return "working";
  const status = resolveThreadListStatus(thread);
  if (WAITING_STATUSES.has(status)) return "needs-you";
  switch (status) {
    case "failed":
      return "failed";
    case "preparing":
    case "working":
    case "waiting":
      return "working";
  }
  // Unlike a thread row, a failure or a plan stays with the user after they looked at it.
  if (thread.latestRun?.status === "failed") return "failed";
  if (
    hasUnseenPermissionDenial(thread) ||
    (thread.interactionMode === "plan" && thread.hasActionableProposedPlan)
  ) {
    return "needs-you";
  }
  return openThreadPullRequest(thread) === undefined ? "done" : "review";
}

/** On its way to another machine. It takes no turns until it is there. */
export const threadIsMoving = (thread: Pick<EnvironmentThreadShell, "handoff">): boolean =>
  thread.handoff?.state === "departing";

export function countProjectThreadStages(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): Readonly<Record<ProjectThreadStage, number>> {
  const counts = { "needs-you": 0, failed: 0, working: 0, review: 0, done: 0 };
  for (const thread of threads) counts[resolveProjectThreadStage(thread)] += 1;
  return counts;
}

/** A project's threads with the most urgent stage first, and the newest first within a stage. */
export function orderProjectThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  const rank = new Map(
    threads.map((thread) => [
      thread,
      PROJECT_THREAD_STAGES.indexOf(resolveProjectThreadStage(thread)),
    ]),
  );
  return [...threads].sort(
    (left, right) =>
      rank.get(left)! - rank.get(right)! ||
      right.createdAt.localeCompare(left.createdAt) ||
      // Threads an agent starts together share a time; every list must still order them alike.
      left.id.localeCompare(right.id),
  );
}

/** Threads that only wait for a review are listed up to here: many can pile up at once. */
const LISTED_REVIEW_COUNT = 3;

/**
 * Splits a project's open threads into the ones to list and the rest, which one line stands for.
 * Every thread that waits for the user, failed or works is listed; `keep` lists any other as well.
 */
export function splitProjectThreads(
  ordered: ReadonlyArray<EnvironmentThreadShell>,
  keep: (thread: EnvironmentThreadShell) => boolean = () => false,
): {
  readonly listed: ReadonlyArray<EnvironmentThreadShell>;
  /** Ready for review first, then the finished ones. */
  readonly rest: ReadonlyArray<EnvironmentThreadShell>;
} {
  const listed: EnvironmentThreadShell[] = [];
  const rest: EnvironmentThreadShell[] = [];
  let reviews = 0;
  for (const thread of ordered) {
    const stage = resolveProjectThreadStage(thread);
    const folds = stage === "done" || (stage === "review" && ++reviews > LISTED_REVIEW_COUNT);
    (folds && !keep(thread) ? rest : listed).push(thread);
  }
  return { listed, rest };
}

/** How many threads are ready for review. */
export const countProjectReviews = (threads: ReadonlyArray<EnvironmentThreadShell>): number =>
  threads.filter((thread) => resolveProjectThreadStage(thread) === "review").length;

const pathSegments = (path: string) => path.split(/[\\/]/).filter((part) => part !== "");

/** The repository of a project its thread works in, by name; null when it is not in one of them. */
export function projectThreadRepository(
  project: Pick<EnvironmentProject, "trackedFolders">,
  thread: Pick<EnvironmentThreadShell, "worktreePath" | "pullRequests">,
): string | null {
  const names = new Set(addedProjectFolders(project).map(({ path }) => pathSegments(path).at(-1)));
  // A worktree's path ends in its repository's folder, or in its branch under that folder.
  const own = pathSegments(thread.worktreePath ?? "").findLast((part) => names.has(part));
  if (own !== undefined) return own;
  const repositories = new Set(
    visibleThreadPullRequests(thread.pullRequests).map((link) =>
      pathSegments(link.repository).at(-1)!,
    ),
  );
  return repositories.size === 1 ? [...repositories][0]! : null;
}

export interface ProjectHome {
  /** `environmentId:projectId`, on the machine that has the main thread. */
  readonly key: string;
  /** The project there. Its copies on other machines are part of it, not projects of their own. */
  readonly project: EnvironmentProject;
  /** Null for a project that joins repositories but is not run from a conversation yet. */
  readonly home: EnvironmentThreadShell | null;
  /** Set when this app does not know the machine that has the main thread: it cannot open it. */
  readonly elsewhere: ProjectCopy | null;
  /** The project's open threads on every machine, most urgent first. */
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  /** Its snoozed and settled threads, in the order they were given. */
  readonly snoozed: ReadonlyArray<EnvironmentThreadShell>;
  readonly settled: ReadonlyArray<EnvironmentThreadShell>;
}

/** The group a listed project belongs to. A copy shares the one of its main thread. */
export interface ProjectHomeGroup {
  readonly key: string;
  readonly home: EnvironmentThreadShell | null;
  readonly elsewhere: ProjectCopy | null;
}
export type ProjectHomeGroups = ReadonlyMap<string, ProjectHomeGroup>;

const projectKeyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId">) =>
  `${thread.environmentId}:${thread.projectId}` as const;

/**
 * Whether this main thread is on its way to where `there` is, or continues as it. A machine that
 * went offline before this app heard of the move still lists the old one as if nothing happened.
 */
const wentTo = (home: EnvironmentThreadShell, there: EnvironmentThreadShell) =>
  ((home.handoff?.state === "departed" || home.handoff?.state === "departing") &&
    home.handoff.environmentId === there.environmentId) ||
  (there.movedFrom?.threadId === home.id && there.movedFrom.environmentId === home.environmentId);

/**
 * The projects that join repositories, by `environmentId:projectId`, each with its home thread. A
 * home that was archived or deleted takes its project along. A project that never got one stays,
 * with null: a server without the `projectHomes` capability does not keep it. Copies of a project
 * on other machines lead to the one that has the main thread.
 */
export function projectHomeThreads(
  projects: ReadonlyArray<EnvironmentProject>,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ProjectHomeGroups {
  const homeIds = new Map<string, ThreadId>();
  const groups = new Map<string, ProjectHomeGroup>();
  const copied: EnvironmentProject[] = [];
  for (const project of projects) {
    if (project.archivedAt != null) continue;
    const key = `${project.environmentId}:${project.id}`;
    if (project.homeThreadId != null) homeIds.set(key, project.homeThreadId);
    else if (project.copies === undefined && joinsRepositories(project)) {
      groups.set(key, { key, home: null, elsewhere: null });
    }
    if (project.copies !== undefined) copied.push(project);
  }
  if (homeIds.size > 0) {
    for (const thread of threads) {
      const key = projectKeyOf(thread);
      if (homeIds.get(key) === thread.id && thread.archivedAt === null) {
        groups.set(key, { key, home: thread, elsewhere: null });
      }
    }
  }
  // Only a project on several machines costs anything from here on.
  for (const project of copied) {
    const key = `${project.environmentId}:${project.id}`;
    for (const copy of project.copies ?? []) {
      const there = `${copy.environmentId}:${copy.projectId}`;
      const own = groups.get(key);
      const other = groups.get(there);
      if (own?.home != null && other?.home != null) {
        // Both have one only while it moves. The one it goes to wins.
        if (wentTo(own.home, other.home)) groups.set(key, other);
        else if (wentTo(other.home, own.home)) groups.set(there, own);
      } else if (own?.home != null) groups.set(there, own);
      else if (other?.home != null) groups.set(key, other);
      else if (copy.homeThreadId !== null && !homeIds.has(there)) {
        // A copy never starts a second main thread: it says where the one is.
        groups.set(key, { key, home: null, elsewhere: copy });
      }
    }
  }
  return groups;
}

/** Whether a listed project has this thread, as its main conversation or under it. */
export const isProjectThread = (
  groups: ProjectHomeGroups,
  thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId">,
): boolean => groups.has(projectKeyOf(thread));

/** The projects that join repositories, each with the listed threads that belong to it. */
export function resolveProjectHomes(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly homes: ProjectHomeGroups;
  readonly open: ReadonlyArray<EnvironmentThreadShell>;
  readonly snoozed: ReadonlyArray<EnvironmentThreadShell>;
  readonly settled: ReadonlyArray<EnvironmentThreadShell>;
}): ReadonlyArray<ProjectHome> {
  const { homes } = input;
  if (homes.size === 0) return [];
  // One pass over each list: a sidebar holds hundreds of threads and several projects.
  const byProject = (threads: ReadonlyArray<EnvironmentThreadShell>) => {
    const own = new Map<string, EnvironmentThreadShell[]>();
    for (const thread of threads) {
      const group = homes.get(projectKeyOf(thread));
      if (group === undefined || group.home?.id === thread.id) continue;
      // The copy a move left behind. The thread itself is in the list where it went on.
      if (thread.handoff?.state === "departed") continue;
      const list = own.get(group.key);
      if (list === undefined) own.set(group.key, [thread]);
      else list.push(thread);
    }
    return own;
  };
  const open = byProject(input.open);
  const snoozed = byProject(input.snoozed);
  const settled = byProject(input.settled);
  // The main thread's machine names the project, unless only a copy of it is in view.
  const shown = new Map<string, EnvironmentProject>();
  for (const project of input.projects) {
    const key = `${project.environmentId}:${project.id}`;
    const group = homes.get(key);
    if (group !== undefined && (group.key === key || !shown.has(group.key))) {
      shown.set(group.key, project);
    }
  }
  return [...shown].map(([key, project]) => {
    const { home, elsewhere } = homes.get(`${project.environmentId}:${project.id}`)!;
    return {
      key,
      project,
      home,
      elsewhere,
      threads: orderProjectThreads(open.get(key) ?? []),
      snoozed: snoozed.get(key) ?? [],
      settled: settled.get(key) ?? [],
    };
  });
}

/** A project on each machine that has it, with the given one first. */
export const projectOnMachines = (
  project: Pick<EnvironmentProject, "environmentId" | "id" | "copies">,
): ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }> => [
  project,
  ...(project.copies ?? []).map(({ environmentId, projectId }) => ({
    environmentId,
    id: projectId,
  })),
];

/** The project's threads on every machine, for the page of its main thread. */
export const isThreadOfProject = (
  project: Pick<EnvironmentProject, "environmentId" | "id" | "copies">,
  thread: Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "handoff">,
): boolean =>
  thread.handoff?.state !== "departed" &&
  ((thread.projectId === project.id && thread.environmentId === project.environmentId) ||
    project.copies?.some(
      (copy) => copy.projectId === thread.projectId && copy.environmentId === thread.environmentId,
    ) === true);

export interface ProjectPullRequest {
  readonly key: string;
  readonly link: ThreadPullRequestLink;
  /** The thread it was found on. */
  readonly thread: EnvironmentThreadShell;
  /** Also for one whose state has not been read yet. */
  readonly isOpen: boolean;
}

/** The pull requests of a project's threads, each once: open ones first, then the latest change. */
export function projectPullRequests(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<ProjectPullRequest> {
  const byKey = new Map<string, ProjectPullRequest>();
  for (const thread of threads) {
    for (const link of visibleThreadPullRequests(thread.pullRequests)) {
      const key = threadPullRequestKeyOf(link);
      // Two threads can share one, and only one of them may have read it.
      if (byKey.get(key)?.link.snapshot != null) continue;
      const state = link.snapshot?.state;
      byKey.set(key, { key, link, thread, isOpen: state === undefined || state === "open" });
    }
  }
  return [...byKey.values()].sort(
    (left, right) =>
      Number(right.isOpen) - Number(left.isOpen) ||
      threadPullRequestUpdatedAtMs(right.link) - threadPullRequestUpdatedAtMs(left.link),
  );
}

/** What the line that stands for the pull requests left out says about them. */
export function hiddenPullRequestSummary(hidden: ReadonlyArray<ProjectPullRequest>) {
  let open = 0;
  let failing = 0;
  let conflicts = 0;
  for (const { isOpen, link } of hidden) {
    if (!isOpen) continue;
    open += 1;
    if (link.snapshot?.checksState === "failing") failing += 1;
    if (link.snapshot?.mergeability === "conflicting") conflicts += 1;
  }
  return { open, failing, conflicts };
}
