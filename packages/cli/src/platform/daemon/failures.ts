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
        next: ["Use skit daemon run to sync while this terminal is open."],
      });
    case "ServiceFileNotOwned":
      return describeFailure({
        summary: [
          "The background service settings belong to another SKIT home or were not created by SKIT: ",
          { code: reason.path },
        ],
        next: [
          "Remove the background service using its original SKIT home before installing it here.",
        ],
      });
    case "ServiceInstalled":
      return describeFailure({
        summary: [
          "A background service already starts the daemon for this SKIT home: ",
          { code: reason.path },
        ],
        next: [
          "Run ",
          { code: "skit daemon status" },
          " to check it, or ",
          { code: "skit daemon uninstall" },
          " to run it by hand.",
        ],
      });
    case "PathUnsupported":
      return describeFailure({
        summary: [
          "A background service cannot use a path containing line breaks or other control characters: ",
          { code: JSON.stringify(reason.path) },
        ],
        next: ["Use skit daemon run to sync while this terminal is open."],
      });
    case "UnloadTimedOut":
      return describeFailure({
        summary: ["The background service did not finish stopping: ", { code: reason.target }],
        next: ["Wait for the existing daemon to stop, then retry."],
      });
    case "LauncherMissing":
      return describeFailure({
        summary: [
          "The program needed to start the daemon could not be found: ",
          { code: reason.path },
        ],
        next: ["Reinstall SKIT, then retry daemon install."],
      });
    case "CommandFailed":
      return describeFailure({
        summary: [
          "The system could not change the background service: ",
          { code: [reason.command, ...reason.args].join(" ") },
        ],
        next: [
          reason.stderr || `Exit code ${reason.exitCode}.`,
          " Correct the error, then retry the daemon command.",
        ],
      });
  }
};
