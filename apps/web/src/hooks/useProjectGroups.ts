import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  countProjectReviews,
  isProjectThread,
  type ProjectHome,
  type ProjectHomeGroups,
  resolveProjectHomes,
  splitProjectThreads,
} from "@t3tools/client-runtime/state/project-home";
import {
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
} from "@t3tools/client-runtime/state/thread-list";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { useState } from "react";

import { useProjects } from "../state/entities";
import { useUnloadedSettledCounts } from "../state/projectSettledThreads";
import { resolveProjectExpanded, useUiStateStore } from "../uiStateStore";
import { useLastMovedThread } from "./useMoveThreadToProject";

type Threads = ReadonlyArray<EnvironmentThreadShell>;

const NO_THREADS: Threads = [];

const threadKeyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const homeRow = ({ home }: ProjectHome): Threads => (home === null ? NO_THREADS : [home]);

const threadOnly = (threads: Threads, key: string | null): Threads =>
  key === null ? NO_THREADS : threads.filter((thread) => threadKeyOf(thread) === key);

/** The heading's sidebar tree row; the project's thread rows name it as their parent. */
export const projectHomeRowId = (key: string) => `project-home:${key}`;

/**
 * The project folders with a place of their own. A project run from a conversation is a group at
 * the top instead.
 */
export const withoutProjectHomes = <
  T extends { readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef> },
>(
  folders: readonly T[] | null,
  projectHomeByKey: ProjectHomeGroups,
): readonly T[] | null =>
  folders === null
    ? null
    : folders.filter(
        (folder) =>
          !folder.memberProjectRefs.every((ref) =>
            projectHomeByKey.has(`${ref.environmentId}:${ref.projectId}`),
          ),
      );

/**
 * The sidebar's groups: each project run from a conversation with its threads under it, and the
 * list below them with the rest.
 */
export function useProjectGroups<
  Partition extends {
    readonly pinnedThreads: Threads;
    readonly activeThreads: Threads;
    readonly workingThreads: Threads;
    readonly snoozedThreads: Threads;
    readonly settledThreads: Threads;
    readonly visibleThreads: Threads;
  },
