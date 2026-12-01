import { Schema } from "effect";

export const DaemonServiceResult = Schema.Struct({
  action: Schema.Literals(["install", "uninstall"]),
  status: Schema.Literals(["planned", "installed", "uninstalled", "absent"]),
  supervisor: Schema.Literals(["launchd", "systemd"]),
  path: Schema.String,
  home: Schema.String,
  content: Schema.NullOr(Schema.String),
});
export type DaemonServiceResult = typeof DaemonServiceResult.Type;
