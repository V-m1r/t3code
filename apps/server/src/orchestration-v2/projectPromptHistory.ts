import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * What changed in a thread's project role and instructions since it began. An agent keeps the old
 * text, or replies that followed it, in its conversation, so a change has to be said. The project's
 * events know it for sessions that older builds started, too.
 */
export const readProjectPromptHistory = Effect.fn("readProjectPromptHistory")(function* (
  thread: Pick<OrchestrationV2AppThread, "id" | "projectId" | "lineage" | "createdAt">,
) {
  const sql = yield* SqlClient.SqlClient;
  const { relationshipToParent, parentThreadId, rootThreadId } = thread.lineage;
  // A fork starts with the conversation it was made from.
  const conversations = [
    thread.id,
    ...(relationshipToParent === "fork" ? [parentThreadId ?? rootThreadId, rootThreadId] : []),
  ];
  const [homes, versions] = yield* Effect.all([
    sql`
      SELECT 1 FROM orchestration_events
      WHERE aggregate_kind = 'project'
        AND json_extract(payload_json, '$.homeThreadId') IN ${sql.in(conversations)}
      LIMIT 1
    `,
    sql<{ readonly at: string; readonly text: string }>`
      SELECT occurred_at AS "at", trim(json_extract(payload_json, '$.instructions')) AS "text"
      FROM orchestration_events
      WHERE aggregate_kind = 'project' AND stream_id = ${thread.projectId}
        AND json_extract(payload_json, '$.instructions') IS NOT NULL
      ORDER BY stream_version
    `,
  ]).pipe(NodeSqliteClient.readOnly);
  const began = DateTime.formatIso(thread.createdAt);
  const first = versions.findLast(({ at }) => at <= began)?.text ?? "";
  return {
    wasHome: homes.length > 0,
    instructionsChanged: versions.some(({ at, text }) => at > began && text !== first),
  };
});
