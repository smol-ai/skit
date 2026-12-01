import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
  rename,
} from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Effect, Layer, Schema } from "effect";
import * as Library from "@smolai/skit-core/library";
import { skitLayer, skitConfigurationLayer } from "@smolai/skit-core/platform";
import { authorLayer, initializeAuthorWorkspace } from "@smolai/skit-core/author";
import { CreatedPat } from "@smolai/skit-core/api";
import { DaemonEvent, DaemonStatus } from "@smolai/skit-core/daemon";
import { RevisionReadResponse, SkitCurrentResponse } from "@smolai/skit-core/universal/authoring";
import { createTestHarness } from "wrangler";
import { expect, test } from "vitest";
import type { RuntimeEnv } from "../src/platform/cloudflare.js";

const execute = promisify(execFile);
const serverRoot = resolve(import.meta.dirname, "..");
const command = resolve(serverRoot, "../cli/bin/skit.js");
const authorClient = resolve(serverRoot, "../cli/dist/test/fixtures/author-sync-client.js");
const secrets = {
  BETTER_AUTH_SECRET: "daemon-e2e-auth-secret-at-least-thirty-two-characters",
  SKIT_BOOTSTRAP_SECRET: "daemon-e2e-bootstrap-secret-at-least-thirty-two-characters",
};
const skill = (body: string) =>
  `---\nname: review\ndescription: Daemon review proof.\n---\n# ${body}\n`;

