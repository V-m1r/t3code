import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Notification,
} from "@t3tools/contracts/orchestrationV2";
import {
  ProjectMoveMachine,
  type ProjectMoveRecord,
  ProjectMoveWhenBusy,
} from "@t3tools/contracts/projectMove";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

const StoppedThread = Schema.Struct({
  /** The turns the move cut off. Their end is no news to the main thread. */
  runIds: Schema.Array(RunId),
  /** The question or approval it was waiting on. */
  openRequest: Schema.optionalKey(Schema.String),
  /** What it ran in the background, such as a dev server, and whether it waited for that. */
  background: Schema.optionalKey(Schema.Array(Schema.String)),
  awaited: Schema.optionalKey(Schema.Literal(true)),
  /** The turns that waited for it. They go on there, so what looks like their end is no news. */
  backgroundRunIds: Schema.optionalKey(Schema.Array(RunId)),
  /** The messages that waited in it, in order. */
  queued: Schema.Array(
    Schema.Struct({
      messageId: MessageId,
      text: Schema.String,
      createdBy: OrchestrationV2ConversationMessage.fields.createdBy,
      creationSource: OrchestrationV2ConversationMessage.fields.creationSource,
      senderThreadId: Schema.optionalKey(ThreadId),
      notification: Schema.optionalKey(OrchestrationV2Notification),
    }),
  ),
});
export type StoppedThread = typeof StoppedThread.Type;

/** What was saved earlier is cut off already, so a second stop only adds to it. */
export const mergeStopped = (
  before: StoppedThread | undefined,
  now: StoppedThread,
): StoppedThread => {
  if (before === undefined) return now;
  const known = new Set(before.queued.map(({ messageId }) => messageId));
  const openRequest = now.openRequest ?? before.openRequest;
  const background = new Set([...(before.background ?? []), ...(now.background ?? [])]);
  const backgroundRunIds = new Set([
    ...(before.backgroundRunIds ?? []),
    ...(now.backgroundRunIds ?? []),
  ]);
  return {
    runIds: [...new Set([...before.runIds, ...now.runIds])],
    ...(openRequest === undefined ? {} : { openRequest }),
    ...(background.size === 0 ? {} : { background: [...background] }),
    ...(before.awaited === true || now.awaited === true ? { awaited: true } : {}),
    ...(backgroundRunIds.size === 0 ? {} : { backgroundRunIds: [...backgroundRunIds] }),
    queued: [...before.queued, ...now.queued.filter(({ messageId }) => !known.has(messageId))],
  };
};

const StoredMoveThread = Schema.Struct({
  threadId: ThreadId,
  /** Chosen when the move starts, so a restart or a repeated send lands on the same thread. */
  handoffId: Schema.String,
  title: Schema.String,
  main: Schema.optionalKey(Schema.Literal(true)),
  /** The thread's own `handoff` is the truth; this is the to-do list. */
  state: Schema.Literals(["waiting", "stopping", "moving", "moved", "stays"]),
  movedThreadId: Schema.optionalKey(ThreadId),
  reason: Schema.optionalKey(Schema.String),
  changedFiles: Schema.optionalKey(NonNegativeInt),
  /** What stopping it interrupted, saved before anything was stopped. */
  stopped: Schema.optionalKey(StoppedThread),
  /** Its stop was undone here, so a restart does not send that twice. */
  givenBack: Schema.optionalKey(Schema.Literal(true)),
  /** The branches as they left, to tell a branch nobody touched since from one with new work. */
  sent: Schema.optionalKey(
    Schema.Array(Schema.Struct({ key: Schema.String, branch: Schema.String, tip: Schema.String })),
  ),
});
export type StoredMoveThread = typeof StoredMoveThread.Type;

