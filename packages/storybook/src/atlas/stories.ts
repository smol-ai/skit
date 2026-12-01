import { Effect } from "effect";
import { stripVTControlCharacters } from "node:util";
import {
  commandCoverage,
  defaultTerminalEnvironment,
  outputStories,
  renderOutputFrame,
  storyCoverage,
} from "@smolai/skit/storybook";
import type { Atlas } from "./data.ts";
import { copyIssues } from "./copy-issues.ts";
import { frameWriter } from "./output.ts";

export const atlasColumns = 88;
export const atlasEnvironment = {
  ...defaultTerminalEnvironment,
  color: true,
  format: "human" as const,
  width: atlasColumns,
};

export const writeStories = async (output: string) => {
  const { rows, write } = frameWriter(output);
  return (
    await Effect.runPromise(
      Effect.forEach(
        outputStories,
        (story, index) =>
          Effect.promise(async () => {
            const color = renderOutputFrame(index, atlasEnvironment);
            const plain = renderOutputFrame(index, { ...atlasEnvironment, color: false });
            if (!color || !plain) return undefined;
            const issues = copyIssues(stripVTControlCharacters(color.stdout + color.stderr));
            const [colorFrame, plainFrame] = await Promise.all([
              rows(color.stdout + color.stderr, issues).then((rows) =>
                write(`frames/stories/${story.key}.json`, { rows }),
              ),
              rows(plain.stdout + plain.stderr, issues).then((rows) =>
                write(`frames/stories/${story.key}.plain.json`, { rows }),
              ),
            ]);
            return {
              key: story.key,
              errorTags: story.errorTags ?? [],
              text: stripVTControlCharacters(plain.stdout + plain.stderr),
              ...(story.scenario ? { scenario: story.scenario } : {}),
              ...(color.exitCode ? { exitCode: color.exitCode } : {}),
              issues,
              color: colorFrame,
              plain: plainFrame,
            };
          }),
        { concurrency: 4 },
      ),
    )
  ).filter((story) => story !== undefined);
};

export const otherOutcomes = (
  coverage: ReturnType<typeof storyCoverage>,
  outcome: { contract: string; state?: string },
) =>
  (coverage.find((contract) => contract.contract === outcome.contract)?.states ?? [])
    .filter(({ state }) => state !== outcome.state)
    .map(({ state, stories }) => ({ state, ...(stories[0] ? { story: stories[0] } : {}) }));

/** Story-only changes keep recorded evidence and compiler results, and update links to stories. */
export const refreshStories = async (atlas: Atlas, output: string): Promise<Atlas> => {
  const stories = await writeStories(output);
  const coverage = storyCoverage();
  const commands = await Effect.runPromise(commandCoverage);
  return {
    ...atlas,
    stories,
    commands: atlas.commands.map((command) => ({
      ...command,
      stories:
        commands.find((current) => current.command === command.command)?.stories ?? command.stories,
    })),
    contracts: coverage.map((contract) => ({
      ...contract,
      ...(contract.variants
        ? {
            variants: contract.variants.map((variant) => ({
              ...variant,
              recordings:
                atlas.contracts
                  .find((previous) => previous.contract === contract.contract)
                  ?.variants?.find(
                    (previous) =>
                      previous.state === variant.state &&
                      previous.field === variant.field &&
                      previous.value === variant.value,
                  )?.recordings ?? [],
            })),
          }
        : {}),
    })),
    flows: atlas.flows.map((flow) => ({
      ...flow,
      steps: flow.steps.map((step) => ({
        ...step,
        ...(step.outcome
          ? { outcome: { ...step.outcome, others: otherOutcomes(coverage, step.outcome) } }
          : {}),
      })),
    })),
  };
};
