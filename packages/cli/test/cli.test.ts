import { it } from "@effect/vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteLayer } from "@smolai/skit-core/platform";
import { savedLibrary } from "./helpers/saved-library.js";
import { testPlatformLayer } from "./helpers/platform.js";
import { outputContracts } from "../src/commands/output-contracts.js";
import { copySkitFixture } from "./helpers/skit-fixture.js";

const bin = join(process.cwd(), "bin", "skit.js");
const PackageDocument = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));
const InstalledEditPlanDocument = Schema.fromJsonString(
  Schema.Struct({
    schema: Schema.Literal(outputContracts.installedEditPlan.id),
    data: outputContracts.installedEditPlan.schema,
  }),
);
const InstalledEditResultDocument = Schema.fromJsonString(
  Schema.Struct({
    schema: Schema.Literal(outputContracts.installedEdit.id),
    data: outputContracts.installedEdit.schema,
  }),
);
const DoctorDocument = Schema.fromJsonString(
  Schema.Struct({
    schema: Schema.Literal(outputContracts.doctor.id),
    data: outputContracts.doctor.schema,
  }),
);
process.env.SKIT_VALIDATE_OUTPUT = "1";
process.env.SKIT_HOME = join(tmpdir(), `skit-cli-test-home-${process.pid}`);
afterAll(async () => rm(process.env.SKIT_HOME!, { recursive: true, force: true }));
test("author-only commands do not exist at the root", () => {
  for (const command of ["init", "validate", "publish"]) {
    const result = spawnSync(process.execPath, [bin, command, "--json"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr).error).toEqual(
      expect.objectContaining({
        code: "INVALID_ARGUMENT",
      }),
    );
  }
});

test("root help succeeds in human and JSON modes", () => {
  const human = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
  expect(human.status).toBe(0);
  expect(human.stderr).toBe("");

  const machine = spawnSync(process.execPath, [bin, "--help", "--json"], {
    encoding: "utf8",
  });
  expect(machine.status).toBe(0);
  expect(machine.stderr).toBe("");
  expect(JSON.parse(machine.stdout)).toEqual(
    expect.objectContaining({ schema: "skit.help.v1", data: expect.any(Object) }),
  );
});

// Effect's wizard printed a prompt and exited 0 without running anything when no one could
// answer it, which reads as success to an agent. SKIT does not offer it.
test("rejects the wizard flag instead of silently doing nothing", () => {
  const result = spawnSync(process.execPath, [bin, "enable", "--wizard", "--json"], {
    encoding: "utf8",
  });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(JSON.parse(result.stderr).error).toEqual(
    expect.objectContaining({ code: "INVALID_ARGUMENT" }),
  );
});

test("enable takes one scope: --global or --repo", () => {
  const result = spawnSync(
    process.execPath,
    [bin, "enable", "review", "--global", "--repo", ".", "--json"],
    { encoding: "utf8" },
  );
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stderr).error).toEqual(
    expect.objectContaining({ code: "INVALID_ARGUMENT" }),
  );
});

test("corrupt authentication state does not brick local commands", async () => {
  const home = await mkdtemp(join(tmpdir(), "skit-auth-corrupt-"));
  await writeFile(join(home, "auth.json"), "not json");
  const list = spawnSync(process.execPath, [bin, "list", "--home", home, "--json"], {
    encoding: "utf8",
  });
  expect(list.status, list.stderr).toBe(0);
  expect(JSON.parse(list.stdout)).toMatchObject({ schema: "skit.list.v7" });

  const add = spawnSync(
    process.execPath,
    [bin, "add", "skit:owner/skit", "--home", home, "--json"],
    { encoding: "utf8" },
  );
  expect(add.status).toBe(1);
  expect(JSON.parse(add.stderr).error.cause).toContainEqual({
    _tag: "Fail",
    error: {
      _tag: "CredentialsUnusable",
      path: join(home, "auth.json"),
      reason: "invalid",
      failure: { issues: [{ path: [], reason: { _tag: "InvalidValue" } }] },
    },
  });

  const status = spawnSync(process.execPath, [bin, "auth", "status", "--home", home, "--json"], {
    encoding: "utf8",
  });
  expect(status.status).toBe(1);
  expect(JSON.parse(status.stderr).error.cause).toContainEqual({
    _tag: "Fail",
    error: {
      _tag: "CredentialsUnusable",
      path: join(home, "auth.json"),
      reason: "invalid",
      failure: { issues: [{ path: [], reason: { _tag: "InvalidValue" } }] },
    },
  });
});

test("unknown commands preserve the structured JSON error contract", () => {
  const result = spawnSync(process.execPath, [bin, "bogus", "--json"], { encoding: "utf8" });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(JSON.parse(result.stderr)).toEqual(
    expect.objectContaining({
      schema: "skit.error.v2",
      error: expect.objectContaining({ code: "INVALID_ARGUMENT" }),
    }),
  );
});

