import { join, posix, relative, sep } from "node:path";
import { Effect, FileSystem, Result } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { skillsShComputedHash, skillsShHashExcludes } from "../../skills-sh-hash.js";
import { LinkStat } from "../../../platform/link-stat.js";

/** Mirror skills.sh's computedHash byte stream for one Skill folder. */
export const inspectSkillsShCompatibleHash = Effect.fn("SkillsSh.inspectCompatibleHash")(function* (
  base: string,
  directory: string,
  version = 1,
) {
  const fs = yield* FileSystem.FileSystem;
  const links = yield* LinkStat;
  const files: Array<{ path: string; bytes: Uint8Array }> = [];
  const failures: PlatformError[] = [];
  const rootPath =
    version === 2 ? yield* Effect.result(fs.realPath(directory)) : Result.succeed(directory);
  if (Result.isFailure(rootPath)) return Result.fail([rootPath.failure]);
  const root = rootPath.success;
  const walk = (
    current: string,
    ancestors: ReadonlySet<string>,
  ): Effect.Effect<void, never, never> =>
    Effect.gen(function* () {
      const real =
        version === 2 ? yield* Effect.result(fs.realPath(current)) : Result.succeed(current);
      if (Result.isFailure(real)) {
        failures.push(real.failure);
        return;
      }
      if (ancestors.has(real.success)) return;
      const branch = new Set(ancestors).add(real.success);
      const names = yield* Effect.result(fs.readDirectory(current));
      if (Result.isFailure(names)) {
        failures.push(names.failure);
        return;
      }
      for (const name of names.success) {
        if (skillsShHashExcludes(name, false, version)) continue;
        const path = join(current, name);
        const info = yield* Effect.result(links.lstat(path));
        if (Result.isFailure(info)) {
          failures.push(info.failure);
          continue;
        }
        let type = info.success.type;
        if (skillsShHashExcludes(name, type === "Directory", version)) continue;
        if (type === "SymbolicLink" && version === 2) {
          const target = yield* Effect.result(fs.realPath(path));
          if (
            Result.isFailure(target) ||
            (target.success !== root && !target.success.startsWith(root + sep))
          )
            continue;
          const targetInfo = yield* Effect.result(fs.stat(target.success));
          if (Result.isFailure(targetInfo)) {
            failures.push(targetInfo.failure);
            continue;
          }
          type = targetInfo.success.type;
          if (skillsShHashExcludes(name, type === "Directory", version)) continue;
        }
        if (type === "Directory") yield* walk(path, branch);
        else if (type === "File") {
          const bytes = yield* Effect.result(fs.readFile(path));
          if (Result.isFailure(bytes)) failures.push(bytes.failure);
          else
            files.push({
              path: relative(version === 2 ? directory : base, path)
                .split(sep)
                .join(posix.sep),
              bytes: bytes.success,
            });
        }
      }
    });
  yield* walk(directory, new Set());
  if (failures.length) return Result.fail(failures);
  return Result.succeed(skillsShComputedHash(files, version));
});

/** Setup treats unreadable bytes as unverifiable, without claiming a mismatch. */
export const computeSkillsShCompatibleHash = Effect.fn("SkillsSh.computeCompatibleHash")(function* (
  base: string,
  directory: string,
  version = 1,
) {
  const inspected = yield* inspectSkillsShCompatibleHash(base, directory, version);
  return Result.isSuccess(inspected) ? inspected.success : undefined;
});
