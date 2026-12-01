import { Hash } from "../src/shared/hash.js";
import { currentLibraryManifest } from "../src/library/library-contracts.js";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Queue, Ref, Deferred } from "effect";
import { TestClock } from "effect/testing";
import * as Library from "../src/library/library.js";
import { Revision } from "../src/library/snapshot.js";
import { skitLayer } from "../src/platform/layer.js";
import type { LibraryConnection } from "../src/daemon/library.js";
import { syncLibrary } from "../src/daemon/library.js";
import type { DaemonRuntime } from "../src/daemon/contracts.js";
import { daemonFixture } from "./helpers/daemon.js";

const initial: DaemonRuntime = {
  pid: 1,
  started_at: "2026-01-01T00:00:00.000Z",
  state: "starting",
  reason: null,
  last_sync_at: null,
  conflicts: null,
  discovery_error: null,
};

describe("skit daemon run", () => {
  describe("Keeping the Library synced", () => {
    it.effect("A Library conflict pauses automatic sync until the saved Library changes.", () =>
      Effect.gen(function* () {
        const f = yield* daemonFixture;
        yield* Effect.gen(function* () {
          const library = yield* Library.Service;
          const calls = yield* Ref.make(0);
          const revision = yield* Ref.make(Revision.make("before"));
          const events = yield* Queue.unbounded<DaemonRuntime>();
          const changed = yield* Queue.sliding<void>(1);
          const connection: LibraryConnection<never> = {
            origin: "https://registry.example",
            transport: {
              read: Effect.succeed(null),
              upload: () => Effect.void,
              write: () => Effect.die("must not write"),
              download: () => Effect.die("must not download"),
            },
          };
          const fiber = yield* syncLibrary(
            Effect.succeed(connection),
            Effect.succeed("credential"),
            changed,
            initial,
            (status) => Queue.offer(events, status).pipe(Effect.asVoid),
          ).pipe(
            Effect.provideService(Library.Service, {
              ...library,
              read: Ref.get(revision).pipe(
                Effect.map((revision) => ({ _tag: "Absent" as const, revision })),
              ),
              sync: () =>
                Ref.update(calls, (n) => n + 1).pipe(
                  Effect.as({
                    status: "conflicted" as const,
                    conflicts: ["skill"],
                    conflict_details: [],
                  }),
                ),
            }),
            Effect.forkScoped,
          );
          assert.strictEqual((yield* Queue.take(events)).state, "conflicted");
          yield* TestClock.adjust("3 minutes");
          assert.strictEqual(yield* Ref.get(calls), 1);
          yield* Ref.set(revision, Revision.make("after"));
          yield* Queue.offer(changed, undefined);
          // Wait for the next transition after resolving the fake conflict.
          yield* TestClock.adjust("1 second");
          assert.strictEqual(yield* Ref.get(calls), 2);
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(f.layer));
      }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect("A sign-in problem pauses Library requests until the saved login changes.", () =>
      Effect.gen(function* () {
        const f = yield* daemonFixture;
        yield* Effect.gen(function* () {
          const library = yield* Library.Service;
          const calls = yield* Ref.make(0);
          const credentials = yield* Ref.make("old");
          const changed = yield* Queue.sliding<void>(1);
          const events = yield* Queue.unbounded<DaemonRuntime>();
          const fiber = yield* syncLibrary(
            Ref.update(calls, (n) => n + 1).pipe(
              Effect.andThen(Effect.fail({ _tag: "AuthenticationRequired" })),
            ),
            Ref.get(credentials),
            changed,
            initial,
            (status) => Queue.offer(events, status).pipe(Effect.asVoid),
          ).pipe(Effect.provideService(Library.Service, library), Effect.forkScoped);
          assert.strictEqual((yield* Queue.take(events)).state, "auth_required");
          yield* TestClock.adjust("10 minutes");
          assert.strictEqual(yield* Ref.get(calls), 1);
          yield* Ref.set(credentials, "new");
          yield* Queue.offer(changed, undefined);
          yield* TestClock.adjust("1 second");
          assert.strictEqual(yield* Ref.get(calls), 2);
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(f.layer));
      }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect("A Library conflict is checked again when the Registry Library changes.", () =>
      Effect.gen(function* () {
        const f = yield* daemonFixture;
        yield* Effect.gen(function* () {
          const library = yield* Library.Service;
          const calls = yield* Ref.make(0);
          const head = yield* Ref.make<string | null>(null);
          const events = yield* Queue.unbounded<DaemonRuntime>();
          const changed = yield* Queue.sliding<void>(1);
          const emptyManifest = currentLibraryManifest({
            collections: [],
            skills: [],
            collection_versions: [],
            imports: [],
            enabled: [],
            snapshot_digests: [],
          });
          // The real transport owns manifest validation. This test changes only the head identity;
          // Library.sync is replaced below, so no fabricated manifest enters the Library owner.
          const connection: LibraryConnection<never> = {
            origin: "https://registry.example",
            transport: {
              read: Ref.get(head).pipe(
                Effect.map((id) =>
                  id === null
                    ? null
                    : { library_id: "library", revision_id: id, manifest: emptyManifest },
                ),
              ),
              upload: () => Effect.void,
              write: () => Effect.die("Unexpected write"),
              download: () => Effect.die("Unexpected download"),
            },
          };
          const fiber = yield* syncLibrary(
            Effect.succeed(connection),
            Effect.succeed("credential"),
            changed,
            initial,
            (status) => Queue.offer(events, status).pipe(Effect.asVoid),
          ).pipe(
            Effect.provideService(Library.Service, {
              ...library,
              sync: () =>
                Effect.gen(function* () {
                  yield* Ref.update(calls, (n) => n + 1);
                  return (yield* Ref.get(head)) === null
                    ? {
                        status: "conflicted" as const,
                        conflicts: ["skill"],
                        conflict_details: [],
                      }
                    : { status: "clean" as const, changed: false };
                }),
            }),
            Effect.forkScoped,
          );
          assert.strictEqual((yield* Queue.take(events)).state, "conflicted");
          yield* TestClock.adjust("3 minutes");
          assert.strictEqual(yield* Ref.get(calls), 1);
          yield* Ref.set(head, "new-head");
          yield* Queue.offer(changed, undefined);
          assert.strictEqual((yield* Queue.take(events)).state, "idle");
          assert.strictEqual(yield* Ref.get(calls), 2);
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(f.layer));
      }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    for (const status of ["local_bytes_changed", "resolution_invalid"] as const) {
      it.effect(
        status === "local_bytes_changed"
          ? "The daemon retries when files change during Library sync."
          : "The daemon retries when conflict choices need review.",
        () =>
          Effect.gen(function* () {
            const f = yield* daemonFixture;
            yield* Effect.gen(function* () {
              const library = yield* Library.Service;
              const calls = yield* Ref.make(0);
              const events = yield* Queue.unbounded<DaemonRuntime>();
              const changed = yield* Queue.sliding<void>(1);
              const connection: LibraryConnection = {
                origin: "https://registry.example",
                transport: {
                  read: Effect.succeed(null),
                  upload: () => Effect.void,
                  write: () => Effect.die("Unexpected write"),
                  download: () => Effect.die("Unexpected download"),
                },
              };
              const fiber = yield* syncLibrary(
                Effect.succeed(connection),
                Effect.succeed("credential"),
                changed,
                initial,
                (value) => Queue.offer(events, value).pipe(Effect.asVoid),
              ).pipe(
                Effect.provideService(Library.Service, {
                  ...library,
                  sync: () =>
                    Effect.gen(function* () {
                      yield* Ref.update(calls, (n) => n + 1);
                      if ((yield* Ref.get(calls)) > 1)
                        return { status: "clean" as const, changed: false };
                      return status === "local_bytes_changed"
                        ? { status, hash: Hash.make("sha256:" + "a".repeat(64)) }
                        : { status };
                    }),
                }),
                Effect.forkScoped,
              );
              assert.strictEqual((yield* Queue.take(events)).state, "retrying");
              yield* TestClock.adjust("1 second");
              assert.strictEqual(yield* Ref.get(calls), 1);
              yield* TestClock.adjust("2 seconds");
              assert.strictEqual((yield* Queue.take(events)).state, "idle");
              assert.strictEqual(yield* Ref.get(calls), 2);
              yield* Fiber.interrupt(fiber);
            }).pipe(Effect.provide(f.layer));
          }).pipe(Effect.scoped, Effect.provide(skitLayer)),
      );
    }

    it.effect("A Library sync that needs more than thirty seconds is allowed to finish.", () =>
      Effect.gen(function* () {
        const f = yield* daemonFixture;
        yield* Effect.gen(function* () {
          const library = yield* Library.Service;
          const started = yield* Deferred.make<void>();
          const events = yield* Queue.unbounded<DaemonRuntime>();
          const changed = yield* Queue.sliding<void>(1);
          const connection: LibraryConnection = {
            origin: "https://registry.example",
            transport: {
              read: Effect.succeed(null),
              upload: () => Effect.void,
              write: () => Effect.die("Unexpected write"),
              download: () => Effect.die("Unexpected download"),
            },
          };
          const fiber = yield* syncLibrary(
            Effect.succeed(connection),
            Effect.succeed("credential"),
            changed,
            initial,
            (value) => Queue.offer(events, value).pipe(Effect.asVoid),
          ).pipe(
            Effect.provideService(Library.Service, {
              ...library,
              sync: () =>
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.sleep("45 seconds")),
                  Effect.as({ status: "clean" as const, changed: false }),
                ),
            }),
            Effect.forkScoped,
          );
          yield* Deferred.await(started);
          yield* TestClock.adjust("31 seconds");
          assert.strictEqual(yield* Queue.size(events), 0);
          yield* TestClock.adjust("14 seconds");
          assert.strictEqual((yield* Queue.take(events)).state, "idle");
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(f.layer));
      }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "Status records a completed Library sync even if some Skills could not be installed.",
      () =>
        Effect.gen(function* () {
          const f = yield* daemonFixture;
          yield* Effect.gen(function* () {
            const library = yield* Library.Service;
            const events = yield* Queue.unbounded<DaemonRuntime>();
            const changed = yield* Queue.sliding<void>(1);
            const connection: LibraryConnection = {
              origin: "https://registry.example",
              transport: {
                read: Effect.succeed(null),
                upload: () => Effect.void,
                write: () => Effect.die("Unexpected write"),
                download: () => Effect.die("Unexpected download"),
              },
            };
            const fiber = yield* syncLibrary(
              Effect.succeed(connection),
              Effect.succeed("credential"),
              changed,
              initial,
              (value) => Queue.offer(events, value).pipe(Effect.asVoid),
            ).pipe(
              Effect.provideService(Library.Service, {
                ...library,
                sync: () =>
                  Effect.succeed({
                    status: "enablement_incomplete" as const,
                    sync_status: "clean" as const,
                    changed: false,
                    revision_id: "remote",
                    installed: 0,
                    uninstalled: 0,
                    enablement_issues: [],
                  }),
              }),
              Effect.forkScoped,
            );
            const event = yield* Queue.take(events);
            assert.strictEqual(event.state, "conflicted");
            assert.isNotNull(event.last_sync_at);
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(f.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect("A stalled Library request times out and is retried.", () =>
      Effect.gen(function* () {
        const f = yield* daemonFixture;
        yield* Effect.gen(function* () {
          const library = yield* Library.Service;
          const started = yield* Deferred.make<void>();
          const events = yield* Queue.unbounded<DaemonRuntime>();
          const changed = yield* Queue.sliding<void>(1);
          const connection: LibraryConnection = {
            origin: "https://registry.example",
            transport: {
              read: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
              upload: () => Effect.void,
              write: () => Effect.die("Unexpected write"),
              download: () => Effect.die("Unexpected download"),
            },
          };
          const fiber = yield* syncLibrary(
            Effect.succeed(connection),
            Effect.succeed("credential"),
            changed,
            initial,
            (value) => Queue.offer(events, value).pipe(Effect.asVoid),
          ).pipe(
            Effect.provideService(Library.Service, {
              ...library,
              sync: (_options, transport) =>
                transport.read.pipe(Effect.as({ status: "clean" as const, changed: false })),
            }),
            Effect.forkScoped,
          );
          yield* Deferred.await(started);
          yield* TestClock.adjust("29 seconds");
          assert.strictEqual(yield* Queue.size(events), 0);
          yield* TestClock.adjust("1 second");
          const event = yield* Queue.take(events);
          assert.strictEqual(event.state, "retrying");
          assert.strictEqual(event.reason, "TimeoutError");
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(f.layer));
      }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );
  });
});
