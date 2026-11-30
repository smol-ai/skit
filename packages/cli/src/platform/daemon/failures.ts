import { Schema } from "effect";
import { describeFailure } from "../../terminal/failure.js";

export class DaemonServiceFailure extends Schema.TaggedError<
  DaemonServiceFailure,
  { readonly brand: unique symbol }
>()("DaemonServiceFailure", {
  reason: Schema.TaggedUnion({
    UnsupportedPlatform: { platform: Schema.String },
    ServiceFileNotOwned: { path: Schema.String },
    ServiceInstalled: { path: Schema.String },
    PathUnsupported: { path: Schema.String },
    UnloadTimedOut: { target: Schema.String },
    LauncherMissing: { path: Schema.String },
    CommandFailed: {
      command: Schema.String,
      args: Schema.Array(Schema.String),
      exitCode: Schema.Int,
      stderr: Schema.String,
    },
  }),
}) {}

export const daemonServiceFailure = (failure: DaemonServiceFailure) => {
  const reason = failure.reason;
  switch (reason._tag) {
    case "UnsupportedPlatform":
      return describeFailure({
        summary: [
          `Daemon installation is supported on macOS and Linux (current platform: ${reason.platform}).`,
        ],
        next: ["Use skit daemon run for foreground synchronization."],
      });
    case "ServiceFileNotOwned":
      return describeFailure({
        summary: [
          "The service file belongs to another SKIT home or was not created by SKIT: ",
          { code: reason.path },
        ],
        next: ["Uninstall it using its original SKIT home before installing another service."],
      });
    case "ServiceInstalled":
      return describeFailure({
        summary: [
          "The daemon is installed as a service for this SKIT home, which starts it for you: ",
          { code: reason.path },
        ],
        next: [
          "Run ",
          { code: "skit daemon status" },
          " to inspect it, or ",
          { code: "skit daemon uninstall" },
          " to run it by hand.",
        ],
      });
    case "PathUnsupported":
      return describeFailure({
        summary: [
          "A service definition cannot hold a path containing control characters: ",
          { code: JSON.stringify(reason.path) },
        ],
        next: ["Use skit daemon run for foreground synchronization."],
      });
    case "UnloadTimedOut":
      return describeFailure({
        summary: ["The service did not finish unloading: ", { code: reason.target }],
        next: ["Wait for the existing daemon to stop, then retry."],
      });
    case "LauncherMissing":
      return describeFailure({
        summary: ["The daemon launcher does not exist: ", { code: reason.path }],
        next: ["Reinstall SKIT, then retry daemon install."],
      });
    case "CommandFailed":
      return describeFailure({
        summary: [
          "The service supervisor command failed: ",
          { code: [reason.command, ...reason.args].join(" ") },
        ],
        next: [
          reason.stderr || `Exit code ${reason.exitCode}.`,
          " Retry the daemon command after correcting the supervisor error.",
        ],
      });
  }
};