test("daemon processes survive crashes, watch and discover workspaces, and recover changed credentials", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "skit-daemon-e2e-")));
  const device = (name: string) => ({
    home: join(directory, name, "store"),
    user: join(directory, name, "user"),
    root: join(directory, name, "workspace"),
  });
  const a = device("a");
  const b = device("b");
  const server = createTestHarness({
    root: serverRoot,
    workers: [{ configPath: "./test/wrangler.test.jsonc", secrets }],
  });
  const daemons = new Set<ReturnType<typeof start>>();
  let origin: string;
  const env = (d: typeof a, token = "") => ({
    ...process.env,
    HOME: d.user,
    SKIT_HOME: d.home,
    XDG_CONFIG_HOME: join(d.user, ".config"),
    XDG_STATE_HOME: join(d.user, ".local/state"),
    SKIT_SERVER_URL: origin,
    SKIT_TOKEN: token,
    SKIT_CREDENTIAL_STORE: "file",
  });
  const cli = async (d: typeof a, args: string[]) => {
    const result = await execute(process.execPath, [command, ...args, "--home", d.home, "--json"], {
      env: env(d),
      timeout: 20_000,
    });
    return JSON.parse(result.stdout);
  };
  const status = async (d: typeof a) =>
    Schema.decodeUnknownSync(DaemonStatus)((await cli(d, ["daemon", "status"])).data);
  const snapshot = (d: typeof a) =>
    // oxlint-disable-next-line skit/no-nested-runtime -- Read the real owner after subprocess writes.
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Library.Service).read;
      }).pipe(
        Effect.provide(
          Library.layer({
            home: d.home,
            roots: { home: d.user, configHome: join(d.user, ".config"), overrides: {} },
          }).pipe(Layer.provide(skitLayer)),
        ),
        Effect.scoped,
      ),
    );
  function start(d: typeof a) {
    const child = spawn(process.execPath, [command, "daemon", "run", "--home", d.home, "--json"], {
      env: env(d),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const events: DaemonEvent[] = [];
    const output: string[] = [];
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      output.push(line);
      try {
        events.push(Schema.decodeUnknownSync(DaemonEvent)(JSON.parse(line).data));
      } catch {
        /* Preserve non-event output for the readiness assertion. */
      }
    });
    child.stderr.on("data", (chunk) => output.push(String(chunk)));
    const daemon = { child, events, output, lines };
    daemons.add(daemon);
    return daemon;
  }
  const wait = async (
    daemon: ReturnType<typeof start>,
    predicate: (events: DaemonEvent[]) => boolean,
    timeout = 25_000,
  ) => {
    await expect
      .poll(
        () => {
          expect(daemon.child.exitCode, daemon.output.join("\n")).toBeNull();
          expect(daemon.child.signalCode, daemon.output.join("\n")).toBeNull();
          expect(predicate(daemon.events), daemon.output.join("\n")).toBe(true);
          return true;
        },
        { timeout },
      )
      .toBe(true);
  };
  const stop = async (daemon: ReturnType<typeof start>) => {
    if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
      const exited = once(daemon.child, "exit", { signal: AbortSignal.timeout(5000) });
      expect(daemon.child.kill("SIGKILL")).toBe(true);
      expect(await exited).toEqual([null, "SIGKILL"]);
    }
    daemon.lines.close();
    daemons.delete(daemon);
  };
  const idle = (events: DaemonEvent[]) =>
    events.some((e) => e.event === "runtime" && e.status.state === "idle");
  try {
    const { url } = await server.listen();
    origin = url.origin;
    await server.update({
      root: serverRoot,
      workers: [
        {
          configPath: "./test/wrangler.test.jsonc",
          secrets,
          vars: { PUBLIC_APP_ORIGIN: origin, ACCOUNT_REGISTRATION_MODE: "closed" },
        },
      ],
    });
    const worker = server.getWorker<RuntimeEnv>();
    await worker.applyD1Migrations("DB");
    const headers = {
      "content-type": "application/json",
      origin,
      "cf-connecting-ip": "192.0.2.143",
    };
    const account = {
      username: "daemon-proof",
      email: "daemon-proof@example.test",
      password: "correct horse battery staple",
    };
    const bootstrap = await fetch(new URL("/api/bootstrap", url), {
      method: "POST",
      headers,
      body: JSON.stringify({ token: secrets.SKIT_BOOTSTRAP_SECRET, ...account }),
    });
    expect(bootstrap.status, await bootstrap.clone().text()).toBe(201);
    const signedIn = await fetch(new URL("/api/auth/sign-in/email", url), {
      method: "POST",
      headers,
      body: JSON.stringify(account),
    });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers
      .getSetCookie()
      .map((v) => v.split(";", 1)[0])
      .join("; ");
    const issue = async (scopes: string[]) => {
      const response = await fetch(new URL("/api/tokens", url), {
        method: "POST",
        headers: { ...headers, cookie },
        body: JSON.stringify({ name: "Daemon E2E", scopes }),
      });
      expect(response.status, await response.clone().text()).toBe(201);
      return Schema.decodeUnknownSync(CreatedPat)(await response.json());
    };
    const full = await issue(["library:sync", "authoring:write"]);
    const limited = await issue(["library:sync"]);
    const credentials = async (d: typeof a, pat: typeof full) => {
      await mkdir(d.home, { recursive: true });
      await writeFile(
        join(d.home, "auth.json.tmp"),
        JSON.stringify({
          schemaVersion: 1,
          activeOrigin: origin,
          servers: {
            [origin]: {
              token: pat.token,
              tokenId: pat.token_id,
              tokenPrefix: pat.token_prefix,
              scopes: pat.scopes,
            },
          },
        }),
        { mode: 0o600 },
      );
      await rename(join(d.home, "auth.json.tmp"), join(d.home, "auth.json"));
    };
    await mkdir(join(a.root, "skills/review"), { recursive: true });
    await writeFile(join(a.root, "skills/review/SKILL.md"), skill("initial"));
    await writeFile(
      join(a.root, "skit.json"),
      JSON.stringify({ slug: "tools", skills: [{ name: "review", path: "skills/review" }] }),
    );
    const connected = await execute(
      process.execPath,
      [authorClient, "sync", a.root, a.home, "first", "daemon-proof/tools"],
      { env: env(a, full.token), timeout: 40_000 },
    );
    expect(JSON.parse(connected.stdout)).toMatchObject({ _tag: "Success" });
    // Register the connected workspace in the Library once. Subsequent imports and
    // refreshes belong to the running daemon's watcher.
    // oxlint-disable-next-line skit/no-nested-runtime -- Bootstrap through the production owners.
    await Effect.runPromise(
      initializeAuthorWorkspace(a.root, a.home).pipe(
        Effect.provide(
          Library.layer({
            home: a.home,
            roots: { home: a.user, configHome: join(a.user, ".config"), overrides: {} },
          }).pipe(
            Layer.provideMerge(authorLayer({ home: a.home })),
            Layer.provideMerge(skitConfigurationLayer(a.home)),
            Layer.provideMerge(skitLayer),
          ),
        ),
        Effect.scoped,
      ),
    );

    await credentials(a, full);
    let da = start(a);
    const originalPid = da.child.pid;
    await wait(da, idle);
    await wait(da, (events) =>
      events.some((e) => e.event === "workspace" && e.status.state === "idle"),
    );
    const running = await status(a);
    expect(running).toMatchObject({
      running: true,
      runtime: { pid: originalPid, state: "idle" },
      workspaces: [{ root: a.root, state: "idle" }],
    });
    const contender = await execute(
      process.execPath,
      [command, "daemon", "run", "--home", a.home, "--json"],
      { env: env(a), timeout: 10_000 },
    ).then(
      () => {
        throw new Error("Second daemon unexpectedly acquired leadership");
      },
      (error: { stdout: string; stderr: string; code: number }) => error,
    );
    expect(`${contender.stdout}\n${contender.stderr}`).toContain("DaemonAlreadyRunning");
    const changed = skill("saved by the real OS watcher");
    await writeFile(join(a.root, "skills/review/SKILL.md"), changed);
    const remote = async () => {
      const response = await fetch(new URL("/api/skits/daemon-proof/tools/current", url), {
        headers: { authorization: `Bearer ${full.token}` },
      });
      expect(response.status).toBe(200);
      return Schema.decodeUnknownSync(SkitCurrentResponse)(await response.json()).current;
    };
    const remoteText = async () => {
      const head = await remote();
      if (head === null) return undefined;
      const response = await fetch(
        new URL(`/api/skits/daemon-proof/tools/revisions/${head}`, url),
        { headers: { authorization: `Bearer ${full.token}` } },
      );
      expect(response.status).toBe(200);
      const revision = Schema.decodeUnknownSync(Schema.toCodecJson(RevisionReadResponse))(
        await response.json(),
      );
      const entry = revision.tree.find((e) => e.path === "skills/review/SKILL.md");
      return entry?.kind === "file" ? new TextDecoder().decode(entry.bytes) : undefined;
    };
    // Concurrent CLI readers use independent SQLite connections during watcher writes.
    const reads = await Promise.all(Array.from({ length: 4 }, () => status(a)));
    expect(reads.every((s) => s.running && s.runtime?.pid === originalPid)).toBe(true);
    await expect.poll(remoteText, { timeout: 25_000 }).toBe(changed);
    const refreshed = await snapshot(a);
    if (refreshed._tag !== "Present") throw new Error("Missing authored Library");
    const review = refreshed.state.skills.find((s) => s.name === "review");
    expect(review).toBeDefined();
    const authoredImport = refreshed.state.imports
      .filter((i) => i.collection_id === review!.collection_id)
      .at(-1);
    const authoredCopy = refreshed.state.collection_versions.find(
      (v) => v.collection_version_id === authoredImport?.collection_version_id,
    );
    expect(authoredCopy).toBeDefined();
    const authoredHash = authoredCopy!.hash.slice("sha256:".length);
    expect(
      await readFile(
        join(a.home, "originals", authoredHash.slice(0, 2), authoredHash, "skills/review/SKILL.md"),
        "utf8",
      ),
    ).toBe(changed);

    await credentials(b, full);
    await mkdir(b.user, { recursive: true });
    let db = start(b);
    await wait(db, idle);
    const discovered = join(b.user, "skit", url.host.replaceAll(":", "_"), "daemon-proof/tools");
    await expect
      .poll(() => readFile(join(discovered, "skills/review/SKILL.md"), "utf8"), { timeout: 25_000 })
      .toBe(changed);
    await expect
      .poll(
        async () =>
          (await status(b)).workspaces.some((w) => w.root === discovered && w.state === "idle"),
        { timeout: 25_000 },
      )
      .toBe(true);
    const storage = await worker.getEnv();
    expect(
      (await storage.DB.prepare("SELECT COUNT(*) count FROM revisions").first<{ count: number }>())
        ?.count,
    ).toBeGreaterThan(1);
    expect((await storage.SKIT_BLOBS.list()).objects.length).toBeGreaterThan(0);
    const beforeCrash = await status(a);
    await stop(da);
    expect(await status(a)).toEqual({ ...beforeCrash, running: false });
    da = start(a);
    await wait(da, idle);
    expect(await status(a)).toMatchObject({ running: true, runtime: { pid: da.child.pid } });
    expect(da.child.pid).not.toBe(originalPid);

    // Add through the CLI; only daemons transport Library snapshots to the Registry.
    await stop(da);
    await stop(db);
    const raw = join(directory, "portable-review");
    await mkdir(raw);
    const portable = skill("retained in the Library").replace(
      "name: review",
      "name: portable-review",
    );
    await writeFile(join(raw, "SKILL.md"), portable);
    await cli(a, ["add", raw]);
    da = start(a);
    await wait(da, idle);
    const pushed = await snapshot(a);
    expect(pushed._tag).toBe("Present");
    db = start(b);
    await wait(db, idle);
    const pulled = await snapshot(b);
    if (pushed._tag !== "Present" || pulled._tag !== "Present")
      throw new Error("Missing synced Library");
    expect(pulled.state.skills.map((s) => s.name)).toContain("portable-review");
    expect(pulled.state.sync_ancestry?.base_manifest).toEqual(
      pushed.state.sync_ancestry?.base_manifest,
    );
    expect((await status(b)).runtime?.last_sync_at).not.toBeNull();
    const retained = pulled.state.collection_versions.find(
      (v) =>
        v.collection_version_id ===
        pulled.state.imports.find(
          (i) =>
            i.collection_id ===
            pulled.state.skills.find((s) => s.name === "portable-review")?.collection_id,
        )?.collection_version_id,
    );
    expect(retained).toBeDefined();
    const hash = retained!.hash.slice("sha256:".length);
    expect(
      await readFile(join(b.home, "originals", hash.slice(0, 2), hash, "SKILL.md"), "utf8"),
    ).toBe(portable);

    // Each device enables a distinct raw Skill with the same installation name.
    // Combining the Libraries would overwrite one destination, so automatic sync pauses.
    await stop(da);
    await stop(db);
    const divergent = join(directory, "divergent-review");
    await mkdir(divergent);
    const divergentSkill = (body: string) =>
      skill(body).replace("name: review", "name: divergent-review");
    await writeFile(join(divergent, "SKILL.md"), divergentSkill("device A"));
    await cli(a, ["add", divergent]);
    await writeFile(join(divergent, "SKILL.md"), divergentSkill("device B"));
    await cli(b, ["add", divergent]);
    await cli(a, ["enable", "divergent-review"]);
    await cli(b, ["enable", "divergent-review"]);
    da = start(a);
    await wait(da, idle);
    db = start(b);
    await wait(
      db,
      (events) =>
        events.some((e) => e.event === "runtime" && e.status.state === "conflicted") &&
        events.some((e) => e.event === "workspace" && e.status.state === "idle"),
    );
    const conflicted = await status(b);
    expect(conflicted.runtime).toMatchObject({ state: "conflicted", reason: "conflicted" });
    expect(conflicted.runtime?.conflicts?.length).toBeGreaterThan(0);
    const conflictSnapshot = await snapshot(b);
    expect(await status(b)).toEqual(conflicted);
    expect(await snapshot(b)).toEqual(conflictSnapshot);
    await stop(da);
    await credentials(a, limited);
    da = start(a);
    await wait(da, (events) =>
      events.some((e) => e.event === "workspace" && e.status.state === "scope_missing"),
    );
    const pausedPid = da.child.pid;
    await credentials(a, full);
    // Production discovery notices the on-disk credential change on its next 60s pass.
    await wait(
      da,
      (events) => events.some((e) => e.event === "workspace" && e.status.state === "idle"),
      75_000,
    );
    expect(da.child.pid).toBe(pausedPid);
    await wait(da, idle);
  } finally {
    for (const daemon of daemons) await stop(daemon);
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 180_000);

