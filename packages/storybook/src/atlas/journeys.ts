import { Effect } from "effect";
import type { Journey, TerminalEnvironment } from "@smolai/skit/storybook";

/** Recordings own their temporary homes and Effects. forEach retains catalog order, not finish order. */
export const recordJourneys = (
  journeys: readonly Journey[],
  environment: TerminalEnvironment,
  concurrency = 4,
) => {
  if (new Set(journeys.map((journey) => journey.name)).size !== journeys.length)
    throw new Error("Atlas journey names must be unique");
  return Effect.forEach(
    journeys,
    (journey) =>
      Effect.gen(function* () {
        const recording = yield* journey.record;
        if (recording._tag === "Journey" && recording.finalState.startsWith("failed:"))
          throw new Error(`Atlas journey failed: ${journey.name}: ${recording.finalState}`);
        return {
          description: journey.description,
          ...(journey.evidence ? { evidence: journey.evidence } : {}),
          recording,
          frames: recording.frames(environment),
        };
      }),
    { concurrency },
  );
};
