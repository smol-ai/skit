import { type Cause, Clock, Effect, Queue } from "effect";
import * as Library from "../library/library.js";
import type { LibrarySyncTransport } from "../library/sync.js";
import type { DaemonRuntime } from "./contracts.js";
import { failureReason, failureState, retryDelay, waitForWork } from "./retry.js";

export interface LibraryConnection<E = never, R = never> {
  readonly origin: string;
  readonly token?: string;
  readonly transport: LibrarySyncTransport<E, E, E, E, R>;
}

export const syncLibrary = Effect.fn("Daemon.library")(function* <
  E = never,
  C = never,
  R = never,
  R2 = never,
>(
  connect: Effect.Effect<LibraryConnection<E, R>, C, R2>,
  credentials: Effect.Effect<string, never, R2>,
  changed: Queue.Queue<void>,
  initial: DaemonRuntime,
  report: (status: DaemonRuntime) => Effect.Effect<void>,
) {
  const library = yield* Library.Service;
  let status = initial;
  let paused: string | undefined;
  let conflict: { local: string; remote: string | null } | undefined;
  let attempt = 0;
  let delay = 0;
  const publish = (patch: Partial<DaemonRuntime>) =>
    Effect.gen(function* () {
      const next = { ...status, ...patch };
      if (JSON.stringify(next) === JSON.stringify(status)) return;
      status = next;
      yield* report(status);
    });
  for (;;) {
    if (delay > 0) yield* waitForWork(changed, delay);
    const fingerprint = yield* credentials;
    if (paused !== undefined && paused === fingerprint) {
      delay = 60_000;
      continue;
    }
    const pass = yield* Effect.gen(function* () {
      const connection = yield* connect;
      // A stalled request must not park this loop. Each request is bounded; the pass is not.
      const transport: LibraryConnection<E | Cause.TimeoutError, R>["transport"] = {
        read: connection.transport.read.pipe(Effect.timeout("30 seconds")),
        upload: (archive) =>
          connection.transport.upload(archive).pipe(Effect.timeout("10 minutes")),
        write: (expected, manifest) =>
          connection.transport.write(expected, manifest).pipe(Effect.timeout("30 seconds")),
        download: (libraryId, hash) =>
          connection.transport.download(libraryId, hash).pipe(Effect.timeout("10 minutes")),
      };
      const local = (yield* library.read).revision;
      if (conflict !== undefined && conflict.local === local) {
        const head = yield* transport.read;
        if ((head?.revision_id ?? null) === conflict.remote) return undefined;
      }
      const result = yield* library.sync(
        {
          origin: connection.origin,
          ...(connection.token === undefined ? {} : { token: connection.token }),
          apply: true,
        },
        transport,
      );
      if (result.status === "conflicted" || result.status === "enablement_incomplete") {
        conflict = {
          local: (yield* library.read).revision,
          remote: "revision_id" in result ? (result.revision_id ?? null) : null,
        };
        yield* publish({
          state: "conflicted",
          reason: result.status,
          ...(result.status === "enablement_incomplete"
            ? { last_sync_at: new Date(yield* Clock.currentTimeMillis).toISOString() }
            : {}),
          conflicts:
            result.status === "conflicted"
              ? result.conflict_details
              : (result.enablement_issues ?? []),
        });
      } else {
        conflict = undefined;
        if (result.status === "local_bytes_changed" || result.status === "resolution_invalid") {
          yield* publish({ state: "retrying", reason: result.status });
          return result;
        }
        if (
          status.state !== "idle" ||
          ["pushed", "pulled", "merged"].includes(result.status) ||
          ("changed" in result && result.changed)
        )
          yield* publish({
            state: "idle",
            reason: null,
            conflicts: null,
            last_sync_at: new Date(yield* Clock.currentTimeMillis).toISOString(),
          });
      }
      return result;
    }).pipe(Effect.scoped, Effect.result);
    if (pass._tag === "Failure") {
      const state = failureState(pass.failure);
      yield* publish({ state, reason: failureReason(pass.failure) });
      if (state === "auth_required" || state === "scope_missing") paused = fingerprint;
      delay = yield* retryDelay(attempt++, state === "busy");
    } else if (
      pass.success?.status === "local_bytes_changed" ||
      pass.success?.status === "resolution_invalid"
    ) {
      delay = yield* retryDelay(attempt++, false);
    } else {
      paused = undefined;
      attempt = 0;
      delay = 60_000;
    }
  }
});
