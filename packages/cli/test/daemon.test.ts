import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Queue, Schema } from "effect";
import { expect, vi } from "vitest";
import { join } from "node:path";
import { DaemonStatus } from "@smolai/skit-core/daemon";
import { skitLayer } from "@smolai/skit-core/platform";
import { cliLayer } from "../src/application.js";
import { Registry } from "../src/registry/index.js";
import { skitCommand } from "../src/commands/tree.js";
import { runCommandTree } from "../src/commands/runtime.js";
import { result } from "../src/commands/result.js";
import type { CommandResult } from "../src/commands/types.js";
import { renderContract } from "../src/commands/output-presenters.js";
import { defaultTerminalEnvironment } from "../src/commands/output-frame.js";
import { rendererTestLayer } from "./helpers/renderer.js";
import { readStoredToken } from "../src/registry/credential-store.js";

vi.mock("../src/registry/credential-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/registry/credential-store.js")>()),
  readStoredToken: vi.fn(() => Effect.die("Fingerprint must not access OS credential store")),
}));

describe("skit daemon status", () => {
  describe("Reporting saved state", () => {
    it.effect(
      "daemon status parses its route and emits its declared JSON contract on an empty home",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "skit-daemon-cli-" });
          const results = yield* Queue.unbounded<CommandResult>();
          yield* runCommandTree(
            skitCommand,
            ["daemon", "status", "--home", home, "--json"],
            "test",
          ).pipe(
            Effect.provide(
              rendererTestLayer({
                result: (value) => Queue.offer(results, value).pipe(Effect.asVoid),
              }),
            ),
          );
          const value = yield* Queue.take(results);
          assert.strictEqual(value.schema, "skit.daemon.status.v1");
          assert.deepStrictEqual(
            yield* Schema.decodeUnknownEffect(DaemonStatus)(value.encodedData),
            {
              running: false,
              runtime: null,
              workspaces: [],
            },
          );
          assert.isFalse(yield* fs.exists(join(home, "library.sqlite")));
        }).pipe(Effect.scoped, Effect.provide(cliLayer(true)), Effect.provide(skitLayer)),
    );
  });
});

describe("skit daemon run", () => {
  describe("Noticing credential changes", () => {
    it.effect(
      "credential fingerprints detect scope and login changes without opening the OS store",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const home = yield* fs.makeTempDirectoryScoped({ prefix: "skit-daemon-auth-" });
          const credential = {
            tokenStorage: "keychain",
            tokenId: "first",
            tokenPrefix: "skit_test",
            scopes: ["library:sync"],
          };
          const save = (entry: typeof credential) =>
            fs.writeFileString(
              join(home, "auth.json"),
              JSON.stringify({ schemaVersion: 1, servers: { "https://registry.example": entry } }),
            );
          yield* save(credential);
          const first = yield* Registry.credentialFingerprint({
            home,
            origin: "https://registry.example",
          });
          assert.strictEqual(
            yield* Registry.credentialFingerprint({ home, origin: "https://registry.example" }),
            first,
          );
          yield* save({
            ...credential,
            tokenId: "second",
            scopes: ["library:sync", "authoring:write"],
          });
          assert.notStrictEqual(
            yield* Registry.credentialFingerprint({ home, origin: "https://registry.example" }),
            first,
          );
          expect(readStoredToken).not.toHaveBeenCalled();
        }).pipe(Effect.scoped, Effect.provide(cliLayer(false)), Effect.provide(skitLayer)),
    );
  });
});

describe("skit daemon status", () => {
  describe("Reporting saved state", () => {
    it("renders lock liveness and a missing scope with the affected workspace", () => {
      const value = result("daemonStatus", {
        running: true,
        runtime: {
          pid: 42,
          started_at: "2026-01-01T00:00:00Z",
          state: "idle",
          reason: null,
          last_sync_at: null,
          conflicts: null,
          discovery_error: null,
        },
        workspaces: [
          {
            workspace_id: "workspace",
            root: "/skills/sample",
            state: "scope_missing",
            reason: "CredentialLacksScope",
            last_sync_at: null,
            unsynced_revisions: 2,
            refresh_error: null,
            installation_error: null,
          },
        ],
      });
      const rendered = renderContract(value, defaultTerminalEnvironment);
      expect(rendered).toContain("Daemon running (PID 42)");
      expect(rendered).toContain("/skills/sample: scope_missing");
      expect(rendered).toContain("2 unsynced");
    });
  });
});
