import {
  CommandId,
  type EnvironmentId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { isThreadMoveMessage } from "@t3tools/contracts/orchestratorMcp";
import { ProjectCopies, type ProjectCopy } from "@t3tools/contracts/project";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { latestRootProviderFailure, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as ProjectMoveStore from "../peer/handoff/ProjectMoveStore.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { isPeerTransportFailure } from "../peer/PeerMcpClient.ts";
import { answerIt } from "../peer/remoteQuestion.ts";
import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import { projectHomeNoticeId } from "./NotificationMailbox.ts";
import { cancelledBeforeStart, runOutcome } from "./RestartBackgroundNote.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** How long a thread rests before its home hears of a run the home did not start. */
const QUIET = Duration.minutes(5);
/** How long a thread waits on the user before its home hears of it. */
const WAITING = Duration.minutes(1);
/** One wait's length. The wait then starts again, so no run is too long to report. */
const WAIT_MS = Duration.toMillis(Duration.hours(24));
/** A run nobody was counting on yet, such as one from before the home, is news only as it ends. */
const JUST_ENDED = Duration.minutes(1);
const REASON_MAX_LENGTH = 300;

/** A home on a machine that is off can be away for days, and still wants to hear. */
const awayBackoff = Schedule.exponential(Duration.seconds(2)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
);

const retryBackoff = Schedule.exponential(Duration.seconds(2)).pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(5))),
  ),
  Schedule.upTo({ duration: Duration.hours(24) }),
);

/**
 * Tells a project's home about its other threads, and about those it started in other projects:
 * each run that ends, whoever started it, and a thread that waits on the user. It follows events,
 * so nothing registers a run with it.
 */
export class ProjectHomeReactor extends Context.Service<
  ProjectHomeReactor,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/orchestration-v2/ProjectHomeReactor") {}

interface Place {
  readonly homeId: ThreadId;
  readonly projectId: ProjectId;
  /** Set when the home is on a linked machine, with the project as that one knows it. */
  readonly linked?: Pick<ProjectCopy, "environmentId" | "projectId" | "label"> | undefined;
  /** Where this thread went on, when it moved to the home's machine before its news was told. */
  readonly movedTo?: ThreadId | undefined;
}

