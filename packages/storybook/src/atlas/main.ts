import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { Atlas } from "./data.ts";
import { saveAtlas } from "./output.ts";

const args = process.argv.slice(2);
const only =
  args.length === 2 && args[0] === "--only" && (args[1] === "guarantees" || args[1] === "stories")
    ? args[1]
    : undefined;
const noCache = args.length === 1 && args[0] === "--no-cache";
if (args.length && only === undefined && !noCache)
  throw new Error("Usage: atlas:generate [--only guarantees|stories | --no-cache]");
const output = fileURLToPath(new URL("../../atlas-data/", import.meta.url));
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const existing =
  only === undefined
    ? undefined
    : await readFile(join(output, "atlas.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
if (existing === undefined) {
  if (only === "stories")
    throw new Error("Run pnpm cli:atlas:generate once before refreshing stories.");
  const { generateAtlas } = await import("./generate.ts");
  await generateAtlas({ cache: !noCache });
} else {
  const started = performance.now();
  const atlas = Schema.decodeUnknownSync(Schema.fromJsonString(Atlas))(existing);
  if (only === "stories") {
    const { refreshStories } = await import("./stories.ts");
    await saveAtlas(output, await refreshStories(atlas, output));
  } else {
    const { guaranteeData } = await import("./guarantee-data.ts");
    await saveAtlas(output, { ...atlas, ...(await guaranteeData(root)) });
  }
  console.log(`Updated Atlas ${only} in ${((performance.now() - started) / 1000).toFixed(2)}s.`);
}
