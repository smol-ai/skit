import { createHash } from "node:crypto";
import { join, posix } from "node:path";
import { Effect, FileSystem, Result } from "effect";
import { SourceProcess } from "../../../platform/source-process.js";
import { skillsShComputedHash, skillsShHashExcludes } from "../../skills-sh-hash.js";
import { GitInspectionFailed } from "../../update-failures.js";

const gitBytes = Effect.fn("SkillsSh.gitBytes")(function* (
  gitDirectory: string | undefined,
  args: readonly string[],
) {
  const process = yield* SourceProcess;
  const gitArgs = [...(gitDirectory ? [`--git-dir=${gitDirectory}`] : []), ...args];
  const result = yield* process.output("git", gitArgs).pipe(
    Effect.mapError(
      (failure) =>
        new GitInspectionFailed({
          operation: args[0] ?? "git",
          reason: { _tag: "ProcessFailed", failure },
        }),
    ),
  );
  if (result.exitCode !== 0)
    return yield* new GitInspectionFailed({
      operation: args[0] ?? "git",
      reason: { _tag: "ExitCode", exitCode: result.exitCode, stderr: result.stderr },
    });
  return result.stdout;
});

const gitText = Effect.fn("SkillsSh.gitText")(function* (
  gitDirectory: string | undefined,
  args: readonly string[],
) {
  return new TextDecoder().decode(yield* gitBytes(gitDirectory, args));
});

const gitTree = Effect.fn("SkillsSh.gitTree")(function* (
  gitDirectory: string,
  commit: string,
  folder: string,
) {
  let tree = (yield* gitText(gitDirectory, ["rev-parse", `${commit}^{tree}`])).trim();
  // Only a successful listing can prove absence. A failed process is not a missing folder.
  for (const name of folder.split("/").filter((part) => part !== "." && part !== "")) {
    const records = (yield* gitText(gitDirectory, ["ls-tree", "-z", "--full-tree", tree])).split(
      "\0",
    );
    const entry = records.find((record) => record.slice(record.indexOf("\t") + 1) === name);
    if (!entry) return undefined;
    const [, type, object] = entry.slice(0, entry.indexOf("\t")).split(" ");
    if (type !== "tree" || !object) return undefined;
    tree = object;
  }
  return tree;
});

const skillsShHashForTree = Effect.fn("SkillsSh.hashGitTree")(function* (
  gitDirectory: string,
  tree: string,
  version: number,
) {
  const records = (yield* gitText(gitDirectory, ["ls-tree", "-r", "-z", tree]))
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const tab = record.indexOf("\t");
      const fields = record.slice(0, tab).split(" ");
      return {
        mode: fields[0],
        type: fields[1],
        object: fields[2] ?? "",
        path: record.slice(tab + 1),
      };
    });
  const entries = new Map<string, { bytes: Uint8Array; link: boolean }>();
  const directories = new Map<string, Set<string>>([["", new Set()]]);
  for (const record of records) {
    if (record.type !== "blob") continue;
    entries.set(record.path, {
      bytes: yield* gitBytes(gitDirectory, ["cat-file", "blob", record.object]),
      link: record.mode === "120000",
    });
    const parts = record.path.split("/");
    for (let index = 0; index < parts.length; index++) {
      const parent = parts.slice(0, index).join("/");
      const children = directories.get(parent) ?? new Set<string>();
      children.add(parts[index]!);
      directories.set(parent, children);
    }
  }
  // Resolve links against the skill tree, never the containing repository or host filesystem.
  const resolve = (path: string, hops = 0): string | undefined => {
    if (posix.isAbsolute(path) || hops >= 40) return undefined;
    const parts = path.split("/").filter(Boolean);
    const resolved: string[] = [];
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]!;
      if (part === ".") continue;
      if (part === "..") {
        if (!resolved.length) return undefined;
        resolved.pop();
        continue;
      }
      const prefix = [...resolved, part].join("/");
      const entry = entries.get(prefix);
      if (entry?.link) {
        const target = new TextDecoder().decode(entry.bytes);
        if (!target || target.includes("\0") || posix.isAbsolute(target)) return undefined;
        // Do not normalize away `..` before resolving intervening links.
        return resolve([...resolved, target, ...parts.slice(index + 1)].join("/"), hops + 1);
      }
      if (!directories.has(prefix) && (!entry || index < parts.length - 1)) return undefined;
      resolved.push(part);
    }
    return resolved.join("/");
  };
  const files: Array<{ path: string; bytes: Uint8Array }> = [];
  const walk = (directory: string, prefix: string, ancestors: ReadonlySet<string>): void => {
    if (ancestors.has(directory)) return;
    const branch = new Set(ancestors).add(directory);
    for (const name of directories.get(directory) ?? []) {
      const path = directory ? `${directory}/${name}` : name;
      const entry = entries.get(path);
      if (entry?.link && version !== 2) continue;
      const target = entry?.link ? resolve(path) : path;
      if (target === undefined) continue;
      const isDirectory = directories.has(target);
      if (skillsShHashExcludes(name, isDirectory, version)) continue;
      const relativePath = prefix + name;
      if (isDirectory) walk(target, `${relativePath}/`, branch);
      else {
        const file = entries.get(target);
        if (file) files.push({ path: relativePath, bytes: file.bytes });
      }
    }
  };
  walk("", "", new Set());
  return skillsShComputedHash(files, version);
});

