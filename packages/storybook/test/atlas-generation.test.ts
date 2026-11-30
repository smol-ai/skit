import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { expect, it } from "vitest";
import {
  commandCoverage,
  defaultTerminalEnvironment,
  outputStories,
  storyCoverage,
  type Journey,
} from "@smolai/skit/storybook";
import type { Atlas } from "../src/atlas/data.ts";
import { recordJourneys } from "../src/atlas/journeys.ts";
import { frameWriter, saveAtlas } from "../src/atlas/output.ts";
import { refreshStories } from "../src/atlas/stories.ts";

it("bounds recording concurrency and keeps catalog order despite out-of-order completion", async () => {
  let active = 0,
    peak = 0;
  const finished: string[] = [];
  const journeys: Journey[] = [35, 1, 1, 1].map((delay, index) => ({
    name: `journey-${index}`,
    description: `description-${index}`,
    record: Effect.gen(function* () {
      active++;
      peak = Math.max(peak, active);
      yield* Effect.sleep(delay);
      active--;
      finished.push(`journey-${index}`);
      return {
        _tag: "Journey" as const,
        name: `journey-${index}`,
        commands: [],
        initialState: "before",
        finalState: "after",
        frames: () => [],
        transcript: () => "",
      };
    }),
  }));
  const result = await Effect.runPromise(recordJourneys(journeys, defaultTerminalEnvironment, 2));
  expect(peak).toBe(2);
  expect(finished[0]).toBe("journey-1");
  expect(result.map(({ recording }) => recording.name)).toEqual(journeys.map((j) => j.name));
  expect(() => recordJourneys([journeys[0]!, journeys[0]!], defaultTerminalEnvironment)).toThrow(
    "unique",
  );
});

it("keeps parallel terminal layouts identical to serial layouts, including styles, wrapping and issues", async () => {
  const parallel = frameWriter("unused", 3),
    serial = frameWriter("unused", 1);
  const inputs = [
    "\u001b[31mred\u001b[0m\nnext",
    "wrapped output with words",
    "\u001b[7m inverse \u001b[0m",
    "wide 界🙂",
    "\u001b[1mbold\u001b[0m",
    "code: failure",
  ];
  const issues = [{ kind: "code" as const, text: "failure" }];
  const expected = [];
  for (const input of inputs) expected.push(await serial.rows(input, issues, 12));
  expect(await Promise.all(inputs.map((input) => parallel.rows(input, issues, 12)))).toEqual(
    expected,
  );
});

it("refreshes story frames and coverage while preserving compiler results, reports and recorded evidence", async () => {
  const output = await mkdtemp(join(tmpdir(), "atlas-stories-"));
  const coverage = storyCoverage();
  const contract = coverage.find((c) => c.variants?.length && c.states.length > 1);
  if (!contract?.variants?.[0]) throw new Error("Expected a contract variant in the story catalog");
  const variant = contract.variants[0];
  const atlas: Atlas = {
    systemMap: {
      sourceFingerprint: "preserved",
      services: [],
      commands: [],
      stops: [],
      elapsedMs: 42,
      compiler: { typescript: "7", tsrs: "test", typescriptCommit: "test", fingerprint: "test" },
    },
    guaranteeFiles: [
      { file: "test/example.ts", tests: [{ title: "guarantee", ancestorTitles: [] }] },
    ],
    testReports: [{ package: "skit", startTime: 123, provenance: "current", files: [] }],
    vocabulary: [],
    verbs: [],
    persistence: [],
    errors: [],
    commands: [
      {
        command: "daemon status",
        invocation: {
          handlerRules: [],
          usage: "preserve",
          summary: "preserve",
          examples: [],
          arguments: [],
          options: [],
          missing: [],
        },
        errors: ["preserve"],
        dependencyErrors: [],
        interactive: false,
        contracts: [],
        stories: [],
      },
    ],
    contracts: [
      { ...contract, variants: [{ ...variant, recordings: [{ flow: "recorded", step: 0 }] }] },
    ],
    stories: [],
    flows: [
      {
        _tag: "Journey",
        name: "recorded",
        description: "preserved",
        commands: [],
        initialState: "before",
        finalState: "after",
        steps: [
          {
            label: "result",
            kind: "result",
            frame: "frames/preserved.json",
            issues: [],
            outcome: { contract: contract.contract, state: variant.state, others: [] },
          },
        ],
      },
    ],
    frames: [{ name: "preserved", width: 88, color: "color.json", plain: "plain.json" }],
    blocks: [],
  };
  try {
    const refreshed = await refreshStories(atlas, output);
    for (const field of [
      "systemMap",
      "guaranteeFiles",
      "testReports",
      "vocabulary",
      "verbs",
      "persistence",
      "errors",
      "frames",
      "blocks",
    ] as const)
      expect(refreshed[field]).toBe(atlas[field]);
    expect(refreshed.commands[0]?.invocation).toBe(atlas.commands[0]?.invocation);
    expect(refreshed.commands[0]?.errors).toEqual(["preserve"]);
    const commands = await Effect.runPromise(commandCoverage);
    expect(refreshed.commands[0]?.stories).toEqual(
      commands.find((command) => command.command === "daemon status")?.stories,
    );
    expect(
      refreshed.contracts.find((current) => current.contract === contract.contract)?.states,
    ).toEqual(contract.states);
    expect(refreshed.flows[0]?.steps[0]?.outcome?.others).toEqual(
      contract.states
        .filter((current) => current.state !== variant.state)
        .map((current) => ({
          state: current.state,
          ...(current.stories[0] ? { story: current.stories[0] } : {}),
        })),
    );

    expect(
      refreshed.contracts
        .find((c) => c.contract === contract.contract)
        ?.variants?.find(
          (v) =>
            v.field === variant.field && v.value === variant.value && v.state === variant.state,
        )?.recordings,
    ).toEqual([{ flow: "recorded", step: 0 }]);
    expect(refreshed.flows[0]?.steps[0]?.frame).toBe("frames/preserved.json");
    expect(refreshed.stories.map((s) => s.key)).toEqual(outputStories.map((s) => s.key));
    for (const story of refreshed.stories) {
      expect(JSON.parse(await readFile(join(output, story.color), "utf8")).rows).toBeDefined();
      expect(JSON.parse(await readFile(join(output, story.plain), "utf8")).rows).toBeDefined();
    }
    await saveAtlas(output, refreshed);
    expect(
      JSON.parse(await readFile(join(output, "atlas.json"), "utf8")).systemMap.sourceFingerprint,
    ).toBe("preserved");
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});
