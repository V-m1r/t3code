import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * This fork's own schema changes. They have a table and numbers of their own, because upstream
 * takes the next number in `effect_sql_migrations` with every migration it adds. They run after
 * upstream's, so one may build on any table upstream has. Add new ones at the end.
 */
const forkMigrationEntries = [
  [1, "ProjectHome", () => import("./ForkMigrations/001_ProjectHome.ts")],
  [2, "ProjectHomeReports", () => import("./ForkMigrations/002_ProjectHomeReports.ts")],
  [3, "ProjectCopies", () => import("./ForkMigrations/003_ProjectCopies.ts")],
] as const;

const FORK_MIGRATIONS_TABLE = "fork_sql_migrations";
export const forkMigrationManifest = forkMigrationEntries.map(([id, name]) => [id, name] as const);

type MigrationRow = { readonly id: number; readonly name: string };

// Builds before this table existed recorded these under upstream's numbers. Closed list.
const RECORDED_AS_UPSTREAM = [
  { upstreamId: 192, id: 1, name: "ProjectHome" },
  { upstreamId: 193, id: 2, name: "ProjectHomeReports" },
] as const;
const adoptedAs = (row: MigrationRow) =>
  RECORDED_AS_UPSTREAM.find((entry) => entry.upstreamId === row.id && entry.name === row.name);

/** Upstream's history as it reads once `adoptForkMigrations` has moved the fork's rows out. */
export const withoutForkMigrations = <Row extends MigrationRow>(recorded: ReadonlyArray<Row>) =>
  recorded.filter((row) => adoptedAs(row) === undefined);

/** Whether this build has fork migrations to run. Only reads, and fails for a newer fork's database. */
export const checkForkMigrations = Effect.fn("checkForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return { pending: true };
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM ${sql(FORK_MIGRATIONS_TABLE)} ORDER BY migration_id
  `;
  const unknown = recorded.find(
    (row) => !forkMigrationManifest.some(([id, name]) => id === row.id && name === row.name),
  );
  if (unknown) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `This T3 Code build does not support the fork's database migration ${unknown.id}_${unknown.name}. Start the build that wrote the database, or a newer one.`,
    });
  }
  return { pending: recorded.length < forkMigrationManifest.length };
});

const runForkMigrator = Migrator.make({});

/** Moves the fork's rows out of upstream's history, so upstream's migrations with those numbers run. */
export const adoptForkMigrations = Effect.fn("adoptForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* runForkMigrator({ loader: Effect.succeed([]), table: FORK_MIGRATIONS_TABLE });
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
      `;
      if (tables.length === 0) return;
      for (const { upstreamId, id, name } of RECORDED_AS_UPSTREAM) {
        yield* sql`
          INSERT INTO ${sql(FORK_MIGRATIONS_TABLE)} (migration_id, name, created_at)
          SELECT ${id}, name, created_at FROM effect_sql_migrations
          WHERE migration_id = ${upstreamId} AND name = ${name}
          ON CONFLICT (migration_id) DO NOTHING
        `;
        yield* sql`
          DELETE FROM effect_sql_migrations WHERE migration_id = ${upstreamId} AND name = ${name}
        `;
      }
    }),
  );
});

export const runForkMigrations = runForkMigrator({
  table: FORK_MIGRATIONS_TABLE,
  loader: Effect.succeed(
    forkMigrationEntries.map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
  ),
});
