import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createDaemonTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE daemon_runtime (id INTEGER PRIMARY KEY CHECK (id = 1), status TEXT NOT NULL) STRICT`;
  yield* sql`CREATE TABLE daemon_workspaces (workspace_id TEXT PRIMARY KEY, status TEXT NOT NULL) STRICT`;
});
