import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_projects)
  `;
  const has = (name: string) => columns.some((column) => column.name === name);
  if (!has("instructions")) {
    yield* sql`ALTER TABLE projection_projects ADD COLUMN instructions TEXT NOT NULL DEFAULT ''`;
  }
  if (!has("home_thread_id")) {
    yield* sql`ALTER TABLE projection_projects ADD COLUMN home_thread_id TEXT`;
  }
});
