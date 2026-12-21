import { Effect, FileSystem } from "effect";
import { join, relative, sep } from "node:path";
import { LinkStat } from "../platform/link-stat.js";

const isNodeModules = (name: string) => name.toLowerCase() === "node_modules";

/** Install reads fail closed. A diagnostic pass keeps inspecting siblings and reports gaps. */
const scan = Effect.fn("InstalledSkills.scanNodeModules")(function* (
  root: string,
  audit?: { roots: ReadonlySet<string>; unreadable: string[] },
) {
  const fs = yield* FileSystem.FileSystem;
  const links = yield* LinkStat;
  const pending = [root];
  const locations: string[] = [];
  for (const directory of pending) {
    const read = yield* Effect.result(fs.readDirectory(directory));
    if (read._tag === "Failure") {
      if (!audit) return yield* read.failure;
      audit.unreadable.push(directory);
      continue;
    }
    for (const name of read.success) {
      const path = join(directory, name);
      if (audit && name === ".git") continue;
      const stat = yield* Effect.result(links.lstat(path));
      if (stat._tag === "Failure") {
        if (!audit) return yield* stat.failure;
        audit.unreadable.push(path);
        continue;
      }
      const { type } = stat.success;
      if (type !== "Directory" && type !== "SymbolicLink") continue;
      if (isNodeModules(name)) {
        locations.push(path);
        if (!audit) return locations;
      } else if (type === "Directory" && !audit?.roots.has(path)) pending.push(path);
    }
  }
  return locations.sort();
});

/** Each physical folder belongs to the nearest skill. Aliases share one finding. */
export const auditNodeModules = Effect.fn("InstalledSkills.auditNodeModules")(function* (
  directories: Iterable<string>,
) {
  const roots = new Set(directories);
  const findings = [];
  for (const root of roots) {
    const unreadable: string[] = [];
    const locations = yield* scan(root, { roots, unreadable });
    if (locations.length || unreadable.length)
      findings.push({ root, locations, unreadable: unreadable.sort() });
  }
  return findings;
});

/** Report the path as installed, independent of package-manager ancestors of the source. */
export const bundledNodeModules = Effect.fn("InstalledSkills.bundledNodeModules")(function* (
  sourcePath: string,
  shared: readonly { from: string; to: string }[] = [],
) {
  const [found] = yield* scan(sourcePath);
  if (found !== undefined) return relative(sourcePath, found);
  const links = yield* LinkStat;
  for (const { from, to } of shared) {
    const { type } = yield* links.lstat(from);
    const parts = to.split(sep);
    if (type === "File") parts.pop();
    const index = parts.findIndex(isNodeModules);
    if (index !== -1) return parts.slice(0, index + 1).join(sep);
    if (type === "Directory") {
      const [nested] = yield* scan(from);
      if (nested !== undefined) return join(to, relative(from, nested));
    }
  }
  return undefined;
});
