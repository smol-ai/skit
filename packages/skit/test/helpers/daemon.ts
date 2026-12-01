import { Effect, FileSystem, Layer, Ref, Stream } from "effect";
import { join } from "node:path";
import * as Library from "../../src/library/library.js";
import { authorLayer } from "../../src/author/operations.js";
import * as History from "../../src/history/history.js";
import * as Sync from "../../src/sync/sync.js";
import { memoryStore } from "./memory-store.js";

export const daemonFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "skit-daemon-" }),
  );
  const home = join(directory, "home");
  const root = join(directory, "workspace");
  yield* fs.makeDirectory(join(root, "skills/sample"), { recursive: true });
  yield* fs.writeFileString(
    join(root, "skit.json"),
    JSON.stringify({ slug: "sample", skills: [{ name: "sample", path: "skills/sample" }] }),
  );
  yield* fs.writeFileString(
    join(root, "skills/sample/SKILL.md"),
    "---\nname: sample\ndescription: Sample skill\n---\nInitial\n",
  );
  const layer = Library.layer({
    home,
    roots: {
      home: directory,
      configHome: join(directory, "config"),
      overrides: { codex: [join(directory, "agents")] },
    },
  }).pipe(Layer.provideMerge(authorLayer({ home })));
  return { directory, home, root, fs, layer };
});
export const daemonRegistry = Effect.gen(function* () {
  const store = yield* memoryStore;
  const current = yield* Ref.make<History.RevisionId | null>(null);
  const remote: Sync.Remote<never> = {
    current: Ref.get(current),
    revision: (id) =>
      Effect.gen(function* () {
        const revision = yield* store.revision(id);
        return { revision, tree: yield* store.tree(revision.tree) };
      }).pipe(Effect.orDie),
    ancestors: (id) => History.ancestors(store, id).pipe(Stream.orDie),
    post: (_id, revision, tree) =>
      store.putTree(tree).pipe(Effect.andThen(store.commit(revision)), Effect.asVoid, Effect.orDie),
    move: (expected, id) =>
      Effect.gen(function* () {
        const found = yield* Ref.get(current);
        if (found !== expected) return yield* new Sync.Moved({ current: found });
        yield* Ref.set(current, id);
      }),
  };
  const session = { remote, requireAvailable: Effect.void, create: () => Effect.void };
  return {
    remote,
    current,
    session,
    registry: {
      origin: Effect.succeed("https://registry.example"),
      list: Effect.succeed({ origin: "https://registry.example", skits: [] }),
      connect: () => Effect.succeed(session),
    },
  };
});