test("command help succeeds and remains structured under JSON", () => {
  const human = spawnSync(process.execPath, [bin, "add", "--help"], { encoding: "utf8" });
  expect(human.status).toBe(0);
  expect(human.stderr).toBe("");

  const machine = spawnSync(process.execPath, [bin, "add", "--help", "--json"], {
    encoding: "utf8",
  });
  expect(machine.status).toBe(0);
  expect(machine.stderr).toBe("");
  expect(JSON.parse(machine.stdout)).toEqual(
    expect.objectContaining({ schema: "skit.help.v1", data: expect.any(Object) }),
  );
});

test("rejects options that do not belong to the selected command", () => {
  const result = spawnSync(process.execPath, [bin, "list", "--json", "--revision", "zzz"], {
    encoding: "utf8",
  });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(JSON.parse(result.stderr).error).toEqual(
    expect.objectContaining({ code: "INVALID_ARGUMENT" }),
  );
});

test("reports the package version without interpreting it as a value flag", () => {
  const result = spawnSync(process.execPath, [bin, "version", "--json"], { encoding: "utf8" });
  const expected = Schema.decodeSync(PackageDocument)(
    readFileSync(join(process.cwd(), "package.json"), "utf8"),
  ).version;
  expect(result.status).toBe(0);
  expect(expected).toMatch(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/);
  expect(JSON.parse(result.stdout)).toMatchObject({
    schema: "skit.version.v3",
    data: {
      version: expected,
      build: { version: expected, kind: "dev" },
      update: { status: expect.any(String) },
    },
  });
  expect(result.stderr).toBe("");
});

test.each(["-v", "--version"])("prints the package version with %s", (flag) => {
  const expected = Schema.decodeSync(PackageDocument)(
    readFileSync(join(process.cwd(), "package.json"), "utf8"),
  ).version;
  const human = spawnSync(process.execPath, [bin, flag], { encoding: "utf8" });
  expect(human.status).toBe(0);
  // oxlint-disable-next-line skit/no-cli-output-text-assertions -- Regression coverage for version flags silently producing no human output.
  expect(human.stdout).toBe(`${expected}\n`);
  expect(human.stderr).toBe("");

  const machine = spawnSync(process.execPath, [bin, flag, "--json"], { encoding: "utf8" });
  expect(machine.status).toBe(0);
  expect(JSON.parse(machine.stdout)).toEqual({
    schema: "skit.version.v1",
    data: { version: expected },
  });
  expect(machine.stderr).toBe("");
});

