import { TestClock } from "effect/testing";
import { testPlatformLayer } from "./helpers/platform.js";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Fiber, Deferred } from "effect";
import { expect, test } from "vitest";
import { join } from "node:path";
import {
  resolveSkitConfiguration,
  SkitConfiguration,
  SourceProcess,
  skitLayer,
} from "@smolai/skit-core/platform";
import { launchAgent, systemdUnit } from "../src/platform/daemon/definition.js";
import { installedDaemonService, manageDaemonService } from "../src/platform/daemon/service.js";

const definition = {
  home: '/home/a %u/$USER/"quoted"',
  userHome: "/home/a user",
  configHome: "/home/a user/.config",
  node: "/node/bin/node",
  script: "/app with space/skit.js",
  searchPath: "/node/bin:/usr/bin",
};
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "skit-daemon-service-" });
  const home = join(directory, "skit-home");
  const script = join(directory, "skit.js");
  yield* fs.writeFileString(script, "// Test launcher\n");
  const base = yield* resolveSkitConfiguration(home, directory);
  const config = { ...base, configHome: join(directory, "config") };
  const calls: string[][] = [];
  let loaded = false;
  let failing: string | undefined;
  const runner = SourceProcess.of({
    run: () => Effect.die("Service owner uses captured process output"),
    output: (command, args) =>
      Effect.sync(() => {
        calls.push([command, ...args]);
        const verb = command === "systemctl" ? args[1] : args[0];
        if (verb === failing)
          return { stdout: new Uint8Array(), stderr: "supervisor unavailable", exitCode: 5 };
        if (verb === "print")
          return { stdout: new Uint8Array(), stderr: "", exitCode: loaded ? 0 : 113 };
        if (verb === "bootstrap") loaded = true;
        if (verb === "bootout") loaded = false;
        return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
      }),
  });
  return {
    fs,
    directory,
    config,
    calls,
    runner,
    runtime: {
      platform: "darwin",
      uid: 501,
      node: process.execPath,
      script,
      searchPath: "/usr/bin:/bin",
    },
    fail: (verb: string) => {
      failing = verb;
    },
  };
});

