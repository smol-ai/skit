import { Effect, Predicate, Queue, Random } from "effect";
import type { WorkerState } from "./contracts.js";

/** Only public failure names are persisted. Transport errors can contain credentials. */
export const failureReason = (error: unknown): string =>
  Predicate.hasProperty(error, "_tag") && typeof error._tag === "string"
    ? error._tag
    : "UnknownFailure";
export const failureState = (error: unknown): WorkerState => {
  const tag = failureReason(error);
  if (tag === "CredentialLacksScope") return "scope_missing";
  if (tag === "AuthenticationRequired") return "auth_required";
  if (["AuthorWorkspaceBusy", "HomeBusy", "AuthorHistoryBusy"].includes(tag)) return "busy";
  if (
    tag === "NoRemoteHome" ||
    (tag === "AuthorWorkspaceUnsafe" &&
      Predicate.hasProperty(error, "reason") &&
      Predicate.isTagged(error.reason, "WatchedRootReplaced"))
  )
    return "stopped";
  return "retrying";
};

/** Domain delays; Queue.take races sleep so a new edit or credential change wakes immediately. */
export const retryDelay = (attempt: number, busy = false) =>
  Random.next.pipe(
    Effect.map(
      (random) =>
        (busy ? 250 : [2_000, 5_000, 15_000, 60_000, 300_000][Math.min(attempt, 4)]!) *
        (0.8 + random * 0.4),
    ),
  );
export const waitForWork = (queue: Queue.Queue<void>, millis: number) =>
  Queue.take(queue).pipe(
    Effect.as(true),
    Effect.timeoutOrElse({ duration: millis, orElse: () => Effect.succeed(false) }),
  );