test.each(["list", "check", "setup"])(
  "%s reports unsupported alpha state with safe recovery guidance without rewriting it",
  async (command) => {
    const home = await mkdtemp(join(tmpdir(), "skit-unsupported-state-"));
    const path = join(home, "state.json");
    const original = JSON.stringify({ schemaVersion: 2, entries: [] });
    try {
      await writeFile(path, original);
      const processResult = spawnSync(process.execPath, [bin, command, "--home", home, "--json"], {
        encoding: "utf8",
      });
      expect(processResult.status).toBe(1);
      expect(processResult.stdout).toBe("");
      const failure = JSON.parse(processResult.stderr).error;
      expect(failure.code).toBe("VALIDATION_FAILED");
      expect(failure).not.toHaveProperty("message");
      expect(failure).not.toHaveProperty("remediation");
      expect(failure.cause).toEqual([
        {
          _tag: "Fail",
          error: {
            _tag: "InvalidLibraryState",
            path,
            reason: { _tag: "UnsupportedVersion", version: 2, oldest: 4, current: 9 },
          },
        },
      ]);
      expect(await readFile(path, "utf8")).toBe(original);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("a warning finding does not prevent enabling its Skill", async () => {
  const root = await mkdtemp(join(tmpdir(), "skit-security-cli-"));

  const source = join(root, "source");

  const home = join(root, "home");

  const codex = join(root, "codex");

  await copySkitFixture("hazardous", source);
  spawnSync(process.execPath, [bin, "add", source, "--home", home], { encoding: "utf8" }).status;

  const enabled = spawnSync(
    process.execPath,
    [bin, "enable", "review", "--home", home, "--codex-root", codex, "--json"],
    { encoding: "utf8" },
  );

  expect(enabled.status).toBe(0);

  expect(JSON.parse(enabled.stdout)).toEqual(
    expect.objectContaining({
      schema: "skit.enable.v8",
      data: expect.objectContaining({ action: "enable" }),
    }),
  );
});

test("list emits a versioned JSON envelope", async () => {
  const home = await mkdtemp(join(tmpdir(), "skit-cli-home-"));
  const result = spawnSync(process.execPath, [bin, "list", "--json", "--home", home], {
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    schema: "skit.list.v7",
    data: { subjects: [], enabled: [], enabled_skills: [] },
  });
  expect(result.stderr).toBe("");
});

test("doctor emits valid structured data with its declared nonzero exit", async () => {
  const root = await mkdtemp(join(tmpdir(), "skit-cli-doctor-"));
  const home = join(root, "home");
  const codexRoot = join(root, "codex");
  const source = join(root, "source");
  await copySkitFixture("authored", source);
  expect(
    spawnSync(process.execPath, [bin, "add", source, "--home", home], { encoding: "utf8" }).status,
  ).toBe(0);
  expect(
    spawnSync(
      process.execPath,
      [bin, "enable", "review", "--home", home, "--codex-root", codexRoot],
      { encoding: "utf8" },
    ).status,
  ).toBe(0);
  await rm(join(codexRoot, "review"), { recursive: true });
  const result = spawnSync(
    process.execPath,
    [
      bin,
      "doctor",
      "--home",
      home,
      "--codex-root",
      codexRoot,
      "--claude-root",
      join(root, "claude"),
      "--opencode-root",
      join(root, "opencode"),
      "--devin-root",
      join(root, "devin"),
      "--json",
    ],
    { encoding: "utf8" },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toBe("");
  const document = Schema.decodeSync(DoctorDocument)(result.stdout);
  expect(document.data.harnesses.map((check) => check.findings)).toEqual([[], [], []]);
  expect(document).toEqual(
    expect.objectContaining({
      schema: "skit.doctor.v8",
      data: expect.objectContaining({ ok: false, issues: expect.any(Array) }),
    }),
  );
});

test("invalid options use the usage exit and stderr", () => {
  const result = spawnSync(process.execPath, [bin, "list", "--wat", "--json"], {
    encoding: "utf8",
  });
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stderr).error.code).toBe("INVALID_ARGUMENT");
  expect(result.stdout).toBe("");

  const bareDisable = spawnSync(process.execPath, [bin, "disable", "--json"], {
    encoding: "utf8",
  });
  expect(bareDisable.status).toBe(2);
  expect(JSON.parse(bareDisable.stderr).error.code).toBe("INVALID_ARGUMENT");

  const bareEnable = spawnSync(process.execPath, [bin, "enable", "--json"], {
    encoding: "utf8",
  });
  expect(bareEnable.status).toBe(2);
  expect(JSON.parse(bareEnable.stderr).error.code).toBe("INVALID_ARGUMENT");
});

test("add emits a structured machine-readable result", async () => {
  const root = await mkdtemp(join(tmpdir(), "skit-terminal-e2e-"));
  const source = join(root, "source");
  const jsonHome = join(root, "json-home");
  await copySkitFixture("authored", source);

  const machine = spawnSync(process.execPath, [bin, "add", source, "--home", jsonHome, "--json"], {
    encoding: "utf8",
  });
  expect(machine.status).toBe(0);
  expect(machine.stderr).toBe("");
  expect(JSON.parse(machine.stdout)).toEqual(
    expect.objectContaining({
      schema: "skit.add.v7",
      data: expect.objectContaining({
        collection_id: expect.any(String),
        skills: [expect.objectContaining({ name: "review" })],
      }),
    }),
  );
});

it.live("both destinations and lifecycle dry-runs preserve exact state and installed skills", () =>
  Effect.gen(function* () {
    const root = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "skit-cli-matrix-")));
    const home = join(root, "home");
    const configHome = join(root, "config");
    const source = join(root, "source");
    const repo = join(root, "repo");
    yield* Effect.promise(() => mkdir(join(configHome, "devin"), { recursive: true }));
    yield* Effect.promise(() => copySkitFixture("authored", source));
    const skill = join(source, "skills", "review", "SKILL.md");
    yield* Effect.promise(() =>
      writeFile(skill, "---\nname: review\ndescription: Review code.\n---\n# v1\n"),
    );
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [
          bin,
          ...args,
          "--home",
          home,
          "--codex-root",
          join(root, "detected-codex"),
          "--claude-root",
          join(root, "detected-claude"),
          "--opencode-root",
          join(root, "detected-opencode"),
          "--devin-root",
          join(root, "detected-devin"),
        ],
        { encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: configHome } },
      );
    expect(run("add", source).status).toBe(0);
    expect(run("enable", "review", "--repo", repo).status).toBe(0);
    for (const relative of [".agents/skills/review/SKILL.md", ".claude/skills/review/SKILL.md"])
      expect(readFileSync(join(repo, relative), "utf8")).toContain("# v1");
    // OpenCode and Devin read `.agents`, so nothing is written to their own roots.
    for (const relative of [".opencode/skills/review", ".devin/skills/review"])
      expect(existsSync(join(repo, relative))).toBe(false);

    const stateBefore = yield* savedLibrary(home);
    const collectionId = stateBefore.state.collections[0].collection_id;
    const codexBefore = readFileSync(join(repo, ".agents", "skills", "review", "SKILL.md"));
    yield* Effect.promise(() =>
      writeFile(skill, "---\nname: review\ndescription: Review code.\n---\n# v2\n"),
    );
    for (const args of [
      ["disable", "review", "--repo", repo, "--dry-run", "--json"],
      ["remove", collectionId, "--dry-run", "--json"],
    ])
      expect(run(...args).status).toBe(0);
    expect(run("update", "review", "--dry-run", "--json").status).toBe(1);
    // `review` is its Collection's only Skill, so it can be removed; the dry run changes nothing.
    expect(run("remove", "review", "--dry-run", "--json").status).toBe(0);
    expect(yield* savedLibrary(home)).toEqual(stateBefore);
    expect(readFileSync(join(repo, ".agents", "skills", "review", "SKILL.md"))).toEqual(
      codexBefore,
    );

    expect(run("disable", "review", "--repo", repo).status).toBe(0);
    expect(existsSync(join(repo, ".agents", "skills", "review"))).toBe(false);
  }).pipe(Effect.provide(testPlatformLayer)),
);

