import type {
  AuthSessionId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import {
  isListedThreadLineage,
  type OrchestrationV2Command,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/**
 * The official phone apps know captains but not projects that are run from one thread. They get the
 * open threads of such a project as the ones its main thread runs, which is how they list, count
 * and answer them. Nothing of this is stored: the threads are the user's, and every other client
 * gets them as they are.
 */
const IsPhoneApp = Context.Reference<boolean>("t3/orchestration-v2/IsPhoneApp", {
  defaultValue: () => false,
});

/** By its session, since what an app says of itself when it connects depends on its telemetry. */
const readIsPhoneApp = Effect.fn("ProjectHome.readIsPhoneApp")(
  function* (sessionId: AuthSessionId) {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`
    SELECT 1 FROM auth_sessions
    WHERE session_id = ${sessionId} AND client_device_type IN ('mobile', 'tablet')
      AND client_browser IS NULL
  `.pipe(NodeSqliteClient.readOnly);
    return rows.length > 0;
  },
  Effect.orElseSucceed(() => false),
);

export const layerPhoneApp = (sessionId: AuthSessionId) =>
  Layer.effect(IsPhoneApp, readIsPhoneApp(sessionId));

export const forSession =
  (sessionId: AuthSessionId) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideServiceEffect(effect, IsPhoneApp, readIsPhoneApp(sessionId));

type ProjectHomes = ReadonlyMap<ProjectId, ThreadId>;

const readProjectHomes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly projectId: ProjectId; readonly homeId: ThreadId }>`
    SELECT project.project_id AS "projectId", home.thread_id AS "homeId"
    FROM projection_projects AS project
    JOIN orchestration_v2_projection_threads AS home ON home.thread_id = project.home_thread_id
    WHERE project.deleted_at IS NULL AND project.archived_at IS NULL
      AND home.deleted_at IS NULL AND home.archived_at IS NULL
      AND json_extract(home.payload_json, '$.captain.project') = 1
  `.pipe(NodeSqliteClient.readOnly);
  return new Map(rows.map(({ homeId, projectId }) => [projectId, homeId])) satisfies ProjectHomes;
});

/** The projects whose main thread is on another machine: that machine, and the thread there. */
const readHomesElsewhere = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly projectId: ProjectId;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }>`
    SELECT project.project_id AS "projectId",
      json_extract(copy.value, '$.environmentId') AS "environmentId",
      json_extract(copy.value, '$.homeThreadId') AS "threadId"
    FROM projection_projects AS project, json_each(project.copies_json) AS copy
    WHERE project.deleted_at IS NULL AND project.home_thread_id IS NULL
      AND json_extract(copy.value, '$.homeThreadId') IS NOT NULL
  `.pipe(NodeSqliteClient.readOnly);
  return new Map(rows.map(({ projectId, ...home }) => [projectId, home]));
});
type HomesElsewhere = Effect.Success<typeof readHomesElsewhere>;

/** How many of a project's threads work, which a captain's own summary counts as its subagents. */
const countWorking = Effect.fnUntraced(function* (projectId: ProjectId, homeId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly count: number }>`
    SELECT COUNT(DISTINCT thread.thread_id) AS count
    FROM orchestration_v2_projection_threads AS thread
    JOIN orchestration_v2_projection_runs AS run ON run.thread_id = thread.thread_id
      AND run.status IN ('preparing', 'starting', 'running', 'waiting')
    WHERE thread.project_id = ${projectId} AND thread.thread_id <> ${homeId}
      AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
      AND json_extract(thread.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
      AND json_extract(thread.payload_json, '$.lineage.sideChat') IS NOT 1
  `.pipe(NodeSqliteClient.readOnly);
  return row?.count ?? 0;
});

