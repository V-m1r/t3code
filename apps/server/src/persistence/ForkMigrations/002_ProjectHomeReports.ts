import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Runs whose project's home has not heard how they ended, so a restart still reports them.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS project_home_reports (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL
    )
  `;
  // A home's own launches were launch notices until now.
  yield* sql`
    INSERT INTO project_home_reports (run_id, thread_id)
    SELECT notice.run_id, notice.thread_id
    FROM launch_notices AS notice
    JOIN projection_projects AS project
      ON project.project_id = notice.project_id
      AND project.home_thread_id = notice.caller_thread_id
    WHERE notice.environment_id IS NULL
    ON CONFLICT (run_id) DO NOTHING
  `;
});