describe("skit auth login", () => {
  describe("Choosing a Registry", () => {
    describe("A login without a person present does not ask for a password.", () => {
      test("login needs a person to approve it and never accepts a password option", () => {
        const nobodyToApprove = spawnSync(
          process.execPath,
          [bin, "auth", "login", "https://registry.test", "--json"],
          { encoding: "utf8", env: { ...process.env, SKIT_NO_INPUT: "1" } },
        );
        expect(nobodyToApprove.status).toBe(2);
        expect(JSON.parse(nobodyToApprove.stderr).error).toMatchObject({
          code: "INVALID_ARGUMENT",
        });

        const passwordFlag = spawnSync(
          process.execPath,
          [bin, "auth", "login", "https://registry.test", "--password", "secret", "--json"],
          { encoding: "utf8" },
        );
        expect(passwordFlag.status).toBe(2);
        expect(JSON.parse(passwordFlag.stderr).error).toMatchObject({ code: "INVALID_ARGUMENT" });
      });

      // With no Registry configured, login targets the hosted Registry; there is no server to choose.
      // Under SKIT_NO_INPUT it stops before any network request: there is no one to approve it.
      test("login needs no server choice and fails with nobody to approve before any request", async () => {
        const home = await mkdtemp(join(tmpdir(), "skit-no-registry-"));
        try {
          const env = { ...process.env, SKIT_SERVER_URL: "", SKIT_TOKEN: "", SKIT_NO_INPUT: "1" };
          const result = spawnSync(
            process.execPath,
            [bin, "auth", "login", "--home", home, "--json"],
            {
              encoding: "utf8",
              env,
              timeout: 10_000,
            },
          );
          expect(result.status).toBe(2);
          expect(JSON.parse(result.stderr).error).toMatchObject({ code: "INVALID_ARGUMENT" });
          expect(existsSync(join(home, "auth.json"))).toBe(false);
        } finally {
          await rm(home, { recursive: true, force: true });
        }
      });
    });
  });
});