/** Where the threads came from that moved back to one of these projects, its main threads aside. */
const readReturned = Effect.fnUntraced(function* (homes: ProjectHomes) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly projectId: ProjectId; readonly cameFrom: ThreadId }>`
    SELECT thread.project_id AS "projectId",
      json_extract(thread.payload_json, '$.movedFrom.threadId') AS "cameFrom"
    FROM orchestration_v2_projection_threads AS thread
    WHERE json_extract(thread.payload_json, '$.movedFrom.threadId') IS NOT NULL
      AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
      AND thread.thread_id NOT IN ${sql.in([...homes.values()])}
  `.pipe(NodeSqliteClient.readOnly);
  return new Set(rows.flatMap((row) => (homes.has(row.projectId) ? [row.cameFrom] : [])));
});

/**
 * What a thread left here when it moved away, and it is back. The phone hides such a copy only
 * behind a row of its own list, which one that the main thread runs does not have.
 */
const isOldCopy = (thread: OrchestrationV2ThreadShell, returned: ReadonlySet<ThreadId>) =>
  thread.handoff?.state === "departed" && returned.has(thread.handoff.threadId);

/** It went along with its project's main thread, whose own copy here leads to all of them. */
const wentWithHome = (thread: OrchestrationV2ThreadShell, elsewhere: HomesElsewhere) => {
  const home = elsewhere.get(thread.projectId);
  return (
    thread.handoff?.state === "departed" &&
    thread.handoff.environmentId === home?.environmentId &&
    thread.handoff.threadId !== home.threadId
  );
};

const runBy = (parentThreadId: ThreadId) =>
  ({ parentThreadId, rootThreadId: parentThreadId, relationshipToParent: "subagent" }) as const;

/** Settled and snoozed threads stay in the phone's own lists, where the user looks for them. */
const isRunByHome = (thread: OrchestrationV2ThreadShell, now: DateTime.Utc) =>
  isListedThreadLineage(thread.lineage) &&
  thread.delegatedFrom == null &&
  thread.workflowRun == null &&
  thread.archivedAt === null &&
  thread.settledOverride !== "settled" &&
  thread.handoff?.state !== "departed" &&
  (thread.snoozedUntil == null || DateTime.isLessThanOrEqualTo(thread.snoozedUntil, now));

const readAll = Effect.gen(function* () {
  const homes = yield* readProjectHomes;
  const working = new Map<ThreadId, number>();
  for (const [projectId, homeId] of homes)
    working.set(homeId, yield* countWorking(projectId, homeId));
  return {
    homes,
    elsewhere: yield* readHomesElsewhere,
    working,
    returned: homes.size === 0 ? new Set<never>() : yield* readReturned(homes),
  };
});
type Projects = Effect.Success<typeof readAll>;

const presentThread = (
  thread: OrchestrationV2ThreadShell,
  { elsewhere, homes, working }: Projects,
  now: DateTime.Utc,
): OrchestrationV2ThreadShell => {
  const homeId = homes.get(thread.projectId);
  if (homeId === undefined) {
    return wentWithHome(thread, elsewhere) && thread.handoff?.state === "departed"
      ? { ...thread, lineage: runBy(thread.handoff.threadId) }
      : thread;
  }
  if (homeId === thread.id) {
    const count = working.get(homeId) ?? 0;
    return count === 0
      ? thread
      : { ...thread, runningSubagentCount: (thread.runningSubagentCount ?? 0) + count };
  }
  return isRunByHome(thread, now) ? { ...thread, lineage: runBy(homeId) } : thread;
};

/** Names how the threads are shown to a phone. Raise the number to have them all sent anew. */
const shownAs = ({ elsewhere, homes, returned }: Projects) =>
  canonicalJsonDigest([
    1,
    [...homes],
    [...elsewhere].map(([projectId, home]) => [projectId, home.environmentId, home.threadId]),
    [...returned].sort(),
  ]);

const withShown = (eventLogId: string, shown: string) => `${eventLogId.split("+")[0]}+${shown}`;

/**
 * A phone keeps its list and asks only for what changed since. No event tells it that threads which
 * did not change themselves are shown another way, so it may resume only a list shown as now.
 */
