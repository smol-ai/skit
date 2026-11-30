import { Schema } from "effect";
import { SyncIssue } from "../library/sync.js";

export class DaemonAlreadyRunning extends Schema.TaggedError<
  DaemonAlreadyRunning,
  { readonly brand: unique symbol }
>()("DaemonAlreadyRunning", { path: Schema.String }) {}

export const WorkerState = Schema.Literals([
  "starting",
  "idle",
  "retrying",
  "busy",
  "blocked",
  "auth_required",
  "scope_missing",
  "conflicted",
  "stopped",
]);
export type WorkerState = typeof WorkerState.Type;
export const WorkerStatus = Schema.Struct({
  state: WorkerState,
  reason: Schema.NullOr(Schema.String),
  last_sync_at: Schema.NullOr(Schema.String),
});
export type WorkerStatus = typeof WorkerStatus.Type;
export const WorkspaceStatus = Schema.Struct({
  workspace_id: Schema.String,
  root: Schema.String,
  ...WorkerStatus.fields,
  unsynced_revisions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  refresh_error: Schema.NullOr(Schema.String),
  installation_error: Schema.NullOr(Schema.String),
});
export type WorkspaceStatus = typeof WorkspaceStatus.Type;
export const DaemonRuntime = Schema.Struct({
  pid: Schema.Int,
  started_at: Schema.String,
  ...WorkerStatus.fields,
  conflicts: Schema.NullOr(Schema.Array(SyncIssue)),
  discovery_error: Schema.NullOr(Schema.String),
});
export type DaemonRuntime = typeof DaemonRuntime.Type;
export const DaemonStatus = Schema.Struct({
  running: Schema.Boolean,
  runtime: Schema.NullOr(DaemonRuntime),
  workspaces: Schema.Array(WorkspaceStatus),
});
export const DaemonEvent = Schema.Union([
  Schema.Struct({ event: Schema.Literal("runtime"), status: DaemonRuntime }),
  Schema.Struct({ event: Schema.Literal("workspace"), status: WorkspaceStatus }),
  Schema.Struct({ event: Schema.Literal("workspace_removed"), workspace_id: Schema.String }),
]);
export type DaemonEvent = typeof DaemonEvent.Type;
