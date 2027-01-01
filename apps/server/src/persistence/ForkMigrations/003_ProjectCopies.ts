import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_projects)
  `;
  if (!columns.some((column) => column.name === "copies_json")) {
    yield* sql`ALTER TABLE projection_projects ADD COLUMN copies_json TEXT NOT NULL DEFAULT '[]'`;
  }
  // The to-do list of a project's move, on the machine it leaves. A restart continues from it.
  yield* sql`
    CREATE TABLE IF NOT EXISTS project_moves (
      move_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      state TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_project_moves_project ON project_moves (project_id, updated_at)
  `;
});
