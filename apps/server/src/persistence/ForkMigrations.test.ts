import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { checkForkMigrations, forkMigrationManifest } from "./ForkMigrations.ts";
import projectHome from "./ForkMigrations/001_ProjectHome.ts";
import projectHomeReports from "./ForkMigrations/002_ProjectHomeReports.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";

const FORK_POINT = 191;

const rows = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const found = yield* sql<{ readonly id: number; readonly name: string }>`
      SELECT migration_id AS id, name FROM ${sql(table)} ORDER BY migration_id
    `;
    return found.map(({ id, name }) => [id, name] as const);
  });

/** Every table with its columns, and every index with its SQL, whatever order they were added in. */
const schema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly line: string }>`
    SELECT t.name || '.' || c.name || ' ' || c.type || ' ' || c."notnull" || ' '
      || coalesce(c.dflt_value, '-') || ' ' || c.pk AS line
    FROM sqlite_schema AS t, pragma_table_info(t.name) AS c WHERE t.type = 'table' ORDER BY line
  `;
  const others = yield* sql<{ readonly line: string }>`
    SELECT type || ' ' || name || ' ' || coalesce(sql, '-') AS line
    FROM sqlite_schema WHERE type <> 'table' ORDER BY line
  `;
  return [...columns, ...others].map(({ line }) => line);
});

const addProjects = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const id of ["one", "two"]) {
    yield* sql`
      INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${id}, ${id}, ${`/repo/${id}`}, '[]', '2026-12-29', '2026-12-29')
    `;
  }
});

/** What builds before `fork_sql_migrations` did: the fork's migrations under upstream's numbers. */
const recordAsUpstream = Effect.fn(function* (count: 1 | 2) {
  const sql = yield* SqlClient.SqlClient;
  yield* projectHome;
  yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (192, 'ProjectHome')`;
  yield* sql`
    UPDATE projection_projects SET instructions = 'Be brief', home_thread_id = 'home'
    WHERE project_id = 'one'
  `;
  if (count === 1) return;
  yield* projectHomeReports;
  yield* sql`
    INSERT INTO effect_sql_migrations (migration_id, name) VALUES (193, 'ProjectHomeReports')
  `;
  yield* sql`INSERT INTO project_home_reports (run_id, thread_id) VALUES ('run', 'thread')`;
});

const states = {
  "a new database": Effect.void,
  "one from before the fork": Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: FORK_POINT });
    yield* addProjects;
  }),
  "one from the fork's first build": Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: FORK_POINT });
    yield* addProjects;
    yield* recordAsUpstream(1);
  }),
  "one that recorded both under upstream's numbers": Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: FORK_POINT });
    yield* addProjects;
    yield* recordAsUpstream(2);
  }),
  "one from before projects had copies": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id > 2`;
    yield* sql`DROP TABLE project_moves`;
    yield* sql`ALTER TABLE projection_projects DROP COLUMN copies_json`;
    yield* addProjects;
  }),
  "one from the official app": Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: migrationManifest.at(-1)![0] });
    yield* addProjects;
    const tables = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'fork_sql_migrations'`;
    assert.strictEqual(tables.length, 0);
  }),
};

const memory = Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }));

describe("fork migrations", () => {
  it.effect.each(Object.entries(states))(
    "bring %s to the same schema, running each migration once",
    ([, prepare]) =>
      Effect.gen(function* () {
        const expected = yield* runMigrations().pipe(Effect.andThen(schema), memory);
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* prepare;
          const before = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_schema WHERE name = 'effect_sql_migrations'
          `;
          const recorded = before.length === 0 ? [] : yield* rows("effect_sql_migrations");
          const executed = yield* runMigrations();

          assert.deepStrictEqual(yield* rows("effect_sql_migrations"), migrationManifest);
          assert.deepStrictEqual(yield* rows("fork_sql_migrations"), forkMigrationManifest);
          assert.deepStrictEqual(yield* schema, expected);
          const ran = new Set(executed.map(([id]) => id));
          for (const [id, migration] of migrationManifest) {
            const had = recorded.some(([other, label]) => other === id && label === migration);
            assert.strictEqual(ran.has(id), !had, `${id}_${migration}`);
          }
          // A second start reads only: query_only rejects any write.
          yield* sql`PRAGMA query_only = ON`;
          assert.deepStrictEqual(yield* runMigrations(), []);
        }).pipe(memory);
      }),
  );

  it.effect("keep what the fork had stored, and do not run its migrations again", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* states["one that recorded both under upstream's numbers"];
      yield* sql`
        INSERT INTO launch_notices
          (notice_key, caller_thread_id, thread_id, project_id, run_id, expires_at)
        VALUES ('key', 'home', 'thread', 'one', 'late', '2027-01-01')
      `;
      const stamps = yield* sql`
        SELECT created_at FROM effect_sql_migrations WHERE migration_id IN (192, 193) ORDER BY 1
      `;
      yield* runMigrations();

      assert.deepStrictEqual(
        yield* sql`SELECT project_id, instructions, home_thread_id, copies_json
          FROM projection_projects ORDER BY project_id`,
        [
          {
            project_id: "one",
            instructions: "Be brief",
            home_thread_id: "home",
            copies_json: "[]",
          },
          { project_id: "two", instructions: "", home_thread_id: null, copies_json: "[]" },
        ],
      );
      // Running 2 again would have turned the launch notice into a report.
      assert.deepStrictEqual(yield* sql`SELECT run_id FROM project_home_reports`, [
        { run_id: "run" },
      ]);
      assert.deepStrictEqual(
        yield* sql`
          SELECT created_at FROM fork_sql_migrations WHERE migration_id IN (1, 2) ORDER BY 1
        `,
        stamps,
      );
    }).pipe(memory),
  );

  it.effect("refuse a database that a newer build of the fork wrote", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`INSERT INTO fork_sql_migrations (migration_id, name) VALUES (99, 'Later')`;
      const failure = yield* Effect.flip(checkForkMigrations());
      assert.include(failure.message, "99_Later");
      assert.include(String(yield* Effect.flip(runMigrations())), "99_Later");
    }).pipe(memory),
  );
});
