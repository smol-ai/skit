import { Clock, Effect, Exit, FileSystem, Queue, Schedule, Scope } from "effect";
import { systemError } from "effect/PlatformError";
import { join } from "node:path";
import { lockFile } from "../platform/file-lock.js";
import { prepareLibraryDatabase } from "../library/database.js";
import { connectedAuthorWorkspaces } from "../author/background.js";
import type { AuthorRegistry } from "../author/transport.js";
import { parseAuthorDestination, skitLocator } from "../author/destination.js";
import { pullAuthorSkit } from "../author/pull.js";
import { DaemonAlreadyRunning, type DaemonEvent, type DaemonRuntime } from "./contracts.js";
import { recordedWorkspaceIds, removeWorkspace, saveRuntime, saveWorkspace } from "./status.js";
import { superviseWorkspace } from "./workspace.js";
import { syncLibrary, type LibraryConnection } from "./library.js";
import { failureReason, failureState, retryDelay } from "./retry.js";
export { status } from "./status.js";
export { DaemonAlreadyRunning, DaemonEvent, DaemonStatus } from "./contracts.js";

/** Owns leadership, child scopes, discovery and status. Adapters supply protocol and credentials. */
export const run = Effect.fn("Daemon.run")(function* <
  E,
  R,
  P,
  C,
  R2,
  L = never,
  R3 = never,
  R4 = never,
>(
  options: { readonly home: string; readonly userHome: string },
  adapters: {
    readonly author: Pick<AuthorRegistry<E, R, P>, "origin" | "connect" | "list">;
    readonly credentials: (origin?: string) => Effect.Effect<string, C, R2>;
    readonly library: Effect.Effect<LibraryConnection<L, R3>, C, R4>;
  },
  report: (event: DaemonEvent) => Effect.Effect<void>,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(options.home, { recursive: true, mode: 0o700 });
  const path = join(options.home, "daemon.lock.sqlite");
  yield* lockFile(path).pipe(
    Effect.retry({
      while: (error) => error._tag === "FileLockBusy",
      times: 5,
      schedule: Schedule.spaced("100 millis"),
    }),
    Effect.catchTags({
      FileLockBusy: () => Effect.fail(new DaemonAlreadyRunning({ path })),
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
  );
  const retryBusy = {
    while: (error: { readonly _tag: string }) => error._tag === "HomeBusy",
    schedule: Schedule.spaced("250 millis").pipe(Schedule.jittered),
  };
  yield* prepareLibraryDatabase(options.home, true).pipe(Effect.retry(retryBusy));
  const recorded = new Set(yield* recordedWorkspaceIds(options.home));
  const events = yield* Queue.unbounded<DaemonEvent>();
  const libraryChanged = yield* Queue.sliding<void>(1);
  const initial: DaemonRuntime = {
    pid: process.pid,
    started_at: new Date(yield* Clock.currentTimeMillis).toISOString(),
    state: "starting",
    reason: null,
    last_sync_at: null,
    conflicts: null,
    discovery_error: null,
  };
  yield* saveRuntime(options.home, initial).pipe(Effect.retry(retryBusy));
  yield* report({ event: "runtime", status: initial });
  let runtime = initial;
  const publish = (event: DaemonEvent) => Queue.offer(events, event).pipe(Effect.asVoid);
  const discoveryError = (error: string | null) =>
    Effect.gen(function* () {
      if (runtime.discovery_error === error) return;
      runtime = { ...runtime, discovery_error: error };
      yield* publish({ event: "runtime", status: runtime });
    });
  const writer = Effect.forever(
    Effect.gen(function* () {
      const event = yield* Queue.take(events);
      const save =
        event.event === "runtime"
          ? saveRuntime(options.home, event.status)
          : event.event === "workspace"
            ? saveWorkspace(options.home, event.status)
            : removeWorkspace(options.home, event.workspace_id);
      yield* save.pipe(Effect.retry(retryBusy));
      yield* report(event);
    }),
  );
  const children = new Map<
    string,
    {
      key: string;
      scope: Scope.Closeable;
      changed: Queue.Queue<void>;
      credential: string;
      stopped: boolean;
    }
  >();
  /** Reasons already published for roots that exist but have no worker to report for them. */
  const unreadable = new Map<string, string>();
  yield* Effect.addFinalizer(() =>
    Effect.forEach(children.values(), (child) => Scope.close(child.scope, Exit.void), {
      discard: true,
    }),
  );
  const discover = Effect.gen(function* () {
    const connected = new Set<string>();
    const local = yield* connectedAuthorWorkspaces;
    const seen = new Set(local.locators);
    for (const entry of local.workspaces) {
      connected.add(entry.workspace_id);
      recorded.add(entry.workspace_id);
      const key = entry.key;
      seen.add(entry.locator);
      const credentials = yield* adapters.credentials(entry.origin).pipe(Effect.result);
      const fingerprint =
        credentials._tag === "Success"
          ? credentials.success
          : `error:${failureReason(credentials.failure)}`;
      const current = children.get(entry.workspace_id);
      if (current?.key === key && !current.stopped) {
        if (current.credential !== fingerprint) {
          current.credential = fingerprint;
          yield* Queue.offer(current.changed, undefined);
        }
        continue;
      }
      if (current) yield* Scope.close(current.scope, Exit.void);
      const workspace = { root: entry.root, workspace_id: entry.workspace_id };
      const scope = yield* Scope.make();
      const changed = yield* Queue.sliding<void>(1);
      const child = { key, scope, changed, credential: fingerprint, stopped: false };
      children.set(entry.workspace_id, child);
      unreadable.delete(entry.workspace_id);
      yield* superviseWorkspace(
        workspace,
        options.home,
        adapters.author,
        Effect.sync(() => children.get(entry.workspace_id)?.credential ?? fingerprint),
        changed,
        libraryChanged,
        (status) => publish({ event: "workspace", status }),
      ).pipe(
        Effect.catch((error) => {
          child.stopped = true;
          return publish({
            event: "workspace",
            status: {
              ...workspace,
              state: "stopped",
              reason: failureReason(error),
              last_sync_at: null,
              unsynced_revisions: 0,
              refresh_error: null,
              installation_error: null,
            },
          });
        }),
        Effect.ensuring(
          Effect.sync(() => {
            child.stopped = true;
          }),
        ),
        Effect.forkIn(scope),
      );
    }
    // Still the user's workspace: keep its row, and its worker if one is already retrying.
    for (const entry of local.unreadable) {
      connected.add(entry.workspace_id);
      recorded.add(entry.workspace_id);
      const reason = failureReason(entry.failure);
      if (children.has(entry.workspace_id) || unreadable.get(entry.workspace_id) === reason)
        continue;
      unreadable.set(entry.workspace_id, reason);
      yield* publish({
        event: "workspace",
        status: {
          workspace_id: entry.workspace_id,
          root: entry.root,
          state: "retrying",
          reason,
          last_sync_at: null,
          unsynced_revisions: 0,
          refresh_error: null,
          installation_error: null,
        },
      });
    }
    for (const id of unreadable.keys()) if (!connected.has(id)) unreadable.delete(id);
    for (const [id, child] of children)
      if (!connected.has(id)) {
        yield* Scope.close(child.scope, Exit.void);
        children.delete(id);
        recorded.delete(id);
        yield* publish({ event: "workspace_removed", workspace_id: id });
      }
    for (const id of recorded)
      if (!connected.has(id)) {
        recorded.delete(id);
        yield* publish({ event: "workspace_removed", workspace_id: id });
      }
    return seen;
  });
  let discoveryPaused: string | undefined;
  const initialCredential = yield* adapters.credentials().pipe(Effect.result);
  let libraryCredential =
    initialCredential._tag === "Success"
      ? initialCredential.success
      : `error:${failureReason(initialCredential.failure)}`;
  let discoveryAttempt = 0;
  const discovery = Effect.forever(
    Effect.gen(function* () {
      // Credential recovery must remain live even if workspace discovery is failing.
      const credential = yield* adapters.credentials().pipe(Effect.result);
      const fingerprint =
        credential._tag === "Success"
          ? credential.success
          : `error:${failureReason(credential.failure)}`;
      if (libraryCredential !== fingerprint) {
        libraryCredential = fingerprint;
        yield* Queue.offer(libraryChanged, undefined);
      }
      const local = yield* discover.pipe(Effect.result);
      if (local._tag === "Failure") {
        yield* discoveryError(failureReason(local.failure));
        yield* Effect.sleep(Math.min(60_000, yield* retryDelay(discoveryAttempt++)));
        return;
      }
      discoveryAttempt = 0;
      const seen = local.success;
      if (discoveryPaused !== fingerprint) {
        const inventory = yield* adapters.author.list.pipe(
          Effect.timeout("30 seconds"),
          Effect.result,
        );
        if (inventory._tag === "Failure") {
          const state = failureState(inventory.failure);
          yield* discoveryError(
            state === "scope_missing" || state === "auth_required"
              ? state
              : failureReason(inventory.failure),
          );
          if (state === "scope_missing" || state === "auth_required") discoveryPaused = fingerprint;
        } else {
          discoveryPaused = undefined;
          let pulled = false;
          let pullError: string | null = null;
          for (const skit of inventory.success.skits) {
            if (skit.current_revision_id === null) continue;
            const result = yield* Effect.gen(function* () {
              const remote = yield* parseAuthorDestination(skit.skit_id, inventory.success.origin);
              if (seen.has(skitLocator(remote))) return;
              const directory = join(
                options.userHome,
                "skit",
                new URL(remote.origin).host.replaceAll(":", "_"),
                remote.namespace,
                remote.skit,
              );
              yield* pullAuthorSkit(remote, { directory, home: options.home }, adapters.author);
              seen.add(skitLocator(remote));
              pulled = true;
            }).pipe(Effect.result);
            if (result._tag === "Failure") {
              const state = failureState(result.failure);
              pullError =
                state === "scope_missing" || state === "auth_required"
                  ? state
                  : failureReason(result.failure);
              if (state === "scope_missing" || state === "auth_required") {
                discoveryPaused = fingerprint;
                break;
              }
            }
          }
          yield* discoveryError(pullError);
          if (pulled)
            yield* discover.pipe(Effect.catch((error) => discoveryError(failureReason(error))));
        }
      }
      yield* Effect.sleep("60 seconds");
    }),
  );
  const library = syncLibrary(
    adapters.library,
    Effect.sync(() => libraryCredential),
    libraryChanged,
    initial,
    (status) => {
      runtime = { ...status, discovery_error: runtime.discovery_error };
      return publish({ event: "runtime", status: runtime });
    },
  );
  return yield* Effect.raceFirst(writer, Effect.raceFirst(discovery, library));
}, Effect.scoped);