describe("skit auth login", () => {
  describe("Keeping credentials usable", () => {
    describe("A valid saved credential can be reused without another sign-in.", () => {
      test("saved login survives separate CLI processes and avoids credential prompts", async () => {
        const root = await mkdtemp(join(tmpdir(), "skit-auth-process-"));
        const requests = join(root, "requests.jsonl");
        const server = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
    import { createServer } from "node:http";
    import { appendFileSync } from "node:fs";
    const server = createServer((req, res) => {
      appendFileSync(process.argv[1], JSON.stringify({ method: req.method, path: req.url }) + "\\n");
      res.writeHead(req.headers.authorization === "Bearer process-test-token" ? 404 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "library_not_found" }));
    });
    server.listen(0, "127.0.0.1", () => console.log(server.address().port));
  `,
            requests,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let serverError = "";
        server.stderr!.on("data", (data) => {
          serverError += String(data);
        });
        try {
          const port = await new Promise<string>((resolve, reject) => {
            server.stdout!.once("data", (data) => resolve(String(data).trim()));
            server.once("error", reject);
            server.once("exit", (code) =>
              reject(new Error(`Test server exited ${code}: ${serverError}`)),
            );
          });
          const origin = `http://127.0.0.1:${port}`;
          const document = JSON.stringify({
            schemaVersion: 1,
            defaultRegistry: "default",
            registryAliases: { default: origin },
            servers: {
              [origin]: {
                token: "process-test-token",
                tokenId: "process-test-id",
                tokenPrefix: "process-test-prefix",
                scopes: ["library:sync", "authoring:write"],
                expiresAt: "2999-01-01T00:00:00Z",
              },
            },
          });
          await writeFile(join(root, "auth.json"), document, { mode: 0o600 });
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const login = spawnSync(
              process.execPath,
              [bin, "auth", "login", origin, "--home", root, "--json"],
              { encoding: "utf8", timeout: 10_000, cwd: attempt === 0 ? root : tmpdir() },
            );
            expect(login.status).toBe(0);
            expect(JSON.parse(login.stdout).data).toMatchObject({
              alreadyAuthenticated: true,
              credentialPath: join(root, "auth.json"),
              origin,
            });
          }
          const status = spawnSync(
            process.execPath,
            [bin, "auth", "status", "--home", root, "--json"],
            {
              encoding: "utf8",
              timeout: 10_000,
            },
          );
          expect(status.status).toBe(0);
          expect(JSON.parse(status.stdout).data.credentials).toMatchObject([
            { origin, source: "stored", isDefault: true },
          ]);
          expect(await readFile(join(root, "auth.json"), "utf8")).toBe(document);
          expect(
            (await readFile(requests, "utf8"))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line)),
          ).toEqual([
            { method: "GET", path: "/api/library/portable" },
            { method: "GET", path: "/api/library/portable" },
          ]);
        } finally {
          server.kill();
          await rm(root, { recursive: true, force: true });
        }
      });
    });
  });
});

describe("skit auth status", () => {
  describe("Status never prints credential secrets.", () => {
    test("authentication status never prints credential material", async () => {
      const home = await mkdtemp(join(tmpdir(), "skit-auth-status-"));
      const status = spawnSync(
        process.execPath,
        [bin, "auth", "status", "--home", home, "--json"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            SKIT_SERVER_URL: "https://registry.test",
            SKIT_TOKEN: "skit_pat_do_not_print_this_secret",
          },
        },
      );
      expect(status.status).toBe(0);
      const statusBody = JSON.parse(status.stdout);
      expect(statusBody).toMatchObject({
        schema: "skit.auth.status.v3",
        data: {
          credentials: [
            {
              origin: "https://registry.test",
              tokenPrefix: "skit_pat_do_not_pr",
              source: "environment",
            },
          ],
        },
      });
      expect(statusBody.data.credentials[0]).not.toHaveProperty("token");
    });
  });
});

describe("skit security review", () => {
  describe("Review identifies findings in the selected Skill Version.", () => {
    test("reviews a finding in the selected saved Skill Version", async () => {
      const root = await mkdtemp(join(tmpdir(), "skit-security-cli-"));

      const source = join(root, "source");

      const home = join(root, "home");

      await copySkitFixture("hazardous", source);

      expect(
        spawnSync(process.execPath, [bin, "add", source, "--home", home], { encoding: "utf8" })
          .status,
      ).toBe(0);

      const reviewed = spawnSync(
        process.execPath,
        [bin, "security", "review", "review", "--home", home, "--json"],
        { encoding: "utf8" },
      );

      expect(reviewed.status).toBe(0);

      const review = JSON.parse(reviewed.stdout);

      expect(review.schema).toBe("skit.security.review.v4");

      expect(review.data.assessment.outcome).toBe("warn");
    });
  });
});

describe("skit security accept", () => {
  describe("Acceptance applies to one exact Skill Version.", () => {
    test("records the reviewed acceptance for the exact finding", async () => {
      const root = await mkdtemp(join(tmpdir(), "skit-security-cli-"));

      const source = join(root, "source");

      const home = join(root, "home");

      const codex = join(root, "codex");

      await copySkitFixture("hazardous", source);
      spawnSync(process.execPath, [bin, "add", source, "--home", home], { encoding: "utf8" })
        .status;

      const reviewed = spawnSync(
        process.execPath,
        [bin, "security", "review", "review", "--home", home, "--json"],
        { encoding: "utf8" },
      );

      const review = JSON.parse(reviewed.stdout);

      const fingerprint = review.data.audit.findings[0].fingerprint as string;

      const accepted = spawnSync(
        process.execPath,
        [
          bin,
          "security",
          "accept",
          "review",
          "--home",
          home,
          "--finding",
          fingerprint,
          "--principal",
          "principal:test",
          "--rationale",
          "Reviewed exact invocation",
          "--json",
        ],
        { encoding: "utf8" },
      );

      expect(accepted.status).toBe(0);

      const acceptedReview = JSON.parse(accepted.stdout);

      expect(acceptedReview).toEqual(
        expect.objectContaining({
          schema: "skit.security.accept.v4",
          data: expect.objectContaining({
            assessment: expect.objectContaining({ outcome: "warn" }),
            acceptances: expect.arrayContaining([
              expect.objectContaining({
                fingerprint,
                principal: "principal:test",
                rationale: "Reviewed exact invocation",
                status: "applicable",
              }),
            ]),
          }),
        }),
      );

      expect(
        spawnSync(
          process.execPath,
          [bin, "enable", "review", "--home", home, "--codex-root", codex],
          { encoding: "utf8" },
        ).status,
      ).toBe(0);

      expect(acceptedReview.data.assessment.findingDecisions).toEqual(
        expect.arrayContaining([expect.objectContaining({ fingerprint, disposition: "accepted" })]),
      );
    });
  });
});

