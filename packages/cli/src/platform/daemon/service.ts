import { dirname, join, resolve } from "node:path";
import { Effect, FileSystem } from "effect";
import { SkitConfiguration, SourceProcess } from "@smolai/skit-core/platform";
import { DaemonServiceFailure } from "./failures.js";
import {
  launchAgent,
  launchAgentLabel,
  serviceHomeMarker,
  systemdServiceName,
  systemdUnit,
} from "./definition.js";
import type { DaemonServiceResult } from "./output.js";

interface DaemonServiceRuntime {
  readonly platform: string;
  readonly uid: number;
  readonly node: string;
  readonly script: string;
  readonly searchPath: string;
}
const currentRuntime = (): DaemonServiceRuntime => ({
  platform: process.platform,
  uid: process.getuid?.() ?? 0,
  node: process.execPath,
  script: process.argv[1] ? resolve(process.argv[1]) : "",
  searchPath: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
});

const serviceFile = (
  platform: "darwin" | "linux",
  roots: { readonly home: string; readonly userHome: string; readonly configHome: string },
) =>
  platform === "darwin"
    ? {
        supervisor: "launchd" as const,
        path: join(roots.userHome, "Library/LaunchAgents", `${launchAgentLabel}.plist`),
        marker: `<!-- ${serviceHomeMarker(roots.home)} -->`,
      }
    : {
        supervisor: "systemd" as const,
        path: join(roots.configHome, "systemd/user", systemdServiceName),
        marker: `# ${serviceHomeMarker(roots.home)}`,
      };

/** The service definition installed for the selected home, if any. Its supervisor starts the daemon. */
export const installedDaemonService = Effect.fn("CLI.daemonService.installed")(function* (
  platform: string = process.platform,
) {
  if (platform !== "darwin" && platform !== "linux") return undefined;
  const { skitHome: home, userHome, configHome } = yield* SkitConfiguration;
  const fs = yield* FileSystem.FileSystem;
  const { path, marker } = serviceFile(platform, { home, userHome, configHome });
  const existing = yield* fs
    .readFileString(path)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
  return existing?.split("\n").includes(marker) ? path : undefined;
});

/** Owns the service file, selected home, supervisor ordering and command failure handling. */
export const manageDaemonService = Effect.fn("CLI.daemonService")(function* (
  action: "install" | "uninstall",
  options: { readonly dryRun: boolean },
  runtime: DaemonServiceRuntime = currentRuntime(),
) {
  if (runtime.platform !== "darwin" && runtime.platform !== "linux")
    return yield* new DaemonServiceFailure({
      reason: { _tag: "UnsupportedPlatform", platform: runtime.platform },
    });
  const { skitHome: home, userHome, configHome } = yield* SkitConfiguration;
  const fs = yield* FileSystem.FileSystem;
  const processRunner = yield* SourceProcess;
  const { supervisor, path, marker } = serviceFile(runtime.platform, {
    home,
    userHome,
    configHome,
  });
  const existing = yield* fs
    .readFileString(path)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
  if (existing !== undefined && !existing.split("\n").includes(marker))
    return yield* new DaemonServiceFailure({ reason: { _tag: "ServiceFileNotOwned", path } });
  // Neither a plist nor a unit file can carry every control character in a path.
  if (action === "install")
    for (const path of [home, userHome, runtime.node, runtime.script, runtime.searchPath])
      if (/[\x00-\x1f\x7f]/.test(path))
        return yield* new DaemonServiceFailure({ reason: { _tag: "PathUnsupported", path } });
  const content =
    action === "install"
      ? (supervisor === "launchd" ? launchAgent : systemdUnit)({
          home,
          userHome,
          configHome,
          ...runtime,
        })
      : null;
  const result = { action, supervisor, path, home };
  if (action === "uninstall" && existing === undefined)
    return { ...result, status: "absent" as const, content: null } satisfies DaemonServiceResult;
  if (options.dryRun)
    return { ...result, status: "planned" as const, content } satisfies DaemonServiceResult;
  if (action === "install")
    for (const path of [runtime.node, runtime.script]) {
      if (!path || !(yield* fs.exists(path)))
        return yield* new DaemonServiceFailure({ reason: { _tag: "LauncherMissing", path } });
    }
  const command = Effect.fn("CLI.daemonService.command")(function* (
    command: string,
    args: readonly string[],
  ) {
    const result = yield* processRunner.output(command, args);
    if (result.exitCode !== 0)
      return yield* new DaemonServiceFailure({
        reason: {
          _tag: "CommandFailed",
          command,
          args,
          exitCode: result.exitCode,
          stderr: result.stderr,
        },
      });
  });
  const writeService = Effect.scoped(
    Effect.gen(function* () {
      yield* fs.makeDirectory(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = yield* fs.makeTempDirectoryScoped({
        directory: dirname(path),
        prefix: "skit-daemon-",
      });
      const file = join(temporary, "service");
      yield* fs.writeFileString(file, content!, { mode: 0o600, flag: "wx" });
      yield* fs.rename(file, path).pipe(Effect.uninterruptible);
    }),
  );
  if (supervisor === "launchd") {
    const domain = `gui/${runtime.uid}`;
    const target = `${domain}/${launchAgentLabel}`;
    const loaded = yield* processRunner.output("/bin/launchctl", ["print", target]);
    if (loaded.exitCode !== 0 && loaded.exitCode !== 113)
      return yield* new DaemonServiceFailure({
        reason: {
          _tag: "CommandFailed",
          command: "/bin/launchctl",
          args: ["print", target],
          exitCode: loaded.exitCode,
          stderr: loaded.stderr,
        },
      });
    if (action === "install") {
      yield* fs.makeDirectory(join(home, "logs"), { recursive: true, mode: 0o700 });
      yield* writeService;
    }
    if (loaded.exitCode === 0) {
      yield* command("/bin/launchctl", ["bootout", target]);
      yield* Effect.gen(function* () {
        for (;;) {
          const current = yield* processRunner.output("/bin/launchctl", ["print", target]);
          if (current.exitCode === 113) return;
          if (current.exitCode !== 0)
            return yield* new DaemonServiceFailure({
              reason: {
                _tag: "CommandFailed",
                command: "/bin/launchctl",
                args: ["print", target],
                exitCode: current.exitCode,
                stderr: current.stderr,
              },
            });
          yield* Effect.sleep("100 millis");
        }
      }).pipe(
        Effect.timeoutOrElse({
          duration: "5 seconds",
          orElse: () =>
            Effect.fail(new DaemonServiceFailure({ reason: { _tag: "UnloadTimedOut", target } })),
        }),
      );
    }
    if (action === "install") {
      yield* command("/bin/launchctl", ["enable", target]);
      yield* command("/bin/launchctl", ["bootstrap", domain, path]);
    } else yield* fs.remove(path);
  } else if (action === "install") {
    yield* writeService;
    yield* command("systemctl", ["--user", "daemon-reload"]);
    yield* command("systemctl", ["--user", "enable", systemdServiceName]);
    yield* command("systemctl", ["--user", "restart", systemdServiceName]);
  } else {
    yield* command("systemctl", ["--user", "disable", "--now", systemdServiceName]);
    yield* fs.remove(path);
    yield* command("systemctl", ["--user", "daemon-reload"]);
  }
  return {
    ...result,
    status: action === "install" ? ("installed" as const) : ("uninstalled" as const),
    content: null,
  } satisfies DaemonServiceResult;
});
