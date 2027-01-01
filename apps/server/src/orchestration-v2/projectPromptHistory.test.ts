import { assert, it } from "@effect/vitest";
import { CommandId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import type { ProjectRow } from "./ProjectStore.ts";
import { readProjectPromptHistory } from "./projectPromptHistory.ts";

const projectId = ProjectId.make("project");
const other = ProjectId.make("other");
const home = ThreadId.make("home");

it.effect("knows from the project's events what a thread was told before", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const before = DateTime.subtract(now, { minutes: 1 });
    let version = 0;
    const change = Effect.fn(function* (update: Partial<ProjectRow>) {
      const event = Result.getOrThrow(
        planProjectCommand({
          command: {
            type: "project.meta.update",
            commandId: CommandId.make(`command-${version}`),
            projectId,
            ...update,
          } as Parameters<typeof planProjectCommand>[0]["command"],
          state: {
            project: { projectId, deletedAt: null } as ProjectRow,
            workspaceOwner: undefined,
          },
          eventId: EventId.make(`event-${version}`),
          now,
        }),
      );
      yield* sql`
        INSERT INTO orchestration_events
          (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind,
           payload_json, metadata_json, application_event_version)
        VALUES (${event.eventId}, 'project', ${projectId}, ${version++}, ${event.type},
          ${DateTime.formatIso(now)}, 'client', ${JSON.stringify(event.payload)}, '{}', 2)
      `;
    });
    const read = (id: ThreadId, of = projectId, forkOf: ThreadId | null = null, began = before) =>
      readProjectPromptHistory({
        id,
        projectId: of,
        createdAt: began,
        lineage: {
          parentThreadId: forkOf,
          relationshipToParent: forkOf === null ? null : "fork",
          rootThreadId: forkOf ?? id,
        },
      });

    assert.deepStrictEqual(yield* read(home), { wasHome: false, instructionsChanged: false });
    yield* change({ homeThreadId: home, instructions: "Be brief." });
    yield* change({ homeThreadId: null, instructions: "" });
    assert.deepStrictEqual(yield* read(home), { wasHome: true, instructionsChanged: true });
    assert.deepStrictEqual(yield* read(ThreadId.make("worker")), {
      wasHome: false,
      instructionsChanged: true,
    });
    const later = yield* read(ThreadId.make("new"), projectId, null, now);
    assert.isFalse(later.instructionsChanged);
    // The old role stays in the conversation wherever it is moved, and in a fork of it.
    assert.deepStrictEqual(yield* read(home, other), { wasHome: true, instructionsChanged: false });
    const fork = yield* read(ThreadId.make("fork"), other, home);
    assert.isTrue(fork.wasHome);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
