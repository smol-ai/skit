import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { promisify } from "node:util";
import { unzipSync } from "fflate";
import { Schema } from "effect";
import { createTestHarness } from "wrangler";
import { expect, test } from "vitest";
import { CreatedPat } from "@smolai/skit-core/api";
import type { RuntimeEnv } from "../src/platform/cloudflare.js";
const execute = promisify(execFile);
const serverRoot = resolve(import.meta.dirname, "..");
const client = resolve(serverRoot, "../cli/bin/skit.js");
const secrets = {
  BETTER_AUTH_SECRET: "skit-author-sync-e2e-auth-secret-at-least-thirty-two-characters",
  SKIT_BOOTSTRAP_SECRET: "skit-author-sync-e2e-bootstrap-secret-at-least-thirty-two-characters",
};

test("built CLI publishes a version downloadable from the local Worker", async () => {
  const directory = await mkdtemp(join(tmpdir(), "skit-author-registry-"));
  const home = join(directory, "home");
  const server = createTestHarness({
    root: serverRoot,
    workers: [{ configPath: "./test/wrangler.test.jsonc", secrets }],
  });
  try {
    const { url } = await server.listen();
    expect(["127.0.0.1", "localhost", "::1"]).toContain(url.hostname);
    await server.update({
      root: serverRoot,
      workers: [
        {
          configPath: "./test/wrangler.test.jsonc",
          vars: { PUBLIC_APP_ORIGIN: url.origin, ACCOUNT_REGISTRATION_MODE: "closed" },
          secrets,
        },
      ],
    });
    const worker = server.getWorker<RuntimeEnv>();
    await worker.applyD1Migrations("DB");
    const headers = {
      "content-type": "application/json",
      origin: url.origin,
      "cf-connecting-ip": "192.0.2.140",
    };
    const bootstrap = await fetch(new URL("/api/bootstrap", url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        token: secrets.SKIT_BOOTSTRAP_SECRET,
        username: "author-proof",
        email: "author-proof@example.test",
        password: "correct horse battery staple",
      }),
    });
    expect(bootstrap.status, await bootstrap.clone().text()).toBe(201);
    const signedIn = await fetch(new URL("/api/auth/sign-in/email", url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        email: "author-proof@example.test",
        password: "correct horse battery staple",
      }),
    });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");
    const issued = await fetch(new URL("/api/tokens", url), {
      method: "POST",
      headers: { ...headers, cookie },
      body: JSON.stringify({
        name: "Author sync E2E",
        scopes: ["library:sync", "authoring:write", "publication:write"],
      }),
    });
    expect(issued.status, await issued.clone().text()).toBe(201);
    const { token } = Schema.decodeUnknownSync(CreatedPat)(await issued.json());
    const root = join(directory, "audit-release");
    const run = async (...args: string[]) => {
      await execute(process.execPath, [client, ...args, "--json", "--home", home], {
        cwd: directory,
        env: { ...process.env, HOME: directory, SKIT_SERVER_URL: url.origin, SKIT_TOKEN: token },
        timeout: 40000,
      });
    };
    await run("author", "init", root);
    await run(
      "author",
      "sync",
      root,
      "--to",
      "author-proof/audit-release",
      "--visibility",
      "private",
      "--apply",
    );
    await run("author", "publish", root, "--version", "1.0.0");
    const download = async () => {
      const path = "/api/skits/author-proof/audit-release/releases/1.0.0/download";
      const response = await fetch(new URL(path, url), {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      return new Uint8Array(await response.arrayBuffer());
    };
    const archive = await download();
    const files = unzipSync(archive);
    const skillPath = "skills/audit-release/SKILL.md";
    expect(files[skillPath]).toEqual(new Uint8Array(await readFile(join(root, skillPath))));
    await expect(run("author", "publish", root, "--version", "1.0.0")).rejects.toMatchObject({
      code: 1,
    });
    expect(await download()).toEqual(archive);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
