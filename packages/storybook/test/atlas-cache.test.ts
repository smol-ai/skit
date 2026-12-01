import { mkdtemp, rm, writeFile, symlink, unlink, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toRootedPath, toRootedDirectoryPath } from "tsrs/path";
import { expect, it } from "vitest";
import type { SystemMap } from "../src/atlas/data.ts";
import { compilerFileSystem } from "../src/atlas/effect-graph/src/indexer/compiler-filesystem.ts";
import {
  extractorFingerprint,
  loadSystemMap,
  saveSystemMap,
  systemMapCacheKey,
} from "../src/atlas/system-map-cache.ts";

const map: SystemMap = {
  sourceFingerprint: "source",
  services: [],
  commands: [],
  stops: [],
  elapsedMs: 12,
  compiler: { typescript: "7", tsrs: "test", typescriptCommit: "commit", fingerprint: "compiler" },
};

it("invalidates when sources, extractor, compiler, or persistence change, preserving source-order independence", () => {
  const sources = [
    { path: "a.ts", text: "a" },
    { path: "b.ts", text: "b" },
  ];
  const key = systemMapCacheKey(sources, "extractor", "compiler", []);
  expect(systemMapCacheKey([...sources].reverse(), "extractor", "compiler", [])).toBe(key);
  expect(
    systemMapCacheKey([{ path: "a.ts", text: "changed" }], "extractor", "compiler", []),
  ).not.toBe(key);
  expect(
    systemMapCacheKey(
      sources.map((source) => ({ ...source, text: source.text + "edited" })),
      "extractor",
      "compiler",
      [],
    ),
  ).not.toBe(key);
  expect(
    systemMapCacheKey(
      sources.map((source) => ({ ...source, path: "renamed/" + source.path })),
      "extractor",
      "compiler",
      [],
    ),
  ).not.toBe(key);
  expect(systemMapCacheKey(sources, "changed", "compiler", [])).not.toBe(key);
  expect(systemMapCacheKey(sources, "extractor", "changed", [])).not.toBe(key);
  expect(
    systemMapCacheKey(sources, "extractor", "compiler", [
      {
        id: "store",
        name: "store",
        owner: "Owner",
        scope: "Device",
        format: "json",
        paths: [],
        owners: [],
        description: "",
        definitions: [],
      },
    ]),
  ).not.toBe(key);
});

it("loads a valid cache, tolerates a missing or corrupt cache, and rejects a changed key", async () => {
  const root = await mkdtemp(join(tmpdir(), "atlas-cache-"));
  const path = join(root, "cache.json");
  try {
    expect(await loadSystemMap(path, "key")).toBeUndefined();
    await writeFile(path, "incomplete");
    expect(await loadSystemMap(path, "key")).toBeUndefined();
    await saveSystemMap(path, "key", { format: "compiler-environment-v1", observations: [] }, map);
    expect(await loadSystemMap(path, "key")).toEqual(map);
    expect(await loadSystemMap(path, "other")).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["readFile", "fileExists", "entries", "realpath"] as const)(
  "invalidates changed compiler %s inputs, including resolution probes",
  async (operation) => {
    const root = await mkdtemp(join(tmpdir(), "atlas-inputs-"));
    try {
      const input = join(root, "input");
      const path = join(root, "cache.json");
      await mkdir(join(root, "a"));
      await mkdir(join(root, "b"));
      if (operation === "readFile") await writeFile(input, "original config");
      if (operation === "entries") await mkdir(input);
      if (operation === "realpath") await symlink(join(root, "a"), input);
      const fs = compilerFileSystem(root, [], false);
      if (operation === "readFile") fs.readFile(input);
      if (operation === "fileExists") fs.exists(input);
      if (operation === "entries" && typeof fs.callbacks.getAccessibleEntries === "function")
        fs.callbacks.getAccessibleEntries(toRootedDirectoryPath(input, undefined));
      if (operation === "realpath" && typeof fs.callbacks.realpath === "function")
        fs.callbacks.realpath(toRootedPath(input, undefined));
      await saveSystemMap(path, "key", fs.environment(), map);
      expect(await loadSystemMap(path, "key")).toEqual(map);
      if (operation === "readFile") await writeFile(input, "changed config");
      if (operation === "fileExists") await writeFile(input, "new resolution candidate");
      if (operation === "entries") await writeFile(join(input, "new.ts"), "export {};");
      if (operation === "realpath") {
        await unlink(input);
        await symlink(join(root, "b"), input);
      }
      expect(await loadSystemMap(path, "key")).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("fingerprints edits, additions, and removals in the extractor", async () => {
  const root = await mkdtemp(join(tmpdir(), "atlas-extractor-"));
  try {
    await writeFile(join(root, "a.ts"), "original");
    const original = await extractorFingerprint(root);
    await writeFile(join(root, "a.ts"), "edited");
    expect(await extractorFingerprint(root)).not.toBe(original);
    await writeFile(join(root, "a.ts"), "original");
    await writeFile(join(root, "b.ts"), "added");
    expect(await extractorFingerprint(root)).not.toBe(original);
    await unlink(join(root, "b.ts"));
    expect(await extractorFingerprint(root)).toBe(original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