>(input: {
  readonly partition: Partition;
  readonly projectHomeByKey: ProjectHomeGroups;
  readonly scopedProjectKeys: ReadonlySet<string> | null;
  readonly routeRowThreadKey: string | null;
  /** The same, or null while the open thread is being parked. */
  readonly shelfRouteThreadKey: string | null;
}) {
  const { partition, projectHomeByKey, scopedProjectKeys, routeRowThreadKey } = input;
  const projects = useProjects();
  const projectExpandedById = useUiStateStore((store) => store.projectExpandedById);
  const setProjectExpanded = useUiStateStore((store) => store.setProjectExpanded);
  const [showsAll, setShowsAll] = useState<ReadonlySet<string>>(() => new Set());
  const [settledLimits, setSettledLimits] = useState<ReadonlyMap<string, number>>(() => new Map());
  const homes = resolveProjectHomes({
    projects:
      scopedProjectKeys === null
        ? projects
        : projects.filter((project) =>
            scopedProjectKeys.has(`${project.environmentId}:${project.id}`),
          ),
    homes: projectHomeByKey,
    open: [...partition.pinnedThreads, ...partition.activeThreads, ...partition.workingThreads],
    snoozed: partition.snoozedThreads,
    settled: partition.settledThreads,
  });
  const loose = (list: Threads) =>
    projectHomeByKey.size === 0
      ? list
      : list.filter((thread) => !isProjectThread(projectHomeByKey, thread));
  const unloadedCounts = useUnloadedSettledCounts(
    homes.map((entry) => entry.project),
    partition.visibleThreads,
  );
  const lastMovedKey = useLastMovedThread((state) => state.key);
  const groups = homes.map((entry) => {
    const collapsed = !resolveProjectExpanded(projectExpandedById, [projectHomeRowId(entry.key)]);
    // The thread moved here last stays in sight, finished or not.
    const { listed, rest } = splitProjectThreads(
      entry.threads,
      (thread) => threadKeyOf(thread) === lastMovedKey,
    );
    const expanded = !collapsed && showsAll.has(entry.key);
    const settledLimit = settledLimits.get(entry.key) ?? THREAD_LIST_SETTLED_INITIAL_COUNT;
    const settledCount = entry.settled.length + (unloadedCounts.get(entry.key) ?? 0);
    const settled = entry.settled.slice(0, settledLimit);
    const restCount = rest.length + entry.snoozed.length + settledCount;
    // Whatever is folded, the open thread stays listed.
    const openRow = expanded
      ? NO_THREADS
      : [
          ...threadOnly(rest, routeRowThreadKey),
          ...threadOnly([...entry.snoozed, ...entry.settled], input.shelfRouteThreadKey),
        ];
    const rows = [...(collapsed ? threadOnly(listed, routeRowThreadKey) : listed), ...openRow];
    return {
      entry,
      collapsed,
      expanded,
      rows,
      restRows: expanded ? [...rest, ...entry.snoozed, ...settled] : NO_THREADS,
      rest: {
        count: restCount - openRow.length,
        reviews: countProjectReviews(rest) - countProjectReviews(openRow),
        follows: rows.length > 0,
      },
      isEmpty: listed.length + restCount === 0,
      settledLimit,
      hiddenSettledCount: settledCount - settled.length,
    };
  });
  return {
    groups,
    /** The list below the groups. */
    partition: {
      ...partition,
      pinnedThreads: loose(partition.pinnedThreads),
      activeThreads: loose(partition.activeThreads),
      workingThreads: loose(partition.workingThreads),
      snoozedThreads: loose(partition.snoozedThreads),
      settledThreads: loose(partition.settledThreads),
    },
    /** The projects in that list. Its Settled shelf counts and loads only what it lists. */
    looseProjectKeys:
      homes.length === 0
        ? scopedProjectKeys
        : new Set(
            [
              ...(scopedProjectKeys ??
                projects.map((project) => `${project.environmentId}:${project.id}`)),
            ].filter((key) => !projectHomeByKey.has(key)),
          ),
    /** Every row of the groups, in order. */
    rows: groups.flatMap(({ entry, rows, restRows }) => [...homeRow(entry), ...rows, ...restRows]),
    /** Every thread of the groups, listed or not. */
    threads: homes.flatMap((entry) => [
      ...homeRow(entry),
      ...entry.threads,
      ...entry.snoozed,
      ...entry.settled,
    ]),
    /** The threads under the headings, by section. */
    sections: homes.flatMap(
      (entry) =>
        [
          [entry.threads, "active"],
          [entry.snoozed, "snoozed"],
          [entry.settled, "settled"],
        ] as const,
    ),
    /** The same threads by key. Projects own their order, so none of them sorts. */
    threadKeys: new Set(
      homes.flatMap((entry) =>
        [...entry.threads, ...entry.snoozed, ...entry.settled].map(threadKeyOf),
      ),
    ),
    /** Changes whenever the groups take another height. */
    layoutKey: groups
      .map(
        (group) =>
          `${group.entry.key}:${group.expanded}:${group.collapsed}:${group.rows.length + group.restRows.length}`,
      )
      .join("\n"),
    toggle: (key: string, collapsed: boolean) =>
      setProjectExpanded([projectHomeRowId(key)], collapsed),
    toggleRest: (key: string) =>
      setShowsAll((current) => {
        const next = new Set(current);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    showMoreSettled: (key: string, limit: number) =>
      setSettledLimits((limits) =>
        new Map(limits).set(key, limit + THREAD_LIST_SETTLED_PAGE_COUNT),
      ),
  };
}

export type ProjectGroups = ReturnType<typeof useProjectGroups>;

/**
 * Where parking a thread may lead: from a project's thread to its next one, and never to a
 * project's conversation. With none left, that is where it goes on.
 */
export function canFollowParkedThread(
  groups: ProjectGroups["groups"],
  parked: EnvironmentThreadShell | undefined,
): (thread: EnvironmentThreadShell) => boolean {
  const homeKeys = new Set(groups.flatMap(({ entry }) => homeRow(entry).map(threadKeyOf)));
  const isInParkedProject = (project: ScopedProjectRef) =>
    project.projectId === parked?.projectId && project.environmentId === parked.environmentId;
  const inHome = groups.some(({ entry: { project } }) =>
    isInParkedProject({ environmentId: project.environmentId, projectId: project.id }),
  );
  return (thread) => !homeKeys.has(threadKeyOf(thread)) && (!inHome || isInParkedProject(thread));
}