const StoredProjectMove = Schema.Struct({
  moveId: Schema.String,
  projectId: ProjectId,
  state: Schema.Literals(["preparing", "moving", "finished", "failed", "cancelled"]),
  /** The main thread that asked, and the card it asked with. */
  threadId: ThreadId,
  turnItemId: Schema.optionalKey(TurnItemId),
  scope: Schema.Literals(["project", "threads"]),
  from: ProjectMoveMachine,
  to: ProjectMoveMachine,
  /** What the machine there runs, once it answered. */
  toOs: Schema.optionalKey(ExecutionEnvironmentPlatformOs),
  /** What the agent that asked said is left to do. */
  continuationPrompt: Schema.optionalKey(Schema.String),
  /** The project there, once it is prepared. */
  toProjectId: Schema.NullOr(ProjectId),
  /** The main thread there, once it moved. */
  toHomeThreadId: Schema.optionalKey(ThreadId),
  whenBusy: ProjectMoveWhenBusy,
  leaveFiles: Schema.Boolean,
  startedAt: IsoDateTime,
  detail: Schema.optionalKey(Schema.String),
  /** The user stopped it: what has not left yet stays. */
  cancelled: Schema.optionalKey(Schema.Literal(true)),
  threads: Schema.Array(StoredMoveThread),
  notes: Schema.Array(Schema.String),
  /** The main thread heard how it ended. */
  told: Schema.optionalKey(Schema.Literal(true)),
});
export type StoredProjectMove = typeof StoredProjectMove.Type;

const StoredProjectMoveJson = Schema.fromJsonString(StoredProjectMove);
const encodeMove = Schema.encodeEffect(StoredProjectMoveJson);
const decodeMove = Schema.decodeUnknownEffect(StoredProjectMoveJson);

export const isMoveOver = (move: Pick<StoredProjectMove, "state">) =>
  move.state === "finished" || move.state === "failed" || move.state === "cancelled";

/** The move as its user sees it. */
export const moveRecord = (move: StoredProjectMove): ProjectMoveRecord => ({
  moveId: move.moveId,
  threadId: move.threadId,
  from: move.from,
  to: move.to,
  state: move.state,
  ...(move.detail === undefined ? {} : { detail: move.detail.slice(0, 1_000) }),
  threads: move.threads.map((thread) => ({
    threadId: thread.threadId,
    title: thread.title,
    ...(thread.main === undefined ? {} : { main: thread.main }),
    state: thread.state === "stopping" ? ("moving" as const) : thread.state,
    ...(thread.movedThreadId === undefined ? {} : { movedThreadId: thread.movedThreadId }),
    ...(thread.reason === undefined ? {} : { reason: thread.reason.slice(0, 1_000) }),
    ...(thread.changedFiles === undefined ? {} : { changedFiles: thread.changedFiles }),
  })),
  notes: move.notes.map((note) => note.slice(0, 1_000)),
});

export class ProjectMoveStoreError extends Schema.TaggedError<ProjectMoveStoreError>()(
  "ProjectMoveStoreError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return "T3 Code could not read or save how the project's move goes.";
  }
}

/** The moves of this machine's projects, each saved before the step it describes. */
export class ProjectMoveStore extends Context.Service<
  ProjectMoveStore,
  {
    readonly get: (
      moveId: string,
    ) => Effect.Effect<Option.Option<StoredProjectMove>, ProjectMoveStoreError>;
    readonly save: (move: StoredProjectMove) => Effect.Effect<void, ProjectMoveStoreError>;
    /** Changes a move as it is stored now, one change at a time. None for a move that is not. */
    readonly update: (
      moveId: string,
      change: (move: StoredProjectMove) => StoredProjectMove,
    ) => Effect.Effect<Option.Option<StoredProjectMove>, ProjectMoveStoreError>;
    /** Moves a restart has to continue, or whose end the main thread has not heard. */
    readonly unfinished: Effect.Effect<ReadonlyArray<StoredProjectMove>, ProjectMoveStoreError>;
    /** The move that is under way for a project, if any. */
    readonly underWay: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<StoredProjectMove>, ProjectMoveStoreError>;
    /** What a move cut off of this run: its turn, or what it waited for after that. */
    readonly stoppedRun: (
      projectId: ProjectId,
      runId: RunId,
    ) => Effect.Effect<"turn" | "background" | null, ProjectMoveStoreError>;
    /** The tips `branch` of a repository had each time it left this machine. */
    readonly sentTips: (input: {
      readonly projectId: ProjectId;
      readonly key: string;
      readonly branch: string;
    }) => Effect.Effect<ReadonlyArray<string>, ProjectMoveStoreError>;
  }