const hashAt = Effect.fn("SkillsSh.hashAt")(function* (
  gitDirectory: string,
  commit: string,
  folder: string,
  kind: "computedHash" | "skillFolderHash",
  version: number,
) {
  const tree = yield* gitTree(gitDirectory, commit, folder);
  if (!tree) return undefined;
  return {
    tree,
    hash:
      kind === "skillFolderHash" ? tree : yield* skillsShHashForTree(gitDirectory, tree, version),
  };
});

const ensureMirror = Effect.fn("SkillsSh.ensureMirror")(function* (
  cacheRoot: string,
  source: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(cacheRoot, { recursive: true });
  const key = createHash("sha256").update(source).digest("hex");
  const directory = join(cacheRoot, `${key}.git`);
  if (yield* fs.exists(directory))
    yield* gitBytes(directory, ["fetch", "--all", "--prune", "--quiet"]);
  else yield* gitBytes(undefined, ["clone", "--mirror", "--quiet", source, directory]);
  return directory;
});

/** Verify a saved commit first, then search the selected ref's path history. */
const findBaseline = Effect.fn("SkillsSh.findGitBaseline")(function* (
  directory: string,
  tip: string,
  folder: string,
  kind: "computedHash" | "skillFolderHash",
  claimed: string,
  tipState: { tree: string; hash: string } | undefined,
  version: number,
  pinnedCommit?: string,
) {
  if (tipState?.hash === claimed) return { commit: tip, tree: tipState.tree };
  if (pinnedCommit) {
    const resolved = yield* Effect.result(
      gitText(directory, ["rev-parse", "--verify", "--end-of-options", `${pinnedCommit}^{commit}`]),
    );
    if (Result.isSuccess(resolved)) {
      const commit = resolved.success.trim();
      const candidate = yield* hashAt(directory, commit, folder, kind, version);
      if (candidate?.hash === claimed) return { commit, tree: candidate.tree };
    }
  }
  const commits = (yield* gitText(directory, ["log", "--format=%H", tip, "--", folder]))
    .trim()
    .split("\n")
    .filter(Boolean);
  for (const commit of commits) {
    const candidate = yield* hashAt(directory, commit, folder, kind, version);
    if (candidate?.hash === claimed) return { commit, tree: candidate.tree };
  }
  return undefined;
});

/** A ref-pinned inspection. Callers see evidence, never mirror paths or Git commands. */
export const inspectSkillsShGitEvidence = Effect.fn("SkillsSh.inspectGitEvidence")(function* (
  home: string,
  source: string,
  ref: string,
) {
  const mirror = yield* Effect.result(
    ensureMirror(join(home, "cache", "skills-sh-sources"), source),
  );
  if (Result.isFailure(mirror))
    return {
      _tag: "Unavailable" as const,
      reason: { _tag: "MirrorUnavailable" as const, failure: mirror.failure },
    };
  const tip = yield* Effect.result(gitText(mirror.success, ["rev-parse", `${ref}^{commit}`]));
  if (Result.isFailure(tip))
    return {
      _tag: "Unavailable" as const,
      reason: { _tag: "RefUnavailable" as const, ref, failure: tip.failure },
    };
  const commit = tip.success.trim();
  return {
    _tag: "Ready" as const,
    commit,
    member: Effect.fn("SkillsSh.inspectGitMember")(function* (
      folder: string,
      kind: "computedHash" | "skillFolderHash",
      claimed: string,
      version = 1,
      pinnedCommit?: string,
    ) {
      const tip = yield* hashAt(mirror.success, commit, folder, kind, version);
      return {
        tip,
        // Defer history traversal until status policy needs a matching baseline.
        baseline: findBaseline(
          mirror.success,
          commit,
          folder,
          kind,
          claimed,
          tip,
          version,
          pinnedCommit,
        ),
      };
    }),
  };
});

export type { GitInspectionFailed };
