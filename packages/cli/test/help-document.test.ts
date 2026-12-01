import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Context, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { expect } from "vitest";
import { cliLayer } from "../src/application.js";
import { helpDocument } from "../src/commands/help-document.js";
import { commandDescriptions } from "../src/commands/manifest.js";
import { skitCommand } from "../src/commands/tree.js";

const Contract = Context.Service<never, string>("test/Contract");

it.effect("captures Effect CLI's structured command model", () => {
  const add = Command.make("add", {
    source: Argument.String("source"),
    version: Flag.String("version").pipe(
      Flag.withDescription("Select a source version."),
      Flag.optional,
    ),
  }).pipe(
    Command.withDescription("Add a source."),
    Command.withExamples([{ command: "skit add owner/repository" }]),
    Command.annotate(Contract, "skit.add.v1"),
  );
  const root = Command.make("skit").pipe(Command.withSubcommands([add]));

  return Effect.gen(function* () {
    const document = yield* helpDocument(root, ["add"]);

    expect(document.description).toBe("Add a source.");
    expect(document.usage).toBe("skit add [flags] <source>");
    expect(document.args).toEqual([
      {
        name: "source",
        type: "string",
        description: Option.none(),
        required: true,
        variadic: false,
      },
    ]);
    expect(document.flags).toEqual([
      {
        name: "version",
        aliases: [],
        type: "string",
        description: Option.some("Select a source version."),
        required: false,
      },
    ]);
    expect(document.examples).toEqual([{ command: "skit add owner/repository" }]);
    expect(Context.get(document.annotations, Contract)).toBe("skit.add.v1");
  }).pipe(Effect.provide(NodeServices.layer));
});

it.effect("derives the public manifest from executable leaves", () =>
  Effect.gen(function* () {
    const manifest = yield* commandDescriptions(skitCommand);

    expect(manifest.map((command) => command.path.join(" "))).toEqual([
      "auth login",
      "auth logout",
      "auth status",
      "author init",
      "author validate",
      "author sync",
      "author pull",
      "author watch",
      "author publish",
      "author list",
      "author delete",
      "author invocation",
      "add",
      "check",
      "doctor",
      "disable",
      "enable",
      "daemon run",
      "daemon status",
      "daemon install",
      "daemon uninstall",
      "feedback send",
      "inventory",
      "library history",
      "library recovery list",
      "library recovery inspect",
      "library recovery restore",
      "library undo",
      "list",
      "registry add",
      "registry default",
      "registry list",
      "registry remove",
      "repository list",
      "repository watch",
      "repository ignore",
      "repository forget",
      "remove",
      "security accept",
      "security review",
      "server bootstrap",
      "setup",
      "sync",
      "update",
      "version",
      "usage",
    ]);
  }).pipe(Effect.provide(cliLayer(false, "/tmp/skit-manifest-test"))),
);
