import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROJECT_THREAD_ACTIVITY_MAX_LENGTH,
  type ProjectThreadActivity,
} from "@t3tools/contracts/projectHubRpc";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as EventSink from "./EventSink.ts";
import { reportLine } from "./reportLine.ts";

/** A working thread runs several tools a second, and nobody reads faster than this. */
const REFRESH_INTERVAL = "1 second";
const EVENT_BATCH_SIZE = 4096;
/** Commands and messages looked through for the last one with words of its own. */
const SAID_WITHIN = 40;

/**
 * What a project's working threads do right now, one short line each. A client watches one project
 * while it shows it, so thread shells stay free of a field that changes with every tool call.
 */
export class ProjectActivityService extends Context.Service<
  ProjectActivityService,
  {
    readonly stream: (projectId: ProjectId) => Stream.Stream<ReadonlyArray<ProjectThreadActivity>>;
  }
>()("t3/orchestration-v2/ProjectActivityService") {}

interface ActivityRow {
  readonly threadId: ThreadId;
  readonly runId: string;
  /** The task it is on, from its own list. */
  readonly step: string | null;
  /** The newest of a message it finished and the description it gave a command. */
  readonly saidType: string | null;
  readonly said: string | null;
  readonly liveType: string | null;
  readonly title: string | null;
  readonly subject: string | null;
}

interface WorkingThread extends ProjectThreadActivity {
  readonly runId: string;
}