describe("skit daemon install", () => {
  describe("Installing and removing the background service", () => {
    test("The macOS background service handles special characters in paths, saves logs, and restarts the daemon if it stops.", () => {
      const xml = launchAgent({ ...definition, home: '/home/a & b/<skills>"\r\n' });
      expect(xml).toContain("/home/a &amp; b/&lt;skills&gt;&quot;&#13;&#10;");
      expect(xml).toContain("<key>KeepAlive</key><true/>");
      expect(xml).toContain("<key>ThrottleInterval</key><integer>10</integer>");
      expect(xml).toContain("<string>--home</string>");
      expect(xml).toContain("<string>--json</string>");
      expect(xml).toContain("daemon.stdout.log");
    });
    test("The Linux background service handles spaces and special characters in paths and restarts the daemon if it stops.", () => {
      const unit = systemdUnit({ ...definition, script: '/app\\folder/"quoted"\n/run.js' });
      expect(unit).toContain('"/home/a %%u/$$USER/\\"quoted\\""');
      expect(unit).toContain('"/app\\\\folder/\\"quoted\\"\\x0a/run.js"');
      expect(unit).toContain('Environment="PATH=/node/bin:/usr/bin"');
      expect(unit).toContain("WorkingDirectory=/home/a user\n");
      expect(systemdUnit({ ...definition, userHome: "/home/100% ready" })).toContain(
        "WorkingDirectory=/home/100%% ready\n",
      );
      expect(unit).toContain("Restart=always\nRestartSec=10");
      expect(unit).toContain("WantedBy=default.target");
    });

    for (const platform of ["darwin", "linux"] as const) {
      const platformName = platform === "darwin" ? "macOS" : "Linux";
      it.effect(
        `${platformName} installs and restarts the background service, including when it is already installed.`,
        () =>
          Effect.gen(function* () {
            const f = yield* fixture;
            yield* Effect.gen(function* () {
              const runtime = { ...f.runtime, platform };
              const first = yield* manageDaemonService("install", { dryRun: false }, runtime);
              assert.strictEqual(first.status, "installed");
              assert.isTrue(yield* f.fs.exists(first.path));
              assert.isTrue((yield* f.fs.readFileString(first.path)).includes("daemon"));
              if (platform === "linux")
                assert.deepStrictEqual(
                  f.calls.map((call) => call.slice(0, 3)),
                  [
                    ["systemctl", "--user", "daemon-reload"],
                    ["systemctl", "--user", "enable"],
                    ["systemctl", "--user", "restart"],
                  ],
                );
              else
                assert.deepStrictEqual(
                  f.calls.map((call) => call[1]),
                  ["print", "enable", "bootstrap"],
                );
              f.calls.length = 0;
              yield* manageDaemonService("install", { dryRun: false }, runtime);
              if (platform === "darwin")
                assert.deepStrictEqual(
                  f.calls.map((call) => call[1]),
                  ["print", "bootout", "print", "enable", "bootstrap"],
                );
              f.calls.length = 0;
            }).pipe(
              Effect.provideService(SkitConfiguration, f.config),
              Effect.provideService(SourceProcess, f.runner),
            );
          }).pipe(Effect.scoped, Effect.provide(skitLayer)),
      );

      it.effect(
        `${platformName} reports the background service only for the SKIT home that installed it.`,
        () =>
          Effect.gen(function* () {
            const f = yield* fixture;
            const installed = installedDaemonService(platform);
            yield* Effect.gen(function* () {
              assert.isUndefined(yield* installed);
              const service = yield* manageDaemonService(
                "install",
                { dryRun: false },
                { ...f.runtime, platform },
              );
              assert.strictEqual(yield* installed, service.path);
              assert.isTrue((yield* f.fs.readFileString(service.path)).includes("--supervised"));
              assert.isUndefined(
                yield* installed.pipe(
                  Effect.provideService(SkitConfiguration, {
                    ...f.config,
                    skitHome: join(f.directory, "another-home"),
                  }),
                ),
              );
            }).pipe(
              Effect.provideService(SkitConfiguration, f.config),
              Effect.provideService(SourceProcess, f.runner),
            );
          }).pipe(Effect.scoped, Effect.provide(skitLayer)),
      );

      it.effect(
        `${platformName} previews installation without changing files or starting the daemon.`,
        () =>
          Effect.gen(function* () {
            const f = yield* fixture;
            yield* Effect.gen(function* () {
              const result = yield* manageDaemonService(
                "install",
                { dryRun: true },
                { ...f.runtime, platform },
              );
              assert.strictEqual(result.status, "planned");
              assert.isNotNull(result.content);
              assert.isFalse(yield* f.fs.exists(result.path));
              assert.deepStrictEqual(f.calls, []);
            }).pipe(
              Effect.provideService(SkitConfiguration, f.config),
              Effect.provideService(SourceProcess, f.runner),
            );
          }).pipe(Effect.scoped, Effect.provide(skitLayer)),
      );

      it.effect(
        `${platformName} refuses to replace a background service installed for another SKIT home.`,
        () =>
          Effect.gen(function* () {
            const f = yield* fixture;
            yield* Effect.gen(function* () {
              const runtime = { ...f.runtime, platform };
              const installed = yield* manageDaemonService("install", { dryRun: false }, runtime);
              f.calls.length = 0;
              const otherHome = yield* manageDaemonService(
                "install",
                { dryRun: false },
                runtime,
              ).pipe(
                Effect.provideService(SkitConfiguration, {
                  ...f.config,
                  skitHome: join(f.directory, "other-home"),
                }),
                Effect.flip,
              );
              assert.strictEqual(otherHome._tag, "DaemonServiceFailure");
              assert.deepStrictEqual(f.calls, []);
              assert.isTrue(yield* f.fs.exists(installed.path));
            }).pipe(
              Effect.provideService(SkitConfiguration, f.config),
              Effect.provideService(SourceProcess, f.runner),
            );
          }).pipe(Effect.scoped, Effect.provide(skitLayer)),
      );
    }

    it.effect(
      "Installation refuses paths containing line breaks or other control characters.",
      () =>
        Effect.gen(function* () {
          const f = yield* fixture;
          const failed = yield* manageDaemonService(
            "install",
            { dryRun: true },
            { ...f.runtime, script: join(f.directory, "line\nbreak.js") },
          ).pipe(
            Effect.flip,
            Effect.provideService(SkitConfiguration, f.config),
            Effect.provideService(SourceProcess, f.runner),
          );
          assert.strictEqual(failed._tag, "DaemonServiceFailure");
          if (failed._tag === "DaemonServiceFailure")
            assert.strictEqual(failed.reason._tag, "PathUnsupported");
          assert.deepStrictEqual(f.calls, []);
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "Installation on an unsupported operating system stops before changing anything.",
      () =>
        Effect.gen(function* () {
          const failed = yield* manageDaemonService(
            "install",
            { dryRun: true },
            { platform: "win32", uid: 0, node: "", script: "", searchPath: "" },
          ).pipe(Effect.flip);
          assert.strictEqual(failed._tag, "DaemonServiceFailure");
          if (failed._tag === "DaemonServiceFailure")
            assert.strictEqual(failed.reason._tag, "UnsupportedPlatform");
        }).pipe(Effect.provide(testPlatformLayer)),
    );

    it.effect(
      "If the background service cannot start, its settings are kept for retry and the error is shown.",
      () =>
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            const preview = yield* manageDaemonService("install", { dryRun: true }, f.runtime);
            f.fail("bootstrap");
            const failed = yield* manageDaemonService("install", { dryRun: false }, f.runtime).pipe(
              Effect.flip,
            );
            assert.strictEqual(failed._tag, "DaemonServiceFailure");
            if (failed._tag === "DaemonServiceFailure") {
              assert.strictEqual(failed.reason._tag, "CommandFailed");
              if (failed.reason._tag === "CommandFailed")
                assert.strictEqual(failed.reason.stderr, "supervisor unavailable");
            }
            assert.strictEqual(yield* f.fs.readFileString(preview.path), preview.content);
          }).pipe(
            Effect.provideService(SkitConfiguration, f.config),
            Effect.provideService(SourceProcess, f.runner),
          );
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "Reinstalling on macOS waits for the old background service to stop before starting it again.",
      () =>
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            yield* manageDaemonService("install", { dryRun: false }, f.runtime);
            f.calls.length = 0;
            const waiting = yield* Deferred.make<void>();
            let unloading = false;
            let polls = 0;
            const runner = {
              ...f.runner,
              output: (command: string, args: readonly string[]) =>
                Effect.gen(function* () {
                  if (args[0] === "bootout") unloading = true;
                  if (unloading && args[0] === "print" && ++polls < 3) {
                    f.calls.push([command, ...args]);
                    yield* Deferred.succeed(waiting, undefined);
                    return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
                  }
                  return yield* f.runner.output(command, args);
                }),
            };
            const fiber = yield* manageDaemonService("install", { dryRun: false }, f.runtime).pipe(
              Effect.provideService(SourceProcess, runner),
              Effect.forkScoped,
            );
            yield* Deferred.await(waiting);
            assert.isFalse(f.calls.some((call) => call[1] === "bootstrap"));
            yield* TestClock.adjust("200 millis");
            assert.strictEqual((yield* Fiber.join(fiber)).status, "installed");
            assert.deepStrictEqual(
              f.calls.map((call) => call[1]),
              ["print", "bootout", "print", "print", "print", "enable", "bootstrap"],
            );
          }).pipe(
            Effect.provideService(SkitConfiguration, f.config),
            Effect.provideService(SourceProcess, f.runner),
          );
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );

    it.effect(
      "Reinstalling on macOS reports when the old service will not stop and does not start a second service.",
      () =>
        Effect.gen(function* () {
          const f = yield* fixture;
          yield* Effect.gen(function* () {
            yield* manageDaemonService("install", { dryRun: false }, f.runtime);
            f.calls.length = 0;
            const waiting = yield* Deferred.make<void>();
            let unloading = false;
            const runner = {
              ...f.runner,
              output: (command: string, args: readonly string[]) =>
                Effect.gen(function* () {
                  if (args[0] === "bootout") unloading = true;
                  if (unloading && args[0] === "print") {
                    f.calls.push([command, ...args]);
                    yield* Deferred.succeed(waiting, undefined);
                    return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
                  }
                  return yield* f.runner.output(command, args);
                }),
            };
            const fiber = yield* manageDaemonService("install", { dryRun: false }, f.runtime).pipe(
              Effect.provideService(SourceProcess, runner),
              Effect.flip,
              Effect.forkScoped,
            );
            yield* Deferred.await(waiting);
            yield* TestClock.adjust("5 seconds");
            const failed = yield* Fiber.join(fiber);
            assert.strictEqual(failed._tag, "DaemonServiceFailure");
            if (failed._tag === "DaemonServiceFailure")
              assert.strictEqual(failed.reason._tag, "UnloadTimedOut");
            assert.isFalse(f.calls.some((call) => call[1] === "bootstrap"));
          }).pipe(
            Effect.provideService(SkitConfiguration, f.config),
            Effect.provideService(SourceProcess, f.runner),
          );
        }).pipe(Effect.scoped, Effect.provide(skitLayer)),
    );
  });
});