export const phoneEvents = Effect.fn("ProjectHome.phoneEvents")(function* (
  events: OrchestrationEventStore.OrchestrationEventStore["Service"],
) {
  if (!(yield* IsPhoneApp)) return events;
  const shown = yield* readAll.pipe(
    Effect.map(shownAs),
    Effect.orElseSucceed(() => undefined),
  );
  if (shown === undefined) return { ...events, holdsCursor: () => false };
  return {
    ...events,
    eventLogId: withShown(events.eventLogId, shown),
    holdsCursor: ({ eventLogId, sequence }) => {
      const [run, held] = eventLogId?.split("+") ?? [];
      return held === shown && events.holdsCursor({ sequence, eventLogId: run });
    },
  } satisfies OrchestrationEventStore.OrchestrationEventStore["Service"];
});

/** Threads read on their own, such as an HTTP snapshot, as this client should see them. */
export const presentThreads = Effect.fn("ProjectHome.presentThreads")(function* <
  A extends { readonly threads: ReadonlyArray<OrchestrationV2ThreadShell> },
>(read: A) {
  if (!(yield* IsPhoneApp)) return read;
  const projects = yield* readAll;
  const now = yield* DateTime.now;
  return {
    ...read,
    threads: read.threads
      .filter((thread) => !isOldCopy(thread, projects.returned))
      .map((thread) => presentThread(thread, projects, now)),
  };
});

const readHomeKeys = Effect.all([readProjectHomes, readHomesElsewhere]).pipe(
  Effect.map(([homes, elsewhere]) => homeKeys({ homes, elsewhere })),
);
const homeKeys = ({ elsewhere, homes }: Pick<Projects, "homes" | "elsewhere">) =>
  JSON.stringify([...homes, ...elsewhere]);

/**
 * The same for the live list. A project that gets or loses its main thread changes what every one
 * of its threads is to the phone, so that sends the whole list once more.
 */
export const presentShellStream =
  <E2, R2>(loadSnapshot: Effect.Effect<OrchestrationV2ShellSnapshot, E2, R2>) =>
  <E, R>(stream: Stream.Stream<OrchestrationV2ShellStreamItem, E, R>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (!(yield* IsPhoneApp)) return stream;
        const threads = yield* ThreadManagement.ThreadManagementService;
        let state = yield* readAll;
        const present = (thread: OrchestrationV2ThreadShell, now: DateTime.Utc) =>
          presentThread(thread, state, now);
        const presentSnapshot = Effect.fnUntraced(function* (
          snapshot: OrchestrationV2ShellSnapshot,
        ) {
          state = yield* readAll;
          const now = yield* DateTime.now;
          return {
            ...snapshot,
            ...(snapshot.eventLogId === undefined
              ? {}
              : { eventLogId: withShown(snapshot.eventLogId, shownAs(state)) }),
            threads: snapshot.threads
              .filter((thread) => !isOldCopy(thread, state.returned))
              .map((thread) => present(thread, now)),
          };
        });
        const presentItem = Effect.fnUntraced(function* (
          item: OrchestrationV2ShellStreamItem,
        ): Effect.fn.Return<
          ReadonlyArray<OrchestrationV2ShellStreamItem>,
          | E2
          | Effect.Error<typeof readAll>
          | Effect.Error<ReturnType<typeof threads.getThreadShell>>,
          R2 | SqlClient.SqlClient
        > {
          if (item.kind === "snapshot") {
            return item.resolvedRepositoryIdentityRoots === undefined
              ? [{ ...item, snapshot: yield* presentSnapshot(item.snapshot) }]
              : [item];
          }
          const changesHomes =
            item.kind === "project.updated" ||
            item.kind === "project.removed" ||
            (item.kind === "thread.updated" &&
              item.thread.captain?.project === true &&
              !state.homes.has(item.thread.projectId)) ||
            (item.kind === "thread.removed" && [...state.homes.values()].includes(item.threadId));
          const isBack =
            item.kind === "thread.updated" &&
            item.thread.movedFrom !== undefined &&
            state.homes.has(item.thread.projectId) &&
            state.homes.get(item.thread.projectId) !== item.thread.id &&
            !state.returned.has(item.thread.movedFrom.threadId);
          if (isBack || (changesHomes && homeKeys(state) !== (yield* readHomeKeys))) {
            const snapshot = yield* presentSnapshot(yield* loadSnapshot);
            return [item, { kind: "snapshot", snapshot }];
          }
          if (item.kind !== "thread.updated" || item.location !== "active") return [item];
          if (isOldCopy(item.thread, state.returned)) return [];
          const now = yield* DateTime.now;
          const { projectId } = item.thread;
          const homeId = state.homes.get(projectId);
          if (homeId === undefined) return [{ ...item, thread: present(item.thread, now) }];
          const count = yield* countWorking(projectId, homeId);
          const counted = state.working.get(homeId) !== count;
          state.working.set(homeId, count);
          const shown = { ...item, thread: present(item.thread, now) };
          if (!counted || item.thread.id === homeId) return [shown];
          const home = yield* threads.getThreadShell(homeId);
          return home === null ? [shown] : [shown, { ...item, thread: present(home, now) }];
        });
        return stream.pipe(
          Stream.mapEffect(presentItem),
          Stream.flatMap((items) => Stream.fromIterable(items)),
        );
      }),
    );

