import { recordJourneys } from "./journeys.ts";
import { guaranteeData } from "./guarantee-data.ts";
import { mkdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import {
  blockExamples,
  commandCoverage,
  frameExamples,
  journeyStories,
  renderReplayFrame,
  renderStatusLine,
  STATUS_FRAME_MS,
  storyCoverage,
} from "@smolai/skit/storybook";
import { frameWriter, saveAtlas } from "./output.ts";
import { atlasEnvironment, atlasColumns, writeStories, otherOutcomes } from "./stories.ts";
import { stripVTControlCharacters } from "node:util";
import { branchFlows } from "./branches.ts";
import { copyIssues } from "./copy-issues.ts";
import { type Step } from "./data.ts";

import { domainVocabulary } from "./vocabulary.ts";
import { persistedStores, storeOwnerFiles } from "./persistence.ts";
import { atlasProgram, inspectErrors } from "./errors.ts";
import { commandErrors } from "./command-errors.ts";
import { generateSystemMap } from "./system-map.ts";

export async function generateAtlas(options: { cache?: boolean } = {}) {
  let stageStarted = performance.now();
  const stage = (name: string) => {
    console.log(`Atlas ${name}: ${((performance.now() - stageStarted) / 1000).toFixed(2)}s`);
    stageStarted = performance.now();
  };
  const columns = atlasColumns;
  const environment = atlasEnvironment;
  // The Atlas app's static data: Vite serves this folder in development and copies it into the build.
  const output = fileURLToPath(new URL("../../atlas-data/", import.meta.url));
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const guarantees = await guaranteeData(root);
  stage("guarantees");
  await mkdir(output, { recursive: true });
  const { rows, write } = frameWriter(output);

  // The status line's spinner, as the CLI draws it frame by frame.
  const glyph = (frame: number) => renderStatusLine("", frame).trim();
  const spinner = [glyph(0)];
  for (let frame = 1; glyph(frame) !== glyph(0); frame++) spinner.push(glyph(frame));

  const plainEnvironment = { ...environment, color: false };
  const stories = await writeStories(output);
  stage("stories");
  const coverage = storyCoverage();
  // Each journey's command lines name commands; the longest command a line starts with is the one it runs.
  const commandsCovered = await Effect.runPromise(commandCoverage);
  const ran = (line: string) =>
    commandsCovered
      .map(({ command }) => command)
      .filter((command) => `${line} `.startsWith(`skit ${command} `))
      .sort((left, right) => right.length - left.length)[0];

  const recordings = await Effect.runPromise(recordJourneys(journeyStories, environment));
  stage("journey recordings");
  const tree = branchFlows(
    recordings,
    ({ frames }) => frames.map((frame) => `${frame.label}\u0000${renderReplayFrame(frame, 0)}`),
    ({ recording }) => (recording._tag === "Scenario" ? recording.world : undefined),
  );
  const flows = await Effect.runPromise(
    Effect.forEach(
      tree,
      ({ flow, fork }) =>
        Effect.promise(async () => {
          const at = fork?.at ?? 0;
          const name = flow.recording.name;
          // Each screen keeps what earlier steps printed; dim it so this step's own lines stand out.
          const seen = new Set<string>();
          const screens = flow.frames.map((frame, index) => {
            const before = flow.frames[index - 1]?.output ?? "";
            const earlier = frame.output.startsWith(before) ? before : "";
            const { status, ...shown } = frame;
            // The status line is kept apart so the app can animate its spinner.
            const fresh = renderReplayFrame(
              { ...shown, output: frame.output.slice(earlier.length) },
              0,
            );
            const issues = copyIssues(stripVTControlCharacters(`${fresh}${status ?? ""}`));
            const firstSeen = issues.filter((issue) => !seen.has(issue.text));
            for (const issue of issues) seen.add(issue.text);
            return {
              ansi: (earlier && `\u001b[2m${stripVTControlCharacters(earlier)}\u001b[22m`) + fresh,
              status,
              issues,
              firstSeen,
            };
          });
          const steps = await Effect.runPromise(
            Effect.forEach(
              [...flow.frames.entries()].filter(([index]) => index >= at),
              ([index, frame]) =>
                Effect.promise(async (): Promise<Step> => {
                  const screen = screens[index]!;
                  const [statusRow] =
                    screen.status === undefined ? [] : await rows(screen.status, screen.issues);
                  return {
                    ...(frame.event === undefined ? {} : { event: frame.event }),
                    ...(frame.command === undefined ? {} : { command: frame.command }),
                    kind: frame.answer
                      ? "answer"
                      : frame.outcome
                        ? "result"
                        : frame.prompt
                          ? "prompt"
                          : frame.status && frame.label === frame.status
                            ? "progress"
                            : "step",
                    ...(frame.status ? { progress: frame.status.split(" | ")[0]!.trim() } : {}),
                    label: frame.label,
                    frame: await write(`frames/flows/${name}/${index + 1}.json`, {
                      rows: await rows(screen.ansi, screen.issues),
                      ...(statusRow === undefined
                        ? {}
                        : { status: { spinner, interval: STATUS_FRAME_MS, row: statusRow } }),
                    }),
                    issues: screen.firstSeen,
                    ...(frame.outcome
                      ? {
                          outcome: {
                            ...frame.outcome,
                            others: otherOutcomes(coverage, frame.outcome),
                          },
                        }
                      : {}),
                    ...(frame.answer ? { answer: frame.answer } : {}),
                  };
                }),
              { concurrency: 4 },
            ),
          );
          return {
            name,
            description: flow.description,
            ...(flow.evidence ? { evidence: flow.evidence } : {}),
            ...(flow.recording._tag === "Scenario"
              ? {
                  _tag: flow.recording._tag,
                  world: flow.recording.world,
                  worldLabels: flow.recording.worldLabels,
                  terminalDevice: flow.recording.terminalDevice,
                }
              : {
                  _tag: flow.recording._tag,
                  initialState: flow.recording.initialState,
                  finalState: flow.recording.finalState,
                }),
            commands: [
              ...new Set(
                flow.recording.commands.flatMap((line) => {
                  const command = ran(line);
                  return command === undefined ? [] : [command];
                }),
              ),
            ],
            ...(fork === undefined
              ? {}
              : { fork: { parent: tree[fork.parent]!.flow.recording.name, at: fork.at } }),
            steps,
          };
        }),
      { concurrency: 4 },
    ),
  );

  /** Each example with and without colour, under `folder`. */
  const writeExamples = async (
    folder: string,
    color: ReadonlyArray<{ name: string; output: string }>,
    plain: ReadonlyArray<{ output: string }>,
    width: number,
  ) => {
    return Effect.runPromise(
      Effect.forEach(
        [...color.entries()],
        ([index, example]) =>
          Effect.promise(async () => ({
            name: example.name,
            width,
            color: await write(`frames/${folder}/${index + 1}.json`, {
              rows: await rows(example.output, [], width),
            }),
            plain: await write(`frames/${folder}/${index + 1}.plain.json`, {
              rows: await rows(plain[index]!.output, [], width),
            }),
          })),
        { concurrency: 4 },
      ),
    );
  };

  stage("journey frames");
  const program = await atlasProgram(root);
  stage("TypeScript program");
  const errors = inspectErrors(program, root, storeOwnerFiles);
  stage("error catalog");
  const errorsByCommand = commandErrors(program, root);
  stage("command errors");
  const commands = commandsCovered.map((command) => {
    const keys = errorsByCommand.get(command.command);
    if (!keys) throw new Error(`Command errors missing: ${command.command}`);
    const dependencyErrors = keys.filter((key) => key.includes("node_modules/"));
    const localErrors = keys.filter((key) => !dependencyErrors.includes(key));
    for (const key of localErrors) {
      if (!errors.some((error) => `${error.file}/${error.name}` === key))
        throw new Error(`Command error absent from catalog: ${command.command}: ${key}`);
    }
    return {
      ...command,
      errors: localErrors,
      dependencyErrors: dependencyErrors.map((key) => key.split("node_modules/").at(-1)!),
    };
  });
  for (const command of commands) {
    for (const scenario of command.scenarios ?? []) {
      if (scenario.flow && !flows.some((flow) => flow.name === scenario.flow))
        throw new Error(`Scenario flow missing: ${command.command}/${scenario.name}`);
    }
  }
  const persistence = await persistedStores(root, program);
  stage("persistence");
  const systemMap = await Effect.runPromise(generateSystemMap(root, output, persistence, options));
  stage("system map");
  console.log(
    `Service map: ${systemMap.services.length} declarations, ${(systemMap.elapsedMs / 1000).toFixed(2)}s last extraction.`,
  );
  const atlas = {
    systemMap,
    ...guarantees,
    ...(await domainVocabulary(root)),
    persistence,
    errors,
    commands,
    contracts: coverage.map((contract) => ({
      ...contract,
      ...(contract.variants
        ? {
            variants: contract.variants.map((variant) => ({
              ...variant,
              recordings: recordings.flatMap(({ recording, frames }) =>
                frames.flatMap((frame, index) =>
                  frame.outcome?.contract === contract.contract &&
                  frame.outcome.state === variant.state &&
                  frame.outcome.variants?.some(
                    (found) => found.field === variant.field && found.value === variant.value,
                  )
                    ? [{ flow: recording.name, step: index + 1 }]
                    : [],
                ),
              ),
            })),
          }
        : {}),
    })),
    stories,
    flows,
    frames: await writeExamples(
      "frames",
      frameExamples(environment),
      frameExamples(plainEnvironment),
      columns,
    ),
    blocks: (
      await Promise.all(
        [40, 100].map((width) =>
          writeExamples(
            `blocks/${width}`,
            blockExamples({ color: true, width }),
            blockExamples({ color: false, width }),
            width,
          ),
        ),
      )
    )
      .flat()
      .sort((left, right) => left.name.localeCompare(right.name) || left.width - right.width),
  };
  await saveAtlas(output, atlas);
  console.log(
    `Wrote ${relative(process.env.INIT_CWD ?? process.cwd(), output)}: ${flows.length} flows, ${stories.length} stories.`,
  );
}