describe("skit daemon uninstall", () => {
  describe("Removing the background service", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const platformName = platform === "darwin" ? "macOS" : "Linux";
      it.effect(
        `${platformName} stops the background service and removes its settings; repeating removal changes nothing.`,
        () =>
          Effect.gen(function* () {
            const f = yield* fixture;
            yield* Effect.gen(function* () {
              const runtime = { ...f.runtime, platform };
              const installed = yield* manageDaemonService("install", { dryRun: false }, runtime);
              f.calls.length = 0;
              assert.strictEqual(
                (yield* manageDaemonService("uninstall", { dryRun: false }, runtime)).status,
                "uninstalled",
              );
              assert.isFalse(yield* f.fs.exists(installed.path));
              assert.isUndefined(yield* installedDaemonService(platform));
              assert.deepStrictEqual(
                platform === "darwin"
                  ? f.calls.map((call) => call[1])
                  : f.calls.map((call) => call.slice(1)),
                platform === "darwin"
                  ? ["print", "bootout", "print"]
                  : [
                      ["--user", "disable", "--now", "skit-daemon.service"],
                      ["--user", "daemon-reload"],
                    ],
              );
              f.calls.length = 0;
              assert.strictEqual(
                (yield* manageDaemonService("uninstall", { dryRun: false }, runtime)).status,
                "absent",
              );
              assert.deepStrictEqual(f.calls, []);
            }).pipe(
              Effect.provideService(SkitConfiguration, f.config),
              Effect.provideService(SourceProcess, f.runner),
            );
          }).pipe(Effect.scoped, Effect.provide(skitLayer)),
      );
      it.effect(
        `${platformName} keeps the service settings if stopping fails, and refuses to remove another SKIT home's service.`,
        () =>
          Effect.gen(function* () {
            const f = yield* fixture;
            yield* Effect.gen(function* () {
              const runtime = { ...f.runtime, platform };
              const installed = yield* manageDaemonService("install", { dryRun: false }, runtime);
              f.fail(platform === "darwin" ? "bootout" : "disable");
              const failure = yield* manageDaemonService(
                "uninstall",
                { dryRun: false },
                runtime,
              ).pipe(Effect.flip);
              assert.strictEqual(failure._tag, "DaemonServiceFailure");
              assert.isTrue(yield* f.fs.exists(installed.path));
              f.calls.length = 0;
              const otherHome = yield* manageDaemonService(
                "uninstall",
                { dryRun: false },
                runtime,
              ).pipe(
                Effect.provideService(SkitConfiguration, {
                  ...f.config,
                  skitHome: join(f.directory, "other-home"),
                }),
                Effect.flip,
              );
              assert.strictEqual(otherHome._tag, "DaemonServiceFailure");
              assert.deepStrictEqual(f.calls, []);
              assert.isTrue(yield* f.fs.exists(installed.path));
            }).pipe(
              Effect.provideService(SkitConfiguration, f.config),
              Effect.provideService(SourceProcess, f.runner),
            );
          }).pipe(Effect.scoped, Effect.provide(skitLayer)),
      );
      it.effect(
        `${platformName} previews removal without stopping the daemon or deleting its settings.`,
        () =>
          Effect.gen(function* () {
            const f = yield* fixture;
            yield* Effect.gen(function* () {
              const runtime = { ...f.runtime, platform };
              const installed = yield* manageDaemonService("install", { dryRun: false }, runtime);
              f.calls.length = 0;
              assert.strictEqual(
                (yield* manageDaemonService("uninstall", { dryRun: true }, runtime)).status,
                "planned",
              );
              assert.isTrue(yield* f.fs.exists(installed.path));
              assert.deepStrictEqual(f.calls, []);
            }).pipe(
              Effect.provideService(SkitConfiguration, f.config),
              Effect.provideService(SourceProcess, f.runner),
            );
          }).pipe(Effect.scoped, Effect.provide(skitLayer)),
      );
    }
  });
});