>()("t3/peer/handoff/ProjectMoveStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const locks = yield* KeyedLock.make<string>();
  const failed =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.mapError(effect, (cause) => new ProjectMoveStoreError({ operation, cause }));

  const read = (
    rows: Effect.Effect<ReadonlyArray<{ readonly payload: string }>, SqlError.SqlError>,
  ) =>
    rows.pipe(
      NodeSqliteClient.readOnly,
      Effect.flatMap(Effect.forEach(({ payload }) => decodeMove(payload))),
    );

  const get: ProjectMoveStore["Service"]["get"] = (moveId) =>
    read(sql`SELECT payload_json AS payload FROM project_moves WHERE move_id = ${moveId}`).pipe(
      Effect.map((moves) => Option.fromUndefinedOr(moves[0])),
      failed("get"),
    );

  const save: ProjectMoveStore["Service"]["save"] = Effect.fn("ProjectMoveStore.save")(function* (
    move,
  ) {
    const payload = yield* encodeMove(move);
    const now = DateTime.formatIso(yield* DateTime.now);
    // A told, finished move is history: nothing continues it.
    const state = isMoveOver(move) && move.told !== true ? "ended" : move.state;
    yield* sql`
        INSERT INTO project_moves (move_id, project_id, state, payload_json, updated_at)
        VALUES (${move.moveId}, ${move.projectId}, ${state}, ${payload}, ${now})
        ON CONFLICT (move_id) DO UPDATE SET
          state = excluded.state, payload_json = excluded.payload_json,
          updated_at = excluded.updated_at
      `;
  }, failed("save"));

  const update: ProjectMoveStore["Service"]["update"] = Effect.fn("ProjectMoveStore.update")(
    function* (moveId, change) {
      return yield* locks.withLock(
        moveId,
        Effect.gen(function* () {
          const stored = yield* get(moveId);
          if (Option.isNone(stored)) return stored;
          const next = change(stored.value);
          if (next !== stored.value) yield* save(next);
          return Option.some(next);
        }).pipe(Effect.uninterruptible),
      );
    },
  );

  const unfinished = read(
    sql`
      SELECT payload_json AS payload FROM project_moves
      WHERE state IN ('preparing', 'moving', 'ended') ORDER BY updated_at
    `,
  ).pipe(failed("unfinished"));

  const underWay: ProjectMoveStore["Service"]["underWay"] = (projectId) =>
    read(
      sql`
        SELECT payload_json AS payload FROM project_moves
        WHERE project_id = ${projectId} AND state IN ('preparing', 'moving')
      `,
    ).pipe(
      Effect.map((moves) => Option.fromUndefinedOr(moves[0])),
      failed("underWay"),
    );

  const stoppedRun: ProjectMoveStore["Service"]["stoppedRun"] = (projectId, runId) =>
    sql<{ readonly part: "turn" | "background" }>`
      SELECT CASE cut.key WHEN 'runIds' THEN 'turn' ELSE 'background' END AS part
      FROM project_moves AS move,
        json_each(move.payload_json, '$.threads') AS thread,
        json_each(thread.value, '$.stopped') AS cut,
        json_each(CASE WHEN cut.key IN ('runIds', 'backgroundRunIds') THEN cut.value ELSE '[]' END)
          AS run
      WHERE move.project_id = ${projectId} AND run.value = ${runId}
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.part ?? null),
      failed("stoppedRun"),
    );

  const sentTips: ProjectMoveStore["Service"]["sentTips"] = ({ projectId, key, branch }) =>
    sql<{ readonly tip: string }>`
      SELECT DISTINCT json_extract(sent.value, '$.tip') AS tip
      FROM project_moves AS move,
        json_each(move.payload_json, '$.threads') AS thread,
        json_each(thread.value, '$.sent') AS sent
      WHERE move.project_id = ${projectId}
        AND json_extract(sent.value, '$.key') = ${key}
        AND json_extract(sent.value, '$.branch') = ${branch}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.map(({ tip }) => tip)),
      failed("sentTips"),
    );

  return ProjectMoveStore.of({ get, save, update, unfinished, underWay, stoppedRun, sentTips });
});

export const layer = Layer.effect(ProjectMoveStore, make);
