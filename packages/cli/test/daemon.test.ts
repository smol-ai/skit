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
  describe("Showing daemon status", () => {
    it.effect(
      "Status reports that no daemon is running for a new SKIT home, without creating Library files.",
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
  describe("Resuming after login changes", () => {
    it.effect(
      "The daemon notices changes to saved login details and permissions without opening the system password manager.",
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
  describe("Showing daemon status", () => {
    it("Status names the workspace that needs authoring permission and shows whether the daemon is running.", () => {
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
      expect(rendered).toContain("/skills/sample: missing authoring permission");
      expect(rendered).toContain("2 unsynced");
    });
  });
});

describe("skit daemon status", () => {
  describe("Showing daemon status", () => {
    it("Synced workspaces omit an empty change count, and a single pending revision is named correctly.", () => {
      const workspace = {
        workspace_id: "workspace",
        root: "/skills/sample",
        state: "idle" as const,
        reason: null,
        last_sync_at: null,
        unsynced_revisions: 0,
        refresh_error: null,
        installation_error: null,
      };
      const synced = renderContract(
        result("daemonStatus", { running: true, runtime: null, workspaces: [workspace] }),
        defaultTerminalEnvironment,
      );
      expect(synced).toContain("/skills/sample: synced");
      expect(synced).not.toContain("unsynced");
      const pending = renderContract(
        result("daemonStatus", {
          running: true,
          runtime: null,
          workspaces: [{ ...workspace, unsynced_revisions: 1 }],
        }),
        defaultTerminalEnvironment,
      );
      expect(pending).toContain("waiting to sync; 1 unsynced revision");
      expect(pending).not.toContain("1 unsynced revisions");
    });
    it("Library conflicts have a clear next step, while JSON keeps the full conflict details.", () => {
      const conflict = {
        _tag: "RecordChanged" as const,
        key: "library/record",
        resolution: "take-remote" as const,
      };
      const value = result("daemonStatus", {
        running: true,
        runtime: {
          pid: 42,
          started_at: "2026-01-01T00:00:00Z",
          state: "conflicted",
          reason: null,
          last_sync_at: null,
          conflicts: [conflict],
          discovery_error: null,
        },
        workspaces: [],
      });
      const text = renderContract(value, defaultTerminalEnvironment);
      expect(text).toContain("Library: conflict — run skit sync");
      expect(text).toContain("1 Library sync issue. Run skit sync to resolve.");
      expect(text).not.toContain("RecordChanged");
      expect(text).not.toContain("library/record");
      const encoded = Schema.decodeUnknownSync(DaemonStatus)(value.encodedData);
      expect(encoded.runtime?.conflicts).toEqual([conflict]);
    });
    it("Sign-in, connection, workspace settings and deletion problems use readable explanations.", () => {
      for (const [state, reason, expected] of [
        ["auth_required", "AuthenticationRequired", "sign-in required"],
        ["retrying", "RegistryUnreachable", "Registry could not be reached"],
        ["retrying", "AuthorWorkspaceMetadataInvalid", "workspace settings could not be read"],
        ["blocked", "waiting_for_removal", "waiting to confirm deletions"],
        ["retrying", "NewInternalFailure", "sync needs attention"],
      ] as const) {
        const value = result("daemonStatus", {
          running: true,
          runtime: null,
          workspaces: [
            {
              workspace_id: "workspace",
              root: "/skills/sample",
              state,
              reason,
              last_sync_at: null,
              unsynced_revisions: 0,
              refresh_error: "AuthorHistoryInvalid",
              installation_error: "HomeBusy",
            },
          ],
        });
        const text = renderContract(value, defaultTerminalEnvironment);
        expect(text).toContain(expected);
        expect(text).toContain("saved workspace history could not be read");
        expect(text).toContain("another SKIT command is saving changes");
        expect(text).not.toContain(reason);
        expect(text).not.toContain("HomeBusy");
      }
    });
  });
});

for (const action of ["install", "uninstall"] as const) {
  describe(`skit daemon ${action}`, () => {
    describe(
      action === "install"
        ? "Installing and removing the background service"
        : "Removing the background service",
      () => {
        it(
          action === "install"
            ? "Installation results distinguish an installed background service from a preview."
            : "Removal results distinguish a removed background service, a preview, and nothing to remove.",
          () => {
            const cases =
              action === "install"
                ? ([
                    ["installed", "Installed background service", null],
                    [
                      "planned",
                      "Planned background service installation (dry run)",
                      "# SKIT daemon home: L3NraXQ=\n[Unit]\n",
                    ],
                  ] as const)
                : ([
                    ["uninstalled", "Removed background service", null],
                    ["absent", "No background service is installed", null],
                    ["planned", "Planned background service removal (dry run)", null],
                  ] as const);
            for (const [status, expected, content] of cases) {
              const value = result("daemonService", {
                action,
                status,
                supervisor: "launchd",
                path: "/service",
                home: "/skit",
                content,
              });
              const rendered = renderContract(value, defaultTerminalEnvironment);
              expect(rendered).toContain(expected);
              expect(rendered).toContain("macOS (launchd)");
              expect(rendered).toContain("/service");
              expect(rendered).toContain("/skit");
              if (content) {
                expect(rendered).toContain("Pass --json to inspect the full service file.");
                expect(rendered).not.toContain("L3NraXQ=");
                expect(rendered).not.toContain("[Unit]");
              }
            }
          },
        );
      },
    );
  });
}