/**
 * "Move to captain" and "Remove" on a phone, for a project's main thread: the thread joins the
 * project, or goes back to where it was before, with its folder and branch.
 */
export const assignProjectThread =
  (command: OrchestrationV2Command) =>
  <A, E, R>(official: Effect.Effect<A, E, R>) =>
    command.type === "thread.captain.assign" ? assign(command, official) : official;

const assign = Effect.fn("ProjectHome.assignThread")(function* <A, E, R>(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.captain.assign" }>,
  official: Effect.Effect<A, E, R>,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const refused = (cause: unknown) =>
    new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause,
    });
  const homes = yield* readProjectHomes.pipe(Effect.mapError(refused));
  const thread = yield* threads.getThreadShell(command.threadId);
  const target = [...homes].find(([, homeId]) => homeId === command.captainThreadId)?.[0];
  const leaves =
    command.captainThreadId === null &&
    thread !== null &&
    homes.has(thread.projectId) &&
    isListedThreadLineage(thread.lineage) &&
    thread.delegatedFrom == null;
  const services = Option.all({
    workspace: yield* Effect.serviceOption(ThreadWorkspaceService.ThreadWorkspaceService),
    projects: yield* Effect.serviceOption(ProjectService.ProjectService),
  });
  if (thread === null || (target === undefined && !leaves) || Option.isNone(services)) {
    return yield* official;
  }
  const { projects, workspace } = services.value;
  const moveTo = (target: Parameters<typeof workspace.moveWorkspace>[0]["target"]) =>
    workspace.moveWorkspace({ threadId: thread.id, target }).pipe(
      Effect.mapError((error) => refused(error.reason)),
      Effect.andThen(threads.getThreadEventSequence(thread.id)),
      Effect.map((sequence) => ({ sequence, replayed: false })),
    );
  if (target !== undefined) return yield* moveTo({ type: "project", projectId: target });
  const sql = yield* SqlClient.SqlClient;
  const [before] = yield* sql<{ readonly projectId: ProjectId }>`
    SELECT json_extract(payload_json, '$.projectId') AS "projectId"
    FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND stream_id = ${thread.id}
      AND json_extract(payload_json, '$.projectId') IS NOT NULL
      AND json_extract(payload_json, '$.projectId') <> ${thread.projectId}
    ORDER BY sequence DESC LIMIT 1
  `.pipe(NodeSqliteClient.readOnly, Effect.mapError(refused));
  const origin =
    before === undefined
      ? undefined
      : Option.getOrUndefined(
          yield* projects.getById(before.projectId).pipe(Effect.mapError(refused)),
        );
  if (origin === undefined) {
    return yield* refused(
      "This thread began in this project. To take it out, move it to another project.",
    );
  }
  return yield* moveTo({ type: "project", projectId: origin.id });
});
