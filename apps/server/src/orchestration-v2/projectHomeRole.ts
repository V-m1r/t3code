import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2LatestVisibleMessageSummary,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { isSilentReply } from "@t3tools/shared/projectHome";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { reportLine } from "./reportLine.ts";

interface Engine<E> {
  readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E>;
}
type Projections = Pick<ProjectionStoreV2["Service"], "getThreadRecords">;
type Said = Pick<OrchestrationV2ConversationMessage, "role" | "runId" | "streaming" | "text">;

/** A report begins with where the work stands, in bold. An answer to the user does not. */
const boldStatus = (text: string) => reportLine(/^\*\*[^\n]+?\*\*/.exec(text.trim())?.[0] ?? "");

const isSaid = (message: Said) =>
  message.role === "assistant" && !message.streaming && !isSilentReply(message.text);

/** Whether a project's main thread replied in this run, also before its reply was recorded as sent. */
export const isProjectReply = (
  run: Pick<OrchestrationV2Run, "id">,
  projection: {
    readonly thread: Pick<OrchestrationV2AppThread, "captain">;
    readonly messages: ReadonlyArray<Said>;
  },
): boolean =>
  projection.thread.captain?.project === true &&
  projection.messages.some((message) => message.runId === run.id && isSaid(message));

/** The status where clients that do not know captains look for it. */
export const projectStatusMessage = (
  thread: Pick<OrchestrationV2AppThread, "id" | "captain" | "updatedAt">,
): OrchestrationV2LatestVisibleMessageSummary | null =>
  thread.captain?.project !== true || thread.captain.status === undefined
    ? null
    : {
        id: MessageId.make(`message:project-status:${thread.id}`),
        role: "assistant",
        text: thread.captain.status,
        updatedAt: thread.updatedAt,
      };

/**
 * Records what the main thread of a project said in a run as a sent message, and the status it
 * began with. A turn that says nothing records nothing, so like a captain's it ends quietly.
 */
export const recordProjectReply = Effect.fn("ProjectHome.recordReply")(function* <E>(
  engine: Engine<E>,
  projections: Projections,
  run: Pick<OrchestrationV2Run, "id" | "threadId" | "status">,
) {
  if (run.status !== "completed") return;
  const { messages, thread } = yield* projections.getThreadRecords(run.threadId, ["messages"], {
    messageRoles: ["assistant"],
    messageRunIds: [run.id],
  });
  const text = messages.findLast(isSaid)?.text;
  if (text === undefined) return;
  const status = boldStatus(text) || (thread.captain?.status === undefined ? reportLine(text) : "");
  yield* engine.dispatch({
    type: "project-home.record",
    commandId: CommandId.make(`server:project-reply:${run.id}`),
    threadId: run.threadId,
    reply: { runId: run.id, text },
    ...(status === "" ? {} : { status }),
  });
});

/** How many replies back a status is looked for, for a main thread that has no role yet. */
const STATUS_WITHIN = 8;

/**
 * Makes the main thread of every project a captain, and ends the role of one that no longer is.
 * `homeThreadId` decides; this only follows it, also for projects from before captains.
 */
export const syncProjectHomes = Effect.fn("ProjectHome.syncRoles")(function* <E>(
  engine: Engine<E>,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly threadId: ThreadId; readonly isHome: 0 | 1 }>`
    SELECT home.thread_id AS "threadId", 1 AS "isHome"
    FROM projection_projects AS project
    JOIN orchestration_v2_projection_threads AS home ON home.thread_id = project.home_thread_id
    WHERE project.deleted_at IS NULL AND home.deleted_at IS NULL
      AND json_extract(home.payload_json, '$.captain.project') IS NOT 1
    UNION ALL
    SELECT former.thread_id, 0
    FROM orchestration_v2_projection_threads AS former
    WHERE former.deleted_at IS NULL
      AND json_extract(former.payload_json, '$.captain.project') = 1
      AND NOT EXISTS (
        SELECT 1 FROM projection_projects AS project
        WHERE project.home_thread_id = former.thread_id AND project.deleted_at IS NULL
      )
  `.pipe(NodeSqliteClient.readOnly);
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  yield* Effect.forEach(
    rows,
    Effect.fnUntraced(function* ({ isHome, threadId }) {
      const command = {
        type: "project-home.record",
        commandId: CommandId.make(`server:project-home-role:${threadId}:${now}`),
        threadId,
        isHome: isHome === 1,
      } as const;
      if (isHome === 0) return yield* engine.dispatch(command);
      const replies = yield* sql<{
        readonly runId: OrchestrationV2Run["id"];
        readonly text: string;
        readonly isLatest: 0 | 1;
      }>`
        SELECT reply.run_id AS "runId", json_extract(reply.payload_json, '$.text') AS text,
          NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS later
            WHERE later.thread_id = run.thread_id AND later.ordinal > run.ordinal
              AND later.status <> 'queued'
          ) AS "isLatest"
        FROM orchestration_v2_projection_messages AS reply
        JOIN orchestration_v2_projection_runs AS run
          ON run.run_id = reply.run_id AND run.status = 'completed'
        WHERE reply.thread_id = ${threadId} AND reply.role = 'assistant' AND reply.streaming = 0
        ORDER BY reply.created_at DESC, reply.message_id DESC
        LIMIT ${STATUS_WITHIN}
      `.pipe(NodeSqliteClient.readOnly);
      const said = replies.filter(({ text }) => !isSilentReply(text));
      const status =
        said.map(({ text }) => boldStatus(text)).find((line) => line !== "") ??
        reportLine(said[0]?.text ?? "");
      const last = said.find(({ isLatest }) => isLatest === 1);
      yield* engine.dispatch({
        ...command,
        ...(status === "" ? {} : { status }),
        ...(last === undefined ? {} : { reply: { runId: last.runId, text: last.text } }),
      });
    }),
    { discard: true },
  );
});
