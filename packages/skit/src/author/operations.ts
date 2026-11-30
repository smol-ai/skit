import type { AuthoredSkillIssue } from "../library/authored-skill-issues.js";
import { Effect, Exit, Layer, Result, Schedule } from "effect";
import {
  AuthorWorkspace,
  AuthorWorkspaceUnsafe,
  type WorkspaceLease,
} from "./internal/workspace.js";
import { AuthorHistory, authorHistoryStoreError } from "./internal/history.js";
import * as Library from "../library/library.js";
import { syncAuthorWorkspace } from "./sync.js";
import type { AuthorRegistry } from "./transport.js";

export const authorWorkspaceLayer = AuthorWorkspace.layer;
export const authorLayer = (config: { readonly home: string }) =>
  AuthorHistory.layer(config).pipe(Layer.provideMerge(authorWorkspaceLayer));

export const readAuthorWorkspace = Effect.fn("Author.readWorkspace")(function* (input: string) {
  const workspace = yield* AuthorWorkspace;
  return yield* workspace.read(yield* workspace.resolveRoot(input));
});

/** Preserve an observation of the workspace without installing it or changing its connection. */
export const refreshAuthorWorkspace = Effect.fn("Author.refreshWorkspace")(function* (
  input: string,
) {
  const root = yield* (yield* AuthorWorkspace).resolveRoot(input);
  return yield* (yield* AuthorHistory).refresh(root);
});

/** One workspace lease orders saved inputs and installation against manual sync/edits. */
export const updateAuthoredSkills = Effect.fn("Author.updateSkills")(function* (
  input: string,
  heldLease?: WorkspaceLease,
  options: { readonly confirmRemovals?: boolean; readonly expectedImportId?: string } = {},
) {
  const workspaces = yield* AuthorWorkspace;
  const root = yield* workspaces.resolveRoot(input);
  const history = yield* AuthorHistory;
  yield* Effect.addFinalizer((exit) =>
    Exit.isFailure(exit) ? history.inventory.reset(root) : Effect.void,
  );
  if (heldLease !== undefined && heldLease.root !== root)
    return yield* new AuthorWorkspaceUnsafe({
      path: root,
      reason: { _tag: "LeaseRootMismatch", leaseRoot: heldLease.root },
    });
  const lease = heldLease ?? (yield* workspaces.acquire(root));
  yield* lease.revision;
  const identity = yield* workspaces.readIdentity(root);
  if (identity._tag === "None")
    return {
      status: "unregistered" as const,
      installed: 0,
      installed_copies: [],
      issues: [] as AuthoredSkillIssue[],
    };
  const observe = Effect.gen(function* () {
    const saved = yield* history.refresh(root);
    const tree = yield* history.engineStore
      .tree(saved.treeHash)
      .pipe(Effect.mapError(authorHistoryStoreError));
    const removal = yield* history.inventory.refresh(lease, identity.value.workspaceId, tree);
    return { saved, tree, removal };
  });
  let observed = yield* observe;
  if (
    options.confirmRemovals &&
    observed.removal.status === "waiting" &&
    observed.removal.membershipReadable &&
    (observed.removal.heldFiles.length > 0 || observed.removal.heldMembers.length > 0)
  ) {
    // A foreground command must get both observations in one runtime. Only the workspace
    // lease spans this wait; Library has not opened its writer. Changed absences still hold.
    yield* Effect.sleep("10 seconds");
    observed = yield* observe;
  }
  const { saved, tree, removal } = observed;
  const library = yield* Library.Service;
  const { connection } = yield* workspaces.read(root);
  const updated = yield* library.updateAuthoredSkills({
    ...(connection._tag === "Connected" ? { draftHome: connection.remote } : {}),
    workspaceId: identity.value.workspaceId,
    input: root,
    tree,
    revisionId: saved.id,
    savedAt: new Date(saved.revision.author.at).toISOString(),
    removal,
    ...(options.expectedImportId === undefined
      ? {}
      : { expectedImportId: options.expectedImportId }),
  });
  return { ...updated, revision_id: saved.id };
}, Effect.scoped);

