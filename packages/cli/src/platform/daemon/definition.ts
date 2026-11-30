import { join } from "node:path";

export const launchAgentLabel = "com.smolai.skit.daemon";
export const systemdServiceName = "skit-daemon.service";

export interface DaemonServiceOptions {
  readonly home: string;
  readonly userHome: string;
  readonly configHome: string;
  readonly node: string;
  readonly script: string;
  readonly searchPath: string;
}

/** A selected home's marker prevents one fixed user service from replacing another home. */
export const serviceHomeMarker = (home: string) =>
  `SKIT daemon home: ${Buffer.from(home).toString("base64")}`;
/** `--supervised` tells the daemon its supervisor started it; a manual run defers to the service. */
const daemonArguments = (options: DaemonServiceOptions) => [
  options.node,
  options.script,
  "daemon",
  "run",
  "--home",
  options.home,
  "--json",
  "--supervised",
];
const xml = (value: string) =>
  value.replace(
    /[&<>"'\r\n\t]/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
        "\r": "&#13;",
        "\n": "&#10;",
        "\t": "&#9;",
      })[char]!,
  );
// systemd performs specifier and variable expansion after C-style unquoting.
const unitValue = (value: string) =>
  `"${value.replace(/[\\"%\x00-\x1f\x7f]/g, (char) => (char === "%" ? "%%" : char === '"' ? '\\"' : char === "\\" ? "\\\\" : `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`))}"`;
const unitArgument = (value: string) => unitValue(value).replaceAll("$", () => "$$");

export const launchAgent = (
  options: DaemonServiceOptions,
) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${serviceHomeMarker(options.home)} -->
<plist version="1.0"><dict>
  <key>Label</key><string>${launchAgentLabel}</string>
  <key>ProgramArguments</key><array>${daemonArguments(options)
    .map((argument) => `<string>${xml(argument)}</string>`)
    .join("")}</array>
  <key>WorkingDirectory</key><string>${xml(options.userHome)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(options.searchPath)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(join(options.home, "logs/daemon.stdout.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(join(options.home, "logs/daemon.stderr.log"))}</string>
</dict></plist>
`;

export const systemdUnit = (options: DaemonServiceOptions) => `# ${serviceHomeMarker(options.home)}
[Unit]
Description=SKIT background synchronization

[Service]
Type=exec
ExecStart=${daemonArguments(options).map(unitArgument).join(" ")}
WorkingDirectory=${options.userHome.replaceAll("%", "%%")}
Environment=${unitValue(`PATH=${options.searchPath}`)}
Restart=always
RestartSec=10
TimeoutStopSec=30

[Install]
WantedBy=default.target
`;