describe("skit add", () => {
  describe("Add refuses invalid authored content.", () => {
    test("add rejects invalid SKITs with the validation exit", async () => {
      const root = await mkdtemp(join(tmpdir(), "skit-invalid-e2e-"));
      await writeFile(join(root, "README.md"), "not a SKIT\n");
      const home = await mkdtemp(join(tmpdir(), "skit-invalid-add-home-"));
      const added = spawnSync(process.execPath, [bin, "add", root, "--json", "--home", home], {
        encoding: "utf8",
      });
      expect(added.status).toBe(1);
      expect(JSON.parse(added.stderr).error.code).toBe("VALIDATION_FAILED");
      expect(added.stdout).toBe("");
    });

    test("invalid descriptor identities use the argument exit", async () => {
      const root = await mkdtemp(join(tmpdir(), "skit-duplicate-e2e-"));
      const home = await mkdtemp(join(tmpdir(), "skit-duplicate-home-"));
      await copySkitFixture("duplicate-skills", root);
      const result = spawnSync(process.execPath, [bin, "add", root, "--json", "--home", home], {
        encoding: "utf8",
      });
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stderr).error.code).toBe("INVALID_ARGUMENT");
    });
  });
});

describe("skit enable", () => {
  describe("Preview leaves installed Skills unchanged.", () => {
    it.live("repository enable dry-run returns a plan without changing bindings or disk", () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "skit-cli-e2e-")));
        const home = join(root, "home"),
          source = join(root, "source"),
          repo = join(root, "repo");
        yield* Effect.promise(() => copySkitFixture("authored", source));
        const preview = spawnSync(
          process.execPath,
          [bin, "add", source, "--list", "--json", "--home", home],
          { encoding: "utf8" },
        );
        expect(preview.status).toBe(0);
        expect(JSON.parse(preview.stdout).schema).toBe("skit.add.preview.v5");
        expect(existsSync(join(home, "state.json"))).toBe(false);
        expect(
          spawnSync(process.execPath, [bin, "add", source, "--home", home], { encoding: "utf8" })
            .status,
        ).toBe(0);
        const result = spawnSync(
          process.execPath,
          [bin, "enable", "review", "--repo", repo, "--dry-run", "--json", "--home", home],
          { encoding: "utf8" },
        );
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout).schema).toBe("skit.enable.plan.v8");
        expect(existsSync(join(repo, ".agents", "skills", "review"))).toBe(false);
        const state = (yield* savedLibrary(home)).state;
        expect(state.enabled).toEqual([]);
      }).pipe(Effect.provide(testPlatformLayer)),
    );
  });
});

describe("skit enable", () => {
  describe("Enable refuses an installed copy that changed without approval.", () => {
    test("installed-skill drift exits with conflict status through the executable", async () => {
      const root = await mkdtemp(join(tmpdir(), "skit-cli-conflict-"));
      const home = join(root, "home"),
        source = join(root, "source"),
        repo = join(root, "repo");
      await copySkitFixture("authored", source);
      const args = (values: string[]) =>
        spawnSync(process.execPath, [bin, ...values, "--home", home], { encoding: "utf8" });
      expect(args(["add", source]).status).toBe(0);
      expect(args(["enable", "review", "--repo", repo]).status).toBe(0);
      await writeFile(
        join(repo, ".agents", "skills", "review", "SKILL.md"),
        "changed externally\n",
      );
      const result = args(["disable", "review", "--repo", repo, "--json"]);
      expect(result.status).toBe(1);
      // The edited copy is refused before anything is saved, and stays as the user left it.
      expect(JSON.parse(result.stderr).error.code).toBe("CONFLICT");
      expect(readFileSync(join(repo, ".agents", "skills", "review", "SKILL.md"), "utf8")).toBe(
        "changed externally\n",
      );
    });
  });
});

