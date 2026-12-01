/** Library sync sessions, progress and outcomes. */
export { SyncConflictDetail, SyncConflicted } from "./internal/sync/conflict.js";
export { SyncEnablementIssue, SyncIssue } from "./sync-issues.js";
export { type SyncPhase, type SyncProgress } from "./internal/sync/progress.js";
export { SyncLocalChanged } from "./internal/sync/conflict.js";
export { SyncChanges } from "./sync-changes.js";

export type { LibrarySyncTransport } from "./internal/sync/library-sync.js";
