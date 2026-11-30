import type { DaemonEvent, DaemonStatus } from "@smolai/skit-core/daemon";
import type { DaemonServiceResult } from "../platform/daemon/output.js";
import { Block } from "../terminal/blocks.js";

const phrases: Readonly<Record<string, string>> = {
  starting: "starting",
  idle: "synced",
  retrying: "retrying",
  busy: "waiting for another SKIT command",
  blocked: "needs attention",
  scope_missing: "missing authoring permission",
  auth_required: "sign-in required",
  waiting_for_removal: "waiting to confirm deletions",
  conflicted: "conflict — run skit sync",
  stopped: "stopped",
  local_bytes_changed: "local files changed during sync",
  resolution_invalid: "conflict choices need to be reviewed",
  enablement_incomplete: "some Skills could not be installed",
  InvalidLibraryState: "saved Library settings could not be read",
  LibrarySqlError: "saved Library could not be read or updated",
  LibraryChanged: "Library changed during sync",
  MachineSettingsFailure: "device settings could not be read",
  AuthorSyncStateInvalid: "saved workspace sync details could not be read",
  AuthorWorkspaceConflict: "workspace files changed during sync",
  AuthorSyncStateConflict: "workspace sync changed during this attempt",
  AuthorBackupStateConflict: "saved workspace history changed during this attempt",
  LocalFilesChangedDuringSync: "workspace files changed during sync",
  RemoteSkitUnavailable: "SKIT could not be found on the Registry",
  SkitContractError: "Registry returned an unexpected reply",
  RegistryUnreachable: "Registry could not be reached",
  CredentialLacksScope: "missing authoring permission",
  AuthenticationRequired: "sign-in required",
  AuthorWorkspaceMetadataInvalid: "workspace settings could not be read",
  AuthorRemoteMetadataInvalid: "workspace connection settings could not be read",
  AuthorWorkspaceRootInvalid: "workspace folder could not be found",
  AuthorWorkspaceUnsafe: "workspace folder or connection changed",
  NoRemoteHome: "workspace is not connected to a Registry",
  AuthorHistoryInvalid: "saved workspace history could not be read",
  AuthorWorkspaceBusy: "workspace is being used by another SKIT command",
  AuthorHistoryBusy: "workspace history is being used by another SKIT command",
  HomeBusy: "another SKIT command is saving changes",
  PlatformError: "files could not be read or written",
  TimeoutError: "request timed out",
  AuthorRequestTimedOut: "Registry request timed out",
  RegistryRequestTimedOut: "Registry request timed out",
  AuthorRequestFailed: "Registry request failed",
  LibraryApiRejected: "Registry refused the Library sync",
  LibraryApiInvalidResponse: "Registry returned an unexpected reply",
  LibraryChangedOnServer: "Library changed on the Registry",
  PrincipalNotAuthorized: "account does not have permission to sync",
};
const phrase = (value: string) => phrases[value] ?? "sync needs attention";
const progress = ({
  state,
  reason,
}: {
  readonly state: string;
  readonly reason: string | null;
}) => {
  if (state === "blocked" && reason !== null) return phrase(reason);
  const label = phrase(state);
  const detail = reason === null ? undefined : phrase(reason);
  return detail === undefined || detail === label ? label : `${label} (${detail})`;
};

export const presentDaemonStatus = (status: typeof DaemonStatus.Type): readonly Block[] => [
  Block.Status({
    tone: status.running ? "ok" : "info",
    text: [
      status.running
        ? `Daemon running (PID ${status.runtime?.pid ?? "unknown"})`
        : "Daemon stopped",
    ],
  }),
  ...(status.runtime ? [Block.Note({ text: [`Library: ${progress(status.runtime)}`] })] : []),
  ...(status.runtime?.discovery_error
    ? [Block.Note({ text: [`Finding workspaces: ${phrase(status.runtime.discovery_error)}`] })]
    : []),
  ...(status.runtime?.conflicts?.length
    ? [
        Block.Note({
          text: [
            `${status.runtime.conflicts.length} Library sync ${status.runtime.conflicts.length === 1 ? "issue" : "issues"}. Run skit sync to resolve.`,
          ],
        }),
      ]
    : []),
  ...status.workspaces.map((workspace) =>
    Block.Note({
      text: [
        `${workspace.root}: ${workspace.state === "idle" && workspace.unsynced_revisions > 0 ? "waiting to sync" : progress(workspace)}${workspace.unsynced_revisions > 0 ? `; ${workspace.unsynced_revisions} unsynced ${workspace.unsynced_revisions === 1 ? "revision" : "revisions"}` : ""}`,
      ],
    }),
  ),
  ...status.workspaces.flatMap((workspace) => [
    ...(workspace.refresh_error
      ? [
          Block.Note({
            text: [
              `${workspace.root}: could not save workspace changes (${phrase(workspace.refresh_error)})`,
            ],
          }),
        ]
      : []),
    ...(workspace.installation_error
      ? [
          Block.Note({
            text: [
              `${workspace.root}: could not update installed Skills (${phrase(workspace.installation_error)})`,
            ],
          }),
        ]
      : []),
  ]),
];
export const presentDaemonEvent = (event: DaemonEvent): readonly Block[] => [
  Block.Note({
    text: [
      event.event === "workspace_removed"
        ? `Stopped watching workspace ${event.workspace_id}`
        : event.event === "workspace"
          ? `${event.status.root}: ${progress(event.status)}`
          : `Library: ${progress(event.status)}`,
    ],
  }),
];

export const presentDaemonService = (data: DaemonServiceResult): readonly Block[] => [
  Block.Status({
    tone: data.status === "installed" || data.status === "uninstalled" ? "ok" : "info",
    text: [
      data.status === "installed"
        ? "Installed background service"
        : data.status === "uninstalled"
          ? "Removed background service"
          : data.status === "absent"
            ? "No background service is installed"
            : `Planned background service ${data.action === "install" ? "installation" : "removal"} (dry run)`,
    ],
  }),
  Block.Fields({
    rows: [
      {
        label: "Service",
        value: [data.supervisor === "launchd" ? "macOS (launchd)" : "Linux (systemd)"],
      },
      { label: "File", value: [{ path: data.path }] },
      { label: "SKIT home", value: [{ path: data.home }] },
    ],
  }),
  ...(data.status === "planned"
    ? [
        Block.Note({
          text: [
            data.content
              ? "No files were written and no service was changed. Pass --json to inspect the full service file."
              : "No files were removed and no service was changed.",
          ],
        }),
      ]
    : []),
];