const firstLine = (text: string | null) => text?.trim().split("\n")[0]?.trim() ?? "";
/** Codex reports the shell around a command, `/bin/zsh -lc 'pnpm test'`. */
const SHELL_WRAPPER = /^\S*sh\s+-\w*c\s+(['"]?)([\s\S]*)\1$/;

/**
 * What the thread says it is doing: its task, then the words it last used itself. A tool's own name
 * tells little and changes many times a minute, so it is left for threads that say nothing.
 */
function activityText(row: ActivityRow): string {
  const said = row.saidType === "assistant_message" ? reportLine(row.said ?? "") : row.said;
  const subject = firstLine(row.subject);
  const text =
    firstLine(row.step) ||
    firstLine(said) ||
    (subject === ""
      ? firstLine(row.title)
      : row.liveType === "file_change"
        ? `Editing ${subject.split(/[\\/]/).at(-1)}`
        : row.liveType === "file_search"
          ? `Searching for ${subject}`
          : row.liveType === "command_execution"
            ? firstLine(subject.replace(SHELL_WRAPPER, "$2"))
            : firstLine(row.title) || subject);
  return graphemePrefix(text, PROJECT_THREAD_ACTIVITY_MAX_LENGTH);
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventSink = yield* EventSink.EventSinkV2;

  // One row per working thread. Each part reads a few rows of the thread's current run through an
  // index, so the cost does not grow with its history. The partial index holds only unfinished items.
  const readRows = (projectId: ProjectId) => sql<ActivityRow>`
    SELECT
      thread.thread_id AS "threadId",
      run.run_id AS "runId",
      (
        SELECT json_extract(step.value, '$.text')
        FROM orchestration_v2_projection_plans plan
          INDEXED BY orchestration_v2_projection_plans_thread_idx,
          json_each(plan.payload_json, '$.steps') step
        WHERE plan.thread_id = thread.thread_id
          AND plan.kind = 'todo_list' AND plan.status <> 'superseded'
          AND run.run_id IN (plan.run_id, json_extract(plan.payload_json, '$.reportedByRunId'))
          AND json_extract(step.value, '$.status') = 'running'
        ORDER BY plan.rowid DESC, step.key
        LIMIT 1
      ) AS "step",
      said.type AS "saidType",
      substr(COALESCE(
        json_extract(said.payload_json, '$.description'),
        json_extract(said.payload_json, '$.text')
      ), 1, 2000) AS "said",
      live.type AS "liveType",
      json_extract(live.payload_json, '$.title') AS "title",
      substr(COALESCE(
        json_extract(live.payload_json, '$.fileName'),
        json_extract(live.payload_json, '$.pattern'),
        CASE json_type(live.payload_json, '$.input')
          WHEN 'text' THEN json_extract(live.payload_json, '$.input')
          WHEN 'object' THEN json_extract(live.payload_json, '$.input.description')
        END,
        json_extract(live.payload_json, '$.toolName')
      ), 1, 400) AS "subject"
    FROM orchestration_v2_projection_threads thread
    CROSS JOIN orchestration_v2_projection_runs run
      INDEXED BY orchestration_v2_projection_runs_thread_status_idx
      ON run.thread_id = thread.thread_id
      AND run.status IN ('preparing', 'starting', 'running', 'waiting')
    LEFT JOIN orchestration_v2_projection_turn_items said ON said.rowid = (
      SELECT recent.id
      FROM (
        SELECT item.rowid AS id, item.type, item.ordinal, item.payload_json
        FROM orchestration_v2_projection_turn_items item
          INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
        WHERE item.run_id = run.run_id AND item.inline_work_output >= 0
          AND (
            item.type = 'command_execution'
            OR (item.type = 'assistant_message' AND item.status = 'completed')
          )
        ORDER BY item.ordinal DESC
        LIMIT ${SAID_WITHIN}
      ) recent
      WHERE trim(COALESCE(json_extract(
        recent.payload_json,
        CASE recent.type WHEN 'command_execution' THEN '$.description' ELSE '$.text' END
      ), '')) <> ''
      ORDER BY recent.ordinal DESC
      LIMIT 1
    )
    LEFT JOIN orchestration_v2_projection_turn_items live ON live.rowid = (
      SELECT item.rowid
      FROM orchestration_v2_projection_turn_items item
        INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
      WHERE item.thread_id = thread.thread_id AND item.run_id = run.run_id
        AND item.status IN ('pending', 'running', 'waiting')
        AND item.type IN (
          'command_execution', 'file_change', 'file_search', 'web_search', 'dynamic_tool', 'subagent'
        )
      ORDER BY item.updated_at DESC, item.ordinal DESC
      LIMIT 1
    )
    WHERE thread.project_id = ${projectId}
      AND thread.deleted_at IS NULL AND thread.archived_at IS NULL
    ORDER BY thread.thread_id
  `;

  const stream: ProjectActivityService["Service"]["stream"] = (projectId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const shown = yield* Ref.make<ReadonlyArray<WorkingThread>>([]);
        const read = Effect.gen(function* () {
          const previous = yield* Ref.get(shown);
          const next = (yield* readRows(projectId)).flatMap((row): Array<WorkingThread> => {
            // Between two tools a thread that says nothing thinks for a moment.
            const text =
              activityText(row) ||
              previous.find((entry) => entry.threadId === row.threadId && entry.runId === row.runId)
                ?.text ||
              "";
            return text === "" ? [] : [{ threadId: row.threadId, runId: row.runId, text }];
          });
          yield* Ref.set(shown, next);
          return next.map(({ threadId, text }) => ({ threadId, text }));
        });
        const afterSequence = yield* eventSink.latestSequence();
        return Stream.fromEffect(read).pipe(
          Stream.concat(
            eventSink.stream({ afterSequence, reactor: "withTurnItems" }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "turn-item.updated" ||
                  event.type === "plan.updated" ||
                  event.type === "run.updated",
              ),
              Stream.groupedWithin(EVENT_BATCH_SIZE, REFRESH_INTERVAL),
              Stream.mapEffect(() => read),
            ),
          ),
          Stream.changesWith(
            (left, right) =>
              left.length === right.length &&
              left.every(
                (entry, index) =>
                  entry.threadId === right[index]?.threadId && entry.text === right[index]?.text,
              ),
          ),
        );
      }),
    ).pipe(
      // The line is a nicety: without it a thread still says that it works.
      Stream.catchCause((cause) =>
        Stream.fromEffect(
          Effect.logWarning("Following a project's threads failed", { projectId, cause }).pipe(
            Effect.as([]),
          ),
        ),
      ),
    );

  return ProjectActivityService.of({ stream });
});

export const layer = Layer.effect(ProjectActivityService, make);
