import { Clock, Effect, Queue, Stream } from "effect";
import { prepareAuthorWatcher } from "../author/background.js";
import { updateAuthoredSkills } from "../author/operations.js";
import { syncAuthorWorkspace } from "../author/sync.js";
import type { AuthorRegistry } from "../author/transport.js";
import type { WorkspaceStatus } from "./contracts.js";
import { failureReason, failureState, retryDelay, waitForWork } from "./retry.js";

/** One scope owns observation, local installation and remote retries for one connected root. */
export const superviseWorkspace = Effect.fn("Daemon.workspace")(function* <E, R, P, R2>(
  input: { readonly workspace_id: string; readonly root: string },
  home: string,
  registry: Pick<AuthorRegistry<E, R, P>, "connect" | "origin">,
  credentials: Effect.Effect<string, never, R2>,
  changed: Queue.Queue<void>,
  libraryChanged: Queue.Queue<void>,
  report: (status: WorkspaceStatus) => Effect.Effect<void>,
) {
  const watcher = yield* prepareAuthorWatcher(input);
  const root = watcher.root;
  const checkRoot = watcher.check;
  let status: WorkspaceStatus = {
    ...input,
    state: "starting",
    reason: null,
    last_sync_at: null,
    unsynced_revisions: 0,
    refresh_error: null,
    installation_error: null,
  };
  const reportChange = (patch: Partial<WorkspaceStatus>) =>
    Effect.gen(function* () {
      const next = { ...status, ...patch };
      if (JSON.stringify(next) === JSON.stringify(status)) return;
      status = next;
      yield* report(status);
    });
  yield* report(status);
  let savedId: string | undefined;
  const refresh = Effect.gen(function* () {
    const saved = yield* watcher.refresh;
    yield* reportChange({ unsynced_revisions: saved.unsynced_revisions, refresh_error: null });
    if (savedId !== saved.id) {
      savedId = saved.id;
      yield* Queue.offer(changed, undefined);
    }
  });
  const refreshSafely = refresh.pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (failureState(error) === "stopped") return yield* Effect.fail(error);
        yield* reportChange({ refresh_error: failureReason(error) });
      }),
    ),
  );
  const events = watcher.events.pipe(
    Stream.map(() => undefined),
    Stream.catch(() => Stream.fromEffect(Effect.sleep("5 seconds"))),
    Stream.forever,
    Stream.merge(Stream.tick("5 seconds")),
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.runForEach(() => refreshSafely),
  );
  const sync = Effect.gen(function* () {
    let attempt = 0;
    let delay = 0;
    let paused: (Pick<WorkspaceStatus, "state" | "reason"> & { fingerprint: string }) | undefined;
    for (;;) {
      const nudged = delay > 0 ? yield* waitForWork(changed, delay) : false;
      if (nudged) attempt = 0;
      const checked = yield* checkRoot.pipe(Effect.result);
      if (checked._tag === "Failure") {
        const state = failureState(checked.failure);
        if (state === "stopped") return yield* Effect.fail(checked.failure);
        yield* reportChange({ state, reason: failureReason(checked.failure) });
        delay = yield* retryDelay(attempt++, state === "busy");
        continue;
      }
      // Installation remains live while remote sync is paused or offline.
      const installed = yield* updateAuthoredSkills(root, undefined, {
        confirmRemovals: false,
      }).pipe(Effect.result);
      if (installed._tag === "Failure") {
        const state = failureState(installed.failure);
        if (state === "stopped") return yield* Effect.fail(installed.failure);
        yield* reportChange({
          state: paused === undefined ? state : status.state,
          reason: paused === undefined ? failureReason(installed.failure) : status.reason,
          installation_error: failureReason(installed.failure),
        });
        delay = yield* retryDelay(attempt++, state === "busy");
        continue;
      }
      yield* reportChange({ installation_error: null });
      const fingerprint = yield* credentials;
      if (paused?.fingerprint === fingerprint) {
        // A root or installation failure may have replaced the pause on display.
        yield* reportChange({ state: paused.state, reason: paused.reason });
        delay = 30_000;
        continue;
      }
      paused = undefined;
      const result = yield* syncAuthorWorkspace(
        root,
        { home, apply: true, confirmRemovals: false },
        registry,
      ).pipe(Effect.timeout("30 seconds"), Effect.result);
      // Sync may have changed local files even on a failed pass. Release its lease first.
      const after = yield* updateAuthoredSkills(root, undefined, { confirmRemovals: false }).pipe(
        Effect.result,
      );
      if (after._tag === "Failure" && result._tag === "Success") {
        const state = failureState(after.failure);
        if (state === "stopped") return yield* Effect.fail(after.failure);
        yield* reportChange({
          state,
          reason: failureReason(after.failure),
          installation_error: failureReason(after.failure),
        });
        delay = yield* retryDelay(attempt++, state === "busy");
        continue;
      }
      if (result._tag === "Failure") {
        const state = failureState(result.failure);
        yield* reportChange({
          state,
          reason: failureReason(result.failure),
          installation_error: after._tag === "Failure" ? failureReason(after.failure) : null,
        });
        if (state === "stopped") return yield* Effect.fail(result.failure);
        if (state === "auth_required" || state === "scope_missing")
          paused = { fingerprint, state, reason: failureReason(result.failure) };
        delay = yield* retryDelay(attempt++, state === "busy");
      } else {
        if (
          result.success.status === "blocked" ||
          result.success.status === "waiting_for_removal"
        ) {
          yield* reportChange({ state: "blocked", reason: result.success.status });
          delay = 30_000;
          continue;
        }
        attempt = 0;
        // last_sync_at records recovery or work, rather than writing on every clean poll.
        if (
          status.state !== "idle" ||
          result.success.status !== "up_to_date" ||
          status.unsynced_revisions !== 0
        ) {
          const saved = yield* watcher.refresh.pipe(Effect.result);
          if (saved._tag === "Failure") {
            const state = failureState(saved.failure);
            if (state === "stopped") return yield* Effect.fail(saved.failure);
            yield* reportChange({ state, refresh_error: failureReason(saved.failure) });
            delay = yield* retryDelay(attempt++, state === "busy");
            continue;
          }
          yield* reportChange({
            state: "idle",
            reason: null,
            unsynced_revisions: saved.success.unsynced_revisions,
            refresh_error: null,
            last_sync_at: new Date(yield* Clock.currentTimeMillis).toISOString(),
          });
        }
        if (result.success.status !== "up_to_date") yield* Queue.offer(libraryChanged, undefined);
        delay = 30_000;
      }
    }
  });
  yield* refreshSafely;
  yield* Queue.clear(changed);
  return yield* Effect.raceFirst(events, sync).pipe(
    Effect.catch((error) => reportChange({ state: "stopped", reason: failureReason(error) })),
  );
}, Effect.scoped);
