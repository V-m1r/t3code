import {
  CommandId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  isListedThreadLineage,
  linkOriginIsFenced,
  type OrchestrationV2ThreadHandoff,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import type { Project } from "@t3tools/contracts/project";
import type {
  ProjectCopyAddInput,
  ProjectDestination,
  ProjectDestinationInput,
  ProjectMovePlan,
  ProjectMovePlanInput,
  ProjectMovePlanThread,
  ProjectMoveRecord,
  ProjectMoveRefInput,
  ProjectMoveStartInput,
  ProjectReportInput,
} from "@t3tools/contracts/projectMove";
import { checkProjectMove } from "@t3tools/shared/projectMoveCheck";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as DeviceService from "../../device/DeviceService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { projectHomeNotice } from "../../orchestration-v2/ProjectHomeReactor.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectCopies from "../../project/ProjectCopies.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { isPeerTransportFailure } from "../PeerMcpClient.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffFiles from "./projectHandoffFiles.ts";
import * as ProjectMoveStore from "./ProjectMoveStore.ts";
import {
  backgroundOf,
  giveBack,
  isBusy,
  stoppedBackgroundText,
  stopForMove,
} from "./projectMoveStop.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

/** How long a move waits, and how often it looks. */
export const ProjectMoveTiming = Context.Reference("t3/peer/handoff/ProjectMoveTiming", {
  defaultValue: () => ({
    /** For an unreachable machine, before what has not left yet stays. */
    giveUpAfter: Duration.hours(24),
    retryEvery: Duration.seconds(30),
    cloneAskEvery: Duration.seconds(2),
    cloneLimit: Duration.minutes(30),
    idleCheckEvery: Duration.seconds(1),
    /** For the main thread to end its turn by itself when working threads are stopped. */
    mainThreadGrace: Duration.minutes(1),
  }),
});
const THREADS_AT_ONCE = 2;
const stepRetrySchedule = Schedule.exponential(Duration.seconds(2)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(1))),
  ),
);

type StoredMove = ProjectMoveStore.StoredProjectMove;
type StoredThread = ProjectMoveStore.StoredMoveThread;

/**
 * Moves a project of several repositories to a linked machine: the main thread first, then its
 * open threads. This machine drives it, and each thread stays live here until the other one has
 * it, so a move cut short leaves a project with threads on both machines and nothing lost.
 */
export class ProjectMove extends Context.Service<
  ProjectMove,
  {
    /** What a move would do. Changes nothing. */
    readonly plan: (
      input: ProjectMovePlanInput,
    ) => Effect.Effect<ProjectMovePlan, ThreadHandoffError>;
    /** Accepts a move and returns once it is saved. It goes on without its client. */
    readonly start: (
      input: ProjectMoveStartInput,
    ) => Effect.Effect<ProjectMoveRecord, ThreadHandoffError>;
    /** Tries a move again that failed before anything left. */
    readonly retry: (
      input: ProjectMoveRefInput,
    ) => Effect.Effect<ProjectMoveRecord, ThreadHandoffError>;
    /** Keeps here what has not left yet. */
    readonly cancel: (
      input: ProjectMoveRefInput,
    ) => Effect.Effect<ProjectMoveRecord, ThreadHandoffError>;
    /** Gives the project a copy on a linked machine and clones what it lacks there. */
    readonly addCopy: (
      input: ProjectCopyAddInput,
    ) => Effect.Effect<ProjectDestination, ThreadHandoffError>;
    /**
     * Lets this machine start a main thread again when the one on a copy was deleted. Only the
     * other machine can say so: without its answer nothing changes, or there could be two.
     */
    readonly releaseHome: (projectId: ProjectId) => Effect.Effect<void, ThreadHandoffError>;
    /**
     * A client that knows only single-thread moves accepts a main thread's card: the project moves
     * as the card asked. None when the thread is not a project's main one.
     */
    readonly acceptCard: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly turnItemId?: ProjectMoveStartInput["turnItemId"] | undefined;
    }) => Effect.Effect<Option.Option<OrchestrationV2ThreadHandoff>, ThreadHandoffError>;
    /** Continues the moves a restart cut short. */
    readonly start_: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/handoff/ProjectMove") {}

const refuse = (message: string, cause?: unknown) =>
  new ThreadHandoffError({
    reason: "refused",
    message,
    ...(cause === undefined ? {} : { cause }),
  });