/** Keep the lease through both operations, including when the Registry rejects sync. */
const syncAndRefresh = Effect.fn("Author.syncAndRefresh")(function* <S, E, R, A, F, T>(
  synchronize: Effect.Effect<S, E, R>,
  refresh: Effect.Effect<A, F, T>,
) {
  const sync = yield* Effect.result(synchronize);
  const installation = yield* Effect.result(refresh);
  return { sync, installation };
});

/** Local installation and Registry backup are independent outcomes of one workspace operation.
 * Sync may advance removal authority or change local files even before failing. Always install
 * another stable observation before releasing the lease, independently of its network outcome. */
export const updateAuthorWorkspace = Effect.fn("Author.updateWorkspace")(function* <E, R, P>(
  input: string,
  options: {
    readonly home: string;
    readonly expectedImportId?: string;
    readonly confirmRemovals?: boolean;
  },
  registry: Pick<AuthorRegistry<E, R, P>, "origin" | "connect">,
  heldLease?: WorkspaceLease,
) {
  const workspaces = yield* AuthorWorkspace;
  const root = yield* workspaces.resolveRoot(input);
  const lease =
    heldLease ??
    (yield* workspaces.acquire(root).pipe(
      Effect.retry({
        while: (error) => error._tag === "AuthorWorkspaceBusy",
        schedule: Schedule.spaced("100 millis"),
        times: 400,
      }),
    ));
  const installation = yield* updateAuthoredSkills(root, lease, {
    confirmRemovals: options.confirmRemovals ?? true,
    ...(options.expectedImportId === undefined
      ? {}
      : { expectedImportId: options.expectedImportId }),
  }).pipe(Effect.result);
  if (installation._tag === "Failure" && installation.failure._tag === "LibraryChanged")
    return { installation, sync: undefined };
  const workspace = yield* workspaces.read(root);
  if (workspace.connection._tag !== "Connected") return { installation, sync: undefined };
  const { sync, installation: updated } = yield* syncAndRefresh(
    syncAuthorWorkspace(root, { ...options, apply: true }, registry, lease).pipe(
      Effect.timeout("30 seconds"),
    ),
    updateAuthoredSkills(root, lease, { confirmRemovals: options.confirmRemovals ?? true }),
  );
  if (installation._tag === "Success" && updated._tag === "Success") {
    const copies = [
      ...new Map(
        [...installation.success.installed_copies, ...updated.success.installed_copies].map(
          (copy) => [copy.path, copy],
        ),
      ).values(),
    ];
    return {
      installation: Result.succeed({
        ...updated.success,
        installed: copies.length,
        installed_copies: copies,
      }),
      sync,
    };
  }
  if (installation._tag === "Success" && updated._tag === "Failure")
    return { installation, sync, installation_error: updated.failure };
  return { installation: updated, sync };
}, Effect.scoped);

/** Foreground sync also refreshes copies owned by this workspace's Library import. */
export const syncInstalledWorkspace = Effect.fn("Author.syncInstalledWorkspace")(function* <
  E,
  R,
  P,
>(
  input: string,
  options: Parameters<typeof syncAuthorWorkspace>[1],
  registry: Pick<AuthorRegistry<E, R, P>, "origin" | "connect">,
) {
  if (!options.apply) return { result: yield* syncAuthorWorkspace(input, options, registry) };
  const workspaces = yield* AuthorWorkspace;
  const root = yield* workspaces.resolveRoot(input);
  const lease = yield* workspaces.acquire(root);
  const refresh = Effect.gen(function* () {
    const identity = yield* workspaces.readIdentity(root);
    if (identity._tag === "None") return;
    const claims = yield* (yield* Library.Service).workspaceClaims(root);
    if (claims.atRoot.some((entry) => entry.workspaceId === identity.value.workspaceId))
      return (yield* updateAuthoredSkills(root, lease)).issues;
  });
  const { sync, installation } = yield* syncAndRefresh(
    syncAuthorWorkspace(root, options, registry, lease),
    refresh,
  );
  if (sync._tag === "Failure") return yield* Effect.fail(sync.failure);
  return { result: sync.success, installation };
}, Effect.scoped);
