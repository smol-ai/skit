import { installedDaemonService, manageDaemonService } from "../platform/daemon/service.js";
import { DaemonServiceFailure } from "../platform/daemon/failures.js";
import { Effect } from "effect";
import { Command, Flag } from "effect/cli";
import * as Daemon from "@smolai/skit-core/daemon";
import { SkitConfiguration } from "@smolai/skit-core/platform";
import { defineCommand, withSharedFlags } from "../commands/definition.js";
import { homeFlag, jsonFlag } from "../commands/parameters.js";
import {
  CommandMetadata,
  credentialStoreReadSubprocesses,
  workspaceSubprocesses,
} from "../commands/metadata.js";
import { outputContracts } from "../commands/output-contracts.js";
import { result } from "../commands/result.js";
import { Renderer } from "../terminal/renderer.js";
import { authorLayer, configurationLayer } from "../application.js";
import { registryHttpLayer } from "../registry/registry-http.js";
import { daemonAdapters } from "./adapters.js";

const run = defineCommand(
  "run",
  {
    json: jsonFlag,
    supervised: Flag.Boolean("supervised").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Set automatically when the background service starts the daemon."),
    ),
  },
  ({ supervised }) =>
    Effect.gen(function* () {
      // An installed service owns this home's daemon; only its supervisor starts it.
      if (!supervised) {
        const path = yield* installedDaemonService();
        if (path !== undefined)
          return yield* new DaemonServiceFailure({ reason: { _tag: "ServiceInstalled", path } });
      }
      const { skitHome: home, userHome } = yield* SkitConfiguration;
      const renderer = yield* Renderer;
      return yield* Daemon.run({ home, userHome }, daemonAdapters(home), (event) =>
        renderer.result(result("daemonEvent", event), { jsonLines: true }),
      );
    }),
).pipe(
  Command.withDescription("Keep connected Author Workspaces and the Library synchronized."),
  Command.annotate(CommandMetadata, {
    stability: "experimental",
    interactive: false,
    effects: {
      capabilities: [
        "filesystem.read",
        "filesystem.write",
        "network.read",
        "network.write",
        "process.execute",
      ],
      subprocesses: [...new Set([...credentialStoreReadSubprocesses, ...workspaceSubprocesses])],
    },
    outputSchemas: [outputContracts.daemonEvent],
  }),
  Command.provide(authorLayer),
  Command.provide(registryHttpLayer()),
);
const status = defineCommand("status", { json: jsonFlag }, () =>
  Effect.gen(function* () {
    const { skitHome } = yield* SkitConfiguration;
    const renderer = yield* Renderer;
    yield* renderer.result(result("daemonStatus", yield* Daemon.status(skitHome)));
  }),
).pipe(
  Command.withDescription(
    "Show whether the daemon is running and whether each workspace is synced.",
  ),
  Command.annotate(CommandMetadata, {
    stability: "experimental",
    interactive: false,
    effects: { capabilities: ["filesystem.read", "filesystem.write"] },
    outputSchemas: [outputContracts.daemonStatus],
  }),
);
const serviceCommand = (action: "install" | "uninstall") =>
  defineCommand(
    action,
    {
      json: jsonFlag,
      dryRun: Flag.Boolean("dry-run").pipe(
        Flag.withDefault(false),
        Flag.withDescription(
          "Preview background service changes without writing files or starting or stopping the daemon.",
        ),
      ),
    },
    ({ dryRun }) =>
      Effect.gen(function* () {
        const renderer = yield* Renderer;
        yield* renderer.result(
          result("daemonService", yield* manageDaemonService(action, { dryRun })),
        );
      }),
  ).pipe(
    Command.withDescription(
      action === "install"
        ? "Install and start background sync for your account."
        : "Stop background sync and remove its background service.",
    ),
    Command.annotate(CommandMetadata, {
      stability: "experimental",
      interactive: false,
      effects: {
        capabilities: ["filesystem.read", "filesystem.write", "process.execute"],
        subprocesses:
          action === "install"
            ? [
                "/bin/launchctl print",
                "/bin/launchctl bootout",
                "/bin/launchctl enable",
                "/bin/launchctl bootstrap",
                // oxlint-disable-next-line skit/banned-terms -- daemon-reload is the literal systemctl command.
                "systemctl --user daemon-reload",
                "systemctl --user enable",
                "systemctl --user restart",
              ]
            : [
                "/bin/launchctl print",
                "/bin/launchctl bootout",
                "systemctl --user disable --now",
                // oxlint-disable-next-line skit/banned-terms -- daemon-reload is the literal systemctl command.
                "systemctl --user daemon-reload",
              ],
      },
      outputSchemas: [outputContracts.daemonService],
    }),
  );

export const daemonCliCommand = Command.make("daemon").pipe(
  withSharedFlags({ home: homeFlag }),
  Command.withDescription("Run background sync and check its progress."),
  Command.withSubcommands([run, status, serviceCommand("install"), serviceCommand("uninstall")]),
  Command.provide((input) => configurationLayer(input)),
);