const isSettled = (shell: OrchestrationV2ThreadShell) =>
  shell.settledOverride === "settled" || shell.settledAt !== null;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const make = Effect.gen(function* () {
  const timing = yield* ProjectMoveTiming;
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const copies = yield* ProjectCopies.ProjectCopies;
  const store = yield* ProjectMoveStore.ProjectMoveStore;
  const handoff = yield* ThreadHandoff.ThreadHandoff;
  const git = yield* HandoffGit.HandoffGit;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const devices = yield* DeviceService.DeviceService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const hereId = yield* environment.getEnvironmentId;
  const running = yield* FiberMap.make<string>();
  const starting = yield* Semaphore.make(1);

  const label = Effect.map(environment.getDescriptor, (descriptor) => descriptor.label);
  const os = Effect.map(environment.getDescriptor, (descriptor) => descriptor.platform.os);

  /** The user accepted the move, so it acts for them and not within one thread's modes. */
  const userScope = (moveId: string): McpInvocationContext.McpInvocationScope => ({
    environmentId: hereId,
    requestNamespace: `project-move:${moveId}`,
    thread: undefined,
    client: { sessionId: `project-move:${moveId}`, label: "Project move", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  const ask = (environmentId: EnvironmentId, input: ProjectDestinationInput, moveId = "plan") =>
    forwarding.call(
      userScope(moveId),
      ProjectToolkit.tools.t3_project_receive,
      environmentId,
      input,
    );

  /** Why the other machine did not answer, for a user. */
  const describe = (failure: OrchestratorMcpFailure, machine: string) =>
    isPeerTransportFailure(failure)
      ? `${machine} is not answering right now.`
      : /t3_project_receive/.test(failure.message)
        ? `T3 Code on ${machine} cannot take a project yet. Update it there first.`
        : failure.message;

  const unreadable = Effect.mapError((error: { readonly message: string }) =>
    refuse(error.message, error),
  );

  const projectOf = Effect.fn("ProjectMove.projectOf")(function* (threadId: ThreadId) {
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => refuse("The thread could not be read.")));
    const project =
      shell === null
        ? undefined
        : Option.getOrUndefined(yield* projects.getById(shell.projectId).pipe(unreadable));
    if (project === undefined || project.homeThreadId !== threadId) {
      return yield* refuse("Only a project's main thread can move the project or its threads.");
    }
    return project;
  });

  const cardOf = Effect.fnUntraced(function* (
    threadId: ThreadId,
    turnItemId: NonNullable<ProjectMoveStartInput["turnItemId"]>,
  ) {
    const item = yield* threads
      .getTurnItem({ threadId, itemId: turnItemId })
      .pipe(Effect.mapError(() => refuse("The request to move could not be read.")));
    return item?.item?.type === "handoff_request" ? item.item : undefined;
  });

  const listOpenThreads = Effect.fnUntraced(function* (project: Project) {
    const snapshot = yield* threads
      .getShellSnapshot({ projectId: project.id })
      .pipe(Effect.mapError(() => refuse("The project's threads could not be read.")));
    return snapshot.threads
      .filter(
        (shell) =>
          shell.id === project.homeThreadId ||
          (shell.archivedAt === null &&
            shell.deletedAt === null &&
            shell.handoff?.state !== "departed" &&
            isListedThreadLineage(shell.lineage) &&
            !isDelegatedAppThread(shell) &&
            !isSettled(shell)),
      )
      .toSorted(
        (left, right) =>
          Number(right.id === project.homeThreadId) - Number(left.id === project.homeThreadId) ||
          DateTime.Order(right.updatedAt, left.updatedAt),
      );
  });

  const planThread = Effect.fn("ProjectMove.planThread")(function* (
    project: Project,
    shell: OrchestrationV2ThreadShell,
    stay: ReadonlyMap<ThreadId, string>,
  ) {
    const main = shell.id === project.homeThreadId;
    const here = yield* label;
    const usesDevice = !main && (yield* devices.sessionsForThread(shell.id)).length > 0;
    const provider = (yield* providers.getProviders).find(
      (candidate) => candidate.instanceId === shell.modelSelection.instanceId,
    );
    const work = main ? undefined : yield* Effect.result(handoff.projectWork(shell.id));
    const found = work?._tag === "Success" ? work.success : [];
    const nameless = found.find(({ key }) => key === null);
    const stays =
      stay.get(shell.id) ??
      (usesDevice
        ? `It uses a simulator or device on ${here}.`
        : shell.linkOrigin !== undefined && linkOriginIsFenced(shell.linkOrigin)
          ? "It was started over a limited link."
          : shell.handoff?.state === "pending" || shell.handoff?.state === "departing"
            ? `It is already moving to ${shell.handoff.label}.`
            : work?._tag === "Failure"
              ? work.failure.message
              : nameless !== undefined
                ? `${nameless.name} has no remote, so another machine cannot find it.`
                : null);
    return {
      threadId: shell.id,
      title: shell.title,
      ...(main ? { main: true as const } : {}),
      working: isBusy(shell),
      providerInstanceId: shell.modelSelection.instanceId,
      providerName: provider?.displayName ?? provider?.driver ?? shell.modelSelection.instanceId,
      repositories: found.flatMap(({ key }) => (key === null ? [] : [key])),
      changedFiles: found.reduce((sum, { work: { changedFiles } }) => sum + changedFiles, 0),
      stays,
      ...(usesDevice || stay.has(shell.id) ? { usesDevice: true as const } : {}),
    } satisfies ProjectMovePlanThread;
  });

  const projectFiles = (project: Project, repositories: ReadonlyArray<string>) =>
    HandoffFiles.projectFiles(project.workspaceRoot, repositories).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const planFor = Effect.fn("ProjectMove.planFor")(function* (
    project: Project,
    stay: ReadonlyMap<ThreadId, string>,
  ) {
    const [shells, repositories, here] = yield* Effect.all(
      [listOpenThreads(project), copies.repositories(project), label],
      { concurrency: "unbounded" },
    );
    const [planned, sized, files, tasks] = yield* Effect.all(
      [
        Effect.forEach(shells, (shell) => planThread(project, shell, stay), { concurrency: 4 }),
        Effect.forEach(
          repositories,
          (repository) =>
            git.work(repository.path).pipe(
              Effect.orElseSucceed(() => ({ checkoutBytes: 0, cloneBytes: 0 })),
              Effect.map(({ checkoutBytes, cloneBytes }) => ({
                key: repository.key ?? `folder:${repository.name}`,
                name: repository.name,
                cloneUrl: repository.cloneUrl,
                hasEnvFile: repository.hasEnvFile,
                checkoutBytes,
                cloneBytes,
              })),
            ),
          { concurrency: 4 },
        ),
        projectFiles(
          project,
          repositories.map((repository) => repository.path),
        ),
        sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM scheduled_tasks
          WHERE project_id = ${project.id} AND enabled = 1
        `.pipe(Effect.mapError(() => refuse("The project's schedules could not be read."))),
      ],
      { concurrency: "unbounded" },
    );
    const instructions = project.instructions ?? "";
    return {
      projectId: project.id,
      title: project.title,
      threads: planned,
      repositories: sized,
      files:
        files.count === 0 && !files.tooLarge
          ? null
          : {
              count: files.count,
              bytes: files.bytes,
              skipped: files.skipped,
              tooLarge: files.tooLarge,
            },
      scheduledTasks: tasks[0]?.count ?? 0,
      ask: {
        source: {
          environmentId: hereId,
          label: here,
          os: yield* os,
          projectId: project.id,
          homeThreadId: project.homeThreadId ?? null,
          title: project.title,
          icon: project.projectIcon ?? null,
          instructions,
        },
        repositories: sized.map(({ key, name, cloneUrl }) => ({ key, name, cloneUrl })),
        providerInstanceIds: [
          ...new Set(planned.map(({ providerInstanceId }) => providerInstanceId)),
        ],
      },
    } satisfies Omit<ProjectMovePlan, "machines" | "destination" | "destinationProblem">;
  });

  const machines = Effect.gen(function* () {
    const listed = yield* links.list.pipe(unreadable);
    return listed.map((link) => {
      const needsLink = link.status === "expired" || link.access !== "full-access";
      return {
        environmentId: link.environmentId,
        label: link.label,
        problem:
          link.status === "expired"
            ? `The link to ${link.label} expired.`
            : link.access !== "full-access"
              ? `The link to ${link.label} does not have full access.`
              : link.status === "unreachable"
                ? `${link.label} is not answering right now.`
                : null,
        ...(needsLink ? { needsLink: true as const } : {}),
        lastSeenAt: link.lastReachedAt === null ? null : DateTime.formatIso(link.lastReachedAt),
      };
    });
  });

  const staysOf = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly turnItemId?: ProjectMovePlanInput["turnItemId"] | undefined;
  }) {
    const card =
      input.turnItemId === undefined ? undefined : yield* cardOf(input.threadId, input.turnItemId);
    return new Map(card?.move?.stay?.map(({ threadId, reason }) => [threadId, reason]));
  });

  const plan: ProjectMove["Service"]["plan"] = Effect.fn("ProjectMove.plan")(function* (input) {
    const project = yield* projectOf(input.threadId);
    const [listed, base] = yield* Effect.all(
      [machines, Effect.flatMap(staysOf(input), (stay) => planFor(project, stay))],
      { concurrency: "unbounded" },
    );
    const chosen = listed.find((machine) => machine.environmentId === input.environmentId);
    if (chosen === undefined || chosen.problem !== null) {
      return {
        ...base,
        machines: listed,
        destination: null,
        destinationProblem: chosen?.problem ?? null,
      };
    }
    const answer = yield* Effect.result(ask(chosen.environmentId, base.ask));
    return {
      ...base,
      machines: listed,
      destination: answer._tag === "Success" ? answer.success : null,
      destinationProblem: answer._tag === "Success" ? null : describe(answer.failure, chosen.label),
    };
  });

  /** Shows how the move stands on its card, and on the main thread once that is there. */
  const publish = Effect.fn("ProjectMove.publish")(function* (move: StoredMove) {
    const progress = ProjectMoveStore.moveRecord(move);
    if (move.turnItemId !== undefined) {
      yield* threads
        .dispatch({
          type: "project-move.progress",
          commandId: CommandId.make(`project-move-progress:${yield* random.uuidV4()}`),
          threadId: move.threadId,
          turnItemId: move.turnItemId,
          progress,
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    // Only the newest is worth sending. The end of the move brings the same again, until it lands.
    if (move.toHomeThreadId !== undefined && move.toProjectId !== null) {
      yield* FiberMap.run(
        running,
        `progress:${move.moveId}`,
      )(report(move, move.toProjectId, { progress }).pipe(Effect.ignore));
    }
  });

  const report = (
    move: StoredMove,
    toProjectId: ProjectId,
    news: Pick<ProjectReportInput, "notice" | "progress">,
  ) =>
    forwarding.call(
      userScope(move.moveId),
      ProjectToolkit.tools.t3_project_report,
      move.to.environmentId,
      {
        projectId: toProjectId,
        from: { environmentId: hereId, projectId: move.projectId },
        ...news,
      },
    );

  const missing = refuse("This move is not known here.");
  const load = (moveId: string) =>
    store
      .get(moveId)
      .pipe(
        unreadable,
        Effect.flatMap(
          Option.match({ onNone: () => Effect.fail(missing), onSome: Effect.succeed }),
        ),
      );
  const change = (moveId: string, apply: (move: StoredMove) => StoredMove) =>
    store
      .update(moveId, apply)
      .pipe(
        unreadable,
        Effect.flatMap(
          Option.match({ onNone: () => Effect.fail(missing), onSome: Effect.succeed }),
        ),
        Effect.tap(publish),
      );
  const changeThread = (
    moveId: string,
    threadId: ThreadId,
    apply: (thread: StoredThread) => StoredThread,
  ) =>
    change(moveId, (move) => ({
      ...move,
      threads: move.threads.map((thread) =>
        thread.threadId === threadId ? apply(thread) : thread,
      ),
    }));

  const say = Effect.fnUntraced(function* (moveId: string, detail: string | undefined) {
    if ((yield* load(moveId)).detail === detail) return;
    yield* change(moveId, ({ detail: _previous, ...rest }) => ({
      ...rest,
      ...(detail === undefined ? {} : { detail }),
    }));
  });

  const longAgo = Effect.fnUntraced(function* (since: string, limit: Duration.Duration) {
    const now = yield* DateTime.now;
    return Duration.isGreaterThan(DateTime.distance(DateTime.makeUnsafe(since), now), limit);
  });

  /** Ends a move of which nothing left, and tells the agent that asked. */
  const endUnmoved = Effect.fn("ProjectMove.endUnmoved")(function* (
    moveId: string,
    state: "failed" | "cancelled",
    detail: string,
  ) {
    const move = yield* change(moveId, (current) => ({
      ...current,
      state,
      detail,
      told: true,
      threads: current.threads.map((thread) => {
        // It is why nothing moved, and the card says that once.
        if (thread.main !== true) return thread;
        const { reason: _reason, ...main } = thread;
        return { ...main, state: "waiting" as const };
      }),
    }));
    if (state === "cancelled") return;
    yield* threads
      .dispatch(
        projectHomeNotice({
          homeId: move.threadId,
          key: `move:${moveId}:failed:${yield* random.uuidV4()}`,
          text: `The user accepted moving to ${move.to.label}, but nothing moved: ${detail}\nEverything goes on here. Tell the user in one sentence what stands in the way. The card has a button to try again.`,
          outcome: "failed",
          summary: `Could not move to ${move.to.label}`,
          detail: detail.slice(0, 300),
        }),
      )
      .pipe(Effect.ignoreCause({ log: true }));
  });

  /** Makes the copy there, with every repository. Nothing has moved yet. */
  const prepare = Effect.fn("ProjectMove.prepare")(function* (moveId: string) {
    let cloningSince: string | undefined;
    const { projectId: fromProjectId } = yield* load(moveId);
    const project = Option.getOrUndefined(yield* projects.getById(fromProjectId).pipe(unreadable));
    if (project === undefined) {
      yield* endUnmoved(moveId, "failed", "The project is not here any more.");
      return false;
    }
    const base = yield* planFor(project, new Map());
    while (true) {
      const move = yield* load(moveId);
      if (move.cancelled === true) {
        yield* endUnmoved(moveId, "cancelled", "You stopped the move.");
        return false;
      }
      const answer = yield* Effect.result(
        ask(move.to.environmentId, { ...base.ask, prepare: true }, moveId),
      );
      if (answer._tag === "Failure") {
        const reason = describe(answer.failure, move.to.label);
        if (!isPeerTransportFailure(answer.failure)) {
          yield* endUnmoved(moveId, "failed", reason);
          return false;
        }
        if (yield* longAgo(move.startedAt, timing.giveUpAfter)) {
          yield* endUnmoved(moveId, "failed", `${move.to.label} did not answer for 24 hours.`);
          return false;
        }
        yield* say(moveId, `${reason} The move starts as soon as it does.`);
        yield* Effect.sleep(timing.retryEvery);
        continue;
      }
      const there = answer.success;
      const failed = there.repositories.find((repository) => repository.state === "failed");
      if (failed !== undefined) {
        yield* endUnmoved(
          moveId,
          "failed",
          `${failed.name} could not be cloned on ${move.to.label}: ${failed.error ?? "unknown error"}`,
        );
        return false;
      }
      const going = new Set(
        move.threads.flatMap((thread) => (thread.state === "waiting" ? [thread.threadId] : [])),
      );
      const { problem } = checkProjectMove({
        plan: { ...base, destinationProblem: null },
        destination: { ...there, moving: false },
        machine: move.to.label,
        threadIds: move.scope === "project" ? undefined : [...going],
      });
      if (problem !== null) {
        yield* endUnmoved(moveId, "failed", problem);
        return false;
      }
      const cloning = there.repositories.find((repository) => repository.state === "cloning");
      if (cloning !== undefined || there.projectId === null) {
        cloningSince ??= DateTime.formatIso(yield* DateTime.now);
        if (yield* longAgo(cloningSince, timing.cloneLimit)) {
          yield* endUnmoved(
            moveId,
            "failed",
            `Cloning ${cloning?.name ?? "the repositories"} on ${move.to.label} took longer than 30 minutes.`,
          );
          return false;
        }
        yield* say(
          moveId,
          cloning === undefined
            ? `Preparing ${move.to.label}.`
            : `Cloning ${cloning.name} on ${move.to.label}${
                cloning.percent == null ? "" : `, ${Math.round(cloning.percent)}%`
              }.`,
        );
        yield* Effect.sleep(timing.cloneAskEvery);
        continue;
      }
      const { projectId } = there;
      yield* copies
        .remember({
          projectId: move.projectId,
          copy: {
            environmentId: move.to.environmentId,
            projectId,
            label: move.to.label,
            os: there.os,
            homeThreadId: null,
          },
          commandId: `project-move-copy:${moveId}:${yield* random.uuidV4()}`,
        })
        .pipe(unreadable);
      yield* change(moveId, ({ detail: _detail, ...current }) => ({
        ...current,
        state: "moving",
        toProjectId: projectId,
        toOs: there.os,
      }));
      return true;
    }
  });

  const shellOf = (threadId: ThreadId) =>
    threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(() => refuse("The thread could not be read.")));

  /** What a thread hears first where it arrives. */
  const continuation = (move: StoredMove, thread: StoredThread) => {
    const { from, to } = move;
    const system = move.toOs === "linux" ? " It runs Linux: no Xcode and no iOS simulator." : "";
    if (thread.main === true) {
      return [
        `This project moved from ${from.label} to ${to.label}, and you are its main thread here now.${system} Its other threads are still arriving; T3 Code tells you when that is done, so do not wait or check.`,
        ...(thread.stopped === undefined ? [] : stoppedLines(thread.stopped)),
        ...(move.continuationPrompt === undefined
          ? []
          : [`What was left to do: ${move.continuationPrompt}`]),
      ].join("\n\n");
    }
    return [
      `This thread moved from ${from.label} to ${to.label} with its conversation and its code, uncommitted changes included.${system}`,
      ...(thread.stopped === undefined ? [] : stoppedLines(thread.stopped)),
      ...(move.scope === "threads" && move.continuationPrompt !== undefined
        ? [`From your project's main thread, for here: ${move.continuationPrompt}`]
        : []),
    ].join("\n\n");
  };

  /** Nothing it worked on was cut off and nothing is left to do, so arriving starts no turn. */
  const isIdleArrival = (move: StoredMove, { main, stopped }: StoredThread) =>
    (stopped === undefined ||
      (stopped.runIds.length === 0 &&
        stopped.queued.length === 0 &&
        stopped.openRequest === undefined &&
        stopped.awaited !== true)) &&
    // With the whole project it is for the main thread, else for the threads that go.
    !((main === true || move.scope === "threads") && move.continuationPrompt !== undefined);

  const stoppedLines = (stopped: NonNullable<StoredThread["stopped"]>) => [
    ...(stopped.runIds.length === 0
      ? []
      : [
          "Your turn was stopped for the move. The last command may be half done: check what it did before you repeat it. Then continue your task.",
        ]),
    ...(stopped.background === undefined ? [] : [stoppedBackgroundText(stopped.background)]),
    ...(stopped.openRequest === undefined
      ? []
      : [
          `You were waiting for the user. Ask again with your question tool: ${stopped.openRequest}`,
        ]),
    ...(stopped.queued.length === 0
      ? []
      : [
          `These messages were waiting for you, in this order:\n${stopped.queued
            .map(({ text }, index) => `${index + 1}. ${text}`)
            .join("\n")}`,
        ]),
  ];

  const isReachable = Effect.fnUntraced(function* (move: StoredMove) {
    const answer = yield* Effect.result(
      ask(move.to.environmentId, { repositories: [], providerInstanceIds: [] }, move.moveId),
    );
    return answer._tag === "Success" || !isPeerTransportFailure(answer.failure);
  });

  /** Waits for the machine there. False once it has been away too long. */
  const awaitReachable = Effect.fn("ProjectMove.awaitReachable")(function* (moveId: string) {
    while (true) {
      const move = yield* load(moveId);
      if (move.cancelled === true) return true;
      if (yield* isReachable(move)) {
        yield* say(moveId, undefined);
        return true;
      }
      if (yield* longAgo(move.startedAt, timing.giveUpAfter)) return false;
      yield* say(
        moveId,
        `${move.to.label} is not answering right now. What has not moved goes on here until it does.`,
      );
      yield* Effect.sleep(timing.retryEvery);
    }
  });

  const send = Effect.fnUntraced(function* (move: StoredMove, thread: StoredThread) {
    if (move.toProjectId === null) return yield* refuse("The other machine is not ready.");
    return yield* handoff.send({
      threadId: thread.threadId,
      handoffId: thread.handoffId,
      environmentId: move.to.environmentId,
      label: move.to.label,
      projectId: move.toProjectId,
      continuationPrompt: continuation(move, thread),
      projectMove: {
        moveId: move.moveId,
        ...(thread.main === true ? { home: true as const } : {}),
        ...(thread.main === true && move.leaveFiles ? { leaveFiles: true as const } : {}),
        ...(isIdleArrival(move, thread) ? { idle: true as const } : {}),
      },
    });
  });

  const stop = Effect.fnUntraced(function* (move: StoredMove, thread: StoredThread) {
    return yield* stopForMove({
      threads,
      threadId: thread.threadId,
      machine: move.to.label,
      commandKey: yield* random.uuidV4(),
      // Saved before anything is stopped, so a restart in between still knows what to give back.
      save: (stopped) =>
        changeThread(move.moveId, thread.threadId, (current) => ({
          ...current,
          state: "stopping",
          stopped: ProjectMoveStore.mergeStopped(current.stopped, stopped),
        })).pipe(Effect.asVoid),
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "ThreadHandoffError"
          ? error
          : refuse("The thread could not be stopped.", error),
      ),
    );
  });

  /** Ends one thread's part: it stays, and goes on with what stopping it cut off. */
  const keepHere = Effect.fn("ProjectMove.keepHere")(function* (
    moveId: string,
    threadId: ThreadId,
    reason: string,
    next: "stays" | "waiting" = "stays",
  ) {
    const newHandoffId = (yield* random.uuidV4()).replaceAll("-", "");
    const move = yield* load(moveId);
    const thread = move.threads.find((entry) => entry.threadId === threadId);
    if (thread === undefined) return;
    if (thread.stopped !== undefined && thread.givenBack !== true) {
      yield* giveBack({
        threads,
        threadId,
        handoffId: thread.handoffId,
        machine: move.to.label,
        reason,
        stopped: thread.stopped,
      }).pipe(Effect.ignoreCause({ log: true }));
    }
    yield* changeThread(
      moveId,
      threadId,
      ({ reason: _reason, stopped, givenBack: _given, ...rest }) =>
        next === "waiting"
          ? // A move that did not land cannot be asked for again under the same name.
            { ...rest, state: "waiting", handoffId: newHandoffId }
          : {
              ...rest,
              state: "stays",
              reason,
              ...(stopped === undefined ? {} : { stopped, givenBack: true as const }),
            },
    );
  });

  /** Why a thread that waited for its turn to move no longer should, if so. */
  const changedMeanwhile = (move: StoredMove, shell: OrchestrationV2ThreadShell | null) => {
    if (shell === null || shell.deletedAt !== null) return "It was deleted.";
    if (shell.archivedAt !== null) return "It is archived.";
    if (shell.projectId !== move.projectId) return "It is in another project now.";
    if (isSettled(shell)) return "It was settled meanwhile.";
    const wrote = shell.latestUserAuthoredMessageAt;
    return wrote != null && DateTime.isGreaterThan(wrote, DateTime.makeUnsafe(move.startedAt))
      ? "You wrote to it after the move started."
      : undefined;
  };

  const awaitIdle = Effect.fn("ProjectMove.awaitIdle")(function* (
    moveId: string,
    threadId: ThreadId,
    limit: Duration.Duration,
  ) {
    const since = DateTime.formatIso(yield* DateTime.now);
    while (true) {
      const shell = yield* shellOf(threadId);
      if (shell === null || !isBusy(shell)) return true;
      if ((yield* load(moveId)).cancelled === true) return true;
      if (yield* longAgo(since, limit)) return false;
      yield* Effect.sleep(timing.idleCheckEvery);
    }
  });

  /** Moves one thread. Returns when it is there, or stays for good. */
  const moveThread = Effect.fn("ProjectMove.moveThread")(function* (
    moveId: string,
    threadId: ThreadId,
  ) {
    while (true) {
      const move = yield* load(moveId);
      const thread = move.threads.find((entry) => entry.threadId === threadId);
      if (thread === undefined || thread.state === "moved" || thread.state === "stays") return;
      const shell = yield* shellOf(threadId);
      const current = shell?.handoff;
      // Once it is on its way only the other machine can say how it went.
      const onItsWay =
        current?.handoffId === thread.handoffId &&
        (current.state === "departing" || current.state === "departed");
      if (!onItsWay) {
        if (move.cancelled === true) {
          yield* keepHere(moveId, threadId, "You stopped the move.");
          return;
        }
        // The user's own message comes after what was stopped for the move, never before it.
        const reason = changedMeanwhile(move, shell);
        if (reason !== undefined) {
          yield* keepHere(moveId, threadId, reason);
          return;
        }
        if (!(yield* awaitReachable(moveId))) {
          yield* keepHere(moveId, threadId, `${move.to.label} did not answer for 24 hours.`);
          return;
        }
        // Something it does not wait for, such as a dev server, ends here as well. Asked once: a
        // command that outlives its stop must not hold the thread back.
        const leftRunning =
          shell !== null &&
          backgroundOf(shell).length > 0 &&
          thread.stopped?.background === undefined;
        if (shell !== null && (isBusy(shell) || leftRunning)) {
          if (isBusy(shell) && move.whenBusy === "wait" && thread.state === "waiting") {
            if (!(yield* awaitIdle(moveId, threadId, timing.giveUpAfter))) {
              yield* keepHere(moveId, threadId, "It was still working after 24 hours.");
              return;
            }
            continue;
          }
          const stopped = yield* stop(move, thread);
          if (stopped !== null) {
            yield* keepHere(moveId, threadId, stopped);
            return;
          }
          continue;
        }
      }
      if (thread.state !== "moving") {
        const work = yield* handoff.projectWork(threadId).pipe(Effect.orElseSucceed(() => []));
        const changedFiles = work.reduce((sum, entry) => sum + entry.work.changedFiles, 0);
        yield* changeThread(moveId, threadId, (entry) => ({
          ...entry,
          state: "moving",
          changedFiles,
        }));
      }
      const latest = yield* load(moveId);
      const sent = yield* send(
        latest,
        latest.threads.find((entry) => entry.threadId === threadId) ?? thread,
      );
      if (sent.state === "moved") {
        yield* change(moveId, (entry) => ({
          ...entry,
          notes: [
            ...entry.notes,
            ...sent.renamedBranches.map(
              ({ repository, branch, renamedTo }) =>
                `${thread.title}: the branch ${branch} of ${repository} also changed on ${move.to.label}. This work is next to it as ${renamedTo}, and nothing was overwritten.`,
            ),
          ],
          threads: entry.threads.map((candidate) =>
            candidate.threadId === threadId
              ? { ...candidate, state: "moved" as const, movedThreadId: sent.threadId }
              : candidate,
          ),
        }));
        return;
      }
      if (sent.state === "stays") {
        // Lost on the way out: it never got there, and may go once the machine answers again. One
        // whose waiting messages were given back reads as written to, so it stays.
        const hadQueue =
          (latest.threads.find((entry) => entry.threadId === threadId)?.stopped?.queued.length ??
            0) > 0;
        if (
          !hadQueue &&
          !(yield* isReachable(move)) &&
          !(yield* longAgo(move.startedAt, timing.giveUpAfter))
        ) {
          yield* keepHere(moveId, threadId, `${move.to.label} stopped answering.`, "waiting");
          continue;
        }
        yield* keepHere(moveId, threadId, sent.reason);
        return;
      }
      yield* Effect.sleep(sent.state === "busy" ? timing.idleCheckEvery : timing.retryEvery);
    }
  });

  /** Moves the main thread. False when it stayed, and then nothing else moves. */
  const moveMain = Effect.fn("ProjectMove.moveMain")(function* (moveId: string) {
    const askedAt = DateTime.formatIso(yield* DateTime.now);
    while (true) {
      const move = yield* load(moveId);
      const main = move.threads.find((thread) => thread.main === true);
      if (main === undefined) return true;
      if (main.state === "moved" && move.toHomeThreadId !== undefined) return true;
      const shell = yield* shellOf(main.threadId);
      const current = shell?.handoff;
      const onItsWay =
        current?.handoffId === main.handoffId &&
        (current.state === "departing" || current.state === "departed");
      if (!onItsWay) {
        if (move.cancelled === true || shell === null || shell.deletedAt !== null) {
          yield* keepHere(moveId, main.threadId, "You stopped the move.");
          yield* endUnmoved(moveId, "cancelled", "You stopped the move.");
          return false;
        }
        if (isBusy(shell)) {
          yield* say(moveId, "The main thread moves when its turn ends.");
          // Its turn is often the one that asked for the move, and ends by itself.
          const grace = (yield* longAgo(askedAt, timing.mainThreadGrace))
            ? Duration.zero
            : timing.mainThreadGrace;
          if (
            yield* awaitIdle(
              moveId,
              main.threadId,
              move.whenBusy === "wait" ? timing.giveUpAfter : grace,
            )
          )
            continue;
          const stopped =
            move.whenBusy === "wait"
              ? "The main thread was still working after 24 hours."
              : yield* stop(move, main);
          if (stopped === null) continue;
          yield* keepHere(moveId, main.threadId, stopped);
          yield* endUnmoved(moveId, "failed", stopped);
          return false;
        }
      }
      if (main.state !== "moving") {
        yield* say(moveId, undefined);
        yield* changeThread(moveId, main.threadId, (thread) => ({ ...thread, state: "moving" }));
      }
      const latest = yield* load(moveId);
      const sent = yield* send(
        latest,
        latest.threads.find((thread) => thread.main === true) ?? main,
      );
      if (sent.state === "moved") {
        // The other machine has the main thread already. Repeated after a restart, this is a replay.
        yield* copies
          .remember({
            projectId: move.projectId,
            copy: {
              environmentId: move.to.environmentId,
              projectId: move.toProjectId ?? move.projectId,
              label: move.to.label,
              ...(move.toOs === undefined ? {} : { os: move.toOs }),
              homeThreadId: sent.threadId,
            },
            homeLeft: main.threadId,
            commandId: `project-move-home:${moveId}`,
          })
          .pipe(unreadable);
        yield* change(moveId, (entry) => ({
          ...entry,
          toHomeThreadId: sent.threadId,
          threads: entry.threads.map((thread) =>
            thread.main === true
              ? { ...thread, state: "moved" as const, movedThreadId: sent.threadId }
              : thread,
          ),
        }));
        return true;
      }
      if (sent.state === "stays") {
        yield* keepHere(moveId, main.threadId, sent.reason);
        yield* endUnmoved(moveId, "failed", sent.reason);
        return false;
      }
      if (sent.state === "unconfirmed") {
        yield* say(
          moveId,
          `${move.to.label} has not confirmed the main thread yet. It takes no messages until it does.`,
        );
      }
      yield* Effect.sleep(sent.state === "busy" ? timing.idleCheckEvery : timing.retryEvery);
    }
  });

  const threadLink = (environmentId: EnvironmentId, thread: StoredThread) =>
    formatThreadLink(
      { environmentId, threadId: thread.movedThreadId ?? thread.threadId },
      thread.title,
    );

  /** What the main thread hears at the end, whichever machine it is on. */
  const summary = (move: StoredMove) => {
    const { from, to } = move;
    const others = move.threads.filter((thread) => thread.main !== true);
    const moved = others.filter((thread) => thread.state === "moved");
    const stayed = others.filter((thread) => thread.state !== "moved");
    const lines = [
      move.scope === "project"
        ? `The project moved from ${from.label} to ${to.label}. You are its main thread, here on ${to.label}.`
        : `${plural(moved.length, "thread", "threads")} moved from ${from.label} to ${to.label}.`,
      ...(moved.length === 0
        ? []
        : [
            `On ${to.label} (environmentId ${to.environmentId}): ${moved
              .map((thread) => threadLink(to.environmentId, thread))
              .join(", ")}.`,
          ]),
      ...(stayed.length === 0
        ? []
        : [
            `Still on ${from.label} (environmentId ${from.environmentId}):\n${stayed
              .map(
                (thread) =>
                  `- ${threadLink(from.environmentId, thread)}: ${thread.reason ?? "It did not move."}`,
              )
              .join("\n")}`,
          ]),
      ...move.notes,
      "Tell the user in at most three sentences: that it moved, then only what stayed, what is missing or what they must decide. Name no thread that simply moved.",
    ];
    return lines.join("\n");
  };

  /** Tells the main thread how the move ended. Repeated until it has it. */
  const finish = Effect.fn("ProjectMove.finish")(function* (moveId: string) {
    const move = yield* change(moveId, ({ detail: _detail, ...current }) => ({
      ...current,
      state: "finished",
    }));
    if (move.told === true) return;
    const stayed = move.threads.filter((thread) => thread.state === "stays").length;
    const notice = {
      key: `move:${moveId}`,
      text: summary(move),
      outcome: stayed === 0 ? ("completed" as const) : ("updated" as const),
      summary: `Moved to ${move.to.label}`,
    };
    const { toProjectId } = move;
    if (move.toHomeThreadId === undefined || toProjectId === null) {
      yield* threads
        .dispatch(projectHomeNotice({ ...notice, homeId: move.threadId }))
        .pipe(unreadable);
    } else {
      while (true) {
        const told = yield* Effect.result(
          report(move, toProjectId, { notice, progress: ProjectMoveStore.moveRecord(move) }),
        );
        // A refusal is final: that project or its main thread is gone.
        if (
          (told._tag === "Success" && told.success.told) ||
          (told._tag === "Failure" && !isPeerTransportFailure(told.failure))
        )
          break;
        yield* Effect.sleep(timing.retryEvery);
      }
    }
    yield* store.update(moveId, (current) => ({ ...current, told: true })).pipe(unreadable);
  });

  const run = Effect.fn("ProjectMove.run")(function* (moveId: string) {
    const move = yield* load(moveId);
    if (ProjectMoveStore.isMoveOver(move)) {
      if (move.state === "finished") yield* finish(moveId);
      return;
    }
    if (move.state === "preparing" && !(yield* prepare(moveId))) return;
    if (move.scope === "project" && !(yield* moveMain(moveId))) return;
    const waiting = (yield* load(moveId)).threads.filter(
      (thread) => thread.main !== true && thread.state !== "moved" && thread.state !== "stays",
    );
    const busy = new Map(
      yield* Effect.forEach(waiting, (thread) =>
        Effect.map(
          shellOf(thread.threadId),
          (shell) => [thread.threadId, shell !== null && isBusy(shell)] as const,
        ),
      ),
    );
    // Idle ones first: a working one is then stopped as late as possible.
    yield* Effect.forEach(
      waiting.toSorted(
        (left, right) =>
          Number(busy.get(left.threadId) === true) - Number(busy.get(right.threadId) === true),
      ),
      (thread) => moveThread(moveId, thread.threadId),
      { concurrency: THREADS_AT_ONCE, discard: true },
    );
    yield* finish(moveId);
  });

  const forkRun = (moveId: string) =>
    FiberMap.run(running, moveId, { onlyIfMissing: true })(
      run(moveId).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("project-move.step-failed; trying again", { moveId, error }),
        ),
        // Every step can be repeated.
        // oxlint-disable-next-line t3code/no-unbounded-retry -- a thread may be on its way, and only this finishes its move
        Effect.retry({ schedule: stepRetrySchedule }),
        Effect.ignoreCause({ log: true }),
      ),
    );

  const acceptCardFor = Effect.fn("ProjectMove.acceptCardFor")(function* (move: StoredMove) {
    if (move.turnItemId === undefined) return;
    const card = yield* cardOf(move.threadId, move.turnItemId);
    if (card === undefined || card.runId === null || card.nodeId === null) return;
    yield* threads
      .dispatch({
        type: "handoff_request.record",
        commandId: CommandId.make(`handoff-request:${card.id}:accepted:${move.moveId}`),
        threadId: card.threadId,
        runId: card.runId,
        nodeId: card.nodeId,
        turnItemId: card.id,
        ...(card.environmentId === undefined ? {} : { environmentId: card.environmentId }),
        ...(card.label === undefined ? {} : { label: card.label }),
        handoffStatus: "accepted",
        acceptedEnvironmentId: move.to.environmentId,
        acceptedLabel: move.to.label,
        move: { ...card.move, progress: ProjectMoveStore.moveRecord(move) },
      })
      .pipe(unreadable);
  });

  /** Checks a move as it stands now. Refuses with what stands in the way. */
  const check = Effect.fn("ProjectMove.check")(function* (
    input: Pick<ProjectMoveStartInput, "threadId" | "environmentId" | "turnItemId" | "threadIds">,
  ) {
    const project = yield* projectOf(input.threadId);
    if (Option.isSome(yield* store.underWay(project.id).pipe(unreadable))) {
      return yield* refuse(`${project.title} is still moving.`);
    }
    const planned = yield* plan({
      threadId: input.threadId,
      environmentId: input.environmentId,
      ...(input.turnItemId === undefined ? {} : { turnItemId: input.turnItemId }),
    });
    const machine = planned.machines.find(
      (candidate) => candidate.environmentId === input.environmentId,
    );
    if (machine === undefined) return yield* refuse("That machine is not linked.");
    const { destination } = planned;
    const result = checkProjectMove({
      plan: planned,
      destination,
      machine: machine.label,
      threadIds: input.threadIds,
    });
    if (result.problem !== null || destination === null) {
      return yield* refuse(result.problem ?? `${machine.label} did not answer.`);
    }
    if (destination.linkBack !== "full-access") {
      return yield* refuse(
        `${machine.label} has no link back to this machine with full access, so the project could not return. Link both ways first.`,
      );
    }
    const here = yield* label;
    return {
      project,
      machine,
      threads: yield* Effect.forEach(result.threads, (thread) =>
        Effect.map(random.uuidV4(), (uuid) => ({
          threadId: thread.threadId,
          handoffId: uuid.replaceAll("-", ""),
          title: thread.title,
          ...(thread.main === undefined ? {} : { main: thread.main }),
          ...(thread.stays === null
            ? { state: "waiting" as const, changedFiles: thread.changedFiles }
            : { state: "stays" as const, reason: thread.stays }),
        })),
      ),
      notes: [
        ...(result.withoutEnvFile.length === 0
          ? []
          : [`${machine.label} has no .env file for ${result.withoutEnvFile.join(", ")}.`]),
        ...(planned.scheduledTasks === 0 || input.threadIds !== undefined
          ? []
          : [
              `${plural(planned.scheduledTasks, "scheduled task stays", "scheduled tasks stay")} on ${here}.`,
            ]),
      ],
    };
  });

  const start: ProjectMove["Service"]["start"] = Effect.fn("ProjectMove.start")(
    function* (input) {
      const known = Option.getOrUndefined(yield* store.get(input.moveId).pipe(unreadable));
      if (known !== undefined) return ProjectMoveStore.moveRecord(known);
      const card =
        input.turnItemId === undefined
          ? undefined
          : yield* cardOf(input.threadId, input.turnItemId);
      if (input.turnItemId !== undefined && card?.handoffStatus !== "pending") {
        return yield* refuse("This request to move was already answered.");
      }
      const { project, machine, threads: planned, notes } = yield* check(input);
      const move: StoredMove = {
        moveId: input.moveId,
        projectId: project.id,
        state: "preparing",
        threadId: input.threadId,
        ...(input.turnItemId === undefined ? {} : { turnItemId: input.turnItemId }),
        ...(card?.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: card.continuationPrompt }),
        scope: input.threadIds === undefined ? "project" : "threads",
        from: { environmentId: hereId, label: yield* label },
        to: { environmentId: machine.environmentId, label: machine.label },
        toProjectId: null,
        whenBusy: input.whenBusy ?? "stop",
        leaveFiles: input.leaveFiles === true,
        startedAt: DateTime.formatIso(yield* DateTime.now),
        threads: planned,
        notes,
      };
      yield* store.save(move).pipe(unreadable);
      yield* acceptCardFor(move).pipe(Effect.ignoreCause({ log: true }));
      yield* forkRun(move.moveId);
      return ProjectMoveStore.moveRecord(move);
    },
    // Two clicks, or two clients, are one move. A client that stops waiting does not stop it.
    (effect) => Effect.uninterruptible(starting.withPermit(effect)),
  );

  const own = Effect.fnUntraced(function* (input: ProjectMoveRefInput) {
    const move = yield* load(input.moveId);
    return move.threadId === input.threadId ? move : yield* missing;
  });

  const retry: ProjectMove["Service"]["retry"] = Effect.fn("ProjectMove.retry")(
    function* (input) {
      const move = yield* own(input);
      if (move.state !== "failed" && move.state !== "cancelled") {
        return ProjectMoveStore.moveRecord(move);
      }
      const { threads: planned, notes } = yield* check({
        threadId: move.threadId,
        environmentId: move.to.environmentId,
        ...(move.turnItemId === undefined ? {} : { turnItemId: move.turnItemId }),
        ...(move.scope === "project"
          ? {}
          : { threadIds: move.threads.map((thread) => thread.threadId) }),
      });
      // The last try may be telling its agent still; the new one must not be taken for it.
      yield* FiberMap.remove(running, move.moveId);
      const startedAt = DateTime.formatIso(yield* DateTime.now);
      const again = yield* change(
        move.moveId,
        ({ cancelled: _cancelled, detail: _detail, told: _told, ...current }) => ({
          ...current,
          state: "preparing",
          startedAt,
          threads: planned,
          notes,
        }),
      );
      yield* forkRun(move.moveId);
      return ProjectMoveStore.moveRecord(again);
    },
    (effect) => starting.withPermit(effect),
  );

  const cancel: ProjectMove["Service"]["cancel"] = Effect.fn("ProjectMove.cancel")(
    function* (input) {
      const move = yield* own(input);
      if (ProjectMoveStore.isMoveOver(move)) return ProjectMoveStore.moveRecord(move);
      const cancelled = yield* change(move.moveId, (current) => ({ ...current, cancelled: true }));
      return ProjectMoveStore.moveRecord(cancelled);
    },
  );

  const isCloning = (there: ProjectDestination) =>
    there.repositories.some((repository) => repository.state === "cloning");

  const addCopy: ProjectMove["Service"]["addCopy"] = Effect.fn("ProjectMove.addCopy")(function* ({
    projectId,
    environmentId,
  }) {
    const project = Option.getOrUndefined(yield* projects.getById(projectId).pipe(unreadable));
    if (project?.homeThreadId == null) {
      return yield* refuse("Add the copy from the machine that has the project's main thread.");
    }
    const machine = (yield* machines).find(
      (candidate) => candidate.environmentId === environmentId,
    );
    if (machine === undefined) return yield* refuse("That machine is not linked.");
    if (machine.problem !== null) return yield* refuse(machine.problem);
    const base = yield* planFor(project, new Map());
    const there = yield* ask(environmentId, { ...base.ask, prepare: true }).pipe(
      Effect.mapError((failure) => refuse(describe(failure, machine.label), failure)),
    );
    if (there.homeThreadId !== null) {
      return yield* refuse(`${project.title} already has a main thread on ${machine.label}.`);
    }
    const known = project.copies?.find((copy) => copy.environmentId === environmentId);
    if (there.projectId !== null && known?.projectId !== there.projectId) {
      yield* copies
        .remember({
          projectId,
          copy: {
            environmentId,
            projectId: there.projectId,
            label: machine.label,
            os: there.os,
            homeThreadId: null,
          },
          commandId: `project-copy-add:${yield* random.uuidV4()}`,
        })
        .pipe(unreadable);
    }
    if (isCloning(there)) {
      // Whoever asked may stop asking. A repository joins the copy once it is there.
      yield* FiberMap.run(running, `copy:${projectId}:${environmentId}`, { onlyIfMissing: true })(
        ask(environmentId, { ...base.ask, prepare: true }).pipe(
          Effect.delay(timing.cloneAskEvery),
          Effect.repeat({ while: isCloning }),
          Effect.timeoutOption(timing.cloneLimit),
          Effect.ignore({ log: true }),
        ),
      );
    }
    return there;
  });

  const releaseHome: ProjectMove["Service"]["releaseHome"] = Effect.fn("ProjectMove.releaseHome")(
    function* (projectId) {
      const project = Option.getOrUndefined(yield* projects.getById(projectId).pipe(unreadable));
      const copy = project?.copies?.find((candidate) => candidate.homeThreadId !== null);
      if (project === undefined || copy === undefined) return;
      const { environmentId, label: machine } = copy;
      const elsewhere = `The main thread of ${project.title} is on ${machine}`;
      if (Option.isSome(yield* store.underWay(projectId).pipe(unreadable))) {
        return yield* refuse(`${project.title} is still moving.`);
      }
      const { ask: question } = yield* planFor(project, new Map());
      const there = yield* ask(environmentId, question).pipe(
        Effect.mapError((failure) =>
          refuse(`${elsewhere}. ${describe(failure, machine)}`, failure),
        ),
      );
      if (there.homeThreadId !== null || there.moving) return yield* refuse(`${elsewhere}.`);
      yield* copies
        .homeGone({ projectId, environmentId, copyGone: there.projectId === null })
        .pipe(unreadable);
    },
    (effect) => starting.withPermit(effect),
  );

  const acceptCard: ProjectMove["Service"]["acceptCard"] = Effect.fn("ProjectMove.acceptCard")(
    function* (input) {
      const shell = yield* shellOf(input.threadId);
      const project =
        shell === null
          ? undefined
          : Option.getOrUndefined(yield* projects.getById(shell.projectId).pipe(unreadable));
      if (project?.homeThreadId !== input.threadId) return Option.none();
      const card =
        input.turnItemId === undefined
          ? undefined
          : yield* cardOf(input.threadId, input.turnItemId);
      const moveId = (yield* random.uuidV4()).replaceAll("-", "");
      const started = yield* start({
        threadId: input.threadId,
        environmentId: input.environmentId,
        moveId,
        ...(input.turnItemId === undefined ? {} : { turnItemId: input.turnItemId }),
        ...(card?.move?.threadIds === undefined ? {} : { threadIds: card.move.threadIds }),
      });
      return Option.some({
        state: "pending",
        handoffId: moveId,
        environmentId: started.to.environmentId,
        label: started.to.label,
      });
    },
  );

  const start_: ProjectMove["Service"]["start_"] = () =>
    forkParked(
      store.unfinished.pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Reading the unfinished project moves failed; retrying", { cause }),
        ),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- threads may be on their way, and only this finishes their move
        Effect.retry({ schedule: stepRetrySchedule }),
        Effect.flatMap(Effect.forEach((move) => forkRun(move.moveId), { discard: true })),
        Effect.ignoreCause({ log: true }),
      ),
    );

  return ProjectMove.of({
    plan,
    start,
    retry,
    cancel,
    addCopy,
    releaseHome,
    acceptCard,
    start_,
  });
});

export const layer = Layer.effect(ProjectMove, make);
