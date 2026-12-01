import { systemError } from "effect/PlatformError";
import * as Library from "../src/library/library.js";
import { HomeBusy } from "../src/platform/lock-failures.js";
import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, FileSystem, Option, Queue, Ref, Scope } from "effect";
import { TestClock } from "effect/testing";
import { join } from "node:path";
import { skitLayer } from "../src/platform/layer.js";
import { initializeAuthorWorkspace } from "../src/author/initialize.js";
import { syncAuthorWorkspace } from "../src/author/sync.js";
import { AuthorWorkspace } from "../src/author/internal/workspace.js";
import { superviseWorkspace } from "../src/daemon/workspace.js";
import type { WorkspaceStatus } from "../src/daemon/contracts.js";
import { daemonFixture, daemonRegistry } from "./helpers/daemon.js";

describe("skit daemon run", () => {
  describe("Keeping an Author Workspace synced", () => {
    it.effect(
      "Offline retries leave the workspace available to other commands, and a new edit starts another sync attempt.",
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
            const workspaces = yield* AuthorWorkspace;
            const root = yield* workspaces.resolveRoot(f.root);
            const identity = Option.getOrThrow(yield* workspaces.readIdentity(root));
            const offline = yield* Ref.make(true);
            const calls = yield* Queue.unbounded<void>();
            const changed = yield* Queue.sliding<void>(1);
            const libraryChanged = yield* Queue.sliding<void>(1);
            const events = yield* Queue.unbounded<WorkspaceStatus>();
            const fiber = yield* superviseWorkspace(
              { root, workspace_id: identity.workspaceId },
              f.home,
              {
                ...registry.registry,
                connect: () =>
                  Effect.succeed({
                    ...registry.session,
                    remote: {
                      ...registry.remote,
                      current: Queue.offer(calls, undefined).pipe(
                        Effect.andThen(
                          Effect.gen(function* () {
                            if (yield* Ref.get(offline))
                              return yield* Effect.fail({ _tag: "Offline" });
                            return yield* registry.remote.current;
                          }),
                        ),
                      ),
                    },
                  }),
              },
              Effect.succeed("credential"),
              changed,
              libraryChanged,
              (status) => Queue.offer(events, status).pipe(Effect.asVoid),
            ).pipe(Effect.forkScoped);
            let event = yield* Queue.take(events);
            while (event.state !== "retrying") event = yield* Queue.take(events);
            yield* Queue.clear(calls);
            // A foreground command can acquire immediately during the daemon's delay.
            yield* workspaces.acquire(root).pipe(Effect.scoped);
            yield* TestClock.adjust("1 second");
            assert.strictEqual(yield* Queue.size(calls), 0);
            yield* TestClock.adjust("2 seconds");
            yield* Queue.take(calls);
            yield* Ref.set(offline, false);
            yield* f.fs.writeFileString(
              join(root, "skills/sample/SKILL.md"),
              "---\nname: sample\ndescription: Sample skill\n---\nChanged offline\n",
            );
            yield* TestClock.adjust("5 seconds");
            event = yield* Queue.take(events);
            while (event.state !== "idle") event = yield* Queue.take(events);
            assert.isNotNull(event.last_sync_at);
            assert.strictEqual(event.unsynced_revisions, 0);
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(f.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "The daemon waits while another command uses the workspace and resumes when it is available.",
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
            const workspaces = yield* AuthorWorkspace;
            const root = yield* workspaces.resolveRoot(f.root);
            const identity = Option.getOrThrow(yield* workspaces.readIdentity(root));
            const leaseScope = yield* Scope.make();
            yield* workspaces.acquire(root).pipe(Scope.provide(leaseScope));
            const changed = yield* Queue.sliding<void>(1);
            const libraryChanged = yield* Queue.sliding<void>(1);
            const events = yield* Queue.unbounded<WorkspaceStatus>();
            const fiber = yield* superviseWorkspace(
              { root, workspace_id: identity.workspaceId },
              f.home,
              registry.registry,
              Effect.succeed("credential"),
              changed,
              libraryChanged,
              (status) => Queue.offer(events, status).pipe(Effect.asVoid),
            ).pipe(Effect.forkScoped);
            let event = yield* Queue.take(events);
            while (event.state !== "busy") event = yield* Queue.take(events);
            assert.strictEqual(event.reason, "AuthorWorkspaceBusy");
            yield* Scope.close(leaseScope, Exit.void);
            yield* TestClock.adjust("1 second");
            event = yield* Queue.take(events);
            while (event.state !== "idle") event = yield* Queue.take(events);
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(f.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "Missing permission pauses Registry requests while local edits keep being saved, and login changes resume sync.",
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
            const workspaces = yield* AuthorWorkspace;
            const root = yield* workspaces.resolveRoot(f.root);
            const identity = Option.getOrThrow(yield* workspaces.readIdentity(root));
            const credential = yield* Ref.make("old");
            const calls = yield* Ref.make(0);
            const changed = yield* Queue.sliding<void>(1);
            const libraryChanged = yield* Queue.sliding<void>(1);
            const events = yield* Queue.unbounded<WorkspaceStatus>();
            const fiber = yield* superviseWorkspace(
              { root, workspace_id: identity.workspaceId },
              f.home,
              {
                ...registry.registry,
                connect: () =>
                  Effect.gen(function* () {
                    yield* Ref.update(calls, (n) => n + 1);
                    if ((yield* Ref.get(credential)) === "old")
                      return yield* Effect.fail({ _tag: "CredentialLacksScope" });
                    return registry.session;
                  }),
              },
              Ref.get(credential),
              changed,
              libraryChanged,
              (status) => Queue.offer(events, status).pipe(Effect.asVoid),
            ).pipe(Effect.forkScoped);
            let event = yield* Queue.take(events);
            while (event.state !== "scope_missing") event = yield* Queue.take(events);
            yield* f.fs.writeFileString(
              join(root, "skills/sample/SKILL.md"),
              "---\nname: sample\ndescription: Sample skill\n---\nEdited while paused\n",
            );
            yield* TestClock.adjust("10 minutes");
            assert.strictEqual(yield* Ref.get(calls), 1);
            event = yield* Queue.take(events);
            while (event.unsynced_revisions === 0) event = yield* Queue.take(events);
            assert.strictEqual(event.state, "scope_missing");
            yield* Ref.set(credential, "new");
            yield* Queue.offer(changed, undefined);
            event = yield* Queue.take(events);
            while (event.state !== "idle") event = yield* Queue.take(events);
            assert.strictEqual(yield* Ref.get(calls), 2);
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(f.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "The daemon retries temporary workspace errors, and an unchanged workspace does not trigger Library sync.",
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
            const workspaces = yield* AuthorWorkspace;
            const root = yield* workspaces.resolveRoot(f.root);
            const identity = Option.getOrThrow(yield* workspaces.readIdentity(root));
            const changed = yield* Queue.sliding<void>(1);
            const libraryChanged = yield* Queue.sliding<void>(1);
            const events = yield* Queue.unbounded<WorkspaceStatus>();
            let checks = 0;
            const fiber = yield* superviseWorkspace(
              { root, workspace_id: identity.workspaceId },
              f.home,
              registry.registry,
              Effect.succeed("credential"),
              changed,
              libraryChanged,
              (value) => Queue.offer(events, value).pipe(Effect.asVoid),
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...f.fs,
                realPath: (path) =>
                  path === root && ++checks === 2
                    ? Effect.fail(
                        systemError({
                          _tag: "Unknown",
                          module: "FileSystem",
                          method: "realPath",
                          pathOrDescriptor: root,
                        }),
                      )
                    : f.fs.realPath(path),
              }),
              Effect.forkScoped,
            );
            let event = yield* Queue.take(events);
            while (event.state !== "retrying") event = yield* Queue.take(events);
            assert.strictEqual(event.reason, "PlatformError");
            yield* TestClock.adjust("3 seconds");
            event = yield* Queue.take(events);
            while (event.state !== "idle") event = yield* Queue.take(events);
            yield* TestClock.adjust("60 seconds");
            assert.strictEqual(yield* Queue.size(libraryChanged), 0);
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(f.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "Status shows both errors when Registry sync and updating installed Skills fail.",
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
            const workspaces = yield* AuthorWorkspace;
            const library = yield* Library.Service;
            const root = yield* workspaces.resolveRoot(f.root);
            const identity = Option.getOrThrow(yield* workspaces.readIdentity(root));
            const changed = yield* Queue.sliding<void>(1);
            const libraryChanged = yield* Queue.sliding<void>(1);
            const events = yield* Queue.unbounded<WorkspaceStatus>();
            let installs = 0;
            const fiber = yield* superviseWorkspace(
              { root, workspace_id: identity.workspaceId },
              f.home,
              {
                ...registry.registry,
                connect: () =>
                  Effect.succeed({
                    ...registry.session,
                    remote: { ...registry.remote, current: Effect.fail({ _tag: "Offline" }) },
                  }),
              },
              Effect.succeed("credential"),
              changed,
              libraryChanged,
              (value) => Queue.offer(events, value).pipe(Effect.asVoid),
            ).pipe(
              Effect.provideService(Library.Service, {
                ...library,
                updateAuthoredSkills: (request) =>
                  ++installs === 2
                    ? Effect.fail(new HomeBusy({ path: f.home }))
                    : library.updateAuthoredSkills(request),
              }),
              Effect.forkScoped,
            );
            let event = yield* Queue.take(events);
            while (event.reason !== "Offline") event = yield* Queue.take(events);
            assert.strictEqual(event.installation_error, "HomeBusy");
            yield* Fiber.interrupt(fiber);
          }).pipe(Effect.provide(f.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "Stopping workspace sync during a Registry request leaves the workspace available to other commands.",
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
            const workspaces = yield* AuthorWorkspace;
            const root = yield* workspaces.resolveRoot(f.root);
            const identity = Option.getOrThrow(yield* workspaces.readIdentity(root));
            const started = yield* Deferred.make<void>();
            const fiber = yield* superviseWorkspace(
              { root, workspace_id: identity.workspaceId },
              f.home,
              {
                ...registry.registry,
                connect: () =>
                  Effect.succeed({
                    ...registry.session,
                    remote: {
                      ...registry.remote,
                      current: Deferred.succeed(started, undefined).pipe(
                        Effect.andThen(Effect.never),
                      ),
                    },
                  }),
              },
              Effect.succeed("credential"),
              yield* Queue.sliding<void>(1),
              yield* Queue.sliding<void>(1),
              () => Effect.void,
            ).pipe(Effect.forkScoped);
            yield* Deferred.await(started);
            assert.strictEqual(
              (yield* workspaces.acquire(root).pipe(Effect.scoped, Effect.flip))._tag,
              "AuthorWorkspaceBusy",
            );
            yield* Fiber.interrupt(fiber);
            yield* workspaces.acquire(root).pipe(Effect.scoped);
          }).pipe(Effect.provide(f.layer));
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect("A temporary workspace error does not hide the need to sign in again.", () =>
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
          const workspaces = yield* AuthorWorkspace;
          const root = yield* workspaces.resolveRoot(f.root);
          const identity = Option.getOrThrow(yield* workspaces.readIdentity(root));
          const failing = yield* Ref.make(false);
          const events = yield* Queue.unbounded<WorkspaceStatus>();
          const fiber = yield* superviseWorkspace(
            { root, workspace_id: identity.workspaceId },
            f.home,
            {
              ...registry.registry,
              connect: () => Effect.fail({ _tag: "CredentialLacksScope" }),
            },
            Effect.succeed("credential"),
            yield* Queue.sliding<void>(1),
            yield* Queue.sliding<void>(1),
            (value) => Queue.offer(events, value).pipe(Effect.asVoid),
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...f.fs,
              realPath: (path) =>
                Ref.get(failing).pipe(
                  Effect.flatMap((fail) =>
                    fail && path === root
                      ? Effect.fail(
                          systemError({
                            _tag: "Unknown",
                            module: "FileSystem",
                            method: "realPath",
                            pathOrDescriptor: root,
                          }),
                        )
                      : f.fs.realPath(path),
                  ),
                ),
            }),
            Effect.forkScoped,
          );
          let event = yield* Queue.take(events);
          while (event.state !== "scope_missing") event = yield* Queue.take(events);
          yield* Ref.set(failing, true);
          // The first retry after the scope failure lands within three seconds.
          yield* TestClock.adjust("3 seconds");
          while (event.state !== "retrying") event = yield* Queue.take(events);
          yield* Ref.set(failing, false);
          yield* TestClock.adjust("10 seconds");
          while (event.state !== "scope_missing") event = yield* Queue.take(events);
          assert.strictEqual(event.reason, "CredentialLacksScope");
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(f.layer));
      }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );
  });
});
