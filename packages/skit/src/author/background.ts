/** Read-only workspace binding for background consumers. Author owns identity, observation and ACK interpretation. */
import { type Duration, Effect, FileSystem, Option, Stream } from "effect";
import { isAbsolute, relative } from "node:path";
import { AuthorWorkspace, AuthorWorkspaceUnsafe } from "./internal/workspace.js";
import { AuthorHistory } from "./internal/history.js";
import { NoRemoteHome } from "./failures.js";
import { skitLocator } from "./destination.js";
import { nativeIdentityOf, sameNativeIdentity } from "../artifact/tree.js";
import * as History from "../history/history.js";

/**
 * Discovery only admits canonical, connected roots with the recorded workspace identity. A root
 * that still exists but cannot be read is reported separately, so its consumer can show why.
 */
export const connectedAuthorWorkspaces = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const history = yield* AuthorHistory;
  const workspaces = yield* AuthorWorkspace;
  const connected = [];
  const unreadable = [];
  for (const entry of yield* history.workspaces) {
    const resolved = yield* Effect.gen(function* () {
      const root = yield* workspaces.resolveRoot(entry.root);
      if (root !== entry.root) return undefined;
      const workspace = yield* workspaces.read(root);
      if (
        workspace.connection._tag !== "Connected" ||
        !Option.exists(
          workspace.identity,
          (identity) => identity.workspaceId === entry.workspace_id,
        )
      )
        return undefined;
      const native = nativeIdentityOf(yield* fs.stat(root));
      if (Option.isNone(native)) return undefined;
      const remote = workspace.connection.remote;
      return {
        ...entry,
        origin: remote.origin,
        locator: skitLocator(remote),
        key: JSON.stringify({
          root,
          dev: String(native.value.dev),
          ino: String(native.value.ino),
          remote,
        }),
      };
    }).pipe(Effect.result);
    if (resolved._tag === "Failure") {
      if (resolved.failure._tag !== "AuthorWorkspaceRootInvalid")
        unreadable.push({ ...entry, failure: resolved.failure });
    } else if (resolved.success !== undefined) connected.push(resolved.success);
  }
  return { workspaces: connected, unreadable, locators: yield* history.syncLocators };
});

/** Captures one root identity and remote. Every observation and network pass rechecks this binding. */
export const prepareAuthorWatcher = Effect.fn("Author.prepareWatcher")(function* (
  input: {
    readonly root: string;
    readonly workspace_id: string;
  },
  options: { readonly debounce?: Duration.Input; readonly trackUnsynced?: boolean } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const workspaces = yield* AuthorWorkspace;
  const history = yield* AuthorHistory;
  const root = yield* workspaces.resolveRoot(input.root);
  const initial = yield* workspaces.read(root);
  if (initial.connection._tag !== "Connected" || Option.isNone(initial.identity))
    return yield* new NoRemoteHome();
  const remote = initial.connection.remote;
  const workspaceId = initial.identity.value.workspaceId;
  const original = nativeIdentityOf(yield* fs.stat(root));
  const unsafe = () =>
    new AuthorWorkspaceUnsafe({ path: root, reason: { _tag: "WatchedRootReplaced" } });
  if (Option.isNone(original) || workspaceId !== input.workspace_id) return yield* unsafe();
  const check = Effect.gen(function* () {
    if ((yield* fs.realPath(root)) !== root) return yield* unsafe();
    const native = nativeIdentityOf(yield* fs.stat(root));
    const workspace = yield* workspaces.read(root);
    if (
      !Option.exists(native, (value) => sameNativeIdentity(original.value, value)) ||
      !Option.exists(workspace.identity, (value) => value.workspaceId === workspaceId)
    )
      return yield* unsafe();
    if (workspace.connection._tag !== "Connected") return yield* new NoRemoteHome();
    if (skitLocator(workspace.connection.remote) !== skitLocator(remote)) return yield* unsafe();
  });
  const refresh = Effect.gen(function* () {
    yield* check;
    const saved = yield* history.refresh(root);
    if (options.trackUnsynced === false) return { ...saved, unsynced_revisions: 0 };
    const backup = yield* history.backupState.read({ workspaceId, locator: skitLocator(remote) });
    const unsynced_revisions =
      saved.id === backup
        ? 0
        : yield* History.ancestors(history.engineStore, saved.id).pipe(
            Stream.takeWhile(({ id }) => id !== backup),
            Stream.runCount,
          );
    return { ...saved, unsynced_revisions };
  });
  const events = fs.watch(root, { recursive: true }).pipe(
    Stream.filter((event) => {
      const path = (isAbsolute(event.path) ? relative(root, event.path) : event.path).replaceAll(
        "\\",
        "/",
      );
      return (
        path !== ".skit" &&
        !path.startsWith(".skit/") &&
        path !== ".git" &&
        !path.startsWith(".git/") &&
        path !== "skit.remote.json"
      );
    }),
    Stream.debounce(options.debounce ?? "150 millis"),
  );
  return { root, check, refresh, events };
});