describe("skit update", () => {
  describe("Updating imported Collections", () => {
    describe("Update installs only an approved change to an edited installed Skill.", () => {
      it.live(
        "imports installed edits by path through the built CLI without overwriting disagreement",
        () =>
          Effect.gen(function* () {
            const root = yield* Effect.promise(() =>
              mkdtemp(join(tmpdir(), "skit-cli-installed-edit-")),
            );
            const home = join(root, "home");
            const source = join(root, "source");
            const codexRoot = join(root, "codex");
            const claudeRoot = join(root, "claude");
            let configuredCodexRoot = codexRoot;
            let configuredClaudeRoot = claudeRoot;
            yield* Effect.promise(() => mkdir(source, { recursive: true }));
            yield* Effect.promise(() =>
              writeFile(
                join(source, "SKILL.md"),
                "---\nname: review\ndescription: Review code.\n---\noriginal\n",
              ),
            );
            const run = (...args: string[]) =>
              spawnSync(
                process.execPath,
                [
                  bin,
                  ...args,
                  "--home",
                  home,
                  "--codex-root",
                  configuredCodexRoot,
                  "--claude-root",
                  configuredClaudeRoot,
                  "--json",
                ],
                {
                  encoding: "utf8",
                  env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config") },
                },
              );
            expect(run("add", source).status).toBe(0);
            expect(run("enable", "review").status).toBe(0);

            const paths = { agents: join(codexRoot, "review"), claude: join(claudeRoot, "review") };
            configuredCodexRoot = join(root, "new-codex-root");
            configuredClaudeRoot = join(root, "new-claude-root");
            const markerBefore = {
              agents: yield* Effect.promise(() =>
                readFile(join(paths.agents, ".skit-ownership.json"), "utf8"),
              ),
              claude: yield* Effect.promise(() =>
                readFile(join(paths.claude, ".skit-ownership.json"), "utf8"),
              ),
            };
            const selectedBytes =
              "---\nname: review\ndescription: Review code.\n---\nselected change\n";
            const differentBytes =
              "---\nname: review\ndescription: Review code.\n---\ndifferent change\n";
            yield* Effect.promise(() => writeFile(join(paths.claude, "SKILL.md"), selectedBytes));
            yield* Effect.promise(() => writeFile(join(paths.agents, "SKILL.md"), differentBytes));

            const stateBeforePreview = yield* savedLibrary(home);
            const missingSkill = run("update", "--from", paths.claude, "--dry-run");
            expect(missingSkill.status).toBe(2);
            expect(JSON.parse(missingSkill.stderr).error).toMatchObject({
              code: "INVALID_ARGUMENT",
            });
            expect(JSON.parse(missingSkill.stderr).error.cause).toContainEqual({
              _tag: "Fail",
              error: { _tag: "MissingRequirement", reason: { _tag: "InstalledEditSubject" } },
            });
            const oldFlag = run("update", "review", "--from-projection", paths.claude, "--dry-run");
            expect(oldFlag.status).toBe(2);
            expect(JSON.parse(oldFlag.stderr).error.cause).toContainEqual({
              _tag: "Fail",
              error: {
                _tag: "CommandLineInvalid",
                errors: [
                  {
                    _tag: "UnrecognizedOption",
                    option: "--from-projection",
                    command: ["skit", "update"],
                    suggestions: [],
                  },
                ],
              },
            });
            const previewProcess = run(
              "update",
              "review",
              "--from",
              relative(process.cwd(), paths.claude),
              "--dry-run",
            );
            expect(previewProcess.status).toBe(0);
            const preview = Schema.decodeSync(InstalledEditPlanDocument)(previewProcess.stdout);
            expect(
              preview.data.installed_skills.map(({ destination, agreement }) => [
                destination,
                agreement,
              ]),
            ).toEqual([
              ["agents", "different"],
              ["claude", "selected"],
            ]);
            expect(preview.data.current_hash).not.toBe("");
            expect(preview.data.snapshot_digest).not.toBe("");
            expect(existsSync(preview.data.original_path)).toBe(false);
            expect(yield* savedLibrary(home)).toEqual(stateBeforePreview);
            expect(
              yield* Effect.promise(() =>
                readFile(join(paths.agents, ".skit-ownership.json"), "utf8"),
              ),
            ).toBe(markerBefore.agents);
            for (const path of [
              "claude",
              "claude-code",
              preview.data.selected_installed_skill_id,
              source,
            ]) {
              const invalid = run("update", "review", "--from", path, "--dry-run");
              expect(invalid.status).toBe(1);
              expect(JSON.parse(invalid.stderr).error.cause).toContainEqual({
                _tag: "Fail",
                error: {
                  _tag: "Library.EditImportMissing",
                  reason: { _tag: "InstalledSkillNotFound", selector: path },
                },
              });
            }
            expect(yield* savedLibrary(home)).toEqual(stateBeforePreview);

            const applyProcess = run("update", "review", "--from", paths.claude);
            expect(applyProcess.status).toBe(0);
            const applied = Schema.decodeSync(InstalledEditResultDocument)(applyProcess.stdout);
            expect(applied.data.previous_skill_version_id).toBe(
              preview.data.previous_skill_version_id,
            );
            expect(applied.data.imported_skill_version_id).not.toBe(
              applied.data.previous_skill_version_id,
            );
            expect(applied.data.imported).toBe(true);
            expect(
              applied.data.installed_skills.map(({ destination, status }) => [destination, status]),
            ).toEqual([
              ["agents", "conflicted"],
              ["claude", "installed"],
            ]);

            const state = (yield* savedLibrary(home)).state;
            const importedSkill = state.skills.find(
              (skill) => skill.skill_id === preview.data.skill_id,
            );
            expect(importedSkill?.versions).toHaveLength(2);
            expect(importedSkill?.local_version_id).toBe(applied.data.imported_skill_version_id);
            expect(state.imports.at(-1)).toMatchObject({
              kind: "edit",
              source_identity: {
                kind: "local",
                path: { value: paths.claude },
              },
              input: { value: paths.claude },
            });
            expect(
              yield* Effect.promise(() =>
                readFile(join(preview.data.original_path, "SKILL.md"), "utf8"),
              ),
            ).toBe(selectedBytes);
            expect(
              yield* Effect.promise(() => readFile(join(paths.claude, "SKILL.md"), "utf8")),
            ).toBe(selectedBytes);
            expect(
              yield* Effect.promise(() => readFile(join(paths.agents, "SKILL.md"), "utf8")),
            ).toBe(differentBytes);
            expect(
              yield* Effect.promise(() =>
                readFile(join(paths.claude, ".skit-ownership.json"), "utf8"),
              ),
            ).not.toBe(markerBefore.claude);
            expect(
              yield* Effect.promise(() =>
                readFile(join(paths.agents, ".skit-ownership.json"), "utf8"),
              ),
            ).toBe(markerBefore.agents);
            expect(existsSync(join(configuredCodexRoot, "review"))).toBe(false);
            expect(existsSync(join(configuredClaudeRoot, "review"))).toBe(false);

            const doctorProcess = run("doctor");
            expect(doctorProcess.status).toBe(1);
            const doctor = Schema.decodeSync(DoctorDocument)(doctorProcess.stdout);
            expect(doctor.data.issues).toEqual([
              expect.objectContaining({ code: "PROJECTION_CONFLICT", path: paths.agents }),
            ]);

            const selectedHash = preview.data.current_hash;
            const marker = JSON.parse(markerBefore.claude);
            yield* Effect.promise(() =>
              writeFile(join(paths.claude, ".skit-ownership.json"), markerBefore.claude),
            );
            // Simulate a partial prior installation: retain imported bytes/version, but leave this
            // installed row and its marker on the old version with the observed content conflict.
            yield* Effect.scoped(
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                const changed = yield* sql`UPDATE library_installed_skills
            SET skill_version_id=${marker.skill_version_id},expected_hash=${marker.expected_hash},
                current_hash=${selectedHash},status='conflicted',conflicts=${JSON.stringify([
                  {
                    _tag: "ContentChanged",
                    expected: marker.expected_hash,
                    actual: selectedHash,
                    baseline: "marker",
                  },
                ])}
            WHERE path=${paths.claude} RETURNING installed_skill_id`;
                expect(changed).toHaveLength(1);
              }).pipe(Effect.provide(sqliteLayer({ filename: join(home, "library.sqlite") }))),
            );
            const beforeRecovery = (yield* savedLibrary(home)).state;
            const recoveredProcess = run("update", "review", "--from", paths.claude);
            expect(recoveredProcess.status).toBe(0);
            const recovered = Schema.decodeSync(InstalledEditResultDocument)(
              recoveredProcess.stdout,
            );
            expect(recovered.data.imported).toBe(false);
            expect(recovered.data.imported_skill_version_id).toBe(
              applied.data.imported_skill_version_id,
            );
            expect(
              recovered.data.installed_skills.map(({ destination, status }) => [
                destination,
                status,
              ]),
            ).toEqual([
              ["agents", "conflicted"],
              ["claude", "installed"],
            ]);
            const afterRecovery = (yield* savedLibrary(home)).state;
            expect(afterRecovery.skills[0]?.versions.length).toBe(
              beforeRecovery.skills[0]?.versions.length,
            );
            expect(afterRecovery.imports.length).toBe(beforeRecovery.imports.length);

            const stateBeforeRepeat = yield* savedLibrary(home);
            const repeated = run("update", "review", "--from", paths.claude);
            expect(repeated.status).toBe(1);
            expect(yield* savedLibrary(home)).toEqual(stateBeforeRepeat);
          }).pipe(Effect.provide(testPlatformLayer)),
      );
    });
  });
});