// Explicit opt-in: launchd labels belong to the logged-in user, even with an isolated HOME.
test.skipIf(process.platform !== "darwin" || process.env.SKIT_TEST_LAUNCHD !== "1")(
  "launchd restarts a killed daemon and uninstall removes the service",
  async (context) => {
    const label = "com.smolai.skit.daemon";
    const target = `gui/${process.getuid!()}/${label}`;
    const realPlist = join(userInfo().homedir, "Library/LaunchAgents", `${label}.plist`);
    const exists = await access(realPlist).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    if (exists) return context.skip("An installed developer daemon must never be replaced");
    const loaded = await execute("/bin/launchctl", ["print", target]).then(
      () => true,
      () => false,
    );
    if (loaded) return context.skip("The user's daemon label is already loaded");
    const directory = await mkdtemp(join(tmpdir(), "skit-launchd-e2e-"));
    const home = join(directory, "store");
    const user = join(directory, "user");
    await mkdir(user);
    const environment = {
      ...process.env,
      HOME: user,
      SKIT_HOME: home,
      XDG_CONFIG_HOME: join(user, ".config"),
      XDG_STATE_HOME: join(user, ".local/state"),
      SKIT_TOKEN: "",
      SKIT_SERVER_URL: "http://127.0.0.1:1",
    };
    const cli = async (action: string) => {
      const result = await execute(
        process.execPath,
        [command, "daemon", action, "--home", home, "--json"],
        { env: environment, timeout: 20_000 },
      );
      return JSON.parse(result.stdout);
    };
    const status = async () => Schema.decodeUnknownSync(DaemonStatus)((await cli("status")).data);
    try {
      expect((await cli("install")).data).toMatchObject({
        status: "installed",
        supervisor: "launchd",
      });
      expect((await execute("/bin/launchctl", ["print", target])).stdout).toContain(label);
      await expect.poll(async () => (await status()).running, { timeout: 25_000 }).toBe(true);
      const before = await status();
      expect(before.runtime?.pid).toBeGreaterThan(0);
      process.kill(before.runtime!.pid, "SIGKILL");
      await expect
        .poll(
          async () => {
            const after = await status();
            return after.running && after.runtime?.pid !== before.runtime?.pid;
          },
          { timeout: 30_000 },
        )
        .toBe(true);
      expect((await cli("uninstall")).data).toMatchObject({ status: "uninstalled" });
      expect(
        await access(join(user, "Library/LaunchAgents", `${label}.plist`)).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      expect(
        await execute("/bin/launchctl", ["print", target]).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
      expect((await status()).running).toBe(false);
    } finally {
      // The CLI checks its home marker before unloading this fixed per-user label.
      await cli("uninstall");
      await rm(directory, { recursive: true, force: true });
    }
  },
);
