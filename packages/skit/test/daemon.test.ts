import { AuthorHistoryInvalid } from "../src/author/history-failures.js";
import { AuthorHistory } from "../src/author/internal/history.js";
import { SqlClient } from "effect/sql";
import {
  libraryDatabasePath,
  prepareLibraryDatabase,
  withLibraryDatabase,
} from "../src/library/database.js";
import { lockFile } from "../src/platform/file-lock.js";
import { join } from "node:path";
import type { LibraryConnection } from "../src/daemon/library.js";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Queue, Ref, Exit, Scope, Deferred, Clock } from "effect";
import { TestClock } from "effect/testing";
import * as Daemon from "../src/daemon/daemon.js";
import { skitLayer } from "../src/platform/layer.js";
import { initializeAuthorWorkspace } from "../src/author/initialize.js";
import { syncAuthorWorkspace } from "../src/author/sync.js";
import { daemonFixture, daemonRegistry } from "./helpers/daemon.js";

const noLibrary: Effect.Effect<LibraryConnection<never>, { readonly _tag: string }> = Effect.fail({
  _tag: "AuthenticationRequired",
});

describe("skit daemon run", () => {
  describe("Running one daemon and finding workspaces", () => {
    it.effect(
      "Only one daemon runs for a SKIT home, and stopping it allows another to start.",
      () =>
        Effect.gen(function* () {
          const f = yield* daemonFixture;
          const registry = yield* daemonRegistry;
          yield* Effect.gen(function* () {
            const events = yield* Queue.unbounded<Daemon.DaemonEvent>();
            const adapters = {
              author: registry.registry,
              credentials: () => Effect.succeed("local"),
              library: noLibrary,
            };
            const run = Daemon.run({ home: f.home, userHome: f.directory }, adapters, (event) =>
              Queue.offer(events, event).pipe(Effect.asVoid),
            );
            const fiber = yield* run.pipe(Effect.forkScoped);
            yield* Queue.take(events);
            assert.strictEqual((yield* Daemon.status(f.home)).running, true);
            const clock = yield* Clock.Clock;
            const waiting = yield* Deferred.make<void>();
            const duplicate = yield* run.pipe(
              Effect.provideService(Clock.Clock, {
                ...clock,
                sleep: (duration) =>
                  Deferred.succeed(waiting, undefined).pipe(Effect.andThen(clock.sleep(duration))),
              }),
              Effect.flip,
              Effect.forkScoped,
            );
            yield* Deferred.await(waiting);
            yield* TestClock.adjust("500 millis");
            assert.strictEqual((yield* Fiber.join(duplicate))._tag, "DaemonAlreadyRunning");
            yield* Fiber.interrupt(fiber);
            assert.strictEqual((yield* Daemon.status(f.home)).running, false);
          }).pipe(Effect.provide(f.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "The daemon starts syncing newly connected workspaces and stops watching deleted folders.",
      () =>
        Effect.gen(function* () {
          const f = yield* daemonFixture;
          const registry = yield* daemonRegistry;
          yield* Effect.gen(function* () {
            const events = yield* Queue.unbounded<Daemon.DaemonEvent>();
            const fiber = yield* Daemon.run(
              { home: f.home, userHome: f.directory },
              {
                author: registry.registry,
                credentials: () => Effect.succeed("local"),
                library: noLibrary,
              },
              (event) => Queue.offer(events, event).pipe(Effect.asVoid),
            ).pipe(Effect.forkScoped);
            let event = yield* Queue.take(events);
            while (event.event !== "runtime" || event.status.state !== "auth_required")
              event = yield* Queue.take(events);
            yield* initializeAuthorWorkspace(f.root, f.home);
            yield* syncAuthorWorkspace(
              f.root,
              { home: f.home, apply: true, to: "someone/sample", visibility: "private" },
              registry.registry,
            );
            yield* TestClock.adjust("60 seconds");
            event = yield* Queue.take(events);
            while (event.event !== "workspace") event = yield* Queue.take(events);
            assert.strictEqual(event.status.root, f.root);
            yield* f.fs.remove(f.root, { recursive: true });
            yield* TestClock.adjust("60 seconds");
            event = yield* Queue.take(events);
            while (event.event !== "workspace_removed") event = yield* Queue.take(events);
            assert.deepStrictEqual((yield* Daemon.status(f.home)).workspaces, []);
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(f.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect("Workspace sync resumes after the saved login changes.", () =>
      Effect.gen(function* () {
        const f = yield* daemonFixture;
        const registry = yield* daemonRegistry;
        yield* Effect.gen(function* () {
          yield* initializeAuthorWorkspace(f.root, f.home);
          yield* syncAuthorWorkspace(
            f.root,
            { home: f.home, apply: true, to: "someone/sample", visibility: "private" },
            registry.registry,
          );
          const credential = yield* Ref.make("old");
          const calls = yield* Ref.make(0);
          const events = yield* Queue.unbounded<Daemon.DaemonEvent>();
          const fiber = yield* Daemon.run(
            { home: f.home, userHome: f.directory },
            {
              author: {
                ...registry.registry,
                connect: () =>
                  Effect.gen(function* () {
                    yield* Ref.update(calls, (n) => n + 1);
                    if ((yield* Ref.get(credential)) === "old")
                      return yield* Effect.fail({ _tag: "CredentialLacksScope" });
                    return registry.session;
                  }),
              },
              credentials: () => Ref.get(credential),
              library: noLibrary,
            },
            (event) => Queue.offer(events, event).pipe(Effect.asVoid),
          ).pipe(Effect.forkScoped);
          let event = yield* Queue.take(events);
          while (event.event !== "workspace" || event.status.state !== "scope_missing")
            event = yield* Queue.take(events);
          yield* TestClock.adjust("3 minutes");
          assert.strictEqual(yield* Ref.get(calls), 1);
          yield* Ref.set(credential, "new");
          yield* TestClock.adjust("60 seconds");
          event = yield* Queue.take(events);
          while (event.event !== "workspace" || event.status.state !== "idle")
            event = yield* Queue.take(events);
          assert.strictEqual(yield* Ref.get(calls), 2);
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(f.layer));
      }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "The daemon reports missing permission even before any workspace is connected, and resumes after login changes.",
      () =>
        Effect.gen(function* () {
          const f = yield* daemonFixture;
          const registry = yield* daemonRegistry;
          yield* Effect.gen(function* () {
            const credential = yield* Ref.make("old");
            const calls = yield* Ref.make(0);
            const events = yield* Queue.unbounded<Daemon.DaemonEvent>();
            const fiber = yield* Daemon.run(
              { home: f.home, userHome: f.directory },
              {
                author: {
                  ...registry.registry,
                  list: Effect.gen(function* () {
                    yield* Ref.update(calls, (n) => n + 1);
                    if ((yield* Ref.get(credential)) === "old")
                      return yield* Effect.fail({ _tag: "CredentialLacksScope" });
                    return { origin: "https://registry.example", skits: [] };
                  }),
                },
                credentials: () => Ref.get(credential),
                // Keep the Library retry timer out of this discovery-only test.
                library: Effect.never,
              },
              (event) => Queue.offer(events, event).pipe(Effect.asVoid),
            ).pipe(Effect.forkScoped);
            let event = yield* Queue.take(events);
            while (event.event !== "runtime" || event.status.discovery_error !== "scope_missing")
              event = yield* Queue.take(events);
            // Discovery reads workspace history between polls. Advancing past that I/O
            // before the next sleep is registered can strand the daemon on a future tick.
            const waitingForPoll = TestClock.testClockWith((clock) =>
              Effect.gen(function* () {
                while (clock.stateUnsafe().sleeps.length === 0) yield* Effect.yieldNow;
              }),
            );
            yield* waitingForPoll;
            for (let minute = 0; minute < 3; minute++) {
              yield* TestClock.adjust("60 seconds");
              yield* waitingForPoll;
              assert.strictEqual(yield* Ref.get(calls), 1);
            }
            yield* Ref.set(credential, "new");
            yield* TestClock.adjust("60 seconds");
            event = yield* Queue.take(events);
            while (event.event !== "runtime" || event.status.discovery_error !== null)
              event = yield* Queue.take(events);
            assert.strictEqual(yield* Ref.get(calls), 2);
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(f.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "The daemon downloads missing SKITs into folders named for their Registry and owner, and allows large downloads to finish.",
      () =>
        Effect.gen(function* () {
          const source = yield* daemonFixture;
          const target = yield* daemonFixture;
          const registry = yield* daemonRegistry;
          yield* Effect.gen(function* () {
            yield* initializeAuthorWorkspace(source.root, source.home);
            yield* syncAuthorWorkspace(
              source.root,
              { home: source.home, apply: true, to: "someone/sample", visibility: "private" },
              registry.registry,
            );
          }).pipe(Effect.provide(source.layer));
          yield* Effect.gen(function* () {
            const events = yield* Queue.unbounded<Daemon.DaemonEvent>();
            const pulling = yield* Deferred.make<void>();
            let connecting = true;
            const fiber = yield* Daemon.run(
              { home: target.home, userHome: target.directory },
              {
                author: {
                  ...registry.registry,
                  connect: () =>
                    Effect.gen(function* () {
                      if (connecting) {
                        connecting = false;
                        yield* Deferred.succeed(pulling, undefined);
                        yield* Effect.sleep("45 seconds");
                      }
                      return yield* registry.registry.connect();
                    }),
                  list: Ref.get(registry.current).pipe(
                    Effect.map((id) => ({
                      origin: "https://registry.example",
                      skits: [
                        {
                          skit_id: "someone/sample",
                          visibility: "private" as const,
                          current_revision_id: id,
                          current_revision_published: false,
                          most_recent_release_version: null,
                        },
                      ],
                    })),
                  ),
                },
                credentials: () => Effect.succeed("local"),
                library: noLibrary,
              },
              (event) => Queue.offer(events, event).pipe(Effect.asVoid),
            ).pipe(Effect.forkScoped);
            yield* Deferred.await(pulling);
            yield* TestClock.adjust("31 seconds");
            const early = yield* Queue.clear(events);
            assert.isFalse(early.some((event) => event.event === "workspace"));
            yield* TestClock.adjust("14 seconds");
            let event = yield* Queue.take(events);
            while (event.event !== "workspace") event = yield* Queue.take(events);
            const expected = join(target.directory, "skit/registry.example/someone/sample");
            assert.strictEqual(event.status.root, expected);
            assert.strictEqual(
              yield* target.fs.readFileString(join(expected, "skills/sample/SKILL.md")),
              yield* source.fs.readFileString(join(source.root, "skills/sample/SKILL.md")),
            );
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(target.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect("Old or unreadable status records do not prevent the daemon from starting.", () =>
      Effect.gen(function* () {
        const f = yield* daemonFixture;
        const registry = yield* daemonRegistry;
        yield* Effect.gen(function* () {
          yield* prepareLibraryDatabase(f.home, true);
          yield* withLibraryDatabase(
            libraryDatabasePath(f.home),
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`INSERT INTO daemon_runtime VALUES (1,'not json')`;
              yield* sql`INSERT INTO daemon_workspaces VALUES ('stale','{"old_shape":true}')`;
            }),
          );
          const before = yield* Daemon.status(f.home);
          assert.isNull(before.runtime);
          assert.deepStrictEqual(before.workspaces, []);
          const events = yield* Queue.unbounded<Daemon.DaemonEvent>();
          const fiber = yield* Daemon.run(
            { home: f.home, userHome: f.directory },
            {
              author: registry.registry,
              credentials: () => Effect.succeed("local"),
              library: noLibrary,
            },
            (event) => Queue.offer(events, event).pipe(Effect.asVoid),
          ).pipe(Effect.forkScoped);
          let event = yield* Queue.take(events);
          while (event.event !== "workspace_removed") event = yield* Queue.take(events);
          assert.strictEqual(event.workspace_id, "stale");
          const rows = yield* withLibraryDatabase(
            libraryDatabasePath(f.home),
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              return yield* sql`SELECT workspace_id FROM daemon_workspaces`;
            }),
            true,
          );
          assert.deepStrictEqual(rows, []);
          assert.isNotNull((yield* Daemon.status(f.home)).runtime);
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(f.layer));
      }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect("Checking daemon status while it starts does not prevent startup.", () =>
      Effect.gen(function* () {
        const f = yield* daemonFixture;
        const registry = yield* daemonRegistry;
        yield* Effect.gen(function* () {
          yield* f.fs.makeDirectory(f.home);
          const probe = yield* Scope.make();
          yield* lockFile(join(f.home, "daemon.lock.sqlite")).pipe(Scope.provide(probe));
          const events = yield* Queue.unbounded<Daemon.DaemonEvent>();
          const clock = yield* Clock.Clock;
          const waiting = yield* Deferred.make<void>();
          const fiber = yield* Daemon.run(
            { home: f.home, userHome: f.directory },
            {
              author: registry.registry,
              credentials: () => Effect.succeed("local"),
              library: noLibrary,
            },
            (event) => Queue.offer(events, event).pipe(Effect.asVoid),
          ).pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              sleep: (duration) =>
                Deferred.succeed(waiting, undefined).pipe(Effect.andThen(clock.sleep(duration))),
            }),
            Effect.forkScoped,
          );
          yield* Deferred.await(waiting);
          yield* TestClock.adjust("200 millis");
          assert.strictEqual(yield* Queue.size(events), 0);
          yield* Scope.close(probe, Exit.void);
          yield* TestClock.adjust("100 millis");
          assert.strictEqual((yield* Queue.take(events)).event, "runtime");
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(f.layer));
      }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "The daemon waits longer between failed workspace checks, while Library sync can still resume after login changes.",
      () =>
        Effect.gen(function* () {
          const f = yield* daemonFixture;
          const registry = yield* daemonRegistry;
          yield* Effect.gen(function* () {
            const history = yield* AuthorHistory;
            const calls = yield* Ref.make(0);
            const credential = yield* Ref.make("old");
            const events = yield* Queue.unbounded<Daemon.DaemonEvent>();
            const fiber = yield* Daemon.run(
              { home: f.home, userHome: f.directory },
              {
                author: registry.registry,
                credentials: () => Ref.get(credential),
                library: Effect.gen(function* () {
                  if ((yield* Ref.get(credential)) === "old")
                    return yield* Effect.fail({ _tag: "AuthenticationRequired" });
                  return {
                    origin: "https://registry.example",
                    transport: {
                      read: Effect.succeed(null),
                      upload: () => Effect.void,
                      write: () => Effect.die("Unexpected write"),
                      download: () => Effect.die("Unexpected download"),
                    },
                  };
                }),
              },
              (event) => Queue.offer(events, event).pipe(Effect.asVoid),
            ).pipe(
              Effect.provideService(AuthorHistory, {
                ...history,
                workspaces: Ref.update(calls, (n) => n + 1).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new AuthorHistoryInvalid({
                        path: f.home,
                        reason: { _tag: "JournalRedirected" },
                      }),
                    ),
                  ),
                ),
              }),
              Effect.forkScoped,
            );
            let event = yield* Queue.take(events);
            while (event.event !== "runtime" || event.status.state !== "auth_required")
              event = yield* Queue.take(events);
            yield* TestClock.adjust("1 second");
            assert.strictEqual(yield* Ref.get(calls), 1);
            yield* Ref.set(credential, "new");
            yield* TestClock.adjust("2 seconds");
            event = yield* Queue.take(events);
            while (event.event !== "runtime" || event.status.state !== "idle")
              event = yield* Queue.take(events);
            assert.strictEqual(yield* Ref.get(calls), 2);
            yield* TestClock.adjust("500 millis");
            assert.strictEqual(yield* Ref.get(calls), 2);
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(f.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "A workspace with unreadable settings stays listed and continues to be checked.",
      () =>
        Effect.gen(function* () {
          const f = yield* daemonFixture;
          const registry = yield* daemonRegistry;
          yield* Effect.gen(function* () {
            yield* initializeAuthorWorkspace(f.root, f.home);
            yield* syncAuthorWorkspace(
              f.root,
              { home: f.home, apply: true, to: "someone/sample", visibility: "private" },
              registry.registry,
            );
            const metadata = join(f.root, ".skit/workspace.json");
            const saved = yield* f.fs.readFileString(metadata);
            const events = yield* Queue.unbounded<Daemon.DaemonEvent>();
            const fiber = yield* Daemon.run(
              { home: f.home, userHome: f.directory },
              {
                author: registry.registry,
                credentials: () => Effect.succeed("local"),
                library: noLibrary,
              },
              (event) => Queue.offer(events, event).pipe(Effect.asVoid),
            ).pipe(Effect.forkScoped);
            const seen: Daemon.DaemonEvent[] = [];
            const until = (state: string) =>
              Effect.gen(function* () {
                for (;;) {
                  const event = yield* Queue.take(events);
                  seen.push(event);
                  if (event.event === "workspace" && event.status.state === state)
                    return event.status;
                }
              });
            yield* until("idle");
            yield* f.fs.writeFileString(metadata, "{");
            yield* TestClock.adjust("30 seconds");
            assert.strictEqual((yield* until("retrying")).reason, "AuthorWorkspaceMetadataInvalid");
            // Two discovery passes see the unreadable root.
            yield* TestClock.adjust("2 minutes");
            yield* f.fs.writeFileString(metadata, saved);
            yield* TestClock.adjust("2 minutes");
            yield* until("idle");
            assert.isFalse(seen.some((event) => event.event === "workspace_removed"));
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(f.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect("The daemon explains why a workspace could not be read at startup.", () =>
      Effect.gen(function* () {
        const f = yield* daemonFixture;
        const registry = yield* daemonRegistry;
        yield* Effect.gen(function* () {
          yield* initializeAuthorWorkspace(f.root, f.home);
          yield* syncAuthorWorkspace(
            f.root,
            { home: f.home, apply: true, to: "someone/sample", visibility: "private" },
            registry.registry,
          );
          yield* f.fs.writeFileString(join(f.root, ".skit/workspace.json"), "{");
          const events = yield* Queue.unbounded<Daemon.DaemonEvent>();
          const fiber = yield* Daemon.run(
            { home: f.home, userHome: f.directory },
            {
              author: registry.registry,
              credentials: () => Effect.succeed("local"),
              library: noLibrary,
            },
            (event) => Queue.offer(events, event).pipe(Effect.asVoid),
          ).pipe(Effect.forkScoped);
          let event = yield* Queue.take(events);
          while (event.event !== "workspace") event = yield* Queue.take(events);
          assert.strictEqual(event.status.root, f.root);
          assert.strictEqual(event.status.state, "retrying");
          assert.strictEqual(event.status.reason, "AuthorWorkspaceMetadataInvalid");
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(f.layer));
      }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );
  });
});
