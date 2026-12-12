import { createHash } from "node:crypto";
import { join } from "node:path";
import { it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { expect } from "vitest";
import { skitLayer } from "../src/platform/layer.js";
import { SourceProcess } from "../src/platform/source-process.js";
import { skillsShComputedHash } from "../src/library/skills-sh-hash.js";
import { computeSkillsShCompatibleHash } from "../src/library/setup/skills-sh/compatible-hash.js";
import {
  lockMatches,
  readSkillsLock,
  resolveSkillsShSelectedSource,
  setupLockGroupKey,
} from "../src/library/setup/skills-sh/lock-source.js";
import { prepareSkillsShImportEvidence } from "../src/library/setup/skills-sh/lock-source.js";
import { inspectSkillsShGitEvidence } from "../src/library/internal/session/skills-sh-git-evidence.js";
import { collectSetupEvidence } from "../src/library/setup/discovery.js";
import { scanSetupCopies } from "../src/library/setup/copies.js";
import { classifySetupOnboarding } from "../src/library/setup/onboarding.js";
import { Revision } from "../src/library/snapshot.js";
import { testPlatformLayer } from "./helpers/platform.js";
import { makeMachineId } from "../src/library/entity-ids.js";

it.effect("matches skills@1.10.1 framing, exclusions, normalization, and contained symlinks", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const process = yield* SourceProcess;
    const root = yield* fs.makeTempDirectoryScoped();
    const skill = join(root, "skill");
    const files = [
      ["SKILL.md", Buffer.from("---\r\nname: probe\r\n---\r\nBody\r\n")],
      ["Z.txt", Buffer.from("Z\r\n")],
      ["a.txt", Buffer.from("a\n")],
      ["ä.txt", Buffer.from([255, 13, 10, 254])],
      ["binary", Buffer.from([0, 13, 10, 255])],
      ["nested/keep", Buffer.from("nested\r\n")],
      ["node_modules/keep", Buffer.from("included in v2")],
      ["metadata.json", Buffer.from("excluded")],
      ["nested/metadata.json", Buffer.from("excluded")],
      ["__pycache__/cache", Buffer.from("excluded")],
      ["__pypackages__/cache", Buffer.from("excluded")],
      [".git/config", Buffer.from("excluded")],
    ] as const;
    for (const [path, bytes] of files) {
      yield* fs.makeDirectory(join(skill, path, ".."), { recursive: true });
      yield* fs.writeFile(join(skill, path), bytes);
    }
    yield* fs.writeFileString(join(root, "outside"), "outside");
    for (const [path, target] of [
      ["alias", "a.txt"],
      ["alias-dir", "nested"],
      ["escape", "../outside"],
      ["broken", "missing"],
      ["nested/cycle", ".."],
      ["loop-a", "loop-b"],
      ["loop-b", "loop-a"],
      ["self-parent", "self-parent/../a.txt"],
      ["__pypackages__/ignored", "../a.txt"],
    ])
      yield* fs.symlink(target!, join(skill, path!));
    const chunk = new URL("_chunks/list-state.mjs", import.meta.resolve("skills")).href;
    const actual = yield* process.output("node", [
      "--input-type=module",
      "-e",
      `import {computeSkillFolderHash} from ${JSON.stringify(chunk)}; console.log(await computeSkillFolderHash(${JSON.stringify(skill)}));`,
    ]);
    expect(actual.exitCode, actual.stderr).toBe(0);
    const expected = new TextDecoder().decode(actual.stdout).trim();
    const computed = yield* computeSkillsShCompatibleHash(skill, skill, 2);
    expect(computed).toBe(expected);
    const included = files.filter(
      ([path]) =>
        !path
          .split("/")
          .some((part) =>
            ["metadata.json", ".git", "__pycache__", "__pypackages__"].includes(part),
          ),
    );
    expect(computed).toBe(
      skillsShComputedHash(
        [
          ...included.map(([path, bytes]) => ({ path, bytes })),
          { path: "alias", bytes: Buffer.from("a\n") },
          { path: "alias-dir/keep", bytes: Buffer.from("nested\n") },
        ],
        2,
      ),
    );
    const legacy = createHash("sha256");
    for (const [path, bytes] of [...files]
      .filter(([path]) => !path.startsWith("node_modules/") && !path.startsWith(".git/"))
      .sort(([a], [b]) => a.localeCompare(b))) {
      legacy.update(path).update(bytes);
    }
    expect(yield* computeSkillsShCompatibleHash(skill, skill, 1)).toBe(legacy.digest("hex"));
    // Compare Git's virtual tree (including link blobs) with the same installed folder.
    yield* fs.remove(join(skill, ".git"), { recursive: true });
    for (const args of [
      ["init", "-q", "-b", "main"],
      ["config", "user.email", "test@example.com"],
      ["config", "user.name", "Test"],
      ["config", "core.autocrlf", "false"],
      ["add", "-f", "skill"],
      ["commit", "-qm", "fixture"],
    ])
      expect((yield* process.output("git", args, { cwd: root })).exitCode).toBe(0);
    const evidence = yield* inspectSkillsShGitEvidence(join(root, "home"), root, "main");
    expect(evidence._tag).toBe("Ready");
    if (evidence._tag === "Ready") {
      const member = yield* evidence.member("skill", "computedHash", expected, 2);
      expect(member.tip?.hash).toBe(expected);
      expect(yield* member.baseline).toMatchObject({ commit: evidence.commit });
    }
    yield* fs.writeFileString(join(skill, "a.txt"), "changed");
    expect(yield* computeSkillsShCompatibleHash(skill, skill, 2)).not.toBe(computed);
  }).pipe(Effect.provide(skitLayer), Effect.scoped),
);

