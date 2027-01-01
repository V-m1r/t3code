import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectActivityService from "./ProjectActivityService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerStores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const layerTest = ProjectActivityService.layer.pipe(
  Layer.provide(EventSink.layer),
  Layer.provideMerge(layerStores),
);

const at = "2026-01-01T00:00:00.000Z";
const addThread = Effect.fn(function* (
  id: string,
  items: ReadonlyArray<Readonly<Record<string, string>>>,
  steps: ReadonlyArray<{ readonly text: string; readonly status: string }> = [],
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title,
    default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
    VALUES (${id}, 'acme', ${id}, 'codex', 'full-access', 'default', ${at}, ${at}, '{}')`;
  yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider,
    status, requested_at, payload_json)
    VALUES (${`run:${id}`}, ${id}, 1, 'codex', 'running', ${at}, '{}')`;
  for (const [index, item] of items.entries()) {
    const status = item.status ?? "completed";
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id,
      ordinal, type, status, updated_at, payload_json)
      VALUES (${`${id}:${index}`}, ${id}, ${`run:${id}`}, ${index}, ${item.type}, ${status}, ${at},
        ${JSON.stringify({ ...item, status })})`;
  }
  if (steps.length > 0) {
    yield* sql`INSERT INTO orchestration_v2_projection_plans (plan_id, thread_id, run_id, node_id,
      kind, status, payload_json)
      VALUES (${`plan:${id}`}, ${id}, ${`run:${id}`}, 'node', 'todo_list', 'active',
        ${JSON.stringify({ steps })})`;
  }
});

it.effect("says what each working thread is on, in its own words where it has any", () =>
  Effect.gen(function* () {
    const command = { type: "command_execution", status: "running" };
    const said = (text: string) => ({ type: "assistant_message", text });
    yield* addThread(
      "1-task",
      [said("Starting."), { ...command, description: "Run the tests" }],
      [
        { text: "Read the schema", status: "completed" },
        { text: "Add a sort menu", status: "running" },
      ],
    );
    // Claude describes its commands.
    yield* addThread("2-described", [
      said("I'll look at the worker first."),
      { ...command, title: "Bash", description: "Build with Node 22", input: "make" },
    ]);
    // Codex does not, and says in between what it is up to.
    yield* addThread("3-message", [
      { type: "command_execution", description: "List files" },
      said("## The retry **never** backs off, so I'm fixing that\n\nDetails follow."),
      { type: "command_execution", input: "rg retry" },
      { ...command, input: "/bin/zsh -lc 'pnpm test'" },
      { type: "assistant_message", status: "running", text: "Now I" },
    ]);
    yield* addThread("4-silent", [{ ...command, input: "/bin/zsh -lc 'pnpm test'" }]);
    yield* addThread("5-editing", [
      { type: "file_change", status: "running", fileName: "src/webhooks/retry.ts" },
    ]);
    yield* addThread("6-nothing", []);

    const activity = yield* ProjectActivityService.ProjectActivityService;
    const lines = Option.getOrThrow(
      yield* activity.stream(ProjectId.make("acme")).pipe(Stream.runHead),
    );
    assert.deepEqual(
      lines.map(({ threadId, text }) => [String(threadId), text]),
      [
        ["1-task", "Add a sort menu"],
        ["2-described", "Build with Node 22"],
        ["3-message", "The retry never backs off, so I'm fixing that"],
        ["4-silent", "pnpm test"],
        ["5-editing", "Editing retry.ts"],
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);
