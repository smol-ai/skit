import { createHash } from "node:crypto";
import { readFile, readdir, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { Schema } from "effect";
import { SystemMap, type PersistedStore } from "./data.ts";
import { CompilerEnvironment } from "./effect-graph/src/indexer/compiler-environment.ts";
import { compilerEnvironmentIssue } from "./effect-graph/src/indexer/compiler-filesystem.ts";

export const sourceFingerprint = (sources: readonly { path: string; text: string }[]) =>
  createHash("sha256")
    .update(JSON.stringify([...sources].sort((a, b) => a.path.localeCompare(b.path))))
    .digest("hex");

/** Include the whole Atlas extractor, including its decoders and provider/persistence mapping. */
export const extractorFingerprint = async (directory: string): Promise<string> => {
  const files = (await readdir(directory, { recursive: true }))
    .filter((file) => file.endsWith(".ts"))
    .sort();
  const hash = createHash("sha256");
  for (const file of files)
    hash.update(JSON.stringify([file, await readFile(join(directory, file), "utf8")]));
  return hash.digest("hex");
};
export const systemMapCacheKey = (
  sources: readonly { path: string; text: string }[],
  extractor: string,
  compiler: string,
  persistence: readonly PersistedStore[],
) =>
  createHash("sha256")
    .update(
      JSON.stringify({ source: sourceFingerprint(sources), extractor, compiler, persistence }),
    )
    .digest("hex");

const CachedMap = Schema.Struct({
  key: Schema.String,
  environment: CompilerEnvironment,
  map: SystemMap,
});
export const loadSystemMap = async (path: string, key: string): Promise<SystemMap | undefined> => {
  const contents = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (contents === undefined) return undefined;
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(CachedMap))(contents);
  if (
    decoded._tag === "None" ||
    decoded.value.key !== key ||
    compilerEnvironmentIssue(decoded.value.environment) !== undefined
  )
    return undefined;
  return decoded.value.map;
};
export const saveSystemMap = async (
  path: string,
  key: string,
  environment: CompilerEnvironment,
  map: SystemMap,
) => {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = await mkdtemp(join(directory, ".map-"));
  try {
    const pending = join(temporary, "cache.json");
    await writeFile(
      pending,
      JSON.stringify(Schema.encodeSync(CachedMap)({ key, environment, map })),
    );
    await rename(pending, path);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
};