it.effect.each([1, 2])(
  "reads project v%i and retains rename, commit, empty hashes, and unknown source types",
  (version) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const path = join(root, "skills-lock.json");
      const skill = join(root, "renamed");
      yield* fs.makeDirectory(skill);
      yield* fs.writeFileString(join(skill, "SKILL.md"), "body\r\n");
      const computedHash = yield* computeSkillsShCompatibleHash(skill, skill, version);
      const originalEntry = {
        source: "example",
        sourceType: "well-known",
        sourceUrl: "https://example.com",
        skillName: "upstream",
        ref: "main",
        commit: "abc123",
        computedHash,
      };
      const skills = Object.fromEntries(
        ["download", "notion", "azure", "npm", "pack"].map((sourceType) => [
          sourceType,
          { ...originalEntry, sourceType, extra: { retained: true } },
        ]),
      );
      const text = JSON.stringify({ version, skills: { renamed: originalEntry, ...skills } });
      yield* fs.writeFileString(path, text);
      const lock = yield* readSkillsLock("project", path);
      expect(lock?.status).toBe("valid");
      expect(lock?.entries).toHaveLength(6);
      expect(lock?.entries.find((entry) => entry.name === "renamed")).toMatchObject({
        skillName: "upstream",
        ref: "main",
        commit: "abc123",
        originalEntry,
      });
      for (const sourceType of Object.keys(skills))
        expect(lock?.entries.find((entry) => entry.name === sourceType)?.originalEntry).toEqual(
          skills[sourceType],
        );
      const hit = { name: "renamed", path: skill, realPath: skill, repository: root };
      const matches = yield* lockMatches(hit, [lock!], false);
      expect(matches[0]?.content).toBe("agrees");
      expect(resolveSkillsShSelectedSource([{ lock: matches[0]!, name: "renamed" }])).toMatchObject(
        { _tag: "Resolved", source: { skillNames: ["upstream"] } },
      );
      const retained = yield* prepareSkillsShImportEvidence(
        // well-known source group uses its canonical locator; get the key from the claim owner.
        setupLockGroupKey(matches[0]!)!,
        [{ name: "renamed", paths: [skill] }],
        [
          {
            name: "renamed",
            path: skill,
            locks: matches,
            contentIdentity: {
              status: "hashed",
              currentHash: `sha256:${"0".repeat(64)}`,
              libraryMatches: [],
            },
          },
        ],
        makeMachineId(),
        "2026-11-30T00:00:00Z",
      );
      expect(retained.lockFileEntries[0]).toMatchObject({
        skill_name: "renamed",
        upstream_skill_name: "upstream",
        commit: "abc123",
        ref: "main",
      });
      yield* fs.writeFileString(join(skill, "SKILL.md"), "drift");
      expect((yield* lockMatches(hit, [lock!], false))[0]?.content).toBe("mismatch");
      yield* fs.writeFileString(
        path,
        JSON.stringify({ version, skills: { renamed: { ...originalEntry, computedHash: "" } } }),
      );
      const empty = yield* readSkillsLock("project", path);
      expect(empty?.entries[0]?.computedHash).toBe("");
      expect((yield* lockMatches(hit, [empty!], false))[0]?.content).toBe("unverifiable");
      expect((yield* readSkillsLock("global", path))?.status).toBe("unsupported");
    }).pipe(Effect.provide(skitLayer), Effect.scoped),
);

it.effect("setup keeps discovered skills and raw lock entries for unsupported source types", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const codex = join(root, "codex");
    const state = join(root, "state");
    const types = ["download", "notion", "azure", "npm", "pack"];
    const skills = Object.fromEntries(
      types.map((sourceType) => [
        sourceType,
        { source: "example", sourceType, providerData: { retained: true } },
      ]),
    );
    for (const name of types) {
      yield* fs.makeDirectory(join(codex, name), { recursive: true });
      yield* fs.writeFileString(
        join(codex, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: Fixture\n---\nBody\n`,
      );
    }
    yield* fs.makeDirectory(join(state, "skills"), { recursive: true });
    yield* fs.writeFileString(
      join(state, "skills", ".skill-lock.json"),
      JSON.stringify({ version: 3, skills }),
    );
    const evidence = yield* collectSetupEvidence(
      { read: Effect.succeed({ _tag: "Absent", revision: Revision.make("absent") }) },
      {
        libraryHome: join(root, "library"),
        repositoryRoots: [],
        persistRoots: false,
        probePath: "",
        skillsStateHome: state,
        inventory: { home: root, configHome: join(root, "config"), overrides: { codex: [codex] } },
      },
    );
    const copies = yield* scanSetupCopies(evidence, root, "");
    const candidates = classifySetupOnboarding(copies.onboardingInstances);
    for (const name of types) {
      expect(
        copies.instances.find((copy) => copy.name === name)?.locks[0]?.entry.originalEntry,
      ).toEqual(skills[name]);
      expect(candidates.some((candidate) => candidate.name === name)).toBe(true);
    }
  }).pipe(Effect.provide(testPlatformLayer), Effect.scoped),
);
