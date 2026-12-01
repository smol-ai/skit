import { Effect, FileSystem, Schema } from "effect";
import { systemError } from "effect/PlatformError";
import { SqlClient } from "effect/sql";
import { join } from "node:path";
import { lockFile } from "../platform/file-lock.js";
import {
  libraryDatabasePath,
  prepareLibraryDatabase,
  withDatabaseTransaction,
  withLibraryDatabase,
} from "../library/database.js";
import { DaemonRuntime, WorkspaceStatus } from "./contracts.js";

export const saveRuntime = (home: string, status: DaemonRuntime) =>
  withDatabaseTransaction(
    home,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Sync issues carry failures whose stored form differs from their in-memory value.
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(DaemonRuntime))(status).pipe(
        Effect.orDie,
      );
      yield* sql`INSERT INTO daemon_runtime (id,status) VALUES (1,${encoded}) ON CONFLICT(id) DO UPDATE SET status=excluded.status WHERE status != excluded.status`;
    }),
  );
export const saveWorkspace = (home: string, status: WorkspaceStatus) =>
  withDatabaseTransaction(
    home,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO daemon_workspaces (workspace_id,status) VALUES (${status.workspace_id},${JSON.stringify(status)}) ON CONFLICT(workspace_id) DO UPDATE SET status=excluded.status WHERE status != excluded.status`;
    }),
  );
export const removeWorkspace = (home: string, id: string) =>
  withDatabaseTransaction(
    home,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM daemon_workspaces WHERE workspace_id=${id}`;
    }),
  );

/** Startup needs row keys even when an old status payload no longer decodes. */
export const recordedWorkspaceIds = (home: string) =>
  withLibraryDatabase(
    libraryDatabasePath(home),
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return (yield* sql<{ workspace_id: string }>`SELECT workspace_id FROM daemon_workspaces`).map(
        (row) => row.workspace_id,
      );
    }),
    true,
  );

/** The lock is the authority for liveness; saved rows survive crashes for diagnosis. */
export const status = Effect.fn("Daemon.status")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(home, "daemon.lock.sqlite");
  const running = (yield* fs.exists(path))
    ? yield* Effect.scoped(lockFile(path)).pipe(
        Effect.as(false),
        Effect.catchTags({
          FileLockBusy: () => Effect.succeed(true),
          FileLockFailed: (error) =>
            Effect.fail(
              systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "lock",
                pathOrDescriptor: path,
                cause: error.cause,
              }),
            ),
        }),
      )
    : false;
  if (!(yield* prepareLibraryDatabase(home))) return { running, runtime: null, workspaces: [] };
  return yield* withLibraryDatabase(
    libraryDatabasePath(home),
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const runtime = yield* sql<{ status: string }>`SELECT status FROM daemon_runtime WHERE id=1`;
      const workspaces = yield* sql<{
        status: string;
      }>`SELECT status FROM daemon_workspaces ORDER BY workspace_id`;
      return {
        running,
        runtime: runtime[0]
          ? yield* Schema.decodeEffect(Schema.fromJsonString(DaemonRuntime))(
              runtime[0].status,
            ).pipe(Effect.catch(() => Effect.succeed(null)))
          : null,
        workspaces: (yield* Effect.forEach(workspaces, (row) =>
          Schema.decodeEffect(Schema.fromJsonString(WorkspaceStatus))(row.status).pipe(
            Effect.catch(() => Effect.succeed(null)),
          ),
        )).filter((row) => row !== null),
      };
    }),
    true,
  );
});