/** The home cannot listen right now: it is on its way to another machine, or that one is away. */
class ProjectHomeAwayError extends Schema.TaggedError<ProjectHomeAwayError>()(
  "ProjectHomeAwayError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const decodeCopies = Schema.decodeUnknownOption(Schema.fromJsonString(ProjectCopies));

const isApproval = Schema.is(ProviderRequestKind);
const waitsOnUser = (request: OrchestrationV2RuntimeRequest) =>
  request.status === "pending" && (request.kind === "user_input" || isApproval(request.kind));

const CARD_TYPES = ["secret_request", "link_request"] as const;
const isWaitingCard = (
  item: OrchestrationV2TurnItem,
): item is Extract<OrchestrationV2TurnItem, { type: (typeof CARD_TYPES)[number] }> =>
  (item.type === "secret_request" || item.type === "link_request") && item.status === "waiting";

/** What only the user can do, in the thread itself. Nothing here comes from the card. */
const USER_STEPS = {
  approval: { summary: "needs approval", waitsFor: "the user's approval" },
  secret_request: {
    summary: "needs a login or secret",
    waitsFor: "the user to sign in or enter a secret",
  },
  link_request: { summary: "needs a machine linked", waitsFor: "the user to link a machine" },
  background: {
    summary: "needs the user to finish a step",
    waitsFor: "a step only the user can finish, such as a sign-in",
  },
} as const;

/** The waits an event may have opened; what is still open is read once they are due. */
function waitsBegunBy(
  event: OrchestrationV2DomainEvent,
): ReadonlyArray<{ readonly id: string; readonly since: DateTime.Utc }> {
  if (event.type === "runtime-request.updated")
    return waitsOnUser(event.payload)
      ? [{ id: event.payload.id, since: event.payload.createdAt }]
      : [];
  if (event.type === "turn-item.updated")
    return isWaitingCard(event.payload)
      ? [{ id: event.payload.id, since: event.payload.startedAt ?? event.occurredAt }]
      : [];
  if (event.type !== "provider-thread.updated") return [];
  return (event.payload.pendingBackgroundTasks ?? []).flatMap((task) =>
    task.needsUserAction === true
      ? [{ id: backgroundWaitId(event.threadId, task.taskId), since: event.occurredAt }]
      : [],
  );
}

interface Wait {
  readonly id: string;
  readonly since: DateTime.Utc;
  readonly need: "question" | keyof typeof USER_STEPS;
}

const isPullRequestWake = ({ notification }: OrchestrationV2ConversationMessage) =>
  notification?.source.kind === "monitor" && notification.source.pullRequest !== undefined;

/**
 * Whether checks still run on a pull request this thread watches. A watch that holds its thread
 * until the merge is no reason to wait: the user merges once they hear that it is ready.
 */
const awaitsChecks = (thread: OrchestrationV2ThreadShell | null) =>
  thread?.pullRequests?.some(
    ({ snapshot, source, watch }) =>
      watch !== undefined &&
      watch.checksPending !== false &&
      source !== "stack-dismissed" &&
      (snapshot === null || snapshot.state === "open"),
  ) === true;

const backgroundWaitId = (threadId: ThreadId, taskId: string) => `${threadId}:${taskId}`;

function startedBy(message: OrchestrationV2ConversationMessage, homeId: ThreadId) {
  if (message.senderThreadId === homeId) return "You";
  if (message.scheduledTaskId !== undefined) return "A schedule";
  if (isPullRequestWake(message)) return "A pull request watch";
  if (message.notification !== undefined || message.delegatedCompletion !== undefined)
    return "Its own background work";
  if (message.createdBy === "user") return "The user";
  if (message.senderThreadId !== undefined || message.linkedSender !== undefined)
    return "Another thread";
  return message.createdBy === "agent" ? "An outside agent or the t3 command" : "T3 Code";
}

const ENDINGS = {
  completed: { verb: "finished", outcome: "completed" },
  failed: { verb: "failed", outcome: "failed" },
  stopped: { verb: "was stopped before it finished", outcome: "cancelled" },
} as const;

/**
 * News for a project's main thread. The ids come from what it is about, so a second report of the
 * same thing is a replay, also across a restart. `from` names the other machine it comes from.
 */
export const projectHomeNotice = (input: {
  readonly homeId: ThreadId;
  readonly key: string;
  readonly threadId?: ThreadId | undefined;
  readonly from?: { readonly environmentId: EnvironmentId } | undefined;
  readonly text: string;
  readonly outcome: OrchestrationV2Notification["outcome"];
  readonly summary: string;
  readonly detail?: string | undefined;
}) => {
  const key = input.from === undefined ? input.key : `${input.from.environmentId}:${input.key}`;
  const { threadId } = input;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`server:project-home:${key}`),
    threadId: input.homeId,
    messageId: projectHomeNoticeId(key),
    text: input.text,
    notification: {
      source: {
        kind: "system",
        // Clients look a launched thread up here, where another machine's is not.
        ...(threadId === undefined || input.from !== undefined
          ? {}
          : { launchedThreadId: threadId }),
      },
      ...(threadId === undefined
        ? {}
        : {
            threads: [
              {
                threadId,
                ...(input.from === undefined ? {} : { environmentId: input.from.environmentId }),
              },
            ],
          }),
      outcome: input.outcome,
      summary: input.summary,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
    },
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  } as const;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const peers = yield* PeerForwarding.PeerForwarding;
  const moves = yield* ProjectMoveStore.ProjectMoveStore;
  const environmentId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  /** The home that hears about this thread. All a project without one costs is this lookup. */
  const homeOf = Effect.fn("ProjectHomeReactor.homeOf")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<Place | undefined, SqlError.SqlError> {
    const [row] = yield* sql<{
      readonly homeId: ThreadId | null;
      readonly projectId: ProjectId;
      readonly copies: string;
      readonly handoff: string | null;
      readonly movedTo: ThreadId | null;
      readonly movedToMachine: EnvironmentId | null;
    }>`
      SELECT home.thread_id AS "homeId", project.project_id AS "projectId",
        project.copies_json AS copies,
        CASE WHEN project.copies_json <> '[]'
          THEN json_extract(thread.payload_json, '$.handoff.state') END AS handoff,
        CASE WHEN project.copies_json <> '[]'
          THEN json_extract(thread.payload_json, '$.handoff.threadId') END AS "movedTo",
        CASE WHEN project.copies_json <> '[]'
          THEN json_extract(thread.payload_json, '$.handoff.environmentId') END AS "movedToMachine"
      FROM orchestration_v2_projection_threads AS thread
      JOIN projection_projects AS project ON project.project_id IN (
        thread.project_id,
        (SELECT launcher.project_id FROM projection_projects AS launcher
          WHERE launcher.home_thread_id = json_extract(thread.payload_json, '$.launchedFrom.threadId'))
      )
      LEFT JOIN orchestration_v2_projection_threads AS home
        ON home.thread_id = project.home_thread_id
        AND home.deleted_at IS NULL AND home.archived_at IS NULL
      WHERE thread.thread_id = ${threadId}
        AND thread.thread_id IS NOT project.home_thread_id
        AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
        AND project.deleted_at IS NULL
        AND (home.thread_id IS NOT NULL OR project.copies_json <> '[]')
      ORDER BY project.project_id = thread.project_id DESC
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    if (row === undefined) return undefined;
    const { homeId, projectId } = row;
    if (homeId !== null) return { homeId, projectId };
    const copy = Option.getOrElse(decodeCopies(row.copies), () => []).find(
      (entry) => entry.homeThreadId !== null,
    );
    // An old main thread that moved away is a thread of the project like any other, with no news.
    if (copy === undefined || copy.homeThreadId === null) return undefined;
    const moved = row.handoff === "departed" && row.movedToMachine === copy.environmentId;
    if (moved && row.movedTo === copy.homeThreadId) return undefined;
    return {
      homeId: copy.homeThreadId,
      projectId,
      linked: copy,
      ...(moved && row.movedTo !== null ? { movedTo: row.movedTo } : {}),
    };
  });

  const owe = (threadId: ThreadId, runId: RunId) => sql`
    INSERT INTO project_home_reports (run_id, thread_id) VALUES (${runId}, ${threadId})
    ON CONFLICT (run_id) DO NOTHING
  `;
  const isOwed = (runId: RunId) =>
    sql`SELECT 1 FROM project_home_reports WHERE run_id = ${runId}`.pipe(
      Effect.map((rows) => rows.length > 0),
    );
  const settle = (runId: RunId) => sql`DELETE FROM project_home_reports WHERE run_id = ${runId}`;

  const sleepUntil = (at: DateTime.Utc) =>
    Effect.flatMap(DateTime.now, (now) =>
      Effect.sleep(Duration.max(Duration.zero, DateTime.distance(now, at))),
    );

  const tell = Effect.fn("ProjectHomeReactor.tell")(function* (input: {
    readonly place: Place;
    readonly key: string;
    readonly threadId: ThreadId;
    readonly text: string;
    readonly outcome: OrchestrationV2Notification["outcome"];
    readonly summary: string;
    readonly detail?: string | undefined;
  }) {
    const { place, detail, ...news } = input;
    const notice = { ...news, ...(detail === undefined ? {} : { detail }) };
    const { linked } = place;
    if (linked === undefined) {
      const home = yield* threads.getThreadShell(place.homeId);
      if (home?.handoff?.state === "departing") {
        return yield* new ProjectHomeAwayError({ reason: "The home is moving." });
      }
      yield* threads.dispatch(projectHomeNotice({ ...notice, homeId: place.homeId }));
      return;
    }
    const { told } = yield* peers
      .call(
        {
          environmentId,
          requestNamespace: "project-home",
          thread: undefined,
          client: { sessionId: "project-home", label: "Project home", access: "full-access" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        ProjectToolkit.tools.t3_project_report,
        linked.environmentId,
        {
          projectId: linked.projectId,
          from: { environmentId, projectId: place.projectId },
          notice,
        },
      )
      .pipe(
        Effect.catchIf(isPeerTransportFailure, (cause) =>
          Effect.fail(new ProjectHomeAwayError({ reason: `${linked.label} is away.`, cause })),
        ),
      );
    if (!told) return yield* new ProjectHomeAwayError({ reason: "The home is not there now." });
  });

  /** Whether `message` came from the project's home, on whichever machine that is. */
  const isFromHome = (message: OrchestrationV2ConversationMessage, { homeId, linked }: Place) =>
    // The home asked for the move as well, so the thread goes on for it.
    isThreadMoveMessage(message) ||
    (linked === undefined
      ? message.senderThreadId === homeId
      : message.linkedSender?.environmentId === linked.environmentId &&
        message.linkedSender.threadId === homeId);

  /** Stopped to move, it goes on there or here, and that turn's end is the news. */
  const wasStoppedToMove = Effect.fnUntraced(function* (
    projectId: ProjectId,
    run: Pick<OrchestrationV2Run, "id" | "status">,
  ) {
    const part = yield* moves.stoppedRun(projectId, run.id).pipe(Effect.orElseSucceed(() => null));
    return part === "background" || (part === "turn" && run.status !== "completed");
  });

  /** A restart cuts a run and carries it on as a new one. Both are the first run's one report. */
  const firstRun = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const seen = new Set([run.id]);
    let first = run;
    while (
      first.restartContinuationOfRunId !== undefined &&
      !seen.has(first.restartContinuationOfRunId)
    ) {
      const { runs } = yield* threads.getThreadRecords(run.threadId, ["runs"], {
        runIds: [first.restartContinuationOfRunId],
      });
      if (runs[0] === undefined) break;
      first = runs[0];
      seen.add(first.id);
    }
    return first;
  });

  /** Later work reports itself as it ends. Idle compactions are T3 Code's own and never report. */
  const workedAgainAfter = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const { runs } = yield* threads.getThreadRecords(run.threadId, ["runs"], {
      latestRunLimit: 5,
    });
    const later = runs.filter(
      (candidate) =>
        candidate.id !== run.id &&
        runRanAfter(candidate, run) &&
        candidate.status !== "queued" &&
        candidate.status !== "rolled_back" &&
        !cancelledBeforeStart(candidate),
    );
    if (later.length === 0) return false;
    const { messages } = yield* threads.getThreadRecords(run.threadId, ["messages"], {
      messageIds: later.map((candidate) => candidate.userMessageId),
    });
    return messages.some((message) => message.idleCompaction === undefined);
  });

  let pullRequestsChanged = Deferred.makeUnsafe<void>();
  /** Waits while checks run on a pull request the thread sees through. False if none did. */
  const awaitChecks = Effect.fnUntraced(function* (threadId: ThreadId) {
    for (let waited = false; ; waited = true) {
      const changed = pullRequestsChanged;
      if (!awaitsChecks(yield* threads.getThreadShell(threadId))) return waited;
      yield* Deferred.await(changed);
    }
  });

  const reportRun = Effect.fn("ProjectHomeReactor.reportRun")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const place = yield* homeOf(threadId);
    if (place === undefined) return;
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    if (!isListedThreadLineage(thread.lineage) || isDelegatedAppThread(thread)) return;

    const awaitEnd = (untilDelegatedWorkSettled: boolean) =>
      threads
        .waitForThread({
          projectId: thread.projectId,
          threadId,
          runId,
          untilDelegatedWorkSettled,
          timeoutMs: WAIT_MS,
        })
        .pipe(
          Effect.repeat({ while: ({ timedOut }) => timedOut }),
          Effect.map(({ resultRun, run }) => resultRun ?? run),
        );
    const ended = yield* awaitEnd(false);
    if (ended === null || ended.status === "rolled_back" || cancelledBeforeStart(ended)) return;
    if (yield* wasStoppedToMove(place.projectId, ended)) return;
    // What a failed run delegated can go on for long, and the failure is news now.
    const run = ended.status === "failed" ? ended : ((yield* awaitEnd(true)) ?? ended);
    // A wake to fix a check or answer a review is a run of its own, which then is the news.
    if (
      run.status === "completed" &&
      (yield* awaitChecks(threadId)) &&
      (yield* workedAgainAfter(run))
    )
      return;

    const asked = yield* firstRun(ended);
    // Work it delegated can end in a later run, which then has nothing left to report itself.
    const key = `run:${run.id === ended.id ? asked.id : (yield* firstRun(run)).id}`;
    if (yield* threads.hasReceipt(CommandId.make(`server:project-home:${key}`))) return;

    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      messageRunIds: [...new Set([asked.id, ended.id, run.id])],
    });
    const opening = messages.find((message) => message.id === asked.userMessageId);
    if (opening?.idleCompaction !== undefined) return;
    // Also a message it sent into a run someone else started.
    const awaitedByHome = messages.some((message) => isFromHome(message, place));
    const isWake = opening !== undefined && isPullRequestWake(opening);
    if (run.status !== "failed" && !awaitedByHome && !isWake) {
      yield* sleepUntil(DateTime.addDuration(run.completedAt ?? (yield* DateTime.now), QUIET));
      if (yield* workedAgainAfter(run)) return;
    }

    const reason =
      run.status === "failed"
        ? latestRootProviderFailure(
            run,
            (yield* threads.getThreadRecords(threadId, ["turnItems"], {
              turnItemRunIds: [run.id],
              turnItemTypes: ["error"],
            })).turnItems,
          )
            ?.message.replaceAll(/\s+/g, " ")
            .trim()
        : undefined;
    // The home or the title can have changed since.
    const current = yield* homeOf(threadId);
    if (current === undefined) return;
    const { title } = (yield* threads.getThreadRecords(threadId, [])).thread;
    const outcome = runOutcome(run);
    const { verb, outcome: reported } =
      ENDINGS[outcome === "completed" || outcome === "failed" ? outcome : "stopped"];
    const detail = reason ? graphemePrefix(reason, REASON_MAX_LENGTH) : undefined;
    // Its news can outlast its move: the thread is then read where it went on.
    const { linked, movedTo } = current;
    const ref =
      linked !== undefined && movedTo !== undefined
        ? { environmentId: linked.environmentId, threadId: movedTo }
        : { environmentId, threadId };
    yield* tell({
      place: current,
      key,
      threadId: ref.threadId,
      text: [
        `Thread ${formatThreadLink(ref, title)} ${verb}${detail === undefined ? "." : `: ${detail}`}`,
        ...(opening === undefined
          ? []
          : [
              `${isFromHome(opening, place) ? "You" : startedBy(opening, place.homeId)} started this run.`,
            ]),
        `Read it with t3_thread_read threadId ${ref.threadId}${
          linked === undefined || movedTo !== undefined ? "" : ` environmentId ${environmentId}`
        }.`,
      ].join("\n"),
      outcome: reported,
      summary: `Thread "${reportLabel(title) ?? threadId}" ${verb}`,
      detail,
    });
  });

  /** Everything the thread waits on the user for, the oldest first. */
  const openWaits = Effect.fnUntraced(function* (thread: OrchestrationV2ThreadShell) {
    const { providerThreads, runtimeRequests, turnItems } = yield* threads.getThreadRecords(
      thread.id,
      ["runtimeRequests", "turnItems", "providerThreads"],
      {
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: CARD_TYPES,
        turnItemStatuses: ["waiting"],
        providerThreadsWithPendingBackgroundTasksOnly: true,
      },
    );
    // A link card outlives its run, until the user writes again or a later run ends.
    const movedOnAt = [
      thread.latestUserAuthoredMessageAt,
      thread.latestRunCompletedAt == null ? null : thread.latestRunRequestedAt,
    ];
    const waits: ReadonlyArray<Wait> = [
      ...runtimeRequests.filter(waitsOnUser).map((request) => ({
        id: request.id,
        since: request.createdAt,
        need: request.kind === "user_input" ? ("question" as const) : ("approval" as const),
      })),
      ...turnItems.filter(isWaitingCard).flatMap((card) => {
        const since = card.startedAt ?? card.updatedAt;
        return card.type === "link_request" &&
          movedOnAt.some((at) => at != null && DateTime.isGreaterThan(at, since))
          ? []
          : [{ id: card.id, since, need: card.type }];
      }),
      ...providerThreads.flatMap(({ pendingBackgroundTasks, updatedAt }) =>
        (pendingBackgroundTasks ?? []).flatMap((task) =>
          task.needsUserAction !== true
            ? []
            : [
                {
                  id: backgroundWaitId(thread.id, task.taskId),
                  since:
                    task.needsUserActionAt === undefined
                      ? updatedAt
                      : DateTime.makeUnsafe(task.needsUserActionAt),
                  need: "background" as const,
                },
              ],
        ),
      ),
    ];
    return waits.toSorted(
      (left, right) => DateTime.Order(left.since, right.since) || (left.id < right.id ? -1 : 1),
    );
  });

  const reportWaiting = Effect.fn("ProjectHomeReactor.reportWaiting")(function* (
    threadId: ThreadId,
    waitId: string,
    since: DateTime.Utc,
  ) {
    const key = `request:${waitId}`;
    if (yield* threads.hasReceipt(CommandId.make(`server:project-home:${key}`))) return;
    yield* sleepUntil(DateTime.addDuration(since, WAITING));
    const place = yield* homeOf(threadId);
    const thread = yield* threads.getThreadShell(threadId);
    if (
      place === undefined ||
      thread === null ||
      // Where it went on, its agent asks again.
      thread.handoff?.state === "departing" ||
      thread.handoff?.state === "departed" ||
      !isListedThreadLineage(thread.lineage) ||
      isDelegatedAppThread(thread)
    )
      return;
    // An earlier wait that is still open already told the home that this thread waits.
    const [oldest] = yield* openWaits(thread);
    if (oldest?.id !== waitId) return;
    const link = formatThreadLink({ environmentId, threadId }, thread.title);
    const step = oldest.need === "question" ? undefined : USER_STEPS[oldest.need];
    const there = place.linked === undefined ? "" : ` environmentId ${environmentId}`;
    yield* tell({
      place,
      key,
      threadId,
      text:
        step === undefined
          ? place.linked === undefined
            ? `Thread ${link} is waiting for an answer.\nRead the question with t3_pending_request action read, threadId ${threadId}, requestId ${waitId}. Answer it with action respond if the user already told you the answer; otherwise ask the user, then answer it. If it is no longer pending, someone answered it.`
            : `Thread ${link} is waiting for an answer.\n${answerIt(environmentId, threadId, waitId)}`
          : `Thread ${link} is waiting for ${step.waitsFor}.\n${
              oldest.need === "background"
                ? "Only the user can do this, in that thread. Send them there and never ask for it here."
                : "Only the user can do this. They see it above the message box here, so end the turn there without writing, even if asked for a visible response, and never ask for it here."
            } To see what it is for, read it with t3_thread_read threadId ${threadId}${there}.`,
      outcome: "updated",
      summary: `Thread "${reportLabel(thread.title) ?? threadId}" ${step?.summary ?? "has a question"}`,
    });
  });

  /** Retries a failed read or write; a refusal ends the report. A shutdown keeps what is owed. */
  const untilTold = <E extends { readonly _tag: string }>(
    threadId: ThreadId,
    report: Effect.Effect<void, E>,
  ) =>
    report.pipe(
      // oxlint-disable-next-line t3code/no-unbounded-retry -- a machine can be off for days, and its hub still has to hear
      Effect.retry({
        schedule: awayBackoff,
        while: (error) => error._tag === "ProjectHomeAwayError",
      }),
      Effect.retry({
        schedule: retryBackoff,
        while: (error) =>
          error._tag === "SqlError" ||
          error._tag === "ThreadManagementProjectionLoadError" ||
          error._tag === "OrchestratorProjectionError" ||
          error._tag === "OrchestratorDispatchError",
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Telling a project's home about a thread failed", {
              threadId,
              cause,
            }),
      ),
    );

  const start: ProjectHomeReactor["Service"]["start"] = Effect.fn("ProjectHomeReactor.start")(
    function* () {
      const reports = yield* FiberMap.make<string>();
      const forkRun = (threadId: ThreadId, runId: RunId) =>
        FiberMap.run(reports, `run:${runId}`, { onlyIfMissing: true })(
          untilTold(threadId, reportRun(threadId, runId)).pipe(
            Effect.andThen(settle(runId)),
            Effect.ignoreCause({ log: true }),
          ),
        );
      const forkWaiting = (threadId: ThreadId, waitId: string, since: DateTime.Utc) =>
        FiberMap.run(reports, `request:${waitId}`, { onlyIfMissing: true })(
          untilTold(threadId, reportWaiting(threadId, waitId, since)),
        );

      // Runs for every domain event; most events return before any work is needed.
      const handle = Effect.fnUntraced(
        function* (event: OrchestrationV2DomainEvent) {
          if (event.type === "run.created") {
            if ((yield* homeOf(event.threadId)) !== undefined)
              yield* owe(event.threadId, event.payload.id);
            return;
          }
          if (event.type === "run.updated") {
            const run = event.payload;
            if (!ThreadManagement.isTerminalRunStatus(run.status)) return;
            if ((yield* homeOf(event.threadId)) === undefined) return;
            // An ended run is also written later, such as when it is rolled back.
            if (!(yield* isOwed(run.id))) {
              const endedAt = run.completedAt ?? event.occurredAt;
              if (Duration.isGreaterThan(DateTime.distance(endedAt, event.occurredAt), JUST_ENDED))
                return;
              yield* owe(event.threadId, run.id);
            }
            yield* forkRun(event.threadId, run.id);
            return;
          }
          if (event.type === "thread.pull-request-synced") {
            const changed = pullRequestsChanged;
            pullRequestsChanged = Deferred.makeUnsafe();
            yield* Deferred.succeed(changed, undefined);
            return;
          }
          const waits = waitsBegunBy(event);
          if (waits.length === 0 || (yield* homeOf(event.threadId)) === undefined) return;
          for (const { id, since } of waits) yield* forkWaiting(event.threadId, id, since);
        },
        (effect, event) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Reading a thread's news for its project's home failed", {
                threadId: event.threadId,
                cause,
              }),
            ),
          ),
      );

      /** What was open when the server stopped. A run still working reports from its own event. */
      const recover = Effect.gen(function* () {
        const owed = yield* sql<{
          readonly runId: RunId;
          readonly threadId: ThreadId;
          readonly status: OrchestrationV2Run["status"] | null;
        }>`
          SELECT report.run_id AS "runId", report.thread_id AS "threadId", run.status
          FROM project_home_reports AS report
          LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = report.run_id
        `;
        const waiting = yield* sql<{
          readonly waitId: string;
          readonly threadId: ThreadId;
          readonly since: string;
        }>`
          WITH told AS (
            SELECT thread.thread_id
            FROM projection_projects AS project
            JOIN orchestration_v2_projection_threads AS thread
              ON thread.project_id = project.project_id
            WHERE (project.home_thread_id IS NOT NULL OR project.copies_json <> '[]')
              AND project.deleted_at IS NULL
              AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
            UNION
            SELECT thread.thread_id
            FROM orchestration_v2_projection_threads AS thread
            JOIN projection_projects AS launcher
              ON launcher.home_thread_id = json_extract(thread.payload_json, '$.launchedFrom.threadId')
            WHERE thread.deleted_at IS NULL AND thread.archived_at IS NULL
          )
          SELECT request.runtime_request_id AS "waitId", request.thread_id AS "threadId",
            request.created_at AS since
          FROM told
          JOIN orchestration_v2_projection_runtime_requests AS request
            ON request.thread_id = told.thread_id AND request.status = 'pending'
          UNION ALL
          SELECT card.turn_item_id, card.thread_id,
            COALESCE(json_extract(card.payload_json, '$.startedAt'), card.updated_at)
          FROM told
          JOIN orchestration_v2_projection_turn_items AS card
            ON card.thread_id = told.thread_id AND card.status = 'waiting'
            AND ${sql.in("card.type", CARD_TYPES)}
        `;
        for (const { runId, status, threadId } of owed) {
          if (status === null || ThreadManagement.isTerminalRunStatus(status))
            yield* forkRun(threadId, runId);
        }
        for (const { since, threadId, waitId } of waiting) {
          yield* forkWaiting(threadId, waitId, DateTime.makeUnsafe(since));
        }
      });

      yield* forkParked(
        Effect.gen(function* () {
          // Taken first, so what ends while the open reports are read still arrives.
          const afterSequence = yield* eventSink.latestSequence();
          yield* recover;
          return afterSequence;
        }).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Reading what a project's home is owed failed; retrying", { cause }),
          ),
          Effect.retry(retryBackoff),
          Effect.flatMap((afterSequence) =>
            // Cards are turn items.
            Stream.runForEach(threads.streamReactorEvents("withTurnItems", afterSequence), handle),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("project home event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return ProjectHomeReactor.of({ start });
});

export const layer = Layer.effect(ProjectHomeReactor, make);
