import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { expect } from "vitest";
import { auditNodeModules } from "../src/installed-skills/node-modules.js";
import { copySkill, stageInstalledSkill } from "../src/installed-skills/files.js";
import { declaredInvocationIntent } from "../src/installed-skills/policy.js";
import { skitLayer } from "../src/platform/layer.js";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const libraryPath = yield* fs.makeTempDirectoryScoped({ prefix: "skit-dependencies-" });
  const sourcePath = join(libraryPath, "node_modules", "review");
  const root = join(libraryPath, "skills");
  yield* fs.makeDirectory(sourcePath, { recursive: true });
  yield* fs.makeDirectory(root);
  yield* fs.writeFileString(join(sourcePath, "SKILL.md"), "# Review");
  return {
    libraryPath,
    sourcePath,
    root,
    target: "agents" as const,
    invocationIntent: declaredInvocationIntent,
  };
});

describe("skit enable", () => {
  describe("SKIT blocks node_modules anywhere inside a Skill, including shared files.", () => {
    it.effect("refuses a node_modules link before copying any files", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const request = yield* fixture;
        const destination = join(request.root, "review");
        yield* fs.symlink(request.root, join(request.sourcePath, "node_modules"));
        expect(yield* Effect.flip(copySkill({ ...request, destination }))).toMatchObject({
          reason: { _tag: "BundledNodeModules", path: "node_modules" },
        });
        expect(yield* fs.exists(destination)).toBe(false);
      }).pipe(Effect.provide(skitLayer), Effect.scoped),
    );

    it.effect.each(["node_modules", "scripts/tools/node_modules", "tools/NODE_MODULES"])(
      "blocks even an empty %s before installation",
      (path) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const request = yield* fixture;
          yield* fs.makeDirectory(join(request.sourcePath, path), { recursive: true });
          const failure = yield* Effect.flip(Effect.scoped(stageInstalledSkill(request)));
          expect(failure).toMatchObject({
            _tag: "InstalledSkillFailure",
            reason: { _tag: "BundledNodeModules", path },
          });
          expect(yield* fs.readDirectory(request.root)).toEqual([]);
          expect((yield* fs.readDirectory(request.libraryPath)).sort()).toEqual([
            "node_modules",
            "skills",
          ]);
        }).pipe(Effect.provide(skitLayer), Effect.scoped),
    );

    it.effect("checks shared mapping destinations inside the assembled skill", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const request = yield* fixture;
        yield* fs.writeFileString(join(request.libraryPath, "shared.js"), "");
        const shared = [{ from: "shared.js", to: "tools/node_modules/pkg/index.js" }];
        expect(yield* Effect.flip(stageInstalledSkill({ ...request, shared }))).toMatchObject({
          reason: { _tag: "BundledNodeModules", path: "tools/node_modules" },
        });
      }).pipe(Effect.provide(skitLayer), Effect.scoped),
    );

    it.effect("checks the contents of remapped shared directories before copying", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const request = yield* fixture;
        const destination = join(request.root, "review");
        yield* fs.makeDirectory(join(request.libraryPath, "shared", "lib", "node_modules"), {
          recursive: true,
        });
        const shared = [{ from: "shared", to: "tools" }];
        expect(yield* Effect.flip(copySkill({ ...request, destination, shared }))).toMatchObject({
          reason: { _tag: "BundledNodeModules", path: "tools/lib/node_modules" },
        });
        expect(yield* fs.exists(destination)).toBe(false);
      }).pipe(Effect.provide(skitLayer), Effect.scoped),
    );
  });
});

describe("skit enable", () => {
  describe("Shared files must stay inside the Skill.", () => {
    it.effect("rejects escaping shared mappings before inspecting or copying them", () =>
      Effect.gen(function* () {
        const request = yield* fixture;
        const shared = [{ from: "missing", to: "../review/file" }];
        expect(yield* Effect.flip(stageInstalledSkill({ ...request, shared }))).toMatchObject({
          reason: { _tag: "SharedPathOutsideSkill", path: "../review/file" },
        });
      }).pipe(Effect.provide(skitLayer), Effect.scoped),
    );
  });
});

describe("skit enable", () => {
  describe("Package manifests, lockfiles and a parent node_modules directory are allowed.", () => {
    it.effect("allows manifests, lockfiles and similar names beneath a parent node_modules", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const request = yield* fixture;
        yield* fs.makeDirectory(join(request.sourcePath, "node_modules_backup"));
        for (const name of ["package.json", "package-lock.json", "pnpm-lock.yaml"])
          yield* fs.writeFileString(join(request.sourcePath, name), "{}");
        const staged = yield* stageInstalledSkill(request);
        expect(yield* fs.readDirectory(staged.path)).toEqual(
          expect.arrayContaining([
            "package.json",
            "package-lock.json",
            "pnpm-lock.yaml",
            "node_modules_backup",
          ]),
        );
      }).pipe(Effect.provide(skitLayer), Effect.scoped),
    );
  });
});

describe("skit doctor", () => {
  describe("Doctor checks nested Skills once and reports paths it cannot inspect.", () => {
    it.effect(
      "reports inaccessible roots and scans nested skills once without entering Git metadata",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { sourcePath } = yield* fixture;
          const nested = join(sourcePath, "nested");
          const missing = join(sourcePath, "missing");
          const modules = join(nested, "node_modules");
          yield* fs.makeDirectory(modules, { recursive: true });
          yield* fs.makeDirectory(join(sourcePath, ".git", "node_modules"), { recursive: true });
          expect(yield* auditNodeModules([sourcePath, nested, nested, missing])).toEqual([
            { root: nested, locations: [modules], unreadable: [] },
            { root: missing, locations: [], unreadable: [missing] },
          ]);
        }).pipe(Effect.provide(skitLayer), Effect.scoped),
    );
  });
});
