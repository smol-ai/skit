import type { DaemonEvent, DaemonStatus } from "@smolai/skit-core/daemon";
import { Block } from "../terminal/blocks.js";

export const presentDaemonStatus = (status: typeof DaemonStatus.Type): readonly Block[] => [
  Block.Status({
    tone: status.running ? "ok" : "info",
    text: [
      status.running
        ? `Daemon running (PID ${status.runtime?.pid ?? "unknown"})`
        : "Daemon stopped",
    ],
  }),
  ...(status.runtime
    ? [
        Block.Note({
          text: [
            `Library: ${status.runtime.state}${status.runtime.reason ? ` (${status.runtime.reason})` : ""}`,
          ],
        }),
      ]
    : []),
  ...(status.runtime?.discovery_error
    ? [Block.Note({ text: [`Workspace discovery: ${status.runtime.discovery_error}`] })]
    : []),
  ...(status.runtime?.conflicts
    ? [Block.Verbatim({ text: JSON.stringify(status.runtime.conflicts, null, 2) })]
    : []),
  ...status.workspaces.map((workspace) =>
    Block.Note({
      text: [
        `${workspace.root}: ${workspace.state}; ${workspace.unsynced_revisions} unsynced revision(s)${workspace.reason ? ` (${workspace.reason})` : ""}`,
      ],
    }),
  ),
  ...status.workspaces.flatMap((workspace) => [
    ...(workspace.refresh_error
      ? [Block.Note({ text: [`${workspace.root}: refresh failed (${workspace.refresh_error})`] })]
      : []),
    ...(workspace.installation_error
      ? [
          Block.Note({
            text: [`${workspace.root}: installation failed (${workspace.installation_error})`],
          }),
        ]
      : []),
  ]),
];
export const presentDaemonEvent = (event: DaemonEvent): readonly Block[] => [
  Block.Note({
    text: [
      event.event === "workspace_removed"
        ? `Stopped watching ${event.workspace_id}`
        : event.event === "workspace"
          ? `${event.status.root}: ${event.status.state}${event.status.reason ? ` (${event.status.reason})` : ""}`
          : `Library: ${event.status.state}${event.status.reason ? ` (${event.status.reason})` : ""}`,
    ],
  }),
];
